'use strict';
/**
 * 本机启动探测的身份证明。
 *
 * /api/ping 不能要求普通 token（App 在冷启动、ui-token 还没读出来时也要能探端口），
 * 但只回 {"ok":true} 又会被同机其它 App 冒充。这里用 App 私有目录里的 ui-token
 * 对一次性 nonce 做 HMAC-SHA256：App 发 nonce，Node 返回 proof，双方都不需要把
 * token 放进 URL/日志；没有 token 的桌面模式仍保留旧的 {"ok":true} 探测。
 */
const crypto = require('crypto');

function proof(token, nonce) {
  return crypto.createHmac('sha256', String(token || ''))
    .update(String(nonce || ''))
    .digest('hex');
}

function verify(token, nonce, got) {
  const expected = proof(token, nonce);
  const actual = String(got || '').trim().toLowerCase();
  if (!token || !nonce || !/^[0-9a-f]{64}$/.test(actual)) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}

/**
 * 下载中心专用 proof：用域分离派生密钥，不能复用主服务 /api/ping 的裸 HMAC。
 * 原因：主服务 /api/ping?nonce= 无需口令就会返回 HMAC(ui-token, nonce)，
 * 同机恶意进程可以拿 hub 的 nonce 去主服务换 proof；派生后两套 proof 互不通用，
 * 同时不改动 Android 侧现有的 /api/ping 校验协议。
 */
function hubProof(token, nonce) {
  const key = crypto.createHash('sha256').update(`wempkg-hub:${String(token || '')}`).digest();
  return crypto.createHmac('sha256', key).update(String(nonce || '')).digest('hex');
}

function hubVerify(token, nonce, got) {
  const expected = hubProof(token, nonce);
  const actual = String(got || '').trim().toLowerCase();
  if (!token || !nonce || !/^[0-9a-f]{64}$/.test(actual)) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}

module.exports = { proof, verify, hubProof, hubVerify };
