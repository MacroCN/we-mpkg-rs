// @ts-check
/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * Steam 分块解密（AES-256-CBC，前 16 字节是 IV）。
 *
 * 为什么不用 `@doctormckay/steam-crypto` 的 `symmetricDecrypt`：
 * 它把两块数据交给 `Decipheriv` 的流式接口（`decipher.end(buf)` 再 `read()`），
 * 而 OpenSSL 的报错是在流内部 `_flush` 里 `throw` 出来的 —— 那一下不在调用方的
 * try/catch 里，而是从 `Writable` 的 finish 流程里冒出来，表现为**未捕获异常**：
 *   主线程 → 整个 Node 进程退出；解码线程 → 线程 ExitCode 1，池子少一条。
 * 实测一条 20 字节的坏密文就能带走一条解码线程（ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH），
 * 一条 100 字节的坏密文能让主线程直接崩掉。
 *
 * 这里改成自己调 update/final，并且**先把长度校验做完**：
 *   - 密钥必须 32 字节（aes-256）；
 *   - 密文必须是「16 字节 IV + n×16」，否则根本进不到 OpenSSL 的填充检查；
 * 这样坏块只会得到一个带 badChunk 标记的普通异常，由上层决定重试这一块。
 * 语义与 steam-crypto 完全一致：IV 用 ECB 解、主体 aes-256-cbc + 默认的 PKCS#7 去填充
 * （加密侧用的就是默认填充，关掉就会多出填充块）。
 */

const crypto = require('crypto');
const nativedecode = require('./nativedecode');

/**
 * 谁解的这一块（native Rust addon / 回退 OpenSSL）：解码线程回传线程内累计快照，
 * 由 decodepool 求增量；不记的话真机日志里看不出 native 到底生效没有。
 * @type {{ nativeChunks: number, jsChunks: number }}
 */
const decryptStats = { nativeChunks: 0, jsChunks: 0 };

/** 解密失败时抛出的错误一律带 badChunk：让上层「换节点重试这一块」，而不是把整份文件判死 */
function badKeyOrData(msg) {
  return Object.assign(new Error(msg), { badChunk: true });
}

/**
 * @param {Buffer} input 服务器给的密文（前 16 字节是 IV）
 * @param {Buffer} key depot 密钥（32 字节）
 * @returns {Buffer} 明文
 */
function decryptChunk(input, key) {
  if (!input || !input.length) throw badKeyOrData('密文为空');
  if (!key || key.length !== 32) throw badKeyOrData(`depot 密钥长度不对（${key ? key.length : 0} 字节）`);
  if (input.length < 32 || (input.length - 16) % 16 !== 0) {
    throw badKeyOrData(`密文长度不对（${input.length} 字节）`);
  }
  // 优先 Rust native：libnode 自带的 OpenSSL 没有编进 ARMv8 汇编，同一块密文实测
  // 12~14 ms/MB；native 走硬件 AES 指令。失败（含坏块）一律返回 null 落到下面回退。
  const nativeOut = nativedecode.decryptChunk(input, key);
  if (nativeOut) {
    decryptStats.nativeChunks += 1;
    return nativeOut;
  }
  try {
    // 第一段：用 ECB 解出 IV（Steam 的老规矩，与 steam-crypto 一致）
    const ivCipher = crypto.createDecipheriv('aes-256-ecb', key, Buffer.alloc(0));
    ivCipher.setAutoPadding(false);
    const iv = Buffer.concat([ivCipher.update(input.subarray(0, 16)), ivCipher.final()]);

    // 主体必须保留自动去填充：steam-crypto 加密侧用的是默认 autoPadding(true)，
    // 关掉的话会在明文尾部多出 1~16 字节的填充块（实测 64 字节明文解出 80 字节）。
    const body = crypto.createDecipheriv('aes-256-cbc', key, iv);
    const out = Buffer.concat([body.update(input.subarray(16)), body.final()]);
    decryptStats.jsChunks += 1;
    return out;
  } catch (e) {
    throw badKeyOrData(`分块解密失败：${(e && e.message) || e}`);
  }
}

module.exports = { decryptChunk, decryptStats };
