'use strict';
/**
 * 原格式 .zip 导入：流式解包 + 预检。
 *
 * 「下载原始资源」导出的 `_raw.zip` 在手机端解包后可以继续走转换管线：
 * - video / 其它：工程目录原样打包（project.json + mp4 等）
 * - scene：导出时已展开 scene.pkg，zip 里只有 scene.json 与散装资源，需要任务里补一份最小 project.json
 *
 * 只支持标准 ZIP（store / deflate，无加密、无 ZIP64），入口在暂存前已限制大小；
 * 解包时逐条校验路径、声明大小与 CRC32，避免 zip-slip / 解压炸弹写坏目录。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const zip = require('./zip');
const compat = require('./compat');

const MAX_ENTRIES = 0xffff;
const MAX_CENTRAL_DIR_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED = 4 * 1024 * 1024 * 1024;
const MAX_PROJECT_JSON_BYTES = 4 * 1024 * 1024;
const MAX_PROJECT_JSON_COMPRESSED = 8 * 1024 * 1024;

function cancelledError() {
  const e = new Error('任务已取消');
  e.name = 'CancelledError';
  e.cancelled = true;
  e.code = 'CANCELLED';
  return e;
}

async function readExact(fh, buf, position) {
  let off = 0;
  while (off < buf.length) {
    const r = await fh.read(buf, off, buf.length - off, position + off);
    if (!r || !r.bytesRead) throw new Error('ZIP 文件不完整（读取越界）');
    off += r.bytesRead;
  }
}

function normalizeEntryName(raw) {
  const replaced = String(raw || '').replace(/\\/g, '/');
  if (!replaced || replaced.includes('\0')) throw new Error('压缩包包含空文件名');
  if (replaced.startsWith('/') || /^[A-Za-z]:/.test(replaced)) {
    throw new Error(`压缩包包含不安全的绝对路径：${raw}`);
  }
  const parts = [];
  for (const part of replaced.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') throw new Error(`压缩包包含不安全的路径：${raw}`);
    parts.push(part);
  }
  if (!parts.length) throw new Error(`压缩包包含无效条目：${raw}`);
  return parts.join('/');
}

function decodeEntryName(rawName, flags, extra) {
  if (flags & 0x0800) return rawName.toString('utf8');
  // Info-ZIP Unicode Path Extra Field（0x7075）：老工具写本地编码文件名时用它附带 UTF-8 名
  let off = 0;
  while (off + 4 <= extra.length) {
    const id = extra.readUInt16LE(off);
    const size = extra.readUInt16LE(off + 2);
    if (off + 4 + size > extra.length) break;
    if (id === 0x7075 && size >= 5) {
      const body = extra.subarray(off + 4, off + 4 + size);
      const version = body[0];
      const nameCrc = body.readUInt32LE(1);
      if (version === 1 && nameCrc === zip.crc32(rawName)) {
        return body.subarray(5).toString('utf8');
      }
    }
    off += 4 + size;
  }
  return rawName.toString('utf8');
}

/**
 * 解析 ZIP 中央目录。返回 { entries, archiveOffset }，entries 只包含通过安全校验的条目。
 * 该函数不读取条目数据，供预检与解包共用。
 */
async function readZipDirectory(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size < 22) throw new Error('不是有效的 ZIP 文件（文件过小）');
    if (st.size > 0xffffffff) throw new Error('ZIP 文件超过 4GB，暂不支持 ZIP64');
    const tailLen = Math.min(st.size, 66560);
    const tail = Buffer.alloc(tailLen);
    await readExact(fh, tail, st.size - tailLen);
    let eocdTail = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) !== 0x06054b50) continue;
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= tail.length) { eocdTail = i; break; }
    }
    if (eocdTail < 0) throw new Error('不是有效的 ZIP 文件（找不到目录结尾）');
    const eocdAbs = st.size - tailLen + eocdTail;
    const diskNo = tail.readUInt16LE(eocdTail + 4);
    const cdDisk = tail.readUInt16LE(eocdTail + 6);
    const entriesOnDisk = tail.readUInt16LE(eocdTail + 8);
    const totalEntries = tail.readUInt16LE(eocdTail + 10);
    const cdSize = tail.readUInt32LE(eocdTail + 12);
    const cdOffset = tail.readUInt32LE(eocdTail + 16);
    if (diskNo !== 0 || cdDisk !== 0) throw new Error('不支持分卷 ZIP');
    if (entriesOnDisk === 0xffff || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new Error('暂不支持 ZIP64 压缩包');
    }
    if (entriesOnDisk !== totalEntries) throw new Error('ZIP 中央目录条目数不一致');
    if (totalEntries > MAX_ENTRIES) throw new Error(`ZIP 条目数 ${totalEntries} 超过上限 ${MAX_ENTRIES}`);
    if (!cdSize || cdSize > MAX_CENTRAL_DIR_BYTES) throw new Error('ZIP 中央目录为空或过大');
    const cdStart = eocdAbs - cdSize;
    if (cdStart < 0 || cdStart + cdSize > st.size) throw new Error('ZIP 中央目录位置无效');
    // 兼容带前置自解压数据（archiveOffset > 0）的普通 ZIP
    const archiveOffset = cdStart - cdOffset;
    if (archiveOffset < 0) throw new Error('ZIP 中央目录偏移无效');
    const cd = Buffer.alloc(cdSize);
    await readExact(fh, cd, cdStart);

    const entries = [];
    const seen = new Set();
    let pos = 0;
    for (let i = 0; i < totalEntries; i++) {
      if (pos + 46 > cd.length) throw new Error('ZIP 中央目录损坏');
      if (cd.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP 中央目录条目标记无效');
      const flags = cd.readUInt16LE(pos + 8);
      const method = cd.readUInt16LE(pos + 10);
      const crc32 = cd.readUInt32LE(pos + 16);
      const compressedSize = cd.readUInt32LE(pos + 20);
      const uncompressedSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const diskStart = cd.readUInt16LE(pos + 34);
      const externalAttrs = cd.readUInt32LE(pos + 38);
      const localHeaderOffset = cd.readUInt32LE(pos + 42);
      const end = pos + 46 + nameLen + extraLen + commentLen;
      if (end > cd.length) throw new Error('ZIP 中央目录条目越界');
      if (diskStart !== 0) throw new Error('不支持分卷 ZIP');
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
        throw new Error('暂不支持 ZIP64 压缩包');
      }
      if (flags & 0x0001) throw new Error('压缩包已加密，暂不支持导入');
      if (method !== 0 && method !== 8) throw new Error(`压缩包使用了不支持的压缩方式（method=${method}）`);
      const rawName = cd.subarray(pos + 46, pos + 46 + nameLen);
      const extra = cd.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
      const decoded = decodeEntryName(rawName, flags, extra);
      const normalized = normalizeEntryName(decoded);
      const unixMode = (externalAttrs >>> 16) & 0o170000;
      if (unixMode === 0o120000) throw new Error(`压缩包包含符号链接：${decoded}`);
      const isDir = /\/$/.test(decoded.replace(/\\/g, '/')) || (externalAttrs & 0x10) !== 0 || unixMode === 0o040000;
      if (!isDir) {
        if (seen.has(normalized)) throw new Error(`压缩包包含重复条目：${normalized}`);
        seen.add(normalized);
      }
      entries.push({
        path: normalized, isDir, method, crc32, compressedSize, uncompressedSize,
        flags, externalAttrs, localHeaderOffset,
      });
      pos = end;
    }
    if (pos !== cd.length) throw new Error('ZIP 中央目录有多余数据');
    return { entries, archiveOffset };
  } finally {
    try { await fh.close(); } catch { /* ignore */ }
  }
}

async function locateEntryData(fh, fileSize, archiveOffset, entry) {
  const lhPos = archiveOffset + entry.localHeaderOffset;
  if (lhPos < 0 || lhPos + 30 > fileSize) throw new Error(`ZIP 条目头位置无效：${entry.path}`);
  const head = Buffer.alloc(30);
  await readExact(fh, head, lhPos);
  if (head.readUInt32LE(0) !== 0x04034b50) throw new Error(`ZIP 条目头损坏：${entry.path}`);
  const nameLen = head.readUInt16LE(26);
  const extraLen = head.readUInt16LE(28);
  const dataPos = lhPos + 30 + nameLen + extraLen;
  if (dataPos + entry.compressedSize > fileSize) throw new Error(`ZIP 条目数据被截断：${entry.path}`);
  return dataPos;
}

async function readEntryBuffer(file, archiveOffset, entry, maxBytes) {
  if (entry.isDir) throw new Error(`不能读取目录条目：${entry.path}`);
  if (entry.uncompressedSize > maxBytes) throw new Error(`条目过大：${entry.path}`);
  if (entry.compressedSize > Math.max(MAX_PROJECT_JSON_COMPRESSED, maxBytes)) {
    throw new Error(`条目压缩数据过大：${entry.path}`);
  }
  const fh = await fsp.open(file, 'r');
  try {
    const st = await fh.stat();
    const dataPos = await locateEntryData(fh, st.size, archiveOffset, entry);
    const comp = Buffer.alloc(entry.compressedSize);
    if (comp.length) await readExact(fh, comp, dataPos);
    let data;
    if (entry.method === 0) {
      data = comp;
    } else {
      try {
        data = zlib.inflateRawSync(comp, { maxOutputLength: maxBytes });
      } catch (e) {
        throw new Error(`条目解压失败：${entry.path}${e && e.message ? `（${e.message}）` : ''}`);
      }
    }
    if (data.length !== entry.uncompressedSize) throw new Error(`条目大小与声明不一致：${entry.path}`);
    if (zip.crc32(data) !== entry.crc32) throw new Error(`条目校验失败（CRC32 不匹配）：${entry.path}`);
    return data;
  } finally {
    try { await fh.close(); } catch { /* ignore */ }
  }
}

function safeDest(root, relPath) {
  const dest = path.resolve(root, ...relPath.split('/'));
  const rel = path.relative(root, dest);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`不安全的压缩包路径：${relPath}`);
  }
  return dest;
}

/** macOS 打包附带的 __MACOSX 资源叉与 .DS_Store 不是工程文件，解包时直接跳过。 */
function isMacMetadataEntry(relPath) {
  const low = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  const base = low.split('/').pop() || '';
  return /(^|\/)__macosx(\/|$)/.test(low) || base === '.ds_store';
}

/**
 * 流式解包 ZIP 到目录（逐条校验 CRC 与声明大小）。
 * @param {string} file
 * @param {string} destDir
 * @param {{isCancelled?:Function, onProgress?:Function}} [opts]
 */
async function extractZip(file, destDir, opts = {}) {
  const isCancelled = typeof opts.isCancelled === 'function' ? opts.isCancelled : () => false;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const checkCancelled = () => { if (isCancelled()) throw cancelledError(); };
  const { entries, archiveOffset } = await readZipDirectory(file);
  const allFiles = entries.filter((e) => !e.isDir && !isMacMetadataEntry(e.path));
  const files = typeof opts.filter === 'function' ? allFiles.filter((e) => !!opts.filter(e)) : allFiles;
  if (!allFiles.length) throw new Error('ZIP 压缩包是空的');
  if (!files.length) {
    const err = new Error('ZIP 里没有符合条件的文件');
    err.code = 'ZIP_EMPTY_SELECTION';
    throw err;
  }
  let totalBytes = 0;
  for (const e of files) totalBytes += e.uncompressedSize;
  if (totalBytes > MAX_TOTAL_UNCOMPRESSED) throw new Error('ZIP 解压后体积超过 4GB 上限');

  await fsp.mkdir(destDir, { recursive: true });
  const fh = await fsp.open(file, 'r');
  let doneBytes = 0;
  let lastReport = 0;
  try {
    const st = await fh.stat();
    for (let i = 0; i < files.length; i++) {
      checkCancelled();
      const entry = files[i];
      const dest = safeDest(destDir, entry.path);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      const dataPos = await locateEntryData(fh, st.size, archiveOffset, entry);
      checkCancelled();
      if (entry.compressedSize === 0) {
        if (entry.uncompressedSize !== 0 || entry.crc32 !== 0) throw new Error(`ZIP 条目损坏：${entry.path}`);
        await fsp.writeFile(dest, Buffer.alloc(0));
      } else {
        let crcReg = 0xffffffff;
        let outBytes = 0;
        const tracker = new Transform({
          transform(chunk, _enc, cb) {
            try {
              if (isCancelled()) return cb(cancelledError());
              outBytes += chunk.length;
              if (outBytes > entry.uncompressedSize) {
                return cb(new Error(`ZIP 条目解压后超过声明大小：${entry.path}`));
              }
              crcReg = zip.crc32Update(crcReg, chunk);
              cb(null, chunk);
            } catch (e) { cb(e); }
          },
        });
        const readStream = fh.createReadStream({
          start: dataPos,
          end: dataPos + entry.compressedSize - 1,
          autoClose: false,
          highWaterMark: 1024 * 1024,
        });
        let ok = false;
        try {
          if (entry.method === 8) {
            await pipeline(readStream, zlib.createInflateRaw({ chunkSize: 256 * 1024 }), tracker, fs.createWriteStream(dest));
          } else {
            await pipeline(readStream, tracker, fs.createWriteStream(dest));
          }
          if (outBytes !== entry.uncompressedSize) throw new Error(`ZIP 条目大小与声明不一致：${entry.path}`);
          const gotCrc = (crcReg ^ 0xffffffff) >>> 0;
          if (gotCrc !== entry.crc32) throw new Error(`ZIP 条目校验失败（CRC32 不匹配）：${entry.path}`);
          ok = true;
        } finally {
          if (!ok) { try { await fsp.unlink(dest); } catch { /* ignore */ } }
        }
      }
      doneBytes += entry.uncompressedSize;
      if (doneBytes - lastReport >= 4 * 1024 * 1024 || i === files.length - 1) {
        lastReport = doneBytes;
        onProgress({ doneBytes, totalBytes, entriesDone: i + 1, totalEntries: files.length });
      }
    }
  } finally {
    try { await fh.close(); } catch { /* ignore */ }
  }
  return { entryCount: files.length, totalBytes };
}

/** 去掉最多一层共同的顶层目录，返回相对路径（与 packjob.resolveExtractedItemDir 的兜底一致） */
function stripSingleRoot(files) {
  let root = null;
  for (const e of files) {
    const idx = e.path.indexOf('/');
    const first = idx > 0 ? e.path.slice(0, idx) : '';
    if (!first) { root = ''; break; }
    if (root === null) root = first;
    else if (root !== first) { root = ''; break; }
  }
  if (!root) return files.map((e) => ({ entry: e, rel: e.path }));
  return files.map((e) => ({ entry: e, rel: e.path.slice(root.length + 1) }));
}

function readProjectFromBuffer(buf) {
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  return JSON.parse(text);
}

const VIDEO_FILE_RE = /\.(mp4|webm|mkv|mov|m4v|avi|wmv)$/i;

/**
 * 从一组相对路径里挑主视频（用于没有 project.json 的视频工程文件夹）：
 * 优先顶层、跳过预览片段、同层取体积最大的，其次才是扩展名偏好。
 * @param {{rel:string,size?:number}[]} files
 * @returns {{rel:string,size:number}|null}
 */
function pickPrimaryVideo(files) {
  const all = (Array.isArray(files) ? files : [])
    .filter((f) => f && typeof f.rel === 'string' && VIDEO_FILE_RE.test(f.rel))
    .map((f) => ({
      rel: String(f.rel).replace(/\\/g, '/'),
      size: Number(f.size) > 0 ? Number(f.size) : 0,
    }));
  if (!all.length) return null;
  const nonPreview = all.filter((f) => !/(^|\/)preview\.[^/]+$/i.test(f.rel));
  const pool = nonPreview.length ? nonPreview : all;
  const pref = (rel) => (/\.(mp4|m4v)$/i.test(rel) ? 0 : 1);
  pool.sort((a, b) => {
    const da = a.rel.split('/').length;
    const db = b.rel.split('/').length;
    if (da !== db) return da - db;
    if (b.size !== a.size) return b.size - a.size;
    const pa = pref(a.rel);
    const pb = pref(b.rel);
    if (pa !== pb) return pa - pb;
    return a.rel.localeCompare(b.rel);
  });
  return pool[0];
}

function looksLikeWebRoot(rels) {
  const root = new Set(rels.filter((r) => !r.includes('/')).map((r) => r.toLowerCase()));
  return (root.has('manifest.webmanifest') && (root.has('sw.js') || root.has('we-touch.js') || root.has('we-pwa.js')))
    || (root.has('sw.js') && root.has('we-pwa.js'))
    || root.has('index.html') || root.has('index.htm');
}

/**
 * 预检原格式 zip：不整包解压，只读目录与（如有）project.json。
 * @returns {Promise<{ok:true,type:string,fileCount:number,synthetic?:boolean}|{ok:false,error:string}>}
 */
async function inspectRawZip(file) {
  let dir;
  try {
    dir = await readZipDirectory(file);
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
  const allFiles = dir.entries.filter((e) => !e.isDir);
  const files = stripSingleRoot(allFiles).filter((f) => !isMacMetadataEntry(f.rel));
  if (!files.length) return { ok: false, error: '原格式 zip 是空的' };
  let totalBytes = 0;
  for (const f of files) totalBytes += f.entry.uncompressedSize;
  if (totalBytes > MAX_TOTAL_UNCOMPRESSED) {
    return { ok: false, error: '原格式 zip 解压后体积超过 4GB 上限' };
  }
  const rels = files.map((f) => f.rel);
  const projectFile = files.find((f) => f.rel.toLowerCase() === 'project.json');
  if (projectFile) {
    let project;
    try {
      const buf = await readEntryBuffer(file, dir.archiveOffset, projectFile.entry, MAX_PROJECT_JSON_BYTES);
      project = readProjectFromBuffer(buf);
      if (!project || typeof project !== 'object' || Array.isArray(project)) throw new Error('内容不是对象');
    } catch (e) {
      return { ok: false, error: `原格式 zip 里的 project.json 无法读取：${e && e.message ? e.message : e}` };
    }
    if (compat.desktopPayloadOf(project)) return { ok: true, type: 'application', fileCount: files.length };
    let type = String(project.type || '').trim().toLowerCase();
    if (type === 'app') type = 'application';
    if (!type) {
      if (rels.some((r) => /(^|\/)scene\.(json|pkg)$/i.test(r))) type = 'scene';
      else if (rels.some((r) => /\.(mp4|webm|mkv|mov|m4v|avi|wmv)$/i.test(r))) type = 'video';
      else if (looksLikeWebRoot(rels)) type = 'web';
    }
    return { ok: true, type: type || 'unknown', fileCount: files.length };
  }
  // scene 原始资源导出只包含解包后的文件，没有 project.json；任务里会补最小工程描述
  if (rels.some((r) => /(^|\/)scene\.json$/i.test(r)) || rels.some((r) => /(^|\/)scene\.pkg$/i.test(r))) {
    return { ok: true, type: 'scene', fileCount: files.length, synthetic: true };
  }
  if (looksLikeWebRoot(rels)) return { ok: true, type: 'web', fileCount: files.length };
  // 视频解包目录也可能没有 project.json：按主视频合成 video 工程
  const primaryVideo = pickPrimaryVideo(files.map((f) => ({ rel: f.rel, size: f.entry.uncompressedSize })));
  if (primaryVideo) {
    return { ok: true, type: 'video', fileCount: files.length, synthetic: true, primaryVideo: primaryVideo.rel };
  }
  return { ok: false, error: '原格式 zip 缺少 project.json、scene.json 或视频文件，无法识别类型' };
}

module.exports = {
  readZipDirectory,
  readEntryBuffer,
  extractZip,
  inspectRawZip,
  pickPrimaryVideo,
  _normalizeEntryName: normalizeEntryName,
};