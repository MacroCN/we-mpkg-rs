'use strict';
/**
 * 极简 HTTP 客户端（零依赖）：
 *  - 支持直连 / HTTP 代理（https 目标走 CONNECT 隧道）
 *  - 自动跟随重定向、超时、有限重试
 */
const http = require('http');
const https = require('https');
const tls = require('tls');
const net = require('net');
const crypto = require('crypto');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');
const { config, effectiveProxy } = require('./config');
const guard = require('./guard');
const { withFamily } = require('./netpref');

/** TLS SNI 不能写 IP 字面量（Node 22+ 会报 DEP0123）；IP 直接留空。 */
function tlsServername(host) {
  const h = String(host || '').trim().replace(/^\[|\]$/g, '');
  return h && !net.isIP(h) ? h : undefined;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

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
      // 不再回带完整 URL：里面可能含密码，且没有任何调用方需要它（要日志就走 redactProxy）
    };
  } catch {
    return null;
  }
}

/**
 * 每次请求时读取当前代理，设置页改完立即生效。
 * 手动填了就用手动；没填就跟随系统（安卓读外壳写下的系统代理 / VPN 状态，
 * VPN TUN 模式下这里是空的，直连由系统路由进 VPN，不需要任何端口）。
 */
function currentProxy() {
  return parseProxy(effectiveProxy());
}

/**
 * 登录态 cookie（steamLoginSecure 等），由 src/webcookie.js 在拿到 Steam 登录凭据后注入。
 * 有它时 steamcommunity 按「你账号」返回内容；没有就退化成匿名态。
 */
let loginCookie = '';

function setLoginCookie(cookie) {
  loginCookie = String(cookie || '');
}

/**
 * 网络 trace（诊断模式）：只记「哪个域名、多久、什么状态、走了哪条路」，不记 URL 参数、
 * 不记 body / Cookie / 响应内容——这些才是真正的隐私，而且对定位超时也没用。
 *
 * 开关走文件而不是环境变量：libwempkg-node.so 是预编译的，JNI 签名不能加参数，
 * App 侧开诊断模式时在 .cache/diag-on 建文件，这边 5 秒缓存一次判定。
 */


// 网络日志同样要防膨胀：单日上限 2MB，只留最近 7 天
const NET_LOG_DAY_MS = 86400 * 1000;
const NET_LOG_MAX_BYTES = 2 * 1024 * 1024;
const NET_LOG_KEEP_DAYS = 7;
let netLogCleanDay = '';

function cleanNetLogs(dir) {
  const day = new Date().toISOString().slice(0, 10);
  if (netLogCleanDay === day) return;
  netLogCleanDay = day;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith('net-')) continue;
      const f = path.join(dir, name);
      if (Date.now() - fs.statSync(f).mtimeMs > NET_LOG_KEEP_DAYS * NET_LOG_DAY_MS) fs.unlinkSync(f);
    }
  } catch { /* ignore */ }
}

function diagOn() {
  // 判定收口到 diag.js（同一个开关，网络 trace 与采样日志共用一份缓存）
  return require('./diag').on();
}

function traceReq(on, urlStr, t0, status, attempt, proxy, err, method) {
  if (!on) return;
  try {
    const u = new URL(urlStr);
    const rec = {
      t: new Date().toISOString(),
      host: u.hostname,
      path: u.pathname,
      method: method || 'GET',
      ms: Date.now() - t0,
      status: status || 0,
      attempt,
      proxy: proxy ? (proxy.hostname + ':' + proxy.port) : 'direct',
    };
    if (err) { rec.err = String(err && err.message || err).slice(0, 200); rec.code = err && err.code || ''; }
    fs.mkdirSync(config.LOG_DIR, { recursive: true });
    cleanNetLogs(config.LOG_DIR);
    const day = rec.t.slice(0, 10);
    const file = path.join(config.LOG_DIR, `net-${day}.log`);
    // 诊断日志不能把用户存储写满：到上限就停写，不影响请求本身
    try { if (fs.statSync(file).size > NET_LOG_MAX_BYTES) return; } catch { /* 文件还不存在 */ }
    fs.appendFileSync(file, JSON.stringify(rec) + '\n');
  } catch { /* 诊断日志绝不能影响请求本身 */ }
}

/** 当前请求是否带上了账号登录态 */
function hasLoginCookie() {
  return !!loginCookie;
}

/**
 * 当前登录 cookie 的指纹（不存原文，只给缓存 key 用）。
 * 换号后 cookie 内容变了 → 浏览缓存自动换一个命名空间，不会把上一个号看到的内容给新号。
 */
function loginCookieFingerprint() {
  if (!loginCookie) return '';
  return require('crypto').createHash('sha1').update(loginCookie).digest('hex').slice(0, 16);
}

/**
 * steamcommunity 的偏好 Cookie（避免反复的成人内容年龄确认）
 * @param {{anon?:boolean}} opts anon:true 时故意不带登录态，用于「匿名 vs 账号」对比
 */
function steamCookie(opts = {}) {
  return [
    // 登录态必须放最前：它决定了内容集合，后面的偏好只是补充
    opts.anon ? '' : loginCookie,
    'birthtime=946684801',
    'lastagecheckage=1-January-2000',
    'mature_content=1',
    'wants_mature_content=1',
    'wants_community_generated_adult_content=1',
    `Steam_Language=${config.LANG}`,
    'timezoneOffset=28800,0',
    config.COUNTRY ? `steamCountry=${config.COUNTRY}` : '',
  ].filter(Boolean).join('; ');
}

/** 单次请求，不处理重定向 */
/**
 * 代理隧道复用：同一个「代理 + 目标 host:port」共用一条 https.Agent，
 * 复用返回的 socket（复用即省一次 CONNECT 往返 + 一次 TLS 握手，都在主线程）。
 * 隧道断了由 agent 自己重连；失败与超时仍由调用方的 fail/timeout 处理。
 */
const tunnelAgents = new Map();

function tunnelAgent(proxy, u, timeout) {
  const port = u.port || 443;
  // 加协议维度：目前只有 https 会走这里，但万一将来 http over proxy 也复用这个
  // 函数，缺了协议会把 http/https 的隧道混进同一个 agent（CONNECT 后还硬做 TLS）。
  // 认证内容也进 key：同一代理只改账号/密码时必须换一条新隧道，不能复用旧凭据。
  // 用短 hash 而不是原文，避免诊断/堆转储里出现明文凭据。
  const authTag = proxy.auth
    ? crypto.createHash('sha1').update(String(proxy.auth)).digest('hex').slice(0, 12)
    : '-';
  const key = `${u.protocol}|${proxy.hostname}:${proxy.port}|${u.hostname}:${port}|${authTag}`;
  let agent = tunnelAgents.get(key);
  if (agent) return agent;
  agent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 10000,
    maxSockets: 4,
    maxFreeSockets: 2,
    scheduling: 'lifo',
    createConnection(options, cb) {
      let finished = false;
      let connectTimer = null;
      const finish = (err, socket) => {
        if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
        if (finished) {
          if (socket) { try { socket.destroy(); } catch { /* ignore */ } }
          return;
        }
        finished = true;
        cb(err, socket);
      };
      const connectHeaders = { Host: `${u.hostname}:${port}` };
      if (proxy.auth) connectHeaders['Proxy-Authorization'] = proxy.auth;
      const connectReq = http.request(withFamily({
        hostname: proxy.hostname,
        port: proxy.port,
        method: 'CONNECT',
        path: `${u.hostname}:${port}`,
        headers: connectHeaders,
        // 代理连接本身必须直连，不能再走全局 Agent 的代理回退
        agent: false,
      }));
      connectTimer = setTimeout(() => connectReq.destroy(new Error('Proxy CONNECT timeout')), timeout);
      if (connectTimer.unref) connectTimer.unref();
      connectReq.once('error', (e) => finish(e));
      connectReq.once('connect', (res, socket) => {
        // CONNECT 已返回，CONNECT 定时器不能再管到后续 TLS 握手（握手由外层请求的总超时约束）
        if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
        if (res.statusCode !== 200) {
          socket.destroy();
          finish(new Error(`Proxy CONNECT ${res.statusCode}`));
          return;
        }
        if (finished) { socket.destroy(); return; }
        // 与 netagent 一致：只透传 TLS 配置，不能把 host/port/path 等建连字段带进隧道 TLS
        const {
          host: _host, hostname: _hostname, port: _port, path: _path, family: _family,
          localAddress: _localAddress, localPort: _localPort, lookup: _lookup, hints: _hints,
          agent: _agent, createConnection: _createConnection, ...tlsOpts
        } = options;
        tlsOpts.servername = tlsServername(options.servername || u.hostname);
        const secure = tls.connect(Object.assign(tlsOpts, { socket }));
        secure.once('secureConnect', () => finish(null, secure));
        secure.once('error', (e) => { secure.destroy(); finish(e); });
      });
      connectReq.end();
    },
  });
  // 上限：手机上代理目标不会很多，但别让 Map 无限长
  if (tunnelAgents.size > 16) tunnelAgents.clear();
  tunnelAgents.set(key, agent);
  return agent;
}

function requestOnce(urlStr, opts, proxy) {
  const u = new URL(urlStr);
  const isHttps = u.protocol === 'https:';
  const timeout = opts.timeout || 20000;
  // 不再写死 Connection: close。原来每个请求都让服务端关连接，全局 keep-alive agent
  // 永远没有可复用的 socket：一次浏览会话 20~40 个请求就是 20~40 次 TCP+TLS 握手，
  // 而握手（密钥交换 + 证书校验）全在 Node 主线程上做。要让连接真的复用，这个头必须去掉。
  // 调用方仍可用 opts.headers 覆盖（个别接口要独立连接时）。
  const headers = Object.assign({
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'identity',
  }, opts.headers || {});
  const bodyBuf = opts.body
    ? (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body)))
    : null;
  if (bodyBuf) headers['Content-Length'] = String(bodyBuf.length);
  // 可选：最多读取多少字节，用于 Range/HEAD 探针，避免服务端忽略 Range 时整包下载
  const maxBytes = Math.max(0, Number(opts.maxBytes) || 0);

  return new Promise((resolve, reject) => {
    let settled = false;
    // 绝对超时：socket 的 setTimeout 只是「空闲超时」，服务端慢速滴漏数据时它会一直不触发。
    // 这里再压一条总截止时间，保证请求一定会结束、重试/兜底判断不会被卡死。
    const hardMs = Math.max(1000, Number(opts.totalTimeout) || Math.max(timeout * 4, 60000));
    let hard = null;
    let active = null;
    let activeSocket = null;
    const clear = () => { if (hard) { clearTimeout(hard); hard = null; } };
    const fail = (e) => { if (!settled) { settled = true; clear(); reject(e); } };
    const ok = (v) => { if (!settled) { settled = true; clear(); resolve(v); } };
    hard = setTimeout(() => {
      const err = new Error(`总超时(${hardMs}ms) ${urlStr}`);
      err.code = 'ETIMEDOUT_TOTAL';
      try { if (active && active.destroy) active.destroy(err); } catch { /* ignore */ }
      try { if (activeSocket) activeSocket.destroy(err); } catch { /* ignore */ }
      fail(err);
    }, hardMs);
    if (hard.unref) hard.unref();

    const onResponse = (res) => {
      const chunks = [];
      let got = 0;
      let stopped = false;
      const done = () => {
        if (stopped) return;
        stopped = true;
        ok({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
          url: urlStr,
          truncated: maxBytes > 0 && got >= maxBytes,
        });
      };
      const onData = (d) => {
        if (stopped) return;
        const take = maxBytes ? d.subarray(0, Math.max(0, maxBytes - got)) : d;
        if (take.length) {
          chunks.push(take);
          got += take.length;
        }
        // 只读探测（如 Range: bytes=0-0）时，服务端不认 Range 可能回整个 APK；
        // 到上限立刻断开，绝不能把几十 MB 收进内存。
        if (maxBytes && got >= maxBytes) {
          res.removeListener('data', onData);
          done();
          try { res.destroy(); } catch { /* ignore */ }
        }
      };
      res.on('data', onData);
      res.on('end', done);
      res.on('error', fail);
    };

    const send = (req) => {
      active = req;
      req.setTimeout(timeout, () => req.destroy(new Error(`Timeout(${timeout}ms) ${urlStr}`)));
      req.on('error', fail);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    };

    if (!proxy) {
      const mod = isHttps ? https : http;
      // family：安卓 VPN/加速器的 IPv6 常被黑洞，握手阶段就被 RST（见 netpref.js）
      send(mod.request(withFamily({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method: opts.method || 'GET',
        headers,
      }), onResponse));
      return;
    }

    if (!isHttps) {
      const h = Object.assign({}, headers);
      if (proxy.auth) h['Proxy-Authorization'] = proxy.auth;
      send(http.request(withFamily({
        hostname: proxy.hostname,
        port: proxy.port,
        method: opts.method || 'GET',
        path: `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}${u.pathname}${u.search}`,
        headers: h,
      }), onResponse));
      return;
    }

    // https over HTTP proxy：CONNECT 隧道也走 agent（按 host 复用）。
    // 原来是 agent:false + 每次自己建 CONNECT，代理用户等于每个请求付「一次 CONNECT 往返
    // + 一次 TLS 握手」；隧道建立后本该能复用同一条 socket 发下一个请求。
    const proxyAgent = tunnelAgent(proxy, u, timeout);
    send(https.request(withFamily({
      protocol: 'https:',
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers,
      agent: proxyAgent,
    }), onResponse));
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * 发起请求，返回 { status, headers, body(Buffer), url }
 */
/** 请求一次并手动跟随重定向；proxy 固定用于整条重定向链 */
async function followRedirects(urlStr, opts, proxy) {
  let cur = await requestOnce(urlStr, opts, proxy);
  let curOpts = opts;
  let redirects = 0;
  while (cur.status >= 300 && cur.status < 400 && cur.headers && cur.headers.location && redirects < 5) {
    const loc = cur.headers.location;
    const fromUrl = cur.url || urlStr;
    // 不跟随「降级重定向」：https 被 302 到 http（或被换成 file:/data: 之类），
    // 后面整包内容就进明文了 —— 更新包、manifest、节点测速结果都走这条 net 层。
    const nextUrl = new URL(loc, fromUrl);
    const fromProto = new URL(fromUrl).protocol;
    if (nextUrl.protocol !== 'https:' && (fromProto === 'https:' || nextUrl.protocol !== 'http:')) {
      // 直接抛：这类拒绝不该被「重试一次」或直连兜底掩盖成 HTTP 3xx 的普通错误
      const err = new Error(`拒绝不安全的重定向：${fromProto} → ${nextUrl.protocol}（${urlStr}）`);
      err.isUnsafeRedirect = true;
      err.httpStatus = cur.status;
      throw err;
    }
    const next = nextUrl.toString();
    const method = cur.status === 303 ? 'GET' : (curOpts.method || 'GET');
    const headers = Object.assign({}, curOpts.headers || {});
    // 跨域重定向时不能把 Steam 登录态/授权头带到第三方站点
    if (new URL(fromUrl).origin !== new URL(next).origin) {
      for (const k of Object.keys(headers)) {
        if (/^(cookie|authorization)$/i.test(k)) delete headers[k];
      }
    }
    curOpts = { ...curOpts, headers, method, body: method === 'GET' ? null : curOpts.body };
    cur = await requestOnce(next, curOpts, proxy);
    redirects++;
  }
  return cur;
}

async function request(urlStr, opts = {}) {
  const diag = diagOn();
  const t0 = Date.now();
  const retries = opts.retries === undefined ? 1 : opts.retries;
  // 显式传 proxy:null 可强制直连；本机回环地址一律直连（代理对 127.0.0.1 只会返回 502）
  let host = '';
  try { host = new URL(urlStr).hostname; } catch { host = ''; }
  const loopback = guard.isLoopbackHost(host);
  const proxy = ('proxy' in opts) ? opts.proxy : (loopback ? null : currentProxy());
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    try {
      res = await followRedirects(urlStr, opts, proxy);
    } catch (e) {
      if (e && e.isUnsafeRedirect) {
        traceReq(diag, urlStr, t0, e.httpStatus || 0, attempt, proxy, null, opts.method);
        throw e;
      }
      lastErr = e;
      await sleep(500 * (attempt + 1));
      continue;
    }
    if (res.status >= 200 && res.status < 300) {
      traceReq(diag, urlStr, t0, res.status, attempt, proxy, null, opts.method);
      return res;
    }
    lastErr = new Error(`HTTP ${res.status} ${urlStr}`);
    if (res.status >= 400 && res.status < 500) break;
  }
  // 安卓上代理软件换了端口/关了系统代理时，显式代理会直接连不上：
  // 自动退一次直连（VPN TUN 模式下直连本来就能走），避免被写死的端口卡死。
  // 直连同样要跟随重定向（GitHub / API 常见 301/302）。
  if (proxy && process.platform === 'android' && !opts._directRetry) {
    try {
      const res = await followRedirects(urlStr, { ...opts, _directRetry: true }, null);
      if (res.status >= 200 && res.status < 300) {
        traceReq(diag, urlStr, t0, res.status, retries + 1, null, null, opts.method);
        return res;
      }
      lastErr = new Error(`HTTP ${res.status} ${urlStr}`);
    } catch (e) {
      if (e && e.isUnsafeRedirect) {
        traceReq(diag, urlStr, t0, e.httpStatus || 0, retries + 1, null, null, opts.method);
        throw e;
      }
      lastErr = e;
    }
  }
  traceReq(diag, urlStr, t0, 0, retries, proxy, lastErr, opts.method);
  throw lastErr || new Error(`request failed: ${urlStr}`);
}

async function getText(url, opts = {}) {
  // 登录 Cookie 只发给明确要求的请求；默认不带，避免误发给 GitHub 等第三方
  const headers = Object.assign({}, opts.headers || {});
  if (opts.cookie === true && !headers.Cookie) headers.Cookie = steamCookie();
  const res = await request(url, { ...opts, headers });
  return res.body.toString('utf8');
}


function formEncode(obj) {
  return Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
}

async function postForm(url, fields, opts = {}) {
  const body = Array.isArray(fields) ? fields.join('&') : formEncode(fields);
  const res = await request(url, {
    ...opts,
    method: 'POST',
    headers: Object.assign({
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json, text/plain, */*',
    }, opts.headers || {}),
    body,
  });
  return res.body.toString('utf8');
}

/** 只走指定代理做一次连通性测试（不自动回退直连） */
async function testProxy(raw, url = 'https://api.steampowered.com/ISteamWebAPIUtil/GetServerInfo/v1/', timeout = 10000) {
  const p = parseProxy(raw);
  if (!p) throw new Error('没有可用的代理：留空会跟随系统代理/VPN，但要确认系统代理或 VPN 已经开着');
  const t0 = Date.now();
  try {
    const res = await requestOnce(url, { timeout }, p);
    return { status: res.status, ms: Date.now() - t0 };
  } catch (e) {
    throw new Error(`代理不通或不是 HTTP 代理（${e.message}）：确认端口是 HTTP 代理，而不是 SOCKS`);
  }
}

module.exports = { request, getText, postForm, parseProxy, testProxy, currentProxy, steamCookie, setLoginCookie, hasLoginCookie, loginCookieFingerprint, UA, sleep};
