/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 解码线程池：把「VZip 解压」从 Node 主线程挪到独立线程，并分摊到多个核。
 *
 * 为什么要挪：
 *  - 主线程被 69 ms/MB 的解压占住时，本机 API 就一个请求都处理不了（切 tab 要等）；
 *  - 单线程只能跑在一个核上，安卓调度会把它放在大核并钉满 —— 那是最烫的用法；
 *  - 拆成 2 条线程后，同一份数据的工作量分到两个核上，单核占用减半，
 *    总吞吐还能提高（两条线程并行解）。
 *
 * 线程池是「尽力而为」的：worker 起不来（nodejs-mobile 某些构建不支持 worker_threads）、
 * 中途崩了、超时了，一律退回主线程同步解，绝不让下载失败。
 */

const os = require('os');
const path = require('path');
const { warnOnce } = require('./warn');

const WORKER_FILE = path.join(__dirname, 'decodeworker.js');
const CHUNK_TIMEOUT_MS = 60000;

/**
 * 线程数怎么定：
 * 安卓的 EAS 按「每条线程自己的利用率」挑核 —— 单条满载线程会被放到大核并钉住，
 * 而几条各占两成的轻线程会被放到能效核上。所以这里不是「越少越省」，
 * 而是「够用就行、每条都别跑满」：默认 4 条（下载本身也是 4 路并发取块），
 * 4 核以下机器减到 2 条。
 */
function defaultWorkers() {
  const cores = os.cpus().length || 4;
  return Math.max(2, Math.min(4, Math.floor(cores / 2)));
}

const stats = { ok: 0, fail: 0, fallback: 0, spawnError: null, workers: 0, want: 0, perThread: [] };

let shuttingDown = false; // 主动终止（进程退出/测试清理）时不要报错
let started = false;      // 是否已经尝试过起线程
let disabled = false;     // 起不来就永久关掉，不再重试
let workers = [];         // { w, busy, ready }
let nextId = 1;
const pending = new Map(); // id → { resolve, reject, timer }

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
  if (fromSettings) want = Math.max(1, Math.min(8, fromSettings));
  stats.want = want;
  for (let i = 0; i < want; i++) {
    try {
      const w = new Worker(WORKER_FILE);
      const slot = { w, busy: false, ready: false, id: workers.length, done: 0, queue: [] };
      w.on('message', (m) => onMessage(slot, m));
      w.on('error', (e) => {
        warnOnce('decodepool.worker', '解码线程出错，本块改在主线程解', e);
        dropWorker(slot);
      });
      w.on('exit', (code) => {
        if (code !== 0 && !shuttingDown) warnOnce('decodepool.exit', `解码线程退出（code=${code}），本块改在主线程解`);
        dropWorker(slot);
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
  stats.perThread = workers.map(() => 0);
  if (workers.length) {
    // 先把 wasm 载入每条线程，避免第一块多花时间
    for (const s of workers) { try { s.w.postMessage({ type: 'warm' }); } catch { /* ignore */ } }
    console.log(`  解码线程：${workers.length} 条就绪（解密 / 解压 / sha1 都不在 Node 主线程上）`);
  }
}

function dropWorker(slot) {
  const i = workers.indexOf(slot);
  if (i >= 0) workers.splice(i, 1);
  slot.busy = false;
  stats.workers = workers.length;
  // 这条线程上挂着的任务全部转主线程
  for (const [id, p] of pending) {
    p.reject(new Error('解码线程已退出'));
  }
}

function onMessage(slot, m) {
  if (!m) return;
  if (m.type === 'ready') { slot.ready = true; return; }
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  clearTimeout(p.timer);
  // 这条线程的任务完成后立刻接队列里的下一块：块的排队在「线程」这一层做，
  // 主线程不用等（谁空谁接，空转最小、占空比平稳，EAS 才愿意把它放能效核）
  const next = slot.queue.shift();
  if (next) dispatch(slot, next); else slot.busy = false;
  if (m.type === 'done') {
    stats.ok += 1;
    slot.done += 1;
    if (stats.perThread[slot.id] !== undefined) stats.perThread[slot.id] = slot.done;
    p.resolve({
      out: m.out ? Buffer.from(m.out) : null,
      plain: m.plain ? Buffer.from(m.plain) : null,
      isVzip: !!m.isVzip,
      sha1: m.sha1 || '',
      ms: m.ms || {},
    });
    return;
  }
  const e = new Error(m.message || '解码线程失败');
  if (m.badChunk) e.badChunk = true;
  stats.fail += 1;
  p.reject(e);
}

/** 选线程：优先空闲的，其次排队最短的（避免所有块堆在一条线程上，白瞎其它核） */
function pickSlot() {
  let best = null;
  for (const s of workers) {
    if (!s.busy) return s;
    if (!best || s.queue.length < best.queue.length) best = s;
  }
  return best;
}

function dispatch(slot, job) {
  pending.set(job.id, job);
  slot.busy = true;
  try {
    slot.w.postMessage(job.msg);
  } catch (e) {
    pending.delete(job.id);
    clearTimeout(job.timer);
    slot.busy = false;
    job.reject(e);
  }
}

/**
 * 统一派发：挑线程 → 空闲就直接发，都忙就排队（谁先空谁接）。
 * 排队放在线程这一层，主线程不用等，块与块之间也不会堆死在某一条线程上。
 */
function submit(msg, resolve, reject) {
  if (!available()) { reject(new Error('解码线程池不可用')); return; }
  const id = nextId++;
  const timer = setTimeout(() => {
    pending.delete(id);
    stats.fail += 1;
    reject(new Error('解码线程超时'));
  }, CHUNK_TIMEOUT_MS);
  const job = { id, msg: Object.assign({ type: 'decode', id }, msg), resolve, reject, timer };
  const slot = pickSlot();
  if (slot && !slot.busy) dispatch(slot, job);
  else slot.queue.push(job);
}

/** 解一块 VZip 容器（已解密的明文字节）。返回 Promise<{out,ms}>；失败由调用方退回同步解。 */
function decodeVzip(data) {
  // 不用 transfer 列表：Node 会给 Buffer 的底层 ArrayBuffer 打「不可转移」标记
  // （实测报 25: Cannot transfer object of unsupported type），结构化克隆复制 1 MB
  // 只要零点几毫秒，和解压的几十毫秒比不值一提。
  return new Promise((resolve, reject) => submit({ buf: data }, resolve, reject));
}

/**
 * 整条链交给线程：密文 + depot key + 期望 sha → 明文（VZip 已解压、sha1 已算好）。
 * 返回 { out, plain, isVzip, sha1, ms }；VZstd 等其它容器返回 plain，由主线程解。
 */
function decodeChunk(enc, key, sha) {
  return new Promise((resolve, reject) => submit({ buf: enc, key: key || null, sha: sha || '' }, resolve, reject));
}

function snapshot() {
  return { ...stats, perThread: workers.map((w) => w.done), available: available() };
}

/** 测试用：关掉/重置池子 */
function shutdown() {
  shuttingDown = true;
  for (const s of workers) { try { s.w.terminate(); } catch { /* ignore */ } }
  workers = [];
  pending.clear();
  started = false;
  disabled = false;
  stats.workers = 0;
}

module.exports = { available, decodeVzip, decodeChunk, snapshot, shutdown, WORKER_FILE };
