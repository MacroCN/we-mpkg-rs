'use strict';
/**
 * 极简 ZIP 写入器（无需第三方依赖）。
 *
 * 用途：把「离线网页包」压成一个 zip 交给手机。zip 是手机端最通用的容器，
 * 文件管理器 / ZArchiver / 微信 都能直接处理，而 mpkg 只有壁纸引擎认识。
 *
 * 只做「写」：deflate（zlib.deflateRawSync）+ 中央目录 + EOCD，
 * 不支持 ZIP64（单文件 >4GB 或总包 >4GB 时直接报错，避免产出坏包）。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

// Buffer 路径的内存上限；超过时 zipDirToFile 自动改用流式 store 写入，
// 不把几 GB 的原始视频读进内存。zipDirToBuffer 没有流式退路，直接拒绝。
const MAX_BUFFER_BYTES = 256 * 1024 * 1024;

/** 已经是压缩格式的文件：再 deflate 基本没收益，直接 store，省 CPU 也省时间 */
const STORE_EXT = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.mp4', '.webm', '.mp3', '.ogg', '.m4a',
  '.zip', '.gz', '.7z', '.woj', '.woff', '.woff2', '.ttf', '.otf', '.ktx', '.basis',
]);

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/**
 * 增量 CRC32：crc 是未取反的寄存器值（初值 0xffffffff），返回新的寄存器值。
 * crc32(buf) 用同一套表，确保流式与整块计算结果一致。
 */
function crc32Update(crc, buf) {
  let c = crc >>> 0;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return c >>> 0;
}

function crc32(buf) {
  return (crc32Update(0xffffffff, buf) ^ 0xffffffff) >>> 0;
}

// ---------- DOS 时间 ----------
function dosTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const day = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f);
  return { time, date: day };
}

/**
 * 递归收集目录下的文件。
 * @returns {{abs:string, rel:string}[]} rel 用 / 分隔，不带前导斜杠
 */
function listFiles(dir, filter) {
  const out = [];
  const walk = (sub) => {
    let entries = [];
    try { entries = fs.readdirSync(sub, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const abs = path.join(sub, e.name);
      if (e.isDirectory()) { walk(abs); continue; }
      if (!e.isFile()) continue;
      const rel = path.relative(dir, abs).split(path.sep).join('/');
      if (filter && !filter(rel, abs)) continue;
      out.push({ abs, rel });
    }
  };
  walk(dir);
  return out;
}

/**
 * 把目录打包成 zip Buffer。
 * @param {string} dir
 * @param {{filter?:Function, level?:number, comment?:string}} opts
 */
function zipDirToBuffer(dir, opts = {}) {
  const files = listFiles(dir, opts.filter);
  // EOCD 的条目数是 16 位，超了 writeUInt16LE 会直接抛 RangeError（且是半途崩，产出坏包）
  if (files.length > 0xffff) {
    throw new Error(`离线包文件数 ${files.length} 超过 65535 上限，ZIP64 未支持`);
  }
  const total = files.reduce((n, f) => n + (fs.statSync(f.abs).size || 0), 0);
  const maxBufferBytes = Number.isFinite(opts.maxBufferBytes) ? opts.maxBufferBytes : MAX_BUFFER_BYTES;
  if (total > maxBufferBytes) {
    throw new Error(`目录原始大小 ${(total / 1048576).toFixed(1)} MB，超过内存打包上限 ${(maxBufferBytes / 1048576).toFixed(0)} MB；请改用 zipDirToFile 的流式写入`);
  }
  const level = Number.isFinite(opts.level) ? opts.level : 6;
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const f of files) {
    const data = fs.readFileSync(f.abs);
    const ext = path.extname(f.rel).toLowerCase();
    const store = STORE_EXT.has(ext);
    const method = store ? 0 : 8;
    const body = store ? data : zlib.deflateRawSync(data, { level });
    const crc = crc32(data);
    const stamp = dosTime(fs.statSync(f.abs).mtime);

    const nameBuf = Buffer.from(f.rel, 'utf8');
    const useUtf8 = /[^\x00-\x7f]/.test(f.rel);
    const flags = useUtf8 ? 0x0800 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);            // version needed
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);  // compressed size
    local.writeUInt32LE(data.length, 22);  // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);            // extra len

    const localBuf = Buffer.concat([local, nameBuf, body]);
    locals.push(localBuf);
    if (body.length > 0xffffffff || data.length > 0xffffffff || offset > 0xffffffff) {
      throw new Error('离线包超过 4GB，ZIP64 未支持');
    }

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);          // version made by
    central.writeUInt16LE(20, 6);          // version needed
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);          // extra len
    central.writeUInt16LE(0, 32);          // comment len
    central.writeUInt16LE(0, 34);          // disk number
    central.writeUInt16LE(0, 36);          // internal attrs
    central.writeUInt32LE(0, 38);          // external attrs
    central.writeUInt32LE(offset, 42);     // local header offset
    centrals.push(Buffer.concat([central, nameBuf]));

    offset += localBuf.length;
  }

  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return {
    buffer: Buffer.concat([...locals, ...centrals, eocd]),
    entries: files.length,
    bytes: offset + centralSize + eocd.length,
  };
}

function writeAllSync(fd, buf, position) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off, position == null ? null : position + off);
    if (!n) throw new Error('写入 ZIP 文件失败（0 字节）');
    off += n;
  }
}

function replaceFileSync(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    fs.rmSync(to, { force: true });
    fs.renameSync(from, to);
  }
}

/**
 * 大目录的流式退路：所有条目都用 store 写入，不把源文件整体读进内存。
 * 对 mp4 / 图片这类本来就不压缩的原始资源，zip 体积与 deflate store 相同。
 */
function zipDirToFileStreaming(dir, outFile, filter) {
  const files = listFiles(dir, filter);
  if (files.length > 0xffff) {
    throw new Error(`离线包文件数 ${files.length} 超过 65535 上限，ZIP64 未支持`);
  }
  const fd = fs.openSync(outFile, 'w');
  const centrals = [];
  let offset = 0;
  try {
    for (const f of files) {
      const st = fs.statSync(f.abs);
      if (st.size > 0xffffffff) throw new Error(`文件 ${f.rel} 超过 4GB，ZIP64 未支持`);
      const nameBuf = Buffer.from(f.rel, 'utf8');
      const useUtf8 = /[^\x00-\x7f]/.test(f.rel);
      const flags = useUtf8 ? 0x0800 : 0;
      const stamp = dosTime(st.mtime);

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(0, 8);           // store
      local.writeUInt16LE(stamp.time, 10);
      local.writeUInt16LE(stamp.date, 12);
      local.writeUInt32LE(0, 14);          // crc 先写 0，数据写完回填
      local.writeUInt32LE(st.size, 18);
      local.writeUInt32LE(st.size, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);

      const headerStart = offset;
      writeAllSync(fd, local, offset);
      writeAllSync(fd, nameBuf, offset + local.length);
      let pos = offset + local.length + nameBuf.length;
      const dataStart = pos;

      let crc = 0xffffffff;
      const src = fs.openSync(f.abs, 'r');
      try {
        const buf = Buffer.alloc(1024 * 1024);
        let n;
        while ((n = fs.readSync(src, buf, 0, buf.length, null)) > 0) {
          writeAllSync(fd, buf.subarray(0, n), pos);
          crc = crc32Update(crc, buf.subarray(0, n));
          pos += n;
        }
      } finally {
        fs.closeSync(src);
      }
      const actual = pos - dataStart;
      if (actual !== st.size) {
        throw new Error(`文件 ${f.rel} 在打包过程中大小发生变化（${st.size} -> ${actual}）`);
      }
      const crcFinal = (crc ^ 0xffffffff) >>> 0;
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32LE(crcFinal, 0);
      writeAllSync(fd, crcBuf, headerStart + 14);

      if (headerStart > 0xffffffff) throw new Error('离线包超过 4GB，ZIP64 未支持');
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(flags, 8);
      central.writeUInt16LE(0, 10);
      central.writeUInt16LE(stamp.time, 12);
      central.writeUInt16LE(stamp.date, 14);
      central.writeUInt32LE(crcFinal, 16);
      central.writeUInt32LE(st.size, 20);
      central.writeUInt32LE(st.size, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt16LE(0, 30);
      central.writeUInt16LE(0, 32);
      central.writeUInt16LE(0, 34);
      central.writeUInt16LE(0, 36);
      central.writeUInt32LE(0, 38);
      central.writeUInt32LE(headerStart, 42);
      centrals.push(Buffer.concat([central, nameBuf]));
      offset = pos;
    }

    const centralSize = centrals.reduce((n, b) => n + b.length, 0);
    if (offset > 0xffffffff || centralSize > 0xffffffff) throw new Error('离线包超过 4GB，ZIP64 未支持');
    writeAllSync(fd, Buffer.concat(centrals), offset);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    writeAllSync(fd, eocd, offset + centralSize);
    return { outFile, size: offset + centralSize + eocd.length, entries: files.length };
  } finally {
    fs.closeSync(fd);
  }
}

function zipDirToFile(dir, outFile, opts = {}) {
  const files = listFiles(dir, opts.filter);
  const total = files.reduce((n, f) => n + (fs.statSync(f.abs).size || 0), 0);
  const limit = Number.isFinite(opts.maxBufferBytes) ? opts.maxBufferBytes : MAX_BUFFER_BYTES;
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    let result;
    if (total > limit) {
      result = zipDirToFileStreaming(dir, tmp, opts.filter);
    } else {
      const res = zipDirToBuffer(dir, opts);
      fs.writeFileSync(tmp, res.buffer);
      result = { outFile: tmp, size: res.buffer.length, entries: res.entries };
    }
    replaceFileSync(tmp, outFile);
    return { outFile, size: result.size, entries: result.entries };
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

module.exports = { crc32, listFiles, zipDirToBuffer, zipDirToFile };
