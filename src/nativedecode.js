/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * Rust 解码 addon 桥（librustdecode.so，N-API）。
 *
 * 把 VZip(LZMA) / VZstd(zstd) 分块解码从 wasm 换成 native。addon 是「增强」而非「必需」：
 * 加载失败、找不到文件、或单块解码抛错，都返回 null，由调用方回退 wasm / 内置 JS 实现，
 * 绝不让「想省 CPU」这件事把下载搞挂。
 *
 * 探测顺序（第一个能用的胜出）：
 *   1. 环境变量 WEM_NATIVE_LIB_DIR（JNI 传入的原生库目录）
 *   2. 从 /proc/self/maps 反查 libnode.so 的加载目录（预编译 libwempkg-node.so 可能没设环境变量）
 *   3. LD_LIBRARY_PATH 里的每个目录
 *
 * 每个目录里先找 librustdecode.so，再找 librustdecode.node。
 * 加载方式按扩展名分派：.node 走 require；.so 走 process.dlopen。
 * 不能对 .so 先 require：require 不认 .so 扩展名，会把它当 JS 源码读一遍再抛 SyntaxError
 *（4 MB 的 ELF 白读一遍，还把 lastError 污染成看不懂的语法错误）。
 */

const fs = require('fs');
const path = require('path');

const IN_MAIN_THREAD = (() => {
  try { return require('worker_threads').isMainThread; } catch { return true; }
})();

let probe; // undefined = 未探测；null = 不可用；object = addon 模块
let lastError = null;

/**
 * 主线程是否已经尝试过加载 native addon（无论成败）—— 用环境变量把这件事传给 worker。
 * 为什么必须主线程先加载：napi-rs 2.x 的 N-API 多 env 机制有个确定的段错误 ——
 * 「第一个注册的 env」如果是 worker 线程，该 worker 退出/销毁时整个进程直接 SIGSEGV，
 * 没有任何 Rust panic / JS 报错文本（宿主 Node 22 上单个 worker dlopen 后一退出就能复现；
 * 主线程先 dlopen 后，worker 反复建/停/退出都干净）。
 * 第一个 env 由主线程（长生命周期）注册后，worker 再 dlopen 只是给它自己的 env 登记，不会崩。
 * 模块变量不跨线程共享，所以走 process.env（worker 创建时继承父线程当时的 env 副本）。
 */
const MAIN_READY_ENV = 'WEM_NATIVE_MAIN_READY';

/** 安卓原生库目录候选（与 rusttex.js 同一套逻辑） */
function androidNativeDirs() {
  const dirs = [];
  const add = (d) => { if (d && dirs.indexOf(d) === -1) dirs.push(d); };
  if (process.env.WEM_NATIVE_LIB_DIR) add(process.env.WEM_NATIVE_LIB_DIR);
  if (process.platform === 'android') {
    try {
      const maps = fs.readFileSync('/proc/self/maps', 'utf8');
      for (const line of maps.split('\n')) {
        const m = line.match(/(\/\S*\/lib\/[^/]+\/libnode\.so)/);
        if (m) add(path.dirname(m[1]));
      }
    } catch { /* ignore */ }
  }
  for (const d of String(process.env.LD_LIBRARY_PATH || '').split(':')) add(d);
  return dirs;
}

/** addon 模块形状（含有解压函数才算加载成功） */
function usable(m) {
  return !!(m && (typeof m.lzmaDecompress === 'function' || typeof m.zstdDecompress === 'function'));
}

/** 单个候选路径试加载；返回可用的 addon 模块，否则 null（lastError 留作诊断） */
function tryLoad(p) {
  if (/\.node$/i.test(p)) {
    // .node：标准 Node 原生扩展，require 即可
    try {
      const m = require(p);
      if (usable(m)) return m;
    } catch (e) {
      lastError = e;
    }
    return null;
  }
  // .so：require 会把 ELF 当 JS 读（抛 SyntaxError），直接走 process.dlopen
  try {
    const m = { exports: {} };
    process.dlopen(m, p);
    if (usable(m.exports)) return m.exports;
  } catch (e) {
    lastError = e;
  }
  return null;
}

function load() {
  if (probe !== undefined) return probe;
  probe = null;
  // worker 不许抢在主线程前面 dlopen：否则它就成了「第一个注册的 env」，
  // 这条线程一退出进程就段错误（详见 MAIN_READY_ENV 的注释）。回退 wasm 即可。
  if (!IN_MAIN_THREAD && process.env[MAIN_READY_ENV] !== '1') {
    lastError = new Error('主线程尚未加载 native 解码（worker 不抢先注册 N-API env）');
    return probe;
  }
  try {
    for (const dir of androidNativeDirs()) {
      for (const name of ['librustdecode.so', 'librustdecode.node']) {
        const p = path.join(dir, name);
        let exists = false;
        try { exists = fs.existsSync(p); } catch { /* ignore */ }
        if (!exists) continue;
        const m = tryLoad(p);
        if (m) {
          probe = m;
          if (IN_MAIN_THREAD) {
            process.env[MAIN_READY_ENV] = '1';
            console.log('  解码加速：librustdecode（Rust native）就绪 @ ' + p);
          }
          return probe;
        }
      }
    }
    if (IN_MAIN_THREAD && lastError) {
      console.log('  解码加速：librustdecode 不可用，回退 wasm/JS（' + (lastError.message || lastError) + '）');
    }
  } catch (e) {
    lastError = e;
  }
  if (IN_MAIN_THREAD) process.env[MAIN_READY_ENV] = '0';
  return null;
}

/** VZip 单块 LZMA 解码；不可用或失败返回 null */
function lzmaDecompress(alone, size) {
  const m = load();
  if (!m || typeof m.lzmaDecompress !== 'function') return null;
  try {
    return m.lzmaDecompress(alone, size);
  } catch (e) {
    return null;
  }
}

/** VZstd 单块 zstd 解码；不可用或失败返回 null */
function zstdDecompress(compressed, size) {
  const m = load();
  if (!m || typeof m.zstdDecompress !== 'function') return null;
  try {
    return m.zstdDecompress(compressed, size);
  } catch (e) {
    return null;
  }
}

/** Steam 分块 AES-256-CBC 解密（前 16 字节 ECB 解 IV）；不可用或失败返回 null */
function decryptChunk(input, key) {
  const m = load();
  if (!m || typeof m.decryptChunk !== 'function') return null;
  try {
    return m.decryptChunk(input, key);
  } catch (e) {
    return null;
  }
}

/** SHA-1（小写 hex）；不可用或失败返回 null */
function sha1Hex(data) {
  const m = load();
  if (!m || typeof m.sha1Hex !== 'function') return null;
  try {
    return m.sha1Hex(data);
  } catch (e) {
    return null;
  }
}


/** 增量 CRC32（与 zip.js crc32Update 同语义）；不可用返回 null */
function crc32Update(crc, data) {
  const m = load();
  if (!m || typeof m.crc32Update !== 'function') return null;
  try {
    return m.crc32Update(crc >>> 0, data) >>> 0;
  } catch (e) {
    return null;
  }
}

/** 整块 CRC32（标准 IEEE）；不可用返回 null */
function crc32(data) {
  const m = load();
  if (!m || typeof m.crc32 !== 'function') return null;
  try {
    return m.crc32(data) >>> 0;
  } catch (e) {
    return null;
  }
}

/** HTTPS 直连收包（rustls + ring）是否可用 */
function fetchAvailable() {
  const m = load();
  return !!(m && typeof m.fetchHttpsStart === 'function' && typeof m.fetchHttpsSync === 'function');
}

/** N-API 的 timeout 参数是 u32；超时上限夹紧并取整，避免非法值在绑定层抛类型错误 */
function fetchTimeoutMs(idleTimeoutMs) {
  const n = Number(idleTimeoutMs);
  const ms = Number.isFinite(n) && n > 0 ? Math.round(n) : 10000;
  return Math.max(1000, Math.min(0xffffffff, ms));
}

/** 同步 HTTPS GET（只在一次性收包基准线程里用：量的是当前线程 CPU）；失败抛错 */
function fetchHttpsSync(req, idleTimeoutMs) {
  const m = load();
  if (!m || typeof m.fetchHttpsSync !== 'function') throw new Error('native TLS fetch 不可用');
  return m.fetchHttpsSync(String(req.hostname || ''), Number(req.port) || 443, String(req.path || '/'),
    String(req.vhost || req.hostname || ''), fetchTimeoutMs(idleTimeoutMs),
    Number(req.family) === 0 ? 0 : 4);
}

/** 异步 HTTPS GET（独立 Rust 线程 + TSFN 回调，返回 Promise）；失败 reject */
function fetchHttpsAsync(req, idleTimeoutMs) {
  const m = load();
  if (!m || typeof m.fetchHttpsStart !== 'function') {
    return Promise.reject(new Error('native TLS fetch 不可用'));
  }
  return new Promise((resolve, reject) => {
    try {
      m.fetchHttpsStart(String(req.hostname || ''), Number(req.port) || 443, String(req.path || '/'),
        String(req.vhost || req.hostname || ''), fetchTimeoutMs(idleTimeoutMs),
        Number(req.family) === 0 ? 0 : 4, (ev) => {
          // 兼容旧版/误包装的回调载荷：N-API TSFN 回调必须直接给事件对象，
          // 若被包成单元素数组则先拆一层，避免真实错误被通用文案覆盖。
          if (Array.isArray(ev) && ev.length === 1) ev = ev[0];
          if (ev && ev.ok) resolve(ev);
          else reject(new Error((ev && ev.error) || 'native TLS fetch 失败'));
        });
    } catch (e) {
      reject(e);
    }
  });
}

module.exports = {
  load, lzmaDecompress, zstdDecompress, decryptChunk, sha1Hex,
  crc32Update, crc32, fetchAvailable, fetchHttpsSync, fetchHttpsAsync,
};
