'use strict';

/**
 * 日志脱敏。
 *
 * 诊断包会把 node.log 原样带出来，账号名 / SteamID64 属于个人信息，不该以明文落盘。
 * 这里保留前 3 位（多账号时还能区分是哪个号），其余一律打码：
 *   example_user      -> exa***er
 *   76561198000000000 -> 765***00
 *
 * 只给日志用；接口返回给界面显示的地方仍是原值。
 */
function account(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return '（未登录）';
  if (s.length <= 3) return s.slice(0, 1) + '***';
  const tail = s.length >= 8 ? s.slice(-2) : '';
  return s.slice(0, 3) + '***' + tail;
}

module.exports = { account };
