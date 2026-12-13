// @ts-check
/**
 * 主线程开销分项计数（只用于诊断，不参与任何业务判断）。
 *
 * 为什么需要：线程级账单只能说到「主线程烧了 4.3 s」，说不出这 4.3 s 花在
 * 收包拷贝、线程收发、落盘、断点保存、进度推送哪一段上，于是每次优化都只能猜。
 * 这里在各条热点路径上挂一个 hrtime 差值，窗口日志里按 ms/MB 列出来。
 *
 * 成本：每处两次 hrtime（几十纳秒），只在诊断模式挂；采样关闭时这些函数直接返回。
 */
'use strict';

const { verbose } = require('./diag');

const keys = ['recvCopy', 'ipc', 'write', 'save', 'progress', 'sse'];
/** @type {Record<string, number>} */
const acc = {};
for (const k of keys) acc[k] = 0;

/** 开始计时（诊断关闭时返回 0，供 add 忽略） */
function mark() {
  return verbose() ? Number(process.hrtime.bigint()) / 1e6 : 0;
}

/** @param {string} key @param {number} since @description since 是 mark() 返回的时间点 */
function add(key, since) {
  if (!since) return;
  addMs(key, Number(process.hrtime.bigint()) / 1e6 - since);
}

/** 直接按毫秒累加（测试与外部注入用；生产路径一律走 mark/add） */
function addMs(key, ms) {
  const v = Number(ms);
  if (!Number.isFinite(v)) return;
  acc[key] = (acc[key] || 0) + v;
}

/** 当前累计值（毫秒） */
function snapshot() {
  return { ...acc };
}

function reset() {
  for (const k of keys) acc[k] = 0;
}

module.exports = { mark, add, addMs, snapshot, reset, keys };
