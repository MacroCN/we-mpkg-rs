'use strict';
/**
 * 极简 ZIP 写入器（无需第三方依赖）。
 *
 * 用途：把「离线网页包」压成一个 zip 交给手机。zip 是手机端最通用的容器，
 * 文件管理器 / ZArchiver / 微信 都能直接处理，而 mpkg 只有壁纸引擎认识。
 *
 * 只做「写」：小包走 Buffer，导出走异步流式（fs.promises + deflateRaw），
 * 不支持 ZIP64（单文件 >4GB 或总包 >4GB 时直接报错，避免产出坏包）。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const nativedecode = require('./nativedecode');

// Buffer 路径的内存上限：zipDirToBuffer 用于小包/测试，超过直接拒绝；
// zipDirToFile 已改为异步流式写入，不再把几 GB 原始资源读进内存。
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
  // 首选 Node 内置 zlib.crc32（原生实现，避免为主线程 CRC 额外拉起 rust-decode 子进程）；
  // 旧 Node 没有该 API 时再试 Rust 子进程，最后回退下面的 JS 表。
  if (typeof zlib.crc32 === 'function') {
    return (zlib.crc32(buf, ((crc >>> 0) ^ 0xffffffff) >>> 0) ^ 0xffffffff) >>> 0;
  }
  const n = nativedecode.crc32Update(crc >>> 0, buf);
  if (n !== null && n !== undefined) return n >>> 0;
  let c = crc >>> 0;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return c >>> 0;
}

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  const n = nativedecode.crc32(buf);
  if (n !== null && n !== undefined) return n >>> 0;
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

/**
 * 大目录的流式退路：所有条目都用 store 写入，不把源文件整体读进内存。
 * 对 mp4 / 图片这类本来就不压缩的原始资源，zip 体积与 deflate store 相同。
 *
 * 这是**异步**版本：读写都走 fs.promises / 异步 deflate，几 GB 导出时不会把
 * Node 事件循环占满；每读完一个 chunk 都会检查取消并汇报进度。
 *
 * 兼容性：可压缩且不超过 32MB 的小文件仍用异步 deflate（线程池），
 * 更大的文件直接 store，避免为了压缩把整份文件读进内存。
 */
const ASYNC_DEFLATE_LIMIT = 32 * 1024 * 1024;
const fsp = fs.promises;
const deflateRawAsync = require('util').promisify(zlib.deflateRaw);

function cancelledError() {
  const e = new Error('任务已取消');
  e.name = 'CancelledError';
  e.cancelled = true;
  return e;
}

async function writeAll(fd, buf, position) {
  let off = 0;
  while (off < buf.length) {
    const r = await fd.write(buf, off, buf.length - off, position == null ? null : position + off);
    if (!r || !r.bytesWritten) throw new Error('写入 ZIP 文件失败（0 字节）');
    off += r.bytesWritten;
  }
}

async function replaceFile(from, to) {
  try {
    await fsp.rename(from, to);
  } catch (e) {
    if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    await fsp.rm(to, { force: true });
    await fsp.rename(from, to);
  }
}

async function zipDirToFileStreaming(dir, outFile, filter, opts = {}) {
  const files = listFiles(dir, filter);
  if (files.length > 0xffff) {
    throw new Error(`离线包文件数 ${files.length} 超过 65535 上限，ZIP64 未支持`);
  }
  const total = files.reduce((n, f) => {
    try { return n + fs.statSync(f.abs).size; } catch { return n; }
  }, 0);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const checkCancelled = () => {
    if (typeof opts.isCancelled === 'function' && opts.isCancelled()) throw cancelledError();
  };
  let done = 0;
  let lastPct = -1;
  const report = (detail, force = false) => {
    const pct = total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 100;
    if (force || pct !== lastPct) {
      lastPct = pct;
      onProgress({ phase: 'zip', percent: pct, detail });
    }
  };

  const fd = await fsp.open(outFile, 'w');
  const centrals = [];
  let offset = 0;
  try {
    for (const f of files) {
      checkCancelled();
      const st = await fsp.stat(f.abs);
      if (st.size > 0xffffffff) throw new Error(`文件 ${f.rel} 超过 4GB，ZIP64 未支持`);
      const ext = path.extname(f.rel).toLowerCase();
      const store = STORE_EXT.has(ext) || st.size > ASYNC_DEFLATE_LIMIT;
      const method = store ? 0 : 8;
      const nameBuf = Buffer.from(f.rel, 'utf8');
      const useUtf8 = /[^\x00-\x7f]/.test(f.rel);
      const flags = useUtf8 ? 0x0800 : 0;
      const stamp = dosTime(st.mtime);

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(stamp.time, 10);
      local.writeUInt16LE(stamp.date, 12);
      // CRC / 压缩后大小 / 原始大小先占位，数据写完回填
      local.writeUInt32LE(0, 14);
      local.writeUInt32LE(0, 18);
      local.writeUInt32LE(0, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);

      const headerStart = offset;
      await writeAll(fd, local, offset);
      await writeAll(fd, nameBuf, offset + local.length);
      const dataStart = offset + local.length + nameBuf.length;
      let pos = dataStart;
      let crc = 0xffffffff;
      let actualRaw = 0;

      if (store) {
        const src = await fsp.open(f.abs, 'r');
        try {
          const buf = Buffer.alloc(1024 * 1024);
          let readPos = 0;
          for (;;) {
            checkCancelled();
            const r = await src.read(buf, 0, buf.length, readPos);
            if (!r || !r.bytesRead) break;
            const chunk = buf.subarray(0, r.bytesRead);
            await writeAll(fd, chunk, pos);
            crc = crc32Update(crc, chunk);
            pos += r.bytesRead;
            actualRaw += r.bytesRead;
            readPos += r.bytesRead;
            done += r.bytesRead;
            report(`压缩 ${f.rel}`);
          }
        } finally {
          await src.close();
        }
        if (actualRaw !== st.size) {
          throw new Error(`文件 ${f.rel} 在打包过程中大小发生变化（${st.size} -> ${actualRaw}）`);
        }
      } else {
        const raw = await fsp.readFile(f.abs);
        if (raw.length !== st.size) {
          throw new Error(`文件 ${f.rel} 在打包过程中大小发生变化（${st.size} -> ${raw.length}）`);
        }
        const body = raw.length ? await deflateRawAsync(raw, { level: Number.isFinite(opts.level) ? opts.level : 6 }) : Buffer.alloc(0);
        await writeAll(fd, body, pos);
        pos += body.length;
        crc = crc32Update(crc, raw);
        actualRaw = raw.length;
        done += raw.length;
        report(`压缩 ${f.rel}`);
      }

      const crcFinal = (crc ^ 0xffffffff) >>> 0;
      const compressed = pos - dataStart;
      if (compressed > 0xffffffff || actualRaw > 0xffffffff) throw new Error('离线包超过 4GB，ZIP64 未支持');
      const patch = Buffer.alloc(12);
      patch.writeUInt32LE(crcFinal, 0);
      patch.writeUInt32LE(compressed, 4);
      patch.writeUInt32LE(actualRaw, 8);
      await writeAll(fd, patch, headerStart + 14);

      if (headerStart > 0xffffffff) throw new Error('离线包超过 4GB，ZIP64 未支持');
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(flags, 8);
      central.writeUInt16LE(method, 10);
      central.writeUInt16LE(stamp.time, 12);
      central.writeUInt16LE(stamp.date, 14);
      central.writeUInt32LE(crcFinal, 16);
      central.writeUInt32LE(compressed, 20);
      central.writeUInt32LE(actualRaw, 24);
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
    checkCancelled();
    await writeAll(fd, Buffer.concat(centrals), offset);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    await writeAll(fd, eocd, offset + centralSize);
    report('zip 写入完成', true);
    // totalBytes 是打包前 stat 出来的原始字节总和（= 解压后大小）。
    // 注意它是「实际进包文件」的和：传了 filter 就只统计过滤后的文件，
    // 想拿整个目录的原始大小就别给 filter（raw / web 导出目前都不传）。
    // raw 导出原来自己再 listFiles + statSync 扫一遍，这里直接透传，
    // 省掉一次同步递归扫描 + 逐文件 stat。
    return { outFile, size: offset + centralSize + eocd.length, entries: files.length, totalBytes: total };
  } finally {
    await fd.close();
  }
}

async function zipDirToFile(dir, outFile, opts = {}) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    const result = await zipDirToFileStreaming(dir, tmp, opts.filter, opts);
    await replaceFile(tmp, outFile);
    return { outFile, size: result.size, entries: result.entries, totalBytes: result.totalBytes };
  } catch (e) {
    try { await fsp.rm(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

module.exports = { crc32, crc32Update, listFiles, zipDirToBuffer, zipDirToFile };
