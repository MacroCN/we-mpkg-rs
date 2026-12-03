'use strict';
/**
 * 电脑端 `steamjs token` 输出的 Base64 凭据解析（纯函数，方便单测）。
 *
 * 只做解码 + 结构校验，落盘交给 steamjs.saveToken → securestore.writeJson，
 * 保证「导入」和「扫码/密码登录」是同一条加密写入通道。
 */

/** Steam refreshToken 是 JWT 样式的长串，实测 300+ 字符；低于这个长度基本是粘错了 */
const MIN_TOKEN_LEN = 100;

function decodeTokenBlob(input) {
  // 复制粘贴常带换行/空格；编辑器还可能把 +/ 换成 -_
  let blob = String(input || '').trim().replace(/\s/g, '');
  if (!blob) throw new Error('凭据为空');
  blob = blob.replace(/-/g, '+').replace(/_/g, '/');
  while (blob.length % 4) blob += '=';

  let obj;
  try {
    // Buffer 对非法字符是静默丢弃、不抛错，所以后面还得校验结构
    obj = JSON.parse(Buffer.from(blob, 'base64').toString('utf8'));
  } catch {
    throw new Error('凭据不是合法的 Base64/JSON');
  }
  if (!obj || typeof obj !== 'object') throw new Error('凭据不是合法的 Base64/JSON');

  const refreshToken = String(obj.refreshToken || '').trim();
  if (!refreshToken) throw new Error('凭据里没有 refreshToken');
  if (refreshToken.length < MIN_TOKEN_LEN) {
    throw new Error('refreshToken 长度不对，请重新复制电脑端的完整输出');
  }
  const accountName = String(obj.accountName || '').trim();
  return { refreshToken, accountName };
}

module.exports = { decodeTokenBlob, MIN_TOKEN_LEN };
