'use strict';
/**
 * 主服务与下载中心共用的 HTTP 基础设施。
 *
 * 这里只放和业务无关的 I/O：JSON 响应、请求体读取。
 * 不要塞 token 校验、任务队列之类的东西，避免两个进程的依赖越缠越深。
 */

const MAX_BODY = 2 * 1024 * 1024;
const HARD_BODY = 16 * 1024 * 1024;

function json(res, code, obj) {
  // 请求体超限时 req 可能已被 destroy，写响应不应再抛异常
  if (res.writableEnded || res.destroyed) return;
  // 已经发过响应头（例如 SSE / 代理已接管）时再 writeHead 会抛
  // ERR_HTTP_HEADERS_SENT；这里只收尾，不再尝试写第二份 JSON。
  if (res.headersSent) {
    try { res.end(); } catch { /* 连接已断 */ }
    return;
  }
  const body = JSON.stringify(obj);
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

module.exports = { json, readBody, MAX_BODY, HARD_BODY };
