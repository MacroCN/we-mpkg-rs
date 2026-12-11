/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 解码线程：只做「密文分块 → 明文」，不碰网络、不碰磁盘、不碰 Steam 会话。
 *
 * 为什么整条链都放进来（解密 → 解压 → sha1）：
 * 这三段都是纯 CPU（设备实测 AES 3.8 / LZMA 69 / sha1 1.2 ms/MB），
 * 留在 Node 主线程就是「一个大核被钉满、界面卡、手机烫」。
 * 放在线程里，主线程只剩收包和落盘，两条线程还能分散到不同核。
 *
 * 依赖刻意保持很轻：steam-crypto（16 ms）+ ./vzip（20 ms 级），
 * 不引入 steam-user 那一大坨。
 */

const { parentPort } = require('worker_threads');
const crypto = require('crypto');
const SteamCrypto = require('@doctormckay/steam-crypto');
const vzip = require('./vzip');

const hr = () => Number(process.hrtime.bigint()) / 1e6;

/** 预热：把 wasm 模块在第一条任务之前就载好，避免第一块多花几十毫秒 */
vzip.lzmaWasm();

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'warm') { vzip.lzmaWasm(); parentPort.postMessage({ type: 'ready' }); return; }
  const { id } = msg;
  try {
    const enc = Buffer.from(msg.buf);
    const key = Buffer.from(msg.key || []);
    const t0 = hr();
    const plain = key.length ? SteamCrypto.symmetricDecrypt(enc, key) : enc;
    const t1 = hr();

    // VZip 就地解掉；其它容器（VZstd / ZIP）把明文交回主线程解 —— 那几种本来就快（1~3 ms/MB）
    let out = null;
    let isVzip = false;
    if (plain.length >= 4 && plain.toString('latin1', 0, 3) === 'VZa') {
      isVzip = true;
      const parsed = vzip.parseVzip(plain);
      out = vzip.decodeLzma(parsed.alone, parsed.size);
      if (out.length !== parsed.size) {
        throw Object.assign(new Error(`VZip: 解压长度不符（期望 ${parsed.size}，实际 ${out.length}）`), { badChunk: true });
      }
    }
    const t2 = hr();

    // 只有 VZip 才有「最终明文」可校验；其它容器这里拿到的还是压缩过的字节，
    // 算出来的 sha1 和 manifest 里的 sha 根本不是一个东西 —— 那种情况留空，
    // 由主线程解完容器再算（否则每一块 VZstd 都会被误判成坏块）。
    const sha1 = out && msg.sha ? crypto.createHash('sha1').update(out).digest('hex') : '';
    const t3 = hr();

    parentPort.postMessage({
      type: 'done',
      id,
      out,
      plain: out ? null : plain,
      isVzip,
      sha1,
      ms: { aes: t1 - t0, unzip: t2 - t1, sha: t3 - t2, total: t3 - t0 },
    });
  } catch (e) {
    parentPort.postMessage({
      type: 'fail',
      id,
      message: (e && e.message) || String(e),
      badChunk: !!(e && e.badChunk),
    });
  }
});
