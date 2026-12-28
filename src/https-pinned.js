// @ts-check
'use strict';
/**
 * 带证书指纹固定的最小 HTTPS 客户端。
 *
 * Node 的 https/tls 在 rejectUnauthorized:false 时不会调用 checkServerIdentity，
 * 没法靠它做 pin；这里直接在 tls.connect 的 secureConnect 回调里先核对
 * 对端证书 DER 的 SHA-256，匹配后才把 HTTP 请求写进 socket，
 * 因而不会出现「先发出令牌再发现证书不对」的情况。
 *
 * 只服务于我们自己的附近分享服务：HTTP/1.1、非 chunked（服务端带 Content-Length）、
 * Connection: close。不支持重定向/代理/压缩。
 */
const tls = require('tls');
const { PassThrough } = require('stream');
const { fingerprintMatches } = require('./nearshare-tls');
const discovery = require('./nearshare-discovery');

const MAX_HEADER_BYTES = 64 * 1024;

/**
 * @typedef {Object} PinnedResponse
 * @property {number} statusCode
 * @property {Record<string,string>} headers 小写 header 名
 * @property {import('stream').PassThrough} stream 响应体
 * @property {import('tls').TLSSocket} socket
 * @property {() => void} destroy
 */

/**
 * 发一个 GET/HEAD/POST 请求，校验对端证书指纹。
 * 目标为局域网 IPv4 时自动绑定同网段本机地址作为源地址：手机连无互联网的
 * Wi-Fi/热点、系统仍以蜂窝为默认网络时，避免直连流量被默认路由或 VPN 分走。
 * @param {{host:string, port:number, path:string, method?:string, headers?:Record<string,string>, body?:string|Buffer, fingerprint:string, timeoutMs?:number, localAddress?:string}} opts
 * @returns {Promise<PinnedResponse>}
 */
function pinnedRequest(opts) {
  const host = String(opts && opts.host || '').trim();
  const explicitLocal = String(opts && opts.localAddress || '').trim();
  let autoLocal = '';
  if (!explicitLocal) {
    try { autoLocal = discovery.localAddressForPeer(host); } catch { autoLocal = ''; }
  }
  const localAddress = explicitLocal || autoLocal;
  if (!localAddress) return pinnedRequestOnce(opts, '');
  return pinnedRequestOnce(opts, localAddress).catch((err) => {
    // 部分 OEM 的多网络策略可能拒绝绑定非默认网络源地址；绑定型连接尚未发出任何数据就失败时，
    // 立刻回退到不绑定源地址的旧路径，避免把原本可直连的场景反而打坏。
    if (!explicitLocal && autoLocal && err
      && (err.code === 'EADDRNOTAVAIL' || err.code === 'EINVAL' || err.code === 'ENETUNREACH' || err.code === 'EHOSTUNREACH')) {
      return pinnedRequestOnce(opts, '');
    }
    throw err;
  });
}

function pinnedRequestOnce(opts, localAddress) {
  return new Promise((resolve, reject) => {
    const host = String(opts.host || '').trim();
    const port = Number(opts.port) || 0;
    const method = String(opts.method || 'GET').toUpperCase();
    const path = String(opts.path || '/');
    const fingerprint = String(opts.fingerprint || '').trim().toLowerCase();
    const body = opts.body == null ? null : (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body), 'utf8'));
    if (body && body.length > 1024 * 1024) {
      reject(new Error('请求体过大'));
      return;
    }
    if (!host || !port || !/^[0-9a-f]{64}$/.test(fingerprint)) {
      reject(new Error('分享地址或证书指纹无效'));
      return;
    }
    let settled = false;
    const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 15000);
    // 响应体空闲超时：响应头到达后连接定时器已清掉，若对端发一半停住，
    // 调用方的 for-await 会永远挂着；传 0 可显式关闭（测试/特殊流式场景）。
    const bodyIdleMs = opts.bodyIdleTimeoutMs === undefined
      ? 30000
      : Math.max(0, Number(opts.bodyIdleTimeoutMs) || 0);
    const socket = tls.connect({
      host,
      port,
      servername: 'we-mpkg-nearshare',
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1'],
      localAddress: localAddress || undefined,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      reject(new Error('连接发送端超时'));
    }, timeoutMs);
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    socket.once('error', fail);
    socket.once('close', () => {
      if (!settled) fail(new Error('连接被发送端关闭'));
    });
    socket.once('secureConnect', () => {
      try {
        const cert = socket.getPeerCertificate(true);
        if (!cert || !cert.raw || !fingerprintMatches(cert.raw, fingerprint)) {
          fail(new Error('发送端证书指纹不匹配，已拒绝连接'));
          return;
        }
      } catch (e) {
        fail(e);
        return;
      }
      const customHeaders = opts.headers || {};
      const lines = [`${method} ${path} HTTP/1.1`, `Host: ${host}:${port}`, 'Connection: close', 'Accept-Encoding: identity'];
      for (const [k, v] of Object.entries(customHeaders)) {
        if (!k || v == null) continue;
        const clean = String(v).replace(/[\r\n]/g, '');
        lines.push(`${k}: ${clean}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (body && body.length) socket.write(body);

      let buf = Buffer.alloc(0);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) {
          if (buf.length > MAX_HEADER_BYTES) {
            socket.removeListener('data', onData);
            fail(new Error('发送端响应头过大'));
          }
          return;
        }
        socket.removeListener('data', onData);
        socket.removeListener('error', fail);
        const headText = buf.subarray(0, sep).toString('latin1');
        const rest = buf.subarray(sep + 4);
        const headLines = headText.split('\r\n');
        const m = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(headLines[0] || '');
        if (!m) {
          fail(new Error('发送端响应格式无效'));
          return;
        }
        /** @type {Record<string,string>} */
        const headers = {};
        for (let i = 1; i < headLines.length; i++) {
          const line = headLines[i];
          const idx = line.indexOf(':');
          if (idx <= 0) continue;
          const key = line.slice(0, idx).trim().toLowerCase();
          const val = line.slice(idx + 1).trim();
          headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
        }
        if (/chunked/i.test(headers['transfer-encoding'] || '')) {
          socket.removeAllListeners('data');
          socket.destroy();
          fail(new Error('发送端响应不支持 chunked 编码'));
          return;
        }
        const lenHeader = headers['content-length'];
        const expectedLen = lenHeader == null ? -1 : Number(lenHeader);
        if (lenHeader != null && (!Number.isFinite(expectedLen) || expectedLen < 0)) {
          socket.destroy();
          fail(new Error('发送端 Content-Length 无效'));
          return;
        }
        const stream = new PassThrough();
        // 防止调用方尚未开始读取时，超时/断流 destroy(err) 触发未监听 error 导致进程崩溃；
        // async iterator / readJsonBody 仍会通过自己的 error 监听拿到同一个错误。
        stream.on('error', () => {});
        let sent = 0;
        let idleTimer = null;
        const clearIdle = () => {
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        };
        const failBody = (err) => {
          clearIdle();
          const e = err instanceof Error ? err : new Error(String(err));
          if (!stream.destroyed) stream.destroy(e);
          try { socket.destroy(); } catch { /* ignore */ }
        };
        const armIdle = () => {
          if (!bodyIdleMs) return;
          clearIdle();
          idleTimer = setTimeout(() => {
            idleTimer = null;
            failBody(new Error('读取发送端响应超时'));
          }, bodyIdleMs);
          if (idleTimer.unref) idleTimer.unref();
        };
        const finishBody = () => {
          clearIdle();
          if (!stream.writableEnded) stream.end();
          socket.destroy();
        };
        const pump = (data) => {
          armIdle();
          const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
          if (expectedLen >= 0) {
            const room = expectedLen - sent;
            if (room <= 0) return;
            const take = b.subarray(0, Math.min(room, b.length));
            sent += take.length;
            if (!stream.write(take)) {
              socket.pause();
              stream.once('drain', () => { armIdle(); socket.resume(); });
            }
            if (sent >= expectedLen) finishBody();
          } else {
            sent += b.length;
            if (!stream.write(b)) {
              socket.pause();
              stream.once('drain', () => { armIdle(); socket.resume(); });
            }
          }
        };
        stream.once('close', clearIdle);
        socket.once('close', clearIdle);
        armIdle();
        if (rest.length) pump(rest);
        if (expectedLen >= 0 && sent >= expectedLen) {
          // rest 已经覆盖完整响应体，不必再等 socket 关闭
          if (!stream.writableEnded) stream.end();
          socket.destroy();
        } else if (method === 'HEAD' || expectedLen === 0) {
          if (!stream.writableEnded) stream.end();
          socket.destroy();
        } else {
          socket.on('data', pump);
          socket.once('end', () => {
            clearIdle();
            if (!stream.writableEnded) stream.end();
          });
          socket.once('close', () => {
            clearIdle();
            if (!stream.writableEnded) stream.end();
          });
        }
        socket.once('error', (e) => {
          clearIdle();
          if (!stream.destroyed) stream.destroy(e);
        });
        clearTimeout(timer);
        settled = true;
        resolve({
          statusCode: Number(m[1]),
          headers,
          stream,
          socket,
          destroy: () => {
            clearIdle();
            try { socket.destroy(); } catch { /* ignore */ }
            if (!stream.destroyed) stream.destroy();
          },
        });
      };
      socket.on('data', onData);
    });
  });
}

/**
 * 读取一个有限 JSON 响应（上限 2MB）。
 * pinnedRequest 的超时只覆盖到收到响应头；这里用总超时兜底响应体，
 * 避免对端发完响应头后停住，调用方永远挂在 for-await 上。
 * @param {PinnedResponse} resp
 * @param {number} [maxBytes]
 * @param {number} [timeoutMs]
 */
async function readJsonBody(resp, maxBytes = 2 * 1024 * 1024, timeoutMs = 15000) {
  const ms = Math.max(1, Number(timeoutMs) || 15000);
  const chunks = [];
  let size = 0;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { resp.destroy(); } catch { /* ignore */ }
      reject(new Error('读取发送端响应超时'));
    }, ms);
  });
  const readPromise = (async () => {
    for await (const chunk of resp.stream) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += b.length;
      if (size > maxBytes) {
        resp.destroy();
        throw new Error('响应体过大');
      }
      chunks.push(b);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('发送端返回的不是有效 JSON');
    }
  })();
  // readPromise 始终由 race 接管，超时后 stream 被销毁产生的拒绝不会成为未处理异常
  readPromise.catch(() => {});
  try {
    return await Promise.race([readPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = { pinnedRequest, readJsonBody };