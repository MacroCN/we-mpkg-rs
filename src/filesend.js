// @ts-check
'use strict';
/**
 * 本地文件流式响应（支持 Range / HEAD / If-Range）。
 * 下载中心与附近分享共用一份，避免两边各自实现 Range 语义走样。
 */
const fs = require('fs');
const path = require('path');
const { Transform } = require('stream');
const { parseRangeStrict } = require('./range');

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {string} file
 * @param {{onBytes?: (n:number)=>void, headers?: Record<string,string>}} [opts]
 */
function sendFile(req, res, file, opts = {}) {
  if (res.destroyed || res.writableEnded) return;
  let st;
  try { st = fs.statSync(file); } catch { res.writeHead(404); return res.end('Not Found'); }
  if (!st.isFile()) { res.writeHead(404); return res.end('Not Found'); }

  const size = st.size;
  const etag = `"${size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const lastModified = st.mtime.toUTCString();
  const name = encodeURIComponent(path.basename(file));
  const headers = Object.assign({
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${name}"; filename*=UTF-8''${name}`,
    'Accept-Ranges': 'bytes',
    'ETag': etag,
    'Last-Modified': lastModified,
  }, opts.headers || {});

  const rawRange = req.headers.range;
  const ifRange = String(req.headers['if-range'] || '').trim();
  const rangeHeader = rawRange && (!ifRange || ifRange === etag || ifRange === lastModified) ? rawRange : '';
  const parsed = rangeHeader
    ? parseRangeStrict(rangeHeader, size, { multi: 'refuse', eof: 'strict' })
    : null;
  let range = null;
  if (parsed) {
    if (parsed.ok) range = parsed.range;
    else if (parsed.ok === false && parsed.reason === 'unsatisfiable') {
      res.writeHead(416, Object.assign({}, headers, { 'Content-Range': `bytes */${size}`, 'Content-Length': '0' }));
      return res.end();
    }
  }

  const headOnly = req.method === 'HEAD';
  if (range) {
    res.writeHead(206, Object.assign({}, headers, {
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Content-Length': String(range.end - range.start + 1),
    }));
    if (headOnly) return res.end();
  } else {
    res.writeHead(200, Object.assign({}, headers, { 'Content-Length': String(size) }));
    if (headOnly) return res.end();
  }

  const stream = range
    ? fs.createReadStream(file, { start: range.start, end: range.end })
    : fs.createReadStream(file);
  stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
  res.on('close', () => { try { stream.destroy(); } catch { /* ignore */ } });
  if (typeof opts.onBytes === 'function') {
    let sent = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        sent += chunk.length;
        try { opts.onBytes(sent); } catch { /* 观测失败不能影响下载 */ }
        cb(null, chunk);
      },
    });
    stream.pipe(counter).pipe(res);
  } else {
    stream.pipe(res);
  }
}

module.exports = { sendFile };