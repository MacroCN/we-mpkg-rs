// @ts-check
'use strict';
/**
 * 附近分享：局域网 UDP 自动发现（只做地址线索，不传任何配对 token / 文件内容）。
 *
 * 已配对设备换 Wi-Fi / 热点后 IP 会变，配对关系本身（deviceId + 证书指纹 + token）不变；
 * 发送方按 deviceId 发一个 UDP 探测，目标设备用当前配对服务端口、证书指纹与 HMAC 应答，
 * 发送方再用原有「证书指纹固定」的 HTTPS 通道完成真正的鉴权与发送。
 *
 * 安全边界：
 * - 探测和应答都用配对 token 派生出的 discoveryKey 做 HMAC；未配对设备无法触发回复或伪造应答；
 * - 报文最大 512 字节，只接受合法 JSON 结构，目标端按来源 IP 限速；
 * - 探测不携带 token，应答不携带设备名；主机地址只信 UDP 包的源地址，不信报文自报 IP。
 */
const crypto = require('crypto');
const dgram = require('dgram');
const os = require('os');
const guard = require('./guard');

const DISCOVERY_PORT = 47824;
const DISCOVERY_VERSION = 1;
const PROBE_TYPE = 'wempkg-discover';
const REPLY_TYPE = 'wempkg-discover-ok';
const MAX_PACKET_BYTES = 512;
const DEFAULT_TIMEOUT_MS = 1600;
const DEFAULT_RESEND_MS = [0, 400, 800];
const RATE_LIMIT_BURST = 8;
const RATE_LIMIT_WINDOW_MS = 1000;
const RATE_LIMIT_MAX_IPS = 256;

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const FP_RE = /^[0-9a-f]{64}$/;
const MAC_RE = /^[0-9a-f]{64}$/;
const KEY_RE = /^[0-9a-f]{64}$/;

function isPrivateIPv4(host) {
  const parts = String(host || '').split('.').map((s) => Number(s));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function ipv4ToInt(host) {
  const parts = String(host || '').split('.').map((s) => Number(s));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function intToIpv4(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** 由配对 token / 配对二维码 token 派生「仅用于发现认证」的密钥，不保存也不传输原始 token。 */
function discoveryKeyFor(token) {
  const t = String(token || '');
  if (!TOKEN_RE.test(t)) return '';
  return crypto.createHmac('sha256', t).update('wempkg-near-discovery-v1').digest('hex');
}

function macFor(key, text) {
  return crypto.createHmac('sha256', String(key)).update(String(text)).digest('hex');
}

function probeCanonical(p) {
  return `${PROBE_TYPE}|${DISCOVERY_VERSION}|${p.mode}|${p.nonce}|${p.to}|${p.from}`;
}

function replyCanonical(r) {
  return `${REPLY_TYPE}|${DISCOVERY_VERSION}|${r.nonce}|${r.id}|${r.port}|${r.fp}`;
}

function encodeProbe(opts) {
  const p = {
    nonce: String(opts && opts.nonce || ''),
    to: String(opts && opts.to || ''),
    from: String(opts && opts.from || ''),
    mode: opts && opts.mode === 'pair' ? 'pair' : 'peer',
  };
  const key = String(opts && opts.key || '');
  if (!NONCE_RE.test(p.nonce) || !DEVICE_ID_RE.test(p.to) || !DEVICE_ID_RE.test(p.from) || !KEY_RE.test(key)) return '';
  return JSON.stringify({
    t: PROBE_TYPE,
    v: DISCOVERY_VERSION,
    q: p.nonce,
    to: p.to,
    from: p.from,
    m: p.mode,
    a: macFor(key, probeCanonical(p)),
  });
}

/** @returns {{nonce:string,to:string,from:string,mode:string,mac:string}|null} */
function decodeProbe(text) {
  const s = String(text == null ? '' : text);
  if (!s || Buffer.byteLength(s, 'utf8') > MAX_PACKET_BYTES) return null;
  let raw;
  try { raw = JSON.parse(s); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.t !== PROBE_TYPE || raw.v !== DISCOVERY_VERSION) return null;
  if (raw.m !== 'peer' && raw.m !== 'pair') return null;
  const nonce = String(raw.q || '');
  const to = String(raw.to || '');
  const from = String(raw.from || '');
  const mac = String(raw.a || '').toLowerCase();
  if (!NONCE_RE.test(nonce) || !DEVICE_ID_RE.test(to) || !DEVICE_ID_RE.test(from) || !MAC_RE.test(mac)) return null;
  return { nonce, to, from, mode: raw.m, mac };
}

function verifyProbe(probe, key) {
  if (!probe || !KEY_RE.test(String(key || ''))) return false;
  return guard.safeEqual(probe.mac, macFor(key, probeCanonical(probe)));
}

function encodeReply(opts) {
  const r = {
    nonce: String(opts && opts.nonce || ''),
    id: String(opts && opts.id || ''),
    port: Number(opts && opts.port),
    fp: String(opts && opts.fp || '').toLowerCase(),
  };
  const key = String(opts && opts.key || '');
  if (!NONCE_RE.test(r.nonce) || !DEVICE_ID_RE.test(r.id) || !Number.isInteger(r.port)
    || r.port < 1 || r.port > 65535 || !FP_RE.test(r.fp) || !KEY_RE.test(key)) return '';
  return JSON.stringify({
    t: REPLY_TYPE,
    v: DISCOVERY_VERSION,
    q: r.nonce,
    id: r.id,
    port: r.port,
    fp: r.fp,
    a: macFor(key, replyCanonical(r)),
  });
}

/** @returns {{nonce:string,id:string,port:number,fp:string,mac:string}|null} */
function decodeReply(text) {
  const s = String(text == null ? '' : text);
  if (!s || Buffer.byteLength(s, 'utf8') > MAX_PACKET_BYTES) return null;
  let raw;
  try { raw = JSON.parse(s); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.t !== REPLY_TYPE || raw.v !== DISCOVERY_VERSION) return null;
  const nonce = String(raw.q || '');
  const id = String(raw.id || '');
  const port = Number(raw.port);
  const fp = String(raw.fp || '').toLowerCase();
  const mac = String(raw.a || '').toLowerCase();
  if (!NONCE_RE.test(nonce) || !DEVICE_ID_RE.test(id)
    || !Number.isInteger(port) || port < 1 || port > 65535
    || !FP_RE.test(fp) || !MAC_RE.test(mac)) return null;
  return { nonce, id, port, fp, mac };
}

function verifyReply(reply, key) {
  if (!reply || !KEY_RE.test(String(key || ''))) return false;
  return guard.safeEqual(reply.mac, macFor(key, replyCanonical(reply)));
}

/**
 * 计算要发送探测的 IPv4 广播地址：有限广播 + 每个私网网卡的子网广播。
 * @param {any} [interfaces]
 * @returns {string[]}
 */
function computeBroadcastTargets(interfaces) {
  let nets = interfaces;
  if (!nets) {
    try { nets = os.networkInterfaces() || {}; } catch { nets = {}; }
  }
  const out = [];
  const seen = new Set();
  const add = (ip) => {
    if (!ip || seen.has(ip)) return;
    seen.add(ip);
    out.push(ip);
  };
  for (const addrs of Object.values(nets || {})) {
    for (const a of addrs || []) {
      const family = typeof a.family === 'string' ? a.family : (a.family === 4 ? 'IPv4' : 'IPv6');
      if (family !== 'IPv4' || a.internal) continue;
      if (!isPrivateIPv4(a.address)) continue;
      const ip = ipv4ToInt(a.address);
      const mask = ipv4ToInt(a.netmask);
      if (ip == null || mask == null) continue;
      const bc = ((ip & mask) | (~mask >>> 0)) >>> 0;
      if (bc === ip) continue;
      add(intToIpv4(bc));
    }
  }
  add('255.255.255.255');
  return out;
}

/**
 * 启动 UDP 发现应答器（绑定所有接口，由 getReply 做认证与应答内容生成）。
 * @param {{port?:number, getReply:(probe:any, rinfo:any)=>string|null, log?:(msg:string)=>void, rateBurst?:number, rateWindowMs?:number}} opts
 * @returns {Promise<{port:number, close:()=>Promise<void>}>}
 */
function startResponder(opts) {
  const port = Number.isInteger(opts && opts.port) && Number(opts.port) >= 0 && Number(opts.port) <= 65535
    ? Number(opts.port)
    : DISCOVERY_PORT;
  const getReply = opts && typeof opts.getReply === 'function' ? opts.getReply : null;
  const log = opts && typeof opts.log === 'function' ? opts.log : null;
  const rateBurst = Math.max(1, Number(opts && opts.rateBurst) || RATE_LIMIT_BURST);
  const rateWindowMs = Math.max(100, Number(opts && opts.rateWindowMs) || RATE_LIMIT_WINDOW_MS);
  return new Promise((resolve, reject) => {
    /** @type {import('dgram').Socket|null} */
    let sock = null;
    let settled = false;
    let closed = false;
    /** @type {Map<string, {start:number, count:number}>} */
    const buckets = new Map();
    const allow = (ip) => {
      const now = Date.now();
      if (buckets.size > RATE_LIMIT_MAX_IPS) {
        for (const [k, v] of buckets) {
          if (now - v.start >= rateWindowMs) buckets.delete(k);
        }
        // 极端情况下仍然过多：直接丢弃最老的条目，避免内存无限增长
        if (buckets.size > RATE_LIMIT_MAX_IPS) {
          const first = buckets.keys().next().value;
          if (first != null) buckets.delete(first);
        }
      }
      let b = buckets.get(ip);
      if (!b || now - b.start >= rateWindowMs) {
        b = { start: now, count: 0 };
        buckets.set(ip, b);
      }
      b.count += 1;
      return b.count <= rateBurst;
    };
    const closeSocket = () => {
      if (!sock) return Promise.resolve();
      const s = sock;
      return new Promise((res) => {
        try { s.close(() => res()); } catch { res(); }
      });
    };
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch (e) {
      reject(e);
      return;
    }
    sock.on('error', (err) => {
      if (!settled) {
        settled = true;
        closed = true;
        closeSocket();
        reject(err);
      } else {
        if (log) log(`附近发现应答器异常：${err && err.message ? err.message : err}`);
        closed = true;
        closeSocket();
      }
    });
    sock.on('message', (buf, rinfo) => {
      if (closed || !getReply || !buf || buf.length <= 0 || buf.length > MAX_PACKET_BYTES) return;
      const ip = String(rinfo && rinfo.address || '');
      if (!isPrivateIPv4(ip) || !allow(ip)) return;
      const probe = decodeProbe(buf.toString('utf8'));
      if (!probe) return;
      let replyText = null;
      try { replyText = getReply(probe, rinfo); } catch { replyText = null; }
      if (!replyText || typeof replyText !== 'string' || Buffer.byteLength(replyText, 'utf8') > MAX_PACKET_BYTES) return;
      try {
        sock.send(Buffer.from(replyText, 'utf8'), rinfo.port, ip, () => {});
      } catch { /* 单个应答失败不影响监听 */ }
    });
    sock.bind(port, '0.0.0.0', () => {
      if (settled) return;
      settled = true;
      const addr = sock.address();
      const actualPort = addr && typeof addr === 'object' ? addr.port : port;
      resolve({
        port: actualPort,
        close: () => {
          if (closed) return Promise.resolve();
          closed = true;
          return closeSocket();
        },
      });
    });
  });
}

/**
 * 在局域网中按 deviceId + 证书指纹寻找已配对（或正在配对）设备。
 * 只返回通过 HMAC 校验且证书指纹匹配的地址；任何异常都返回 null，由调用方决定是否回退提示。
 * @param {{deviceId:string, fingerprint:string, token:string, from:string, mode?:'peer'|'pair', port?:number, timeoutMs?:number, targets?:string[], resendMs?:number[], nonce?:string}} opts
 * @returns {Promise<{host:string, port:number, fingerprint:string}|null>}
 */
function discoverDevice(opts) {
  const deviceId = String(opts && opts.deviceId || '');
  const fingerprint = String(opts && opts.fingerprint || '').toLowerCase();
  const token = String(opts && opts.token || '');
  const from = String(opts && opts.from || '');
  const mode = opts && opts.mode === 'pair' ? 'pair' : 'peer';
  const port = Number.isInteger(opts && opts.port) && Number(opts.port) >= 1 && Number(opts.port) <= 65535
    ? Number(opts.port)
    : DISCOVERY_PORT;
  const timeoutMs = Math.max(300, Number(opts && opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const resendMs = Array.isArray(opts && opts.resendMs)
    ? opts.resendMs.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0 && n < timeoutMs)
    : DEFAULT_RESEND_MS;
  const targets = Array.isArray(opts && opts.targets) && opts.targets.length
    ? opts.targets.map((x) => String(x || '').trim()).filter(Boolean)
    : computeBroadcastTargets();
  const key = discoveryKeyFor(token);
  if (!DEVICE_ID_RE.test(deviceId) || !DEVICE_ID_RE.test(from) || !FP_RE.test(fingerprint) || !key) {
    return Promise.resolve(null);
  }
  const nonce = opts && opts.nonce && NONCE_RE.test(String(opts.nonce))
    ? String(opts.nonce)
    : crypto.randomBytes(18).toString('base64url');
  const probeText = encodeProbe({ nonce, to: deviceId, from, mode, key });
  if (!probeText) return Promise.resolve(null);
  const probeBuf = Buffer.from(probeText, 'utf8');

  return new Promise((resolve) => {
    /** @type {import('dgram').Socket|null} */
    let sock = null;
    let settled = false;
    /** @type {NodeJS.Timeout|null} */
    let timer = null;
    /** @type {NodeJS.Timeout[]} */
    const resendTimers = [];
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const t of resendTimers) clearTimeout(t);
      if (sock) {
        try { sock.close(); } catch { /* ignore */ }
      }
      resolve(val);
    };
    try {
      sock = dgram.createSocket({ type: 'udp4' });
    } catch {
      resolve(null);
      return;
    }
    sock.on('error', () => finish(null));
    sock.on('message', (buf, rinfo) => {
      if (settled || !buf || buf.length <= 0 || buf.length > MAX_PACKET_BYTES) return;
      const reply = decodeReply(buf.toString('utf8'));
      if (!reply || !verifyReply(reply, key)) return;
      if (reply.nonce !== nonce || reply.id !== deviceId || reply.fp !== fingerprint) return;
      const host = String(rinfo && rinfo.address || '');
      if (!isPrivateIPv4(host)) return;
      finish({ host, port: reply.port, fingerprint: reply.fp });
    });
    timer = setTimeout(() => finish(null), timeoutMs);
    sock.bind(0, '0.0.0.0', () => {
      if (settled) return;
      try { sock.setBroadcast(true); } catch { /* 某些环境不允许广播时仍会尝试子网单播目标 */ }
      const send = () => {
        if (settled) return;
        for (const host of targets) {
          try {
            sock.send(probeBuf, port, host, () => {});
          } catch { /* 单个网卡目标失败不影响其它目标 */ }
        }
      };
      if (resendMs.length) {
        for (const ms of resendMs) resendTimers.push(setTimeout(send, ms));
      } else {
        send();
      }
    });
  });
}

module.exports = {
  DISCOVERY_PORT,
  DISCOVERY_VERSION,
  MAX_PACKET_BYTES,
  DEFAULT_TIMEOUT_MS,
  isPrivateIPv4,
  discoveryKeyFor,
  encodeProbe,
  decodeProbe,
  verifyProbe,
  encodeReply,
  decodeReply,
  verifyReply,
  computeBroadcastTargets,
  startResponder,
  discoverDevice,
};