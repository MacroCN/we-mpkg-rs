// @ts-check
/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * Valve 的 VZstd 内容分块容器（布局与 steam-user 的 cdn_compression.js 一致）。
 *
 * 单独成一个模块而不是留在 chunkfetch 里：解码线程也要用它，而 chunkfetch 会
 * 连带 require steam-user 的 cdn_compression / bytebuffer 一大坨（冷启动超过 300 ms），
 * 线程里只需要「解一个容器」这点能力，别把整个下载栈搬进去。
 *
 * 解码器刻意全进程复用一个：zstddec 每次 `new ZSTDDecoder()` 再 init() 都要重新
 * 实例化 wasm，按块创建等于每 MB 白烧一次；复用后设备上约 1.2~2.5 ms/MB。
 */
const ByteBuffer = require('bytebuffer');
const nativedecode = require('./nativedecode');

/**
 * VZstd 到底是谁解的：光看 ms/MB 只能猜，这里直接记账（与 vzip 的 lzmaStats 同一套口径）。
 * native addon 失败会静默回退 zstddec wasm —— 不记这一笔，日志里永远看不出 native 有没有生效。
 * 每个线程各有一份本模块实例：解码线程回传的是线程内累计快照，由 decodepool 按线程求增量汇总。
 */
const zstdStats = { nativeChunks: 0, wasmChunks: 0 };

let decoderPromise = null;

function decoder() {
  if (!decoderPromise) {
    const { ZSTDDecoder } = require('zstddec');
    const d = new ZSTDDecoder();
    decoderPromise = Promise.resolve(d.init()).then(() => d, (e) => {
      // 初始化失败不要留下一个坏了 forever 的 promise，下一次重新试
      decoderPromise = null;
      throw e;
    });
  }
  return decoderPromise;
}

/** 预热：线程/进程启动时先把 wasm 实例化好，避免第一块多花几十毫秒 */
function warm() {
  return decoder().catch(() => { /* 起不来就让真正的解码去报错 */ });
}

function isVzstd(data) {
  return !!data && data.length >= 4 && data.toString('latin1', 0, 4) === 'VSZa';
}

/**
 * 解开一个 VZstd 容器，返回解压后的明文。
 * @param {Buffer} data
 * @param {Buffer=} into 可选：解到这块缓冲里（解码线程复用它，省掉每块一次 1 MB 新分配）
 */
async function unzipVzstd(data, into) {
  const buffer = ByteBuffer.wrap(data, ByteBuffer.LITTLE_ENDIAN);
  if (buffer.readUTF8String(4) !== 'VSZa') throw new Error('Zstd: 头部不符');
  buffer.skip(4); // 压缩数据的 CRC，解压后还有一份，不重复校验
  const compressed = buffer.slice(buffer.offset, buffer.limit - 15);
  buffer.skip(compressed.remaining());
  buffer.readUint32(); // 解压后的 CRC（sha1 已经兜底）
  const size = buffer.readUint32();
  buffer.skip(4);
  // 尾部是 3 字节 'zsv'（整条尾巴 crc4 + size4 + padding4 + 标记3 = 15 字节）。
  // 这里原来按 2 字节读，比较 'zs' ≠ 'zsv' 永远成立 —— 于是每一块 VZstd 都被判「尾部不符」，
  // 全部静默退回 steam-user 的实现（那条路每块都重新 init 一次 wasm），优化等于没生效。
  if (buffer.readUTF8String(3) !== 'zsv') throw new Error('Zstd: 尾部不符');
  // 上限防的是「容器头被写坏 → 申请几十 GB」；真正的块大小由 manifest 决定，不会到 64 MB
  if (!(size > 0) || size > 64 * 1024 * 1024) throw new Error(`Zstd: 解压长度异常（${size}）`);
  // 优先 native（Rust addon）：省 wasm 边界拷贝；失败回退 zstddec wasm
  const nativeOut = nativedecode.zstdDecompress(compressed.toBuffer(), size);
  if (nativeOut) {
    const outBuf = Buffer.from(nativeOut.buffer || nativeOut, nativeOut.byteOffset || 0, nativeOut.length);
    if (outBuf.length !== size) throw new Error(`Zstd: 解压长度不符（期望 ${size}，实际 ${outBuf.length}）`);
    zstdStats.nativeChunks += 1;
    if (into && into.length === size) {
      Buffer.from(into.buffer, into.byteOffset, into.length).set(outBuf);
      return into;
    }
    return outBuf;
  }
  const dec = await decoder();
  const out = dec.decode(compressed.toBuffer(), size);
  if (out.length !== size) throw new Error(`Zstd: 解压长度不符（期望 ${size}，实际 ${out.length}）`);
  zstdStats.wasmChunks += 1;
  // decode 返回的是 wasm 堆里的视图，下次解码会被覆盖，必须拷出来。
  // 有复用缓冲就直接拷进它（少一次 1 MB 的新分配）。
  if (into && into.length === size) {
    Buffer.from(into.buffer, into.byteOffset, into.length).set(Buffer.from(out.buffer || out, out.byteOffset || 0, out.length));
    return into;
  }
  return Buffer.from(out);
}

module.exports = { isVzstd, unzipVzstd, warm, zstdStats, decoder: () => decoder() };
