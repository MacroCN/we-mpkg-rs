// @ts-check
/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 本机 AES-GCM 解密速度自检（只跑一次，只在诊断模式）。
 *
 * 为什么要它：诊断包里下载段主线程 13.9 ms/MB，扣掉我们自己的收包拷贝、落盘、
 * 进度记账之后，剩下的 13 ms/MB 全在 Node 内部（TLS 解密 + HTTP 解析）。
 * 13 ms/MB 意味着解密只有约 75 MB/s —— 这个数字对 2020 年后的手机核极其可疑：
 * ARMv8 的 AES 指令集做 AES-256-GCM 通常是 1~2 GB/s（1 MB 约 0.5~1 ms）。
 * 如果实测真的是 10 ms/MB 级别，那说明这台设备上的 libnode 的 OpenSSL 没走
 * 硬件指令（cross-compile 时常因为探测不到 armcap 而退回纯 C 实现）。
 *
 * 这个结论直接决定下一步值不值得做结构性改造：把 HTTPS 收包整体搬进 worker
 * 线程做不到「只分摊解密」，而要做到多核并行解密，代价是每个 worker 各持一条
 * TLS 连接、各自的连接池/重试/超时/日志都得重写一遍 —— 但如果根因是「没走硬件
 * 加速」，那换一个编译配置就快一个数量级，总 CPU 是真降，比搬线程划算得多。
 *
 * 参数贴近真实场景：AES-256-GCM、12 字节 IV、16 字节 tag、64 KB 分片
 * （TLS 记录上限 16 KB，但 JS 里我们看到的回调粒度就是十几 KB 到几十 KB）。
 */

const crypto = require('crypto');
const fs = require('fs');

const KEY = Buffer.alloc(32, 1);
const IV = Buffer.alloc(12, 2);
const PIECE = 64 * 1024;

/**
 * 生成一段密文（不计入计时）。
 * @param {number} bytes
 */
function seal(bytes) {
  const c = crypto.createCipheriv('aes-256-gcm', KEY, IV);
  const out = [c.update(Buffer.alloc(bytes, 7)), c.final()];
  return { data: Buffer.concat(out), tag: c.getAuthTag() };
}

/**
 * 解一段密文，返回耗时（毫秒）。
 * @param {Buffer} data @param {Buffer} tag
 */
function openOnce(data, tag) {
  const t0 = process.hrtime.bigint();
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, IV);
  d.setAuthTag(tag);
  let off = 0;
  while (off < data.length) {
    const n = Math.min(PIECE, data.length - off);
    d.update(data.subarray(off, off + n));
    off += n;
  }
  d.final();
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

/** 从 /proc/cpuinfo 里读 CPU 是否带 aes 指令（安卓可以读，读不到返回 null） */
function cpuAes() {
  try {
    const txt = fs.readFileSync('/proc/cpuinfo', 'utf8');
    const m = /^Features\s*:\s*(.+)$/mi.exec(txt);
    if (!m) return null;
    return /\baes\b/.test(m[1]);
  } catch {
    return null;
  }
}

let cached = null;

/**
 * 跑一次基准（多次取最快，避免被调度抖动污染）。
 * @param {number} [mb] 测多少 MB
 * @returns {{ msPerMb: number, mb: number, openssl: string, cpuAes: boolean|null }}
 */
function aesBench(mb = 4) {
  if (cached) return cached;
  const bytes = Math.max(1, Math.round(mb)) * 1024 * 1024;
  const { data, tag } = seal(bytes);
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const ms = openOnce(data, tag);
    if (ms < best) best = ms;
  }
  cached = {
    msPerMb: best / (bytes / 1048576),
    mb: bytes / 1048576,
    openssl: String(process.versions.openssl || '?'),
    cpuAes: cpuAes(),
  };
  return cached;
}

/** 诊断日志用的一行 */
function report() {
  const r = aesBench();
  const speed = r.msPerMb > 0 ? (1000 / r.msPerMb).toFixed(0) : '?';
  const hint = r.msPerMb > 5
    ? '（疑似未走 AES 硬件指令：纯 C 实现的量级）'
    : '（走硬件指令的正常量级）';
  return `  本机 AES-GCM：${r.msPerMb.toFixed(2)} ms/MB ≈ ${speed} MB/s${hint}`
    + `（${r.mb} MB / ${PIECE / 1024} KB 分片，openssl ${r.openssl}`
    + `，cpu aes=${r.cpuAes === null ? '未知' : (r.cpuAes ? 'yes' : 'no')}）`;
}

/** 测试用：清缓存 / 直接测指定大小 */
function reset() { cached = null; }

module.exports = { aesBench, report, reset, seal, openOnce, cpuAes, PIECE };
