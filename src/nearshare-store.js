// @ts-check
'use strict';
/**
 * 附近分享持久化与成品目录辅助：身份、已配对目标、信任凭据、传输记录、
 * 接收元数据以及输出目录哈希/断点/落位相关工具。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { config, ensureDirs } = require('./config');
const guard = require('./guard');
const discovery = require('./nearshare-discovery');
const { createSelfSignedCert } = require('./nearshare-tls');
const { sha256File } = require('./convertplan');
const { writeJsonAtomic } = require('./atomic-file');
const {
  ALLOWED_EXTS, httpError, cleanDeviceName, isPrivateIPv4, isValidDeviceId,
  isValidPairToken, sanitizeFileName,
} = require('./nearshare-protocol');

let lastNearActivityAt = 0;

function touchNearActivity(now = Date.now()) {
  lastNearActivityAt = now;
}

function getLastNearActivityAt() {
  return lastNearActivityAt;
}


let identityCache = null;
let identityPath = '';

function identityFile() {
  return path.join(config.CACHE_DIR, 'near-identity.json');
}

function saveIdentity(identity) {
  try {
    fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    writeJsonAtomic(identityFile(), identity);
    try { fs.chmodSync(identityFile(), 0o600); } catch { /* ignore */ }
  } catch { /* 落盘失败仍允许本次使用内存身份 */ }
}

/** 读取（或首次生成）本机长期配对身份；固定证书指纹让已配对设备在重启后仍可直连。 */
function loadOrCreateIdentity() {
  const p = identityFile();
  if (identityCache && identityPath === p) return identityCache;
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (v && isValidDeviceId(v.deviceId) && /^[0-9a-f]{64}$/.test(String(v.fingerprint || ''))
      && typeof v.keyPem === 'string' && v.keyPem.includes('PRIVATE KEY')
      && typeof v.certPem === 'string' && v.certPem.includes('CERTIFICATE')) {
      identityCache = v;
      identityPath = p;
      return v;
    }
  } catch { /* 首次使用或文件损坏时重新生成 */ }
  ensureDirs();
  const cert = createSelfSignedCert({ host: '127.0.0.1', validDays: 3650 });
  const identity = {
    deviceId: crypto.randomBytes(12).toString('base64url'),
    keyPem: cert.keyPem,
    certPem: cert.certPem,
    fingerprint: cert.fingerprint,
    deviceName: 'Android 设备',
    createdAt: Date.now(),
  };
  identityCache = identity;
  identityPath = p;
  saveIdentity(identity);
  return identity;
}

let targetsCache = null;
let targetsPath = '';

function targetsFile() {
  return path.join(config.CACHE_DIR, 'near-targets.json');
}

/** 已配对、允许本机发送过去的设备列表（含仅本机使用的发送凭据）。 */
function loadTargets() {
  const p = targetsFile();
  if (targetsCache && targetsPath === p) return targetsCache;
  let arr = [];
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (v && Array.isArray(v.targets)) arr = v.targets;
  } catch { /* 首次使用 */ }
  targetsCache = arr.filter((t) => t && typeof t === 'object'
    && isValidDeviceId(t.id)
    && isPrivateIPv4(t.host)
    && Number.isInteger(Number(t.port)) && Number(t.port) >= 1 && Number(t.port) <= 65535
    && /^[0-9a-f]{64}$/.test(String(t.fingerprint || ''))
    && isValidPairToken(t.token)).map((t) => ({
    id: String(t.id),
    name: cleanDeviceName(t.name),
    host: String(t.host),
    port: Number(t.port),
    fingerprint: String(t.fingerprint).toLowerCase(),
    token: String(t.token),
    pairedAt: Number(t.pairedAt) || 0,
    lastUsedAt: Number(t.lastUsedAt) || 0,
  }));
  targetsPath = p;
  return targetsCache;
}

function saveTargets(list) {
  targetsCache = list;
  targetsPath = targetsFile();
  try {
    fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    writeJsonAtomic(targetsPath, { version: 1, targets: list });
    try { fs.chmodSync(targetsPath, 0o600); } catch { /* ignore */ }
  } catch { /* 元数据写失败不影响本次发送 */ }
}

/** 当前局域网接口里是否存在与目标地址同网段的地址（无设备/多网卡切换时只影响提示，不阻止自动发现）。 */
function isHostOnLocalLan(host) {
  try { return !!discovery.localAddressForPeer(String(host || '')); } catch { return false; }
}

function publicPairedDevice(t) {
  return {
    id: t.id,
    name: t.name,
    host: t.host,
    port: t.port,
    pairedAt: t.pairedAt || 0,
    lastUsedAt: t.lastUsedAt || 0,
    networkCompatible: isHostOnLocalLan(t.host),
  };
}

function upsertTarget(rec) {
  const list = loadTargets().filter((t) => t.id !== rec.id);
  list.push({
    id: String(rec.id),
    name: cleanDeviceName(rec.name),
    host: String(rec.host),
    port: Number(rec.port),
    fingerprint: String(rec.fingerprint).toLowerCase(),
    token: String(rec.token),
    pairedAt: Number(rec.pairedAt) || Date.now(),
    lastUsedAt: Number(rec.lastUsedAt) || 0,
  });
  list.sort((a, b) => (b.pairedAt || 0) - (a.pairedAt || 0));
  saveTargets(list);
  return list.find((t) => t.id === rec.id);
}

/** 更新已配对目标的最近已知地址（自动发现成功后写回；token / 指纹 / 配对时间保持不变）。 */
function updateTargetEndpoint(deviceId, host, port, opts) {
  const want = String(deviceId || '').trim();
  const nextHost = String(host || '').trim();
  const nextPort = Number(port);
  if (!isValidDeviceId(want) || !isPrivateIPv4(nextHost)
    || !Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) return null;
  const list = loadTargets();
  const idx = list.findIndex((t) => t.id === want);
  if (idx < 0) return null;
  const old = list[idx];
  const changed = old.host !== nextHost || old.port !== nextPort;
  const used = !!(opts && opts.used);
  if (!changed && !used) return old;
  const next = Object.assign({}, old, { host: nextHost, port: nextPort });
  if (used) next.lastUsedAt = Date.now();
  const copy = list.slice();
  copy[idx] = next;
  saveTargets(copy);
  return next;
}

function deleteTarget(deviceId) {
  const want = String(deviceId || '').trim();
  const list = loadTargets();
  const target = list.find((t) => t.id === want) || null;
  if (!target) return null;
  saveTargets(list.filter((t) => t.id !== want));
  return target;
}

let trustedCache = null;
let trustedPath = '';

function trustedFile() {
  return path.join(config.CACHE_DIR, 'near-trusted.json');
}

/** 允许向本机发送文件的已配对设备（只存凭据哈希）。 */
function loadTrusted() {
  const p = trustedFile();
  if (trustedCache && trustedPath === p) return trustedCache;
  let arr = [];
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (v && Array.isArray(v.devices)) arr = v.devices;
  } catch { /* 首次使用 */ }
  trustedCache = arr.filter((d) => d && typeof d === 'object'
    && isValidDeviceId(d.id)
    && /^[0-9a-f]{64}$/.test(String(d.tokenHash || ''))).map((d) => ({
    id: String(d.id),
    name: cleanDeviceName(d.name),
    tokenHash: String(d.tokenHash),
    // 旧版配对记录没有 discoveryKey；首次成功鉴权通信或重新配对后补齐，之后即可自动发现新地址。
    discoveryKey: /^[0-9a-f]{64}$/.test(String(d.discoveryKey || '')) ? String(d.discoveryKey) : '',
    pairedAt: Number(d.pairedAt) || 0,
  }));
  trustedPath = p;
  return trustedCache;
}

function saveTrusted(list) {
  trustedCache = list;
  trustedPath = trustedFile();
  try {
    fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    writeJsonAtomic(trustedPath, { version: 1, devices: list });
    try { fs.chmodSync(trustedPath, 0o600); } catch { /* ignore */ }
  } catch { /* ignore */ }
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function addTrusted(device, token) {
  const list = loadTrusted().filter((d) => d.id !== device.id);
  list.push({
    id: device.id,
    name: cleanDeviceName(device.name),
    tokenHash: tokenHash(token),
    discoveryKey: discovery.discoveryKeyFor(token),
    pairedAt: Date.now(),
  });
  saveTrusted(list);
  touchNearActivity();
}

function checkTrusted(deviceId, token) {
  if (!isValidDeviceId(deviceId) || !isValidPairToken(token)) return false;
  const rec = loadTrusted().find((d) => d.id === deviceId);
  if (!rec) return false;
  return guard.safeEqual(rec.tokenHash, tokenHash(token));
}

/**
 * 旧版 trusted 记录只存 token 哈希；某次请求已通过 token 校验时顺手补齐 discoveryKey，
 * 之后该设备也能参与 HMAC 认证的局域网自动发现（不保存 token 明文）。
 */
function learnTrustedDiscoveryKey(deviceId, token) {
  const want = String(deviceId || '').trim();
  const key = discovery.discoveryKeyFor(token);
  if (!key) return false;
  const list = loadTrusted();
  const idx = list.findIndex((d) => d.id === want);
  if (idx < 0) return false;
  const rec = list[idx];
  if (rec.discoveryKey === key) return false;
  const next = list.slice();
  next[idx] = Object.assign({}, rec, { discoveryKey: key });
  saveTrusted(next);
  return true;
}

function trustedDiscoveryKey(deviceId) {
  const rec = loadTrusted().find((d) => d.id === String(deviceId || '').trim());
  return rec && rec.discoveryKey ? rec.discoveryKey : '';
}

function deleteTrusted(deviceId) {
  const want = String(deviceId || '').trim();
  const list = loadTrusted();
  const next = list.filter((d) => d.id !== want);
  if (next.length === list.length) return false;
  saveTrusted(next);
  return true;
}

// ---------------- 传输记录（发送/接收历史，展示在成品库） ----------------

let historyCache = null;
let historyPath = '';

function historyFile() {
  return path.join(config.CACHE_DIR, 'near-history.json');
}

function loadHistory() {
  const p = historyFile();
  if (historyCache && historyPath === p) return historyCache;
  let arr = [];
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (v && Array.isArray(v.records)) arr = v.records;
  } catch { /* 首次使用 */ }
  historyCache = arr.filter((r) => r && typeof r === 'object' && typeof r.id === 'string'
    && (r.direction === 'send' || r.direction === 'receive')).slice(0, 100);
  historyPath = p;
  return historyCache;
}

function saveHistory(list) {
  historyCache = list;
  historyPath = historyFile();
  try {
    fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    writeJsonAtomic(historyPath, { version: 1, records: list });
    try { fs.chmodSync(historyPath, 0o600); } catch { /* ignore */ }
  } catch { /* 记录写失败不影响传输 */ }
}

function recordHistory(entry) {
  try {
    const list = loadHistory().slice();
    list.unshift(Object.assign({ id: crypto.randomUUID() }, entry));
    if (list.length > 100) list.length = 100;
    saveHistory(list);
  } catch { /* ignore */ }
}

function listHistory() {
  return loadHistory().slice().sort((a, b) => Number(b.finishedAt || 0) - Number(a.finishedAt || 0));
}

function clearHistory() {
  saveHistory([]);
  return { ok: true };
}

// ---------------- 输出目录、哈希与元数据 ----------------

const hashCache = new Map();
/** @type {Record<string, {fromNear?:boolean, receivedAt?:number, sha256?:string}> | null} */
let receivedMeta = null;
let receivedMetaPath = '';
function recvMetaFile() {
  return path.join(config.CACHE_DIR, 'near-received.json');
}

function loadReceivedMeta() {
  const p = recvMetaFile();
  if (receivedMeta && receivedMetaPath === p) return receivedMeta;
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf8'));
    receivedMeta = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    receivedMeta = {};
  }
  receivedMetaPath = p;
  return receivedMeta;
}

function saveReceivedMeta() {
  try {
    fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    receivedMetaPath = recvMetaFile();
    writeJsonAtomic(receivedMetaPath, receivedMeta || {});
  } catch { /* 元数据写失败不影响文件本身 */ }
}

function getReceivedMeta() {
  return loadReceivedMeta();
}

function markReceived(name, sha256) {
  const m = loadReceivedMeta();
  m[name] = { fromNear: true, receivedAt: Date.now(), sha256 };
  saveReceivedMeta();
}

function forgetReceived(names) {
  const m = loadReceivedMeta();
  let changed = false;
  for (const n of names || []) {
    if (m[n]) { delete m[n]; changed = true; }
  }
  if (changed) saveReceivedMeta();
}

function isAllowedOutputFile(name) {
  const lower = String(name || '').toLowerCase();
  return !String(name || '').startsWith('.') && ALLOWED_EXTS.some((e) => lower.endsWith(e));
}

function outputDirAbs() {
  return path.resolve(config.OUTPUT_DIR);
}

/** 校验 name 是输出目录里的普通文件，返回绝对路径与 stat。 */
function resolveOutputFile(raw) {
  const rawName = String(raw == null ? '' : raw);
  if (!rawName || rawName !== path.basename(rawName) || /[\\/\0]/.test(rawName) || rawName === '.' || rawName === '..') {
    throw httpError(400, '文件名不合法');
  }
  if (!isAllowedOutputFile(rawName)) throw httpError(400, '只支持分享 .mpkg 或离线网页 .zip 成品');
  const dir = outputDirAbs();
  const full = path.join(dir, rawName);
  if (path.dirname(path.resolve(full)) !== dir) throw httpError(400, '路径不合法');
  let st;
  try { st = fs.statSync(full); } catch { throw httpError(404, `文件不存在：${rawName}`); }
  if (!st.isFile()) throw httpError(400, `不是普通文件：${rawName}`);
  // 真实路径也必须仍在输出目录内（防止输出目录里的软链指向外部文件）
  try {
    const realDir = fs.realpathSync(dir);
    const realFile = fs.realpathSync(full);
    if (realFile !== realDir && !realFile.startsWith(realDir + path.sep)) throw httpError(400, '路径不合法');
  } catch (e) {
    if (e && e.statusCode) throw e;
    throw httpError(400, '无法读取文件路径');
  }
  return { name: rawName, full, stat: st };
}

async function sha256Cached(name, full, st) {
  const key = `${full}\0${st.size}\0${Math.floor(st.mtimeMs)}`;
  const hit = hashCache.get(key);
  if (hit) return hit;
  const h = await sha256File(full);
  if (hashCache.size > 500) hashCache.clear();
  hashCache.set(key, h);
  return h;
}

async function listOutputFiles() {
  ensureDirs();
  let ents = [];
  try { ents = await fs.promises.readdir(outputDirAbs(), { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const ent of ents) {
    if (!ent.isFile() || !isAllowedOutputFile(ent.name)) continue;
    try {
      const st = await fs.promises.stat(path.join(outputDirAbs(), ent.name));
      out.push({ name: ent.name, size: st.size, mtime: st.mtimeMs });
    } catch { /* 读取瞬间被删 */ }
  }
  return out;
}

/**
 * 在输出目录里按内容哈希找重复成品（同大小才计算，避免全目录重哈希）。
 * @returns {Promise<string|null>} 已存在的文件名
 */
async function findDuplicateBySha(sha256, size) {
  const list = await listOutputFiles();
  for (const f of list) {
    if (f.size !== size) continue;
    try {
      const full = path.join(outputDirAbs(), f.name);
      const st = await fs.promises.stat(full);
      if (await sha256Cached(f.name, full, st) === sha256) return f.name;
    } catch { /* 跳过读取失败的文件 */ }
  }
  return null;
}

async function chooseFinalName(desired, sha256) {
  const dir = outputDirAbs();
  const safe = sanitizeFileName(desired);
  const ext = ALLOWED_EXTS.find((e) => safe.toLowerCase().endsWith(e)) || '';
  const stem = safe.slice(0, safe.length - ext.length);
  for (let i = 0; i < 1000; i++) {
    const candidate = i === 0 ? safe : `${stem} (${i + 1})${ext}`;
    const full = path.join(dir, candidate);
    if (!fs.existsSync(full)) return { name: candidate, existing: false };
    try {
      const st = await fs.promises.stat(full);
      if (st.isFile() && st.size > 0 && await sha256Cached(candidate, full, st) === sha256) {
        return { name: candidate, existing: true };
      }
    } catch { /* 继续尝试下一个名字 */ }
  }
  throw httpError(409, '输出目录中同名文件过多');
}

function partPathFor(sha256) {
  return path.join(outputDirAbs(), `.near-${String(sha256).slice(0, 24)}.part`);
}

async function cleanupPart(sha256) {
  try { await fs.promises.unlink(partPathFor(sha256)); } catch { /* 不存在 */ }
}

module.exports = {
  touchNearActivity,
  getLastNearActivityAt,
  loadOrCreateIdentity,
  saveIdentity,
  loadTargets,
  saveTargets,
  isHostOnLocalLan,
  publicPairedDevice,
  upsertTarget,
  updateTargetEndpoint,
  deleteTarget,
  loadTrusted,
  saveTrusted,
  addTrusted,
  checkTrusted,
  learnTrustedDiscoveryKey,
  trustedDiscoveryKey,
  deleteTrusted,
  loadHistory,
  saveHistory,
  recordHistory,
  listHistory,
  clearHistory,
  loadReceivedMeta,
  saveReceivedMeta,
  getReceivedMeta,
  markReceived,
  forgetReceived,
  isAllowedOutputFile,
  outputDirAbs,
  resolveOutputFile,
  sha256Cached,
  listOutputFiles,
  findDuplicateBySha,
  chooseFinalName,
  partPathFor,
  cleanupPart,
};
