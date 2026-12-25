'use strict';
/**
 * 电脑端 `steamjs token` 输出的 Base64 凭据解析（纯函数，方便单测）。
 *
 * 只做解码 + 结构校验，落盘交给 steamjs.saveToken → securestore.writeJson，
 * 保证「导入」和「扫码/密码登录」是同一条加密写入通道。
 */

/** Steam refreshToken 是 JWT 样式的长串，实测 300+ 字符；低于这个长度基本是粘错了 */
const MIN_TOKEN_LEN = 100;
/** 凭据来自复制粘贴，正常只有几 KB；超长输入直接拒绝，避免解码/落盘被撑爆 */
const MAX_BLOB_LEN = 1024 * 1024;
const MAX_TOKEN_LEN = 16384;
const MAX_ACCOUNT_LEN = 128;

function decodeTokenBlob(input) {
  // 复制粘贴常带换行/空格；编辑器还可能把 +/ 换成 -_
  const rawBlob = String(input || '');
  if (rawBlob.length > MAX_BLOB_LEN) throw new Error('凭据内容过长');
  let blob = rawBlob.trim().replace(/\s/g, '');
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
  if (refreshToken.length > MAX_TOKEN_LEN) throw new Error('refreshToken 过长');
  const accountName = String(obj.accountName || '').trim();
  if (accountName.length > MAX_ACCOUNT_LEN) throw new Error('账号名过长');
  return { refreshToken, accountName };
}

module.exports = { decodeTokenBlob, MIN_TOKEN_LEN };
