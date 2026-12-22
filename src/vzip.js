// @ts-check
/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * Steam VZip（LZMA）分块容器：解析 + 解码。
 *
 * 从 chunkfetch.js 拆出来的原因只有一个：**解码要能放进 worker 线程**。
 * chunkfetch 会连带 require steam-user / net / config（本机 364 ms），
 * 而 worker 只需要「容器解析 + LZMA」，拆开后 worker 冷启动 20 ms 级。
 *
 * 解码链：lzma-wasm（wasm，设备实测 69 ms/MB）→ 内置 JS（src/lzma.js，156）→ 失败即抛。
 */

const { warnOnce } = require('./warn');
const nativedecode = require('./nativedecode');
// 解码线程各自 require 一份本模块：凡是「启动就绪」类的日志都只让主线程打，避免刷屏
const IN_MAIN_THREAD = (() => { try { return require('worker_threads').isMainThread; } catch { return true; } })();

/** VZip 里到底是谁解的：光看 ms/MB 只能猜，这里直接记账 */
const lzmaStats = { nativeChunks: 0, wasmChunks: 0, jsChunks: 0 };

let lzmaWasmState = 0; // 0=未探测 1=可用 -1=不可用
let lzmaWasmMod = null;

/**
 * nodejs-mobile 的 libnode 是「无 ICU」编译：`new TextDecoder(x, { fatal: true })`
 * 会直接抛 ERR_NO_ICU。而 lzma-wasm 的 wasm-bindgen 胶水在模块初始化时就要建一个
 * `fatal: true` 的 decoder，于是一整个包加载失败、退回纯 JS（设备上实测 156 ms/MB）。
 *
 * 这里在 require 之前把 TextDecoder 换成忽略 fatal 的同款（只在探测到不支持时才换，
 * 且一直保留 —— 包内部每 2 GB 会重建一次 decoder，换回去就又会炸）。
 */
let textDecoderPatched = false;
function patchTextDecoderForNoIcu() {
  const Native = globalThis.TextDecoder;
  if (typeof Native !== 'function') return 'no-textdecoder';
  try {
    new Native('utf-8', { fatal: true });
    return 'ok';
  } catch (e) {
    if (!/ICU/.test(String((e && e.message) || e))) return 'ok'; // 别的原因就不管了
  }
  if (textDecoderPatched) return 'patched';
  class TextDecoderNoFatal {
    constructor(enc, opts) {
      this._d = new Native(enc, opts && opts.ignoreBOM ? { ignoreBOM: true } : undefined);
    }
    decode(buf) { return this._d.decode(buf); }
  }
  // 刻意只实现 lzma-wasm 用到的那两个成员（constructor + decode），
  // 不是完整的 TextDecoder：这里要的是「在没有 ICU 的 Node 上别一上来就抛」。
  // 所以绕过 TS 的结构检查，用 any 赋值。
  /** @type {any} */
  const shimClass = TextDecoderNoFatal;
  globalThis.TextDecoder = shimClass;
  textDecoderPatched = true;
  return 'patched';
}

function lzmaWasm() {
  if (lzmaWasmState !== 0) return lzmaWasmState === 1 ? lzmaWasmMod : null;
  try {
    if (typeof WebAssembly !== 'object') throw new Error('本机 Node 未编 WebAssembly');
    const shim = patchTextDecoderForNoIcu();
    const mod = require('lzma-wasm');
    if (typeof mod.initWasmSync === 'function') mod.initWasmSync();
    lzmaWasmMod = mod;
    lzmaWasmState = 1;
    // 成功也要留一条：上一版就是因为只有失败有日志，才要靠「解压 170 ms/MB」反推走了哪条路。
    // 只让主线程打：解码线程各自 require 一份本模块，诊断包里会出现两三条一模一样的「就绪」。
    if (IN_MAIN_THREAD) {
      console.log('  LZMA 解码：lzma-wasm（wasm）就绪'
        + (shim === 'patched' ? '（本机 Node 无 ICU，已为 TextDecoder 打忽略 fatal 的补丁）' : ''));
    }
  } catch (e) {
    lzmaWasmState = -1;
    warnOnce('lzma.wasm', 'lzma-wasm 不可用，LZMA 解压改用内置 JS 解码器', e);
  }
  return lzmaWasmMod;
}

/** LZMA 解压：优先 native（Rust addon），退回 wasm，再退回内置 JS 实现（三者输出逐字节一致） */
function decodeLzma(alone, size, into) {
  // native：省 wasm 边界拷贝，也绕开无 ICU 环境 lzma-wasm 的 TextDecoder 加载坑
  const nativeOut = nativedecode.lzmaDecompress(alone, size);
  if (nativeOut) {
    lzmaStats.nativeChunks += 1;
    const view = Buffer.from(
      nativeOut.buffer ? nativeOut.buffer : nativeOut,
      nativeOut.byteOffset || 0,
      nativeOut.length);
    // 有复用缓冲就拷进去：省掉每块一次 1 MB 的新分配
    if (into && into.length === view.length) { view.copy(into); return into; }
    return view;
  }
  const mod = lzmaWasm();
  if (mod) {
    try {
      const out = mod.decompress(alone, { expectedSize: size, memLimit: 512 * 1024 * 1024 });
      lzmaStats.wasmChunks += 1;
      const view = Buffer.from(out.buffer ? out.buffer : out, out.byteOffset || 0, out.length);
      // 有复用缓冲就拷进去：省掉每块一次 1 MB 的新分配（wasm 堆视图不能直接交出去）
      if (into && into.length === view.length) { view.copy(into); return into; }
      return view;
    } catch (e) {
      // 单块失败就退回 JS 实现再试一次，别让一块数据把整条下载打断
      warnOnce('lzma.wasm.decode', 'lzma-wasm 解压失败，本块改用内置 JS 解码器', e);
      lzmaStats.jsChunks += 1;
      return require('./lzma').decodeAlone(alone);
    }
  }
  lzmaStats.jsChunks += 1;
  return require('./lzma').decodeAlone(alone);
}

/**
 * 解析 VZip 容器，拼出 .lzma("alone") 形态的输入。
 * 布局（对齐 steam-user cdn_compression.js）：
 *   'VZa'(3) + 时间戳/CRC(4) + 属性(5) + 压缩流 + crc32(4) + 尺寸(4) + 'zv'(2)
 */
function parseVzip(data) {
  if (data.length < 23) throw new Error('VZip: 数据太短');
  if (Buffer.from(data).toString('latin1', 0, 3) !== 'VZa') throw new Error('VZip: 头部不符');
  const tail = data.length - 10;
  const props = data.subarray(7, 12);          // 'VZa'(3) + 4 字节时间戳/CRC 之后是 5 字节属性
  const compressed = data.subarray(12, tail);
  const size = data.readUInt32LE(tail + 4);
  if (Buffer.from(data).toString('latin1', tail + 8, tail + 10) !== 'zv') throw new Error('VZip: 尾部不符');
  if (!(size > 0) || size > 64 * 1024 * 1024) throw new Error(`VZip: 解压长度异常（${size}）`);

  // 拼成 .lzma("alone") 头：属性 5 字节 + 未压缩长度 8 字节，后面就是压缩流
  const alone = Buffer.allocUnsafe(13 + compressed.length);
  props.copy ? props.copy(alone, 0, 0, 5) : alone.set(props.subarray(0, 5), 0);
  alone.writeUInt32LE(size, 5);
  alone.writeUInt32LE(0, 9);
  compressed.copy ? compressed.copy(alone, 13) : alone.set(compressed, 13);
  return { alone, size };
}

/**
 * 最近一块的真实解码耗时（毫秒 CPU）。
 * 线程池解的时候主线程只花了 IPC 的时间，但「烧了多少 CPU」要按线程里报的算 ——
 * 解码预算就是按这个值扣的。
 */
let lastCostMs = 0;

/** 同步解一块 VZip（当前线程） */
function unzipVzip(data) {
  const t0 = Number(process.hrtime.bigint()) / 1e6;
  const { alone, size } = parseVzip(data);
  const out = decodeLzma(alone, size);
  if (out.length !== size) throw new Error(`VZip: 解压长度不符（期望 ${size}，实际 ${out.length}）`);
  lastCostMs = Number(process.hrtime.bigint()) / 1e6 - t0;
  return out;
}

/**
 * 解一块 VZip：有解码线程池就交给池子（不占主线程、能分摊到别的核），
 * 没有就当场解。任何池子异常都退回当场解，绝不因为「想省 CPU」把下载搞挂。
 */
async function unzipVzipAsync(data) {
  const pool = require('./decodepool');
  if (pool.available()) {
    try {
      const r = await pool.decodeVzip(data);
      lastCostMs = Number((r.ms && r.ms.total) || 0);
      return r.out;
    } catch (e) {
      if (e && e.badChunk) throw e;      // 数据本身不对，换线程也一样
      warnOnce('vzip.pool', '解码线程池出错，本块改在主线程解', e);
    }
  }
  return unzipVzip(data);
}

/** 最近一块解码花了多少毫秒 CPU（线程池解的是线程里报的值） */
function lastCost() { return lastCostMs; }

/** 测试用：强制走/不走 wasm */
function setLzmaWasm(on) {
  lzmaWasmState = on ? 0 : -1;
  lzmaWasmMod = null;
}

module.exports = {
  parseVzip, unzipVzip, unzipVzipAsync, decodeLzma, lzmaStats, setLzmaWasm, lzmaWasm, lastCost,
};
