/**
 * 凭据落盘加密。
 *
 * 本分支只做移动端：统一用 AES-256-GCM + 本机随机密钥
 * （密钥文件 0600，存在 App 私有目录里，换机器/备份拷走都解不开）。
 * - 兼容旧版明文 JSON：读到没有加密头的老文件时照常解析，下次保存自动转成加密格式。
 *
 * 只用来存 refresh token / 登录 cookie 这类小对象，不是通用数据库。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { config } = require('./config');
const { warnOnce } = require('./warn');
const { writeFileAtomicSync, writeFileExclusiveSync } = require('./atomic-file');

const MARK = '__we_mpkg_enc';
const KEY_FILE = path.join(config.CACHE_DIR, '.secret-key');

/** 读取完整 32 字节密钥；不存在返回 null，长度异常返回损坏的原文件内容 */
function readKeyFile() {
  try {
    return fs.readFileSync(KEY_FILE);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw new Error(`读取本机密钥失败（${e.message}）`);
  }
}

function localKey() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = readKeyFile();
    if (raw && raw.length === 32) return raw;
    if (raw) {
      // 再读一次：别的进程可能刚好在两次读之间把损坏文件换成了完整密钥（或首次创建完成）
      const again = readKeyFile();
      if (again && again.length === 32) return again;
      // 密钥文件被截断/写坏：备份后重建，别让「导入凭据」整体不可用。
      // 历史密文凭据无法恢复（AES 密钥不可逆），用户需重新登录一次；
      // 旧明文凭据不带 MARK、不经过 aesOpen，照常能读。
      // 只在长度异常时重建：长度正常却解不开多半是密文存储损坏，
      // 这时重建密钥会把其它本来能读的凭据一起废掉。
      const backup = `${KEY_FILE}.corrupt-${Date.now()}.${process.pid}.${Math.random().toString(36).slice(2, 6)}`;
      try {
        fs.renameSync(KEY_FILE, backup);
        console.log(`  ⚠ 本机密钥损坏，已备份到 ${backup}；历史加密凭据需重新登录`);
      } catch (e) {
        if (e && e.code === 'ENOENT') continue;
        warnOnce('securestore.key.backup', '本机密钥备份失败，仍会继续重建', e);
        // 备份失败时原子覆盖损坏文件（仍然不能接受半截密钥）；随后循环回读
        writeFileAtomicSync(KEY_FILE, crypto.randomBytes(32), { mode: 0o600 });
      }
      continue;
    }
    const key = crypto.randomBytes(32);
    // 多进程（主服务/独立下载中心）并发首次创建：只能独占创建，输者回读胜者密钥，不能覆盖
    if (writeFileExclusiveSync(KEY_FILE, key, { mode: 0o600 })) return key;
  }
  throw new Error('无法读取或创建本机密钥');
}

function aesSeal(buf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', localKey(), iv);
  const data = Buffer.concat([cipher.update(buf), cipher.final()]);
  return { v: 1, kind: 'aes', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function aesOpen(env) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', localKey(), Buffer.from(env.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]);
}

/** 把对象加密写成文件 */
function writeJson(file, obj) {
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const env = Object.assign({ [MARK]: true }, aesSeal(plain));
  // 凭据文件也用原子写：中途被杀不会留下半截 JSON；0600 避免同机其它用户读取
  writeFileAtomicSync(file, JSON.stringify(env), { mode: 0o600 });
  return true;
}

/** 读回对象；老明文文件也能读（读到就顺手加密迁移）；解不开返回 null */
function readJson(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || !parsed[MARK]) {
    // 旧版明文：读得到就迁移成密文，别让升级用户的凭据一直明文躺在盘上。
    // 只迁移「有内容的普通对象」；迁移失败不影响本次读取。
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length) {
      try { writeJson(file, parsed); } catch { /* 迁移是尽力而为 */ }
    }
    return parsed || null;
  }
  // 旧桌面版用过 DPAPI 信封；移动端只认 AES-GCM，读到这种文件按未登录处理。
  if (parsed.kind && parsed.kind !== 'aes') return null;
  try {
    const buf = aesOpen(parsed);
    const obj = JSON.parse(buf.toString('utf8'));
    return obj || null;
  } catch (e) {
    // 密钥换了/密文损坏：只能按未登录处理。只报文件名，不把路径或内容带进日志。
    warnOnce(`securestore.read.${path.basename(file)}`, '加密凭据读取失败，将按未登录处理', e);
    return null;
  }
}

module.exports = { writeJson, readJson,
};
