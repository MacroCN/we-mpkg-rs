// @ts-check
'use strict';
/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
/**
 * LZMA1 解码器（只解不压，纯 JS，无依赖）。
 *
 * 为什么要自己写：Steam 有一部分 depot 的分块是 VZip（LZMA）压缩的，steam-user 在安卓上
 * 拿不到 lzma-native，会退回纯 JS 的 `lzma` 包 —— 那个实现每输出一个字节都要走一层
 * `OutWindow.putByte` 函数调用，本机实测 278 ms/MB，真机（arm64 大核）实测 750 ms/MB。
 * 结果是「下一个 300 MB 的包，主线程被钉死 4 分钟、界面全程等着」。
 * 这里把热路径摊平成「一个大 Uint8Array + 局部变量」，同样的数据快一个数量级。
 *
 * 只支持 .lzma("alone") 头和裸 LZMA1 流（props 5 字节 + 解压长度已知），
 * 也就是 Steam VZip 分块需要的全部形态。
 */

const NUM_BIT_MODEL_TOTAL_BITS = 11;
const BIT_MODEL_TOTAL = 1 << NUM_BIT_MODEL_TOTAL_BITS;
const MOVE_BITS = 5;
const TOP_VALUE = 1 << 24;

const NUM_STATES = 12;
const NUM_POS_BITS_MAX = 4;
const NUM_LEN_TO_POS_STATES = 4;
const NUM_ALIGN_BITS = 4;
const ALIGN_TABLE_SIZE = 1 << NUM_ALIGN_BITS;
const START_POS_MODEL_INDEX = 4;
const END_POS_MODEL_INDEX = 14;
const NUM_FULL_DISTANCES = 1 << (END_POS_MODEL_INDEX >> 1);
const MATCH_MIN_LEN = 2;

const LITERAL_CODER_SIZE = 0x300;

const NEXT_STATE_LITERAL = [0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 4, 5];
const NEXT_STATE_MATCH = [7, 7, 7, 7, 7, 7, 7, 10, 10, 10, 10, 10];
const NEXT_STATE_REP = [8, 8, 8, 8, 8, 8, 8, 11, 11, 11, 11, 11];
const NEXT_STATE_SHORT_REP = [9, 9, 9, 9, 9, 9, 9, 11, 11, 11, 11, 11];

/**
 * 解析 "alone" 头：1 字节 props + 4 字节字典大小 + 8 字节未压缩长度。
 * @returns {{lc:number, lp:number, pb:number, dictSize:number, size:number, offset:number}|null}
 */
function parseAloneHeader(buf) {
  if (!buf || buf.length < 13) return null;
  return parseProps(buf[0], buf.readUInt32LE(1), Number(buf.readBigUInt64LE(5)), 13);
}

function parseProps(propsByte, dictSize, size, offset) {
  if (propsByte >= 9 * 5 * 5) return null;
  const lc = propsByte % 9;
  const rest = (propsByte - lc) / 9;
  const lp = rest % 5;
  const pb = (rest - lp) / 5;
  if (lc + lp > 4) return null; // SDK 上限
  return { lc, lp, pb, dictSize: dictSize >>> 0, size: size >>> 0, offset: offset || 0 };
}

/**
 * 解一段 LZMA1 压缩流。
 * @param {Buffer|Uint8Array} input 从流首字节开始
 * @param {{lc:number,lp:number,pb:number,dictSize:number,size:number}} opts
 * @returns {Buffer}
 */
function decodeRaw(input, opts) {
  const { lc, lp, pb, size } = opts;
  const dictSize = Math.max(4096, opts.dictSize >>> 0);

  const src = input;
  const srcLen = src.length;
  if (srcLen < 5) throw new Error('LZMA: 数据太短');

  // 输出窗口：一次分块解压后不会超过 size，且所有引用距离都被 LZMA 保证 ≤ dictSize，
  // 所以取两者的最大值就能保证「永不回绕」，拷贝可以是一段连续区间。
  const winSize = Math.max(size + 1, dictSize);
  const out = new Uint8Array(winSize);

  const posStateMask = (1 << pb) - 1;
  const literalPosMask = (1 << lp) - 1;

  // 概率模型
  const isMatch = new Uint16Array(NUM_STATES << NUM_POS_BITS_MAX);
  const isRep = new Uint16Array(NUM_STATES);
  const isRepG0 = new Uint16Array(NUM_STATES);
  const isRepG1 = new Uint16Array(NUM_STATES);
  const isRepG2 = new Uint16Array(NUM_STATES);
  const isRep0Long = new Uint16Array(NUM_STATES << NUM_POS_BITS_MAX);
  isMatch.fill(BIT_MODEL_TOTAL >> 1);
  isRep.fill(BIT_MODEL_TOTAL >> 1);
  isRepG0.fill(BIT_MODEL_TOTAL >> 1);
  isRepG1.fill(BIT_MODEL_TOTAL >> 1);
  isRepG2.fill(BIT_MODEL_TOTAL >> 1);
  isRep0Long.fill(BIT_MODEL_TOTAL >> 1);
  const posSlot = new Uint16Array(NUM_LEN_TO_POS_STATES * (1 << 6)).fill(BIT_MODEL_TOTAL >> 1);
  const posDecoders = new Uint16Array(NUM_FULL_DISTANCES - END_POS_MODEL_INDEX).fill(BIT_MODEL_TOTAL >> 1);
  const posAlign = new Uint16Array(ALIGN_TABLE_SIZE).fill(BIT_MODEL_TOTAL >> 1);
  const lenChoice = new Uint16Array(2).fill(BIT_MODEL_TOTAL >> 1);
  const lenChoice2 = new Uint16Array(2).fill(BIT_MODEL_TOTAL >> 1);
  const lenLow = new Uint16Array(16 << 3).fill(BIT_MODEL_TOTAL >> 1);
  const lenMid = new Uint16Array(16 << 3).fill(BIT_MODEL_TOTAL >> 1);
  const lenHigh = new Uint16Array(1 << 8).fill(BIT_MODEL_TOTAL >> 1);
  const repLenChoice = new Uint16Array(2).fill(BIT_MODEL_TOTAL >> 1);
  const repLenChoice2 = new Uint16Array(2).fill(BIT_MODEL_TOTAL >> 1);
  const repLenLow = new Uint16Array(16 << 3).fill(BIT_MODEL_TOTAL >> 1);
  const repLenMid = new Uint16Array(16 << 3).fill(BIT_MODEL_TOTAL >> 1);
  const repLenHigh = new Uint16Array(1 << 8).fill(BIT_MODEL_TOTAL >> 1);
  const literal = new Uint16Array(LITERAL_CODER_SIZE << (lc + lp)).fill(BIT_MODEL_TOTAL >> 1);

  // 区间解码器
  let inPos = 0;
  if (src[inPos++] !== 0) throw new Error('LZMA: 流首字节不是 0');
  let code = 0;
  for (let i = 0; i < 4; i++) code = (code << 8) | src[inPos++];
  code >>>= 0;
  let range = 0xFFFFFFFF;

  function nextByte() {
    // 解码流提前结束：补 0，与 SDK 行为一致（真正的长度由 size 兜底）
    return inPos < srcLen ? src[inPos++] : 0;
  }

  function decodeBit(probs, index) {
    const prob = probs[index];
    const bound = (range >>> NUM_BIT_MODEL_TOTAL_BITS) * prob;
    let bit;
    if ((code >>> 0) < bound) {
      range = bound;
      probs[index] = prob + ((BIT_MODEL_TOTAL - prob) >> MOVE_BITS);
      bit = 0;
    } else {
      range = (range - bound) >>> 0;
      code = (code - bound) >>> 0;
      probs[index] = prob - (prob >> MOVE_BITS);
      bit = 1;
    }
    if (range < TOP_VALUE) {
      range = (range << 8) >>> 0;
      code = ((code << 8) | nextByte()) >>> 0;
    }
    return bit;
  }

  function decodeBitTree(probs, base, numBits) {
    let m = 1;
    for (let i = 0; i < numBits; i++) m = (m << 1) | decodeBit(probs, base + m);
    return m - (1 << numBits);
  }

  function decodeReverseBitTree(probs, base, numBits) {
    let m = 1;
    let sym = 0;
    for (let i = 0; i < numBits; i++) {
      const bit = decodeBit(probs, base + m);
      m = (m << 1) | bit;
      sym |= bit << i;
    }
    return sym;
  }

  function decodeDirectBits(numBits) {
    let res = 0;
    for (let i = 0; i < numBits; i++) {
      range = range >>> 1;
      if (code >= range) {
        code = (code - range) >>> 0;
        res = res * 2 + 1;
      } else {
        res = res * 2;
      }
      if (range < TOP_VALUE) {
        range = (range << 8) >>> 0;
        code = ((code << 8) | nextByte()) >>> 0;
      }
    }
    return res;
  }

  function decodeLen(choice, choice2, low, mid, high, posState) {
    if (decodeBit(choice, 0) === 0) return decodeBitTree(low, posState << 3, 3);
    if (decodeBit(choice2, 0) === 0) return 8 + decodeBitTree(mid, posState << 3, 3);
    return 16 + decodeBitTree(high, 0, 8);
  }

  let state = 0;
  let rep0 = 0;
  let rep1 = 0;
  let rep2 = 0;
  let rep3 = 0;
  let outPos = 0;
  let prevByte = 0;

  while (outPos < size) {
    const posState = outPos & posStateMask;
    if (decodeBit(isMatch, (state << NUM_POS_BITS_MAX) + posState) === 0) {
      // 字面量
      const litState = ((outPos & literalPosMask) << lc) + (prevByte >>> (8 - lc));
      const base = LITERAL_CODER_SIZE * litState;
      let sym = 1;
      if (state < 7) {
        while (sym < 0x100) sym = (sym << 1) | decodeBit(literal, base + sym);
      } else {
        let matchByte = out[outPos - rep0 - 1];
        do {
          const matchBit = (matchByte >> 7) & 1;
          matchByte = (matchByte << 1) & 0xFF;
          const bit = decodeBit(literal, base + ((1 + matchBit) << 8) + sym);
          sym = (sym << 1) | bit;
          if (matchBit !== bit) break;
        } while (sym < 0x100);
        while (sym < 0x100) sym = (sym << 1) | decodeBit(literal, base + sym);
      }
      prevByte = sym - 0x100;
      out[outPos++] = prevByte;
      state = NEXT_STATE_LITERAL[state];
      continue;
    }

    let len;
    if (decodeBit(isRep, state) !== 0) {
      // 重复上一个距离
      if (outPos === 0) throw new Error('LZMA: 流开头就是重复匹配');
      if (decodeBit(isRepG0, state) === 0) {
        if (decodeBit(isRep0Long, (state << NUM_POS_BITS_MAX) + posState) === 0) {
          // 短重复：只复制 1 字节
          state = NEXT_STATE_SHORT_REP[state];
          prevByte = out[outPos - rep0 - 1];
          out[outPos++] = prevByte;
          continue;
        }
      } else {
        let dist;
        if (decodeBit(isRepG1, state) === 0) {
          dist = rep1;
        } else {
          if (decodeBit(isRepG2, state) === 0) {
            dist = rep2;
          } else {
            dist = rep3;
            rep3 = rep2;
          }
          rep2 = rep1;
        }
        rep1 = rep0;
        rep0 = dist;
      }
      len = decodeLen(repLenChoice, repLenChoice2, repLenLow, repLenMid, repLenHigh, posState) + MATCH_MIN_LEN;
      state = NEXT_STATE_REP[state];
    } else {
      // 新匹配
      rep3 = rep2;
      rep2 = rep1;
      rep1 = rep0;
      const lenState = decodeLen(lenChoice, lenChoice2, lenLow, lenMid, lenHigh, posState);
      len = lenState + MATCH_MIN_LEN;
      state = NEXT_STATE_MATCH[state];
      const posSlotBase = Math.min(lenState, NUM_LEN_TO_POS_STATES - 1) << 6;
      const slot = decodeBitTree(posSlot, posSlotBase, 6);
      if (slot < START_POS_MODEL_INDEX) {
        rep0 = slot;
      } else {
        const numDirectBits = (slot >> 1) - 1;
        rep0 = (2 | (slot & 1)) << numDirectBits;
        if (slot < END_POS_MODEL_INDEX) {
          rep0 += decodeReverseBitTree(posDecoders, rep0 - slot - 1, numDirectBits);
        } else {
          rep0 += decodeDirectBits(numDirectBits - NUM_ALIGN_BITS) << NUM_ALIGN_BITS;
          rep0 += decodeReverseBitTree(posAlign, 0, NUM_ALIGN_BITS);
          if (rep0 < 0) break; // 结束标记
        }
      }
    }

    if (rep0 >= outPos) throw new Error('LZMA: 距离越界（数据损坏）');
    const srcPos = outPos - rep0 - 1;
    const end = Math.min(outPos + len, size);
    // 重叠拷贝要按「逐字节」语义，长度通常很小（≤ 273），逐字节反而最快
    for (let i = 0; outPos < end; i++) out[outPos++] = out[srcPos + i];
    prevByte = out[outPos - 1];
  }

  return Buffer.from(out.buffer, out.byteOffset, size);
}

/**
 * 解一段带 "alone" 头的 LZMA 数据（props + 8 字节长度）。
 * @param {Buffer} buf
 * @returns {Buffer}
 */
function decodeAlone(buf) {
  const h = parseAloneHeader(buf);
  if (!h) throw new Error('LZMA: 头部不合法');
  return decodeRaw(buf.subarray(h.offset), h);
}

/**
 * 解 Steam VZip 分块：props(5) + 未压缩长度(8, LE) + 压缩数据。
 * @param {Buffer|Uint8Array} props 5 字节属性
 * @param {number} size 未压缩长度
 * @param {Buffer} data 压缩数据
 */
function decodeVzip(props, size, data) {
  const h = parseProps(props[0], props[1] | (props[2] << 8) | (props[3] << 16) | (props[4] * 0x1000000), size, 0);
  if (!h) throw new Error('LZMA: VZip 属性不合法');
  return decodeRaw(data, h);
}

module.exports = { decodeAlone, decodeRaw, decodeVzip, parseAloneHeader, parseProps };
