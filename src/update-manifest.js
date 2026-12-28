// @ts-check
'use strict';
/**
 * 更新包可信链（P2-01）：发布端用 Android 发布密钥签名的更新清单。
 *
 * 威胁模型：Release 页面、atom、API 和 APK 直链都可能经由第三方加速镜像传输。
 * 镜像只能搬运字节，不能伪造签名；客户端内置发布公钥，只接受验签通过、且
 * 版本/ABI/文件名/大小/sha256 与当前更新完全一致的清单。清单缺失或验签失败时，
 * 应用内更新直接关闭自动下载，只保留「去发布页」的人工入口。
 *
 * 为什么复用 Android 发布密钥而不是单独 Ed25519：发布流水线只配置了 Android
 * 签名 keystore（ANDROID_KEYSTORE_* secrets）；复用同一把受保护的 RSA-4096
 * 密钥签发清单，不新增密钥管理面、也不把任何私钥放进仓库。公钥来自发布证书：
 * SHA-256 fd8a9ec04be4d5f7fb902f51f6e1197f413a5d7624d54e913fabe6228f476f7b。
 */

const crypto = require('crypto');

const MANIFEST_SCHEMA = 1;
const MANIFEST_ALGORITHM = 'rsa-sha256';
const MANIFEST_KEY_ID = 'release-rsa-4096-v1';

// 发布证书的 SubjectPublicKeyInfo（RSA-4096）。可公开，私钥只存在于 GitHub Actions secrets。
const UPDATE_MANIFEST_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAlSqNmIOzqdTAWSwYonAA
ovXGW7IUwnIa16Dq8eXUCMw9bkcuzVbXNSjfexve530tOCnl5nhioRWKjBL1r3Qg
ht8GOxLoI2dgpRGE+lQ+ImS6Uv2MyAOxMYTu/OgFAJJtPupd1IW89INT/MdpLZV0
1oVL8IX+o1yXY9v9NTIfeyLwoE21w8m3P7HiQhGU1JwgH9HznIv5qCu7BIthzMW/
q1i0ESlfJwakOcqBGTIrOkNwzUOkJu2vFEllFl6dFxv1tr6Mz7UvUav+cSEJ7U7y
7UpIjZ7mjJg4mDb8DOh5zyW3+D7qwsR6xueflivEWgLCEyOTHe7KZB9w6BJBDAz6
866G+2d67Y1Vadkg/DASYCL96vLt9Oa0IsB5EzjXQsfHlhSX5In5KpRqalhR3rkf
YhO4PSTKfs41dNbum1nyO5ciewyEnkYGpB2fAKnVeMfRR2pkoitF77isA95t6cIN
idgV3GFPZhXPVAkSUu/dZo1bf6HBPQTarttuApBxpoa07MeGo9CQGQN+GHDgDb/E
IrJ139rxAgB8CINz1qajhmGROPFQWazsmJPvIRLEVNV0muoVYrcYMjRP/iBV8tNk
NWQw6YWD6JiGupCcrDtoeu6nsl7cJlz/NM9tCjbNr8+uLnpigpym81xHo13ekMzl
kawX0slIoLMKQAIJMzHy5l0CAwEAAQ==
-----END PUBLIC KEY-----`;

const SAFE_ABI = new Set(['arm64', 'armv7']);
const SAFE_VER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_APK_BYTES = 512 * 1024 * 1024;

function bareVersion(version) {
  return String(version || '').trim().replace(/^v/i, '').replace(/-armv7$/i, '');
}

/** 清单标准文件名：we-mpkg-rs-update-manifest-<abi>-<version>.json（version 不带 v） */
function manifestName(abi, version) {
  const a = String(abi || '').trim().toLowerCase();
  const v = bareVersion(version);
  if (!SAFE_ABI.has(a)) throw new Error(`更新清单 ABI 不合法：${abi}`);
  if (!SAFE_VER_RE.test(v)) throw new Error(`更新清单版本号不合法：${version}`);
  return `we-mpkg-rs-update-manifest-${a}-${v}.json`;
}

/** 发布附件直链（调用方会再用 githubCandidates 套加速前缀） */
function manifestUrl(tag, abi, version, owner = 'MacroCN', repo = 'we-mpkg-rs') {
  const name = manifestName(abi, version);
  const t = String(tag || '').trim();
  if (!t || /[/\\?#\s]/.test(t)) throw new Error(`release tag 不合法：${tag}`);
  return `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(t)}/${encodeURIComponent(name)}`;
}

/**
 * 构造待签名 payload 的确定性 JSON 字符串。键顺序固定，签名与验签都以这串 UTF-8 字节为准。
 * @param {{version:string, abi:string, apk:string, sha256:string, size:number}} p
 */
function payloadString(p) {
  const version = bareVersion(p && p.version);
  const abi = String((p && p.abi) || '').trim().toLowerCase();
  const apk = String((p && p.apk) || '').trim();
  const sha256 = String((p && p.sha256) || '').trim().toLowerCase();
  const size = Number(p && p.size);
  if (!SAFE_VER_RE.test(version)) throw new Error(`更新清单版本号不合法：${version}`);
  if (!SAFE_ABI.has(abi)) throw new Error(`更新清单 ABI 不合法：${abi}`);
  if (apk !== `we-mpkg-rs-android-${abi}-${version}.apk`) throw new Error(`更新清单 APK 文件名不符合 ABI/版本约定：${apk}`);
  if (!SHA256_RE.test(sha256)) throw new Error(`更新清单 sha256 不合法：${sha256}`);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_APK_BYTES) throw new Error(`更新清单体积不合法：${p && p.size}`);
  return JSON.stringify({
    schema: MANIFEST_SCHEMA,
    version,
    abi,
    apk,
    sha256,
    size,
  });
}

/** 用私钥签名 payload 字节；返回标准 Base64 签名串 */
function signPayload(payload, privateKey) {
  const sig = crypto.sign('sha256', Buffer.from(payload, 'utf8'), {
    key: privateKey,
    padding: crypto.constants.RSA_PKCS1_PADDING,
  });
  return sig.toString('base64');
}

/** 把 payload 字符串与签名包成发布用清单 JSON（signature 覆盖 payload 的原始 UTF-8 字节） */
function wrapManifest(payload, signatureBase64) {
  return `${JSON.stringify({
    schema: MANIFEST_SCHEMA,
    algorithm: MANIFEST_ALGORITHM,
    keyId: MANIFEST_KEY_ID,
    payload,
    signature: String(signatureBase64 || '').trim(),
  }, null, 2)}\n`;
}

/**
 * 验证更新清单。返回通过校验的 payload 对象；任何结构、签名或字段不符都返回 null（fail-closed）。
 * @param {string} text
 * @param {{version?:string, abi?:string, apk?:string}} [expected]
 * @param {string} [publicKeyPem]
 */
function verifyManifest(text, expected = {}, publicKeyPem = UPDATE_MANIFEST_PUBLIC_KEY) {
  try {
    const outer = JSON.parse(String(text || ''));
    if (!outer || typeof outer !== 'object' || Array.isArray(outer)) return null;
    if (outer.schema !== MANIFEST_SCHEMA) return null;
    if (outer.algorithm !== MANIFEST_ALGORITHM) return null;
    if (outer.keyId !== MANIFEST_KEY_ID) return null;
    if (typeof outer.payload !== 'string' || !outer.payload) return null;
    if (typeof outer.signature !== 'string' || !outer.signature) return null;
    const sigText = outer.signature.replace(/\s+/g, '');
    const sig = Buffer.from(sigText, 'base64');
    if (!sig.length || sig.toString('base64') !== sigText) return null;
    const ok = crypto.verify('sha256', Buffer.from(outer.payload, 'utf8'), {
      key: crypto.createPublicKey(publicKeyPem),
      padding: crypto.constants.RSA_PKCS1_PADDING,
    }, sig);
    if (!ok) return null;
    const p = JSON.parse(outer.payload);
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    if (p.schema !== MANIFEST_SCHEMA) return null;
    if (!SAFE_VER_RE.test(String(p.version || ''))) return null;
    if (!SAFE_ABI.has(String(p.abi || ''))) return null;
    if (!SHA256_RE.test(String(p.sha256 || ''))) return null;
    if (!Number.isSafeInteger(p.size) || p.size <= 0 || p.size > MAX_APK_BYTES) return null;
    if (String(p.apk || '') !== `we-mpkg-rs-android-${p.abi}-${p.version}.apk`) return null;
    if (expected) {
      if (expected.version && String(p.version) !== bareVersion(expected.version)) return null;
      if (expected.abi && String(p.abi) !== String(expected.abi).toLowerCase()) return null;
      if (expected.apk && String(p.apk) !== String(expected.apk)) return null;
    }
    return {
      schema: MANIFEST_SCHEMA,
      version: String(p.version),
      abi: String(p.abi),
      apk: String(p.apk),
      sha256: String(p.sha256),
      size: Number(p.size),
    };
  } catch {
    return null;
  }
}

module.exports = {
  MANIFEST_SCHEMA,
  MANIFEST_ALGORITHM,
  MANIFEST_KEY_ID,
  UPDATE_MANIFEST_PUBLIC_KEY,
  MAX_APK_BYTES,
  bareVersion,
  manifestName,
  manifestUrl,
  payloadString,
  signPayload,
  wrapManifest,
  verifyManifest,
};
