// @ts-check
/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * TLS 套件偏好（主线程收包与解码线程收包必须用同一份）。
 *
 * 真机实测（Xiaomi 2410DPN6CC，CPU 明确带 aes 指令）：
 *   aes-128-gcm 5.03 ms/MB ≈ 199 MB/s ／ aes-256-gcm 5.74 ms/MB ≈ 174 MB/s
 *   chacha20-poly1305 1.56 ms/MB ≈ 642 MB/s
 * 也就是这台设备上 libnode 的 OpenSSL 根本没走 AES 硬件指令（cross-compile 常见的
 * armcap 探测失败），而 ChaCha20 的纯 C 实现反而快 3 倍多。
 *
 * 对策不需要重编 libnode：把 ChaCha20-Poly1305 排到套件列表最前面，让协商改走它。
 * 服务端不支持 ChaCha20 时自动回落到 AES，不会连不上。TLS1.2 的等价套件也一并列上，
 * 否则老服务端会因为「列表里只有 TLS1.3 名字」而直接握手失败。
 *
 * 实测结论：Valve CDN 只给 AES（只报 ChaCha20 时 1.3 / 1.2 都握手失败），
 * TLS1.3 的套件由服务端挑，客户端排序不起作用 —— 这份偏好留着无害，别指望它。
 */
const CIPHER_PREF = [
  'TLS_CHACHA20_POLY1305_SHA256',
  'TLS_AES_128_GCM_SHA256',
  'TLS_AES_256_GCM_SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305',
  'ECDHE-RSA-CHACHA20-POLY1305',
  'ECDHE-ECDSA-AES128-GCM-SHA256',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES256-GCM-SHA384',
].join(':');

module.exports = { CIPHER_PREF };
