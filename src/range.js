// @ts-check
'use strict';
/**
 * HTTP Range 解析（单段）。
 *
 * 播放（videoplay）与成品下载（dlhub）原来各写了一份，语义还不一致：
 *   - 播放那份遇到 `bytes=size-`（EOF 探测）会把 start 夹到最后一个字节，因为它知道
 *     Media3 收到 416 会直接判 IO_BAD_HTTP_STATUS、播放当场结束；多段 Range 取第一段。
 *   - 下载那份按 RFC 回 416，多段则整份重发（断点续传工具用不到 multipart）。
 * 两处各自演进，改一处忘另一处的隐患在这儿。现在合并成一份实现 + 两套显式档位，
 * 差异从「两坨代码碰巧不一样」变成「参数里写明的不一样」。
 *
 * 公共语义：
 *   - `bytes=0-` / `bytes=-500` 都支持；`end` 超出文件末尾夹到 size-1；
 *   - size 为 0、语法不对、start > end 一律不可满足。
 *
 * 档位（第三参数 opts）：
 *   - multi: 'first'（默认）多段取第一段 | 'refuse' 多段当作没带 Range（整份发）
 *   - eof:   'clamp'（默认）start === size 夹到最后一个字节 | 'strict' 判不可满足（416）
 */

/**
 * @param {string|undefined|null} header Range 头
 * @param {number} size 文件总长
 * @param {{multi?:'first'|'refuse', eof?:'clamp'|'strict', [k:string]:any}} [opts]
 * @returns {{start:number, end:number, partial:true}|null}
 */
function parseRange(header, size, opts) {
  const r = parseRangeStrict(header, size, opts);
  return r.ok ? r.range : null;
}

/**
 * @param {string|undefined|null} header
 * @param {number} size
 * @param {{multi?:'first'|'refuse', eof?:'clamp'|'strict', [k:string]:any}} [opts]
 * @returns {{ok:true, range:{start:number,end:number,partial:true}}
 *   | {ok:false, reason:'empty'|'syntax'|'multi'|'unsatisfiable', detail?:string}}
 */
function parseRangeStrict(header, size, opts) {
  const o = opts || {};
  if (!header) return { ok: false, reason: 'empty' };
  const raw = String(header).trim();
  const m = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!m) {
    // 多段（带逗号）单独标出来：调用方可以选择取第一段，也可以整份发
    if (/,/.test(raw) && /^bytes=/i.test(raw)) {
      if (o.multi === 'refuse') return { ok: false, reason: 'multi', detail: raw };
      const first = raw.split(',')[0].trim();
      const m1 = /^bytes=(\d*)-(\d*)$/i.exec(first);
      if (m1) return parseRangeStrict(first, size, { multi: 'refuse', eof: o.eof });
      return { ok: false, reason: 'syntax', detail: raw };
    }
    return { ok: false, reason: 'syntax', detail: raw };
  }
  const [, a, b] = m;
  if (!a && !b) return { ok: false, reason: 'syntax', detail: raw };
  if (!(size > 0)) return { ok: false, reason: 'unsatisfiable', detail: '空文件' };

  let start;
  let end;
  if (!a) {
    // bytes=-N：最后 N 字节
    const n = parseInt(b, 10);
    if (!n) return { ok: false, reason: 'unsatisfiable', detail: 'bytes=-0' };
    start = Math.max(0, size - n);
    end = size - 1;
    return { ok: true, range: { start, end, partial: true } };
  }

  start = parseInt(a, 10);
  end = b === '' ? size - 1 : parseInt(b, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return { ok: false, reason: 'syntax', detail: raw };
  }
  if (start === size && o.eof !== 'strict') {
    // 把末尾当独占下标：夹到最后一个字节。代价是多读 1 字节，
    // 换来的是播放器能正常收尾（Media3 对 416 的处理是直接结束播放）。
    start = size - 1;
    end = size - 1;
  } else if (start > end || start >= size) {
    return { ok: false, reason: 'unsatisfiable', detail: `start=${start} size=${size}` };
  }
  end = Math.min(end, size - 1);
  return { ok: true, range: { start, end, partial: true } };
}

module.exports = { parseRange, parseRangeStrict };
