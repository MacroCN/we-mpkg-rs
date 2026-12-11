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
 * 覆盖的容器：VZip（LZMA，主力）与 VZstd（zstd，占现在内容分块的大头）。
 * 只剩 ZIP 分块仍回主线程解 —— 它本来就只要 1 ms/MB 量级，且 steam-user 的
 * 实现绑在自己的模块上，搬进来要连带整包依赖，不值。
 *
 * 依赖刻意保持很轻：steam-crypto（16 ms）+ ./vzip（20 ms 级），
 * 不引入 steam-user 那一大坨。
 */

const { parentPort } = require('worker_threads');
const fs = require('fs');
const crypto = require('crypto');
const SteamCrypto = require('@doctormckay/steam-crypto');
const vzip = require('./vzip');
const vzstd = require('./vzstd');

const hr = () => Number(process.hrtime.bigint()) / 1e6;

/** 预热：把 wasm 模块在第一条任务之前就载好，避免第一块多花几十毫秒 */
vzip.lzmaWasm();
vzstd.warm();

/**
 * 任务串行化：一个 worker 同时只该有一块在处理（池子也是这么派发的），
 * 但 handler 里 now 有 await（VZstd 要等 wasm 初始化），这一瞬间如果又来一条消息，
 * 直接并发处理会打乱「按 slot 记账」的前提，所以用一条 promise 链排队。
 */
let chain = Promise.resolve();

parentPort.on('message', (msg) => {
  chain = chain.then(() => handle(msg)).catch(() => { /* 上报已在 handle 里做过 */ });
});

/**
 * 本线程的 tid（Linux 的 /proc/thread-self 指向「当前线程」，不是进程）。
 * 报给主线程后，CPU 线程日志才能把「解码」和 libuv 的磁盘 I/O 池分开：
 * 两者 comm 都继承主线程的 node-main，光看名字永远分不清谁在烧核。
 */
function selfTid() {
  try { return Number(fs.readFileSync('/proc/thread-self/stat', 'utf8').split(' ')[0]) || 0; } catch { return 0; }
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'warm') {
    vzip.lzmaWasm();
    vzstd.warm();
    parentPort.postMessage({ type: 'ready', tid: selfTid() });
    return;
  }
  const { id } = msg;
  try {
    const enc = Buffer.from(msg.buf);
    const key = Buffer.from(msg.key || []);
    const t0 = hr();
    const plain = key.length ? SteamCrypto.symmetricDecrypt(enc, key) : enc;
    const t1 = hr();

    // VZip / VZstd 都在线程里解到明文；ZIP 这类其它容器把明文交回主线程
    let out = null;
    let kind = '';
    if (plain.length >= 4 && plain.toString('latin1', 0, 3) === 'VZa') {
      kind = 'vzip';
      const parsed = vzip.parseVzip(plain);
      out = vzip.decodeLzma(parsed.alone, parsed.size);
      if (out.length !== parsed.size) {
        throw Object.assign(new Error(`VZip: 解压长度不符（期望 ${parsed.size}，实际 ${out.length}）`), { badChunk: true });
      }
    } else if (vzstd.isVzstd(plain)) {
      kind = 'vzstd';
      out = await vzstd.unzipVzstd(plain);
    }
    const t2 = hr();

    // 只有解到「最终明文」的容器才有可校验的 sha；ZIP 分支拿到的还是压缩字节，
    // 这里算出来的值和 manifest 的 sha 不是一个东西 —— 留空，由主线程解完再算
    // （否则每一块 ZIP 都会被误判成坏块）。
    const sha1 = out && msg.sha ? crypto.createHash('sha1').update(out).digest('hex') : '';
    const t3 = hr();

    parentPort.postMessage({
      type: 'done',
      id,
      out,
      plain: out ? null : plain,
      kind,
      isVzip: kind === 'vzip',
      sha1,
      ms: { aes: t1 - t0, unzip: t2 - t1, sha: t3 - t2, total: t3 - t0 },
    });
  } catch (e) {
    parentPort.postMessage({
      type: 'fail',
      id,
      message: (e && e.message) || String(e),
      // VZip 长度不符=数据本身坏（主线程重解也一样），直接判坏块让上层重试这一块；
      // VZstd 不在这里判：万一我们的容器解析和某个 CDN 变体对不上，主线程还能退回
      // steam-user 的 unzip 再试一次，过早判死会把一个本来能下的文件整份判失败。
      badChunk: !!(e && e.badChunk),
    });
  }
}
