// @ts-check
'use strict';
/**
 * 单调时钟：进程内不受系统时间调整影响的毫秒计时。
 *
 * 为什么需要：安卓上用户改时间、运营商校时、休眠后 NTP 跳变都会让 `Date.now()`
 * 突然前后跳几秒到几天。拿它做「账本」的地方会立刻算错：
 *   - 下载解码限速（chunkfetch）：时间回拨会让欠账永远还不完，下载被卡死；
 *     时间前跳会让账本瞬间清零，限速形同虚设（表现是「改完时间手机突然烫」）。
 *   - 冻结记账（freeze）：窗口时间戳用的是墙钟，跳变会把「冻结」算成几分钟甚至负值，
 *     任务的「用时」跟着失真。
 *
 * 这里用 `performance.now()`（单调、进程内）+ 进程启动时的墙钟做锚点：
 * 既单调，又和 `Date.now()` 只差几毫秒，日志里看着还是「真实时间」。
 * **只用于时长与账本**：要展示给用户的绝对时间（任务完成时刻、文件名里的时间戳）
 * 继续用 `Date.now()`，否则设备校时后界面时间会停在旧值。
 */

let perf;
try {
  perf = require('perf_hooks').performance;
} catch {
  perf = null;
}

const wallAtStart = Date.now();
const perfAtStart = perf && typeof perf.now === 'function' ? perf.now() : 0;

/**
 * 单调毫秒（锚定到进程启动时的墙钟，便于日志阅读）。
 * @returns {number}
 */
function nowMs() {
  if (!perf || typeof perf.now !== 'function') return Date.now(); // 极端环境退化为墙钟
  return wallAtStart + (perf.now() - perfAtStart);
}

/** 墙钟毫秒：只用于对外展示的绝对时间 */
function wallNow() {
  return Date.now();
}

module.exports = { nowMs, wallNow };
