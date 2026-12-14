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

const PIECE = 64 * 1024;

// 三种「TLS 里真会用到的」AEAD：手机如果没走 AES 硬件指令，OpenSSL 会优先协商
// ChaCha20-Poly1305（它不依赖 AES 指令），此时只测 AES 会完全看错方向。
const SUITES = [
  { name: 'aes-128-gcm', keyLen: 16, ivLen: 12 },
  { name: 'aes-256-gcm', keyLen: 32, ivLen: 12 },
  { name: 'chacha20-poly1305', keyLen: 32, ivLen: 12 },
];
const KEY = Buffer.alloc(32, 1);
const IV = Buffer.alloc(12, 2);

/**
 * 生成一段密文（不计入计时）。
 * @param {string} name @param {number} keyLen @param {number} ivLen @param {number} bytes
 */
function seal(name = 'aes-256-gcm', keyLen = 32, ivLen = 12, bytes = 4 * 1024 * 1024) {
  const c = crypto.createCipheriv(name, KEY.subarray(0, keyLen), IV.subarray(0, ivLen));
  const out = [c.update(Buffer.alloc(bytes, 7)), c.final()];
  // GCM / Poly1305 的 tag 要用 getAuthTag 取，Node 的类型定义里它不在 Cipher 上
  const tag = /** @type {any} */ (c).getAuthTag();
  return { data: Buffer.concat(out), tag };
}

/**
 * 解一段密文，返回耗时（毫秒）。
 * @param {Buffer} data @param {Buffer} tag
 */
function openOnce(data, tag, name = 'aes-256-gcm', keyLen = 32, ivLen = 12) {
  const t0 = process.hrtime.bigint();
  const d = crypto.createDecipheriv(name, KEY.subarray(0, keyLen), IV.subarray(0, ivLen));
  /** @type {any} */ (d).setAuthTag(tag);
  let off = 0;
  while (off < data.length) {
    const n = Math.min(PIECE, data.length - off);
    d.update(data.subarray(off, off + n));
    off += n;
  }
  d.final();
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

/**
 * 单个 AEAD 套件的解密速度（MB/s），不支持的返回 null。
 * @param {{name:string,keyLen:number,ivLen:number}} suite @param {number} bytes
 */
function benchSuite(suite, bytes) {
  try {
    const { data, tag } = seal(suite.name, suite.keyLen, suite.ivLen, bytes);
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const ms = openOnce(data, tag, suite.name, suite.keyLen, suite.ivLen);
      if (ms < best) best = ms;
    }
    return { name: suite.name, msPerMb: best / (bytes / 1048576) };
  } catch (e) {
    return { name: suite.name, error: e && e.message ? e.message : String(e) };
  }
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

/**
 * @typedef {{ name: string, msPerMb?: number, error?: string }} SuiteResult
 * @typedef {{ suites: SuiteResult[], msPerMb: number, fastest: string, mb: number,
 *   openssl: string, cpuAes: boolean|null }} BenchResult
 */
/** @type {BenchResult|null} */
let cached = null;


/**
 * Steam 分块用的是 **AES-256-CBC**（不是 GCM），这部分是我们自己的代码在解，
 * 也是唯一有可能搬到原生层去绕开 OpenSSL 的一段。它的绝对值直接决定「值不值得搬」。
 * 按真实形态测：每 1 MB 一块、单次 update（IV 每块独立，含首块 IV 拷贝）。
 * @param {number} [mb]
 */
function benchCbc(mb = 4) {
  try {
    const key = Buffer.alloc(32, 3);
    const iv = Buffer.alloc(16, 4);
    const bytes = Math.max(1, Math.round(mb)) * 1024 * 1024;
    const c = crypto.createCipheriv('aes-256-cbc', key, iv);
    const ct = Buffer.concat([c.update(Buffer.alloc(bytes, 7)), c.final()]);
    const out = Buffer.allocUnsafe(bytes);
    let best = Infinity;
    const CH = 1024 * 1024;
    for (let i = 0; i < 3; i++) {
      const t0 = process.hrtime.bigint();
      for (let o = 0; o < ct.length; o += CH) {
        const n = Math.min(CH, ct.length - o);
        const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
        d.setAutoPadding(false);
        /** @type {any} */ (d).update(ct.subarray(o, o + n), out.subarray(o, o + n));
        d.final();
      }
      best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
    }
    return { name: 'aes-256-cbc（分块解密）', msPerMb: best / (bytes / 1048576) };
  } catch (e) {
    return { name: 'aes-256-cbc（分块解密）', error: e && e.message ? e.message : String(e) };
  }
}

/**
 * 跑一次基准（多次取最快，避免被调度抖动污染）。
 * @param {number} [mb] 测多少 MB
 * @returns {BenchResult}
 */
function aesBench(mb = 4) {
  if (cached) return cached;
  const bytes = Math.max(1, Math.round(mb)) * 1024 * 1024;
  /** @type {SuiteResult[]} */
  const suites = SUITES.map((x) => benchSuite(x, bytes));
  suites.push(benchCbc(bytes / 1048576));
  const ok = suites.filter((x) => typeof x.msPerMb === 'number');
  const fastest = ok.sort((a, b) => Number(a.msPerMb) - Number(b.msPerMb))[0] || null;
  cached = {
    suites,
    msPerMb: fastest ? Number(fastest.msPerMb) : 0,
    fastest: fastest ? fastest.name : '',
    mb: bytes / 1048576,
    openssl: String(process.versions.openssl || '?'),
    cpuAes: cpuAes(),
  };
  return cached;
}

/** 诊断日志用的一行 */
function report() {
  const r = aesBench();
  const parts = r.suites.map((x) => (typeof x.msPerMb === 'number'
    ? `${x.name} ${x.msPerMb.toFixed(2)} ms/MB≈${x.msPerMb > 0 ? (1000 / x.msPerMb).toFixed(0) : '?'} MB/s`
    : `${x.name} 不可用（${x.error}）`));
  const slow = r.msPerMb > 5;
  return `  本机 AEAD 解密：${parts.join(' ／ ')}`
    + `${slow ? '（疑似没有硬件加速：纯 C 实现的量级）' : ''}`
    + `\n    基准：${r.mb} MB / ${PIECE / 1024} KB 分片，openssl ${r.openssl}`
    + `，cpu aes=${r.cpuAes === null ? '未知' : (r.cpuAes ? 'yes' : 'no')}`;
}

/** 测试用：清缓存 / 直接测指定大小 */
function reset() { cached = null; }

module.exports = { aesBench, report, reset, seal, openOnce, benchSuite, cpuAes, PIECE, SUITES };
