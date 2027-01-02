/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * Rust 解码辅助程序桥（rust-decode 子进程，原 librustdecode N-API addon）。
 *
 * 进程隔离：不再在当前 Node 进程 dlopen 原生 addon。
 * VZip(LZMA) / VZstd(zstd) 分块解码、AES 分块解密、SHA1、CRC32、rustls 收包
 * 全部交给独立 rust-decode 子进程（二进制帧协议走 stdin/stdout）。
 * 原生侧 panic / 越界 / 分配失败只会终止子进程，由调用方回退 wasm / 内置 JS /
 * Node https，绝不让「想省 CPU」这件事把下载搞挂。
 *
 * 进程模型：
 *   - helper 模式：每条 JS 线程懒启动一条常驻子进程，按序处理同步 CPU 运算；
 *   - fetch-helper 模式：每条解码 worker 懒启动一条并发收包子进程，支持多块并发在途，
 *     进程内共享 rustls 连接池。
 * 探测顺序（第一个能跑通的胜出）：
 *   1. 环境变量 WEM_RUST_DECODE（显式指定）
 *   2. 安卓原生库目录里的 librustdecode.so（Gradle/流水线打包的可执行文件）
 *   3. 仓库 rust/decode/target/release/rust-decode（本地 cargo build 产物）
 *   4. .cache/toolchain/bin/rust-decode 与 PATH
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const mediasandbox = require('./mediasandbox');

const IN_MAIN_THREAD = (() => {
  try { return require('worker_threads').isMainThread; } catch { return true; }
})();

const EXE = process.platform === 'win32' ? 'rust-decode.exe' : 'rust-decode';
const MIN_VERSION = 1;
const MAX_FRAME = 300 * 1024 * 1024;

const OP_LZMA = 1;
const OP_ZSTD = 2;
const OP_DECRYPT = 3;
const OP_SHA1 = 4;
const OP_CRC32_UPDATE = 5;
const OP_CRC32 = 6;
const OP_FETCH = 7;

/**
 * 传给 rust-decode 子进程的最小环境变量白名单（统一由 mediasandbox 提供）：
 * 不把主服务环境里的令牌、代理凭据、签名密钥等泄露给处理不可信媒体的子进程。
 */
function childEnv() {
  return mediasandbox.childEnv();
}

/** 安卓原生库目录候选（与 rusttex.js 同一套逻辑） */
function androidNativeDirs() {
  const dirs = [];
  const add = (d) => { if (d && dirs.indexOf(d) === -1) dirs.push(d); };
  if (process.env.WEM_NATIVE_LIB_DIR) add(process.env.WEM_NATIVE_LIB_DIR);
  if (process.platform === 'android') {
    try {
      const maps = fs.readFileSync('/proc/self/maps', 'utf8');
      for (const line of maps.split('\n')) {
        const m = line.match(/(\/\S*\/lib\/[^/]+\/libnode\.so)/);
        if (m) add(path.dirname(m[1]));
      }
    } catch { /* ignore */ }
  }
  for (const d of String(process.env.LD_LIBRARY_PATH || '').split(':')) add(d);
  return dirs;
}

function candidates() {
  const out = [];
  // 安卓：nativeLibraryDir 里的 librustdecode.so 是安装时解出来的可执行文件，先试这里
  for (const dir of androidNativeDirs()) {
    out.push(path.join(dir, 'librustdecode.so'));
    out.push(path.join(dir, EXE));
  }
  const env = process.env.WEM_RUST_DECODE || process.env.WE_RUST_DECODE;
  if (env) out.push(env);
  out.push(path.join(__dirname, '..', 'bin', EXE));
  out.push(path.join(__dirname, '..', 'rust', 'decode', 'target', 'release', EXE));
  out.push(path.join(__dirname, '..', '.cache', 'toolchain', 'bin', EXE));
  if (process.env.PATH) {
    const sep = process.platform === 'win32' ? ';' : ':';
    for (const dir of process.env.PATH.split(sep)) {
      if (dir) out.push(path.join(dir, EXE));
    }
  }
  if (process.platform === 'android' || process.env.LD_LIBRARY_PATH) {
    for (const dir of String(process.env.LD_LIBRARY_PATH || '').split(':')) {
      if (!dir) continue;
      out.push(path.join(dir, 'librustdecode.so'));
      out.push(path.join(dir, EXE));
    }
  }
  return out;
}

let probe; // undefined = 未探测；null = 不可用；string = 可执行文件路径
let lastError = null;

function usable(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    try { fs.chmodSync(file, 0o755); } catch { /* ignore */ }
    const r = spawnSync(file, ['version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: childEnv(),
      windowsHide: true,
    });
    if (r.error) { lastError = r.error; return false; }
    const line = String(r.stdout || '').trim().split('\n').pop();
    const info = JSON.parse(line);
    return !!(info && info.ok === true && info.name === 'rust-decode'
      && Number(String(info.version).split('.')[0]) >= MIN_VERSION);
  } catch (e) {
    lastError = e;
    return false;
  }
}

/** 返回可用的 rust-decode 可执行文件路径；没有则 null（结果线程内缓存） */
function load() {
  if (probe !== undefined) return probe;
  probe = null;
  // 显式关闭（测试/排障）：WEM_RUST_DECODE=0 或 off 时直接回退 wasm/JS
  const forceOff = String(process.env.WEM_RUST_DECODE || '').trim().toLowerCase();
  if (forceOff === '0' || forceOff === 'off') return probe;
  for (const file of candidates()) {
    if (usable(file)) { probe = file; break; }
  }
  if (IN_MAIN_THREAD) {
    if (probe) console.log('  解码加速：rust-decode 子进程就绪 @ ' + probe);
    else if (lastError) console.log('  解码加速：rust-decode 不可用，回退 wasm/JS（' + (lastError.message || lastError) + '）');
  }
  return probe;
}

// ---------------- 同步 CPU helper ----------------

let helper = null; // { child, inFd, outFd, nextId, alive }
let helperBroken = false;
let syncFailures = 0;

function getSyncHelper() {
  if (helper && helper.alive) return helper;
  if (helperBroken) return null;
  const bin = load();
  if (!bin) return null;
  let child = null;
  try {
    child = spawn(bin, ['helper'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: childEnv(),
      windowsHide: true,
    });
    child.on('error', () => { /* 下次调用会走写/读失败降级 */ });
    child.on('exit', () => {
      if (helper && helper.child === child) { helper.alive = false; helper = null; }
    });
    // 管道 fd 直接做阻塞读写：worker 线程里同步 IPC 不依赖事件循环。
    const inFd = child.stdin && child.stdin._handle && child.stdin._handle.fd;
    const outFd = child.stdout && child.stdout._handle && child.stdout._handle.fd;
    if (typeof inFd !== 'number' || typeof outFd !== 'number') {
      throw new Error('rust-decode helper 管道 fd 不可用');
    }
    const childStdin = child.stdin;
    const childStdout = child.stdout;
    try { child.stdin.on('error', () => { /* 由同步读写失败兜底 */ }); } catch { /* ignore */ }
    try { child.stdout.on('error', () => { /* ignore */ }); } catch { /* ignore */ }
    try { child.unref(); } catch { /* ignore */ }
    try { childStdin.unref && childStdin.unref(); } catch { /* ignore */ }
    try { childStdout.unref && childStdout.unref(); } catch { /* ignore */ }
    const st = { child, inFd, outFd, nextId: 1, alive: true };
    helper = st;
    return st;
  } catch (e) {
    lastError = e;
    helperBroken = true;
    try { if (child) child.kill(); } catch { /* ignore */ }
    return null;
  }
}

// Node 的 child_process 管道是 O_NONBLOCK：readSync/writeSync 可能抛 EAGAIN。
// 用 Atomics.wait 做 1ms 退避，避免忙等烧 CPU（主线程与 worker 线程都可用）。
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) {
  try { Atomics.wait(sleepCell, 0, 0, ms); } catch { /* ignore */ }
}

/**
 * 同步 helper 单次调用的硬超时：不可信压缩块/容器让 Rust 侧卡死时，
 * 不能让调用线程无限等管道（EAGAIN 循环会永远转），到点杀子进程并返回失败由上层回退。
 * 最大输出 64 MB，正常解码在几秒内；60 秒留足慢机余量。
 */
const SYNC_CALL_TIMEOUT_MS = 60000;

function writeAllSync(fd, buf, off = 0, len = buf.length, deadline = Infinity) {
  let pos = off;
  const end = off + len;
  while (pos < end) {
    let n = 0;
    try {
      n = fs.writeSync(fd, buf, pos, end - pos);
    } catch (e) {
      if (e && e.code === 'EAGAIN') {
        if (Date.now() >= deadline) throw new Error('rust-decode helper 写入超时');
        sleepMs(1);
        continue;
      }
      throw e;
    }
    if (!(n > 0)) throw new Error('rust-decode helper write 失败');
    pos += n;
  }
}

function readExactSync(fd, buf, off, len, deadline = Infinity) {
  let pos = off;
  const end = off + len;
  while (pos < end) {
    let n = 0;
    try {
      n = fs.readSync(fd, buf, pos, end - pos, null);
    } catch (e) {
      if (e && e.code === 'EAGAIN') {
        if (Date.now() >= deadline) throw new Error('rust-decode helper 读取超时');
        sleepMs(1);
        continue;
      }
      throw e;
    }
    if (!(n > 0)) throw new Error('rust-decode helper 已退出');
    pos += n;
  }
}

/**
 * 同步调用 helper。成功返回响应 payload Buffer；原生返回错误或 helper 故障返回 null。
 * @param {number} op
 * @param {Buffer[]} parts
 * @returns {Buffer|null}
 */
function callSync(op, parts) {
  const st = getSyncHelper();
  if (!st) return null;
  let total = 0;
  for (const p of parts) {
    total += p.length;
    if (total > MAX_FRAME) { lastError = new Error('rust-decode 请求过大'); return null; }
  }
  const id = st.nextId++;
  if (st.nextId > 0xffffffff) st.nextId = 1;
  const head = Buffer.allocUnsafe(9);
  head[0] = op;
  head.writeUInt32BE(id >>> 0, 1);
  head.writeUInt32BE(total >>> 0, 5);
  const deadline = Date.now() + SYNC_CALL_TIMEOUT_MS;
  try {
    writeAllSync(st.inFd, head, 0, head.length, deadline);
    for (const p of parts) if (p.length) writeAllSync(st.inFd, p, 0, p.length, deadline);
    const rh = Buffer.allocUnsafe(9);
    readExactSync(st.outFd, rh, 0, 9, deadline);
    const status = rh[0];
    const rid = rh.readUInt32BE(1);
    const rlen = rh.readUInt32BE(5);
    if (rlen > MAX_FRAME) throw new Error('rust-decode 响应过大');
    const data = Buffer.allocUnsafe(rlen);
    if (rlen) readExactSync(st.outFd, data, 0, rlen, deadline);
    if (rid !== (id >>> 0)) throw new Error('rust-decode 响应 id 不匹配');
    if (status !== 0) {
      lastError = new Error(data.toString('utf8') || 'rust-decode 执行失败');
      return null;
    }
    return data;
  } catch (e) {
    lastError = e;
    st.alive = false;
    if (helper === st) helper = null;
    try { st.child.kill(); } catch { /* ignore */ }
    syncFailures += 1;
    if (syncFailures >= 3) helperBroken = true;
    return null;
  }
}

/** VZip 单块 LZMA 解码；不可用或失败返回 null */
function lzmaDecompress(alone, size) {
  if (!alone || !Number.isFinite(size) || size <= 0 || size > 64 * 1024 * 1024) return null;
  const s = Buffer.allocUnsafe(4);
  s.writeUInt32BE(size >>> 0, 0);
  return callSync(OP_LZMA, [s, Buffer.isBuffer(alone) ? alone : Buffer.from(alone)]);
}

/** VZstd 单块 zstd 解码；不可用或失败返回 null */
function zstdDecompress(compressed, size) {
  if (!compressed || !Number.isFinite(size) || size <= 0 || size > 64 * 1024 * 1024) return null;
  const s = Buffer.allocUnsafe(4);
  s.writeUInt32BE(size >>> 0, 0);
  return callSync(OP_ZSTD, [s, Buffer.isBuffer(compressed) ? compressed : Buffer.from(compressed)]);
}

/** Steam 分块 AES-256-CBC 解密（前 16 字节 ECB 解 IV）；不可用或失败返回 null */
function decryptChunk(input, key) {
  if (!input || !key || key.length !== 32) return null;
  return callSync(OP_DECRYPT, [Buffer.isBuffer(key) ? key : Buffer.from(key), Buffer.isBuffer(input) ? input : Buffer.from(input)]);
}

/** SHA-1（小写 hex）；不可用或失败返回 null */
function sha1Hex(data) {
  const out = callSync(OP_SHA1, [Buffer.isBuffer(data) ? data : Buffer.from(data)]);
  return out ? out.toString('utf8') : null;
}

/** 增量 CRC32（与 zip.js crc32Update 同语义）；不可用返回 null */
function crc32Update(crc, data) {
  const s = Buffer.allocUnsafe(4);
  s.writeUInt32BE(crc >>> 0, 0);
  const out = callSync(OP_CRC32_UPDATE, [s, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
  return out && out.length === 4 ? out.readUInt32BE(0) : null;
}

/** 整块 CRC32（标准 IEEE）；不可用返回 null */
function crc32(data) {
  const out = callSync(OP_CRC32, [Buffer.isBuffer(data) ? data : Buffer.from(data)]);
  return out && out.length === 4 ? out.readUInt32BE(0) : null;
}

// ---------------- HTTPS 收包（rustls + ring） ----------------

/** 协议里 timeout 字段是 u32；超时上限夹紧并取整，避免非法值在绑定层抛类型错误 */
function fetchTimeoutMs(idleTimeoutMs) {
  const n = Number(idleTimeoutMs);
  const ms = Number.isFinite(n) && n > 0 ? Math.round(n) : 10000;
  return Math.max(1000, Math.min(0xffffffff, ms));
}

function encodeFetchReq(req, idleTimeoutMs) {
  const host = Buffer.from(String(req.hostname || ''), 'utf8');
  const vhost = Buffer.from(String(req.vhost || req.hostname || ''), 'utf8');
  const pth = Buffer.from(String(req.path || '/'), 'utf8');
  if (host.length > 65535 || vhost.length > 65535 || pth.length > 30 * 1024 * 1024) {
    throw new Error('fetch 请求字段过长');
  }
  const port = Number(req.port) || 443;
  if (!(port > 0 && port <= 65535)) throw new Error('端口非法: ' + port);
  const family = Number(req.family) === 0 ? 0 : 4;
  const buf = Buffer.allocUnsafe(2 + host.length + 2 + vhost.length + 4 + pth.length + 2 + 4 + 1);
  let o = 0;
  buf.writeUInt16BE(host.length, o); o += 2; host.copy(buf, o); o += host.length;
  buf.writeUInt16BE(vhost.length, o); o += 2; vhost.copy(buf, o); o += vhost.length;
  buf.writeUInt32BE(pth.length, o); o += 4; pth.copy(buf, o); o += pth.length;
  buf.writeUInt16BE(port, o); o += 2;
  buf.writeUInt32BE(fetchTimeoutMs(idleTimeoutMs), o); o += 4;
  buf.writeUInt8(family, o);
  return buf;
}

function decodeFetchPayload(buf) {
  let o = 0;
  const str16 = () => {
    if (o + 2 > buf.length) throw new Error('fetch 响应截断');
    const n = buf.readUInt16BE(o); o += 2;
    if (o + n > buf.length) throw new Error('fetch 响应截断');
    const s = buf.toString('utf8', o, o + n); o += n;
    return s;
  };
  const remoteAddress = str16();
  const localAddress = str16();
  if (o + 2 > buf.length) throw new Error('fetch 响应截断');
  const remotePort = buf.readUInt16BE(o); o += 2;
  const cipher = str16();
  const protocol = str16();
  if (o + 8 + 4 + 8 + 8 > buf.length) throw new Error('fetch 响应截断');
  const firstMs = buf.readDoubleBE(o); o += 8;
  const evts = buf.readUInt32BE(o); o += 4;
  const copyMs = buf.readDoubleBE(o); o += 8;
  const cpuMs = buf.readDoubleBE(o); o += 8;
  return {
    buf: buf.subarray(o),
    socket: { remoteAddress, localAddress, remotePort, cipher, protocol },
    firstMs,
    evts,
    copyMs,
    cpuMs,
  };
}

/** HTTPS 直连收包（rustls + ring）是否可用 */
function fetchAvailable() {
  return load() !== null;
}

/** 同步 HTTPS GET（只在一次性收包基准线程里用：量的是当前线程 CPU）；失败抛错 */
function fetchHttpsSync(req, idleTimeoutMs) {
  if (!load()) throw new Error('native TLS fetch 不可用');
  const payload = encodeFetchReq(req, idleTimeoutMs);
  const data = callSync(OP_FETCH, [payload]);
  if (!data) throw lastError || new Error('native TLS fetch 失败');
  return decodeFetchPayload(data);
}

// ---------------- 异步并发收包 helper（每条 worker 一条） ----------------

let fetchHelper = null; // { child, pending, nextId, alive }
let fetchBroken = false;
let fetchFailures = 0;

/** 收包 helper 空闲时 unref（不拖住进程退出），有在途请求时 ref（等响应） */
function setFetchHandleRef(st, on) {
  const fn = on ? 'ref' : 'unref';
  try { if (st.child && typeof st.child[fn] === 'function') st.child[fn](); } catch { /* ignore */ }
  try { if (st.child.stdin && typeof st.child.stdin[fn] === 'function') st.child.stdin[fn](); } catch { /* ignore */ }
  try { if (st.child.stdout && typeof st.child.stdout[fn] === 'function') st.child.stdout[fn](); } catch { /* ignore */ }
}

function failFetchPending(st, err) {
  for (const [, p] of st.pending) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  st.pending.clear();
}

function failFetchHelper(st, err) {
  if (!st || !st.alive) return;
  st.alive = false;
  failFetchPending(st, err);
  if (fetchHelper === st) fetchHelper = null;
  fetchFailures += 1;
  if (fetchFailures >= 3) fetchBroken = true;
  try { st.child.kill(); } catch { /* ignore */ }
}

function handleFetchFrame(st, status, id, buf) {
  const p = st.pending.get(id);
  if (!p) return;
  st.pending.delete(id);
  clearTimeout(p.timer);
  if (st.pending.size === 0) setFetchHandleRef(st, false);
  if (status !== 0) {
    const msg = buf.toString('utf8') || 'native TLS fetch 失败';
    p.reject(new Error(msg));
    return;
  }
  // 成功响应说明子进程链路健康，重置连续失败计数：
  // 只统计「连续」失败，避免偶发失败在多次重启后累计触发永久熔断。
  fetchFailures = 0;
  try {
    p.resolve(decodeFetchPayload(buf));
  } catch (e) {
    p.reject(e);
  }
}

function onFetchStdoutData(st, chunk) {
  if (!chunk || !chunk.length) return;
  if (!st.rxHeader) { st.rxHeader = Buffer.allocUnsafe(9); st.rxHeaderFill = 0; }
  let off = 0;
  while (off < chunk.length) {
    if (!st.rxResp) {
      const need = 9 - st.rxHeaderFill;
      const take = Math.min(need, chunk.length - off);
      chunk.copy(st.rxHeader, st.rxHeaderFill, off, off + take);
      st.rxHeaderFill += take;
      off += take;
      if (st.rxHeaderFill === 9) {
        const status = st.rxHeader[0];
        const id = st.rxHeader.readUInt32BE(1);
        const len = st.rxHeader.readUInt32BE(5);
        st.rxHeaderFill = 0;
        if (len > MAX_FRAME) {
          failFetchHelper(st, new Error('rust-decode 响应过大'));
          return;
        }
        st.rxResp = { status, id, len, buf: Buffer.allocUnsafe(len), fill: 0 };
        if (len === 0) {
          const r = st.rxResp;
          st.rxResp = null;
          handleFetchFrame(st, r.status, r.id, r.buf);
        }
      }
    } else {
      const r = st.rxResp;
      const need = r.len - r.fill;
      const take = Math.min(need, chunk.length - off);
      chunk.copy(r.buf, r.fill, off, off + take);
      r.fill += take;
      off += take;
      if (r.fill === r.len) {
        st.rxResp = null;
        handleFetchFrame(st, r.status, r.id, r.buf);
      }
    }
  }
}

function spawnFetchHelper() {
  if (fetchBroken) return null;
  const bin = load();
  if (!bin) return null;
  let child = null;
  try {
    child = spawn(bin, ['fetch-helper'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: childEnv(),
      windowsHide: true,
    });
    const st = { child, pending: new Map(), nextId: 1, alive: true, rxHeader: null, rxHeaderFill: 0, rxResp: null };
    child.stdout.on('data', (c) => onFetchStdoutData(st, c));
    child.stdin.on('error', () => { /* 写失败由写调用 catch 兜底 */ });
    child.stdout.on('error', () => { /* exit 事件兜底 */ });
    child.on('error', (e) => failFetchHelper(st, e));
    child.on('exit', (code) => failFetchHelper(st, new Error(`rust-decode fetch helper 退出（${code}）`)));
    // 空闲时 unref，避免 idle helper 拖住进程/worker 退出；有在途请求时再 ref。
    setFetchHandleRef(st, false);
    return st;
  } catch (e) {
    lastError = e;
    fetchBroken = true;
    try { if (child) child.kill(); } catch { /* ignore */ }
    return null;
  }
}

/** 异步 HTTPS GET（子进程内独立 Rust 线程 + 连接池，支持并发在途）；失败 reject */
function fetchHttpsAsync(req, idleTimeoutMs) {
  if (!load()) {
    return Promise.reject(new Error('native TLS fetch 不可用'));
  }
  if (fetchBroken) {
    return Promise.reject(new Error((lastError && lastError.message) || 'native TLS fetch 不可用'));
  }
  let payload;
  try {
    payload = encodeFetchReq(req, idleTimeoutMs);
  } catch (e) {
    return Promise.reject(e);
  }
  let st = fetchHelper;
  if (!st || !st.alive) {
    st = spawnFetchHelper();
    if (!st) return Promise.reject(new Error((lastError && lastError.message) || 'native TLS fetch 不可用'));
    fetchHelper = st;
  }
  return new Promise((resolve, reject) => {
    let id = st.nextId++;
    if (st.nextId > 0xffffffff) st.nextId = 1;
    if (id === 0) id = st.nextId++;
    if (st.pending.size === 0) setFetchHandleRef(st, true);
    const timeoutMs = Math.max(5000, fetchTimeoutMs(idleTimeoutMs)) + 30000;
    const timer = setTimeout(() => {
      if (st.pending.delete(id)) {
        if (st.pending.size === 0) setFetchHandleRef(st, false);
        reject(new Error('Request timed out'));
      }
    }, timeoutMs);
    if (timer.unref) timer.unref();
    st.pending.set(id, { resolve, reject, timer });
    const head = Buffer.allocUnsafe(9);
    head[0] = OP_FETCH;
    head.writeUInt32BE(id >>> 0, 1);
    head.writeUInt32BE(payload.length >>> 0, 5);
    try {
      st.child.stdin.write(head);
      st.child.stdin.write(payload);
    } catch (e) {
      clearTimeout(timer);
      st.pending.delete(id);
      reject(e);
      failFetchHelper(st, e);
    }
  });
}

module.exports = {
  load, lzmaDecompress, zstdDecompress, decryptChunk, sha1Hex,
  crc32Update, crc32, fetchAvailable, fetchHttpsSync, fetchHttpsAsync,
};
