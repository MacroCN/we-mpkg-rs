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

// 蜂窝 / VPN / 隧道接口不参与局域网发现：探测只应发到 Wi-Fi、热点或有线局域网。
// 注意 computeBroadcastTargets 保留给旧调用/测试；实际发送使用下面带本机源地址的 links。
const IGNORED_DISCOVERY_IFACE_RE = /^(lo|tun|tap|ppp|rmnet|ccmni|dummy|wg|clat|seth)/i;

/**
 * 列出可发发现探测的局域网接口，返回本机地址与对应子网广播地址。
 * 发送时逐接口把 UDP socket 绑定到本机地址，避免手机开热点、默认走蜂窝时
 * 广播被路由到 rmnet/默认网卡而到不了热点里的设备。
 * @param {any} [interfaces]
 * @returns {{iface:string, address:string, netmask:string, broadcast:string}[]}
 */
function computeDiscoveryLinks(interfaces) {
  let nets = interfaces;
  if (!nets) {
    try { nets = os.networkInterfaces() || {}; } catch { nets = {}; }
  }
  const out = [];
  const seen = new Set();
  for (const [iface, addrs] of Object.entries(nets || {})) {
    if (IGNORED_DISCOVERY_IFACE_RE.test(String(iface || ''))) continue;
    for (const a of addrs || []) {
      const family = typeof a.family === 'string' ? a.family : (a.family === 4 ? 'IPv4' : 'IPv6');
      if (family !== 'IPv4' || a.internal) continue;
      const address = String(a.address || '');
      if (!isPrivateIPv4(address) || seen.has(address)) continue;
      const ip = ipv4ToInt(address);
      const mask = ipv4ToInt(a.netmask);
      if (ip == null || mask == null) continue;
      const bc = ((ip & mask) | (~mask >>> 0)) >>> 0;
      const broadcast = bc === ip ? '255.255.255.255' : intToIpv4(bc);
      seen.add(address);
      out.push({ iface: String(iface || ''), address, netmask: String(a.netmask || ''), broadcast });
    }
  }
  const score = (x) => {
    if (/^(wlan|wifi|ap|swlan|hotspot)/i.test(x.iface)) return 0;
    if (/^(eth|en)/i.test(x.iface)) return 1;
    return 2;
  };
  out.sort((a, b) => score(a) - score(b) || a.iface.localeCompare(b.iface));
  return out;
}

/**
 * 找到与目标局域网 IPv4 处于同一子网的本机接口地址，供 HTTPS 直连显式绑定源地址。
 * 手机连接无互联网的 Wi-Fi/热点时，系统默认网络可能仍是蜂窝；绑定同网段本机地址
 * 可以让内核选择正确的局域网接口，避免流量被默认路由/VPN 分流带走。
 * 目标不在任何受管局域网子网内时返回空串，由调用方保持原行为。
 * @param {string} peerHost
 * @param {any} [interfaces]
 * @returns {string}
 */
function localAddressForPeer(peerHost, interfaces) {
  const peerIp = ipv4ToInt(peerHost);
  if (peerIp == null || !isPrivateIPv4(peerHost)) return '';
  let links;
  try { links = computeDiscoveryLinks(interfaces); } catch { return ''; }
  for (const link of links) {
    const localIp = ipv4ToInt(link.address);
    const mask = ipv4ToInt(link.netmask);
    if (localIp == null || mask == null) continue;
    if (((peerIp & mask) >>> 0) === ((localIp & mask) >>> 0)) return link.address;
  }
  return '';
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
  const explicitTargets = Array.isArray(opts && opts.targets) && opts.targets.length
    ? opts.targets.map((x) => String(x || '').trim()).filter(Boolean)
    : null;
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
    /** @type {import('dgram').Socket[]} */
    const socks = [];
    /** @type {{sock:import('dgram').Socket, targets:string[]}[]} */
    let senders = [];
    let settled = false;
    /** @type {NodeJS.Timeout|null} */
    let timer = null;
    /** @type {NodeJS.Timeout[]} */
    const resendTimers = [];
    const closeSock = (s) => { try { s.close(); } catch { /* ignore */ } };
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const t of resendTimers) clearTimeout(t);
      for (const s of socks) closeSock(s);
      socks.length = 0;
      resolve(val);
    };
    const onMessage = (buf, rinfo) => {
      if (settled || !buf || buf.length <= 0 || buf.length > MAX_PACKET_BYTES) return;
      const reply = decodeReply(buf.toString('utf8'));
      if (!reply || !verifyReply(reply, key)) return;
      if (reply.nonce !== nonce || reply.id !== deviceId || reply.fp !== fingerprint) return;
      const host = String(rinfo && rinfo.address || '');
      if (!isPrivateIPv4(host)) return;
      finish({ host, port: reply.port, fingerprint: reply.fp });
    };
    const openBound = (bindAddr) => new Promise((res) => {
      let s;
      try {
        s = dgram.createSocket({ type: 'udp4' });
      } catch {
        res(null);
        return;
      }
      let done = false;
      const onErr = () => {
        if (done) return;
        done = true;
        closeSock(s);
        res(null);
      };
      s.once('error', onErr);
      s.once('listening', () => {
        if (done) return;
        done = true;
        s.removeListener('error', onErr);
        s.on('error', () => { /* 单网卡异步错误不结束其它网卡的发现 */ });
        res(s);
      });
      try { s.bind(0, bindAddr); } catch { onErr(); }
    });
    const send = () => {
      if (settled) return;
      for (const entry of senders) {
        for (const host of entry.targets) {
          try { entry.sock.send(probeBuf, port, host, () => {}); } catch { /* 单个目标失败不影响其它目标 */ }
        }
      }
    };
    const start = async () => {
      const plan = [];
      if (explicitTargets) {
        plan.push({ bindAddr: '0.0.0.0', targets: explicitTargets });
      } else {
        const links = computeDiscoveryLinks();
        for (const link of links.slice(0, 8)) {
          const targets = link.broadcast === '255.255.255.255'
            ? ['255.255.255.255']
            : [link.broadcast, '255.255.255.255'];
          plan.push({ bindAddr: link.address, targets });
        }
        if (!plan.length) plan.push({ bindAddr: '0.0.0.0', targets: ['255.255.255.255'] });
      }
      for (const item of plan) {
        if (settled) return;
        // 逐个网卡绑定本机地址：手机开热点且默认走蜂窝时，有限广播也会从热点接口发出，
        // 不会因为默认路由落在 rmnet 上而让热点里的车机/设备收不到探测。
        const s = await openBound(item.bindAddr);
        if (settled) {
          if (s) closeSock(s);
          return;
        }
        if (!s) continue;
        socks.push(s);
        try { s.setBroadcast(true); } catch { /* 不允许广播时仍会尝试子网目标 */ }
        s.on('message', onMessage);
        senders.push({ sock: s, targets: item.targets });
      }
      if (settled) return;
      if (!senders.length) {
        finish(null);
        return;
      }
      if (resendMs.length) {
        for (const ms of resendMs) resendTimers.push(setTimeout(send, ms));
      } else {
        send();
      }
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    start().catch(() => finish(null));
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
  computeDiscoveryLinks,
  localAddressForPeer,
  startResponder,
  discoverDevice,
};