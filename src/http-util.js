'use strict';
/**
 * 主服务与下载中心共用的 HTTP 基础设施。
 *
 * 这里只放和业务无关的 I/O：JSON 响应、请求体读取。
 * 不要塞 token 校验、任务队列之类的东西，避免两个进程的依赖越缠越深。
 */

const MAX_BODY = 2 * 1024 * 1024;
const HARD_BODY = 16 * 1024 * 1024;

/**
 * 给 promise 套一个“整段操作”的截止时间。
 *
 * 只用于 HTTP 层这种“用户已经在等一个响应”的场景：底层请求（例如工坊翻页）
 * 可能由多次网络请求串起来，单次 timeout 加起来仍然很久；到点就先把响应发出去，
 * 前端就能立刻保留旧列表。底层 promise 仍在跑，必须挂上 then/catch，
 * 否则超时后才失败会变成 unhandledRejection。
 */
function withDeadline(promise, ms, message = '操作超时', code = 'DEADLINE_EXCEEDED') {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.code = code;
      err.timeout = true;
      reject(err);
    }, Math.max(1, Number(ms) || 1));
    promise.then(
      (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
      (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } },
    );
  });
}

function json(res, code, obj) {
  // 请求体超限时 req 可能已被 destroy，写响应不应再抛异常
  if (res.writableEnded || res.destroyed) return;
  // 已经发过响应头（例如 SSE / 代理已接管）时再 writeHead 会抛
  // ERR_HTTP_HEADERS_SENT；这里只收尾，不再尝试写第二份 JSON。
  if (res.headersSent) {
    try { res.end(); } catch { /* 连接已断 */ }
    return;
  }
  // 调用方已经把 JSON 序列化过（缓存里存的是字符串）时别再 stringify 一遍：
  // 大响应（工坊列表）每次多花 1~3 ms 主线程
  const body = typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 读取请求体。
 *
 * 超过 max 后先抛 413，但继续把剩余字节读掉：半途停读会让这条连接上的
 * 请求体与响应错位，keep-alive 复用的下一个请求会被 RST。
 * 超过 hard 才直接 destroy，避免异常客户端无限占资源。
 */
function readBody(req, { max = MAX_BODY, hard = HARD_BODY } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (!tooBig && size > max) {
        tooBig = true;
        const err = new Error('请求体过大');
        err.statusCode = 413;
        reject(err);
        req.resume();
      } else if (!tooBig) {
        chunks.push(c);
      }
      if (size > hard) req.destroy();
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * 从 query 里取整数参数：缺失/非法一律回落默认值，再夹到 [min, max]。
 * `?perPage=abc` 的 parseInt 是 NaN，直接传进上游会拼出 `numperpage=NaN`。
 */
function intParam(u, name, dflt, min, max) {
  const raw = u.searchParams.get(name);
  const n = Number.parseInt(raw == null ? '' : raw, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

module.exports = { json, readBody, withDeadline, intParam, MAX_BODY, HARD_BODY };
