// @ts-check
'use strict';
/**
 * 附近分享用的一次性自签 TLS 证书。
 *
 * 安卓端没有 openssl CLI，嵌入式 Node 也没有内置生成 X.509 的 API；这里用
 * ECDSA P-256 + 最小 DER 编码现场签一张只包含 IP SAN 的短效证书。
 * 接收端不信任系统 CA，而是把证书 DER 的 SHA-256 指纹写进二维码，
 * 握手后比对指纹；因此证书不需要被任何 CA 信任，也无需长期保存。
 */
const crypto = require('crypto');

/** @param {number} n */
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** @param {number} tag @param {Buffer} content */
function tlv(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

/** @param {Buffer|number[]} parts */
function concat(parts) {
  return Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
}

/** @param {Buffer} buf */
function derInt(buf) {
  let b = Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from([buf]);
  // 去掉前导 0，再按 DER 正整数规则补 0
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  b = b.subarray(i);
  if (b.length === 0) b = Buffer.from([0]);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

/** @param {string} oid */
function derOid(oid) {
  const parts = oid.split('.').map((s) => parseInt(s, 10));
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    const stack = [v & 0x7f];
    v = Math.floor(v / 128);
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

function derSeq(...items) {
  return tlv(0x30, concat(items));
}

function derSet(...items) {
  return tlv(0x31, concat(items));
}

function derUtf8(s) {
  return tlv(0x0c, Buffer.from(String(s), 'utf8'));
}

function derUtcTime(date) {
  const iso = date.toISOString().replace(/[-:T]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return tlv(0x17, Buffer.from(iso.slice(2), 'ascii'));
}

function derOctet(buf) {
  return tlv(0x04, buf);
}

function derBitString(buf, unused = 0) {
  return tlv(0x03, concat([Buffer.from([unused & 7]), buf]));
}

function derExplicit(n, inner) {
  return tlv(0xa0 + n, inner);
}

function derBool(v) {
  return tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
}

/** @param {string} oid @param {boolean} critical @param {Buffer} value */
function extension(oid, critical, value) {
  const items = [derOid(oid)];
  if (critical) items.push(derBool(true));
  items.push(derOctet(value));
  return derSeq(...items);
}

/** @param {string} host IPv4 字符串 */
function ipv4Bytes(host) {
  const parts = String(host).split('.').map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(parts);
}

/** 生成 Name：CN=we-mpkg-nearshare */
function nameDer() {
  return derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8('we-mpkg-nearshare'))));
}

/**
 * 生成 ECDSA P-256 自签证书。
 * @param {{host:string, now?:number, validDays?:number}} opts
 * @returns {{keyPem:string, certPem:string, certDer:Buffer, fingerprint:string, host:string, validFrom:number, validTo:number}}
 */
function createSelfSignedCert(opts) {
  const host = String(opts && opts.host || '').trim();
  const ipBytes = ipv4Bytes(host);
  if (!ipBytes) throw new Error('附近分享只支持 IPv4 局域网地址');
  const now = (opts && opts.now) || Date.now();
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const alg = derSeq(derOid('1.2.840.10045.4.3.2'));
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const san = derSeq(
    tlv(0x82, Buffer.from('we-mpkg-nearshare', 'ascii')),
    tlv(0x87, ipBytes),
  );
  const extensions = derSeq(
    extension('2.5.29.19', true, derSeq()),
    extension('2.5.29.15', true, derBitString(Buffer.from([0x80]), 7)),
    extension('2.5.29.37', false, derSeq(derOid('1.3.6.1.5.5.7.3.1'))),
    extension('2.5.29.17', false, san),
  );
  const notBefore = new Date(now - 3600 * 1000);
  const validDays = Math.max(1, Number(opts && opts.validDays) || 7);
  const notAfter = new Date(now + validDays * 24 * 3600 * 1000);
  const tbs = derSeq(
    derExplicit(0, derInt(2)),
    derInt(serial),
    alg,
    nameDer(),
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    nameDer(),
    publicKey,
    derExplicit(3, extensions),
  );
  const sig = crypto.sign('sha256', tbs, crypto.createPrivateKey(privateKey));
  const certDer = derSeq(tbs, alg, derBitString(sig, 0));
  const certPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`;
  const fingerprint = crypto.createHash('sha256').update(certDer).digest('hex');
  return { keyPem: privateKey, certPem, certDer, fingerprint, host, validFrom: notBefore.getTime(), validTo: notAfter.getTime() };
}

/**
 * 校验对端证书 DER 的 SHA-256 是否等于二维码里的指纹。
 * @param {Buffer} certDer @param {string} expectedHex
 */
function fingerprintMatches(certDer, expectedHex) {
  if (!certDer || !expectedHex) return false;
  const got = crypto.createHash('sha256').update(certDer).digest();
  let want;
  try {
    want = Buffer.from(String(expectedHex).trim().toLowerCase(), 'hex');
  } catch {
    return false;
  }
  return want.length === got.length && crypto.timingSafeEqual(got, want);
}

module.exports = { createSelfSignedCert, fingerprintMatches };