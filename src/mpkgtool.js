'use strict';
/**
 * MPKG 工具箱：容器预检、元数据读取、提取/解包、替换媒体重打包与常见坏包修复。
 *
 * 设计原则：
 *  - 所有大文件操作都按区间流式复制，不把整包/整段视频读进内存；
 *  - 预检只读目录表、关键小文件与 MP4 的 box 头，几 GB 的包也能秒级给出结果；
 *  - 修复/重打包永远写新文件（临时文件同目录原子改名），不覆盖原成品；
 *  - 输出路径一律走白名单校验，包内路径再做一次穿越检查。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const rusttex = require('./rusttex');
const pkgformat = require('./pkgformat');
const mp4check = require('./mp4check');
const compat = require('./compat');
const { freeBytes, humanBytes, truncateUtf8, truncateFileName } = require('./fsutil');

const COPY_CHUNK = 1024 * 1024;
const PROJECT_MAX_BYTES = 4 * 1024 * 1024;
const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const TEX_INSPECT_MAX_BYTES = 12 * 1024 * 1024;
const MAX_ENTRIES_PREVIEW = 300;
const MAX_UNPACK_BYTES = 3 * 1024 * 1024 * 1024;
const MAX_IMPORT_BYTES = 3 * 1024 * 1024 * 1024;

const VIDEO_EXT = new Set(['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi', '.wmv']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.opus']);
const REPLACE_EXT = new Set([...VIDEO_EXT, ...IMAGE_EXT, ...AUDIO_EXT, '.tex']);

function httpError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

function normalizePath(p) {
  return pkgformat.normalizeEntryPath(p);
}

/** 包内路径安全判定：拒绝空路径、绝对路径、盘符与 .. 片段 */
function validateEntryPath(raw) {
  const original = String(raw || '');
  if (!original) return '路径为空';
  if (original.startsWith('/') || original.startsWith('\\')) return '路径是绝对路径';
  const norm = normalizePath(original);
  if (!norm) return '路径为空';
  const parts = norm.split('/');
  if (parts.some((x) => x === '' || x === '.' || x === '..')) return '路径含空段或 ..';
  if (/^[A-Za-z]:/.test(norm)) return '路径含盘符';
  if (/[\u0000-\u001f\u007f]/.test(norm)) return '路径含控制字符';
  if (norm.length > 4096) return '路径过长';
  return '';
}

function classifyEntry(p) {
  const lower = normalizePath(p).toLowerCase();
  const base = lower.split('/').pop() || '';
  const ext = path.extname(base);
  if (lower === 'project.json') return 'project';
  if (/^preview\.(jpe?g|png|gif|webp)$/.test(base)) return 'preview';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (ext === '.tex') return 'texture';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (ext === '.json' || ext === '.scene') return 'scene';
  if (['.frag', '.vert', '.vsfrag', '.vs', '.fs', '.glsl'].includes(ext)) return 'shader';
  if (['.html', '.htm', '.js', '.css'].includes(ext)) return 'web';
  if (['.pkg', '.mpkg'].includes(ext)) return 'package';
  return 'other';
}

function mediaKindOf(p) {
  const k = classifyEntry(p);
  if (k === 'video' || k === 'texture' || k === 'audio' || k === 'image' || k === 'preview') return k;
  return '';
}

function normalizeType(raw) {
  const t = String(raw || '').trim().toLowerCase();
  if (t === 'app' || t === 'application') return 'application';
  if (['video', 'scene', 'web', 'preset', 'raw', 'original'].includes(t)) return t === 'original' ? 'raw' : t;
  return 'unknown';
}

function isMobileMagic(magic) {
  return magic === pkgformat.MAGIC_MOBILE || magic === pkgformat.MAGIC_MOBILE_VIDEO;
}

function readExact(fd, pos, len) {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, buf, got, len - got, pos + got);
    if (!n) break;
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

function imageDims(buf, ext) {
  const e = String(ext || '').toLowerCase();
  try {
    if (e === '.png' || (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))) {
      if (buf.length >= 24 && buf.toString('latin1', 12, 16) === 'IHDR') {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), format: 'png' };
      }
    }
    if (e === '.gif' || (buf.length >= 6 && buf.toString('latin1', 0, 3) === 'GIF')) {
      if (buf.length >= 10) return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), format: 'gif' };
    }
    if (e === '.jpg' || e === '.jpeg' || (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8)) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const segLen = buf.readUInt16BE(i + 2);
        if (segLen < 2 || i + 2 + segLen > buf.length) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
          || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          if (i + 8 < buf.length) {
            return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5), format: 'jpeg' };
          }
        }
        i += 2 + segLen;
      }
    }
    if (e === '.bmp' || (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d)) {
      if (buf.length >= 26) {
        return { width: Math.abs(buf.readInt32LE(18)), height: Math.abs(buf.readInt32LE(22)), format: 'bmp' };
      }
    }
    if (buf.length >= 30 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
      const kind = buf.toString('latin1', 12, 16);
      if (kind === 'VP8X' && buf.length >= 30) {
        return { width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)), height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)), format: 'webp' };
      }
      if (kind === 'VP8 ' && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff, format: 'webp' };
      }
      if (kind === 'VP8L' && buf.length >= 25) {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1, format: 'webp' };
      }
    }
  } catch { /* 截断/坏的图片头只给不出尺寸 */ }
  return null;
}

/** 读一个文件区间 -> mp4check 需要的 readAt 回调 */
function rangeReader(filePath, baseOffset) {
  const fh = fs.openSync(filePath, 'r');
  return {
    readAt: async (pos, len) => readExact(fh, baseOffset + pos, len),
    close: () => { try { fs.closeSync(fh); } catch { /* ignore */ } },
  };
}

async function inspectVideoEntry(filePath, entryAbsoluteOffset, entry) {
  const r = rangeReader(filePath, entryAbsoluteOffset);
  try {
    return await mp4check.inspectFile(r.readAt, entry.length);
  } catch (e) {
    return { ok: false, reason: `视频自检异常：${e.message}`, tracks: [] };
  } finally {
    r.close();
  }
}

/**
 * 读 MP4 的 moov 补全媒体信息（分辨率、时长、音轨）。
 * 独立实现，避免预检为了拿几个字段而把整个 moov 留在内存里。
 */
async function probeMp4Meta(filePath, baseOffset, okResult) {
  const out = {
    width: okResult && okResult.width ? okResult.width : 0,
    height: okResult && okResult.height ? okResult.height : 0,
    durationSec: okResult && okResult.durationSec ? okResult.durationSec : 0,
    hasAudio: !!(okResult && okResult.hasAudio),
  };
  if (!okResult || !okResult.moov || !okResult.moov.size) return out;
  if (okResult.moov.size > mp4check.MAX_MOOV) return out;
  let fd = -1;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = readExact(fd, baseOffset + okResult.moov.offset, okResult.moov.size);
    if (buf.length < 16) return out;
    // 只展开已知容器 box；mvhd/tkhd/hdlr 出现在 moov、trak、mdia 等层级里。
    const known = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf']);
    const scan = (start, end, depth) => {
      if (depth > 8) return;
      let pos = start;
      while (pos + 8 <= end) {
        let size = buf.readUInt32BE(pos);
        const type = buf.toString('latin1', pos + 4, pos + 8);
        let head = 8;
        if (size === 1) {
          if (pos + 16 > end) break;
          const big = buf.readBigUInt64BE(pos + 8);
          size = big > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(big);
          head = 16;
        } else if (size === 0) size = end - pos;
        if (!Number.isFinite(size) || size < head || pos + size > end) break;
        const payload = pos + head;
        const boxEnd = pos + size;
        if (type === 'mvhd' && boxEnd - payload >= 20) {
          const ver = buf[payload];
          const tsOff = ver === 1 ? payload + 20 : payload + 12;
          const durOff = ver === 1 ? payload + 24 : payload + 16;
          if (durOff + (ver === 1 ? 8 : 4) <= boxEnd) {
            const timescale = buf.readUInt32BE(tsOff);
            const duration = ver === 1 ? Number(buf.readBigUInt64BE(durOff)) : buf.readUInt32BE(durOff);
            if (timescale > 0 && duration > 0) out.durationSec = Math.round((duration / timescale) * 100) / 100;
          }
        } else if (type === 'tkhd' && boxEnd - payload >= 8) {
          const w = buf.readUInt32BE(boxEnd - 8) / 65536;
          const h = buf.readUInt32BE(boxEnd - 4) / 65536;
          if (w > 0 && h > 0) { out.width = Math.round(w); out.height = Math.round(h); }
        } else if (type === 'hdlr' && boxEnd - payload >= 12) {
          const handler = buf.toString('latin1', payload + 8, payload + 12);
          if (handler === 'soun') out.hasAudio = true;
        }
        if (known.has(type)) scan(payload, boxEnd, depth + 1);
        pos += size;
      }
    };
    scan(0, buf.length, 0);
  } catch { /* 读不到 meta 不影响结构 ok */ }
  finally { if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  return out;
}

/**
 * 容器结构校验：返回统一格式的 issues 与有效条目。
 * @returns {{issues:Array, entries:Array, invalidEntries:Array, stats:object}}
 */
function checkStructure(pkg, fileSize) {
  const issues = [];
  const dataStart = Number(pkg.dataStart) || 0;
  if (dataStart > fileSize) {
    issues.push({ level: 'error', code: 'HEADER_OVERFLOW', message: `目录区长度 ${dataStart} 超过文件大小 ${fileSize}` });
  }
  const entries = [];
  const invalidEntries = [];
  const seen = new Set();
  const raw = Array.isArray(pkg.entries) ? pkg.entries : [];
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i] || {};
    const rawPath = String(e.path == null ? '' : e.path);
    const badPath = validateEntryPath(rawPath);
    if (badPath) {
      issues.push({ level: 'error', code: 'BAD_PATH', message: `第 ${i + 1} 个条目路径不安全（${badPath}）：${rawPath.slice(0, 120)}` });
      invalidEntries.push({ index: i, path: rawPath, reason: badPath });
      continue;
    }
    const norm = normalizePath(rawPath);
    const key = norm; // 容器内路径大小写敏感
    if (seen.has(key)) {
      issues.push({ level: 'error', code: 'DUP_PATH', message: `存在重复条目路径：${norm}` });
      invalidEntries.push({ index: i, path: norm, reason: '重复路径' });
      continue;
    }
    seen.add(key);
    const offset = Number(e.offset);
    const length = Number(e.length);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      issues.push({ level: 'error', code: 'BAD_RANGE', message: `条目 ${norm} 的 offset/length 非法` });
      invalidEntries.push({ index: i, path: norm, reason: 'offset/length 非法' });
      continue;
    }
    const absStart = dataStart + offset;
    const absEnd = absStart + length;
    if (absStart < dataStart || absEnd > fileSize || absEnd < absStart) {
      issues.push({
        level: 'error', code: 'OUT_OF_BOUNDS',
        message: `条目 ${norm} 数据越界（需要到 ${absEnd}，文件只有 ${fileSize} 字节，可能被截断）`,
      });
      invalidEntries.push({ index: i, path: norm, reason: '数据越界/文件被截断' });
      continue;
    }
    entries.push({
      index: i, path: norm, rawPath, offset, length, absStart, absEnd,
      kind: classifyEntry(norm),
    });
  }

  // 重叠检测：只作提示（共享区间不常见，但重建时按独立条目写出仍可修复）
  const byOffset = entries.filter((e) => e.length > 0).slice().sort((a, b) => a.offset - b.offset || a.length - b.length);
  for (let i = 1; i < byOffset.length; i++) {
    const prev = byOffset[i - 1];
    const cur = byOffset[i];
    if (cur.offset < prev.offset + prev.length) {
      issues.push({
        level: 'warn', code: 'OVERLAP',
        message: `条目 ${prev.path} 与 ${cur.path} 的数据区重叠（第 ${cur.index + 1} 条）`,
      });
      break;
    }
  }

  const dataEnd = entries.reduce((m, e) => Math.max(m, e.offset + e.length), 0);
  const trailing = fileSize - (dataStart + dataEnd);
  if (trailing > 0) {
    issues.push({
      level: 'warn', code: 'TRAILING_BYTES',
      message: `文件末尾有 ${humanBytes(trailing)} 未使用的数据（可能是截断残留或重复打包）`,
    });
  }
  if (dataStart + dataEnd > pkgformat.PKG_DATA_LIMIT) {
    issues.push({ level: 'error', code: 'TOO_LARGE', message: '容器数据区超过 2 GiB 上限，无法在手机端加载' });
  }
  return {
    issues,
    entries,
    invalidEntries,
    stats: {
      entryCount: raw.length,
      validCount: entries.length,
      dataStart,
      dataBytes: entries.reduce((s, e) => s + e.length, 0),
      dataEnd,
      trailingBytes: Math.max(0, trailing),
      overheadBytes: dataStart + Math.max(0, trailing),
    },
  };
}

function readEntryBuffer(filePath, entry, maxBytes) {
  if (entry.length > maxBytes) return null;
  const fd = fs.openSync(filePath, 'r');
  try { return readExact(fd, entry.absStart, entry.length); }
  finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
}

/**
 * 预检并读取成品元数据（.mpkg 完整预检；.zip 只做基础列目录）。
 * 不抛异常（底层读盘失败也会转成 issues），方便成品库直接展示。
 */
async function inspectMpkg(filePath) {
  let st;
  try { st = fs.statSync(filePath); } catch (e) {
    return {
      ok: false, kind: 'mpkg', file: path.basename(filePath), size: 0, title: '', type: 'unknown', itemId: '',
      magic: '', magicCompatible: false, width: 0, height: 0, durationSec: 0, hasAudio: false, hasProject: false,
      installable: false, repairable: false, entryCount: 0, dataStart: 0, dataBytes: 0, entries: [], entriesPreview: [],
      media: null, preview: null, errorCount: 1, warnCount: 0,
      issues: [{ level: 'error', code: 'NOT_FOUND', message: `文件不存在：${e.message}` }],
    };
  }
  const base = {
    ok: false,
    kind: 'mpkg',
    file: path.basename(filePath),
    size: st.size,
    mtime: st.mtimeMs,
    magic: '',
    magicCompatible: false,
    title: '',
    type: 'unknown',
    itemId: '',
    width: 0,
    height: 0,
    durationSec: 0,
    hasAudio: false,
    hasProject: false,
    installable: false,
    repairable: false,
    entryCount: 0,
    dataStart: 0,
    dataBytes: 0,
    entries: [],
    entriesPreview: [],
    media: null,
    preview: null,
    issues: [],
  };
  const finishEarly = () => {
    const errs = base.issues.filter((i) => i.level === 'error').length;
    base.ok = errs === 0;
    base.errorCount = errs;
    base.warnCount = base.issues.length - errs;
    return base;
  };
  if (!(st.size > 0)) {
    base.issues.push({ level: 'error', code: 'EMPTY', message: '文件为空（0 字节）' });
    return finishEarly();
  }
  const maxImport = MAX_IMPORT_BYTES;
  if (st.size > maxImport) {
    base.issues.push({ level: 'error', code: 'TOO_LARGE', message: `文件过大（${humanBytes(st.size)}），超过可处理上限` });
    return finishEarly();
  }

  let pkg;
  try {
    pkg = rusttex.pkgList(filePath);
  } catch (e) {
    base.issues.push({ level: 'error', code: 'HEADER_INVALID', message: `容器目录无法解析：${String((e && e.message) || e).slice(0, 300)}` });
    return finishEarly();
  }
  base.magic = String(pkg.magic || '');
  base.magicCompatible = isMobileMagic(base.magic);
  base.dataStart = Number(pkg.dataStart) || 0;
  const chk = checkStructure(pkg, st.size);
  base.issues.push(...chk.issues);
  base.entries = chk.entries;
  base.entryCount = chk.stats.entryCount;
  base.dataBytes = chk.stats.dataBytes;
  if (base.magic && !base.magicCompatible) {
    base.issues.push({
      level: 'warn', code: 'MAGIC_PC',
      message: `容器魔数是 ${base.magic}（桌面端格式），手机壁纸引擎不能直接导入；可修复为 ${pkgformat.MAGIC_MOBILE}`,
    });
  }

  const byPath = new Map(base.entries.map((e) => [e.path, e]));
  const projectEntry = byPath.get('project.json');
  let project = null;
  if (projectEntry) {
    base.hasProject = true;
    const buf = readEntryBuffer(filePath, projectEntry, PROJECT_MAX_BYTES);
    if (!buf) {
      base.issues.push({ level: 'warn', code: 'PROJECT_TOO_LARGE', message: 'project.json 过大，跳过解析' });
    } else {
      try {
        const parsed = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) project = parsed;
        else throw new Error('不是 JSON 对象');
      } catch (e) {
        base.issues.push({ level: 'error', code: 'PROJECT_INVALID', message: `project.json 解析失败：${e.message}` });
      }
    }
  } else {
    base.issues.push({ level: 'warn', code: 'PROJECT_MISSING', message: '容器里缺少 project.json，壁纸引擎可能无法识别' });
  }

  if (project) {
    base.title = String(project.title || (project.general && project.general.title) || '').trim().slice(0, 200);
    const desktop = compat.desktopPayloadOf(project);
    if (desktop) {
      base.type = 'application';
      base.issues.push({ level: 'warn', code: 'APP_PAYLOAD', message: `这是桌面端程序壁纸（${desktop}），手机端没有运行环境` });
    } else {
      const declared = normalizeType(project.type);
      base.type = declared !== 'unknown' ? declared : 'unknown';
      if (base.type === 'web') base.issues.push({ level: 'warn', code: 'WEB_TYPE', message: '网页类型壁纸通常以离线网页 zip 使用，MPKG 版本手机端无法直接渲染' });
    }
  }
  // 没有 project.json / 未知 type 时按条目兜底推断
  if (base.type === 'unknown') {
    const kinds = new Set(base.entries.map((e) => e.kind));
    if (kinds.has('video')) base.type = 'video';
    else if (kinds.has('web')) base.type = 'web';
    else if (kinds.has('texture') || byPath.has('scene.json')) base.type = 'scene';
  }

  // 预览图
  const previewCandidates = ['preview.jpg', 'preview.jpeg', 'preview.png', 'preview.gif', 'preview.webp'];
  let previewEntry = null;
  for (const n of previewCandidates) {
    if (byPath.has(n)) { previewEntry = byPath.get(n); break; }
  }
  if (!previewEntry) {
    previewEntry = base.entries.find((e) => e.kind === 'preview') || null;
  }
  if (previewEntry) {
    const buf = readEntryBuffer(filePath, previewEntry, PREVIEW_MAX_BYTES);
    const dims = buf ? imageDims(buf, path.extname(previewEntry.path)) : null;
    base.preview = { path: previewEntry.path, size: previewEntry.length, ...(dims || {}) };
    if (!buf) {
      base.preview.error = '预览图过大，跳过读取';
    } else if (!dims && previewEntry.length > 0) {
      base.issues.push({ level: 'warn', code: 'PREVIEW_INVALID', message: `预览图 ${previewEntry.path} 文件头无法识别，可能已损坏` });
    }
  }

  // 主视频：优先 project.file，其次最大的 mp4/webm 条目
  let mainVideo = null;
  const declaredRel = project && typeof project.file === 'string' ? normalizePath(project.file) : '';
  if (declaredRel && byPath.has(declaredRel)) {
    const e = byPath.get(declaredRel);
    if (mediaKindOf(e.path) === 'video' || VIDEO_EXT.has(path.extname(e.path).toLowerCase())) mainVideo = e;
  }
  if (!mainVideo) {
    const vids = base.entries.filter((e) => VIDEO_EXT.has(path.extname(e.path).toLowerCase()));
    if (vids.length) vids.sort((a, b) => b.length - a.length);
    if (vids[0]) mainVideo = vids[0];
  }
  if (declaredRel && !byPath.has(declaredRel) && base.hasProject && base.type !== 'application') {
    base.issues.push({ level: 'warn', code: 'FILE_MISSING', message: `project.json 引用的文件不存在：${declaredRel}` });
  }

  if (mainVideo) {
    const info = await inspectVideoEntry(filePath, mainVideo.absStart, mainVideo);
    const meta = await probeMp4Meta(filePath, mainVideo.absStart, info);
    const video = {
      path: mainVideo.path, size: mainVideo.length,
      ok: !!info.ok,
      skipped: !!info.skipped,
      reason: info.reason || '',
      faststart: !!info.faststart,
      tracks: Array.isArray(info.tracks) ? info.tracks.length : 0,
      width: meta.width, height: meta.height,
      durationSec: meta.durationSec, hasAudio: meta.hasAudio,
    };
    base.media = { video };
    if (meta.width && meta.height) { base.width = meta.width; base.height = meta.height; }
    base.durationSec = meta.durationSec;
    base.hasAudio = meta.hasAudio;
    if (!info.ok) {
      const isDeclared = declaredRel && mainVideo.path === declaredRel;
      const level = isDeclared || base.type === 'video' ? 'error' : 'warn';
      base.issues.push({ level, code: 'VIDEO_INVALID', message: `视频 ${mainVideo.path} 自检未通过：${info.reason || '容器结构损坏'}` });
    } else if (meta.width && meta.height && (meta.durationSec || meta.hasAudio)) {
      // 有完整元数据就不额外提示
    }
  } else if (base.type === 'video' && base.hasProject) {
    base.issues.push({ level: 'error', code: 'VIDEO_MISSING', message: '声明为视频类型，但容器里没有找到视频文件' });
  }

  // scene.json 合法性
  const sceneEntry = byPath.get('scene.json');
  if (sceneEntry) {
    const buf = readEntryBuffer(filePath, sceneEntry, PROJECT_MAX_BYTES);
    if (buf) {
      try {
        const parsed = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
        if (!parsed || typeof parsed !== 'object') throw new Error('不是 JSON 对象');
      } catch (e) {
        base.issues.push({ level: 'error', code: 'SCENE_INVALID', message: `scene.json 解析失败：${e.message}` });
      }
    }
  }

  // 抽检少量 TEX 头（只读小文件，避免大包预检卡顿）
  let texChecked = 0;
  for (const e of base.entries) {
    if (texChecked >= 4) break;
    if (e.kind !== 'texture' || e.length > TEX_INSPECT_MAX_BYTES || e.length < 16) continue;
    const buf = readEntryBuffer(filePath, e, TEX_INSPECT_MAX_BYTES);
    if (!buf) continue;
    texChecked++;
    try {
      const tex = require('./tex');
      const r = tex.inspectTex(buf);
      if (r.route === 'failed') {
        base.issues.push({ level: 'warn', code: 'TEX_INVALID', message: `纹理 ${e.path} 解析失败：${r.reason}` });
      }
    } catch (err) {
      base.issues.push({ level: 'warn', code: 'TEX_INVALID', message: `纹理 ${e.path} 解析异常：${err.message}` });
    }
  }

  base.entriesPreview = base.entries.slice(0, MAX_ENTRIES_PREVIEW).map((e) => ({
    path: e.path,
    size: e.length,
    kind: e.kind,
    media: mediaKindOf(e.path),
    replaceable: isReplaceablePath(e.path),
  }));
  const errors = base.issues.filter((i) => i.level === 'error');
  const warns = base.issues.filter((i) => i.level !== 'error');
  base.ok = errors.length === 0;
  base.installable = base.ok && base.magicCompatible && base.hasProject && base.type !== 'application' && base.type !== 'web';
  // 只有容器结构层面的问题能通过重建修好；project/scene/视频内容损坏需要重新下载或解包处理
  const STRUCTURAL_CODES = new Set(['HEADER_OVERFLOW', 'BAD_PATH', 'DUP_PATH', 'BAD_RANGE', 'OUT_OF_BOUNDS', 'MAGIC_PC', 'TRAILING_BYTES', 'OVERLAP']);
  // 至少要有可恢复的有效条目才谈得上重建（目录区整体越界时没有条目可救）
  base.repairable = base.entries.length > 0 && base.issues.some((i) => STRUCTURAL_CODES.has(i.code)) && !base.issues.some((i) => i.code === 'TOO_LARGE');
  base.errorCount = errors.length;
  base.warnCount = warns.length;
  return base;
}

/** 非 MPKG 成品的简单信息（成品库详情页复用同一结构） */
async function inspectOutput(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== '.mpkg') {
    let st = { size: 0, mtimeMs: 0 };
    try { st = fs.statSync(filePath); } catch { /* ignore */ }
    const out = {
      ok: st.size > 0, kind: ext === '.zip' ? 'zip' : 'file', file: path.basename(filePath), size: st.size, mtime: st.mtimeMs,
      title: path.basename(filePath, ext), type: ext === '.zip' ? 'raw' : 'unknown',
      issues: [], entries: [], entriesPreview: [], media: null, preview: null,
      entryCount: 0, width: 0, height: 0, durationSec: 0, hasAudio: false,
      installable: false, repairable: false,
    };
    if (ext === '.zip') {
      try {
        const oi = require('./outputinfo');
        out.type = await oi.detectZipType(filePath, path.basename(filePath));
        const names = await oi.listZipNames(filePath);
        out.entryCount = names.length;
        out.entriesPreview = names.slice(0, MAX_ENTRIES_PREVIEW).map((p) => ({ path: p, size: 0, kind: classifyEntry(p), media: mediaKindOf(p), replaceable: false }));
        if (!names.length) out.issues.push({ level: 'warn', code: 'ZIP_EMPTY', message: '无法读取 ZIP 目录，文件可能损坏' });
      } catch (e) {
        out.issues.push({ level: 'warn', code: 'ZIP_INVALID', message: `压缩包目录读取失败：${String((e && e.message) || e).slice(0, 150)}` });
      }
    }
    out.errorCount = out.issues.filter((i) => i.level === 'error').length;
    out.warnCount = out.issues.length - out.errorCount;
    out.hasProject = false;
    out.magic = '';
    out.magicCompatible = false;
    out.repairable = false;
    return out;
  }
  return inspectMpkg(filePath);
}

function isReplaceablePath(p) {
  const ext = path.extname(normalizePath(p)).toLowerCase();
  return REPLACE_EXT.has(ext);
}

function safeOutputExt(ext) {
  const raw = String(ext == null ? '' : ext).trim();
  const e = raw.startsWith('.') ? raw : `.${raw}`;
  // 容器里的条目扩展名完全不可信：只保留短 ASCII 扩展名，否则统一落成 .bin，避免 ENAMETOOLONG / 怪文件名
  return /^\.[A-Za-z0-9]{1,16}$/.test(e) ? e : '.bin';
}

function uniqueName(dir, stem, ext) {
  const cleanExt = safeOutputExt(ext);
  const cleanStem = String(stem || 'output').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').trim() || 'output';
  // 给 " (999)" 重名后缀和扩展名预留字节，按 UTF-8 截断避免中文长标题/超长扩展名触发 ENAMETOOLONG
  const baseStem = cleanStem;
  for (let i = 0; i < 1000; i++) {
    const suffix = i === 0 ? '' : ` (${i + 1})`;
    const budget = 255 - Buffer.byteLength(suffix + cleanExt, 'utf8');
    const useStem = truncateUtf8(baseStem, Math.max(1, budget)) || 'output';
    const name = `${useStem}${suffix}${cleanExt}`;
    if (Buffer.byteLength(name, 'utf8') > 255) continue;
    if (!fs.existsSync(path.join(dir, name))) return name;
  }
  throw httpError(409, '输出目录中同名文件过多');
}

function uniqueDir(dir, stem) {
  const clean = String(stem || 'output').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').trim() || 'output';
  const base = truncateUtf8(clean, Math.max(1, 255 - 16)) || 'output';
  for (let i = 0; i < 1000; i++) {
    const name = i === 0 ? `${base}_解包` : `${base}_解包 (${i + 1})`;
    const full = path.join(dir, name);
    try {
      // 直接原子创建目录：并发/预占同名时由 EEXIST 决定重试，不再先 exists 再 mkdir 产生竞争
      fs.mkdirSync(full, { recursive: false });
      return { name, full };
    } catch (e) {
      if (e && e.code === 'EEXIST') continue;
      throw e;
    }
  }
  throw httpError(409, '同名目录过多');
}

function tmpFileNear(dir, tag) {
  return path.join(dir, `.mpkgtool-${tag}-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`);
}

async function copyRange(srcFh, srcPos, dstFh, dstPos, length) {
  let remain = length;
  const buf = Buffer.allocUnsafe(Math.min(COPY_CHUNK, Math.max(1, length)));
  while (remain > 0) {
    const want = Math.min(buf.length, remain);
    const r = await srcFh.read(buf, 0, want, srcPos);
    const n = r.bytesRead;
    if (!n) throw new Error('读取源文件时提前到达末尾（文件可能被截断）');
    let written = 0;
    while (written < n) {
      const wr = await dstFh.write(buf, written, n - written, dstPos + written);
      if (!wr.bytesWritten) throw new Error('写入目标文件失败（磁盘可能已满）');
      written += wr.bytesWritten;
    }
    srcPos += n; dstPos += n; remain -= n;
  }
}

/** 流式写一个 MPKG 容器：entries 里每项带 srcPath/srcPos/length（外部文件从 0 读）。 */
async function writeContainerStream(outFile, entries, magic) {
  if (!isMobileMagic(magic) && magic !== pkgformat.MAGIC_PC) throw new Error('非法容器魔数');
  if (!Array.isArray(entries) || !entries.length) throw new Error('容器里没有可写出的条目');
  if (entries.length > 200000) throw new Error('条目数超过容器上限');
  const ordered = entries.slice().sort((a, b) => {
    if (a.path === 'project.json') return b.path === 'project.json' ? 0 : -1;
    if (b.path === 'project.json') return 1;
    return Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8'));
  });
  let total = 0;
  const seen = new Set();
  for (const e of ordered) {
    const bad = validateEntryPath(e.path);
    if (bad) throw new Error(`条目路径不安全：${e.path}（${bad}）`);
    e.path = normalizePath(e.path);
    if (seen.has(e.path)) throw new Error(`重复条目路径：${e.path}`);
    seen.add(e.path);
    if (!Number.isSafeInteger(e.length) || e.length < 0 || e.length > 0x7fffffff) {
      throw new Error(`条目 ${e.path} 大小超过 2 GiB 或非法`);
    }
    total += e.length;
    if (total > pkgformat.PKG_DATA_LIMIT) {
      throw httpError(400, `打包内容超过 mpkg 上限（2 GiB），无法重新打包`);
    }
  }

  const tmp = tmpFileNear(path.dirname(outFile), 'container');
  let outFh = null;
  const opened = new Map();
  try {
    outFh = await fsp.open(tmp, 'wx', 0o644);
    const writeAt = (buf, at) => {
      let done = 0;
      while (done < buf.length) done += fs.writeSync(outFh.fd, buf, done, buf.length - done, at + done);
    };
    const magicBuf = Buffer.from(magic, 'utf8');
    let cursor = 0;
    const magicLen = Buffer.alloc(4); magicLen.writeInt32LE(magicBuf.length, 0);
    writeAt(magicLen, cursor); cursor += 4;
    writeAt(magicBuf, cursor); cursor += magicBuf.length;
    const countBuf = Buffer.alloc(4); countBuf.writeInt32LE(ordered.length, 0);
    writeAt(countBuf, cursor); cursor += 4;
    const fieldPositions = [];
    for (const e of ordered) {
      const pb = Buffer.from(e.path, 'utf8');
      const bl = Buffer.alloc(4); bl.writeInt32LE(pb.length, 0);
      writeAt(bl, cursor); cursor += 4;
      writeAt(pb, cursor); cursor += pb.length;
      fieldPositions.push(cursor);
      cursor += 8; // offset/length 占位，数据写完后再回填
    }
    const dataStart = cursor;
    let dataOff = 0;
    for (let i = 0; i < ordered.length; i++) {
      const e = ordered[i];
      let srcFh = opened.get(e.srcPath);
      if (!srcFh) {
        srcFh = await fsp.open(e.srcPath, 'r');
        opened.set(e.srcPath, srcFh);
      }
      const srcPos = Number(e.srcPos) || 0;
      if (!Number.isSafeInteger(srcPos) || srcPos < 0) throw new Error(`条目 ${e.path} 的源偏移非法`);
      if (e.length > 0) await copyRange(srcFh, srcPos, outFh, dataStart + dataOff, e.length);
      const pair = Buffer.alloc(8);
      pair.writeInt32LE(dataOff, 0);
      pair.writeInt32LE(e.length, 4);
      writeAt(pair, fieldPositions[i]);
      dataOff += e.length;
    }
    try { fs.fsyncSync(outFh.fd); } catch { /* ignore */ }
    await outFh.close(); outFh = null;
    for (const fh of opened.values()) { try { await fh.close(); } catch { /* ignore */ } }
    opened.clear();
    // 最终文件必须不存在（上层用 uniqueName 选名），直接 rename
    await fsp.rename(tmp, outFile);
    return { size: dataStart + dataOff, dataStart, dataBytes: dataOff, entryCount: ordered.length };
  } catch (e) {
    if (outFh) { try { await outFh.close(); } catch { /* ignore */ } }
    for (const fh of opened.values()) { try { await fh.close(); } catch { /* ignore */ } }
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function entriesFromPackage(filePath, pkg, validEntries) {
  const dataStart = Number(pkg.dataStart) || 0;
  return validEntries.map((e) => ({
    path: e.path,
    srcPath: filePath,
    srcPos: dataStart + e.offset,
    length: e.length,
  }));
}

/** 修复常见坏包：错误魔数、越界/截断条目、非法路径、重复条目、重叠/尾部残渣。写新文件。 */
async function repairMpkg(filePath, outDir) {
  let st;
  try { st = fs.statSync(filePath); } catch { throw httpError(404, '成品不存在'); }
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) {
    throw httpError(400, `容器目录无法解析，无法自动修复：${String((e && e.message) || e).slice(0, 200)}`);
  }
  const chk = checkStructure(pkg, st.size);
  const before = await inspectMpkg(filePath);
  if (!before.repairable) {
    return {
      changed: false,
      name: path.basename(filePath),
      message: before.ok ? '预检未发现容器结构问题，无需修复' : '容器目录结构没有可自动修复的问题（其余内容损坏需要重新下载或手动处理）',
      inspect: before,
    };
  }
  if (!chk.entries.length) throw httpError(400, '没有可恢复的有效条目，无法修复');
  const stem = path.basename(filePath, path.extname(filePath));
  const ext = path.extname(filePath).toLowerCase() === '.mpkg' ? '.mpkg' : '.mpkg';
  const desired = `${stem}_fixed${ext}`;
  // 若同名是同一份文件？这里永远写新名字，避免覆盖原成品
  const name = uniqueName(outDir, desired.slice(0, -ext.length), ext);
  const outFile = path.join(outDir, name);
  const magic = isMobileMagic(String(pkg.magic)) ? String(pkg.magic) : pkgformat.MAGIC_MOBILE;
  const entries = entriesFromPackage(filePath, pkg, chk.entries);
  await writeContainerStream(outFile, entries, magic);
  const after = await inspectMpkg(outFile);
  const removed = chk.invalidEntries.map((x) => x.path || `#${x.index + 1}`);
  if (!after.ok) {
    // 极端情况（比如 project.json 损坏）：保留修复产物但标出问题，由调用方提示
  }
  return {
    changed: true,
    name,
    original: path.basename(filePath),
    magic,
    removedEntries: removed,
    trailingBytesDropped: chk.stats.trailingBytes,
    inspect: after,
    message: after.ok
      ? `已修复为 ${name}${removed.length ? `，跳过 ${removed.length} 个损坏条目` : ''}`
      : `已重建为 ${name}，但仍有未解决的问题：${(after.issues.find((i) => i.level === 'error') || {}).message || '见预检结果'}`,
  };
}

function findEntry(entries, selector) {
  const raw = String(selector == null ? '' : selector);
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < entries.length) return entries[idx];
  }
  const norm = normalizePath(raw);
  return entries.find((e) => e.path === norm) || null;
}

/** 提取单个条目到输出目录（流式），desiredStem 省略时自动生成。 */
async function extractEntry(filePath, entrySelector, outDir, opts = {}) {
  const st = fs.statSync(filePath);
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) { throw httpError(400, `容器目录无法解析：${String(e.message || e).slice(0, 160)}`); }
  const chk = checkStructure(pkg, st.size);
  const entry = findEntry(chk.entries, entrySelector);
  if (!entry) {
    const invalid = chk.invalidEntries.find((x) => x.path === normalizePath(String(entrySelector)));
    throw invalid ? httpError(400, `条目损坏，无法提取：${invalid.reason}`) : httpError(404, '容器里没有这个条目');
  }
  const base = path.basename(entry.path) || 'entry.bin';
  const ext = path.extname(base) || '.bin';
  const stemBase = path.basename(filePath, path.extname(filePath));
  let stem;
  if (opts.stem) stem = String(opts.stem);
  else if (entry.path === 'project.json') stem = `${stemBase}_project`;
  else if (entry.kind === 'preview') stem = `${stemBase}_preview`;
  else if (entry.kind === 'video') stem = `${stemBase}_video`;
  else stem = `${stemBase}_${path.basename(base, ext).slice(0, 40)}`;
  const free = freeBytes(outDir);
  if (free !== null && free < entry.length + 16 * 1024 * 1024) {
    throw httpError(507, `存储空间不足：提取该文件需要 ${humanBytes(entry.length)}`);
  }
  const name = uniqueName(outDir, stem, ext);
  const outFile = path.join(outDir, name);
  const tmp = tmpFileNear(outDir, 'extract');
  let srcFh = null, dstFh = null;
  try {
    srcFh = await fsp.open(filePath, 'r');
    dstFh = await fsp.open(tmp, 'wx', 0o644);
    await copyRange(srcFh, entry.absStart, dstFh, 0, entry.length);
    try { fs.fsyncSync(dstFh.fd); } catch { /* ignore */ }
    await dstFh.close(); dstFh = null;
    await srcFh.close(); srcFh = null;
    await fsp.rename(tmp, outFile);
  } catch (e) {
    if (srcFh) { try { await srcFh.close(); } catch { /* ignore */ } }
    if (dstFh) { try { await dstFh.close(); } catch { /* ignore */ } }
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
  return { file: name, entry: entry.path, size: entry.length, kind: entry.kind };
}

/** 提取主图/主视频（成品库工具箱的一键按钮）。 */
async function extractMain(filePath, which, outDir) {
  const st = fs.statSync(filePath);
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) { throw httpError(400, `容器目录无法解析：${String(e.message || e).slice(0, 160)}`); }
  const chk = checkStructure(pkg, st.size);
  const byPath = new Map(chk.entries.map((e) => [e.path, e]));
  let target = null;
  let stem = '';
  const baseStem = path.basename(filePath, path.extname(filePath));
  if (which === 'preview') {
    target = chk.entries.find((e) => e.kind === 'preview') || null;
    stem = `${baseStem}_preview`;
    if (!target) throw httpError(404, '容器里没有预览图');
  } else if (which === 'video') {
    let project = null;
    const pe = byPath.get('project.json');
    if (pe) {
      const buf = readEntryBuffer(filePath, pe, PROJECT_MAX_BYTES);
      if (buf) { try { project = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch { /* ignore */ } }
    }
    const declared = project && typeof project.file === 'string' ? normalizePath(project.file) : '';
    if (declared && byPath.has(declared) && VIDEO_EXT.has(path.extname(declared).toLowerCase())) target = byPath.get(declared);
    if (!target) {
      const vids = chk.entries.filter((e) => VIDEO_EXT.has(path.extname(e.path).toLowerCase()));
      vids.sort((a, b) => b.length - a.length);
      target = vids[0] || null;
    }
    if (!target) throw httpError(404, '容器里没有视频文件');
    const ext = path.extname(target.path) || '.mp4';
    stem = `${baseStem}_video`;
  } else {
    throw httpError(400, '只支持提取 preview 或 video');
  }
  return extractEntry(filePath, target.path, outDir, { stem });
}

/** 把整个容器解包到一个新目录（不覆盖已有目录；跳过损坏条目）。 */
async function unpackMpkg(filePath, outDir) {
  const st = fs.statSync(filePath);
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) { throw httpError(400, `容器目录无法解析：${String(e.message || e).slice(0, 160)}`); }
  const chk = checkStructure(pkg, st.size);
  if (!chk.entries.length) throw httpError(400, '没有可解包的有效条目');
  const total = chk.entries.reduce((s, e) => s + e.length, 0);
  if (total > MAX_UNPACK_BYTES || (st.size > 0 && total > st.size * 2 + 16 * 1024 * 1024)) {
    throw httpError(400, '容器条目数据总量异常（可能存在重叠放大），拒绝解包');
  }
  const free = freeBytes(outDir);
  if (free !== null && free < total + 64 * 1024 * 1024) {
    throw httpError(507, `存储空间不足：全部解包需要约 ${humanBytes(total)}`);
  }
  const { name, full } = uniqueDir(outDir, path.basename(filePath, path.extname(filePath)));
  const srcFh = await fsp.open(filePath, 'r');
  let written = 0;
  const skipped = [];
  const conflictCodes = new Set(['EEXIST', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG', 'ELOOP']);
  try {
    for (const e of chk.entries) {
      const parts = String(e.path || '').split('/');
      if (parts.some((part) => Buffer.byteLength(part, 'utf8') > 255)) {
        skipped.push({ path: e.path, reason: '文件名组件过长' });
        continue;
      }
      let dest;
      try { dest = pkgformat.safeJoin(full, e.path); } catch { skipped.push({ path: e.path, reason: '路径不安全' }); continue; }
      const resolved = path.resolve(dest);
      if (resolved !== path.resolve(full) && !resolved.startsWith(path.resolve(full) + path.sep)) {
        skipped.push({ path: e.path, reason: '路径越界' }); continue;
      }
      let dstFh = null;
      let created = false;
      try {
        await fsp.mkdir(path.dirname(resolved), { recursive: true });
        dstFh = await fsp.open(resolved, 'wx', 0o644);
        created = true;
        if (e.length > 0) await copyRange(srcFh, e.absStart, dstFh, 0, e.length);
        await dstFh.close(); dstFh = null;
        written++;
      } catch (err) {
        if (dstFh) { try { await dstFh.close(); } catch { /* ignore */ } }
        if (created) { try { await fsp.unlink(resolved); } catch { /* ignore */ } }
        if (err && conflictCodes.has(err.code)) {
          // 文件/目录同名冲突、重复条目、单段名称超长：只跳过坏条目，不能让整个解包报 500 并清空已解出的文件
          skipped.push({ path: e.path, reason: err.code === 'ENAMETOOLONG' ? '文件名组件过长' : '路径冲突' });
          continue;
        }
        throw err;
      }
    }
  } catch (e) {
    try { await srcFh.close(); } catch { /* ignore */ }
    try { await fsp.rm(full, { recursive: true, force: true }); } catch { /* ignore */ }
    throw e;
  }
  try { await srcFh.close(); } catch { /* ignore */ }
  for (const x of chk.invalidEntries) skipped.push({ path: x.path || `#${x.index + 1}`, reason: x.reason });
  return { dir: name, entries: written, skipped, inspect: null };
}

/** 校验替换文件：与目标条目同扩展名；MP4 还要求自检通过。 */
function validateReplacement(entryPath, newFilePath) {
  const targetExt = path.extname(entryPath).toLowerCase();
  const srcExt = path.extname(newFilePath).toLowerCase();
  const same = targetExt === srcExt
    || (['.jpg', '.jpeg'].includes(targetExt) && ['.jpg', '.jpeg'].includes(srcExt));
  if (!same) {
    throw httpError(400, `替换文件类型不匹配：目标条目是 ${targetExt || '无扩展名'}，选择的是 ${srcExt || '无扩展名'}`);
  }
  let st;
  try { st = fs.statSync(newFilePath); } catch { throw httpError(400, '替换文件不存在'); }
  if (!st.isFile()) throw httpError(400, '替换文件不是普通文件');
  if (st.size <= 0) throw httpError(400, '替换文件为空');
  if (st.size > 0x7fffffff) throw httpError(400, '替换文件超过 2 GiB，无法写入容器');
  return { size: st.size, ext: srcExt, mtimeMs: st.mtimeMs };
}

async function validateReplacementMedia(entryPath, newFilePath) {
  const st = validateReplacement(entryPath, newFilePath);
  const ext = st.ext;
  if (ext === '.mp4' || ext === '.m4v') {
    const fd = fs.openSync(newFilePath, 'r');
    let res;
    try {
      res = await mp4check.inspectFile(async (pos, len) => readExact(fd, pos, len), st.size);
    } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (!res || !res.ok) {
      throw httpError(400, `替换视频自检未通过：${(res && res.reason) || 'MP4 容器损坏'}`);
    }
  } else if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'].includes(ext)) {
    const fd = fs.openSync(newFilePath, 'r');
    let head;
    try { head = readExact(fd, 0, Math.min(st.size, 65536)); } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (!imageDims(head, ext)) throw httpError(400, '替换图片文件头无法识别');
  }
  return st;
}

/** 替换一个媒体条目并重打包成新成品（保留原包，新文件不覆盖）。 */
async function replaceMedia(filePath, entrySelector, newFilePath, outDir) {
  const st = fs.statSync(filePath);
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) { throw httpError(400, `容器目录无法解析：${String(e.message || e).slice(0, 160)}`); }
  const chk = checkStructure(pkg, st.size);
  const entry = findEntry(chk.entries, entrySelector);
  if (!entry) throw httpError(404, '容器里没有要替换的条目');
  if (!isReplaceablePath(entry.path)) throw httpError(400, '只支持替换媒体条目（视频/图片/纹理/音频）');
  if (entry.kind === 'preview' && !['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(path.extname(entry.path).toLowerCase())) {
    throw httpError(400, '预览图格式不支持替换');
  }
  const rep = await validateReplacementMedia(entry.path, newFilePath);

  const entries = entriesFromPackage(filePath, pkg, chk.entries);
  const idx = entries.findIndex((e) => e.path === entry.path);
  if (idx < 0) throw httpError(404, '容器里没有要替换的条目');
  const total = entries.reduce((s, e) => s + e.length, 0) - entries[idx].length + rep.size;
  if (total > pkgformat.PKG_DATA_LIMIT) throw httpError(400, '替换后总大小超过 mpkg 2 GiB 上限');
  entries[idx] = { path: entry.path, srcPath: newFilePath, srcPos: 0, length: rep.size };

  const magic = isMobileMagic(String(pkg.magic)) ? String(pkg.magic) : pkgformat.MAGIC_MOBILE;
  const baseStem = path.basename(filePath, path.extname(filePath));
  const name = uniqueName(outDir, `${baseStem}_edit`, '.mpkg');
  const outFile = path.join(outDir, name);
  await writeContainerStream(outFile, entries, magic);
  const after = await inspectMpkg(outFile);
  if (!after.ok) {
    try { fs.unlinkSync(outFile); } catch { /* ignore */ }
    throw httpError(400, `重新打包后预检未通过：${(after.issues.find((i) => i.level === 'error') || {}).message || '未知错误'}`);
  }
  return {
    name,
    original: path.basename(filePath),
    entry: entry.path,
    magic,
    size: after.size,
    inspect: after,
    message: `已替换 ${entry.path} 并生成 ${name}`,
  };
}

/** 导入外部 .mpkg：只允许调用方先拷进暂存目录的文件，复制到成品目录并保留原文件名。 */
async function importMpkg(stagedPath, outDir, opts = {}) {
  const st = fs.statSync(stagedPath);
  if (!st.isFile()) throw httpError(400, '导入来源不是文件');
  const rawName = String(opts.name || path.basename(stagedPath) || '');
  if (!rawName.toLowerCase().endsWith('.mpkg')) throw httpError(400, '只支持导入 .mpkg 文件');
  if (st.size <= 0) throw httpError(400, '文件为空（0 字节）');
  if (st.size > MAX_IMPORT_BYTES) throw httpError(400, `文件过大（${humanBytes(st.size)}），超过 3 GiB 上限`);
  let base = path.basename(rawName).replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  base = truncateFileName(base, 255);
  if (!base.toLowerCase().endsWith('.mpkg')) base = truncateFileName(`${base}.mpkg`, 255);
  if (!base || base === '.mpkg') base = 'imported.mpkg';
  const free = freeBytes(outDir);
  if (free !== null && free < st.size + 64 * 1024 * 1024) {
    throw httpError(507, `存储空间不足：导入需要 ${humanBytes(st.size)}，当前剩余 ${humanBytes(free)}`);
  }
  const name = uniqueName(outDir, base.slice(0, -5), '.mpkg');
  const outFile = path.join(outDir, name);
  const tmp = tmpFileNear(outDir, 'import');
  const srcFh = await fsp.open(stagedPath, 'r');
  let dstFh = null;
  let srcClosed = false;
  try {
    dstFh = await fsp.open(tmp, 'wx', 0o644);
    await copyRange(srcFh, 0, dstFh, 0, st.size);
    try { fs.fsyncSync(dstFh.fd); } catch { /* ignore */ }
    await dstFh.close(); dstFh = null;
    await srcFh.close(); srcClosed = true;
    await fsp.rename(tmp, outFile);
  } catch (e) {
    if (!srcClosed) { try { await srcFh.close(); } catch { /* ignore */ } }
    if (dstFh) { try { await dstFh.close(); } catch { /* ignore */ } }
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
  const inspect = await inspectMpkg(outFile);
  if (!inspect.ok) {
    try { await fsp.unlink(outFile); } catch { /* ignore */ }
    const firstErr = (inspect.issues || []).find((x) => x.level === 'error') || (inspect.issues || [])[0];
    throw httpError(422, `不是有效的 MPKG 容器${firstErr && firstErr.message ? `：${firstErr.message}` : ''}`);
  }
  return { name, size: st.size, inspect, message: `已导入 ${name}` };
}

module.exports = {
  inspectMpkg,
  inspectOutput,
  repairMpkg,
  extractEntry,
  extractMain,
  unpackMpkg,
  replaceMedia,
  validateReplacement,
  importMpkg,
  isReplaceablePath,
  classifyEntry,
  validateEntryPath,
  checkStructure,
  _writeContainerStream: writeContainerStream,
};