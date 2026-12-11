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

const path = require('path');
const { warnOnce } = require('./warn');

const WORKER_FILE = path.join(__dirname, 'decodeworker.js');
const MAX_WORKERS = 2;
const CHUNK_TIMEOUT_MS = 60000;

const stats = { ok: 0, fail: 0, fallback: 0, spawnError: null, workers: 0 };

let shuttingDown = false; // 主动终止（进程退出/测试清理）时不要报错
let started = false;      // 是否已经尝试过起线程
let disabled = false;     // 起不来就永久关掉，不再重试
let workers = [];         // { w, busy, ready }
let nextId = 1;
const pending = new Map(); // id → { resolve, reject, timer }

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
  const want = Math.max(1, Math.min(MAX_WORKERS, Number(process.env.WE_MPKG_DECODE_THREADS) || MAX_WORKERS));
  for (let i = 0; i < want; i++) {
    try {
      const w = new Worker(WORKER_FILE);
      const slot = { w, busy: false, ready: false };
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
  if (workers.length) {
    // 先把 wasm 载入每条线程，避免第一块多花时间
    for (const s of workers) { try { s.w.postMessage({ type: 'warm' }); } catch { /* ignore */ } }
    console.log(`  解码线程：${workers.length} 条就绪（解压不再占 Node 主线程）`);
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
  slot.busy = false;
  clearTimeout(p.timer);
  if (m.type === 'done') {
    stats.ok += 1;
    p.resolve({ out: Buffer.from(m.out), ms: Number(m.ms) || 0 });
    return;
  }
  const e = new Error(m.message || '解码线程失败');
  if (m.badChunk) e.badChunk = true;
  stats.fail += 1;
  p.reject(e);
}

function pickIdle() {
  for (const s of workers) if (!s.busy) return s;
  return null;
}

/** 解一块 VZip（容器字节）。返回 Promise<Buffer>；失败由调用方退回同步解。 */
function decodeVzip(data) {
  if (!available()) return Promise.reject(new Error('解码线程池不可用'));
  const slot = pickIdle() || workers[0]; // 都在忙就排到第一条后面（内核会并行，这里只保证不丢）
  const id = nextId++;
  // 不用 transfer 列表：Node 会给 Buffer 的底层 ArrayBuffer 打「不可转移」标记
  // （实测报 25: Cannot transfer object of unsupported type），结构化克隆复制 1 MB
  // 只要零点几毫秒，和解压的几十毫秒比不值一提。
  const buf = data;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      slot.busy = false;
      stats.fail += 1;
      reject(new Error('解码线程超时'));
    }, CHUNK_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    slot.busy = true;
    try {
      slot.w.postMessage({ type: 'decode', id, buf });
    } catch (e) {
      pending.delete(id);
      clearTimeout(timer);
      slot.busy = false;
      reject(e);
    }
  });
}

function snapshot() {
  return { ...stats, available: available() };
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

module.exports = { available, decodeVzip, snapshot, shutdown, WORKER_FILE };
