// @ts-check
/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 解码线程池：把「AES 解密 + LZMA 解压 + sha1」整条链从 Node 主线程挪到独立线程，
 * 并分摊到多个核上。
 *
 * 为什么要挪：
 *  - 主线程被 69 ms/MB 的解压占住时，本机 API 就一个请求都处理不了（切 tab 要等）；
 *  - 单线程只能跑在一个核上，安卓调度会把它放在大核并钉满 —— 那是最烫的用法；
 *  - 拆成几条线程后，同一份数据的工作量分到多个核上，单核占用大幅下降。
 *
 * 省电的关键不是「线程越少越好」：安卓的 EAS 按「每条线程自己的利用率」挑核，
 * 一条满载线程会被放大核并拉高频，几条各占一两成的轻线程会被放到能效核上。
 * 所以这里是「够用、均分、每条都别跑满」。
 *
 * 线程池是「尽力而为」的：worker 起不来（某些 nodejs-mobile 构建不支持 worker_threads）、
 * 中途崩了、超时了，一律退回主线程同步解，绝不让下载失败。
 */

const os = require('os');
const path = require('path');
const { warnOnce } = require('./warn');
const mstats = require('./mstats');

const hr = () => Number(process.hrtime.bigint()) / 1e6;

const WORKER_FILE = path.join(__dirname, 'decodeworker.js');
const CHUNK_TIMEOUT_MS = 60000;

/**
 * 不可信媒体隔离：每条解码 worker 的 V8 资源上限。
 * 工坊媒体/压缩块来自不可信内容，给 worker 的堆和栈设硬上限，
 * 超限时只让这一条线程退出（由现有 dropWorker/主线程回退兜底），不拖垮整个 Node 进程；
 * execArgv 置空，避免继承主进程的调试/实验参数。
 */
const WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 128,
  maxYoungGenerationSizeMb: 16,
  stackSizeMb: 4,
});

/**
 * 线程数默认 3（8 核以上）／2（4 核）：每条 V8 isolate + wasm 实例常驻约 40 MB，
 * 4 条实测稳态多占 120 MB，手机上不值当 —— 3 条已经能把单核占用摊掉三分之二。
 */
function defaultWorkers() {
  const cores = os.cpus().length || 4;
  return Math.max(2, Math.min(3, Math.floor(cores / 2)));
}

const stats = { ok: 0, fail: 0, timeout: 0, spawnError: null, workers: 0, want: 0, workerHeapMb: 0, workerScav: 0, workerMark: 0,
  // VZip 各路解码次数（native Rust addon / wasm / 内置 JS）：线程回执里带的是线程内累计值，这里按线程求增量汇总
  lzma: { native: 0, wasm: 0, js: 0 },
  // VZstd 各路解码次数（native Rust addon / wasm）：口径同 lzma
  zstd: { native: 0, wasm: 0 },
  // 分块解密与 sha1 走的是 native 还是 JS 回退：口径同 lzma（线程回执按线程求增量）
  crypto: { decryptNative: 0, decryptJs: 0, shaNative: 0, shaJs: 0 } };

let shuttingDown = false; // 主动终止（进程退出/测试清理）时不要报错
let started = false;      // 是否已经尝试过起线程
let disabled = false;     // 起不来就永久关掉，不再重试

/** 整体降级到主线程时的通知：chunkfetch 用它把解码预算从 900 收回到 300 */
let poolDownCb = null;
function onPoolDown(cb) {
  poolDownCb = typeof cb === 'function' ? cb : null;
}
/** 只在「未降级 → 已降级」的边沿通知一次，避免重复触发回调 */
function markDisabled(reason) {
  if (disabled) return;
  disabled = true;
  if (reason) stats.spawnError = reason;
  if (poolDownCb) { try { poolDownCb(); } catch { /* 通知失败不影响降级本身 */ } }
}
let workers = [];         // slot 列表
let nextId = 1;

/** settings.json 里的 decodeThreads（1~8；没配返回 0） */
function readThreadsFromSettings() {
  try {
    const { config } = require('./config');
    const fs = require('fs');
    const j = JSON.parse(fs.readFileSync(path.join(config.CACHE_DIR, 'settings.json'), 'utf8')) || {};
    if (j.decodeThreads === undefined || j.decodeThreads === null) return 0;
    const n = Number(j.decodeThreads);
    return Number.isFinite(n) && n > 0 ? Math.min(8, Math.floor(n)) : 0;
  } catch { return 0; }
}

function available() {
  if (disabled) return false;
  if (!started) start();
  return !disabled && workers.length > 0;
}

function start() {
  if (started) return;
  started = true;
  shuttingDown = false;
  let Worker;
  try {
    ({ Worker } = require('worker_threads'));
  } catch (e) {
    markDisabled((e && e.message) || String(e));
    console.log(`  ⚠ 解码线程不可用（本机 Node 没有 worker_threads），解码留在主线程：${stats.spawnError}`);
    return;
  }
  let want = defaultWorkers();
  const envN = Number(process.env.WE_MPKG_DECODE_THREADS);
  if (Number.isFinite(envN) && envN > 0) want = Math.max(1, Math.min(8, Math.floor(envN)));
  const fromSettings = readThreadsFromSettings();
  if (fromSettings) want = fromSettings;
  stats.want = want;
  CachedWorker = Worker;

  // 关键顺序：native 解码 addon 必须先在主线程 dlopen（注册第一个 N-API env），
  // 之后才能起 worker。napi-rs 2.x 的多 env 机制在「第一个 env 是 worker」时，
  // 该 worker 退出/销毁会让整个进程 SIGSEGV（无任何 panic 文本，beta.2 真机闪退的候选根因之一，
  // 宿主上单 worker dlopen 后一退出即可复现）；主线程先注册后，worker 再加载只是登记自己的 env，
  // 反复建/停都干净。加载失败也没关系：worker 里会被门控拦住，回退 wasm。
  try { require('./nativedecode').load(); } catch { /* 增强项失败不影响解码 */ }

  let created = 0;
  for (let i = 0; i < want; i++) {
    if (spawnOne(Worker)) created++;
    else break; // 起不来就整体禁用，别反复失败
  }
  stats.workers = workers.length;
  if (created) {
    // 先把 wasm 载入每条线程，避免第一块多花时间
    for (const s of workers) { try { s.w.postMessage({ type: 'warm' }); } catch { /* ignore */ } }
    console.log(`  解码线程：${created} 条就绪（解密 / 解压 / sha1 都不在 Node 主线程上）`);
  }
}

/** 当前进程的所有线程 tid（拿不到返回空集） */
function taskTids() {
  try {
    const fs = require('fs');
    return new Set(fs.readdirSync('/proc/self/task'));
  } catch { return new Set(); }
}

/**
 * 建一条解码线程。失败返回 false（调用方据此决定是否整体降级）。
 * @param {any} Worker
 */
function spawnOne(Worker) {
  try {
    // 建线程前后各看一眼 /proc/self/task：等下真出来了，把新出现的 tid 记成解码线程。
    // 只靠 worker 自己回执「我是哪个 tid」不够稳 —— 回执丢了、或者线程被重建，
    // CPU 日志里就会漏标，看起来像「有一堆不明 worker 在烧核」。
    const before = taskTids();
    const w = new Worker(WORKER_FILE, { resourceLimits: WORKER_RESOURCE_LIMITS, execArgv: [] });
    const slot = { w, busy: false, job: null, queue: [], done: 0, pending: new Map(), lzSeen: { native: 0, wasm: 0, js: 0 }, zsSeen: { native: 0, wasm: 0 }, csSeen: { dNative: 0, dJs: 0, sNative: 0, sJs: 0 } };
    setTimeout(() => {
      for (const tid of taskTids()) if (!before.has(tid)) decodeTids.add(Number(tid));
    }, 300).unref?.();
    w.on('message', (m) => onMessage(slot, m));
    w.on('error', (e) => {
      if (!shuttingDown && !slot.dying) warnOnce('decodepool.worker', '解码线程出错，这一条线程上的块转主线程解', e);
      dropWorker(slot, e);
    });
    w.on('exit', (code) => {
      // 卡死被我们主动 terminate 的线程是自己弃掉的，别再报「线程异常退出」误导排查
      if (slot.dying) return;
      if (code !== 0 && !shuttingDown) warnOnce('decodepool.exit', `解码线程退出（code=${code}），这一条线程上的块转主线程解`);
      dropWorker(slot, new Error(`解码线程已退出（code=${code}）`));
    });
    w.unref(); // 池子不应该拖住进程退出
    workers.push(slot);
    return true;
  } catch (e) {
    markDisabled((e && e.message) || String(e));
    console.log(`  ⚠ 解码线程起不来（${stats.spawnError}），解码留在主线程`);
    return false;
  }
}

/**
 * 重建退避：5 s / 15 s / 45 s，之后不再试。
 * 线程崩一次可能是偶发（内存抖动），但连续崩说明这个运行时撑不住多线程，
 * 继续重试只会把失败日志刷满、还占着 wasm 初始化的 CPU。
 */
const RESPAWN_DELAYS = [5000, 15000, 45000];
/** 测试用：WE_MPKG_RESPAWN_MS=60 把退避压到毫秒级，否则验证一次自愈要等 5 s */
function envDelays() {
  const list = String(process.env.WE_MPKG_RESPAWN_MS || '')
    .split(',').map(Number).filter((n) => Number.isFinite(n) && n >= 10);
  return list.length ? list : null;
}
function respawnDelay(attempt) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  const list = envDelays() || RESPAWN_DELAYS;
  return list[Math.min(n, list.length) - 1];
}

let respawnTimer = null;
let respawnAttempts = 0;
let CachedWorker = null;

/** 少了一条线程：按退避重试补回来，补不上就一直用剩下的（或主线程）解 */
function scheduleRespawn() {
  if (shuttingDown || disabled || respawnTimer) return;
  if (workers.length >= stats.want) return;
  const maxAttempts = (envDelays() || RESPAWN_DELAYS).length;
  if (respawnAttempts >= maxAttempts) {
    markDisabled('连续重建失败');
    console.log(`  ⚠ 解码线程连续 ${maxAttempts} 次重建失败，本次运行改为在主线程解码`);
    return;
  }
  respawnAttempts += 1;
  const delay = respawnDelay(respawnAttempts);
  respawnTimer = setTimeout(() => {
    respawnTimer = null;
    if (shuttingDown || disabled || workers.length >= stats.want) return;
    if (!CachedWorker) { try { ({ Worker: CachedWorker } = require('worker_threads')); } catch { markDisabled('worker_threads 不可用'); return; } }
    if (spawnOne(CachedWorker)) {
      stats.workers = workers.length;
      const s = workers[workers.length - 1];
      try { s.w.postMessage({ type: 'warm' }); } catch { /* ignore */ }
      console.log(`  解码线程：已补回 1 条（现有 ${workers.length} 条，第 ${respawnAttempts} 次重建）`);
      // 退避计数等这条线程真正完成一块再归零：刚补回就崩的线程不能无限重建。
      return;
    }
    scheduleRespawn();
  }, delay);
  if (respawnTimer.unref) respawnTimer.unref();
}

/**
 * 一条线程没了：只清理它自己身上的活（在跑的 1 块 + 队列里没发的），
 * 其它线程的在跑任务不受影响 —— 以前是「全部 reject」，会把好线程上的块也算成失败。
 */
/** 已知的解码线程 tid：CPU 日志用它把解码与 libuv 磁盘池分开 */
const decodeTids = new Set();

function dropWorker(slot, err) {
  if (slot && slot.tid) decodeTids.delete(slot.tid);
  const i = workers.indexOf(slot);
  if (i >= 0) workers.splice(i, 1);
  stats.workers = workers.length;
  const reason = (err && err.message) || '解码线程已退出';
  if (slot.job) {
    clearTimeout(slot.job.timer);
    slot.job.reject(new Error(reason));
    slot.job = null;
  }
  for (const job of slot.queue) {
    clearTimeout(job.timer);
    job.reject(new Error(reason));
  }
  slot.queue = [];
  // 线程自己收包的任务是并发在途的：线程没了，这些块全部回主线程收
  if (slot.pending && slot.pending.size) {
    for (const pj of slot.pending.values()) {
      clearTimeout(pj.timer);
      pj.reject(new Error(reason));
    }
    slot.pending.clear();
  }
  slot.busy = false;
  // 崩溃要补一条回来（否则跑几小时后并行度会永久退化到 1 条）；
  // 超时被主动弃掉的线程不补，与 dispatch() 的约定保持一致。
  if (!slot.dying) scheduleRespawn();
}

/**
 * 派发：能把大块直接转移给线程就转移（零拷贝），转不了就退回结构化克隆。
 * 只转独占的 ArrayBuffer（视图覆盖整个 ArrayBuffer），池里的小 buffer 一律不转。
 */
function dispatch(slot, job) {
  slot.busy = true;
  slot.job = job;
  // 超时从「真正派发」开始算：排队等待不该算进单块的解码时间
  job.timer = setTimeout(() => {
    stats.timeout += 1;
    // 线程卡住时不能只把 slot 标成空闲：排队等在这条线程上的块会各自再等满 60 s，
    // 4 路并发取块时表现为「一个坏块让整条下载停几分钟」。直接弃掉这条线程，
    // 它的队列立刻 reject 回主线程解，其它线程不受影响。
    if (slot.job === job) { slot.job = null; slot.busy = false; }
    job.reject(new Error('解码线程超时'));
    slot.dying = true;
    try { slot.w.terminate(); } catch { /* ignore */ }
    // 弃掉的线程不再补：池子里少一条不影响正确性（剩下的线程 + 主线程解），
    // 但卡死意味着这条线程已经不可信，重建它反而可能反复超时。
    dropWorker(slot, new Error('解码线程超时'));
  }, CHUNK_TIMEOUT_MS);
  const t0 = hr();
  try {
    const transfer = [];
    // 只转解码输出缓冲。收包缓冲**不能**转：转移后调用方手里那块就废了，
    // 一旦有人复用同一块 Buffer 连续解码就会「ArrayBuffer is detached」。
    // 那 1 MB 的结构化克隆是值得付的（0.3~0.6 ms/MB），线程解完会把它的副本还回来，
    // 主线程照样能回池，省的是后面每块的分配和 GC。
    // 解码输出缓冲一律转（池里的块，调用方不再用）；
    // 密文缓冲只在调用方声明独占时（transferIn）才转，否则会把它手里那块弄成 detached。
    for (const v of job.msg.transferIn ? [job.msg.out, job.msg.buf] : [job.msg.out]) {
      if (v && v.buffer && !v.buffer.detached && v.byteOffset === 0 && v.byteLength === v.buffer.byteLength
        && !transfer.includes(v.buffer)) transfer.push(v.buffer);
    }
    // 复用缓冲交出去后主线程这边就是 detached 状态，用不了也不该用（用完由线程还回来）
    const tSer = mstats.mark();
    if (transfer.length) slot.w.postMessage(job.msg, transfer);
    else slot.w.postMessage(job.msg);
    mstats.add('ipc', tSer);
    // 主线程上真正同步花掉的时间：结构化克隆的拷贝，记在任务的 mainMs 上
    job.ipcMs = (job.ipcMs || 0) + (hr() - t0);
  } catch (e) {
    clearTimeout(job.timer);
    slot.job = null;
    slot.busy = false;
    job.reject(e);
  }
}

/** 把线程转移回来的 Uint8Array 包成 Buffer 视图（不复制字节） */
function wrapBuf(v) {
  if (!v) return null;
  if (Buffer.isBuffer(v)) return v;
  try { return Buffer.from(v.buffer, v.byteOffset || 0, v.byteLength); } catch { return Buffer.from(v); }
}

/** 线程回执里的 VZip 解码计数是线程内累计值：按线程与上一条回执求差，累加进全局 */
function addLz(slot, lz) {
  if (!lz || typeof lz !== 'object') return;
  const prev = slot.lzSeen || { native: 0, wasm: 0, js: 0 };
  const cur = { native: Number(lz.native) || 0, wasm: Number(lz.wasm) || 0, js: Number(lz.js) || 0 };
  if (cur.native > prev.native) stats.lzma.native += cur.native - prev.native;
  if (cur.wasm > prev.wasm) stats.lzma.wasm += cur.wasm - prev.wasm;
  if (cur.js > prev.js) stats.lzma.js += cur.js - prev.js;
  slot.lzSeen = cur;
}

/** VZstd 计数同 addLz：线程回执带的是线程内累计值，按线程求差后累加进全局 */
function addZs(slot, zs) {
  if (!zs || typeof zs !== 'object') return;
  const prev = slot.zsSeen || { native: 0, wasm: 0 };
  const cur = { native: Number(zs.native) || 0, wasm: Number(zs.wasm) || 0 };
  if (cur.native > prev.native) stats.zstd.native += cur.native - prev.native;
  if (cur.wasm > prev.wasm) stats.zstd.wasm += cur.wasm - prev.wasm;
  slot.zsSeen = cur;
}

/** 分块解密 / sha1 的 native vs JS 计数：线程内累计快照，按线程求差累加 */
function addCs(slot, cs) {
  if (!cs || typeof cs !== 'object') return;
  const prev = slot.csSeen || { dNative: 0, dJs: 0, sNative: 0, sJs: 0 };
  const cur = {
    dNative: Number(cs.dNative) || 0, dJs: Number(cs.dJs) || 0,
    sNative: Number(cs.sNative) || 0, sJs: Number(cs.sJs) || 0,
  };
  if (cur.dNative > prev.dNative) stats.crypto.decryptNative += cur.dNative - prev.dNative;
  if (cur.dJs > prev.dJs) stats.crypto.decryptJs += cur.dJs - prev.dJs;
  if (cur.sNative > prev.sNative) stats.crypto.shaNative += cur.sNative - prev.sNative;
  if (cur.sJs > prev.sJs) stats.crypto.shaJs += cur.sJs - prev.sJs;
  slot.csSeen = cur;
}

/**
 * @param {any} slot
 * @param {WorkerReply} m
 */
function onMessage(slot, m) {
  if (!m) return;
  if (m.type === 'ready') {
    // 预热回执，不占任务位；顺手记下线程 tid，供 CPU 日志区分「解码」与「磁盘池」
    if (m.tid) { slot.tid = Number(m.tid); decodeTids.add(slot.tid); }
    return;
  }

  // 线程自己收包的任务：并发在途，按 id 认领
  const pj = slot.pending && slot.pending.get(m.id);
  if (pj) {
    clearTimeout(pj.timer);
    slot.pending.delete(m.id);
    if (m.type === 'done') {
      stats.ok += 1;
      // 线程自己收包这条路径以前没记 per-thread 累计，日志里永远是「累计 0 / 0 块」，
      // 看不出两条线程是不是真在均分 —— 和 decode 路径一样记到 slot.done 上
      slot.done += 1;
      addLz(slot, m.lz);
      addZs(slot, m.zs);
      addCs(slot, m.cs);
      if (m.wheap) stats.workerHeapMb = Number(m.wheap) || 0;
      if (m.wgc) {
        stats.workerScav += Number(m.wgc.scav) || 0;
        stats.workerMark += Number(m.wgc.step) || 0;
      }
      respawnAttempts = 0; // 线程回执路径同样算恢复健康，连续失败计数不能只靠 decode 路径清零
      // 统一成主线程好用的形状（线程回执里字段叫 wrote，这里对齐成 written）
      /** @type {FetchResult} */
      const res = {
        written: Number(m.wrote) || 0,
        len: Number(m.len) || 0,
        kind: m.kind || '',
        sha1: m.sha1 || '',
        ms: m.ms || {},
        net: m.net || null,
        heapMb: Number(m.wheap) || 0,
      };
      pj.resolve(res);
    } else {
      stats.fail += 1;
      const e = new Error(m.message || '线程取块失败');
      /** @type {any} */ (e).badChunk = !!m.badChunk;
      /** @type {any} */ (e).notContainer = !!m.notContainer;
      if (m.code) /** @type {any} */ (e).code = m.code;
      pj.reject(e);
    }
    return;
  }

  const job = slot.job;
  if (!job || job.id !== m.id) {
    // 迟到/超时后返回的结果：丢掉，但不能把这条线程卡在 busy 上
    if (slot.job && slot.job.id !== m.id) return;
    slot.busy = false;
    slot.job = null;
    pump(slot);
    return;
  }
  clearTimeout(job.timer);
  slot.job = null;
  slot.busy = false;

  if (m.type === 'done') {
    stats.ok += 1;
    // 成功解完一块就记到这条线程头上（含线程写盘的 nowrite 分支），
    // 否则「线程分布」只统计了不带写盘的那条路
    slot.done += 1;
    addLz(slot, m.lz);
    addZs(slot, m.zs);
    addCs(slot, m.cs);
    if (m.wheap) stats.workerHeapMb = Number(m.wheap) || 0;
    if (m.wgc) {
      stats.workerScav += Number(m.wgc.scav) || 0;
      stats.workerMark += Number(m.wgc.step) || 0;
    }
    respawnAttempts = 0; // 能正常出结果就算恢复健康，下次掉线重新从 5 s 起算（直写盘路径也算）
    if (m.nowrite) {
      // 线程已经写完了盘：只回一个凭据，不带明文
      /** @type {any} */
      const w = {
        written: m.wrote || 0,
        recycle: wrapBuf(m.recycle),
        len: m.len || 0,
        kind: m.kind || '',
        sha1: m.sha1 || '',
        ms: m.ms || {},
        mainMs: job.ipcMs || 0,
      };
      job.resolve(w);
      pump(slot);
      return;
    }
    // 回传缓冲的拷贝也在主线程上：一起记进 mainMs，日志才对得上
    const tc = hr();
    // 线程那边是转移过来的（零拷贝）：这里再 Buffer.from 一次又变回拷贝，
    // 1 MB/块 × 每秒几十块就是主线程 GC 的主要来源。只包视图，不复制。
    const out = wrapBuf(m.out);
    const plain = wrapBuf(m.plain);
    const cloneMs = hr() - tc;
    // 显式标成 DecodeResult：字段增减、改名都会被 tsc 点出来
    // （3.2.27 就是在这里漏了 kind，导致「VZstd / VZip / 其它」永远显示三个 0）
    /** @type {DecodeResult} */
    const result = {
      out,
      plain,
      // 容器类型要一起回传：主线程靠它统计「VZstd / VZip / 其它」分布
      kind: m.kind || (m.isVzip ? 'vzip' : ''),
      isVzip: !!m.isVzip,
      // 线程复用了我们送进去的缓冲：主线程用完（写盘完毕）要还池
      pooled: !!m.pooled,
      sha1: m.sha1 || '',
      // 送进去的收包缓冲，线程用完原样还回来（主线程还池，下一块接着用）
      recycle: wrapBuf(m.recycle),
      ms: m.ms || {},
      mainMs: (job.ipcMs || 0) + cloneMs,
    };
    job.resolve(result);
  } else {
    const e = new Error(m.message || '解码线程失败');
    if (m.badChunk) e.badChunk = true;
    stats.fail += 1;
    job.reject(e);
  }
  // 这条线程空出来了，立刻接队列里的下一块（排队下沉在线程层，主线程不用等）
  pump(slot);
}

function pump(slot) {
  if (slot.busy) return;
  const next = slot.queue.shift();
  if (next) dispatch(slot, next);
}

/** 选线程：优先空闲的，其次排队最短的（避免所有块堆在一条线程上，白瞎其它核） */
function pickSlot() {
  let best = null;
  for (const s of workers) {
    if (!s.busy && !s.queue.length) return s;
    if (!best) { best = s; continue; }
    const load = s.queue.length + (s.busy ? 1 : 0);
    const bestLoad = best.queue.length + (best.busy ? 1 : 0);
    if (load < bestLoad) best = s;
  }
  return best;
}

/**
 * 把一个解码任务塞进最短的那条队列。
 * @param {{buf:Buffer|string, key:Buffer|null, sha:string}} msg
 * @param {(r: DecodeResult) => void} resolve
 * @param {(e: Error) => void} reject
 */
function submit(msg, resolve, reject) {
  if (!available()) { reject(new Error('解码线程池不可用')); return; }
  const slot = pickSlot();
  if (!slot) { reject(new Error('解码线程池不可用')); return; }
  const id = nextId++;
  const job = { id, msg: Object.assign({ type: 'decode', id }, msg), resolve, reject, timer: null };
  if (!slot.busy && !slot.queue.length) dispatch(slot, job);
  else slot.queue.push(job);
}

/**
 * 解一块 VZip 容器（已解密的明文字节）。
 * @param {Buffer} data
 * @returns {Promise<DecodeResult>}
 */
function decodeVzip(data) {
  // 不用 transfer 列表：Node 会给 Buffer 的底层 ArrayBuffer 打「不可转移」标记
  // （实测报 25: Cannot transfer object of unsupported type），结构化克隆复制 1 MB
  // 只要零点几毫秒，和解压的几十毫秒比不值一提。
  return new Promise((resolve, reject) => submit({ buf: data, key: null, sha: '' }, resolve, reject));
}

/**
 * 整条链交给线程：密文 + depot key + 期望 sha → 明文（VZip 已解压、sha1 已算好）。
 * 返回 { out, plain, isVzip, sha1, ms }：
 *  - VZip：out 有值，sha1 是对 out 的校验和，主线程只要比对；
 *  - 其它容器（VZstd / ZIP）：out 为 null，plain 是解密后的容器字节，
 *    sha1 为空（此时校验和只有解完容器才算得对，交给主线程）。
 */
/**
 * 解一块：解密 + 解压 + sha1 全在解码线程里做。
 * @param {Buffer} enc 服务器给的密文
 * @param {Buffer} key depot 密钥
 * @param {string} sha 期望的明文 sha1（空字符串表示不校验）
 * @returns {Promise<DecodeResult>}
 */
function decodeChunk(enc, key, sha, outBuf, transferIn, write) {
  /** @type {any} */
  // transferIn：调用方保证这块密文归它独占、解码完就不再用了，直接转移过去（零拷贝）。
  // 不转的话 postMessage 会在主线程上结构化克隆 1 MB —— 每块一次，等于每块触发一次新生代回收。
  const msg = { buf: enc, key: key || null, sha: sha || '', out: outBuf || null, transferIn: !!transferIn };
  // write = {fd, offset, size}：解完在线程里直接落盘，明文不回主线程（省掉每块 1 MB 的外部内存分配）
  if (write) msg.write = write;
  return new Promise((resolve, reject) => submit(msg, resolve, reject));
}

/**
 * 把「收包 + 解密 + 解压 + 校验 + 写盘」整块交给某条线程，主线程只调度。
 *
 * 和 decodeChunk 的区别有两点：
 *  1) 密文根本不过来 —— 线程自己连 CDN，跨线程的 1 MB 搬运彻底消失；
 *     （beta.24/25 的 GC 就是这块搬运喂出来的，平台线程因此一直有活干）
 *  2) 不占 slot 的「单任务位」：网络等待期间这条线程还能起别的块，
 *     否则两条线程排队等网络，四条连接会退化成两条。
 *
 * @param {{req:{hostname:string,port:number,secure:boolean,path:string,vhost:string,hwm?:number}, key:Buffer, sha:string, write:{fd:number,offset:number,size:number}, idleTimeoutMs?:number, bench?:boolean}} job
 */
function fetchChunk(job) {
  return new Promise((resolve, reject) => {
    if (!available()) { reject(new Error('解码线程池不可用')); return; }
    /** @type {any} */
    let best = null;
    for (const s of workers) {
      if (!best || s.pending.size < best.pending.size) best = s;
      if (s.pending.size === 0) break;
    }
    if (!best) { reject(new Error('解码线程池不可用')); return; }
    const id = nextId++;
    const idle = Math.max(1000, Number(job.idleTimeoutMs) || CHUNK_TIMEOUT_MS / 4);
    // 超时给足余量：单块超时由线程内的空闲巡检负责，这里只兜「线程彻底不理人」
    const timeoutMs = idle + 20000;
    const pj = {
      id,
      resolve,
      reject,
      timer: setTimeout(() => {
        best.pending.delete(id);
        stats.timeout += 1;
        reject(new Error('线程取块超时'));
      }, timeoutMs),
    };
    best.pending.set(id, pj);
    try {
      best.w.postMessage(Object.assign({ type: 'fetch', id }, job));
    } catch (e) {
      clearTimeout(pj.timer);
      best.pending.delete(id);
      reject(e);
    }
  });
}

/** 解码线程自报的堆占用（MB），0 表示没拿到 */
function workerHeap() { return stats.workerHeapMb || 0; }

/**
 * 诊断：单请求整块 TLS 收包的线程 CPU 基准（结果在进程内缓存一次）。
 * 单独起一条一次性 worker 跑（不占池子槽位，也不与在途取块抢连接），
 * 跑完即 terminate。返回 { warm, reuse, cipher, protocol } 或 { error }；池子不可用时返回 null。
 * @param {{hostname:string,port:number,secure:boolean,path:string,vhost:string,hwm?:number}} req
 * @param {number} idleTimeoutMs
 */
let netBench = null;
let netBenchPending = null;
function benchNet(req, idleTimeoutMs) {
  if (netBench) return Promise.resolve(netBench);
  if (netBenchPending) return netBenchPending;
  if (disabled || !available()) return Promise.resolve(null);
  let W;
  try { ({ Worker: W } = require('worker_threads')); } catch { return Promise.resolve(null); }
  netBenchPending = new Promise((resolve) => {
    let done = false;
    let w = null;
    const finish = (val) => {
      if (done) return;
      done = true;
      // 只缓存成功结果：一次超时/断网不该让整轮诊断都缺这行
      if (val && !val.error) netBench = val;
      netBenchPending = null;
      try { if (w) w.terminate(); } catch { /* ignore */ }
      resolve(val);
    };
    try {
      w = new W(WORKER_FILE, { workerData: { netbench: { req, idleTimeoutMs } } });
    } catch (e) {
      finish({ error: (e && e.message) || String(e) });
      return;
    }
    w.on('message', (m) => {
      if (!m || m.type !== 'netbench') return;
      if (m.ok && m.r && m.r.reuse) finish(m.r);
      else finish({ error: m.error || '收包基准没有返回数据' });
    });
    w.on('error', (e) => finish({ error: (e && e.message) || String(e) }));
    w.on('exit', (code) => { if (!done) finish({ error: `收包基准线程退出（code=${code}）` }); });
    if (w.unref) w.unref();
  });
  return netBenchPending;
}

/** 取已完成的收包基准结果（还没跑完/没跑返回 null） */
function getNetBench() { return netBench; }

/** 取走解码线程的 GC 计数（取完清零，按窗口统计） */
function takeWorkerGc() {
  const r = { scav: stats.workerScav, step: stats.workerMark };
  stats.workerScav = 0;
  stats.workerMark = 0;
  return r;
}

/** 快照：不触发起线程（GET /api/settings 会调用它） */
function snapshot() {
  return {
    ...stats,
    lzma: { ...stats.lzma },
    zstd: { ...stats.zstd },
    crypto: { ...stats.crypto },
    perThread: workers.map((w) => w.done),
    queued: workers.reduce((n, w) => n + w.queue.length, 0),
    fetching: workers.reduce((n, w) => n + w.pending.size, 0),
    available: !disabled && workers.length > 0,
  };
}

/** 测试用：关掉/重置池子 */
function shutdown() {
  shuttingDown = true;
  if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
  for (const s of workers) {
    if (s.job) { clearTimeout(s.job.timer); s.job.reject(new Error('解码线程池已关闭')); s.job = null; }
    for (const job of s.queue) { clearTimeout(job.timer); job.reject(new Error('解码线程池已关闭')); }
    s.queue = [];
    try { s.w.terminate(); } catch { /* ignore */ }
  }
  workers = [];
  started = false;
  disabled = false;
  respawnAttempts = 0;
  netBench = null;
  netBenchPending = null;
}

module.exports = {
  available, decodeVzip, decodeChunk, fetchChunk, snapshot, shutdown, workerHeap, takeWorkerGc, WORKER_FILE, WORKER_RESOURCE_LIMITS, onPoolDown,
  benchNet, getNetBench,
  /** 测试用：清掉缓存的收包基准结果 */
  __resetNetBench: () => { netBench = null; netBenchPending = null; },
  __markDisabled: markDisabled,
  __respawnDelay: respawnDelay,
  /** 测试用：按「崩溃」路径丢掉一条线程（不带 dying 标记），验证自愈 */
  __testCrashOne() {
    const s0 = workers[0];
    if (!s0) return false;
    try { s0.w.terminate(); } catch { /* ignore */ }
    dropWorker(s0, new Error('测试模拟线程崩溃'));
    return true;
  },
  // 解码线程的 tid（CPU 日志用）：线程 comm 继承主线程，靠名字分不出是谁
  decodeTids: () => Array.from(decodeTids),
};
