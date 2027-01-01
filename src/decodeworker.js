/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 解码线程：密文分块 → 明文（→ 直接落盘），也可以自己收包。
 *
 * 为什么整条链都放进来（解密 → 解压 → sha1）：
 * 这三段都是纯 CPU（设备实测 AES 3.8 / LZMA 69 / sha1 1.2 ms/MB），
 * 留在 Node 主线程就是「一个大核被钉满、界面卡、手机烫」。
 *
 * 收包也放进来（type: 'fetch'）：只要密文是从主线程 postMessage 过来的，
 * 每块就有 1 MB 在两条线程之间搬一次 —— 两头各新分配一块外部内存，V8 按
 * 「外部内存压力」每块触发一次 scavenge，平台线程一直有活干（beta.24/25 实测
 * 平台线程 1.1~1.5 s / 64 MB，占 Node CPU 的四成）。让线程自己连 CDN 收包，
 * 这条搬运就整个消失了，主线程只剩「调度一个 id」这点活。
 *
 * 覆盖的容器：VZip（LZMA，主力）与 VZstd（zstd，占现在内容分块的大头）。
 * 只剩 ZIP 分块仍回主线程解 —— 它本来就只要 1 ms/MB 量级，且 steam-user 的
 * 实现绑在自己的模块上，搬进来要连带整包依赖，不值。
 *
 * 依赖刻意保持很轻：steam-crypto、./vzip、./vzstd，加 http/https/netpref。
 */

const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const vzip = require('./vzip');
const vzstd = require('./vzstd');
const nativedecode = require('./nativedecode');
const { CIPHER_PREF } = require('./ciphers');
const { withFamily, family } = require('./netpref');
const { decryptChunk, decryptStats } = require('./steamdecrypt');

const hr = () => Number(process.hrtime.bigint()) / 1e6;

/**
 * 线程内跑一次和主线程相同的 AEAD 基准。
 *
 * 为什么需要：主线程实测 aes-128-gcm ≈ 4.8 ms/MB，可解码线程账单里「解密+解压+sha1」
 * 自报 20 ms/MB、线程 CPU 却有 53 ms/MB，中间约 30 ms/MB 拿不到归属。两种解释：
 *   1) OpenSSL 记录层本身就这么贵（那就只能重编开汇编）；
 *   2) 这类轻负载线程被 EAS 放到小核、频率压着跑，同一份工作在低频率下就是慢几倍。
 * 在同一线程里跑同一份基准，就能把两者分开：worker 明显慢于主线程 → 是频率/调度，
 * 重编 libnative 也没用；两者接近 → 才是实现问题。
 */
let benchCache = null;
function benchOnce() {
  if (benchCache) return benchCache;
  try {
    const r = require('./aesbench').aesBench();
    benchCache = { msPerMb: Number(r.msPerMb) || 0, fastest: r.fastest || '', cpuAes: r.cpuAes };
  } catch (e) {
    benchCache = { msPerMb: 0, fastest: '', cpuAes: null, error: String((e && e.message) || e) };
  }
  return benchCache;
}

/** 线程内 sha1 的 native/JS 分路计数（解密那份在 steamdecrypt.decryptStats，同一个线程内） */
const shaStats = { nativeChunks: 0, jsChunks: 0 };

/** 线程内 native/JS 分路计数快照：线程内存跟主线程不是一份，随回执带回去按线程求增量 */
function cryptoSnapshot() {
  return {
    dNative: decryptStats.nativeChunks,
    dJs: decryptStats.jsChunks,
    sNative: shaStats.nativeChunks,
    sJs: shaStats.jsChunks,
  };
}

// 线程自己那个 isolate 的 GC 计数：V8 平台线程是跨 isolate 共享的，
// 主线程的 perf_hooks 看不到 worker 的回收，只能让它自己数、自己报。
let wgc = { scav: 0, step: 0, ms: 0 };
try {
  const { PerformanceObserver } = require('perf_hooks');
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      const k = (e.detail && e.detail.kind) !== undefined ? e.detail.kind : e.kind;
      if (k === 1) wgc.scav += 1;
      else if (k === 4) wgc.step += 1;
      wgc.ms += Number(e.duration) || 0;
    }
  }).observe({ entryTypes: ['gc'] });
} catch { /* ignore */ }

/** 线程自己的输出缓冲池：明文不送回主线程，就不用每块新分配 1 MB */
const outPool = new Map();
function takeOut(size) {
  const arr = outPool.get(size);
  if (arr && arr.length) return arr.pop();
  return null;
}
function giveOut(buf) {
  if (!buf || !buf.length) return;
  const arr = outPool.get(buf.length) || [];
  if (arr.length >= 4) return;
  arr.push(buf);
  outPool.set(buf.length, arr);
}

/** 定位写：写到 offset 处，写不满就继续写（和主线程那条路一样的语义） */
function writeAll(fd, buf, offset) {
  return new Promise((resolve, reject) => {
    let done = 0;
    const next = () => {
      fs.write(fd, buf, done, buf.length - done, offset + done, (err, n) => {
        if (err) return reject(err);
        if (!n) return reject(new Error('分块写入 0 字节'));
        done += n;
        if (done < buf.length) return next();
        resolve(done);
      });
    };
    next();
  });
}

function postTransfer(msg, bufs) {
  const list = [];
  for (const b of bufs) {
    if (!b || !b.buffer) continue;
    if (b.buffer.detached) continue;
    // 只有「视图恰好覆盖整个 ArrayBuffer」才能转移，否则会带走别的数据
    if (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength && !list.includes(b.buffer)) list.push(b.buffer);
  }
  if (!list.length) { parentPort.postMessage(msg); return; }
  try { parentPort.postMessage(msg, list); }
  catch { parentPort.postMessage(msg); }
}

// ---- 收包缓冲池（只在本线程内流转，不再跨线程） ----
const RECV_ALIGN = 64 * 1024;
const RECV_SLACK = 512 * 1024;
const RECV_POOL_MAX = 16 * 1024 * 1024;
const recvPool = { list: [], bytes: 0, hits: 0, misses: 0 };

function takeRecv(size) {
  const n = Number(size) || 0;
  const want = Math.ceil(n / RECV_ALIGN) * RECV_ALIGN;
  let best = -1;
  for (let i = 0; i < recvPool.list.length; i += 1) {
    const b = recvPool.list[i];
    if (b.length === want) { best = i; break; }
    if (b.length >= n && b.length <= want + RECV_SLACK
      && (best < 0 || b.length < recvPool.list[best].length)) best = i;
  }
  if (best >= 0) {
    const b = recvPool.list[best];
    recvPool.list.splice(best, 1);
    recvPool.bytes -= b.length;
    recvPool.hits += 1;
    return b.length === n ? b : b.subarray(0, n);
  }
  recvPool.misses += 1;
  return Buffer.allocUnsafe(want).subarray(0, n);
}

function giveRecv(buf) {
  if (!buf || !buf.length) return;
  let full = buf;
  if (buf.byteOffset > 0 || buf.byteLength !== buf.buffer.byteLength) {
    try { full = Buffer.from(buf.buffer, 0, buf.buffer.byteLength); } catch { return; }
  }
  if (!full.length || full.length > RECV_POOL_MAX) return;
  if (recvPool.bytes + full.length > RECV_POOL_MAX) return;
  recvPool.list.push(full);
  recvPool.bytes += full.length;
}

/**
 * 连接复用：真机上每块的握手是几十毫秒 CPU，keep-alive 之后只剩 RTT。
 * 主线程那条路用的是它自己的 agent；这里线程内各连各的，互不干扰。
 * maxSockets 给到 4：主线程把「全局在途块」封在 4 路，两条线程分着用刚好。
 */
const keepAliveHttp = new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 4, maxFreeSockets: 4 });
const keepAliveHttps = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 4, maxFreeSockets: 4 });
for (const a of [keepAliveHttp, keepAliveHttps]) /** @type {any} */ (a).scheduling = 'lifo';

/** 把 socket 的关键事实摘出来回主线程：主线程拼「CDN 直连」那一行要用 */
function socketFacts(socket) {
  if (!socket) return null;
  let cipher = '';
  let protocol = '';
  try {
    const c = typeof socket.getCipher === 'function' ? socket.getCipher() : null;
    if (c && c.name) cipher = c.name;
    if (typeof socket.getProtocol === 'function') protocol = socket.getProtocol() || '';
  } catch { /* 拿不到就不报 */ }
  return {
    remoteAddress: socket.remoteAddress || '',
    localAddress: socket.localAddress || '',
    remotePort: socket.remotePort || 0,
    cipher,
    protocol,
  };
}

/**
 * 线程内收一块密文。语义与主线程的 fetchEncrypted 一致：
 * content-length 预分配、边收边拷、空闲 1 s 巡检超时、非 200 直接失败。
 */
function fetchRaw(r, idleTimeoutMs) {
  // 首选：Rust 原生 TLS 收包（rustls + ring，aarch64 走硬件 AES-GCM）。
  // 只在直连 HTTPS 路径生效；失败照常抛给上层（线程连续失败会整场回退主线程/代理）。
  if (r && r.secure && nativedecode.fetchAvailable()) {
    return nativedecode.fetchHttpsAsync(Object.assign({}, r, { family: family() }), idleTimeoutMs)
      .then((res) => ({
        buf: res.buf,
        socket: res.socket || null,
        evts: Number(res.evts) || 0,
        copyMs: Number(res.copyMs) || 0,
        firstMs: Number(res.firstMs) || 0,
        engine: 'rust',
      }), (e) => {
        const err = new Error((e && e.message) || String(e));
        const msg = err.message || '';
        if (/^HTTP \d{3}/.test(msg)) {
          const code = Number(msg.slice(5)) || 0;
          err.statusCode = code;
        }
        throw err;
      });
  }
  return new Promise((resolve, reject) => {
    const tReq = hr();
    const secure = !!r.secure;
    const mod = secure ? https : http;
    let settled = false;
    let timer = null;
    let req = null;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) { clearInterval(timer); timer = null; }
      if (err) reject(err); else resolve(val);
    };
    let lastAct = Date.now();
    const arm = () => {
      lastAct = Date.now();
      if (timer || settled) return;
      timer = setInterval(() => {
        if (settled) { clearInterval(timer); timer = null; return; }
        if (Date.now() - lastAct < idleTimeoutMs) return;
        clearInterval(timer); timer = null;
        done(new Error('Request timed out'));
        try { if (req) req.destroy(); } catch { /* ignore */ }
      }, 1000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    };
    try {
      req = mod.request(withFamily({
        hostname: r.hostname,
        port: Number(r.port) || (secure ? 443 : 80),
        path: r.path,
        method: 'GET',
        agent: secure ? keepAliveHttps : keepAliveHttp,
        // 读水位由主线程按 settings 传下来（默认 64 KB）：Node 每次读都按水位分配缓冲，
        // TLS 记录本身只有约 18 KB，抬到 1 MB 等于每条记录都付一次 1 MB 分配的代价
        highWaterMark: Number(r.hwm) >= 16 * 1024 ? Number(r.hwm) : 64 * 1024,
        ciphers: CIPHER_PREF,
        headers: {
          Host: r.vhost,
          Accept: 'text/html,*/*;q=0.9',
          'Accept-Encoding': 'identity',
          'Accept-Charset': 'ISO-8859-1,utf-8,*;q=0.7',
          'User-Agent': 'Valve/Steam HTTP Client 1.0',
        },
      }), (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          done(Object.assign(new Error('HTTP ' + res.statusCode), { statusCode: res.statusCode }));
          return;
        }
        const facts = socketFacts(res.socket);
        // 首包等待：请求发出到响应头到达（含 TLS 记录解密 + 服务端首字节）。
        // 这不是 CPU，但能对上「线程 CPU 里那块 native 时间」到底是不是发生在收包阶段
        const firstMs = hr() - tReq;
        const len = parseInt(res.headers['content-length'] || '0', 10);
        let out = len > 0 ? takeRecv(len) : null;
        let off = 0;
        // 收包侧记账：事件次数与「拷进自己缓冲」的耗时。
        // 线程 CPU 里刨掉解密/解压/sha1 之后剩下的那块（实测约 29 ms/MB）到底是
        // 每包几十次的 JS 回调开销，还是 TLS 本身，只能靠这两个数分开。
        let evts = 0;
        let copyMs = 0;
        const parts = [];
        arm();
        res.on('data', (c) => {
          arm();
          evts += 1;
          const buf = typeof c === 'string' ? Buffer.from(c, 'binary') : c;
          if (out && off + buf.length <= out.length) {
            const tC = hr();
            buf.copy(out, off);
            copyMs += hr() - tC;
            off += buf.length;
            return;
          }
          if (out) {
            // content-length 与实测不符：扩一次，别直接失败
            const next = Buffer.allocUnsafe(off + buf.length);
            out.copy(next, 0, 0, off);
            buf.copy(next, off);
            out = next;
            off += buf.length;
            return;
          }
          parts.push(buf);
          off += buf.length;
        });
        res.on('error', (e) => done(e));
        res.on('close', () => { if (!res.complete) done(new Error('socket hang up')); });
        res.on('end', () => {
          if (out) {
            if (off !== out.length) {
              giveRecv(out);
              done(new Error(`分块长度不符：期望 ${out.length}，实收 ${off}`));
              return;
            }
            done(null, { buf: out, socket: facts, evts, copyMs, firstMs });
            return;
          }
          done(null, { buf: Buffer.concat(parts, off), socket: facts, evts, copyMs, firstMs });
        });
      });
    } catch (e) {
      done(e);
      return;
    }
    req.on('error', (e) => done(e));
    req.end();
    arm();
  });
}

/**
 * 当前线程自己烧掉的 CPU（毫秒），读不到返回 -1。
 *
 * 首选 /proc/thread-self/schedstat 第一列（纳秒级：在 CPU 上实际运行的时间）——
 * stat 的 utime+stime 是 10 ms 一格，单块 1 MB 收包的 CPU 只有十几毫秒，
 * 用 10 ms 粒度平均出来误差太大；schedstat 不可用时再回落到 stat（USER_HZ 恒为 100）。
 */
function threadCpuMs() {
  try {
    const f = fs.readFileSync('/proc/thread-self/schedstat', 'utf8').trim().split(/\s+/);
    const ns = Number(f[0]);
    if (Number.isFinite(ns)) return ns / 1e6;
  } catch { /* 回落 stat */ }
  try {
    const s = fs.readFileSync('/proc/thread-self/stat', 'utf8');
    const rp = s.lastIndexOf(')');
    // ')' 之后依次是 field3(state)…：utime=field14 → 下标 11，stime=field15 → 下标 12
    const f = s.slice(rp + 2).split(' ');
    return ((Number(f[11]) || 0) + (Number(f[12]) || 0)) * 10;
  } catch { return -1; }
}

/**
 * 诊断基准：在这条一次性线程里对同一 URL 连做两遍 fetchRaw，只量「收包」本身。
 *
 * 为什么单独开一条线程：池里在途块会和它抢 CPU/连接，"解码线程每 MB 的 CPU 里
 * TLS 收包占多少" 必须是干净样本。第一遍含 TCP 建连 + TLS 握手（只做热身），
 * 第二遍复用刚建好的 keep-alive 连接 —— 那才是稳态收一块密文的 TLS 收包 CPU。
 */
async function runNetBench(b) {
  const req = (b && b.req) || {};
  const idle = Math.max(1000, Number(b && b.idleTimeoutMs) || 10000);
  const nativeTls = !!req.secure && nativedecode.fetchAvailable();
  const one = async () => {
    const c0 = threadCpuMs();
    const t0 = hr();
    let res;
    if (nativeTls) {
      // 同步调用：rust-decode helper 子进程里用 getrusage(RUSAGE_THREAD) 量纯收包线程 CPU
      const r = nativedecode.fetchHttpsSync(Object.assign({}, req, { family: family() }), idle);
      res = {
        buf: r.buf, socket: r.socket || null,
        evts: Number(r.evts) || 0, copyMs: Number(r.copyMs) || 0, firstMs: Number(r.firstMs) || 0,
        cpuMs: Number(r.cpuMs), engine: 'rust',
      };
    } else {
      res = await fetchRaw(req, idle);
    }
    const wallMs = hr() - t0;
    const c1 = threadCpuMs();
    const bytes = res.buf.length;
    const out = {
      bytes, wallMs,
      cpuMs: Number.isFinite(res.cpuMs) ? res.cpuMs : (c0 >= 0 && c1 >= 0 ? Math.max(0, c1 - c0) : -1),
      evts: res.evts || 0, copyMs: res.copyMs || 0, firstMs: res.firstMs || 0,
      socket: res.socket || null, engine: res.engine || 'node',
    };
    giveRecv(res.buf);
    return out;
  };
  const warm = await one();
  const reuse = await one();
  const sock = reuse.socket || warm.socket || null;
  return {
    warm, reuse,
    engine: reuse.engine || 'node',
    cipher: (sock && sock.cipher) || '',
    protocol: (sock && sock.protocol) || '',
  };
}

function badErr(msg) {
  return Object.assign(new Error(msg), { badChunk: true });
}

/**
 * 密文 → {plain, out, kind, sha1, ms}。只做计算，不写盘、不碰缓冲池，
 * 让「线程自己收包」与「主线程送包过来」两条路共用同一份解析逻辑。
 */
async function unpackChunk(enc, key, sha, pick) {
  const t0 = hr();
  // 解密走 ./steamdecrypt：steam-crypto 的实现会让 OpenSSL 的报错从流内部冒成
  // 未捕获异常（一条坏密文就能带走整条解码线程），这里换成先校验长度再解。
  const plain = key.length ? decryptChunk(enc, key) : enc;
  const t1 = hr();

  // VZip / VZstd 都在线程里解到明文；ZIP 这类其它容器把明文交回主线程
  let out = null;
  let kind = '';
  if (plain.length >= 4 && plain.toString('latin1', 0, 3) === 'VZa') {
    kind = 'vzip';
    const parsed = vzip.parseVzip(plain);
    // 直接解到复用缓冲里（省一次 1 MB 分配 + 一次拷贝）
    out = vzip.decodeLzma(parsed.alone, parsed.size, pick(parsed.size));
    if (out.length !== parsed.size) {
      throw badErr(`VZip: 解压长度不符（期望 ${parsed.size}，实际 ${out.length}）`);
    }
  } else if (vzstd.isVzstd(plain)) {
    kind = 'vzstd';
    // 解压长度写在容器尾部（crc4 + size4 + pad4 + 'zsv'3，size 在倒数第 11 字节起）
    const hint = plain.length >= 15 ? plain.readUInt32LE(plain.length - 11) : 0;
    out = await vzstd.unzipVzstd(plain, pick(hint));
  }
  const t2 = hr();

  // 只有解到「最终明文」的容器才有可校验的 sha；ZIP 分支拿到的还是压缩字节，
  // 这里算出来的值和 manifest 的 sha 不是一个东西 —— 留空，由主线程解完再算
  // （否则每一块 ZIP 都会被误判成坏块）。
  let sha1 = '';
  if (out && sha) {
    // 优先 Rust native（同样躲开没编进 ARMv8 汇编的 OpenSSL 软实现），失败回退 Node crypto
    const nativeSha = nativedecode.sha1Hex(out);
    if (nativeSha) {
      shaStats.nativeChunks += 1;
      sha1 = nativeSha;
    } else {
      shaStats.jsChunks += 1;
      sha1 = crypto.createHash('sha1').update(out).digest('hex');
    }
  }
  // VZip / VZstd 各路解码次数（线程内累计快照）：线程里的 lzmaStats / zstdStats 跟主线程不是
  // 一份内存，不回传的话主线程的周期日志永远看不到 native 有没有生效 —— 随结果一并带回去，
  // 主线程按线程求增量汇总（decodepool 的 addLz / addZs）。
  const lz = kind === 'vzip'
    ? { native: vzip.lzmaStats.nativeChunks, wasm: vzip.lzmaStats.wasmChunks, js: vzip.lzmaStats.jsChunks }
    : null;
  const zs = kind === 'vzstd'
    ? { native: vzstd.zstdStats.nativeChunks, wasm: vzstd.zstdStats.wasmChunks }
    : null;
  const t3 = hr();
  return { plain, out, kind, sha1, lz, zs, ms: { aes: t1 - t0, unzip: t2 - t1, sha: t3 - t2, total: t3 - t0 } };
}

/** 写盘前先校验：坏块绝不能写进文件（长度 / sha 任一对不上都算坏块） */
async function writeVerified(write, out, sha, sha1) {
  if (Number.isFinite(Number(write.size)) && out.length !== Number(write.size)) {
    throw badErr(`分块长度不一致：期望 ${write.size}，实际 ${out.length}`);
  }
  if (sha && sha1 !== sha) {
    throw badErr(`分块 hash 不一致：${String(sha).slice(0, 10)}…（得到 ${String(sha1).slice(0, 10)}…）`);
  }
  return writeAll(write.fd, out, Number(write.offset) || 0);
}

/**
 * native addon 是否就绪：主线程在起线程池之前已经 dlopen 过（见 nativedecode.load / decodepool.start），
 * 这里只是给本 worker 的 env 再登记一次。就绪时不必再预热 wasm：白占一份 wasm 内存和初始化时间；
 * 万一同一个块 native 解失败，decodeLzma / unzipVzstd 也会在那一刻懒加载 wasm 顶上。
 */
const nativeReady = !!nativedecode.load();

/** 预热：把 wasm 模块在第一条任务之前就载好，避免第一块多花几十毫秒（仅 native 不可用时） */
// 收包基准线程只跑一次 fetch，不预热 wasm：别把初始化 CPU 记到被测线程头上
const isNetBenchWorker = !!(workerData && workerData.netbench);
if (!nativeReady && !isNetBenchWorker) {
  vzip.lzmaWasm();
  vzstd.warm();
}

/**
 * 任务串行化：CPU 那一段（解密 / 解压 / sha1）一个 worker 同时只处理一块，
 * 池子也是这么派发的。但**收包不能串行**：一条线程排着等网络，四条连接就退化成一条了。
 * 所以 fetch 任务在收到响应前不进链，收到字节后再排进链里解。
 */
let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(fn, fn);
  // 链本身必须永远不 reject，否则后面所有块都会被带断
  chain = p.catch(() => { /* 上报已在各分支里做过 */ });
  return p;
}

if (isNetBenchWorker) {
  // 一次性收包基准线程：跑完两遍 fetch 就回结果，由主线程 terminate，不注册 fetch 消息入口
  runNetBench(workerData.netbench).then((r) => {
    parentPort.postMessage({ type: 'netbench', ok: true, r });
  }, (e) => {
    parentPort.postMessage({
      type: 'netbench', ok: false,
      error: (e && e.message) || String(e),
      code: (e && e.code) || '',
    });
  });
} else {
  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'fetch') { handleFetch(msg); return; }
    serial(() => handle(msg)).catch(() => { /* 上报已在 handle 里做过 */ });
  });
}

/**
 * 本线程的 tid（Linux 的 /proc/thread-self 指向「当前线程」，不是进程）。
 * 报给主线程后，CPU 线程日志才能把「解码」和 libuv 的磁盘 I/O 池分开：
 * 两者 comm 都继承主线程的 node-main，光看名字永远分不清谁在烧核。
 */
function selfTid() {
  try { return Number(fs.readFileSync('/proc/thread-self/stat', 'utf8').split(' ')[0]) || 0; } catch { return 0; }
}

function heapMb() {
  return Math.round(process.memoryUsage().heapUsed / 1048576);
}

function gcTake() {
  const r = { ...wgc };
  wgc = { scav: 0, step: 0, ms: 0 };
  return r;
}

async function handle(msg) {
  if (msg.type === 'warm') {
    if (!nativeReady) {
      vzip.lzmaWasm();
      vzstd.warm();
    }
    parentPort.postMessage({ type: 'ready', tid: selfTid() });
    return;
  }
  const { id } = msg;
  // 主线程可能把「上一块用完的缓冲」送进来复用：这样每块就不用再新分配 1 MB，
  // 外部内存不再持续增长，V8 的标记线程也就不会一直在跑。
  // 长度对不上就不用（宁可多分配，也不能把数据写串）。
  const reuse = msg.out && msg.out.byteLength ? Buffer.from(msg.out.buffer, 0, msg.out.byteLength) : null;
  let reused = false;
  const pick = (size) => {
    if (size > 0) {
      const own = takeOut(size);
      if (own) { reused = true; return own; }
    }
    if (reuse && size > 0 && reuse.length === size && !reused) { reused = true; return reuse; }
    return null; // 没有合适的复用缓冲就交给解码器自己分配
  };
  try {
    // 结构化克隆已经把字节复制进来了，这里再做一次 Buffer.from 就是第三次拷贝。
    // 直接包一层零拷贝视图（克隆出来的都是独占 ArrayBuffer，偏移 0）。
    const src = msg.buf;
    const enc = Buffer.isBuffer(src) ? src
      : Buffer.from(src.buffer, src.byteOffset || 0, src.byteLength);
    const key = Buffer.from(msg.key || []);
    // 密文这块的缓冲区还回主线程（还池复用）。注意两点：
    //  - 只有 out 和 enc 是两块内存时才还：ZIP 分支是把 enc 自己当结果交回去的，还了就是串数据；
    //  - 解码器复用的是 msg.out 那块，跟 enc 无关。
    let reuseIn = null;
    const r = await unpackChunk(enc, key, msg.sha || '', pick);
    let out = r.out;
    if (out && enc && enc.buffer !== out.buffer) reuseIn = enc;
    // 写盘也在线程里做：明文一旦回到主线程，主线程那边每块就多一次 1 MB 的外部内存分配，
    // V8 会按「外部内存压力」每块触发一次 scavenge（诊断包里 GC 正是「一块一次」）。
    const wr = msg.write && typeof msg.write.fd === 'number' ? msg.write : null;
    if (wr) {
      if (!out) throw badErr('这块没有解到明文，无法在线程里写盘');
      const wrote = await writeVerified(wr, out, msg.sha || '', r.sha1);
      giveOut(r.out);
      out = null;                   // 明文本线程留着复用，不回传
      const ret = {
        type: 'done',
        id,
        nowrite: true,
        wrote,
        len: r.out.length,
        kind: r.kind,
        isVzip: r.kind === 'vzip',
        lz: r.lz,
        zs: r.zs,
        cs: cryptoSnapshot(),
        sha1: r.sha1,
        pooled: reused,
        wheap: heapMb(),
        ms: r.ms,
        recycle: reuseIn,
        wgc: gcTake(),
      };
      if (reuseIn) parentPort.postMessage(ret, [reuseIn.buffer]);
      else parentPort.postMessage(ret);
      return;
    }
    postTransfer({
      type: 'done',
      id,
      out,
      // 收包缓冲还回去：主线程靠它回池复用，不回就是每块新分配 1 MB
      recycle: reuseIn,
      plain: out ? null : r.plain,
      kind: r.kind,
      isVzip: r.kind === 'vzip',
      lz: r.lz,
      zs: r.zs,
      cs: cryptoSnapshot(),
      sha1: r.sha1,
      pooled: reused,
      wheap: heapMb(),
      ms: r.ms,
      wgc: gcTake(),
    }, [out, out ? null : r.plain, reuseIn]);
  } catch (e) {
    parentPort.postMessage({
      type: 'fail',
      id,
      message: (e && e.message) || String(e),
      // VZip 长度不符=数据本身坏（主线程重解也一样），直接判坏块让上层重试这一块；
      // VZstd 不在这里判：万一我们的容器解析和某个 CDN 变体对不上，主线程还能退回
      // steam-user 的 unzip 再试一次，过早判死会把一个本来能下的文件整份判失败。
      badChunk: !!(e && e.badChunk),
    });
  }
}

/**
 * 线程自己收一块：收包 → 解密 → 解压 → 校验 → 写盘，全程不经过主线程。
 * 主线程只发一个请求描述、收一个结果凭据。
 */
function handleFetch(msg) {
  const t0 = hr();
  // 只在主线程明确要求时跑（诊断窗口的第一块），平时零开销
  const bench = msg.bench ? benchOnce() : null;
  const idle = Math.max(1000, Number(msg.idleTimeoutMs) || 10000);
  fetchRaw(msg.req || {}, idle).then((res) => {
    const netMs = hr() - t0;
    // 收到字节了才进串行链：网络等待期间这条线程还能起别的 fetch
    serial(async () => {
      let borrowed = null;
      const pick = (size) => {
        if (!(size > 0)) return null;
        const b = takeOut(size);
        if (b) borrowed = b;
        return b;
      };
      try {
        const key = Buffer.from(msg.key || []);
        const r = await unpackChunk(res.buf, key, msg.sha || '', pick);
        const wr = msg.write && typeof msg.write.fd === 'number' ? msg.write : null;
        if (!wr) throw badErr('线程取块必须带写盘目标');
        // 不是 VZip / VZstd 的容器（例如老 depot 的 ZIP 分块）线程解不了：
        // 这不是坏块，交给主线程按原路径（steam-user 的 unzip）解，别把它判成失败。
        if (!r.out) throw Object.assign(new Error('这块不是 VZip / VZstd 容器'), { notContainer: true });
        const tW = hr();
        const wrote = await writeVerified(wr, r.out, msg.sha || '', r.sha1);
        const writeMs = hr() - tW;
        giveOut(r.out);
        if (borrowed && borrowed !== r.out) giveOut(borrowed);
        parentPort.postMessage({
          type: 'done',
          id: msg.id,
          nowrite: true,
          wrote,
          len: r.out.length,
          kind: r.kind,
          lz: r.lz,
          zs: r.zs,
          cs: cryptoSnapshot(),
          sha1: r.sha1,
          wheap: heapMb(),
          net: {
            ms: netMs, socket: res.socket || null,
            evts: res.evts || 0, copyMs: res.copyMs || 0,
            firstMs: res.firstMs || 0, writeMs, spanMs: hr() - t0,
            engine: res.engine || 'node',
            bench,
          },
          ms: Object.assign({}, r.ms, { net: netMs }),
          wgc: gcTake(),
        });
      } catch (e) {
        // 数据类错误（长度 / hash 不符、容器不认识）：主线程据此判坏块或回退主线程解
        parentPort.postMessage({
          type: 'fail',
          id: msg.id,
          phase: 'data',
          badChunk: !!(e && e.badChunk),
          notContainer: !!(e && e.notContainer),
          message: (e && e.message) || String(e),
        });
      } finally {
        giveRecv(res.buf);
      }
    }).catch(() => { /* 上报已在上面做过 */ });
  }).catch((e) => {
    parentPort.postMessage({
      type: 'fail',
      id: msg.id,
      phase: 'net',
      code: (e && e.code) || '',
      // 超时 / 连接被回收这类错误只能靠文案认（主线程的 staleSocketError 看的就是这句）
      message: (e && e.message) || String(e),
    });
  });
}
