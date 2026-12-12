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

const hr = () => Number(process.hrtime.bigint()) / 1e6;

const WORKER_FILE = path.join(__dirname, 'decodeworker.js');
const CHUNK_TIMEOUT_MS = 60000;

/**
 * 线程数默认 3（8 核以上）／2（4 核）：每条 V8 isolate + wasm 实例常驻约 40 MB，
 * 4 条实测稳态多占 120 MB，手机上不值当 —— 3 条已经能把单核占用摊掉三分之二。
 */
function defaultWorkers() {
  const cores = os.cpus().length || 4;
  return Math.max(2, Math.min(3, Math.floor(cores / 2)));
}

const stats = { ok: 0, fail: 0, timeout: 0, spawnError: null, workers: 0, want: 0 };

let shuttingDown = false; // 主动终止（进程退出/测试清理）时不要报错
let started = false;      // 是否已经尝试过起线程
let disabled = false;     // 起不来就永久关掉，不再重试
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
    disabled = true;
    stats.spawnError = (e && e.message) || String(e);
    console.log(`  ⚠ 解码线程不可用（本机 Node 没有 worker_threads），解码留在主线程：${stats.spawnError}`);
    return;
  }
  let want = defaultWorkers();
  const envN = Number(process.env.WE_MPKG_DECODE_THREADS);
  if (Number.isFinite(envN) && envN > 0) want = Math.max(1, Math.min(8, Math.floor(envN)));
  const fromSettings = readThreadsFromSettings();
  if (fromSettings) want = fromSettings;
  stats.want = want;

  for (let i = 0; i < want; i++) {
    try {
      const w = new Worker(WORKER_FILE);
      const slot = { w, busy: false, job: null, queue: [], done: 0 };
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
    } catch (e) {
      disabled = true;
      stats.spawnError = (e && e.message) || String(e);
      console.log(`  ⚠ 解码线程起不来（${stats.spawnError}），解码留在主线程`);
      break;
    }
  }
  stats.workers = workers.length;
  if (workers.length) {
    // 先把 wasm 载入每条线程，避免第一块多花时间
    for (const s of workers) { try { s.w.postMessage({ type: 'warm' }); } catch { /* ignore */ } }
    console.log(`  解码线程：${workers.length} 条就绪（解密 / 解压 / sha1 都不在 Node 主线程上）`);
  }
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
  slot.busy = false;
}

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
    slot.w.postMessage(job.msg);
    // 主线程上真正同步花掉的时间：结构化克隆的拷贝，记在任务的 mainMs 上
    job.ipcMs = (job.ipcMs || 0) + (hr() - t0);
  } catch (e) {
    clearTimeout(job.timer);
    slot.job = null;
    slot.busy = false;
    job.reject(e);
  }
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
    slot.done += 1;
    // 回传缓冲的拷贝也在主线程上：一起记进 mainMs，日志才对得上
    const tc = hr();
    const out = m.out ? Buffer.from(m.out) : null;
    const plain = m.plain ? Buffer.from(m.plain) : null;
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
      sha1: m.sha1 || '',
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
function decodeChunk(enc, key, sha) {
  return new Promise((resolve, reject) => submit({ buf: enc, key: key || null, sha: sha || '' }, resolve, reject));
}

/** 快照：不触发起线程（GET /api/settings 会调用它） */
function snapshot() {
  return {
    ...stats,
    perThread: workers.map((w) => w.done),
    queued: workers.reduce((n, w) => n + w.queue.length, 0),
    available: !disabled && workers.length > 0,
  };
}

/** 测试用：关掉/重置池子 */
function shutdown() {
  shuttingDown = true;
  for (const s of workers) {
    if (s.job) { clearTimeout(s.job.timer); s.job.reject(new Error('解码线程池已关闭')); s.job = null; }
    for (const job of s.queue) { clearTimeout(job.timer); job.reject(new Error('解码线程池已关闭')); }
    s.queue = [];
    try { s.w.terminate(); } catch { /* ignore */ }
  }
  workers = [];
  started = false;
  disabled = false;
}

module.exports = {
  available, decodeVzip, decodeChunk, snapshot, shutdown, WORKER_FILE,
  // 解码线程的 tid（CPU 日志用）：线程 comm 继承主线程，靠名字分不出是谁
  decodeTids: () => Array.from(decodeTids),
};
