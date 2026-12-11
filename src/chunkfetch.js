'use strict';
/**
 * 分块取数：替换 steam-user 的 `client.downloadChunk`。
 *
 * 为什么不用它自带的：`CDNClient.downloadChunk` 走内部 `download()`，那里
 *   1) `res.setEncoding('binary')` 把每个 TCP 包先转成 latin1 字符串，再 `Buffer.from` 转回 Buffer；
 *   2) 每个数据包都 `Buffer.concat([dataBuffer, chunk])` 一次 —— 1 MB 的分块按 64 KB 收就是 16 次
 *      全量拷贝，越接近收尾越贵（O(n²)）。
 * 本机 16 MB 内容实测：这套收包方式烧 6757 ms CPU，直接往预分配 Buffer 里拷只要 146 ms（46 倍）。
 * 真机上的表现就是「下一个大文件 = 一个大核满载、界面切页等半天」。
 *
 * 这里自己发请求：预分配 Buffer 直接拷、`Accept-Encoding: identity`、没有任何逐包回调。
 * 解密 / 解压 / sha1 留在调用方线程（原生 AES + 复用同一个 zstd 解码器），
 * 但省掉了字符串转换与重复拼接，开销降到原来的百分之几。
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');
const SteamCrypto = require('@doctormckay/steam-crypto');
const CdnCompression = require('steam-user/components/cdn_compression');
const ByteBuffer = require('bytebuffer');
const { warnOnce } = require('./warn');

const IDLE_TIMEOUT_MS = 10 * 1000;
const KEY_TTL_MS = 10 * 60 * 1000;

// ---- depot 密钥 ----
// steam-user 自己也会缓存（磁盘文件，14 天），但每次调用都要异步读一次盘 + 解析；
// 下载一个大文件要按块调上千次，这里在内存里再存一层。
const keyCache = new Map();

async function depotKey(client, appID, depotID) {
  const id = `${appID}:${depotID}`;
  const hit = keyCache.get(id);
  if (hit && Date.now() - hit.at < KEY_TTL_MS) return hit.key;
  const r = await client.getDepotDecryptionKey(appID, depotID);
  if (!r || !r.key) throw new Error('拿不到 depot 解密密钥');
  keyCache.set(id, { key: r.key, at: Date.now() });
  return r.key;
}

function clearKeyCache() {
  keyCache.clear();
}

// ---- 解压 ----
// Valve 的内容分块现在基本都是 VZstd。steam-user 的 unzip 每次 `new ZSTDDecoder()` 再 init()，
// 等于每块都编译/实例化一遍 wasm；这里全进程复用一个实例。
let zstdPromise = null;

function zstdDecoder() {
  if (!zstdPromise) {
    const { ZSTDDecoder } = require('zstddec');
    const d = new ZSTDDecoder();
    zstdPromise = Promise.resolve(d.init()).then(() => d, (e) => {
      zstdPromise = null;
      throw e;
    });
  }
  return zstdPromise;
}

/** 解开 Steam 的 VZstd 容器（布局见 steam-user 的 cdn_compression.js） */
async function unzipZstd(data) {
  const buffer = ByteBuffer.wrap(data, ByteBuffer.LITTLE_ENDIAN);
  if (buffer.readUTF8String(4) !== 'VSZa') throw new Error('Zstd: 头部不符');
  buffer.skip(4); // 压缩数据的 CRC，解压后还有一份，不重复校验
  const compressed = buffer.slice(buffer.offset, buffer.limit - 15);
  buffer.skip(compressed.remaining());
  buffer.readUint32(); // 解压后的 CRC（sha1 已经兜底）
  const size = buffer.readUint32();
  buffer.skip(4);
  if (buffer.readUTF8String(2) !== 'zsv') throw new Error('Zstd: 尾部不符');
  if (!(size > 0) || size > 64 * 1024 * 1024) throw new Error(`Zstd: 解压长度异常（${size}）`);
  const dec = await zstdDecoder();
  const out = dec.decode(compressed.toBuffer(), size);
  // decode 返回的是 wasm 堆里的视图，下次解码会被覆盖，必须拷出来
  const buf = Buffer.from(out);
  if (buf.length !== size) throw new Error(`Zstd: 解压长度不符（期望 ${size}，实际 ${buf.length}）`);
  return buf;
}

/**
 * 解开 Steam 的 VZip 容器（LZMA）。
 *
 * 为什么不用 steam-user 的：它优先 require lzma-native（安卓上没有这个原生模块），
 * 于是退回纯 JS 的 `lzma` 包 —— 那个实现每个输出字节都走一层函数调用，
 * 本机 415~557 ms/MB，真机（arm64 大核）实测 750 ms/MB。一个 300 MB 的包光解压就 4 分钟，
 * 主线程全程被钉住，界面三个 tab 就只能等。
 *
 * 这里改成「先 lzma-wasm（wasm，本机 ~40 ms/MB）→ 退回自研 JS 解码器（~80 ms/MB）」，
 * 两条路都逐字节对齐过 steam-user 的结果。
 */
function unzipVzip(data) {
  if (data.length < 23) throw new Error('VZip: 数据太短');
  if (Buffer.from(data).toString('latin1', 0, 3) !== 'VZa') throw new Error('VZip: 头部不符');
  const tail = data.length - 10;
  const props = data.subarray(7, 12);          // 'VZa'(3) + 4 字节时间戳/CRC 之后是 5 字节属性
  const compressed = data.subarray(12, tail);
  const size = data.readUInt32LE(tail + 4);
  if (Buffer.from(data).toString('latin1', tail + 8, tail + 10) !== 'zv') throw new Error('VZip: 尾部不符');
  if (!(size > 0) || size > 64 * 1024 * 1024) throw new Error(`VZip: 解压长度异常（${size}）`);

  // 拼成 .lzma("alone") 头：属性 5 字节 + 未压缩长度 8 字节，后面就是压缩流
  const alone = Buffer.allocUnsafe(13 + compressed.length);
  props.copy ? props.copy(alone, 0, 0, 5) : alone.set(props.subarray(0, 5), 0);
  alone.writeUInt32LE(size, 5);
  alone.writeUInt32LE(0, 9);
  compressed.copy ? compressed.copy(alone, 13) : alone.set(compressed, 13);

  const out = decodeLzma(alone, size);
  if (out.length !== size) throw new Error(`VZip: 解压长度不符（期望 ${size}，实际 ${out.length}）`);
  return out;
}

let lzmaWasmState = 0; // 0=未探测 1=可用 -1=不可用
let lzmaWasmMod = null;

/**

 * nodejs-mobile 的 libnode 是「无 ICU」编译：`new TextDecoder(x, { fatal: true })`
 * 会直接抛 ERR_NO_ICU。而 lzma-wasm 的 wasm-bindgen 胶水在模块初始化时就要建一个
 * `fatal: true` 的 decoder，于是一整个包加载失败、退回纯 JS（设备上实测 156 ms/MB）。
 *
 * 这里在 require 之前把 TextDecoder 换成忽略 fatal 的同款（只在探测到不支持时才换，
 * 且一直保留 —— 包内部每 2 GB 会重建一次 decoder，换回去就又会炸）。
 */
let textDecoderPatched = false;
function patchTextDecoderForNoIcu() {
  const Native = globalThis.TextDecoder;
  if (typeof Native !== 'function') return 'no-textdecoder';
  try {
    new Native('utf-8', { fatal: true });
    return 'ok';
  } catch (e) {
    if (!/ICU/.test(String((e && e.message) || e))) return 'ok'; // 别的原因就不管了
  }
  if (textDecoderPatched) return 'patched';
  class TextDecoderNoFatal {
    constructor(enc, opts) {
      this._d = new Native(enc, opts && opts.ignoreBOM ? { ignoreBOM: true } : undefined);
    }
    decode(buf) { return this._d.decode(buf); }
  }
  globalThis.TextDecoder = TextDecoderNoFatal;
  textDecoderPatched = true;
  return 'patched';
}

function lzmaWasm() {
  if (lzmaWasmState !== 0) return lzmaWasmState === 1 ? lzmaWasmMod : null;
  try {
    if (typeof WebAssembly !== 'object') throw new Error('本机 Node 未编 WebAssembly');
    const shim = patchTextDecoderForNoIcu();
    const mod = require('lzma-wasm');
    if (typeof mod.initWasmSync === 'function') mod.initWasmSync();
    lzmaWasmMod = mod;
    lzmaWasmState = 1;
    // 成功也要留一条：上一版就是因为只有失败有日志，才要靠「解压 170 ms/MB」反推走了哪条路
    console.log('  LZMA 解码：lzma-wasm（wasm）就绪'
      + (shim === 'patched' ? '（本机 Node 无 ICU，已为 TextDecoder 打忽略 fatal 的补丁）' : ''));
  } catch (e) {
    lzmaWasmState = -1;
    warnOnce('lzma.wasm', 'lzma-wasm 不可用，LZMA 解压改用内置 JS 解码器', e);
  }
  return lzmaWasmMod;
}

/** LZMA 解压：优先 wasm，退回内置 JS 实现（两者输出逐字节一致） */
function decodeLzma(alone, size) {
  const mod = lzmaWasm();
  if (mod) {
    try {
      const out = mod.decompress(alone, { expectedSize: size, memLimit: 512 * 1024 * 1024 });
      lzmaStats.wasmChunks += 1;
      return Buffer.from(out.buffer ? out.buffer : out, out.byteOffset || 0, out.length);
    } catch (e) {
      // 单块失败就退回 JS 实现再试一次，别让一块数据把整条下载打断
      warnOnce('lzma.wasm.decode', 'lzma-wasm 解压失败，本块改用内置 JS 解码器', e);
      lzmaStats.jsChunks += 1;
      return require('./lzma').decodeAlone(alone);
    }
  }
  lzmaStats.jsChunks += 1;
  return require('./lzma').decodeAlone(alone);
}

async function unzip(data) {
  if (data.length >= 4 && data.toString('latin1', 0, 4) === 'VSZa') {
    try {
      const out = await unzipZstd(data);
      fmtStats.vzstd++;
      return out;
    } catch (e) {
      // 复用的解码器/容器解析出问题就退回 steam-user 的实现，别让一块数据卡死整个下载
      if (/解压长度异常/.test(e.message)) throw e;
    }
  }
  if (data.length >= 4 && data.toString('latin1', 0, 3) === 'VZa') {
    try {
      const out = unzipVzip(data);
      fmtStats.vzip++;
      return out;
    } catch (e) {
      if (/解压长度异常|长度不符/.test(e.message)) throw e;
    }
  }
  // 兜底：ZIP 分块，以及上面两条自建路径解析不了的情况
  const out = await CdnCompression.unzip(data);
  fmtStats.other++;
  return Buffer.isBuffer(out) ? out : Buffer.from(out);
}

/**
 * 把底层断连错误统一成 steam-user 的文案：上层的「连接失效原地重连」判定
 * 认的是 'socket hang up' / ECONNRESET 这些词，认错就会把一个好节点判死。
 */
function normalizeNetError(e) {
  const code = String((e && e.code) || '');
  const msg = String((e && e.message) || e || '');
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED' || msg === 'aborted') {
    const err = new Error('socket hang up');
    err.code = 'ECONNRESET';
    return err;
  }
  return e;
}

// ---- 收包 ----
/**
 * 取一个分块的密文。只做网络 I/O，不做解密解压。
 * 错误信息尽量与 steam-user 保持一致（'Request timed out' / 'HTTP xxx' / 'socket hang up'），
 * 这样上层的「连接失效原地重连」判定不用改。
 */
function fetchEncrypted({ depotID, sha, server, token = '', idleTimeoutMs = IDLE_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const secure = server.https_support === 'mandatory';
    const host = server.Host;
    const vhost = server.vhost || host;
    // 真实 Steam 节点没有 Port 字段；留这个口子只为离线测试能指到本地端口
    const port = Number(server.Port) || (secure ? 443 : 80);
    const mod = secure ? https : http;
    const path = `/depot/${depotID}/chunk/${sha}${token || ''}`;
    let settled = false;
    let timer = null;
    const done = (err, buf) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (err) reject(err); else resolve(buf);
    };
    let req = null;
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        done(new Error('Request timed out'));
        try { if (req) req.destroy(); } catch { /* ignore */ }
      }, idleTimeoutMs);
    };
    try {
      req = mod.request({
        hostname: host,
        port,
        path,
        method: 'GET',
        headers: {
          Host: vhost,
          Accept: 'text/html,*/*;q=0.9',
          // 必须 identity：gzip 会让服务端再压一遍，白白多一次 CPU
          'Accept-Encoding': 'identity',
          'Accept-Charset': 'ISO-8859-1,utf-8,*;q=0.7',
          'User-Agent': 'Valve/Steam HTTP Client 1.0',
        },
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          done(new Error('HTTP ' + res.statusCode));
          return;
        }
        const gz = String(res.headers['content-encoding'] || '').toLowerCase() === 'gzip';
        const stream = gz ? res.pipe(zlib.createGunzip()) : res;
        const len = gz ? 0 : parseInt(res.headers['content-length'] || '0', 10);
        // 绝大多数节点都给 content-length：直接预分配，边收边拷，不再有任何拼接
        let out = len > 0 ? Buffer.allocUnsafe(len) : null;
        let off = 0;
        let parts = null;
        arm();
        stream.on('data', (c) => {
          arm();
          let buf = c;
          if (typeof c === 'string') buf = Buffer.from(c, 'binary'); // 正常不会走到：没有 setEncoding
          if (out && off + buf.length <= out.length) {
            buf.copy(out, off);
            off += buf.length;
            return;
          }
          if (out) {
            // content-length 与实测不符（少数节点会这么干）：扩一次，别直接失败
            const next = Buffer.allocUnsafe(off + buf.length);
            out.copy(next, 0, 0, off);
            buf.copy(next, off);
            out = next;
            off += buf.length;
            return;
          }
          if (!parts) parts = [];
          parts.push(buf);
          off += buf.length;
        });
        stream.on('error', (e) => done(normalizeNetError(e)));
        // 只有没走 gunzip 时才由 res 自己判断「提前断开」；gzip 链路下 res 先结束是正常的
        if (!gz) res.on('close', () => { if (!res.complete) done(new Error('socket hang up')); });
        stream.on('end', () => {
          if (out) {
            if (off !== out.length) {
              done(new Error(`分块长度不符：期望 ${out.length}，实收 ${off}`));
              return;
            }
            done(null, out);
            return;
          }
          done(null, Buffer.concat(parts || [], off));
        });
      });
    } catch (e) {
      done(e);
      return;
    }
    req.on('error', (e) => done(normalizeNetError(e)));
    req.end();
    arm();
  });
}

// ---- 取回并解好一块 ----
const hr = () => Number(process.hrtime.bigint()) / 1e6;

/**
 * 默认解码：AES 解密 → 解压 → sha1 校验（与 steam-user 的 downloadChunk 等效）。
 * `timing` 由调用方传入，用来把三段各自的耗时分开记账（哪个阶段贵一眼能看出来）。
 */
async function defaultDecode(enc, key, sha, timing) {
  const t = timing || {};
  const t0 = hr();
  const plain = SteamCrypto.symmetricDecrypt(enc, key);
  const t1 = hr();
  const out = await unzip(plain);
  const t2 = hr();
  if (/^[0-9a-f]{40}$/.test(sha)) {
    const got = crypto.createHash('sha1').update(out).digest('hex');
    if (got !== sha) {
      const e = new Error(`分块 hash 不一致：${sha.slice(0, 10)}…（得到 ${got.slice(0, 10)}…）`);
      e.badChunk = true;
      throw e;
    }
  }
  t.aes = (t.aes || 0) + (t1 - t0);
  t.zstd = (t.zstd || 0) + (t2 - t1);
  t.sha = (t.sha || 0) + (hr() - t2);
  return out;
}

// 测试用注入点：真机上就是下面这两个默认实现
let fetchImpl = fetchEncrypted;
let decodeImpl = defaultDecode;

async function pickServer(client, appID) {
  const r = await client.getContentServers(appID);
  const list = (r && r.servers) || [];
  if (!list.length) return null;
  return list[Math.floor(Math.random() * list.length)];
}

/**
 * 取一个分块并解密/解压/校验。
 * @returns {Promise<Buffer>} 解压后的内容（长度 = manifest 里的块长度）
 */
async function fetchAndDecode(client, { appID, depotID, sha, server, timeoutMs = IDLE_TIMEOUT_MS }) {
  const srv = server || await pickServer(client, appID);
  if (!srv) throw new Error('没有可用的内容服务器');
  const vhost = srv.vhost || srv.Host;
  const key = await depotKey(client, appID, depotID);
  let token = '';
  if (srv.usetokenauth == 1) {
    const r = await client.getCDNAuthToken(appID, depotID, vhost);
    token = (r && r.token) || '';
  }
  const enc = await fetchImpl({
    depotID, sha, server: srv, token, idleTimeoutMs: timeoutMs,
  });
  // 统计「主线程被解码占住多久」：解密/解压/校验是跑在调用方线程上的，
  // 这段时间里本机 API 一个请求都处理不了 —— 界面切页要等就是这个原因。
  const t0 = hr();
  const timing = {};
  const out = await decodeImpl(enc, key, sha, timing);
  const cost = hr() - t0;
  noteDecode(out.length, cost, timing);
  await paceDecode(cost);
  return out;
}

// 解码开销统计：每 64 MB 往日志里落一行，诊断包里能直接对比改前改后
// （用 64 MB 而不是 512 MB：真机上一个 3 GB 的条目卡住时，要能马上看到数）
const decStats = { bytes: 0, ms: 0, chunks: 0, aesMs: 0, zstdMs: 0, shaMs: 0 };
// 分块压缩格式分布：VZstd（wasm zstd）与 VZip（LZMA）的耗时差一个数量级，必须分开记
const fmtStats = { vzstd: 0, vzip: 0, other: 0 };
// VZip 里到底是 wasm 在解还是退回了 JS —— 光看「解压 ms/MB」只能猜，这里直接记账
const lzmaStats = { wasmChunks: 0, jsChunks: 0 };
const DEC_LOG_BYTES = 64 * 1024 * 1024;

/*
 * 解码预算（每秒最多花多少毫秒 CPU 在解密+解压+校验上）。
 *
 * LZMA 解压是纯 CPU 硬成本：wasm 版在设备上 69 ms/MB ≈ 每核 14 MB/s，
 * 已经贴着 C 实现的水平了（x86 上用 liblzma 实测 49 ms/MB，比 wasm 还慢），
 * 再换解码器也榨不出几倍。所以「网络很快时手机发烫」这件事，只能靠别把
 * 解码预算打满来解 —— 让下载等一等，而不是让一个大核一直 100%。
 *
 * 0 = 不限速（要最快速度就设 0）。默认 300 ms/s ≈ 4 MB/s 的解压吞吐，
 * 下载期 node-main 大约三成，手机不会烫手。
 */
let decodeBudgetMs = 300;
let paceOn = false; // 只有真正接管下载时才开始限速，测试与打包路径不受影响
const paceStats = { winStart: 0, used: 0, waitedMs: 0, waits: 0 };

/** 设解码预算（毫秒 CPU / 秒，0 = 不限速） */
function setDecodeBudget(ms) {
  const n = Number(ms);
  decodeBudgetMs = Number.isFinite(n) && n >= 0 ? n : decodeBudgetMs;
  paceStats.winStart = 0;
  paceStats.used = 0;
  return decodeBudgetMs;
}

function paceSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 按预算让出时间片：超过本秒预算就睡到下一窗口，把 CPU 让给界面与其它进程 */
async function paceDecode(costMs) {
  if (!paceOn || decodeBudgetMs <= 0) return;
  const now = Date.now();
  if (!paceStats.winStart || now - paceStats.winStart >= 1000) {
    paceStats.winStart = now;
    paceStats.used = 0;
  }
  paceStats.used += costMs || 0;
  const over = paceStats.used - decodeBudgetMs;
  if (over <= 0) return;
  const wait = Math.min(over, 1000);
  paceStats.waitedMs += wait;
  paceStats.waits += 1;
  paceStats.used = 0;
  paceStats.winStart = Date.now() + wait;
  await paceSleep(wait);
}

function noteDecode(bytes, ms, stages = {}) {
  decStats.bytes += bytes || 0;
  decStats.ms += ms || 0;
  decStats.chunks += 1;
  decStats.aesMs += stages.aes || 0;
  decStats.zstdMs += stages.zstd || 0;
  decStats.shaMs += stages.sha || 0;
  if (decStats.bytes < DEC_LOG_BYTES) return;
  const mb = decStats.bytes / 1048576;
  const per = (v) => (v / mb).toFixed(1);
  console.log(`  分块解码：${decStats.chunks} 块 / ${mb.toFixed(0)} MB`
    + `（VZstd ${fmtStats.vzstd} / VZip ${fmtStats.vzip} / 其它 ${fmtStats.other}），`
    + `主线程占用 ${(decStats.ms / 1000).toFixed(1)} s（${(decStats.ms / mb).toFixed(1)} ms/MB：`
    + `解密 ${per(decStats.aesMs)} / 解压 ${per(decStats.zstdMs)} / sha1 ${per(decStats.shaMs)}）`
    + (fmtStats.vzip ? `\n  VZip 解码：wasm ${lzmaStats.wasmChunks} 块 / 内置 JS ${lzmaStats.jsChunks} 块` : '')
    + (paceOn && decodeBudgetMs > 0
      ? `\n  解码限速：预算 ${decodeBudgetMs} ms/s，本次让出 ${(paceStats.waitedMs / 1000).toFixed(1)} s（${paceStats.waits} 次）`
      : ''));
  decStats.bytes = 0;
  decStats.ms = 0;
  decStats.chunks = 0;
  decStats.aesMs = 0;
  decStats.zstdMs = 0;
  decStats.shaMs = 0;
  fmtStats.vzstd = 0;
  fmtStats.vzip = 0;
  fmtStats.other = 0;
  lzmaStats.wasmChunks = 0;
  lzmaStats.jsChunks = 0;
  paceStats.waitedMs = 0;
  paceStats.waits = 0;
}

/** 解码统计快照（测试与诊断用） */
function decodeStats() {
  return {
    ...decStats,
    fmt: { ...fmtStats },
    lzma: { ...lzmaStats },
    pace: { budgetMs: decodeBudgetMs, on: paceOn, ...paceStats },
  };
}

/** 这类错误说明「是我们自己拼的请求/解析有问题」，值得退回 steam-user 的实现再试一次 */
function shouldFallback(e) {
  const msg = String((e && e.message) || e || '');
  if (e && e.badChunk) return false; // 数据本身不对，换实现也一样
  if (/^HTTP (400|401|403|404|405|410)$/.test(msg)) return true;
  return /Zstd|ByteBuffer|头部不符|尾部不符|解压长度/.test(msg);
}

/**
 * 把 steam-user 的 downloadChunk 换成上面的实现。
 * 语义保持一致：有回调走回调（err, data），没回调返回 Promise<{chunk}>。
 *
 * 兜底：我们自己拼的 URL / 解容器如果出了意料之外的问题（4xx、Zstd 解析报错），
 * 自动退回原来的实现跑一次并打一条日志 —— 宁可慢一点，也不要把下载彻底打断。
 */
/** settings.json 里的 decodeBudgetMs（毫秒 CPU/秒；0 = 不限速；null = 没配） */
function readBudgetFromSettings() {
  try {
    const { config } = require('./config');
    const fs = require('fs');
    const path = require('path');
    const file = path.join(config.CACHE_DIR, 'settings.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    if (j.decodeBudgetMs === undefined || j.decodeBudgetMs === null) return null;
    const n = Number(j.decodeBudgetMs);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch { return null; }
}

function install(client) {
  if (!client || client.__fastChunk) return client;
  if (typeof client.downloadChunk !== 'function') {
    console.log('  ⚠ 分块取数：未接管（client 上没有 downloadChunk，仍走 steam-user 的实现）');
    return client;
  }
  const orig = client.downloadChunk.bind(client);
  client.downloadChunk = function downloadChunk(appID, depotID, chunkSha, server, callback) {
    if (typeof server === 'function') { callback = server; server = null; }
    const sha = String(chunkSha || '').toLowerCase();
    const run = fetchAndDecode(this, { appID, depotID, sha, server })
      .catch(async (e) => {
        if (!shouldFallback(e)) throw e;
        if (!fallbackLogged) {
          fallbackLogged = true;
          console.log(`  ⚠ 自建取块失败（${e.message}），已退回 steam-user 的实现；请把这条日志连同诊断包一起反馈`);
        }
        return callOriginal(orig, appID, depotID, sha, server);
      });
    if (typeof callback === 'function') {
      run.then((data) => callback(null, data), (e) => callback(e));
      return undefined;
    }
    return run.then((chunk) => ({ chunk }));
  };
  client.__fastChunk = true;
  // 限速只在真机接管下载时打开：预算来自 settings.json（解码器转成毫秒 CPU/秒），
  // 环境变量 WE_MPKG_DECODE_BUDGET 可覆盖，0 = 不限速。
  const fromSettings = readBudgetFromSettings();
  if (fromSettings !== null) decodeBudgetMs = fromSettings;
  const fromEnv = process.env.WE_MPKG_DECODE_BUDGET;
  if (fromEnv !== undefined && fromEnv !== '') setDecodeBudget(fromEnv);
  paceOn = true;
  console.log('  分块取数：已接管（自建收包，预分配 Buffer + 复用 zstd 解码器）'
    + (decodeBudgetMs > 0
      ? `；解码限速 ${decodeBudgetMs} ms/s（约 ${(decodeBudgetMs / 70).toFixed(1)} MB/s，settings.json 里 decodeBudgetMs: 0 可关掉）`
      : '；解码不限速'));
  return client;
}

/** 兼容 steam-user 的两种调用风格：传回调（返回 promise 也认）/ 只返回 promise */
function callOriginal(orig, appID, depotID, sha, server) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (d) => { if (!settled) { settled = true; resolve(d); } };
    const bad = (e) => { if (!settled) { settled = true; reject(e); } };
    let r;
    try {
      r = orig(appID, depotID, sha, server, (e, d) => (e ? bad(e) : ok(d)));
    } catch (e) {
      bad(e);
      return;
    }
    if (r && typeof r.then === 'function') {
      r.then((x) => ok(x && x.chunk ? x.chunk : x), bad);
    }
  });
}

let fallbackLogged = false;

module.exports = {
  install, fetchAndDecode, fetchEncrypted, depotKey, clearKeyCache, decodeStats,
  // 解容器（VZstd / VZip）单独导出，测试可以直接喂真实容器字节
  unzip, unzipVzip, unzipZstd,
  setDecodeBudget,
  // 测试注入（生产代码不调用）
  __setFetchImpl: (fn) => { fetchImpl = fn || fetchEncrypted; },
  __setDecodeImpl: (fn) => { decodeImpl = fn || defaultDecode; },
  __setLzmaWasm: (on) => { lzmaWasmState = on ? 0 : -1; lzmaWasmMod = null; },
  __setPaceOn: (on) => { paceOn = !!on; },
  __paceDecode: paceDecode,
};
