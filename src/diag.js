// @ts-check
/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 诊断开关（Node 侧唯一出口）。
 *
 * 为什么要有这个文件：为了让「发热/卡顿/TLS 断连」能被定位，最近几版往热路径上加了
 * 一批**采样型**日志（线程级 CPU、事件循环卡顿、每 64 MB 的解码统计、CDN 直连对端）。
 * 这些东西在排查时是命根子，在正式版里却只是白白耗电、白白刷日志 —— 所以统一收口，
 * 正式版默认全关，需要时开「诊断模式」即可原样打开。
 *
 * 两个层级（别混）：
 *   on()      = 诊断模式。用户在 App 里开「诊断模式」时置位（files/.diag + .cache/diag-on），
 *               除采样日志外还包含网络 trace（net.js 的 net-*.log）。
 *   verbose() = on() 或开发/测试构建（.cache/verbose-on）。beta/debug 包一直是这个状态，
 *               所以 beta 上照旧能看到采样日志，正式版则默认安静。
 *
 * 开关走文件而不是环境变量：libwempkg-node.so 是预编译的，JNI 签名不能加参数。
 * 环境变量只作为测试/CI 与命令行调试的显式覆盖（WE_MPKG_DIAG / WE_MPKG_VERBOSE，1/0）。
 * 判定结果缓存 5 秒：UI 一开一关能立刻生效，又不会每次打日志都 stat 一遍磁盘。
 */

const fs = require('fs');
const path = require('path');
const { config } = require('./config');

const TTL_MS = 5000;

function envTri(name) {
  const v = String(process.env[name] == null ? '' : process.env[name]).trim();
  if (v === '1' || v === 'true' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'off') return false;
  return null;
}

function flagOn(name) {
  try { return fs.existsSync(path.join(config.CACHE_DIR, name)); } catch { return false; }
}

let cacheDiag = { at: 0, on: false };
let cacheVerbose = { at: 0, on: false };

/** 诊断模式（用户显式开启） */
function on() {
  const forced = envTri('WE_MPKG_DIAG');
  if (forced !== null) return forced;
  const now = Date.now();
  if (now - cacheDiag.at < TTL_MS) return cacheDiag.on;
  const v = flagOn('diag-on');
  cacheDiag = { at: now, on: v };
  return v;
}

/** 采样日志是否落盘：诊断模式，或开发/beta 构建 */
function verbose() {
  // WE_MPKG_DIAG 是硬开关：设成 0 就是「全都闭嘴」，连 verbose-on 也不认
  const forcedDiag = envTri('WE_MPKG_DIAG');
  if (forcedDiag !== null) return forcedDiag;
  const forcedV = envTri('WE_MPKG_VERBOSE');
  if (forcedV !== null) return forcedV;
  if (on()) return true;
  const now = Date.now();
  if (now - cacheVerbose.at < TTL_MS) return cacheVerbose.on;
  const v = flagOn('verbose-on');
  cacheVerbose = { at: now, on: v };
  return v;
}

/** 采样日志的轻量出口：关着的时候连字符串都不拼（热路径上别做无用功） */
function log(...args) {
  if (!verbose()) return;
  try { console.log(...args); } catch { /* 日志失败不影响业务 */ }
}

/** 同一个 key 只打一次（进程内） */
const onceKeys = new Set();
function logOnce(key, ...args) {
  if (!verbose() || onceKeys.has(key)) return;
  onceKeys.add(key);
  try { console.log(...args); } catch { /* ignore */ }
}

/** 测试用：清掉缓存，别让上一条用例的判定粘到下一条 */
function resetCache() {
  cacheDiag = { at: 0, on: false };
  cacheVerbose = { at: 0, on: false };
  onceKeys.clear();
}

module.exports = { on, verbose, log, logOnce, resetCache, TTL_MS };
