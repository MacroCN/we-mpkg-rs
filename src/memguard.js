'use strict';
/**
 * 低内存设备保护：读取 /proc/meminfo（拿不到时退回 os 总量/可用量），
 * 在纹理批量转换与视频转码前决定是否收紧单张解码预算与批大小。
 */
const fs = require('fs');
const os = require('os');

function toBytes(kb) {
  const n = Number(kb);
  return Number.isFinite(n) && n > 0 ? n * 1024 : 0;
}

/** @returns {{totalBytes:number, availableBytes:number, source:string}} */
function readMemory() {
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    const total = /^MemTotal:\s+(\d+)\s+kB/m.exec(text);
    const avail = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
    const free = /^MemFree:\s+(\d+)\s+kB/m.exec(text);
    const buffers = /^Buffers:\s+(\d+)\s+kB/m.exec(text);
    const cached = /^Cached:\s+(\d+)\s+kB/m.exec(text);
    if (total) {
      const totalBytes = toBytes(total[1]);
      let availableBytes = avail ? toBytes(avail[1]) : 0;
      if (!availableBytes) availableBytes = toBytes(free && free[1]) + toBytes(buffers && buffers[1]) + toBytes(cached && cached[1]);
      if (totalBytes > 0) return { totalBytes, availableBytes, source: 'proc' };
    }
  } catch { /* 非 Linux / 权限问题走 os 兜底 */ }
  try {
    const totalBytes = Number(os.totalmem()) || 0;
    const availableBytes = Number(os.freemem()) || 0;
    if (totalBytes > 0) return { totalBytes, availableBytes, source: 'os' };
  } catch { /* ignore */ }
  return { totalBytes: 0, availableBytes: 0, source: '' };
}

/**
 * 是否处于低内存状态：
 *  - 可用内存 < 384 MB；或
 *  - 设备总内存 <= 3 GB 且可用比例 < 15%；或
 *  - 可用比例 < 8%。
 */
function lowMemoryInfo(mem) {
  const m = mem || readMemory();
  const total = m.totalBytes;
  const avail = m.availableBytes;
  if (!(total > 0) || !(avail >= 0)) return { low: false, totalBytes: total, availableBytes: avail, reason: '' };
  const ratio = avail / total;
  if (avail < 384 * 1024 * 1024) return { low: true, ...m, ratio, reason: `可用内存仅 ${(avail / 1048576).toFixed(0)} MB` };
  if (total <= 3 * 1024 * 1024 * 1024 && ratio < 0.15) return { low: true, ...m, ratio, reason: `设备总内存 ${(total / 1073741824).toFixed(1)} GB，可用 ${(ratio * 100).toFixed(0)}%` };
  if (ratio < 0.08) return { low: true, ...m, ratio, reason: `可用内存比例仅 ${(ratio * 100).toFixed(0)}%` };
  return { low: false, ...m, ratio, reason: '' };
}

module.exports = { readMemory, lowMemoryInfo };