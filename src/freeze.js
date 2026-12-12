// @ts-check
'use strict';
const clock = require('./clock');
/**
 * 系统冻结记账：把「进程根本没被调度」的时间从各种「用时」里扣掉。
 *
 * 为什么需要：安卓在后台/息屏会挂起应用（App Freezer、省电策略）。进程被冻结时定时器
 * 一样不跑，醒来后墙钟差可以到十几分钟——诊断包里就出现过「一个 267 MB 的任务用时 847 s」，
 * 而进程 CPU 只有 29.3 s，看起来像下载慢，其实是中间被系统冻了 13 分钟。
 *
 * 判定：1 秒一跳的探针，某次回调迟到 ≥3 秒时看这一窗口的进程 CPU：
 *   CPU ≈ 墙钟 → 主线程被自己的同步活儿堵住（这是真卡，不该扣）
 *   CPU ≈ 0    → 进程没被调度（冻结，该扣）
 * 和 threadstat 的 lagTick 同一套判据，但这里**always-on**：它要在正式版里也能扣时间，
 * 而 threadstat 只在诊断/beta 采样。成本是每秒一次 timer + process.cpuUsage。
 */

const TICK_MS = 1000;
const MIN_GAP_MS = 3000;      // 小于 3 秒的抖动不值得记账（GC、syscall 抖动都会到这个量级）
const FROZEN_CPU_RATIO = 0.2; // 窗口内 CPU / 墙钟 低于这个比例就认为是冻结
const MAX_WINDOWS = 200;

let timer = null;
let expect = 0;
let cpu0 = null;
let totalFrozen = 0;
/** @type {Array<{from:number,to:number}>} */
let windows = [];

/**
 * 这一跳迟到的 gap 毫秒算不算「被系统冻结」。纯函数：tick 里只剩取值和记账。
 * @param {number} gap 实际迟到多久
 * @param {number} cpuMs 这一窗口进程用掉的 CPU
 */
function isFrozenWindow(gap, cpuMs) {
  if (!(gap >= MIN_GAP_MS)) return false;   // 普通抖动（GC、syscall）不值得记账
  if (cpuMs >= gap * FROZEN_CPU_RATIO) return false; // 主线程被自己的同步活儿占住：真卡，不该扣
  return true;
}

function tick() {
  const now = clock.nowMs();
  const gap = now - expect;
  expect = now + TICK_MS;
  let cpuMs = 0;
  try {
    if (cpu0) { const d = process.cpuUsage(cpu0); cpuMs = (d.user + d.system) / 1000; }
  } catch { /* 拿不到就当 0（宁可少扣） */ }
  try { cpu0 = process.cpuUsage(); } catch { cpu0 = null; }
  if (!isFrozenWindow(gap, cpuMs)) return;
  totalFrozen += gap;
  windows.push({ from: now - gap, to: now });
  if (windows.length > MAX_WINDOWS) windows.shift();
}

/**
 * 求和：窗口集合与 [t0, t1] 的重叠毫秒数。
 * 纯函数，便于测试；窗口不保证有序，也不保证互不重叠（冻结期间不会再有新窗口，实际不会重叠）。
 * @param {Array<{from:number,to:number}>} list
 * @param {number} t0
 * @param {number} t1
 */
function overlapMs(list, t0, t1) {
  if (!list || !list.length || !(t1 > t0)) return 0;
  let sum = 0;
  for (const w of list) {
    const from = Math.max(t0, w.from);
    const to = Math.min(t1, w.to);
    if (to > from) sum += to - from;
  }
  return sum;
}

/** 某段时间里被系统冻结了多少毫秒（用于扣「用时」） */
function frozenBetween(t0, t1) {
  return overlapMs(windows, t0, t1);
}

/** 装上探针（幂等）。serve 启动时调一次，正式版也开 */
function install() {
  if (timer) return api;
  expect = clock.nowMs() + TICK_MS;
  try { cpu0 = process.cpuUsage(); } catch { cpu0 = null; }
  timer = setInterval(tick, TICK_MS);
  if (timer.unref) timer.unref();
  return api;
}

function stats() {
  return { installed: !!timer, totalFrozenMs: totalFrozen, windows: windows.length };
}

const api = {
  install,
  frozenBetween,
  isFrozenWindow,
  stats,
  /** 只在测试里用 */
  __reset() {
    if (timer) clearInterval(timer);
    timer = null;
    expect = 0;
    cpu0 = null;
    totalFrozen = 0;
    windows = [];
  },
  /** 只在测试里用：塞一个窗口（避免等真实冻结） */
  __push(from, to) {
    windows.push({ from, to });
    totalFrozen += Math.max(0, to - from);
  },
  overlapMs,
};

module.exports = api;
