// @ts-check
/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 日志采集总开关（正式版可关）。
 *
 * 用户要求：正式版里「日志采集」要能一键关掉；关掉之后，非必要的采集不能继续占资源，
 * 只留错误与崩溃记录。Node 这边的落盘出口只有一个 —— 进程的 stdout/stderr 被
 * libwempkg-node.so 直接 dup2 到 node.log（见 android NodeRunner.start 的 logFile 参数），
 * 所以「少写日志」必须在这里掐：把 console 的普通输出整条丢弃，error 与崩溃栈照旧落盘。
 *
 * 为什么不是「关掉文件就行」：文件是 native 侧打开的，Node 拿不到句柄；
 * 而且 JS 里每 64 MB 刷一屏统计、每块打一次直连取证，即使文件没了，字符串拼接
 * 与格式化照旧烧 CPU —— 关采集要省的是这部分。
 *
 * 开关来源（按优先级）：
 *   1. 环境变量 WE_MPKG_LOG_CAPTURE=0/1（CI 与命令行调试）
 *   2. <CACHE_DIR>/logcap-off 文件存在 = 用户关了采集（安卓设置页写，与 diag 开关同一套机制）
 * 判定缓存 5 秒：设置页一开一关能立刻生效，又不会每次 console 调用都 stat 盘。
 */

const fs = require('fs');
const path = require('path');
const { config } = require('./config');

const TTL_MS = 5000;
const FLAG = 'logcap-off';

function envTri(name) {
  const v = String(process.env[name] == null ? '' : process.env[name]).trim();
  if (v === '1' || v === 'true' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'off') return false;
  return null;
}

let cache = { at: 0, off: false };

/** 采集是否被用户关掉（true = 关）。 */
function off() {
  const forced = envTri('WE_MPKG_LOG_CAPTURE');
  if (forced !== null) return !forced;
  const now = Date.now();
  if (now - cache.at < TTL_MS) return cache.off;
  let v = false;
  try { v = fs.existsSync(path.join(config.CACHE_DIR, FLAG)); } catch { v = false; }
  cache = { at: now, off: v };
  return v;
}

/** 采集是否开启（默认开：正式版默认也记，用户自己去关） */
function on() {
  return !off();
}

let installed = false;

/**
 * 接管 console：关掉采集后 log/info/debug/warn 一律不落盘、也不拼字符串。
 * error 与未捕获异常保留 —— 那就是「只记录错误或者崩溃日志」。
 * 检测放在每次调用里（有 5 s 缓存），所以用户中途开关立即生效，不用重启 Node。
 */
function install() {
  if (installed) return false;
  installed = true;
  const raw = {
    log: console.log.bind(console),
    info: console.info ? console.info.bind(console) : null,
    debug: console.debug ? console.debug.bind(console) : null,
    warn: console.warn ? console.warn.bind(console) : null,
  };
  console.log = (...args) => { if (!off()) raw.log(...args); };
  console.info = (...args) => { if (!off() && raw.info) raw.info(...args); };
  console.debug = (...args) => { if (!off() && raw.debug) raw.debug(...args); };
  // warn 也算非必要采集：正式版的「告警」大多是可恢复的重试噪音，
  // 真正要留的是 error 与崩溃栈（crashguard 走的是 console.error / process.stderr）
  console.warn = (...args) => { if (!off() && raw.warn) raw.warn(...args); };
  return true;
}

/** 测试用：清缓存 */
function resetCache() {
  cache = { at: 0, off: false };
}

module.exports = { on, off, install, resetCache, FLAG, TTL_MS };
