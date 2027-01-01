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
const MAX_ENTRIES_PREVIEW = 5000;
const MAX_UNPACK_BYTES = 3 * 1024 * 1024 * 1024;
const MAX_IMPORT_BYTES = 3 * 1024 * 1024 * 1024;
const TEX_EXPORT_MAX_BYTES = 128 * 1024 * 1024;
const TEX_EXPORT_MAX_RGBA_BYTES = 64 * 1024 * 1024;
const ZIP_MEDIA_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const TEXT_PREVIEW_MAX_LINES = 100;
const TEXT_PREVIEW_MAX_BYTES = 256 * 1024;

const VIDEO_EXT = new Set(['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi', '.wmv']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.opus']);
const TEXT_PREVIEW_EXT = new Set([
  '.txt', '.log', '.json', '.scene', '.xml', '.yml', '.yaml', '.md', '.markdown',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss', '.less', '.html', '.htm', '.svg',
  '.frag', '.vert', '.vsfrag', '.vs', '.fs', '.glsl', '.hlsl',
  '.py', '.kt', '.kts', '.java', '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp', '.rs', '.go',
  '.sh', '.bat', '.ps1', '.gradle', '.properties', '.ini', '.cfg', '.conf', '.toml',
  '.csv', '.tsv', '.srt', '.vtt',
]);
const TEXT_PREVIEW_NAMES = new Set(['license', 'readme', 'makefile', 'dockerfile']);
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

/** 文件结构里该条目点击后的查看方式：text 内嵌预览；image/video/audio/texture 交给系统查看器 */
function previewKindFor(p) {
  const lower = normalizePath(p).toLowerCase();
  const kind = classifyEntry(lower);
  if (kind === 'texture') return 'texture';
  if (kind === 'image' || kind === 'preview') return 'image';
  if (kind === 'video') return 'video';
  if (kind === 'audio') return 'audio';
  const base = lower.split('/').pop() || '';
  if (TEXT_PREVIEW_NAMES.has(base) || TEXT_PREVIEW_EXT.has(path.extname(base))) return 'text';
  return '';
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

/** 给界面文件树/媒体区用的轻量条目元数据（不暴露包内偏移） */
function entryMeta(e) {
  const isTex = e.kind === 'texture';
  return {
    path: e.path,
    size: e.length || 0,
    kind: e.kind,
    media: mediaKindOf(e.path),
    replaceable: isReplaceablePath(e.path),
    decode: isTex,
    view: previewKindFor(e.path),
  };
}

function isMacMetadata(relPath) {
  const low = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  const base = low.split('/').pop() || '';
  return /(^|\/)__macosx(\/|$)/.test(low) || base === '.ds_store';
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

  base.entriesPreview = base.entries.slice(0, MAX_ENTRIES_PREVIEW).map(entryMeta);
  base.entriesTruncated = base.entries.length > MAX_ENTRIES_PREVIEW;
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
        const zipimport = require('./zipimport');
        const dir = await zipimport.readZipDirectory(filePath);
        const files = dir.entries.filter((e) => !e.isDir && !isMacMetadata(e.path));
        out.entryCount = files.length;
        out.entriesPreview = files.slice(0, MAX_ENTRIES_PREVIEW).map((e) => {
          const m = entryMeta({ path: e.path, length: e.uncompressedSize, kind: classifyEntry(e.path) });
          m.replaceable = false;
          return m;
        });
        out.entriesTruncated = files.length > MAX_ENTRIES_PREVIEW;
        if (!files.length) out.issues.push({ level: 'warn', code: 'ZIP_EMPTY', message: '压缩包里没有文件' });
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

function dirStem(stem) {
  const clean = String(stem || 'output').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').trim() || 'output';
  return truncateUtf8(clean, Math.max(1, 255 - 16)) || 'output';
}

function uniqueDir(dir, stem, suffix = '_解包') {
  const base = dirStem(stem);
  for (let i = 0; i < 1000; i++) {
    const name = i === 0 ? `${base}${suffix}` : `${base}${suffix} (${i + 1})`;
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

/** 同一个项目的重复解码复用同一目录；目录名被文件/符号链接占用时才退回递增后缀。 */
function reuseOrCreateDir(dir, stem, suffix) {
  const name = `${dirStem(stem)}${suffix}`;
  const full = path.join(dir, name);
  try {
    const st = fs.lstatSync(full);
    if (st.isDirectory()) return { name, full, created: false };
    return { ...uniqueDir(dir, stem, suffix), created: true };
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  try {
    fs.mkdirSync(full, { recursive: false });
    return { name, full, created: true };
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      try {
        if (fs.lstatSync(full).isDirectory()) return { name, full, created: false };
      } catch { /* 按冲突回退 */ }
      return { ...uniqueDir(dir, stem, suffix), created: true };
    }
    throw e;
  }
}


/** 工具箱项目根目录：以完整成品文件名（含扩展名）复用同一个根文件夹，内部再分 raw/ 与 decoded/。 */
function projectRootDir(outDir, filePath) {
  const fileName = path.basename(filePath) || 'output';
  return reuseOrCreateDir(outDir, fileName, '');
}

/** 确保项目根目录下的 raw/decoded 子目录是真实目录（拒绝被文件/符号链接占用），复用已有目录。 */
function ensureProjectSubdir(outDir, filePath, sub) {
  const root = projectRootDir(outDir, filePath);
  const full = path.join(root.full, sub);
  let st = null;
  try { st = fs.lstatSync(full); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  if (st) {
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw httpError(409, `工具箱输出目录被非目录占用（${root.name}/${sub}），请在「清理」中清除工具箱后重试`);
    }
    return { root: root.name, rootFull: root.full, name: `${root.name}/${sub}`, full, created: false };
  }
  try {
    fs.mkdirSync(full, { recursive: false });
    return { root: root.name, rootFull: root.full, name: `${root.name}/${sub}`, full, created: true };
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      try {
        const st2 = fs.lstatSync(full);
        if (st2.isDirectory() && !st2.isSymbolicLink()) {
          return { root: root.name, rootFull: root.full, name: `${root.name}/${sub}`, full, created: false };
        }
      } catch { /* fallthrough */ }
      throw httpError(409, `工具箱输出目录被非目录占用（${root.name}/${sub}），请在「清理」中清除工具箱后重试`);
    }
    throw e;
  }
}

function conflictError(e, msg) {
  const codes = new Set(['EISDIR', 'ENOTDIR', 'EEXIST', 'ENOTEMPTY', 'ELOOP', 'ENAMETOOLONG']);
  if (e && codes.has(e.code)) return httpError(409, msg || '输出路径与已有文件冲突，请在「清理」中清除工具箱后重试');
  return e;
}

/** 把包内条目路径映射到项目 raw/ 下的安全落盘路径；超长/畸形组件回退到安全短文件名。 */
function rawEntryTarget(rootFull, entryPath) {
  const norm = normalizePath(entryPath);
  const parts = norm.split('/');
  let rel = norm;
  const safeSegs = parts.length > 0 && parts.every((seg) => seg && seg !== '.' && seg !== '..' && Buffer.byteLength(seg, 'utf8') <= 255);
  if (!safeSegs) {
    const base = path.basename(norm) || 'entry.bin';
    const ext = path.extname(base) || '.bin';
    const cleanExt = safeOutputExt(ext);
    const stemRaw = path.basename(base, ext).slice(0, 40) || 'entry';
    const cleanStem = stemRaw.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').trim() || 'entry';
    const useStem = truncateUtf8(cleanStem, Math.max(1, 255 - Buffer.byteLength(cleanExt, 'utf8'))) || 'entry';
    rel = `${useStem}${cleanExt}`;
  }
  const dest = pkgformat.safeJoin(rootFull, rel);
  const resolved = path.resolve(dest);
  const rootResolved = path.resolve(rootFull);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) throw httpError(400, '条目路径越界');
  return { rel, resolved };
}

/** 以流式复制把一个条目写入项目 raw/（同名覆盖，临时文件原子改名）。 */
async function copyEntryToProjectRaw(filePath, entry, outDir, tag = 'preview') {
  const raw = ensureProjectSubdir(outDir, filePath, 'raw');
  const target = rawEntryTarget(raw.full, entry.path);
  const tmp = tmpFileNear(raw.full, tag);
  let srcFh = null, dstFh = null;
  try {
    await fsp.mkdir(path.dirname(target.resolved), { recursive: true });
    srcFh = await fsp.open(filePath, 'r');
    dstFh = await fsp.open(tmp, 'wx', 0o644);
    await copyRange(srcFh, entry.absStart, dstFh, 0, entry.length);
    try { fs.fsyncSync(dstFh.fd); } catch { /* ignore */ }
    await dstFh.close(); dstFh = null;
    await srcFh.close(); srcFh = null;
    await fsp.rename(tmp, target.resolved);
  } catch (e) {
    if (dstFh) { try { await dstFh.close(); } catch { /* ignore */ } }
    if (srcFh) { try { await srcFh.close(); } catch { /* ignore */ } }
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw conflictError(e, '输出路径与已有文件冲突，请在「清理」中清除工具箱后重试');
  }
  return { raw, rel: target.rel, resolved: target.resolved };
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
async function extractEntry(filePath, entrySelector, outDir) {
  const st = fs.statSync(filePath);
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) { throw httpError(400, `容器目录无法解析：${String(e.message || e).slice(0, 160)}`); }
  const chk = checkStructure(pkg, st.size);
  const entry = findEntry(chk.entries, entrySelector);
  if (!entry) {
    const invalid = chk.invalidEntries.find((x) => x.path === normalizePath(String(entrySelector)));
    throw invalid ? httpError(400, `条目损坏，无法提取：${invalid.reason}`) : httpError(404, '容器里没有这个条目');
  }
  const free = freeBytes(outDir);
  if (free !== null && free < entry.length + 16 * 1024 * 1024) {
    throw httpError(507, `存储空间不足：提取该文件需要 ${humanBytes(entry.length)}`);
  }
  const copied = await copyEntryToProjectRaw(filePath, entry, outDir, 'extract');
  return { file: `${copied.raw.name}/${copied.rel}`, dir: copied.raw.name, entry: entry.path, size: entry.length, kind: entry.kind };
}

function quickTexHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 46) return null;
  const idx = buf.indexOf('TEXI0001');
  if (idx < 0) return null;
  const off = idx + 9; // 8 字节 magic + NUL
  if (off + 28 > buf.length) return null;
  const format = buf.readInt32LE(off);
  const flags = buf.readInt32LE(off + 4);
  const textureWidth = buf.readInt32LE(off + 8);
  const textureHeight = buf.readInt32LE(off + 12);
  const imageWidth = buf.readInt32LE(off + 16);
  const imageHeight = buf.readInt32LE(off + 20);
  const width = imageWidth > 0 ? imageWidth : textureWidth;
  const height = imageHeight > 0 ? imageHeight : textureHeight;
  if (!(width > 0 && height > 0 && width <= 65536 && height <= 65536)) return null;
  return { format, flags, width, height };
}

function collectTextureRefs(value, refs, limit = 2000, depth = 0) {
  if (!value || refs.size >= limit || depth > 32) return;
  if (typeof value === 'string') {
    const norm = normalizePath(value.trim());
    if (/\.tex$/i.test(norm)) refs.add(norm);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectTextureRefs(v, refs, limit, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value)) collectTextureRefs(v, refs, limit, depth + 1);
  }
}

function collectMaterialAndTextureRefs(value, out, limit = 2000, depth = 0) {
  if (!value || out.size >= limit || depth > 32) return;
  if (typeof value === 'string') {
    const norm = normalizePath(value.trim());
    if (/\.(json|tex)$/i.test(norm) && /^(materials|textures)\//i.test(norm)) out.add(norm);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectMaterialAndTextureRefs(v, out, limit, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value)) collectMaterialAndTextureRefs(v, out, limit, depth + 1);
  }
}

function sceneObjectArea(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  if (obj.visible === false || obj.visible === 'false' || obj.visible === 0) return 0;
  let area = 1;
  if (Array.isArray(obj.size) && obj.size.length >= 2) {
    const w = Math.abs(Number(obj.size[0]) || 0);
    const h = Math.abs(Number(obj.size[1]) || 0);
    if (w > 0 && h > 0) area = w * h;
  }
  if (Array.isArray(obj.scale) && obj.scale.length >= 2) {
    const sx = Math.abs(Number(obj.scale[0]) || 0);
    const sy = Math.abs(Number(obj.scale[1]) || 0);
    if (sx > 0 && sy > 0) area *= sx * sy;
  }
  return area;
}

function collectSceneObjects(list, materialArea, limit = 4000, depth = 0) {
  if (!Array.isArray(list) || depth > 32) return;
  for (const obj of list.slice(0, limit)) {
    if (!obj || typeof obj !== 'object') continue;
    if (typeof obj.material === 'string' && obj.material.trim()) {
      const m = normalizePath(obj.material.trim());
      const area = sceneObjectArea(obj);
      materialArea.set(m, Math.max(materialArea.get(m) || 0, area));
    }
    if (Array.isArray(obj.subobjects)) collectSceneObjects(obj.subobjects, materialArea, limit, depth + 1);
    if (Array.isArray(obj.objects)) collectSceneObjects(obj.objects, materialArea, limit, depth + 1);
  }
}

function textureNameMultiplier(relPath) {
  const base = String(relPath || '').split('/').pop().toLowerCase().replace(/\.[a-z0-9]+$/, '');
  const tokens = base.split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean);
  let mul = 1;
  const bg = tokens.some((x) => ['background', 'bg', 'backdrop', 'sky', 'cover', 'wallpaper', 'main', 'hero', 'poster', 'scene', '背景', '主图', '场景'].includes(x));
  const small = tokens.some((x) => ['icon', 'logo', 'mask', 'normal', 'rough', 'roughness', 'metal', 'spec', 'noise', 'particle', 'glow', 'shadow', 'height', '图标', '遮罩', '法线'].includes(x));
  if (bg) mul *= 1.6;
  if (small) mul *= 0.25;
  return mul;
}

/**
 * 场景主图选取：优先 scene.json 里大面积/可见图层引用的材质纹理，其次分辨率与面积最大的静态纹理。
 * 返回条目对象；没有静态纹理时返回 null。不把 preview 缩略图算进来。
 */
async function pickSceneMainTexture(filePath, entries, byPath) {
  const texEntries = entries.filter((e) => e.kind === 'texture' && e.length > 0);
  if (!texEntries.length) return null;
  const sceneEntry = byPath.get('scene.json');
  let scene = null;
  if (sceneEntry && sceneEntry.length <= PROJECT_MAX_BYTES) {
    const buf = readEntryBuffer(filePath, sceneEntry, PROJECT_MAX_BYTES);
    if (buf) { try { scene = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch { /* ignore */ } }
  }
  const materialArea = new Map();
  const refPaths = new Set();
  if (scene) {
    try {
      collectSceneObjects(scene.objects, materialArea);
      collectMaterialAndTextureRefs(scene, refPaths);
    } catch { /* 恶意/畸形深嵌套 scene.json 退化为按纹理大小挑选 */ }
  }
  const texWeight = new Map();
  const addRef = (p, w) => {
    if (!byPath.has(p)) return;
    if (byPath.get(p).kind !== 'texture') return;
    const cur = texWeight.get(p) || { ref: false, area: 0 };
    cur.ref = true;
    cur.area = Math.max(cur.area, w || 0);
    texWeight.set(p, cur);
  };
  for (const p of refPaths) {
    if (/\.tex$/i.test(p)) addRef(p, 1);
  }
  // 读取 scene 引用的材质 JSON，以及 materials/ 下所有材质 JSON（限量，避免大包预检卡顿）
  const matEntries = [];
  const seenMat = new Set();
  for (const p of refPaths) {
    if (!/\.json$/i.test(p)) continue;
    const e = byPath.get(p);
    if (e && !seenMat.has(p) && e.length <= PROJECT_MAX_BYTES && matEntries.length < 200) {
      seenMat.add(p); matEntries.push(e);
    }
  }
  for (const e of texEntries.concat(entries.filter((x) => x.kind === 'scene' && /^materials\/.*\.json$/i.test(x.path)))) {
    if (e.kind !== 'scene' || !/^materials\/.*\.json$/i.test(e.path)) continue;
    if (seenMat.has(e.path) || e.length > PROJECT_MAX_BYTES || matEntries.length >= 200) continue;
    seenMat.add(e.path); matEntries.push(e);
  }
  for (const me of matEntries) {
    const buf = readEntryBuffer(filePath, me, PROJECT_MAX_BYTES);
    if (!buf) continue;
    let obj;
    try { obj = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch { continue; }
    const refs = new Set();
    try { collectTextureRefs(obj, refs); } catch { continue; }
    for (const p of refs) addRef(p, materialArea.get(me.path) || 0);
  }

  const fd = fs.openSync(filePath, 'r');
  let best = null;
  try {
    for (const e of texEntries) {
      const headBuf = readExact(fd, e.absStart, Math.min(e.length, 64));
      const h = quickTexHeader(headBuf);
      if (!h) continue;
      const isVideo = (h.flags & 32) !== 0;
      const animated = (h.flags & 4) !== 0;
      const pixels = h.width * h.height;
      const ref = texWeight.get(e.path);
      let score = Math.max(1, (ref && ref.area) || 0) * pixels;
      score *= textureNameMultiplier(e.path);
      if (ref) score *= ref.ref ? 1.25 : 0.75;
      if (isVideo) score *= 0.05;
      if (animated) score *= 0.6;
      // 分辨率/像素面积是次要但稳定的兜底因素
      score += pixels * 0.01 + Math.min(e.length, 50 * 1024 * 1024) * 0.0001;
      if (!best || score > best.score) best = { entry: e, score, width: h.width, height: h.height };
    }
  } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
  return best;
}

/** 场景类型：导出主图纹理原始 .tex 到项目 raw/，解码图片/视频到项目 decoded/，均保留相对目录 */
async function extractSceneMain(filePath, outDir) {
  const st = fs.statSync(filePath);
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) { throw httpError(400, `容器目录无法解析：${String(e.message || e).slice(0, 160)}`); }
  const chk = checkStructure(pkg, st.size);
  const byPath = new Map(chk.entries.map((e) => [e.path, e]));
  let project = null;
  const pe = byPath.get('project.json');
  if (pe && pe.length <= PROJECT_MAX_BYTES) {
    const buf = readEntryBuffer(filePath, pe, PROJECT_MAX_BYTES);
    if (buf) { try { project = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch { /* ignore */ } }
  }
  const isScene = (project && String(project.type || '').toLowerCase() === 'scene') || byPath.has('scene.json');
  if (!isScene) throw httpError(400, '仅场景类型成品支持提取场景主图');
  const picked = await pickSceneMainTexture(filePath, chk.entries, byPath);
  if (!picked) throw httpError(404, '场景里没有可提取的纹理主图');
  const target = picked.entry;
  // 原始 TEX 落在 raw/，解码图片落在 decoded/，避免同名覆盖和查看/解码混在一起
  const copied = await copyEntryToProjectRaw(filePath, target, outDir, 'main');
  const relOriginal = copied.rel;

  let decoded = false;
  let imageFile = '';
  let decodeError = '';
  let decodedExt = '';
  let decodedDirName = '';
  if (target.length > TEX_EXPORT_MAX_BYTES) {
    decodeError = `纹理文件 ${humanBytes(target.length)} 超过解码上限 ${humanBytes(TEX_EXPORT_MAX_BYTES)}`;
  } else {
    const buf = readEntryBuffer(filePath, target, TEX_EXPORT_MAX_BYTES);
    if (!buf) decodeError = '纹理读取失败';
    else {
      try {
        const texlib = require('./tex');
        const img = texlib.texToImage(buf, { maxRgbaBytes: TEX_EXPORT_MAX_RGBA_BYTES, maxDimension: 8192 });
        decodedExt = img.ext;
        const decodedDir = ensureProjectSubdir(outDir, filePath, 'decoded');
        decodedDirName = decodedDir.name;
        const relDecoded = rawEntryTarget(decodedDir.full, relOriginal.replace(/\.tex$/i, img.ext)).rel;
        await writeDecodedPreview(decodedDir.full, relDecoded, img.bytes);
        imageFile = `${decodedDir.name}/${relDecoded}`;
        decoded = true;
      } catch (e) {
        decodeError = String((e && e.message) || e).slice(0, 200);
      }
    }
  }
  return {
    which: 'main',
    entry: target.path,
    file: `${copied.raw.name}/${relOriginal}`,
    imageFile,
    decoded,
    decodedExt,
    decodeError,
    dir: copied.raw.root,
    rawDir: copied.raw.name,
    decodedDir: decodedDirName,
    width: picked.width,
    height: picked.height,
  };
}

/** 把 ZIP 条目先解到项目根下的临时目录，再逐个原子移入 raw/；失败不清空既有 raw/。 */
async function extractZipFilteredIntoRaw(filePath, outDir, filter) {
  const zipimport = require('./zipimport');
  const raw = ensureProjectSubdir(outDir, filePath, 'raw');
  const stage = await fsp.mkdtemp(path.join(raw.rootFull, '.extract-'));
  const files = [];
  try {
    await zipimport.extractZip(filePath, stage, { filter });
    const walk = async (dir, rel) => {
      const ents = await fsp.readdir(dir, { withFileTypes: true });
      for (const ent of ents) {
        const abs = path.join(dir, ent.name);
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) { await walk(abs, childRel); continue; }
        if (!ent.isFile()) continue;
        const target = rawEntryTarget(raw.full, childRel);
        try {
          await fsp.mkdir(path.dirname(target.resolved), { recursive: true });
          await fsp.rename(abs, target.resolved);
        } catch (e) {
          throw conflictError(e, 'ZIP 输出路径与已有文件冲突，请在「清理」中清除工具箱后重试');
        }
        files.push(target.rel);
      }
    };
    await walk(stage, '');
    return { raw, files };
  } finally {
    try { await fsp.rm(stage, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** ZIP 媒体/图片一键导出：只导出图片/视频/音频，保留相对目录结构，复用 zip-slip/CRC 校验 */
async function extractZipMedia(filePath, outDir) {
  const zipimport = require('./zipimport');
  let dir;
  try { dir = await zipimport.readZipDirectory(filePath); } catch (e) { throw httpError(400, `ZIP 目录读取失败：${String((e && e.message) || e).slice(0, 160)}`); }
  const all = dir.entries.filter((e) => !e.isDir && !isMacMetadata(e.path));
  const isMedia = (e) => {
    const ext = path.extname(e.path).toLowerCase();
    return IMAGE_EXT.has(ext) || VIDEO_EXT.has(ext) || AUDIO_EXT.has(ext);
  };
  const selected = all.filter(isMedia);
  if (!selected.length) throw httpError(404, '压缩包里没有可导出的媒体/图片文件');
  const total = selected.reduce((n, e) => n + e.uncompressedSize, 0);
  if (total > ZIP_MEDIA_MAX_BYTES) throw httpError(400, 'ZIP 媒体文件解压后总体积超过 4GB 上限');
  const free = freeBytes(outDir);
  if (free !== null && free < total + 64 * 1024 * 1024) {
    throw httpError(507, `存储空间不足：导出媒体需要约 ${humanBytes(total)}`);
  }
  let result;
  try {
    result = await extractZipFilteredIntoRaw(filePath, outDir, isMedia);
  } catch (e) {
    if (e && e.statusCode) throw e;
    throw httpError(400, `导出媒体失败：${String((e && e.message) || e).slice(0, 180)}`);
  }
  return { kind: 'zip-media', dir: result.raw.name, entries: selected.length, totalBytes: total, skipped: [] };
}

/** 从 ZIP 中提取单个文件到项目 raw/（保留相对路径，走 ZIP 安全校验与 CRC 校验，同名覆盖） */
async function extractZipEntry(filePath, entrySelector, outDir) {
  const zipimport = require('./zipimport');
  let dir;
  try { dir = await zipimport.readZipDirectory(filePath); } catch (e) { throw httpError(400, `ZIP 目录读取失败：${String((e && e.message) || e).slice(0, 160)}`); }
  const wanted = normalizePath(String(entrySelector || '').trim());
  const target = dir.entries.find((e) => !e.isDir && e.path === wanted) || null;
  if (!target) throw httpError(404, '压缩包里没有这个文件');
  const free = freeBytes(outDir);
  if (free !== null && free < target.uncompressedSize + 32 * 1024 * 1024) {
    throw httpError(507, `存储空间不足：提取该文件需要约 ${humanBytes(target.uncompressedSize)}`);
  }
  let result;
  try {
    result = await extractZipFilteredIntoRaw(filePath, outDir, (e) => !e.isDir && e.path === target.path);
  } catch (e) {
    if (e && e.statusCode) throw e;
    throw httpError(400, `提取 ZIP 条目失败：${String((e && e.message) || e).slice(0, 180)}`);
  }
  const rel = result.files[0] || target.path;
  return { kind: 'zip-entry', entry: target.path, dir: result.raw.name, file: `${result.raw.name}/${rel}`, size: target.uncompressedSize, entries: 1, skipped: [] };
}

/** 提取主图/主视频（成品库工具箱的一键按钮）。 */
async function extractMain(filePath, which, outDir) {
  const st = fs.statSync(filePath);
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) { throw httpError(400, `容器目录无法解析：${String(e.message || e).slice(0, 160)}`); }
  const chk = checkStructure(pkg, st.size);
  const byPath = new Map(chk.entries.map((e) => [e.path, e]));
  let target = null;
  if (which === 'main') {
    return extractSceneMain(filePath, outDir);
  } else if (which === 'preview') {
    target = chk.entries.find((e) => e.kind === 'preview') || null;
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
  } else {
    throw httpError(400, '只支持提取 preview、video 或 main');
  }
  return extractEntry(filePath, target.path, outDir);
}

async function decodeTextures(filePath, entrySelector, outDir) {
  const st = fs.statSync(filePath);
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) { throw httpError(400, `容器目录无法解析：${String(e.message || e).slice(0, 160)}`); }
  const chk = checkStructure(pkg, st.size);
  const wanted = String(entrySelector || '').trim();
  let targets;
  if (wanted) {
    const entry = findEntry(chk.entries, wanted);
    if (!entry) throw httpError(404, '容器里没有要解码的条目');
    if (entry.kind !== 'texture' || !/\.tex$/i.test(entry.path)) {
      throw httpError(400, '只支持解码包内的 .tex 纹理文件');
    }
    targets = [entry];
  } else {
    targets = chk.entries.filter((e) => e.kind === 'texture' && e.length > 0);
    if (!targets.length) throw httpError(404, '容器里没有可解码的纹理文件');
  }
  const estimate = targets.reduce((n, e) => n + Math.min(e.length * 2, TEX_EXPORT_MAX_RGBA_BYTES), 0);
  const free = freeBytes(outDir);
  if (free !== null && free < estimate + 64 * 1024 * 1024) {
    throw httpError(507, `存储空间不足：解码纹理预计需要约 ${humanBytes(estimate)}`);
  }
  const { name, full, created } = ensureProjectSubdir(outDir, filePath, 'decoded');
  const texlib = require('./tex');
  const files = [];
  const failures = [];
  let failed = 0;
  let skipped = 0;
  try {
    for (const e of targets) {
      const relOriginal = normalizePath(e.path);
      if (e.length > TEX_EXPORT_MAX_BYTES) {
        skipped++;
        if (failures.length < 20) failures.push({ path: relOriginal, reason: `超过解码上限 ${humanBytes(TEX_EXPORT_MAX_BYTES)}` });
        continue;
      }
      let buf;
      try { buf = readEntryBuffer(filePath, e, TEX_EXPORT_MAX_BYTES); } catch { buf = null; }
      if (!buf) {
        failed++;
        if (failures.length < 20) failures.push({ path: relOriginal, reason: '读取纹理失败' });
        continue;
      }
      try {
        const img = texlib.texToImage(buf, { maxRgbaBytes: TEX_EXPORT_MAX_RGBA_BYTES, maxDimension: 8192 });
        const relDecoded = relOriginal.replace(/\.tex$/i, img.ext);
        const target = rawEntryTarget(full, relDecoded);
        const resolved = await writeDecodedPreview(full, target.rel, img.bytes);
        files.push({ entry: relOriginal, path: target.rel, ext: img.ext, bytes: img.bytes.length });
      } catch (err) {
        failed++;
        if (failures.length < 20) failures.push({ path: relOriginal, reason: String((err && err.message) || err).slice(0, 140) });
      }
    }
    if (!files.length) {
      const reason = failures[0]?.reason || '没有可解码的纹理';
      throw httpError(422, `解码失败：${reason}`);
    }
  } catch (e) {
    // 复用已有目录时不能因为本次单条解码失败就把同一项目此前解出的文件一起删掉
    if (created) {
      try { await fsp.rm(full, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw e;
  }
  return {
    kind: 'decode',
    dir: name,
    root: path.dirname(name),
    entry: wanted,
    count: files.length,
    failed,
    skipped,
    files,
    failures,
  };
}

function readEntryPrefix(filePath, entry, maxBytes) {
  const want = Math.min(entry.length, maxBytes);
  if (want <= 0) return Buffer.alloc(0);
  const fd = fs.openSync(filePath, 'r');
  try { return readExact(fd, entry.absStart, want); }
  finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
}

function makeTextPreview(buf, totalBytes, truncatedBytes) {
  if (buf.includes(0)) throw httpError(415, '文件包含二进制内容，暂不支持文本预览');
  const raw = buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const all = raw.split('\n');
  const lines = all.slice(0, TEXT_PREVIEW_MAX_LINES);
  const text = lines.join('\n');
  return {
    kind: 'text',
    text,
    lineCount: text.length ? lines.length : 0,
    truncated: !!truncatedBytes || all.length > TEXT_PREVIEW_MAX_LINES,
    totalBytes,
  };
}

async function writeDecodedPreview(full, relPath, bytes) {
  const target = rawEntryTarget(full, relPath);
  const resolved = target.resolved;
  const tmp = tmpFileNear(path.dirname(resolved), 'preview');
  try {
    await fsp.mkdir(path.dirname(resolved), { recursive: true });
    await fsp.writeFile(tmp, bytes, { flag: 'wx' });
    await fsp.rename(tmp, resolved);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw conflictError(e, '输出路径与已有文件冲突，请在「清理」中清除工具箱后重试');
  }
  return resolved;
}

async function previewZipEntry(filePath, wanted, outDir) {
  const zipimport = require('./zipimport');
  let dir;
  try { dir = await zipimport.readZipDirectory(filePath); } catch (e) { throw httpError(400, `ZIP 目录读取失败：${String((e && e.message) || e).slice(0, 160)}`); }
  const target = dir.entries.find((e) => !e.isDir && e.path === wanted) || null;
  if (!target) throw httpError(404, '压缩包里没有这个文件');
  const view = previewKindFor(target.path);
  if (!view) throw httpError(415, '暂不支持在线预览此类型文件，可先提取后再查看');
  if (view === 'text') {
    if (target.uncompressedSize > TEXT_PREVIEW_MAX_BYTES) throw httpError(413, `文本文件过大（${humanBytes(target.uncompressedSize)}），暂不支持预览`);
    let buf;
    try { buf = await zipimport.readEntryBuffer(filePath, dir.archiveOffset, target, TEXT_PREVIEW_MAX_BYTES); }
    catch (e) { throw httpError(400, `读取 ZIP 条目失败：${String((e && e.message) || e).slice(0, 160)}`); }
    return { ...makeTextPreview(buf, target.uncompressedSize, false), entry: target.path };
  }
  const free = freeBytes(outDir);
  const need = view === 'texture' ? Math.min(target.uncompressedSize * 2, TEX_EXPORT_MAX_RGBA_BYTES) : target.uncompressedSize;
  if (free !== null && free < need + 32 * 1024 * 1024) {
    throw httpError(507, `存储空间不足：打开该文件需要约 ${humanBytes(need)}`);
  }
  if (view === 'texture') {
    if (target.uncompressedSize > TEX_EXPORT_MAX_BYTES) throw httpError(413, '纹理文件过大，无法解码');
    let buf;
    try { buf = await zipimport.readEntryBuffer(filePath, dir.archiveOffset, target, TEX_EXPORT_MAX_BYTES); }
    catch (e) { throw httpError(400, `读取纹理失败：${String((e && e.message) || e).slice(0, 160)}`); }
    let img;
    try { img = require('./tex').texToImage(buf, { maxRgbaBytes: TEX_EXPORT_MAX_RGBA_BYTES, maxDimension: 8192 }); }
    catch (e) { throw httpError(422, `纹理解码失败：${String((e && e.message) || e).slice(0, 140)}`); }
    const decoded = ensureProjectSubdir(outDir, filePath, 'decoded');
    const relDecoded = rawEntryTarget(decoded.full, target.path.replace(/\.tex$/i, img.ext)).rel;
    const resolved = await writeDecodedPreview(decoded.full, relDecoded, img.bytes);
    const isVideo = img.ext === '.mp4' || img.ext === '.webm';
    return { kind: isVideo ? 'video' : 'image', entry: target.path, openFile: resolved, fileName: path.basename(resolved), decoded: true, dir: decoded.name };
  }
  let result;
  try {
    result = await extractZipFilteredIntoRaw(filePath, outDir, (e) => !e.isDir && e.path === target.path);
  } catch (e) {
    if (e && e.statusCode) throw e;
    throw httpError(400, `提取 ZIP 条目失败：${String((e && e.message) || e).slice(0, 160)}`);
  }
  const rel = result.files[0] || rawEntryTarget(result.raw.full, target.path).rel;
  const resolved = rawEntryTarget(result.raw.full, rel).resolved;
  return { kind: view, entry: target.path, openFile: resolved, fileName: path.basename(resolved), dir: result.raw.name };
}

/**
 * 文件结构点击查看：文本/代码返回前 100 行；图片/视频/音频提取到项目 raw/ 后交系统打开；
 * .tex 纹理解码成图片/视频后落到项目 decoded/ 再交系统打开。
 */
async function previewEntry(filePath, entrySelector, outDir) {
  const wanted = normalizePath(String(entrySelector || '').trim());
  if (!wanted) throw httpError(400, '缺少要打开的文件路径');
  if (path.extname(filePath).toLowerCase() !== '.mpkg') return previewZipEntry(filePath, wanted, outDir);
  const st = fs.statSync(filePath);
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) { throw httpError(400, `容器目录无法解析：${String(e.message || e).slice(0, 160)}`); }
  const chk = checkStructure(pkg, st.size);
  const entry = chk.entries.find((e) => e.path === wanted) || null;
  if (!entry) throw httpError(404, '容器里没有这个文件');
  const view = previewKindFor(entry.path);
  if (!view) throw httpError(415, '暂不支持在线预览此类型文件，可先提取后再查看');
  if (view === 'text') {
    const buf = readEntryPrefix(filePath, entry, TEXT_PREVIEW_MAX_BYTES);
    return { ...makeTextPreview(buf, entry.length, entry.length > buf.length), entry: entry.path };
  }
  if (view === 'texture') {
    const dec = await decodeTextures(filePath, entry.path, outDir);
    const first = dec.files[0];
    const resolved = path.resolve(outDir, dec.dir, first.path);
    const isVideo = first.ext === '.mp4' || first.ext === '.webm';
    return { kind: isVideo ? 'video' : 'image', entry: entry.path, openFile: resolved, fileName: path.basename(resolved), decoded: true, dir: dec.dir };
  }
  const free = freeBytes(outDir);
  if (free !== null && free < entry.length + 32 * 1024 * 1024) {
    throw httpError(507, `存储空间不足：打开该文件需要约 ${humanBytes(entry.length)}`);
  }
  const copied = await copyEntryToProjectRaw(filePath, entry, outDir, 'view');
  return { kind: view, entry: entry.path, openFile: copied.resolved, fileName: path.basename(copied.resolved), dir: copied.raw.name };
}

/** 把整个容器解包到一个新目录（不覆盖已有目录；跳过损坏条目）。 */
async function unpackMpkg(filePath, outDir) {
  const st = fs.statSync(filePath);
  let pkg;
  try { pkg = rusttex.pkgList(filePath); } catch (e) { throw httpError(400, `容器目录无法解析：${String((e.message || e)).slice(0, 160)}`); }
  const chk = checkStructure(pkg, st.size);
  if (!chk.entries.length) throw httpError(400, '没有可解包的有效条目');
  const total = chk.entries.reduce((s, e) => s + e.length, 0);
  if (total > MAX_UNPACK_BYTES || (st.size > 0 && total > st.size * 2 + 16 * 1024 * 1024)) {
    throw httpError(400, '容器条目数据总量异常（可能存在重叠放大），拒绝解包');
  }
  const texEntries = chk.entries.filter((e) => e.kind === 'texture' && e.length > 0);
  const decodedEstimate = texEntries.reduce((n, e) => n + Math.min(e.length * 2, TEX_EXPORT_MAX_RGBA_BYTES), 0);
  const free = freeBytes(outDir);
  if (free !== null && free < total + decodedEstimate + 64 * 1024 * 1024) {
    throw httpError(507, `存储空间不足：全部解包并解码纹理预计需要约 ${humanBytes(total + decodedEstimate)}`);
  }
  const root = projectRootDir(outDir, filePath);
  // 目标槽位只允许不存在或真实目录；不能是文件/符号链接
  for (const sub of ['raw', 'decoded']) {
    const target = path.join(root.full, sub);
    try {
      const lst = fs.lstatSync(target);
      if (!lst.isDirectory() || lst.isSymbolicLink()) {
        throw httpError(409, `工具箱输出目录被非目录占用（${root.name}/${sub}），请在「清理」中清除工具箱后重试`);
      }
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
  }
  const stageRoot = await fsp.mkdtemp(path.join(root.full, '.unpack-'));
  const stageRaw = path.join(stageRoot, 'raw');
  const stageDecoded = path.join(stageRoot, 'decoded');
  const conflictCodes = new Set(['EEXIST', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG', 'ELOOP']);
  let srcFh = null;
  let written = 0;
  const skipped = [];
  const copiedTextures = [];
  try {
    srcFh = await fsp.open(filePath, 'r');
    await fsp.mkdir(stageRaw, { recursive: true });
    await fsp.mkdir(stageDecoded, { recursive: true });
    for (const e of chk.entries) {
      const parts = String(e.path || '').split('/');
      if (parts.some((part) => Buffer.byteLength(part, 'utf8') > 255)) {
        skipped.push({ path: e.path, reason: '文件名组件过长' });
        continue;
      }
      let dest;
      try { dest = pkgformat.safeJoin(stageRaw, e.path); } catch { skipped.push({ path: e.path, reason: '路径不安全' }); continue; }
      const resolved = path.resolve(dest);
      if (resolved !== path.resolve(stageRaw) && !resolved.startsWith(path.resolve(stageRaw) + path.sep)) {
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
        if (e.kind === 'texture' && e.length > 0) copiedTextures.push(e);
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
    try { await srcFh.close(); srcFh = null; } catch { /* ignore */ }
    for (const x of chk.invalidEntries) skipped.push({ path: x.path || `#${x.index + 1}`, reason: x.reason });

    // 同步把纹理解码成图片/视频，放到项目 decoded/ 子目录；解包替换时整体刷新避免旧版本残留
    const decoded = { dir: `${root.name}/decoded`, count: 0, failed: 0, skipped: 0, failures: [] };
    if (copiedTextures.length) {
      const texlib = require('./tex');
      for (const e of copiedTextures) {
        if (e.length > TEX_EXPORT_MAX_BYTES) {
          decoded.skipped++;
          if (decoded.failures.length < 20) decoded.failures.push({ path: e.path, reason: `超过解码上限 ${humanBytes(TEX_EXPORT_MAX_BYTES)}` });
          continue;
        }
        let buf;
        try { buf = readEntryBuffer(filePath, e, TEX_EXPORT_MAX_BYTES); } catch { buf = null; }
        if (!buf) {
          decoded.failed++;
          if (decoded.failures.length < 20) decoded.failures.push({ path: e.path, reason: '读取纹理失败' });
          continue;
        }
        try {
          const img = texlib.texToImage(buf, { maxRgbaBytes: TEX_EXPORT_MAX_RGBA_BYTES, maxDimension: 8192 });
          const rel = e.path.replace(/\.tex$/i, img.ext);
          const target = rawEntryTarget(stageDecoded, rel);
          await fsp.mkdir(path.dirname(target.resolved), { recursive: true });
          await fsp.writeFile(target.resolved, img.bytes, { flag: 'wx' });
          decoded.count++;
        } catch (err) {
          decoded.failed++;
          if (decoded.failures.length < 20) decoded.failures.push({ path: e.path, reason: String((err && err.message) || err).slice(0, 140) });
        }
      }
    }

    // 整体替换 raw/ 与 decoded/：先备份旧目录，全部就位后再删备份；任一步失败则回滚，旧文件不会残留
    const stamp = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const slots = [
      { name: 'raw', stage: stageRaw },
      { name: 'decoded', stage: stageDecoded },
    ];
    const backups = [];
    const replaced = [];
    try {
      for (const slot of slots) {
        const target = path.join(root.full, slot.name);
        let backup = null;
        try {
          const lst = fs.lstatSync(target);
          if (!lst.isDirectory() || lst.isSymbolicLink()) {
            throw httpError(409, `工具箱输出目录被非目录占用（${root.name}/${slot.name}），请在「清理」中清除工具箱后重试`);
          }
          backup = path.join(root.full, `.old-${slot.name}-${stamp}`);
          await fsp.rename(target, backup);
        } catch (e) {
          if (!e || e.code !== 'ENOENT') throw e;
        }
        backups.push({ target, backup });
      }
      for (const slot of slots) {
        const target = path.join(root.full, slot.name);
        await fsp.rename(slot.stage, target);
        replaced.push(target);
      }
    } catch (e) {
      for (const t of replaced) { try { await fsp.rm(t, { recursive: true, force: true }); } catch { /* ignore */ } }
      for (const b of backups) {
        if (b.backup) { try { await fsp.rename(b.backup, b.target); } catch { /* ignore */ } }
      }
      throw e;
    }
    for (const b of backups) {
      if (b.backup) { try { await fsp.rm(b.backup, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
    return { dir: `${root.name}/raw`, entries: written, skipped, decoded, inspect: null };
  } catch (e) {
    if (srcFh) { try { await srcFh.close(); } catch { /* ignore */ } }
    throw e;
  } finally {
    try { await fsp.rm(stageRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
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
  extractSceneMain,
  decodeTextures,
  previewEntry,
  extractZipMedia,
  extractZipEntry,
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