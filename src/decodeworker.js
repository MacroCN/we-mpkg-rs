/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 解码线程：只做「VZip 容器 → 明文」，不碰网络、不碰磁盘、不碰 Steam 会话。
 *
 * 放在独立线程的原因：LZMA 解压是纯 CPU（设备实测 69 ms/MB），
 * 放在 Node 主线程上会一直霸占一个大核 —— 界面卡、手机烫。
 * 这里只依赖 ./vzip（20 ms 级冷启动），不引入 steam-user 那一大坨。
 */

const { parentPort } = require('worker_threads');
const vzip = require('./vzip');

/** 预热：把 wasm 模块在第一条任务之前就载好，避免第一块多花几十毫秒 */
function warm() {
  vzip.lzmaWasm();
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'warm') { warm(); parentPort.postMessage({ type: 'ready' }); return; }
  const { id } = msg;
  const t0 = Number(process.hrtime.bigint()) / 1e6;
  try {
    const data = Buffer.from(msg.buf);
    const out = vzip.unzipVzip(data);
    // 回传用结构化克隆（不 transfer）：主线程侧只需一个连续 Buffer
    parentPort.postMessage({ type: 'done', id, out, ms: Number(process.hrtime.bigint()) / 1e6 - t0 });
  } catch (e) {
    parentPort.postMessage({ type: 'fail', id, message: (e && e.message) || String(e), badChunk: !!(e && e.badChunk) });
  }
});

warm();
