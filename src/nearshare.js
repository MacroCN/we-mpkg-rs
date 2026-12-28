// @ts-check
'use strict';
/**
 * 附近分享：应用内二维码扫码直传。
 *
 * 发送端在 Node 侧临时起一个仅监听局域网地址的 HTTPS 服务，二维码里带地址、端口、
 * 一次性令牌和证书指纹；接收端扫码后由本机 Node 以「固定证书指纹」的 TLS 客户端
 * 拉取清单并用 Range 断点续传到输出目录，校验 SHA-256 后再原子入库。
 *
 * 两边都不访问公网、不依赖账号；会话结束/取消/超时即关闭端口并清理临时文件。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { config, ensureDirs } = require('./config');
const guard = require('./guard');
const { sendFile } = require('./filesend');
const { createSelfSignedCert } = require('./nearshare-tls');
const { pinnedRequest, readJsonBody } = require('./https-pinned');
const discovery = require('./nearshare-discovery');
const { sha256File } = require('./convertplan');
const { writeJsonAtomic } = require('./atomic-file');
const { truncateFileName } = require('./fsutil');
const { runWithOutputLock, commitTempExclusive } = require('./outputlock');

const ALLOWED_EXTS = ['.mpkg', '.zip'];
const MAX_FILES = 100;
const MAX_FILE_BYTES = 32 * 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024 * 1024;
const MAX_STREAMS = 2;
const SLOT_WAIT_MS = 20000;
const SESSION_IDLE_MS = 10 * 60 * 1000;
const SESSION_MAX_MS = 2 * 60 * 60 * 1000;
// 配对二维码里的 pairing token 有效期：展示后 10 分钟内可扫，配对成功或重新打开配对页即轮换
const PAIR_TOKEN_TTL_MS = 10 * 60 * 1000;
// 已配对后台待接收的限时保活窗口：最近配对/传输/鉴权请求后的 30 分钟内仍持唤醒锁，
// 超时后释放，兼顾息屏可被对方连接与不被无限耗电。
const STANDBY_LOCK_MS = 30 * 60 * 1000;
let lastNearActivityAt = 0;

function touchNearActivity(now = Date.now()) {
  lastNearActivityAt = now;
}

function httpError(statusCode, message, code) {
  const e = new Error(message);
  // @ts-ignore
  e.statusCode = statusCode;
  // @ts-ignore
  if (code) e.code = code;
  return e;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isPrivateIPv4(host) {
  const parts = String(host || '').split('.').map((s) => Number(s));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // 运营商/部分热点的 CGNAT 段
  if (a === 169 && b === 254) return true; // 链路本地地址（测试环境/无 DHCP 的直连热点）
  return false;
}

/** 列出可作为发送端的局域网 IPv4 地址，Wi-Fi/热点接口优先。 */
function listLanAddresses() {
  const out = [];
  let nets = {};
  try { nets = os.networkInterfaces() || {}; } catch { /* ignore */ }
  for (const [iface, addrs] of Object.entries(nets)) {
    for (const a of addrs || []) {
      const family = typeof a.family === 'string' ? a.family : (a.family === 4 ? 'IPv4' : 'IPv6');
      if (family !== 'IPv4' || a.internal) continue;
      if (!isPrivateIPv4(a.address)) continue;
      if (/^(lo|tun|tap|ppp|rmnet|ccmni|dummy|wg)/i.test(iface)) continue;
      out.push({ iface, address: a.address });
    }
  }
  const score = (x) => {
    if (/^(wlan|wifi|ap|swlan|hotspot)/i.test(x.iface)) return 0;
    if (/^(eth|en)/i.test(x.iface)) return 1;
    return 2;
  };
  out.sort((a, b) => score(a) - score(b) || a.iface.localeCompare(b.iface));
  // 去重（同一地址可能在多个逻辑接口上出现）
  const seen = new Set();
  return out.filter((x) => (seen.has(x.address) ? false : (seen.add(x.address), true)));
}

function cleanDeviceName(raw) {
  const s = String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 48);
  return s || 'Android 设备';
}

function sanitizeFileName(raw) {
  let base = String(raw == null ? '' : raw).split(/[\\/]/).pop() || '';
  base = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim();
  base = base.replace(/^\.+/, '');
  if (!base) throw httpError(400, '文件名无效');
  const lower = base.toLowerCase();
  const ext = ALLOWED_EXTS.find((e) => lower.endsWith(e));
  if (!ext) throw httpError(400, '只支持分享 .mpkg 或离线网页 .zip 成品');
  // 预留 " (999)" 重名后缀空间，按 UTF-8 字节截断，避免长中文文件名写盘失败
  base = truncateFileName(base, 200);
  if (base === ext || base === `.${ext}`) throw httpError(400, '文件名无效');
  return base;
}

function encodeQr(link) {
  const q = new URLSearchParams();
  q.set('h', link.host);
  q.set('p', String(link.port));
  q.set('k', link.token);
  q.set('f', link.fingerprint);
  q.set('n', link.deviceName);
  return `wempkg-near://v1?${q.toString()}`;
}

function parseQr(raw) {
  const s = String(raw == null ? '' : raw).trim();
  const m = /^wempkg-near:\/\/v1\?([^\s]+)$/.exec(s);
  if (!m) throw httpError(400, '不是有效的附近分享二维码');
  let q;
  try {
    q = new URLSearchParams(m[1]);
  } catch {
    throw httpError(400, '二维码内容无效');
  }
  const host = String(q.get('h') || '').trim();
  const port = Number(q.get('p'));
  const token = String(q.get('k') || '').trim();
  const fingerprint = String(q.get('f') || '').trim().toLowerCase();
  const deviceName = cleanDeviceName(q.get('n'));
  if (!isPrivateIPv4(host)) throw httpError(400, '分享地址不是局域网地址');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, '分享端口无效');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw httpError(400, '分享令牌无效');
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw httpError(400, '分享证书指纹无效');
  return { host, port, token, fingerprint, deviceName, qr: s };
}

// ---------------- 配对协议与持久化身份 ----------------
// 对外二维码只用于「配对」：展示方（例如车机）展示配对码，扫码方（例如手机）发起配对。
// 新版配对时扫码方会同时携带自己的监听地址，展示方回发反向凭据，一次扫码即建立互相可发送的
// 双向配对（旧版仅建立扫码方 → 展示方的单向发送）。文件传输链接（wempkg-near://）只在配对后的
// HTTPS 控制通道里传递，不再直接给用户扫。

const STATION_PORT = 47823;
function isValidDeviceId(v) {
  return /^[A-Za-z0-9_-]{8,64}$/.test(String(v || ''));
}

function isValidPairToken(v) {
  return /^[A-Za-z0-9_-]{16,64}$/.test(String(v || ''));
}

function encodePairQr(link) {
  const q = new URLSearchParams();
  q.set('d', link.deviceId);
  q.set('h', link.host);
  q.set('p', String(link.port));
  q.set('k', link.pairToken);
  q.set('f', link.fingerprint);
  q.set('n', link.deviceName);
  return `wempkg-pair://v1?${q.toString()}`;
}

function parsePairQr(raw) {
  const s = String(raw == null ? '' : raw).trim();
  const m = /^wempkg-pair:\/\/v1\?([^\s]+)$/.exec(s);
  if (!m) {
    if (/^wempkg-near:\/\//.test(s)) throw httpError(400, '这是旧版直传二维码，请更新两端后使用配对二维码');
    throw httpError(400, '不是有效的附近设备配对二维码');
  }
  let q;
  try {
    q = new URLSearchParams(m[1]);
  } catch {
    throw httpError(400, '二维码内容无效');
  }
  const deviceId = String(q.get('d') || '').trim();
  const host = String(q.get('h') || '').trim();
  const port = Number(q.get('p'));
  const pairToken = String(q.get('k') || '').trim();
  const fingerprint = String(q.get('f') || '').trim().toLowerCase();
  const deviceName = cleanDeviceName(q.get('n'));
  if (!isValidDeviceId(deviceId)) throw httpError(400, '配对设备标识无效');
  if (!isPrivateIPv4(host)) throw httpError(400, '配对地址不是局域网地址');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, '配对端口无效');
  if (!isValidPairToken(pairToken)) throw httpError(400, '配对码无效');
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw httpError(400, '配对证书指纹无效');
  return { deviceId, host, port, pairToken, fingerprint, deviceName, qr: s };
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

/** 校验并规整扫码方在配对请求里携带的自身监听信息（用于建立反向发送）。 */
function normalizeListenInfo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const host = String(raw.host || '').trim();
  const port = Number(raw.port);
  const fingerprint = String(raw.fingerprint || '').trim().toLowerCase();
  if (!isPrivateIPv4(host)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) return null;
  return { host, port, fingerprint };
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

/** 当前接收任务仍可能续传的断点文件名（含失败待重试），清理孤儿残留时必须保留。 */
function activePartNames() {
  const t = receiverTask;
  if (!t || !Array.isArray(t.files)) return [];
  const out = [];
  for (const f of t.files) {
    if (!f || !f.sha256) continue;
    if (f.status === 'done' || f.status === 'skipped') continue;
    out.push(path.basename(partPathFor(f.sha256)));
  }
  return out;
}

// ---------------- 发送端 ----------------

/**
 * @typedef {Object} SenderSession
 * @property {string} id
 * @property {string} host
 * @property {number} port
 * @property {string} token
 * @property {string} fingerprint
 * @property {string} qr
 * @property {string} deviceName
 * @property {Array<{id:string,name:string,size:number,sha256:string,ext:string,full:string}>} files
 * @property {import('https').Server} server
 * @property {number} createdAt
 * @property {number} expiresAt
 * @property {number} lastActivity
 * @property {NodeJS.Timeout|null} timer
 * @property {Map<number, any>} activeStreams
 * @property {Array<any>} slotQueue
 * @property {Array<any>} recentCompleted
 * @property {number} nextStreamId
 * @property {boolean} stopping
 */

/** @type {SenderSession|null} */
let senderSession = null;

function senderSnapshot() {
  const s = senderSession;
  if (!s) return { ok: true, active: false, session: null };
  return {
    ok: true,
    active: true,
    session: {
      id: s.id,
      host: s.host,
      port: s.port,
      fingerprint: s.fingerprint,
      qr: s.qr,
      deviceName: s.deviceName,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      idleTimeoutMs: SESSION_IDLE_MS,
      target: s.target ? { id: s.target.id, name: s.target.name } : null,
      maxConcurrent: MAX_STREAMS,
      files: s.files.map((f) => ({ id: f.id, name: f.name, size: f.size, sha256: f.sha256, ext: f.ext })),
      activeStreams: s.activeStreams.size,
      queued: s.slotQueue.length,
      completed: s.recentCompleted.length,
      transfers: [...s.activeStreams.values()].map((a) => ({
        ip: a.ip, fileId: a.fileId, name: a.name, done: a.done, total: a.total, startedAt: a.startedAt,
      })),
      recent: s.recentCompleted.slice(-5).map((x) => Object.assign({}, x)),
    },
  };
}

function isSending() {
  return !!senderSession;
}

function sendShareJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
    'Connection': 'close',
  });
  res.end(body);
}

function touchSession(s) {
  s.lastActivity = Date.now();
}

function denyQueued(s, err) {
  while (s.slotQueue.length) {
    const q = s.slotQueue.shift();
    clearTimeout(q.timer);
    q.reject(err);
  }
}

function acquireSlot(s) {
  if (s.stopping) return Promise.reject(httpError(503, '分享会话已结束'));
  if (s.activeStreams.size + (s.reservedSlots || 0) < MAX_STREAMS) {
    s.reservedSlots = (s.reservedSlots || 0) + 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = s.slotQueue.findIndex((q) => q.timer === timer);
      if (idx >= 0) s.slotQueue.splice(idx, 1);
      reject(httpError(429, '发送端正在被其他设备下载，请稍后重试'));
    }, SLOT_WAIT_MS);
    if (timer.unref) timer.unref();
    s.slotQueue.push({ resolve, reject, timer });
  });
}

function releaseSlot(s, refundReservation) {
  if (!s) return;
  if (refundReservation) s.reservedSlots = Math.max(0, (s.reservedSlots || 0) - 1);
  if (s.stopping) return;
  while (s.slotQueue.length && s.activeStreams.size + (s.reservedSlots || 0) < MAX_STREAMS) {
    const q = s.slotQueue.shift();
    clearTimeout(q.timer);
    s.reservedSlots = (s.reservedSlots || 0) + 1;
    q.resolve();
  }
}

function startSessionExpiryTimer(s) {
  if (s.timer) clearInterval(s.timer);
  s.timer = setInterval(() => {
    if (senderSession !== s) return;
    const now = Date.now();
    if (now > s.expiresAt) {
      stopSender('分享会话已超时');
      return;
    }
    if (s.activeStreams.size === 0 && now - s.lastActivity > SESSION_IDLE_MS) {
      stopSender('分享会话空闲超时');
    }
  }, 5000);
  if (s.timer.unref) s.timer.unref();
}

function recordSendHistory(s, stateOverride) {
  if (!s || s.historyRecorded) return;
  touchNearActivity();
  s.historyRecorded = true;
  const doneById = new Map();
  for (const r of s.recentCompleted || []) {
    const key = r.fileId || r.name;
    const cur = doneById.get(key);
    if (!cur || (r.bytes || 0) >= (cur.bytes || 0)) doneById.set(key, r);
  }
  const files = s.files.map((f) => {
    const hit = doneById.get(f.id);
    return {
      name: f.name,
      size: f.size,
      status: hit ? 'done' : (stateOverride === 'cancelled' ? 'cancelled' : 'pending'),
      savedName: '',
    };
  });
  const totalBytes = s.files.reduce((n, f) => n + f.size, 0);
  const doneBytes = [...doneById.values()].reduce((n, r) => n + Math.min(r.bytes || 0, r.total || 0), 0);
  recordHistory({
    direction: 'send',
    peerName: (s.target && s.target.name) || '已配对设备',
    peerId: (s.target && s.target.id) || '',
    state: stateOverride || (totalBytes > 0 && doneBytes >= totalBytes ? 'done' : 'cancelled'),
    startedAt: s.createdAt || Date.now(),
    finishedAt: Date.now(),
    totalBytes,
    doneBytes,
    files,
    error: '',
  });
}

function recordSendAck(s, body) {
  if (!s || s.historyRecorded) return;
  s.historyRecorded = true;
  const ackFiles = Array.isArray(body && body.files) ? body.files : [];
  const byId = new Map();
  const byName = new Map();
  for (const f of ackFiles) {
    if (!f || typeof f !== 'object') continue;
    if (typeof f.id === 'string') byId.set(f.id, f);
    if (typeof f.name === 'string') byName.set(f.name, f);
  }
  const files = s.files.map((f) => {
    const a = byId.get(f.id) || byName.get(f.name);
    const raw = a ? String(a.status || '') : '';
    const status = raw === 'done' || raw === 'skipped' || raw === 'failed' ? raw : 'done';
    return {
      name: f.name,
      size: f.size,
      status,
      savedName: a && a.savedName ? String(a.savedName) : '',
    };
  });
  const failed = files.filter((f) => f.status === 'failed').length;
  const state = body.state === 'cancelled' ? 'cancelled' : (files.length && failed === files.length ? 'failed' : 'done');
  const totalBytes = files.reduce((n, f) => n + f.size, 0);
  const doneBytes = files.reduce((n, f) => n + ((f.status === 'done' || f.status === 'skipped') ? f.size : 0), 0);
  recordHistory({
    direction: 'send',
    peerName: (s.target && s.target.name) || '已配对设备',
    peerId: (s.target && s.target.id) || '',
    state,
    startedAt: s.createdAt || Date.now(),
    finishedAt: Date.now(),
    totalBytes,
    doneBytes,
    files,
    error: '',
  });
}

function stopSender(reason, historyState) {
  const s = senderSession;
  if (!s) return { ok: true, active: false, session: null };
  // 内部重建监听会话（如自动发现切换到另一网段）时静默替换，不生成额外的取消记录。
  if (historyState !== 'silent') recordSendHistory(s, historyState === 'failed' ? 'failed' : 'cancelled');
  s.stopping = true;
  if (s.timer) { clearInterval(s.timer); s.timer = null; }
  denyQueued(s, httpError(503, '分享会话已结束'));
  for (const a of s.activeStreams.values()) {
    try { a.res.destroy(); } catch { /* ignore */ }
  }
  s.activeStreams.clear();
  s.reservedSlots = 0;
  try {
    s.server.close();
    if (typeof s.server.closeAllConnections === 'function') s.server.closeAllConnections();
  } catch { /* ignore */ }
  senderSession = null;
  touchNearActivity();
  if (reason) console.log(`  📡 附近分享已停止：${reason}`);
  return { ok: true, active: false, session: null };
}

/**
 * 创建分享会话并监听局域网 HTTPS。
 * 与删除成品、接收落盘共用 outputlock 的进程内锁，避免检查活跃分享后到真正 unlink 之间会话抢跑。
 * @param {{names:string[], deviceName?:string, host?:string, now?:number, port?:number}} opts
 */
async function createSession(opts) {
  return runWithOutputLock(() => createSessionInner(opts));
}

async function createSessionInner(opts) {
  const names = Array.isArray(opts && opts.names) ? opts.names : [];
  if (!names.length) throw httpError(400, '请选择要分享的成品');
  if (names.length > MAX_FILES) throw httpError(400, `一次最多分享 ${MAX_FILES} 个文件`);
  const uniq = [];
  for (const raw of names) {
    const s = String(raw == null ? '' : raw);
    if (!uniq.includes(s)) uniq.push(s);
  }
  if (!uniq.length) throw httpError(400, '请选择要分享的成品');
  const resolved = uniq.map((n) => resolveOutputFile(n));
  let total = 0;
  const files = [];
  for (let i = 0; i < resolved.length; i++) {
    const r = resolved[i];
    if (r.stat.size > MAX_FILE_BYTES) throw httpError(400, `文件过大，无法分享：${r.name}`);
    total += r.stat.size;
    if (total > MAX_TOTAL_BYTES) throw httpError(400, '所选文件总大小超出上限');
    const sha256 = await sha256Cached(r.name, r.full, r.stat);
    files.push({
      id: `f${i}`,
      name: r.name,
      size: r.stat.size,
      sha256,
      ext: ALLOWED_EXTS.find((e) => r.name.toLowerCase().endsWith(e)) || '',
      full: r.full,
    });
  }

  let host = String(opts && opts.host || '').trim();
  if (host) {
    if (!isPrivateIPv4(host)) throw httpError(400, '指定的局域网地址无效');
  } else {
    const list = listLanAddresses();
    if (!list.length) throw httpError(400, '没有找到局域网地址，请先连接 Wi-Fi 或开启热点');
    host = list[0].address;
  }

  // 新会话覆盖旧会话；内部自动发现重建会话时传 replaceSilent，避免留下虚假的取消历史记录。
  if (senderSession) {
    const silent = !!(opts && opts.replaceSilent);
    stopSender(silent ? '' : '开始新的分享会话', silent ? 'silent' : undefined);
  }
  const cert = createSelfSignedCert({ host, now: Date.now() });
  const token = crypto.randomBytes(16).toString('base64url');
  const deviceName = cleanDeviceName(opts && opts.deviceName);

  const session = {
    id: crypto.randomUUID(),
    host,
    port: 0,
    token,
    fingerprint: cert.fingerprint,
    qr: '',
    deviceName,
    files,
    server: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + SESSION_MAX_MS,
    lastActivity: Date.now(),
    timer: null,
    activeStreams: new Map(),
    slotQueue: [],
    recentCompleted: [],
    nextStreamId: 1,
    reservedSlots: 0,
    stopping: false,
    // 内部字段
    _cert: cert,
  };

  const server = https.createServer({ key: cert.keyPem, cert: cert.certPem, minVersion: 'TLSv1.2' }, (req, res) => {
    handleShareRequest(session, req, res);
  });
  session.server = server;
  server.on('tlsClientError', () => { /* 扫描到旧二维码/错误客户端，忽略 */ });

  await new Promise((resolve, reject) => {
    server.once('error', (e) => {
      const msg = e && e.code === 'EADDRNOTAVAIL'
        ? `无法监听局域网地址 ${host}，请检查 Wi-Fi/热点连接`
        : `分享服务启动失败：${e && e.message ? e.message : e}`;
      reject(httpError(500, msg));
    });
    const listenPort = Number.isInteger(opts && opts.port) ? Number(opts.port) : 0;
    server.listen(listenPort, host, () => resolve());
  });
  const addr = server.address();
  session.port = addr && typeof addr === 'object' ? addr.port : 0;
  session.qr = encodeQr({ host, port: session.port, token, fingerprint: cert.fingerprint, deviceName });
  senderSession = session;
  touchNearActivity();
  startSessionExpiryTimer(session);
  return senderSnapshot();
}

/** 处理来自局域网接收端的 HTTPS 请求 */
function handleShareRequest(s, req, res) {
  touchSession(s);
  const fail = (code, msg) => sendShareJson(res, code, { error: msg });
  try {
    if (s.stopping || senderSession !== s) return fail(503, '分享会话已结束');
    const expectedHost = `${s.host}:${s.port}`;
    if (String(req.headers.host || '').toLowerCase() !== expectedHost.toLowerCase()) return fail(403, 'Host 无效');
    const gotToken = String(req.headers['x-wempkg-share'] || '').trim();
    if (!safeEqualText(gotToken, s.token)) return fail(401, '分享令牌无效');
    let u;
    try { u = new URL(req.url, `https://${s.host}:${s.port}`); } catch { return fail(400, 'Bad Request'); }
    if (req.method === 'POST') {
      if (u.pathname !== '/v1/ack') return fail(405, 'Method Not Allowed');
      readReqJson(req, 256 * 1024).then((body) => {
        if (s.stopping || senderSession !== s) return fail(503, '分享会话已结束');
        if (!body || body.v !== 1 || (body.state !== 'done' && body.state !== 'cancelled' && body.state !== 'failed')) {
          return fail(400, '确认信息无效');
        }
        recordSendAck(s, body);
        sendShareJson(res, 200, { ok: true });
        setImmediate(() => {
          if (senderSession === s) stopSender('接收端已完成接收');
        });
      }).catch((e) => {
        const code = e && e.statusCode ? e.statusCode : 400;
        fail(code, e && e.message ? e.message : '请求无效');
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405, 'Method Not Allowed');
    if (u.pathname === '/v1/manifest') {
      const obj = {
        v: 1,
        deviceName: s.deviceName,
        maxStreams: MAX_STREAMS,
        expiresAt: s.expiresAt,
        files: s.files.map((f) => ({ id: f.id, name: f.name, size: f.size, sha256: f.sha256, ext: f.ext })),
      };
      const body = JSON.stringify(obj);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': 'no-store',
        'Connection': 'close',
      });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    const fm = /^\/v1\/file\/(f\d+)$/.exec(u.pathname);
    if (!fm) return fail(404, 'Not Found');
    const file = s.files.find((f) => f.id === fm[1]);
    if (!file) return fail(404, '文件不存在');
    let st;
    try { st = fs.statSync(file.full); } catch { return fail(404, '文件已被移除'); }
    if (!st.isFile()) return fail(404, '文件已被移除');
    acquireSlot(s).then(() => {
      if (s.stopping || senderSession !== s) {
        releaseSlot(s, true);
        return fail(503, '分享会话已结束');
      }
      const streamId = s.nextStreamId++;
      const ip = normalizeRemoteIp(req.socket && req.socket.remoteAddress);
      const entry = {
        id: streamId,
        ip,
        fileId: file.id,
        name: file.name,
        done: 0,
        total: st.size,
        startedAt: Date.now(),
        res,
      };
      s.activeStreams.set(streamId, entry);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        s.activeStreams.delete(streamId);
        s.recentCompleted.push({
          ip: entry.ip, fileId: entry.fileId, name: entry.name, bytes: entry.done, total: entry.total, finishedAt: Date.now(),
        });
        if (s.recentCompleted.length > 30) s.recentCompleted.shift();
        touchSession(s);
        releaseSlot(s, true);
      };
      res.once('finish', release);
      res.once('close', release);
      try {
        sendFile(req, res, file.full, { onBytes: (n) => { entry.done = n; } });
      } catch (e) {
        entry.error = e && e.message;
        try { res.destroy(); } catch { /* ignore */ }
        release();
      }
    }).catch((e) => {
      const code = e && e.statusCode ? e.statusCode : 500;
      fail(code, e && e.message ? e.message : '发送端繁忙');
    });
  } catch (e) {
    fail(500, e && e.message ? e.message : '分享服务异常');
  }
}

function safeEqualText(a, b) {
  return guard.safeEqual(String(a || ''), String(b || ''));
}

function normalizeRemoteIp(addr) {
  const s = String(addr || '');
  return s.startsWith('::ffff:') ? s.slice(7) : s;
}

/**
 * 若远端地址与某个本机受管局域网接口处于同一子网，返回该远端 IPv4；否则返回空串。
 * 用于把「实际连上来的来源地址」当作对端一定可达的地址，修复多网卡/热点场景下的单向不可达。
 * @param {string} remoteAddr
 * @returns {string}
 */
function reachablePeerAddress(remoteAddr, interfaces) {
  const ip = normalizeRemoteIp(remoteAddr);
  if (!isPrivateIPv4(ip)) return '';
  try { return discovery.localAddressForPeer(ip, interfaces) ? ip : ''; } catch { return ''; }
}

/**
 * 选择根据对端地址可达的本机监听地址：优先与对端同网段的本机接口，找不到时回退默认地址。
 * @param {string} peerHost
 * @param {string} fallback
 * @param {any} [interfaces]
 * @returns {string}
 */
function preferredListenHost(peerHost, fallback, interfaces) {
  let host = '';
  try { host = discovery.localAddressForPeer(peerHost, interfaces); } catch { host = ''; }
  return host || String(fallback || '').trim();
}

// ---------------- 配对服务（待接收端）与发送到已配对设备 ----------------

function readReqJson(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    const chunks = [];
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += b.length;
      if (size > maxBytes) {
        done(reject, httpError(413, '请求体过大'));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(b);
    });
    req.on('end', () => {
      if (!chunks.length) return done(resolve, {});
      try {
        done(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        done(reject, httpError(400, '请求体不是有效 JSON'));
      }
    });
    req.on('error', (e) => done(reject, httpError(400, e && e.message ? e.message : '请求读取失败')));
    req.on('aborted', () => done(reject, httpError(400, '请求已中断')));
  });
}

async function pinnedJsonRequest(link, pathName, headers, bodyObj, timeoutMs) {
  const bodyText = JSON.stringify(bodyObj);
  const resp = await pinnedRequest({
    host: link.host,
    port: link.port,
    path: pathName,
    method: 'POST',
    headers: Object.assign({
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(bodyText)),
    }, headers || {}),
    body: bodyText,
    fingerprint: link.fingerprint,
    timeoutMs: timeoutMs || 15000,
  });
  let data = null;
  try {
    data = await readJsonBody(resp, 256 * 1024, timeoutMs || 15000);
  } catch (e) {
    if (resp.statusCode >= 200 && resp.statusCode < 300) throw httpError(502, `对方返回内容无效：${e && e.message ? e.message : e}`);
  }
  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    const msg = data && data.error ? String(data.error) : `对方返回 HTTP ${resp.statusCode}`;
    const code = resp.statusCode === 401 || resp.statusCode === 403 ? 403 : (resp.statusCode >= 500 ? 502 : resp.statusCode);
    throw httpError(code, msg);
  }
  if (!data || typeof data !== 'object') throw httpError(502, '对方返回内容无效');
  return data;
}

/** @type {any|null} */
let station = null;
/** 打开配对页/轮询二维码状态时刷新；仅在这段时间内临时保活并持 MulticastLock 收发现广播。 */
const PAIRING_UI_TTL_MS = 15 * 1000;
let pairingUiUntil = 0;

function markPairingUi() {
  if (station) pairingUiUntil = Date.now() + PAIRING_UI_TTL_MS;
}
/** 最近的 /v1/send 请求（按 senderId:requestId 幂等），防止自动发现重试导致重复接收。 */
const SEND_REQUEST_TTL_MS = 10 * 60 * 1000;
const SEND_REQUEST_MAX = 64;
const recentSendRequests = new Map();

function pruneRecentSendRequests(now) {
  for (const [k, v] of recentSendRequests) {
    if (!v.pending && v.expiresAt <= now) recentSendRequests.delete(k);
  }
  while (recentSendRequests.size >= SEND_REQUEST_MAX) {
    const first = recentSendRequests.keys().next().value;
    if (first == null) break;
    recentSendRequests.delete(first);
  }
}

function rotatePairToken(s) {
  s.pairToken = crypto.randomBytes(24).toString('base64url');
  s.pairExpiresAt = Date.now() + PAIR_TOKEN_TTL_MS;
  s.qr = encodePairQr({
    deviceId: s.deviceId,
    host: s.host,
    port: s.port,
    pairToken: s.pairToken,
    fingerprint: s.fingerprint,
    deviceName: s.deviceName,
  });
}

/** 当前首选局域网地址失效（换 Wi-Fi / 热点 / DHCP 重分配）时刷新展示地址与二维码，不轮换 token。 */
function refreshStationHost(s) {
  const list = listLanAddresses();
  if (!list.length) return false;
  if (list.some((x) => x.address === s.host)) return false;
  const next = list[0].address;
  if (!next || next === s.host) return false;
  s.host = next;
  if (s.pairToken) {
    s.qr = encodePairQr({
      deviceId: s.deviceId,
      host: s.host,
      port: s.port,
      pairToken: s.pairToken,
      fingerprint: s.fingerprint,
      deviceName: s.deviceName,
    });
  }
  return true;
}

function stationSnapshot(opts) {
  const s = station;
  if (!s) {
    pairingUiUntil = 0;
    return { ok: true, active: false, station: null };
  }
  if (opts && opts.ui) markPairingUi();
  refreshStationHost(s);
  // 过期二维码不再有效：轮换出新的 token/QR，下一次拉取状态时界面自动刷新
  if (!s.pairExpiresAt || Date.now() >= s.pairExpiresAt) rotatePairToken(s);
  return {
    ok: true,
    active: true,
    station: {
      deviceId: s.deviceId,
      deviceName: s.deviceName,
      host: s.host,
      port: s.port,
      fingerprint: s.fingerprint,
      qr: s.qr,
      pairExpiresAt: s.pairExpiresAt,
      createdAt: s.createdAt,
      paired: loadTrusted().map((d) => ({ id: d.id, name: d.name, pairedAt: d.pairedAt })),
    },
  };
}

function isStationActive() {
  return !!station;
}

function stopStation(reason) {
  const s = station;
  if (!s) return { ok: true, active: false, station: null };
  station = null;
  try {
    if (s.discovery) s.discovery.close().catch(() => {});
  } catch { /* ignore */ }
  s.discovery = null;
  pairingUiUntil = 0;
  try {
    s.server.close();
    if (typeof s.server.closeAllConnections === 'function') s.server.closeAllConnections();
  } catch { /* ignore */ }
  if (reason) console.log(`  📡 配对服务已停止：${reason}`);
  return { ok: true, active: false, station: null };
}

/** 应答经过 HMAC 校验的局域网发现探测；返回原始 JSON 文本或 null。 */
function discoveryReplyForProbe(probe) {
  const s = station;
  if (!s || !probe || probe.to !== s.deviceId) return null;
  let key = '';
  if (probe.mode === 'pair') {
    if (!s.pairExpiresAt || Date.now() >= s.pairExpiresAt) return null;
    key = discovery.discoveryKeyFor(s.pairToken);
  } else {
    key = trustedDiscoveryKey(probe.from);
  }
  if (!key || !discovery.verifyProbe(probe, key)) return null;
  return discovery.encodeReply({
    nonce: probe.nonce,
    id: s.deviceId,
    port: s.port,
    fp: s.fingerprint,
    key,
  });
}

async function startStationResponder(state, opts) {
  const port = opts && Number.isInteger(opts.discoveryPort) && opts.discoveryPort >= 0 && opts.discoveryPort <= 65535
    ? Number(opts.discoveryPort)
    : discovery.DISCOVERY_PORT;
  try {
    const responder = await discovery.startResponder({
      port,
      getReply: discoveryReplyForProbe,
      log: (msg) => console.log(`  📡 ${msg}`),
    });
    state.discovery = responder;
    state.discoveryPort = responder.port;
  } catch (e) {
    state.discovery = null;
    console.log(`  📡 局域网自动发现暂不可用：${e && e.message ? e.message : e}`);
  }
}

/**
 * 启动配对服务并展示配对二维码。HTTPS 与 UDP 发现都绑定所有局域网接口，
 * 换 Wi-Fi / 热点或 IP 变化后无需重启服务；二维码里的 host 仅作为当前首选展示地址。
 * @param {{deviceName?:string, host?:string, port?:number, discoveryPort?:number, ui?:boolean}} opts
 */
async function startStation(opts) {
  ensureDirs();
  const identity = loadOrCreateIdentity();
  const uiActive = !!(opts && opts.ui);
  const explicitName = opts && typeof opts.deviceName === 'string' && opts.deviceName.trim()
    ? cleanDeviceName(opts.deviceName)
    : '';
  if (station) {
    if (explicitName && station.deviceName !== explicitName) {
      station.deviceName = explicitName;
    }
    if (explicitName && identity.deviceName !== explicitName) {
      identity.deviceName = explicitName;
      saveIdentity(identity);
    }
    refreshStationHost(station);
    // 每次重新打开配对页都换一枚新 pairing token，旧截图/旧二维码立即失效
    rotatePairToken(station);
    if (uiActive) markPairingUi();
    return stationSnapshot();
  }
  const host = String(opts && opts.host || '').trim() || (() => {
    const list = listLanAddresses();
    if (!list.length) throw httpError(400, '没有找到局域网地址，请先连接 Wi-Fi 或开启热点');
    return list[0].address;
  })();
  if (!isPrivateIPv4(host)) throw httpError(400, '指定的局域网地址无效');
  const deviceName = explicitName || cleanDeviceName(identity.deviceName);
  if (identity.deviceName !== deviceName) {
    identity.deviceName = deviceName;
    saveIdentity(identity);
  }
  const explicitPort = opts && Number.isInteger(opts.port);
  const desiredPort = explicitPort ? Number(opts.port) : STATION_PORT;
  if (!Number.isInteger(desiredPort) || desiredPort < 0 || desiredPort > 65535) throw httpError(400, '配对端口无效');

  const state = {
    deviceId: identity.deviceId,
    deviceName,
    host,
    port: 0,
    fingerprint: identity.fingerprint,
    pairToken: '',
    pairExpiresAt: 0,
    qr: '',
    createdAt: Date.now(),
    identity,
    server: null,
    discovery: null,
    discoveryPort: 0,
  };
  const makeServer = () => https.createServer({
    key: identity.keyPem,
    cert: identity.certPem,
    minVersion: 'TLSv1.2',
  }, (req, res) => handleStationRequest(state, req, res));
  const listenOnce = (srv, p) => new Promise((resolve, reject) => {
    const onErr = (e) => { srv.removeListener('listening', onOk); reject(e); };
    const onOk = () => { srv.removeListener('error', onErr); resolve(); };
    srv.once('error', onErr);
    srv.once('listening', onOk);
    // 绑定所有接口：DHCP 换 IP / 切换 Wi-Fi 或热点后仍可被已配对设备连上；
    // 请求入口再按当前局域网地址白名单 + Host 头校验，不向蜂窝 / VPN 等接口暴露。
    srv.listen(p, '0.0.0.0');
  });

  let srv = makeServer();
  try {
    await listenOnce(srv, desiredPort);
  } catch (e) {
    if (!explicitPort && e && e.code === 'EADDRINUSE') {
      try { srv.close(); } catch { /* ignore */ }
      srv = makeServer();
      try {
        await listenOnce(srv, 0);
      } catch (e2) {
        const msg = `配对服务启动失败：${e2 && e2.message ? e2.message : e2}`;
        throw httpError(500, msg);
      }
    } else {
      const msg = `配对服务启动失败：${e && e.message ? e.message : e}`;
      throw httpError(500, msg);
    }
  }
  srv.on('tlsClientError', () => { /* 未配对客户端探测，忽略 */ });
  const addr = srv.address();
  state.server = srv;
  state.port = addr && typeof addr === 'object' ? addr.port : 0;
  pairingUiUntil = 0;
  station = state;
  rotatePairToken(state);
  await startStationResponder(state, opts);
  if (uiActive) markPairingUi();
  return stationSnapshot();
}

function handleStationRequest(s, req, res) {
  const fail = (code, msg) => sendShareJson(res, code, { error: msg });
  try {
    if (station !== s) return fail(503, '配对服务已结束');
    // 服务绑定 0.0.0.0 后可被任意本机局域网 IP 访问：只接受当前 Wi-Fi/热点/有线网卡地址，
    // Host 必须等于本次连接实际命中的本机 IP + 监听端口，避免 DNS rebinding / 蜂窝侧暴露。
    const localAddr = String((req.socket && req.socket.localAddress) || '').replace(/^::ffff:/i, '');
    const peerLanIp = reachablePeerAddress(req.socket && req.socket.remoteAddress);
    const allowedLocal = isPrivateIPv4(localAddr) && listLanAddresses().some((x) => x.address === localAddr);
    const expectedHost = `${localAddr}:${s.port}`;
    if (!allowedLocal || String(req.headers.host || '').trim().toLowerCase() !== expectedHost.toLowerCase()) {
      return fail(403, 'Host 无效');
    }
    let u;
    try { u = new URL(req.url, `https://${localAddr}:${s.port}`); } catch { return fail(400, 'Bad Request'); }
    if (u.pathname === '/v1/ping') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405, 'Method Not Allowed');
      const body = JSON.stringify({ ok: true, v: 1, device: { id: s.deviceId, name: s.deviceName } });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': 'no-store',
        'Connection': 'close',
      });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if (u.pathname !== '/v1/pair' && u.pathname !== '/v1/send' && u.pathname !== '/v1/unpair') return fail(404, 'Not Found');
    if (req.method !== 'POST') return fail(405, 'Method Not Allowed');
    const pairRoute = u.pathname === '/v1/pair';
    const unpairRoute = u.pathname === '/v1/unpair';
    readReqJson(req, 256 * 1024).then((body) => {
      if (station !== s) return fail(503, '配对服务已结束');
      if (pairRoute) {
        const got = String(req.headers['x-wempkg-pairing'] || '').trim();
        if (!s.pairExpiresAt || Date.now() >= s.pairExpiresAt || !guard.safeEqual(got, s.pairToken)) {
          return fail(401, '配对码无效或已过期');
        }
        const dev = body && body.device;
        if (!body || body.v !== 1 || !dev || !isValidDeviceId(dev.id)) return fail(400, '配对信息无效');
        const devId = String(dev.id);
        const name = cleanDeviceName(dev.name);
        let listen = null;
        if (body.listen != null) {
          listen = normalizeListenInfo(body.listen);
          if (!listen) return fail(400, '配对地址信息无效');
        }
        const token = crypto.randomBytes(24).toString('base64url');
        addTrusted({ id: devId, name }, token);
        // 扫码方同时提供了自身监听信息时，直接为其生成反向发送凭据并保存为目标：
        // 一次扫码即可双向发送，无需展示方（如车机）再扫码。同一设备自配对不建立反向目标。
        let reverse = null;
        if (listen && devId !== s.deviceId) {
          const reverseToken = crypto.randomBytes(24).toString('base64url');
          upsertTarget({
            id: devId,
            name,
            // 以配对请求的真实来源地址为准：扫码方可能同时开着 Wi-Fi 与热点，
            // 自报的 listen.host 不一定是能从这里访问到的那个网段，而来源地址一定可达。
            host: peerLanIp || listen.host,
            port: listen.port,
            fingerprint: listen.fingerprint,
            token: reverseToken,
            pairedAt: Date.now(),
            lastUsedAt: 0,
          });
          reverse = { token: reverseToken };
        }
        // 配对码一次性：成功配对后立即轮换，界面下次拉取状态时展示新二维码
        rotatePairToken(s);
        return sendShareJson(res, 200, {
          ok: true,
          v: 1,
          device: { id: s.deviceId, name: s.deviceName },
          token,
          reverse,
        });
      }
      const got = String(req.headers['x-wempkg-pair'] || '').trim();
      if (unpairRoute) {
        const dev = body && body.device;
        if (!body || body.v !== 1 || !dev || !isValidDeviceId(dev.id) || !checkTrusted(String(dev.id), got)) {
          return fail(401, '配对已失效，请重新配对');
        }
        const devId = String(dev.id);
        // 解除配对是双向的：同时撤销对方发往本机的凭据，以及本机发往对方的目标。
        deleteTrusted(devId);
        deleteTarget(devId);
        return sendShareJson(res, 200, { ok: true, v: 1, removed: devId });
      }
      const sender = body && body.sender;
      const senderId = sender && isValidDeviceId(sender.id) ? String(sender.id) : '';
      if (!body || body.v !== 1 || !sender || !senderId || !checkTrusted(senderId, got)) {
        return fail(401, '配对已失效，请重新配对');
      }
      // 旧版 trusted 记录在首次成功鉴权时补齐 discoveryKey，之后无需重新配对即可参与自动发现。
      learnTrustedDiscoveryKey(senderId, got);
      touchNearActivity();
      console.log(`  📡 收到发送请求：${cleanDeviceName(sender.name)}（来源 ${peerLanIp || normalizeRemoteIp(req.socket && req.socket.remoteAddress) || '未知'}）`);
      // 对方这次从哪个局域网地址连上来，哪个地址就一定可达；用最近一次真实来源地址自动纠正
      // 反向发送目标，修复多网卡/「Wi-Fi + 热点」场景下配对时写进来的不可达地址（无需重新配对）。
      if (peerLanIp) {
        const knownTarget = loadTargets().find((t) => t.id === senderId);
        if (knownTarget && knownTarget.host !== peerLanIp) {
          const healed = updateTargetEndpoint(senderId, peerLanIp, knownTarget.port);
          if (healed) console.log(`  📡 已自动更新已配对设备地址：${healed.name} ${knownTarget.host} -> ${peerLanIp}`);
        }
      }
      const requestId = body.requestId == null ? '' : String(body.requestId).trim();
      if (requestId && !/^[A-Za-z0-9_-]{8,64}$/.test(requestId)) return fail(400, '请求标识无效');
      const dedupeKey = requestId ? `${senderId}:${requestId}` : '';
      if (dedupeKey) {
        pruneRecentSendRequests(Date.now());
        const hit = recentSendRequests.get(dedupeKey);
        if (hit) {
          if (hit.pending && hit.promise) {
            hit.promise.then((snap) => {
              sendShareJson(res, 200, {
                ok: true, v: 1, accepted: true,
                taskId: snap && snap.task ? snap.task.id : '',
              });
            }).catch((e) => {
              const code = e && e.statusCode ? e.statusCode : 500;
              fail(code >= 400 && code < 600 ? code : 500, e && e.message ? e.message : '接收失败');
            });
          } else {
            sendShareJson(res, 200, { ok: true, v: 1, accepted: true, taskId: hit.taskId || '' });
          }
          return;
        }
      }
      const sessionQr = body.session && typeof body.session.qr === 'string' ? body.session.qr : '';
      const pending = startReceive({ qr: sessionQr });
      if (dedupeKey) {
        pruneRecentSendRequests(Date.now());
        recentSendRequests.set(dedupeKey, {
          pending: true,
          promise: pending,
          taskId: '',
          expiresAt: Date.now() + SEND_REQUEST_TTL_MS,
        });
      }
      pending.then((snap) => {
        const taskId = snap && snap.task ? snap.task.id : '';
        if (dedupeKey) {
          recentSendRequests.set(dedupeKey, {
            pending: false,
            promise: null,
            taskId,
            expiresAt: Date.now() + SEND_REQUEST_TTL_MS,
          });
        }
        sendShareJson(res, 200, {
          ok: true,
          v: 1,
          accepted: true,
          taskId,
        });
      }).catch((e) => {
        if (dedupeKey) recentSendRequests.delete(dedupeKey);
        const code = e && e.statusCode ? e.statusCode : 500;
        fail(code >= 400 && code < 600 ? code : 500, e && e.message ? e.message : '接收失败');
      });
    }).catch((e) => {
      const code = e && e.statusCode ? e.statusCode : 400;
      fail(code, e && e.message ? e.message : '请求无效');
    });
  } catch (e) {
    fail(500, e && e.message ? e.message : '配对服务异常');
  }
}

/** 通过局域网发现按 deviceId + 证书指纹找已配对设备（或配对二维码兜底）的当前地址。 */
function discoverPeerEndpoint(opts, identity, callOpts) {
  const port = callOpts && Number.isInteger(callOpts.discoveryPort) && callOpts.discoveryPort >= 1 && callOpts.discoveryPort <= 65535
    ? Number(callOpts.discoveryPort)
    : discovery.DISCOVERY_PORT;
  const timeoutMs = callOpts && Number.isFinite(Number(callOpts.discoveryTimeoutMs)) && Number(callOpts.discoveryTimeoutMs) > 0
    ? Number(callOpts.discoveryTimeoutMs)
    : discovery.DEFAULT_TIMEOUT_MS;
  return discovery.discoverDevice({
    deviceId: String(opts.id || ''),
    fingerprint: String(opts.fingerprint || ''),
    token: String(opts.token || ''),
    from: identity.deviceId,
    mode: opts.mode === 'pair' ? 'pair' : 'peer',
    port,
    timeoutMs,
    targets: callOpts && Array.isArray(callOpts.discoveryTargets) ? callOpts.discoveryTargets : undefined,
    resendMs: callOpts && Array.isArray(callOpts.discoveryResendMs) ? callOpts.discoveryResendMs : undefined,
  }).catch(() => null);
}

function localLanSummary() {
  const list = listLanAddresses();
  return list.length ? list.map((x) => `${x.iface}:${x.address}`).join(', ') : '无';
}

function mapPairError(e) {
  const msg = e && e.message ? e.message : String(e);
  if (/配对码/.test(msg)) return httpError(403, '配对码无效或已过期，请在对方设备刷新配对二维码');
  if (/指纹/.test(msg)) return httpError(502, '配对证书指纹不匹配，已拒绝连接');
  if (/timed? ?out|超时/i.test(msg)) {
    return httpError(504, '连接对方超时：请确认对方 App 在前台；手机开热点时确认对方已连上热点并刷新二维码，旧版对方需升级到 3.4.3+，并关闭 VPN/AP 隔离');
  }
  if (/ECONNREFUSED/i.test(msg)) return httpError(502, '对方 App 未运行或网络不可达，请确认对方已打开附近设备配对');
  return e && e.statusCode ? e : httpError(502, msg || '配对失败');
}

/** 扫描对方设备展示的配对二维码，加入已配对列表；新版会同时交换本机监听信息完成双向配对。 */
async function pairWithQr(qr, opts) {
  const link = parsePairQr(qr);
  const identity = loadOrCreateIdentity();
  const localName = cleanDeviceName(opts && opts.deviceName);
  // 本机配对服务需要处于监听状态，才能把反向发送地址与证书指纹交给对方；
  // 极端情况下启动失败时退化为旧版单向配对（仅本机可发给对方）。
  if (!station) {
    try { await startStation({ deviceName: localName, discoveryPort: opts && opts.discoveryPort }); } catch { /* 单向配对兜底 */ }
  }
  if (station) refreshStationHost(station);
  // 把本机监听信息告诉对方时，优先填与当前对端同网段的地址；否则在「Wi-Fi + 热点」等多网卡
  // 场景下可能把另一个网段的地址写给对方，造成扫码方 → 展示方可用、反向却超时。
  const makePairBody = (peerHost) => {
    const body = { v: 1, device: { id: identity.deviceId, name: localName } };
    if (station) {
      body.listen = {
        host: preferredListenHost(peerHost, station.host),
        port: station.port,
        fingerprint: station.fingerprint,
      };
    }
    return body;
  };
  let resolvedHost = link.host;
  let resolvedPort = link.port;
  let data;
  try {
    data = await pinnedJsonRequest({ host: link.host, port: link.port, fingerprint: link.fingerprint },
      '/v1/pair', { 'X-Wempkg-Pairing': link.pairToken }, makePairBody(link.host), 3000);
  } catch (e) {
    if (e && e.statusCode) throw mapPairError(e);
    const firstMsg = e && e.message ? e.message : String(e);
    console.log(`  📡 附近配对直连 ${link.host}:${link.port} 失败：${firstMsg}；尝试局域网自动发现（本机 ${localLanSummary()}）`);
    // 二维码是换 IP 前展示的 / 多网卡时直连地址可能过期：按二维码里的设备 ID + 证书指纹发现一次
    const found = await discoverPeerEndpoint({
      id: link.deviceId,
      fingerprint: link.fingerprint,
      token: link.pairToken,
      mode: 'pair',
    }, identity, opts);
    if (!found) {
      console.log(`  ⚠ 附近配对自动发现未收到对方应答（本机 ${localLanSummary()}）`);
      throw mapPairError(e);
    }
    console.log(`  📡 附近配对自动发现新地址：${found.host}:${found.port}`);
    try {
      // 发现应答已通过 HMAC 认证；即使地址相同也重试一次，覆盖首次请求偶发超时
      data = await pinnedJsonRequest({ host: found.host, port: found.port, fingerprint: link.fingerprint },
        '/v1/pair', { 'X-Wempkg-Pairing': link.pairToken }, makePairBody(found.host), 8000);
      resolvedHost = found.host;
      resolvedPort = found.port;
    } catch (e2) {
      throw mapPairError(e2);
    }
  }
  if (!data || data.ok !== true || data.v !== 1 || !data.device
    || String(data.device.id) !== link.deviceId || !isValidPairToken(data.token)) {
    throw httpError(502, '对方返回的配对信息无效');
  }
  const peerName = cleanDeviceName(data.device.name || link.deviceName);
  const rec = upsertTarget({
    id: link.deviceId,
    name: peerName,
    host: resolvedHost,
    port: resolvedPort,
    fingerprint: link.fingerprint,
    token: String(data.token),
    pairedAt: Date.now(),
    lastUsedAt: 0,
  });
  // 对方回发了反向发送凭据：本机信任该设备发来的文件，实现一次扫码双向互发。
  // 旧版对方不回发 reverse 时清掉可能残留的旧反向信任，避免保留无效授权。
  let bidirectional = false;
  if (link.deviceId !== identity.deviceId) {
    if (data.reverse && isValidPairToken(data.reverse.token)) {
      addTrusted({ id: link.deviceId, name: peerName }, String(data.reverse.token));
      bidirectional = true;
    } else {
      deleteTrusted(link.deviceId);
    }
  }
  return { ok: true, device: publicPairedDevice(rec), bidirectional };
}

function listPaired() {
  return loadTargets()
    .map(publicPairedDevice)
    .sort((a, b) => Math.max(b.lastUsedAt || 0, b.pairedAt || 0) - Math.max(a.lastUsedAt || 0, a.pairedAt || 0));
}

async function revokeTarget(target) {
  if (!target) return;
  try {
    const identity = loadOrCreateIdentity();
    await pinnedJsonRequest(target, '/v1/unpair', { 'X-Wempkg-Pair': target.token }, {
      v: 1,
      device: { id: identity.deviceId },
    }, 1500);
  } catch { /* 对方离线时仍允许本机移除，避免卡住界面 */ }
}

async function removePaired(id) {
  const want = String(id || '').trim();
  const target = deleteTarget(want);
  if (!target) throw httpError(404, '已配对设备不存在');
  // 双向配对时本机也持有对方的反向信任，解除配对必须一起清掉；
  // 再通知对方移除本机凭据与目标，任一端断开后两端列表同步消失。
  deleteTrusted(want);
  await revokeTarget(target);
  return { ok: true, removed: want };
}

/** 待接收端主动断开某个已授权发送端（兼容旧版单向配对；若存在反向目标一并解除）。 */
async function unpairTrusted(id) {
  const want = String(id || '').trim();
  const hadTrusted = deleteTrusted(want);
  const target = deleteTarget(want);
  if (!hadTrusted && !target) throw httpError(404, '已配对的发送端不存在');
  if (target) await revokeTarget(target);
  return { ok: true, removed: want };
}

/** 启动临时文件服务并通知已配对设备来拉取（配对后发送入口）。 */
async function sendToPaired(opts) {
  const deviceId = String(opts && opts.deviceId || '').trim();
  const target = loadTargets().find((t) => t.id === deviceId);
  if (!target) throw httpError(404, '请先完成设备配对');
  const names = Array.isArray(opts && opts.names) ? opts.names : [];
  // 临时文件服务对外公布的地址要落在与目标设备同一网段：发送端同时有 Wi-Fi/热点/双 WLAN 时，
  // 只按网卡名取第一个地址会把不可达网段写进分享二维码，接收端拉清单会卡到发送端超时。
  const list = listLanAddresses();
  const fallbackHost = list.length ? list[0].address : '';
  const explicitHost = String(opts && opts.host || '').trim();
  const sessionHost = explicitHost || preferredListenHost(target.host, fallbackHost);
  if (!sessionHost) throw httpError(400, '没有找到局域网地址，请先连接 Wi-Fi 或开启热点');
  await createSession({ names, deviceName: opts && opts.deviceName, host: sessionHost });
  let s = senderSession;
  if (!s) throw httpError(500, '发送服务启动失败');
  const identity = loadOrCreateIdentity();
  let requestId = crypto.randomBytes(12).toString('base64url');
  const payload = {
    v: 1,
    sender: { id: identity.deviceId, name: s.deviceName },
    session: { qr: s.qr },
    requestId,
  };
  let finalHost = target.host;
  let finalPort = target.port;
  let data;
  try {
    const cachedTimeoutMs = Number(opts && opts.cachedTimeoutMs) > 0 ? Number(opts.cachedTimeoutMs) : 1500;
    // 接收端收到 /v1/send 后会先向本机临时文件服务拉清单（probeRemote 最多等 12 秒），
    // 发送端等待 /v1/send 响应的超时必须大于它，否则接收端还在拉清单，发送端就先超时停掉会话。
    const sendTimeoutMs = Math.max(15000, cachedTimeoutMs + 1000);
    const cachedOnLocalLan = isHostOnLocalLan(target.host);
    if (cachedOnLocalLan) {
      try {
        // 先短超时尝试最近一次已知地址，避免旧 IP 卡满 15 秒
        data = await pinnedJsonRequest(target, '/v1/send', { 'X-Wempkg-Pair': target.token }, payload, cachedTimeoutMs);
      } catch (e1) {
        // 收到对方 HTTP 响应（含 403 配对失效 / 4xx / 5xx）不重试发现；只有连接、超时、指纹等地址层失败才自动寻找新地址
        if (e1 && e1.statusCode) throw e1;
        const firstMsg = e1 && e1.message ? e1.message : String(e1);
        console.log(`  📡 已配对发送直连 ${target.host}:${target.port} 失败：${firstMsg}；尝试自动发现（本机 ${localLanSummary()}）`);
      }
    } else {
      // 手机换了网络（例如从车机热点切回家里 Wi-Fi）时，旧地址必然不可达：
      // 不再先直连等一轮超时，直接在当前局域网自动发现；若对方也换了网络仍可找回。
      console.log(`  📡 已配对地址 ${target.host}:${target.port} 与当前手机网络（${localLanSummary()}）不在同一网段，跳过直连，尝试自动发现`);
    }
    if (!data) {
      const found = await discoverPeerEndpoint({
        id: target.id,
        fingerprint: target.fingerprint,
        token: target.token,
        mode: 'peer',
      }, identity, opts);
      if (!found) {
        if (!cachedOnLocalLan) {
          console.log(`  ⚠ 已配对发送未找到对方：当前网络（${localLanSummary()}）与已配对地址 ${target.host} 不在同一网段`);
          throw httpError(409, `当前手机网络与已配对设备不在同一 Wi-Fi/热点（本机 ${localLanSummary()}，已配对地址 ${target.host}），请先切回同一网络后重试`);
        }
        console.log(`  ⚠ 已配对发送自动发现未收到应答（本机 ${localLanSummary()}），改用长超时重试缓存地址`);
        try {
          data = await pinnedJsonRequest({ host: target.host, port: target.port, fingerprint: target.fingerprint },
            '/v1/send', { 'X-Wempkg-Pair': target.token }, payload, sendTimeoutMs);
        } catch (e3) {
          console.log(`  ⚠ 已配对发送重试 ${target.host}:${target.port} 失败：${e3 && e3.message ? e3.message : e3}`);
          throw e3;
        }
      } else {
        console.log(`  📡 已配对发送自动发现地址：${found.host}:${found.port}`);
        // 自动发现到了另一个网段的地址时，本机临时文件服务公布地址也要切到对应网卡，
        // 否则接收端虽然收到发送请求，却会去原二维码里不可达的地址拉清单而超时。
        if (!explicitHost) {
          const nextHost = preferredListenHost(found.host, '');
          if (nextHost && s.host !== nextHost) {
            const oldHost = s.host;
            await createSession({
              names,
              deviceName: opts && opts.deviceName,
              host: nextHost,
              replaceSilent: true,
            });
            s = senderSession;
            if (!s) throw httpError(500, '发送服务启动失败');
            requestId = crypto.randomBytes(12).toString('base64url');
            payload.session = { qr: s.qr };
            payload.requestId = requestId;
            console.log(`  📡 已切换发送服务监听地址：${oldHost} -> ${nextHost}`);
          }
        }
        const candidate = { host: found.host, port: found.port, fingerprint: target.fingerprint };
        // 发现应答已通过 HMAC 认证；地址相同也重试一次（同 requestId 幂等），覆盖首次短超时
        try {
          data = await pinnedJsonRequest(candidate, '/v1/send', { 'X-Wempkg-Pair': target.token }, payload, sendTimeoutMs);
        } catch (e2) {
          console.log(`  ⚠ 已配对发送重试 ${found.host}:${found.port} 失败：${e2 && e2.message ? e2.message : e2}`);
          throw e2;
        }
        finalHost = found.host;
        finalPort = found.port;
      }
    }
  } catch (e) {
    stopSender('发送给已配对设备失败', 'failed');
    const msg = e && e.message ? e.message : String(e);
    if (e && e.statusCode === 403) {
      // 对方已撤销这次配对：本机也移除失效目标与反向信任，避免残留条目和无效保活
      try {
        saveTargets(loadTargets().filter((t) => t.id !== target.id));
        deleteTrusted(target.id);
      } catch { /* ignore */ }
      throw httpError(403, '配对已失效，请重新配对');
    }
    if (/指纹/.test(msg)) throw httpError(502, '已配对设备证书指纹不匹配，已重新寻找地址但仍失败，请重新配对');
    if (/ECONNREFUSED/i.test(msg)) throw httpError(502, '已配对设备不在线或未找到新地址，请确认对方 App 正在运行且两台设备在同一 Wi-Fi/热点');
    if (/timed? ?out|超时/i.test(msg)) throw httpError(504, '已配对设备无响应（可能 App 在后台被系统冻结，或不在同一 Wi-Fi/开启了 AP 隔离）；已尝试自动寻找新地址，请打开对方 App 后重试');
    throw e && e.statusCode ? e : httpError(502, msg || '发送失败');
  }
  if (!data || data.ok !== true || data.accepted !== true) {
    stopSender('发送给已配对设备失败', 'failed');
    throw httpError(502, '对方未接受发送请求');
  }
  s.target = { id: target.id, name: target.name };
  const updated = updateTargetEndpoint(target.id, finalHost, finalPort, { used: true }) || target;
  const out = senderSnapshot();
  out.target = publicPairedDevice(updated);
  return out;
}

// ---------------- 接收端 ----------------

/** @type {any|null} */
let receiverTask = null;
let receiveStarting = false;

function isReceiving() {
  return !!(receiverTask && (receiverTask.state === 'receiving' || receiverTask.state === 'paused'));
}

function receiverSnapshot() {
  const t = receiverTask;
  if (!t) return { ok: true, active: false, task: null };
  const files = t.files.map((f) => ({
    id: f.id,
    name: f.name,
    size: f.size,
    sha256: f.sha256,
    ext: f.ext,
    status: f.status,
    done: f.done || 0,
    total: f.size,
    speed: f.status === 'downloading' ? (f.speed || 0) : 0,
    eta: f.status === 'downloading' ? (f.eta || 0) : 0,
    error: f.error || '',
    savedName: f.savedName || '',
  }));
  const totalBytes = files.reduce((n, f) => n + (f.total || 0), 0);
  const doneBytes = files.reduce((n, f) => n + Math.min(f.done || 0, f.total || 0), 0);
  return {
    ok: true,
    active: t.state === 'receiving' || t.state === 'paused',
    task: {
      id: t.id,
      state: t.state,
      senderName: t.senderName,
      host: t.host,
      port: t.port,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt || 0,
      totalBytes,
      doneBytes,
      percent: totalBytes > 0 ? Math.min(100, Math.floor((doneBytes * 100) / totalBytes)) : (t.state === 'done' ? 100 : 0),
      speed: files.reduce((n, f) => n + (f.speed || 0), 0),
      eta: (() => {
        const sp = files.reduce((n, f) => n + (f.speed || 0), 0);
        return sp > 0 ? Math.ceil((totalBytes - doneBytes) / sp) : 0;
      })(),
      error: t.error || '',
      files,
      hasFailed: files.some((f) => f.status === 'failed'),
      doneCount: files.filter((f) => f.status === 'done' || f.status === 'skipped').length,
    },
  };
}

function validateManifest(raw) {
  if (!raw || typeof raw !== 'object' || raw.v !== 1) throw new Error('发送端协议版本不兼容');
  const arr = Array.isArray(raw.files) ? raw.files : [];
  if (!arr.length || arr.length > MAX_FILES) throw new Error('发送端文件清单无效');
  const files = [];
  let total = 0;
  const seenIds = new Set();
  for (const f of arr) {
    if (!f || typeof f !== 'object') throw new Error('文件清单条目无效');
    const id = String(f.id || '');
    if (!/^f\d+$/.test(id) || seenIds.has(id)) throw new Error('文件清单 ID 无效');
    seenIds.add(id);
    const name = sanitizeFileName(f.name);
    const size = Number(f.size);
    if (!Number.isFinite(size) || size < 0 || size > MAX_FILE_BYTES) throw new Error(`文件大小无效：${name}`);
    const sha256 = String(f.sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`文件校验值无效：${name}`);
    total += size;
    if (total > MAX_TOTAL_BYTES) throw new Error('发送端文件总大小超出上限');
    files.push({
      id,
      name,
      size: Math.floor(size),
      sha256,
      ext: ALLOWED_EXTS.find((e) => name.toLowerCase().endsWith(e)) || '.mpkg',
    });
  }
  return { deviceName: cleanDeviceName(raw.deviceName), files, maxStreams: Number(raw.maxStreams) || 2 };
}

const PROBE_TOTAL_TIMEOUT_MS = 12000;
const PROBE_HEADER_TIMEOUT_MS = 8000;

async function probeRemote(qr) {
  const link = parseQr(qr);
  const probeStartedAt = Date.now();
  let resp;
  try {
    resp = await pinnedRequest({
      host: link.host,
      port: link.port,
      path: '/v1/manifest',
      method: 'GET',
      headers: { 'X-Wempkg-Share': link.token },
      fingerprint: link.fingerprint,
      // 响应头 + 响应体合计不超过 PROBE_TOTAL_TIMEOUT_MS，必须小于发送端 /v1/send 的 15 秒等待预算。
      timeoutMs: PROBE_HEADER_TIMEOUT_MS,
    });
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (/timed? ?out|超时/i.test(msg)) throw httpError(504, '连接发送端超时，请确认两台设备在同一 Wi-Fi/热点并检查 VPN/AP 隔离');
    if (/ECONNREFUSED/i.test(msg)) throw httpError(502, '发送端已停止分享或网络不可达');
    throw httpError(502, msg || '连接发送端失败');
  }
  if (resp.statusCode === 401 || resp.statusCode === 403) {
    resp.destroy();
    throw httpError(403, '分享令牌无效或会话已结束，请重新扫码');
  }
  if (resp.statusCode === 404) {
    resp.destroy();
    throw httpError(404, '发送端没有这个分享会话');
  }
  if (resp.statusCode !== 200) {
    resp.destroy();
    throw httpError(502, `发送端返回 HTTP ${resp.statusCode}`);
  }
  let body;
  try {
    const remainMs = Math.max(500, PROBE_TOTAL_TIMEOUT_MS - (Date.now() - probeStartedAt));
    body = await readJsonBody(resp, 2 * 1024 * 1024, remainMs);
  } catch (e) {
    throw httpError(502, `发送端清单无效：${e && e.message ? e.message : e}`);
  }
  let manifest;
  try {
    manifest = validateManifest(body);
  } catch (e) {
    throw httpError(502, e && e.message ? e.message : '发送端清单无效');
  }
  return { link, deviceName: manifest.deviceName || link.deviceName, files: manifest.files, maxStreams: manifest.maxStreams };
}

async function probe(qr) {
  const m = await probeRemote(qr);
  return {
    ok: true,
    sender: {
      deviceName: m.deviceName,
      host: m.link.host,
      port: m.link.port,
      files: m.files,
      totalBytes: m.files.reduce((n, f) => n + f.size, 0),
      maxStreams: m.maxStreams,
    },
  };
}

function checkFreeSpace(needBytes) {
  try {
    if (typeof fs.statfsSync !== 'function') return true;
    const st = fs.statfsSync(outputDirAbs());
    const avail = Number(st.bavail) * Number(st.bsize);
    return !Number.isFinite(avail) || avail >= needBytes;
  } catch {
    return true;
  }
}

function recordReceiveHistory(task) {
  if (!task || task.historyRecorded) return;
  touchNearActivity();
  task.historyRecorded = true;
  const files = (task.files || []).map((f) => ({
    name: f.name,
    size: f.size,
    status: f.status,
    savedName: f.savedName || '',
    error: f.error || '',
  }));
  const failed = files.filter((f) => f.status === 'failed').length;
  const state = task.state === 'cancelled'
    ? 'cancelled'
    : ((task.state === 'failed' || (files.length > 0 && failed === files.length)) ? 'failed' : 'done');
  const totalBytes = files.reduce((n, f) => n + (f.size || 0), 0);
  const doneBytes = (task.files || []).reduce((n, f) => n + Math.min(f.done || 0, f.size || 0), 0);
  recordHistory({
    direction: 'receive',
    peerName: task.senderName || '附近设备',
    peerId: '',
    state,
    startedAt: task.startedAt || Date.now(),
    finishedAt: Date.now(),
    totalBytes,
    doneBytes,
    files,
    error: task.error || '',
  });
}

/** 接收完成后通知发送端收尾（停止临时分享会话并写入发送记录）；失败不影响本地入库。 */
async function sendReceiveAck(task) {
  if (!task || !task.host || !task.port || !task.fingerprint || !task.token) return;
  try {
    await pinnedJsonRequest({
      host: task.host,
      port: task.port,
      fingerprint: task.fingerprint,
    }, '/v1/ack', { 'X-Wempkg-Share': task.token }, {
      v: 1,
      state: task.state,
      files: (task.files || []).map((f) => ({
        id: f.id,
        name: f.name,
        status: f.status,
        savedName: f.savedName || '',
        size: f.size,
      })),
    }, 5000);
  } catch { /* 发送端已离开或已停止，不影响本地记录 */ }
}

/**
 * 开始接收会话：先探测发送端清单，再异步下载文件。
 * @param {{qr:string, ids?:string[]}} opts
 */
async function startReceive(opts) {
  if (receiveStarting) throw httpError(409, '已有附近的接收任务正在进行');
  if (receiverTask && (receiverTask.state === 'receiving' || receiverTask.state === 'paused')) {
    throw httpError(409, '已有附近的接收任务正在进行');
  }
  // 同步占位必须放在任何 await 之前：两个不同 requestId 的 /v1/send 同时到达时，
  // 否则都会通过上面的检查，后一个覆盖全局 receiverTask，两个下载任务争用同名 .part。
  receiveStarting = true;
  try {
    const qr = String(opts && opts.qr || '').trim();
    if (!qr) throw httpError(400, '缺少分享二维码');
    const link = parseQr(qr);
    const manifest = await probeRemote(qr);
    const wanted = opts && Array.isArray(opts.ids) ? new Set(opts.ids.map(String)) : null;
    const picked = wanted ? manifest.files.filter((f) => wanted.has(f.id)) : manifest.files;
    if (!picked.length) throw httpError(400, '没有选择要接收的文件');
    ensureDirs();
    const total = picked.reduce((n, f) => n + f.size, 0);
    if (!checkFreeSpace(total)) throw httpError(507, '设备存储空间不足，无法接收这些文件');
    const task = {
      id: crypto.randomUUID(),
      state: 'receiving',
      paused: false,
      cancelled: false,
      senderName: manifest.deviceName,
      host: link.host,
      port: link.port,
      token: link.token,
      fingerprint: link.fingerprint,
      qr,
      files: picked.map((f) => Object.assign({}, f, {
        status: 'pending',
        done: 0,
        speed: 0,
        eta: 0,
        error: '',
        savedName: '',
        _speedAt: 0,
        _speedDone: 0,
      })),
      startedAt: Date.now(),
      finishedAt: 0,
      error: '',
      pausedWaiters: [],
      abortActive: null,
      worker: null,
    };
    receiverTask = task;
    touchNearActivity();
    task.worker = runReceiveTask(task).catch((e) => {
      if (task.cancelled) return;
      task.error = e && e.message ? e.message : String(e);
      task.state = 'failed';
      task.finishedAt = Date.now();
      recordReceiveHistory(task);
      void sendReceiveAck(task).catch(() => {});
    });
    return receiverSnapshot();
  } finally {
    receiveStarting = false;
  }
}

function waitIfPaused(task) {
  if (!task.paused || task.state !== 'paused') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!task.paused || task.state !== 'paused' || task.cancelled) {
        clearInterval(timer);
        resolve();
      }
    }, 150);
    if (task.pausedWaiters) task.pausedWaiters.push(timer);
  });
}

async function runReceiveTask(task) {
  try {
    for (const f of task.files) {
      while (true) {
        if (task.cancelled || task.state === 'cancelled') return;
        if (task.state === 'paused') {
          if (f.status === 'downloading') f.status = 'paused';
          await waitIfPaused(task);
          if (task.cancelled) return;
          if (f.status === 'paused') f.status = 'pending';
        }
        if (f.status === 'done' || f.status === 'skipped' || f.status === 'failed') break;
        if (f.status === 'pending') {
          await processReceiveFile(task, f);
        }
        if (task.cancelled || task.state === 'cancelled') return;
        if (task.state === 'paused') continue;
        if (f.status === 'done' || f.status === 'skipped' || f.status === 'failed') break;
      }
    }
    if (task.cancelled || task.state === 'cancelled') return;
    const failed = task.files.filter((f) => f.status === 'failed');
    const ok = task.files.filter((f) => f.status === 'done' || f.status === 'skipped');
    task.state = failed.length && !ok.length ? 'failed' : 'done';
    task.error = failed.length ? (failed.length === task.files.length ? (failed[0].error || '接收失败') : '') : '';
    task.finishedAt = Date.now();
    recordReceiveHistory(task);
    // 成功、部分失败、全部失败都要通知发送端收尾：
    // 只等成功 ack 的话，有文件失败时发送端会一直挂到空闲超时（10 分钟）才停会话。
    await sendReceiveAck(task);
  } finally {
    task.abortActive = null;
    if (task.pausedWaiters) {
      for (const t of task.pausedWaiters) clearInterval(t);
      task.pausedWaiters = [];
    }
  }
}

async function fileShaOf(part) {
  try { return await sha256File(part); } catch { return ''; }
}

async function processReceiveFile(task, f) {
  const part = partPathFor(f.sha256);
  f.error = '';
  // 先查输出目录里是否已有同样内容
  try {
    const dup = await findDuplicateBySha(f.sha256, f.size);
    if (dup) {
      f.status = 'skipped';
      f.savedName = dup;
      f.done = f.size;
      await cleanupPart(f.sha256);
      return;
    }
  } catch { /* 查重失败继续走下载 */ }

  let attempt = 0;
  let busyWaits = 0;
  f.status = 'downloading';
  while (attempt < 3) {
    if (task.cancelled || task.state === 'cancelled') return;
    if (task.paused || task.state === 'paused') {
      f.status = 'paused';
      f.speed = 0;
      return;
    }
    let start = 0;
    try {
      const st = await fs.promises.stat(part);
      start = st.isFile() ? st.size : 0;
    } catch { start = 0; }
    if (start > f.size) {
      await cleanupPart(f.sha256);
      start = 0;
    }
    if (f.size === 0) {
      // 理论上不会出现，但避免 0 字节文件时请求 Range 行为不确定
      await cleanupPart(f.sha256);
      start = 0;
    }
    if (start === f.size && f.size > 0) {
      const got = await fileShaOf(part);
      if (got === f.sha256) {
        await finalizeReceived(task, f, part);
        return;
      }
      await cleanupPart(f.sha256);
      start = 0;
    }
    if (task.paused || task.state === 'paused') {
      f.status = 'paused';
      f.speed = 0;
      return;
    }
    const need = f.size - start;
    if (!checkFreeSpace(need)) {
      f.status = 'failed';
      f.error = '设备存储空间不足';
      f.speed = 0;
      return;
    }
    const headers = { 'X-Wempkg-Share': task.token };
    if (start > 0) headers.Range = `bytes=${start}-`;
    let resp;
    try {
      resp = await pinnedRequest({
        host: task.host,
        port: task.port,
        path: `/v1/file/${encodeURIComponent(f.id)}`,
        method: 'GET',
        headers,
        fingerprint: task.fingerprint,
        timeoutMs: 15000,
      });
    } catch (e) {
      if (task.cancelled || task.state === 'cancelled') return;
      if (task.paused || task.state === 'paused') { f.status = 'paused'; return; }
      attempt++;
      f.error = e && e.message ? e.message : String(e);
      if (attempt < 3) { await sleep(500 * attempt); continue; }
      break;
    }
    if (task.cancelled || task.state === 'cancelled' || task.paused || task.state === 'paused') {
      resp.destroy();
      if (task.cancelled) return;
      f.status = 'paused';
      f.speed = 0;
      return;
    }
    if (resp.statusCode === 429 || resp.statusCode === 503) {
      resp.destroy();
      busyWaits++;
      if (busyWaits > 20) {
        f.status = 'failed';
        f.error = '发送端持续繁忙，请稍后重试';
        return;
      }
      await sleep(1000);
      continue;
    }
    if (resp.statusCode === 416) {
      resp.destroy();
      await cleanupPart(f.sha256);
      start = 0;
      continue;
    }
    if (resp.statusCode === 401 || resp.statusCode === 403) {
      resp.destroy();
      f.status = 'failed';
      f.error = '分享令牌无效或会话已结束';
      return;
    }
    if (resp.statusCode !== 200 && resp.statusCode !== 206) {
      resp.destroy();
      attempt++;
      f.error = `发送端返回 HTTP ${resp.statusCode}`;
      if (attempt < 3) { await sleep(500 * attempt); continue; }
      break;
    }

    let rangeStart = start;
    if (resp.statusCode === 206) {
      const cr = parseContentRange(String(resp.headers['content-range'] || ''));
      if (!cr || cr.start !== start || (cr.total >= 0 && cr.total !== f.size)) {
        resp.destroy();
        attempt++;
        f.error = '断点续传区间不匹配';
        if (attempt < 3) { await sleep(500 * attempt); continue; }
        break;
      }
    } else if (start > 0) {
      // 服务端忽略 Range 返回整包：清掉旧 .part，从头写
      rangeStart = 0;
      await cleanupPart(f.sha256);
    }

    let wrote = rangeStart;
    f.done = wrote;
    f.speed = 0;
    f.eta = 0;
    f._speedAt = Date.now();
    f._speedDone = wrote;
    const ws = fs.createWriteStream(part, {
      flags: rangeStart > 0 ? 'r+' : 'w',
      start: rangeStart,
    });
    let aborted = false;
    task.abortActive = () => {
      aborted = true;
      try { resp.destroy(); } catch { /* ignore */ }
    };
    let streamErr = null;
    let wsErr = null;
    ws.on('error', (e) => { wsErr = e; });
    try {
      for await (const chunk of resp.stream) {
        if (task.cancelled || task.state === 'cancelled') { aborted = true; break; }
        if (task.paused || task.state === 'paused') { aborted = true; break; }
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        wrote += b.length;
        if (wrote > f.size) throw new Error('发送端返回的数据超过文件大小');
        f.done = wrote;
        const now = Date.now();
        if (now - f._speedAt >= 500) {
          const dt = Math.max(1, now - f._speedAt);
          const inst = ((wrote - f._speedDone) * 1000) / dt;
          f.speed = Math.max(0, Math.round(inst));
          f._speedAt = now;
          f._speedDone = wrote;
          f.eta = f.speed > 0 ? Math.ceil((f.size - wrote) / f.speed) : 0;
        }
        if (!ws.write(b)) await new Promise((resolve, reject) => {
          const onDrain = () => { ws.removeListener('error', onErr); resolve(); };
          const onErr = (err) => { ws.removeListener('drain', onDrain); reject(err); };
          ws.once('drain', onDrain);
          ws.once('error', onErr);
        });
      }
    } catch (e) {
      streamErr = e;
    } finally {
      task.abortActive = null;
      resp.destroy();
      await new Promise((resolve) => ws.end(resolve));
    }
    if (task.cancelled || task.state === 'cancelled') return;
    if (task.paused || task.state === 'paused' || aborted && task.paused) {
      f.status = 'paused';
      f.speed = 0;
      continue;
    }
    if (!streamErr && wsErr) streamErr = wsErr;
    if (streamErr) {
      attempt++;
      f.error = streamErr && streamErr.message ? streamErr.message : String(streamErr);
      if (attempt < 3) { await sleep(500 * attempt); continue; }
      break;
    }
    if (wrote !== f.size) {
      attempt++;
      f.error = `连接中断（${wrote}/${f.size}）`;
      if (attempt < 3) { await sleep(500 * attempt); continue; }
      break;
    }
    f.done = wrote;
    f.speed = 0;
    f.eta = 0;
    const got = await fileShaOf(part);
    if (got !== f.sha256) {
      await cleanupPart(f.sha256);
      attempt++;
      f.error = '文件 SHA-256 校验失败，已删除临时文件';
      if (attempt < 3) { await sleep(500 * attempt); continue; }
      break;
    }
    await finalizeReceived(task, f, part);
    return;
  }
  if (task.cancelled || task.state === 'cancelled') return;
  if (f.status !== 'done' && f.status !== 'skipped') {
    f.status = 'failed';
    f.speed = 0;
    f.eta = 0;
    if (!f.error) f.error = '接收失败';
  }
}

function parseContentRange(v) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(v || '').trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === '*' ? -1 : Number(m[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end, total };
}

function isReceiveCancelled(task) {
  return !!(task && (task.cancelled || task.state === 'cancelled'));
}

async function finalizeReceived(task, f, part) {
  return runWithOutputLock(async () => {
    if (isReceiveCancelled(task)) return;
    // 下载完成后再查一次重名/重复内容，避免并发期间另一边刚好收到同文件
    const dup = await findDuplicateBySha(f.sha256, f.size);
    if (isReceiveCancelled(task)) return;
    if (dup) {
      await cleanupPart(f.sha256);
      if (isReceiveCancelled(task)) return; // 已有同内容成品不删除；取消时只清掉本次临时文件
      f.status = 'skipped';
      f.savedName = dup;
      f.done = f.size;
      f.speed = 0;
      f.eta = 0;
      return;
    }
    let finalName = '';
    let dest = '';
    let committed = false;
    for (let tries = 0; tries < 1000 && !committed; tries++) {
      if (isReceiveCancelled(task)) return;
      const pick = await chooseFinalName(f.name, f.sha256);
      if (isReceiveCancelled(task)) return;
      if (pick.existing) {
        await cleanupPart(f.sha256);
        if (isReceiveCancelled(task)) return;
        f.status = 'skipped';
        f.savedName = pick.name;
        f.done = f.size;
        f.speed = 0;
        f.eta = 0;
        return;
      }
      const candidateName = pick.name;
      const candidate = path.join(outputDirAbs(), candidateName);
      try {
        if (await commitTempExclusive(part, candidate)) {
          finalName = candidateName;
          dest = candidate;
          committed = true;
          break;
        }
        continue; // 目标刚被别人占走：重选下一个可用名
      } catch (e) {
        if (isReceiveCancelled(task)) { await cleanupPart(f.sha256); return; }
        // 跨盘/被占用时改名失败：退回复制到同目录临时名再排他落位，避免覆盖已有成品
        const tmp = path.join(outputDirAbs(), `.recv-${crypto.randomBytes(6).toString('hex')}.tmp`);
        try {
          await fs.promises.copyFile(part, tmp);
          if (isReceiveCancelled(task)) {
            try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
            await cleanupPart(f.sha256);
            return;
          }
          const ok = await commitTempExclusive(tmp, candidate);
          if (!ok) {
            try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
            continue;
          }
          await cleanupPart(f.sha256);
          finalName = candidateName;
          dest = candidate;
          committed = true;
          break;
        } catch (e2) {
          try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
          if (isReceiveCancelled(task)) { await cleanupPart(f.sha256); return; }
          f.status = 'failed';
          f.error = `写入成品库失败：${e2 && e2.message ? e2.message : e2}`;
          return;
        }
      }
    }
    if (!committed) {
      f.status = 'failed';
      f.error = '成品库中存在过多同名文件，无法写入';
      return;
    }
    const removeNewDest = async () => {
      try { await fs.promises.unlink(dest); } catch { /* 已经不存在 */ }
    };
    // rename/copy 是异步边界：期间若用户点了取消，不能把新生成的成品留在库里
    // （取消前就存在的同内容成品走上面的 skipped 分支，不会进到这里）
    if (isReceiveCancelled(task)) {
      await removeNewDest();
      await cleanupPart(f.sha256);
      return;
    }
    // 更新哈希缓存，后续同内容文件查重无需重算
    try {
      const st = await fs.promises.stat(dest);
      hashCache.set(`${dest}\0${st.size}\0${Math.floor(st.mtimeMs)}`, f.sha256);
    } catch { /* ignore */ }
    if (isReceiveCancelled(task)) {
      await removeNewDest();
      await cleanupPart(f.sha256);
      return;
    }
    markReceived(finalName, f.sha256);
    f.status = 'done';
    f.savedName = finalName;
    f.done = f.size;
    f.speed = 0;
    f.eta = 0;
    f.error = '';
  });
}

function pauseReceive() {
  const t = receiverTask;
  if (!t) throw httpError(404, '没有正在进行的接收任务');
  if (t.state !== 'receiving') throw httpError(409, '当前没有可暂停的接收任务');
  t.paused = true;
  t.state = 'paused';
  if (typeof t.abortActive === 'function') {
    try { t.abortActive(); } catch { /* ignore */ }
  }
  for (const f of t.files) {
    if (f.status === 'downloading') { f.status = 'paused'; f.speed = 0; f.eta = 0; }
  }
  return receiverSnapshot();
}

function resumeReceive() {
  const t = receiverTask;
  if (!t) throw httpError(404, '没有正在进行的接收任务');
  if (t.state !== 'paused') throw httpError(409, '接收任务不在暂停状态');
  t.paused = false;
  t.state = 'receiving';
  for (const f of t.files) {
    if (f.status === 'paused') f.status = 'pending';
  }
  if (!t.worker) {
    t.worker = runReceiveTask(t).catch((e) => {
      if (t.cancelled) return;
      t.error = e && e.message ? e.message : String(e);
      t.state = 'failed';
      t.finishedAt = Date.now();
    });
  }
  return receiverSnapshot();
}

async function cancelReceive() {
  const t = receiverTask;
  if (!t) throw httpError(404, '没有正在进行的接收任务');
  t.cancelled = true;
  t.state = 'cancelled';
  t.error = '';
  t.finishedAt = Date.now();
  if (typeof t.abortActive === 'function') {
    try { t.abortActive(); } catch { /* ignore */ }
  }
  for (const f of t.files) {
    if (f.status !== 'done' && f.status !== 'skipped') await cleanupPart(f.sha256);
  }
  recordReceiveHistory(t);
  void sendReceiveAck(t).catch(() => {});
  return receiverSnapshot();
}

function retryReceive() {
  const t = receiverTask;
  if (!t) throw httpError(404, '没有可重试的接收任务');
  if (t.state === 'receiving' || t.state === 'paused') throw httpError(409, '接收任务仍在进行中');
  const failed = t.files.filter((f) => f.status === 'failed');
  if (!failed.length) throw httpError(400, '没有需要重试的文件');
  for (const f of failed) {
    f.status = 'pending';
    f.error = '';
    f.speed = 0;
    f.eta = 0;
    // 保留 .part，下次从已有字节续传
    try {
      const st = fs.statSync(partPathFor(f.sha256));
      f.done = st.isFile() ? Math.min(f.size, st.size) : 0;
    } catch { f.done = 0; }
  }
  t.error = '';
  t.cancelled = false;
  t.paused = false;
  t.state = 'receiving';
  t.finishedAt = 0;
  t.historyRecorded = false;
  t.worker = runReceiveTask(t).catch((e) => {
    if (t.cancelled) return;
    t.error = e && e.message ? e.message : String(e);
    t.state = 'failed';
    t.finishedAt = Date.now();
    recordReceiveHistory(t);
  });
  return receiverSnapshot();
}

function activeActivity() {
  // 已授权发送端时配对服务必须保持可被局域网访问：计入活跃，避免息屏/切后台被系统冻结。
  // 仅启动监听但还没有任何已配对发送端时不常驻，避免空转耗电；
  // 但正在展示配对二维码时会临时计入活跃，让安卓端在配对页打开期间持有 MulticastLock 收发现广播。
  const now = Date.now();
  const pairingUi = !!station && now < pairingUiUntil;
  const trusted = station ? loadTrusted() : [];
  const armed = !!station && trusted.length > 0;
  const sending = isSending();
  const receiving = isReceiving();
  if (sending || receiving || pairingUi) touchNearActivity(now);
  const latestPairedAt = trusted.reduce((max, d) => Math.max(max, Number(d.pairedAt) || 0), 0);
  const pairingUiMarkedAt = pairingUiUntil > 0 ? pairingUiUntil - PAIRING_UI_TTL_MS : 0;
  const lastActivity = Math.max(lastNearActivityAt, latestPairedAt, pairingUiMarkedAt);
  // 刚配对/刚传完后的限时窗口内仍持锁，保证息屏时已配对设备还能把文件发进来；超时自动释放。
  const standbyGrace = armed && lastActivity > 0 && now - lastActivity < STANDBY_LOCK_MS;
  return {
    sending,
    receiving,
    station: isStationActive(),
    armed,
    pairingUi,
    standbyGrace,
    // active：后台待接收保持 connectedDevice 前台服务；但不等于任何时刻都要一直持唤醒锁。
    active: sending || receiving || armed || pairingUi,
    // locks：真实传输/配对页发现，或刚配对/活动后的限时待接收窗口内，才需要唤醒锁/组播锁。
    locks: sending || receiving || pairingUi || standbyGrace,
  };
}

module.exports = {
  ALLOWED_EXTS,
  MAX_STREAMS,
  SESSION_IDLE_MS,
  SESSION_MAX_MS,
  listLanAddresses,
  isPrivateIPv4,
  sanitizeFileName,
  encodeQr,
  parseQr,
  encodePairQr,
  parsePairQr,
  loadOrCreateIdentity,
  listPaired,
  removePaired,
  unpairTrusted,
  listHistory,
  clearHistory,
  pairWithQr,
  startStation,
  stopStation,
  stationSnapshot,
  isStationActive,
  sendToPaired,
  createSession,
  senderSnapshot,
  stopSender,
  isSending,
  probe,
  startReceive,
  receiverSnapshot,
  pauseReceive,
  resumeReceive,
  cancelReceive,
  retryReceive,
  isReceiving,
  activeActivity,
  runWithOutputLock,
  activePartNames,
  getReceivedMeta,
  forgetReceived,
  listOutputFiles,
  resolveOutputFile,
  // 测试辅助
  __setReceiverTaskForTest: (t) => { receiverTask = t; },
  __getSenderForTest: () => senderSession,
  __getReceiverForTest: () => receiverTask,
  __getTargetsForTest: () => loadTargets(),
  __getStationForTest: () => station,
  __setTargetEndpointForTest: (id, host, port) => updateTargetEndpoint(id, host, port, {}),
  __preferredListenHostForTest: (peerHost, fallback, interfaces) => preferredListenHost(peerHost, fallback, interfaces),
  __isHostOnLocalLanForTest: (host) => isHostOnLocalLan(host),
  __reachablePeerAddressForTest: (remoteAddr, interfaces) => reachablePeerAddress(remoteAddr, interfaces),
};