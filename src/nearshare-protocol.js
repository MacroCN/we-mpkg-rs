// @ts-check
'use strict';
/**
 * 附近分享协议层：二维码编解码、文件名清理、私网地址判断、文件清单与 Range 响应校验。
 * 不读写磁盘、不持有会话状态，方便独立测试与复用。
 */
const os = require('os');
const { truncateFileName } = require('./fsutil');

const ALLOWED_EXTS = ['.mpkg', '.zip'];
const MAX_FILES = 100;
const MAX_FILE_BYTES = 32 * 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024 * 1024;
const MAX_STREAMS = 2;
function httpError(statusCode, message, code) {
  const e = new Error(message);
  // @ts-ignore
  e.statusCode = statusCode;
  // @ts-ignore
  if (code) e.code = code;
  return e;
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
  const rawStreams = Number(raw.maxStreams);
  const maxStreams = Number.isInteger(rawStreams) && rawStreams >= 1 && rawStreams <= MAX_STREAMS
    ? rawStreams
    : MAX_STREAMS;
  return { deviceName: cleanDeviceName(raw.deviceName), files, maxStreams };
}

/**
 * 把 TLS/连接层异常归为稳定类别：各网络场景据此统一翻译成中文提示，
 * 避免 EHOSTUNREACH/ENETUNREACH 等 Node 原始错误直接透传到界面。
 * @param {any} raw
 * @returns {'fingerprint'|'refused'|'host-unreachable'|'net-unreachable'|'addr-unavailable'|'timeout'|''}
 */
function classifyLanError(raw) {
  const texts = [];
  const add = (x, depth) => {
    if (!x || depth > 3) return;
    if (typeof x === 'object') {
      if (x.code) texts.push(String(x.code));
      if (x.message) texts.push(String(x.message));
      if (Array.isArray(x.errors)) for (const sub of x.errors) add(sub, depth + 1);
    } else {
      texts.push(String(x));
    }
  };
  add(raw, 0);
  const msg = texts.join(' ');
  if (/指纹/.test(msg)) return 'fingerprint';
  if (/ECONNREFUSED|ECONNRESET|EPIPE/i.test(msg)) return 'refused';
  if (/EHOSTUNREACH|EHOSTDOWN/i.test(msg)) return 'host-unreachable';
  if (/ENETUNREACH|ENETDOWN/i.test(msg)) return 'net-unreachable';
  if (/EADDRNOTAVAIL/i.test(msg)) return 'addr-unavailable';
  if (/timed? ?out|超时/i.test(msg)) return 'timeout';
  return '';
}

/**
 * 解析 206 Partial Content 的 Content-Range。
 * 端点一并校验为安全整数，避免大文件（>2^53）或畸形上界导致断点定位漂移。
 */
function parseContentRange(v) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(v || '').trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === '*' ? -1 : Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (total !== -1 && (!Number.isSafeInteger(total) || total <= end)) return null;
  return { start, end, total };
}

module.exports = {
  ALLOWED_EXTS,
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MAX_STREAMS,
  httpError,
  isPrivateIPv4,
  listLanAddresses,
  cleanDeviceName,
  sanitizeFileName,
  encodeQr,
  parseQr,
  isValidDeviceId,
  isValidPairToken,
  encodePairQr,
  parsePairQr,
  normalizeListenInfo,
  validateManifest,
  parseContentRange,
  classifyLanError,
};
