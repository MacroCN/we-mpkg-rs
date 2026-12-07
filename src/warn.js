'use strict';

/**
 * 关键路径的「只报一次」日志。
 *
 * 为什么不是每个 catch 都 console.warn：
 * - videoplay 的分块缓存每块都可能失败，逐条打会把 node.log 刷满，反而看不到根因；
 * - 清理类失败（rmSync/close/logOff）通常是预期分支，打 warn 只会制造噪音。
 *
 * 这里按 key 去重，同一类失败每个进程只留一行；错误只带 code/message，
 * 不把 URL、token、cookie 或文件内容带进日志。
 */
const seen = new Set();

function errorDetail(err) {
  if (!err) return '';
  const code = err.code ? String(err.code) : '';
  const message = err.message ? String(err.message) : String(err);
  const text = code && !message.includes(code) ? `${code}: ${message}` : message;
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function warnOnce(key, message, err) {
  const k = String(key || message || 'unknown');
  if (seen.has(k)) return;
  seen.add(k);
  const detail = errorDetail(err);
  console.warn(`  ⚠ ${message}${detail ? `（${detail}）` : ''}`);
}

/** 测试用：清空去重表，避免不同用例互相影响 */
function resetWarnOnce() {
  seen.clear();
}

module.exports = { warnOnce, resetWarnOnce };
