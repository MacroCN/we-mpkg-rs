'use strict';
/**
 * 应用层分流 Agent：元信息优先代理、资源 CDN 直连优先、本机强制直连。
 *
 * Steam 的 CDN 请求由 steam-user 内部用 https.request 发出，不经过我们的 net.js。
 * 这里换掉进程的全局 http/https Agent：
 * - 资源 CDN：先直连，DIRECT_TIMEOUT 内失败才走代理；
 * - Steam/更新元信息：先走代理，代理失败再直连；
 * - 本机/局域网：只直连。
 *
 * 只影响没显式传 agent 的请求（steam-user 的 CDN 下载、少量库内部请求）；
 * steam-session 登录、webcookie 等都自带显式 agent，不受影响。
 */
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { URL } = require('url');
const { config, effectiveProxy } = require('./config');
const { withFamily, family } = require('./netpref');

/** TLS SNI 不能写 IP 字面量（Node 22+ 会报 DEP0123）；IP 直接留空。 */
function tlsServername(host) {
  const h = String(host || '').trim().replace(/^\[|\]$/g, '');
  return h && !net.isIP(h) ? h : undefined;
}

const DIRECT_TIMEOUT = Math.max(1000, parseInt(process.env.WE_MPKG_DIRECT_TIMEOUT_MS || '5000', 10));

function parseProxy(raw) {
  if (!raw) return null;
  let v = String(raw).trim();
  if (!v) return null;
  if (!/^\w+:\/\//.test(v)) v = `http://${v}`;
  try {
    const u = new URL(v);
    if (!u.hostname) return null;
    return {
      hostname: u.hostname,
      port: u.port ? parseInt(u.port, 10) : 80,
      auth: u.username
        ? 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`).toString('base64')
        : '',
      raw: v,
    };
  } catch {
    return null;
  }
}

/** 设置页随时可能改代理，所以每个新连接都重新读一次（手动代理优先，否则跟随系统） */
function currentProxy() {
  return parseProxy(effectiveProxy());
}

/** 通过 HTTP 代理 CONNECT 出一条到 host:port 的原始 TCP 连接 */
function tunnelViaProxy(host, port, cb) {
  let finished = false;
  const done = (err, socket) => {
    if (finished) {
      if (socket) { try { socket.destroy(); } catch { /* ignore */ } }
      return;
    }
    finished = true;
    cb(err, socket);
  };
  const p = currentProxy();
  if (!p) return done(new Error('没有配置代理'));
  const headers = { Host: `${host}:${port}` };
  if (p.auth) headers['Proxy-Authorization'] = p.auth;
  const req = http.request(withFamily({
    hostname: p.hostname,
    port: p.port,
    method: 'CONNECT',
    path: `${host}:${port}`,
    headers,
    // 代理连接本身必须直连，不能再走全局 Agent 的代理回退
    agent: new http.Agent({ keepAlive: false }),
  }));
  req.setTimeout(DIRECT_TIMEOUT, () => req.destroy(new Error('Proxy CONNECT timed out')));
  req.once('error', (e) => done(e));
  req.once('connect', (res, socket) => {
    if (res.statusCode !== 200) {
      socket.destroy();
      return done(new Error(`Proxy CONNECT ${res.statusCode}`));
    }
    done(null, socket);
  });
  req.end();
}

/** 给 tls.connect 准备选项：只保留 TLS 相关字段，建连字段由调用方显式给（避免 host/port/path 等干扰隧道 socket） */
function proxyTlsOptions(options, host) {
  const {
    host: _host, hostname: _hostname, port: _port, path: _path, family: _family,
    localAddress: _localAddress, localPort: _localPort, lookup: _lookup, hints: _hints,
    agent: _agent, createConnection: _createConnection, ...rest
  } = options || {};
  return Object.assign(rest, { servername: tlsServername((options && options.servername) || host) });
}

/** 直连 TLS 选项：保留 TLS 参数，并把 proxyTlsOptions 剥掉的建连参数补回来，缺省时套用地址族偏好。 */
function directTlsOptions(options, host, port) {
  const base = proxyTlsOptions(options, host);
  for (const k of ['family', 'localAddress', 'localPort', 'lookup', 'hints',
    'autoSelectFamily', 'autoSelectFamilyAttemptTimeout']) {
    if (options && options[k] !== undefined) base[k] = options[k];
  }
  if (base.family === undefined) {
    const h = String(host || '').trim().replace(/^\[|\]$/g, '');
    if (h && !net.isIP(h)) base.family = family();
  }
  return Object.assign(base, { host, port });
}

// 元信息请求优先代理；资源 CDN 不在这些域名里，保持直连优先
const META_DOMAINS = [
  'steampowered.com',
  'steamcommunity.com',
  'steamchina.com',
  'api.github.com',
];

function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function isLocalHost(host) {
  const h = normalizeHost(host);
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (h.includes(':') && (h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd'))) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(h)) return true;
  return /^172\.(1[6-9]|2\d|3[01])\./.test(h);
}

function isMetaHost(host) {
  const h = normalizeHost(host);
  return META_DOMAINS.some((d) => h === d || h.endsWith('.' + d));
}

/**
 * 应用层分流策略：
 * - meta：Steam API / community / 更新检查等小请求，优先代理，失败回落直连
 * - local：本机/局域网，绝不走代理（ui-token、SSE、播放器回环）
 * - auto：资源 CDN，直连优先，只有直连失败才回退代理
 */
function routeFor(host) {
  if (isLocalHost(host)) return 'direct';
  if (isMetaHost(host)) return 'proxy';
  return 'auto';
}

class DirectFirstHttpsAgent extends https.Agent {
  createConnection(options, cb) {
    const host = options.host || options.hostname;
    const port = Number(options.port) || 443;
    let settled = false;
    let fallbackStarted = false;
    let timer = null;
    const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
    const finish = (err, socket) => {
      if (settled) {
        if (socket) { try { socket.destroy(); } catch { /* ignore */ } }
        return;
      }
      settled = true;
      clearTimer();
      cb(err, socket);
    };
    const arm = (target, msg) => {
      clearTimer();
      timer = setTimeout(() => target.destroy(new Error(msg)), DIRECT_TIMEOUT);
    };
    const secureOverProxy = (socket) => {
      if (settled) {
        try { socket.destroy(); } catch { /* ignore */ }
        return;
      }
      const secure = tls.connect(Object.assign(proxyTlsOptions(options, host), { socket }));
      arm(secure, '代理 TLS 握手超时');
      secure.once('secureConnect', () => finish(null, secure));
      secure.once('error', (e) => { secure.destroy(); finish(e); });
    };
    const route = routeFor(host);
    if (route === 'proxy') {
      // 元信息请求：先走代理；代理挂了再回落直连
      tunnelViaProxy(host, port, (err, socket) => {
        if (!err) return secureOverProxy(socket);
        if (settled) return;
        const direct = tls.connect(directTlsOptions(options, host, port));
        arm(direct, '直连回退超时');
        direct.once('secureConnect', () => finish(null, direct));
        direct.once('error', (e) => finish(e));
      });
      return;
    }
    if (route === 'direct') {
      const direct = tls.connect(directTlsOptions(options, host, port));
      arm(direct, '直连超时');
      direct.once('secureConnect', () => finish(null, direct));
      direct.once('error', (e) => finish(e));
      return;
    }
    const direct = tls.connect(directTlsOptions(options, host, port));
    const fallback = () => {
      if (settled || fallbackStarted) return;
      fallbackStarted = true;
      clearTimer();
      direct.destroy();
      if (!currentProxy()) return finish(new Error(`直连 ${host}:${port} 失败，且未配置代理`));
      tunnelViaProxy(host, port, (err, socket) => {
        if (err) return finish(err);
        secureOverProxy(socket);
      });
    };
    // 直连超时必须走 fallback（先经代理再决定失败），不能只 destroy 掉直连
    clearTimer();
    timer = setTimeout(() => {
      if (settled) return;
      fallback();
    }, DIRECT_TIMEOUT);
    direct.once('secureConnect', () => { if (!fallbackStarted) finish(null, direct); else direct.destroy(); });
    direct.once('error', () => fallback());
  }
}

class DirectFirstHttpAgent extends http.Agent {
  createConnection(options, cb) {
    const host = options.host || options.hostname;
    const port = Number(options.port) || 80;
    let settled = false;
    let fallbackStarted = false;
    let timer = null;
    const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
    const finish = (err, socket) => {
      if (settled) {
        if (socket) { try { socket.destroy(); } catch { /* ignore */ } }
        return;
      }
      settled = true;
      clearTimer();
      cb(err, socket);
    };
    const arm = (target, msg) => {
      clearTimer();
      timer = setTimeout(() => target.destroy(new Error(msg)), DIRECT_TIMEOUT);
    };
    const route = routeFor(host);
    if (route === 'proxy') {
      // 元信息请求：先走代理；代理挂了再回落直连
      tunnelViaProxy(host, port, (err, socket) => {
        if (!err) return finish(null, socket);
        if (settled) return;
        const direct = net.connect({ ...options, host, port });
        arm(direct, '直连回退超时');
        direct.once('connect', () => finish(null, direct));
        direct.once('error', (e) => finish(e));
      });
      return;
    }
    if (route === 'direct') {
      const direct = net.connect({ ...options, host, port });
      arm(direct, '直连超时');
      direct.once('connect', () => finish(null, direct));
      direct.once('error', (e) => finish(e));
      return;
    }
    const direct = net.connect({ ...options, host, port });
    const fallback = () => {
      if (settled || fallbackStarted) return;
      fallbackStarted = true;
      clearTimer();
      direct.destroy();
      if (!currentProxy()) return finish(new Error(`直连 ${host}:${port} 失败，且未配置代理`));
      tunnelViaProxy(host, port, (err, socket) => {
        if (err) return finish(err);
        finish(null, socket);
      });
    };
    arm(direct, '直连超时');
    direct.once('connect', () => { if (!fallbackStarted) finish(null, direct); else direct.destroy(); });
    direct.once('error', () => fallback());
  }
}

let installed = false;

/** 接管全局 Agent：资源直连优先、元信息代理优先、本机强制直连 */
function installDirectFirstAgents() {
  if (installed) return false;
  // 连接复用的边界：单 host 最多 8 条、空闲最多保留 4 条（超出的直接关），复用取最近的 lifo。
  // 注意 keepAliveMsecs 不是「空闲回收时间」，它是空闲 socket 上 TCP keep-alive 探测的间隔；
  // 真正回收空闲连接的是 maxFreeSockets，其余靠服务端自己超时关。
  const agentOpts = {
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: 8,
    maxFreeSockets: 4,
    scheduling: 'lifo',
  };
  http.globalAgent = new DirectFirstHttpAgent(agentOpts);
  https.globalAgent = new DirectFirstHttpsAgent(agentOpts);
  installed = true;
  return true;
}

module.exports = {
  installDirectFirstAgents, parseProxy, currentProxy, routeFor, isMetaHost, isLocalHost,
  __directTlsOptionsForTest: directTlsOptions,
};
