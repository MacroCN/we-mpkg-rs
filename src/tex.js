/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 * 纹理容器解析与物化规格对齐 ReZe20/repkg-Re（MIT）的 MobileTextureMaterializer.cs，版权归原作者；
 * 见 THIRD-PARTY-NOTICES.md 与 licenses/repkg-Re-MIT.txt。
 */
'use strict';
/**
 * Wallpaper Engine 纹理容器（.tex）的读取 / 路由 / 物化 / 自校验。
 *
 * 背景：桌面包里的 .tex 有四种载荷形态，移动端能接受的不多：
 *   • 直通编码图（TEXB0003/0004 + imageFormat 指向 PNG/JPEG）：移动端按 RGBA8 读，
 *     喂一张 PNG 进去整张纹理就作废 —— 手机端黑屏/花屏的头号原因
 *   • DXT1/3/5 块压缩：手机 GPU 普遍没有 S3TC，同样读不出来
 *   • RGBA8 / R8 / RG88 原始像素：移动端能读，但没有压缩，体积白涨
 *   • 已经是移动端形态（TEXB0004 + imageFormat=-1 + 单 mip + LZ4）：原样保留
 *
 * 2.0 的处理原则（对齐官方「桌面版导出手机版」的思路）：
 *   1) 先判断文件是不是已经「移动端能读」，能读就原样保留，不为转换而转换
 *   2) 不能读的按类型分流：直通图解码、DXT 解码、原始像素重封装，统一输出
 *      RGBA8888 + 单 mip + LZ4（压不动就退回未压缩，由 Rust tex-convert 决定）
 *   3) 解码前先算像素预算，超预算就保留原文件并明确告警，绝不把内存打爆
 *   4) 降采样按「整包统一倍率」：同一张壁纸里所有可缩放的静态纹理用同一个比例，
 *      不能各自按自己的尺寸算，否则 8K 背景压到 2K、512 贴图仍原尺寸，图层缩放就对不上；
 *      法线/遮罩/LUT 这类数据图仍不做有损处理
 *   5) 写完后重新解析自己的输出做断言，通过才算转换成功
 *   6) 视频图层一律写成「H.264 + IsVideoTexture 标志 + dec=0 的 mip」：缺标志会被当裸像素上传（整屏雪花），
 *      AV1/WebM 多数手机没有解码器，被截断的 MP4 播到断点就没画面——这三种都不再「原样保留」，宁可重编码一份
 *
 * 容器格式：
 *   "TEXV0005\0" "TEXI0001\0"
 *   header(7×int32: format, flags, texW, texH, imgW, imgH, unk)
 *   "TEXB0004\0" int32 imageCount int32 imageFormat int32 isVideoMp4
 *   N × ( int32 mipCount, mip 记录… )
 *   （IsGif 时后面还有 TEXS000x 帧容器，原样保留）
 *   mip 记录（TEXB0001）= w,h,字节数,字节
 *   mip 记录（TEXB0002/0003，以及 TEXB0004 非 MP4）= w,h,lz4,解压后字节数,字节数,字节
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const videoUtil = require('./video');
const { walkFiles } = require('./fsutil');

/** 同目录临时文件 + rename，避免中断时留下半截 .tex；失败时清掉临时文件 */
function writeFileAtomic(file, bytes) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}
const rusttex = require('./rusttex');

// ---- 枚举（数值对照 notscuffed/repkg：TexFormat / TexFlags / FreeImageFormat）----
// header.format（TexFormat）：0=RGBA8888，4=DXT5，6=DXT3，7=DXT1，8=RG88，9=R8
// （移动端另外见过 5=ETC2_RGBA8，按 RGBA8 之外的可读格式对待）
const FREE_IMAGE = {
  UNKNOWN: -1, BMP: 0, ICO: 1, JPEG: 2, PNG: 13, GIF: 25, MP4: 35,
};
const TEX_FORMAT = { RGBA8888: 0, DXT5: 4, ETC2_RGBA8: 5, DXT3: 6, DXT1: 7, RG88: 8, R8: 9 };
// header.flags（TexFlags）：1=NoInterpolation，2=ClampUVs，4=IsGif，32=IsVideoTexture
const TEX_FLAGS = { NoInterpolation: 1, ClampUVs: 2, IsGif: 4, IsVideoTexture: 32 };
const DXT_FORMATS = new Set([TEX_FORMAT.DXT1, TEX_FORMAT.DXT3, TEX_FORMAT.DXT5]);
const RAW_FORMATS = new Set([TEX_FORMAT.RGBA8888, TEX_FORMAT.R8, TEX_FORMAT.RG88]);

/** 单张纹理解码出的 RGBA 字节上限（可用 opts.maxRgbaBytes 覆盖） */
const DEFAULT_MAX_RGBA_BYTES = 192 * 1024 * 1024;
/** 单个 .tex 文件读取上限，超过直接跳过（防止一个文件就把内存吃满） */
const DEFAULT_MAX_FILE_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_DIMENSION = 4096;

/** 画质档位：对应官方客户端的「高画质 / 均衡 / 流畅」 */
const PRESETS = {
  high: { id: 'high', label: '高画质', reduction: 1, maxDimension: DEFAULT_MAX_DIMENSION },
  balanced: { id: 'balanced', label: '均衡', reduction: 2, maxDimension: 2048 },
  smooth: { id: 'smooth', label: '流畅', reduction: 4, maxDimension: 1024 },
  original: { id: 'original', label: '原尺寸', reduction: 1, maxDimension: 0 },
};

function presetOf(name) {
  return PRESETS[String(name || 'high').toLowerCase()] || PRESETS.high;
}

// ---- 基础读写 ----
function readNString(buf, off) {
  const end = buf.indexOf(0, off);
  if (end < 0) throw new Error('NString 缺少终止符');
  return { value: buf.subarray(off, end).toString('utf8'), next: end + 1 };
}

function writeNString(s) {
  return Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
}

function i32(n) {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n | 0, 0);
  return b;
}

/** 计算 w*h*channels 的字节数，异常尺寸直接抛错 */
function checkedSize(width, height, channels) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`纹理尺寸非法: ${width}x${height}`);
  }
  const bytes = width * height * channels;
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error(`纹理解码尺寸溢出: ${width}x${height}`);
  return bytes;
}

/**
 * 解析 .tex
 * @returns {{header:object,container:object,images:Array,framesStart:number,size:number,valid:boolean}}
 */
/** TEXB0004 的 mip 记录是不是 V4 形态（param1=1, param2, conditionJson） */
function peekMipV4(buf, off) {
  try {
    if (buf.readInt32LE(off) !== 1) return false;
    return buf[off + 8] === 0x7b; // '{'
  } catch {
    return false;
  }
}

/** 严格版：param1=1、param2=2、紧接着 '{'。只在结构探测没命中、但 hint 声称是 V4 时用 */
function peekMipV4Strict(buf, off) {
  try {
    return buf.readInt32LE(off) === 1 && buf.readInt32LE(off + 4) === 2 && buf[off + 8] === 0x7b;
  } catch {
    return false;
  }
}

function parseTexLayout(buf, mode) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) throw new Error('文件太小，不是 TEX');
  const m1 = readNString(buf, 0);
  if (m1.value !== 'TEXV0005') throw new Error(`不是 TEX 文件（magic1=${m1.value}）`);
  const m2 = readNString(buf, m1.next);
  if (m2.value !== 'TEXI0001') throw new Error(`不是 TEX 文件（magic2=${m2.value}）`);

  let off = m2.next;
  const header = {
    format: buf.readInt32LE(off),
    flags: buf.readInt32LE(off + 4),
    textureWidth: buf.readInt32LE(off + 8),
    textureHeight: buf.readInt32LE(off + 12),
    imageWidth: buf.readInt32LE(off + 16),
    imageHeight: buf.readInt32LE(off + 20),
    unk: buf.readUInt32LE(off + 24),
  };
  off += 28;
  if (header.textureWidth <= 0 || header.textureHeight <= 0 || header.imageWidth <= 0 || header.imageHeight <= 0) {
    throw new Error('TEX 头部尺寸非法');
  }

  const cm = readNString(buf, off);
  off = cm.next;
  if (!/^TEXB000[1-4]$/.test(cm.value)) throw new Error(`未知的图片容器 ${cm.value}（可能是新版 Wallpaper Engine 的贴图格式，请反馈条目 id）`);
  const imageCount = buf.readInt32LE(off);
  off += 4;
  if (imageCount < 0 || imageCount > 4096) throw new Error(`图片数异常: ${imageCount}`);
  let imageFormat = FREE_IMAGE.UNKNOWN;
  let videoMp4 = 0;
  if (cm.value === 'TEXB0003') {
    imageFormat = buf.readInt32LE(off);
    off += 4;
  } else if (cm.value === 'TEXB0004') {
    imageFormat = buf.readInt32LE(off);
    videoMp4 = buf.readInt32LE(off + 4);
    off += 8;
    if (imageFormat === FREE_IMAGE.UNKNOWN && videoMp4 === 1) imageFormat = FREE_IMAGE.MP4;
  }

  // TEXB0004 有 mip 记录的两种写法：
  //   imageFormat >= 0（PNG/JPEG/MP4 直通图）多带一段 condition JSON，即 V4 形态
  //   imageFormat = -1（原始像素 / MP4 老写法）是 V3 形态
  // 个别包会反着来，所以再按「前 4 字节是 1、紧跟 '{'」探一次。
  const mipV4Hint = cm.value === 'TEXB0004' && imageFormat !== FREE_IMAGE.UNKNOWN;
  // 注意：imageFormat >= 0 不等于「一定带 condition 包裹」。实测有大量包
  // （ImageMagick/WE 老版本导出的 TEXB0004 直通图）就是 imageFormat=13 但 mip
  // 记录仍是 V3 形态（w,h,lz4,decomp,len）。以前 hint 直接 OR 上去会把这类包
  // 的宽度当成 param1、把 lz4 读成乱码 -> 解析失败 -> 纹理原样保留 -> 手机上整张
  // 大图失效（表现为「元素丢失」）。所以一律先按结构探测，探测不中才信 hint。
  const images = [];
  for (let i = 0; i < imageCount; i++) {
    const mipCount = buf.readInt32LE(off);
    off += 4;
    // 每张图各自探一次（同 rust 侧 peek_mip_v4）
    const mipV4 = cm.value === 'TEXB0004'
      && (mode === 'v4' ? true : mode === 'v3' ? false
        : (peekMipV4(buf, off) || (mipV4Hint && peekMipV4Strict(buf, off))));
    if (mipCount < 0 || mipCount > 64) throw new Error(`mip 数异常: ${mipCount}`);
    const mips = [];
    for (let j = 0; j < mipCount; j++) {
      if (mipV4) {
        off += 4 + 4; // param1=1, param2=2
        const cj = readNString(buf, off);
        off = cj.next + 4; // conditionJson + param3=1
      }
      const width = buf.readInt32LE(off);
      const height = buf.readInt32LE(off + 4);
      let lz4Flag = 0;
      let decompressedBytes = 0;
      off += 8;
      if (cm.value !== 'TEXB0001') {
        lz4Flag = buf.readInt32LE(off);
        decompressedBytes = buf.readInt32LE(off + 4);
        off += 8;
        if (lz4Flag !== 0 && lz4Flag !== 1) throw new Error(`mip 的 lz4 标志异常: ${lz4Flag}`);
        if (decompressedBytes < 0) throw new Error(`mip 的解压长度异常: ${decompressedBytes}`);
      }
      const byteCount = buf.readInt32LE(off);
      off += 4;
      if (byteCount < 0 || off + byteCount > buf.length) throw new Error('mip 载荷越界');
      mips.push({
        width, height, lz4: lz4Flag, decompressedBytes,
        bytes: buf.subarray(off, off + byteCount),
        offset: off, byteCount,
      });
      off += byteCount;
    }
    images.push({ mips });
  }

  // 帧容器（GIF）原样保留：从当前位置到文件末尾都是它
  return {
    header, imageCount,
    container: { magic: cm.value, imageFormat, videoMp4 },
    images, framesStart: off, size: buf.length, valid: true,
  };
}

/** 直通图载荷 magic 是否与 imageFormat 相符（用来确认布局探测没选错） */
function payloadLooksImage(buf, mip, imageFormat) {
  if (imageFormat < 0 || !mip || mip.lz4 === 1) return true; // 压缩过/原始像素不判
  const o = mip.offset;
  if (imageFormat === FREE_IMAGE.PNG || imageFormat === FREE_IMAGE.GIF) {
    return buf[o] === 0x89 && buf[o + 1] === 0x50;
  }
  if (imageFormat === FREE_IMAGE.JPEG) return buf[o] === 0xFF && buf[o + 1] === 0xD8;
  return true;
}

/**
 * 自动解析：先按结构探测，命中不了再试 V3 / V4 两种布局，
 * 并用「载荷是不是 PNG/JPEG」兜底确认。宁可多解析两次，也不能把直通大图误判成坏包。
 */
function parseTex(buf) {
  let lastErr = null;
  for (const mode of [null, 'v3', 'v4']) {
    try {
      const t = parseTexLayout(buf, mode);
      const mip = t.images[0] && t.images[0].mips[0];
      if (mip && !payloadLooksImage(buf, mip, t.container.imageFormat)) {
        lastErr = new Error('直通图载荷与 imageFormat 不符（mip 布局探测错误）');
        continue;
      }
      return t;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('TEX 解析失败');
}

/** 分类：video / mobile / passthrough / dxt / raw / noimages / unknown */
function classify(tex) {
  if (videoPayload(tex)) return 'video';
  if (!tex.images.length) return 'noimages';
  if (isMobileCompatible(tex)) return 'mobile';
  if (tex.container.imageFormat >= 0) return 'passthrough';
  if (DXT_FORMATS.has(tex.header.format)) return 'dxt';
  if (RAW_FORMATS.has(tex.header.format)) return 'raw';
  return 'unknown';
}

/**
 * 是否已经是移动端可读形态：
 *   TEXB0004 + imageFormat=-1 + 非 MP4 + 单 mip + RGBA8/ETC2 + 尺寸与长度自洽
 */
function isMobileCompatible(tex) {
  const { header, container, images } = tex;
  if (container.magic !== 'TEXB0004') return false;
  if (container.imageFormat !== FREE_IMAGE.UNKNOWN || container.videoMp4 !== 0) return false;
  if (header.flags & TEX_FLAGS.IsGif) return false;
  if (!images.length) return false;
  for (const img of images) {
    if (img.mips.length !== 1) return false;
    const mip = img.mips[0];
    if (header.format === TEX_FORMAT.RGBA8888) {
      const need = checkedSize(mip.width, mip.height, 4);
      if (mip.lz4 === 1 && mip.decompressedBytes !== need) return false;
      if (mip.lz4 === 0 && mip.bytes.length !== need) return false;
    } else if (header.format === TEX_FORMAT.ETC2_RGBA8) {
      const blocks = Math.ceil(mip.width / 4) * Math.ceil(mip.height / 4) * 8;
      if (mip.lz4 === 1 && mip.decompressedBytes !== blocks) return false;
      if (mip.lz4 === 0 && mip.bytes.length !== blocks) return false;
    } else {
      return false;
    }
    // 逻辑尺寸要么等于 mip 尺寸，要么是同倍率的整数缩小（源包存在 8K 逻辑 + 1K mip 的图层）
    const rx = header.imageWidth / mip.width;
    const ry = header.imageHeight / mip.height;
    const intRatio = rx >= 1 && Math.abs(rx - Math.round(rx)) < 1e-6
      && Math.abs(rx - ry) < 1e-6;
    if (!intRatio) return false;
  }
  return true;
}

/** 这份缓冲看起来已经是上次转换出的移动端产物（续转用，不做哈希） */
function looksLikeMobileOutput(buf) {
  try {
    const tex = parseTex(buf);
    return isMobileCompatible(tex);
  } catch {
    return false;
  }
}

/** 视频纹理的基本校验：声明为 MP4 且确实有 mip */
function isVerifiedVideo(tex) {
  return (tex.container.imageFormat === FREE_IMAGE.MP4 || tex.container.videoMp4 === 1)
    && tex.images.length > 0 && tex.images[0].mips.length > 0;
}

/**
 * 取出「视频纹理」里真正的视频载荷。
 * 官方写的视频纹理有两种头：imageFormat=MP4/videoMp4=1，以及 imageFormat=-1/videoMp4=0
 * 但 flags 带 IsVideoTexture(32)（repkg 与桌面版都用后者）。所以以「载荷是不是 MP4/WebM」
 * 为准，不能只看容器声明。
 * @returns {{data:Buffer,width:number,height:number}|null}
 */
function videoPayload(tex) {
  if (tex.images.length !== 1 || tex.images[0].mips.length !== 1) return null;
  const mip = tex.images[0].mips[0];
  const data = mip.bytes;
  if (!data || data.length < 24) return null;
  const isMp4 = data.subarray(4, 8).toString('latin1') === 'ftyp';
  const isWebm = data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (!isMp4 && !isWebm) return null;
  return {
    data,
    width: mip.width || tex.header.imageWidth,
    height: mip.height || tex.header.imageHeight,
  };
}

/**
 * 写「视频纹理」TEX（与官方/repkg 一致：TEXB0004 + imageFormat=-1 + videoMp4=0 + V3 mip，
 * mip 载荷整段就是 MP4）。Android 端认这种结构，且 texture 尺寸与视频一致。
 */
function buildVideoTex({ format, flags, unk, width, height, mp4 }) {
  const parts = [
    writeNString('TEXV0005'),
    writeNString('TEXI0001'),
    Buffer.concat([
      i32(format), i32(flags), i32(width), i32(height), i32(width), i32(height), i32(unk || 0),
    ]),
    writeNString('TEXB0004'),
    i32(1),
    i32(FREE_IMAGE.UNKNOWN),
    i32(0),
    i32(1),
    i32(width),
    i32(height),
    i32(0),
    i32(0),
    i32(mp4.length),
    mp4,
  ];
  return Buffer.concat(parts);
}

/**
 * 视频载荷体检：不调 ffmpeg，只看 MP4 box 结构判断「手机端会不会画错」。
 *
 * 手机端是拿 tex 头当像素声明用的：flags 里没有 IsVideoTexture(32)，它就把 mip 载荷
 * 直接按 RGBA 上传。源包里确实存在这种写法（MP4 码流 + flags=2 + mip 声明成
 * 1920×1080 裸像素，长度还正好等于一帧），H.264 字节被当像素采样出来就是整屏彩色雪花。
 * 所以打包时必须自己认载荷，不能只信头。
 *
 * @returns {{isMp4:boolean,isWebm:boolean,codec:string,truncated:boolean}|null}
 *   codec: stsd 里第一个样本条目的 fourcc（avc1/av01/hvc1/vp09…），取不到为空串
 *   truncated: 顶层 box 声明长度超过实际字节，说明码流被砍过，播到断点就没画面
 */
function videoHealth(data) {
  if (!data || data.length < 24) return null;
  const isMp4 = data.subarray(4, 8).toString('latin1') === 'ftyp';
  const isWebm = data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (!isMp4) return isWebm ? { isMp4: false, isWebm: true, codec: 'vp9', truncated: false } : null;

  let p = 0;
  let truncated = false;
  let moov = null;
  while (p + 8 <= data.length) {
    let size = data.readUInt32BE(p);
    let headLen = 8;
    if (size === 1 && p + 16 <= data.length) { size = Number(data.readBigUInt64BE(p + 8)); headLen = 16; }
    const type = data.subarray(p + 4, p + 8).toString('latin1');
    if (size === 0) break;           // 铺到文件尾，正常收尾
    if (size < headLen) break;       // 坏 box，后面的都不可信
    if (p + size > data.length) { truncated = true; break; }
    if (type === 'moov') moov = [p + headLen, p + size];
    p += size;
  }

  let codec = '';
  if (moov) {
    const i = data.subarray(moov[0], moov[1]).indexOf('stsd');
    if (i >= 0) {
      // stsd: 4 字节 magic + 4 字节 version/flags + 4 字节 entryCount + 4 字节 entrySize + 4 字节 fourcc
      const at = moov[0] + i + 16;
      if (at + 4 <= data.length) codec = data.subarray(at, at + 4).toString('latin1').replace(/[^\x20-\x7e]/g, '');
    }
  }
  return { isMp4: true, isWebm: false, codec, truncated };
}

/**
 * 自校验：视频纹理写盘前重新解析，确认手机端真的会按视频渲染，而不是当裸像素上传。
 */
function verifyVideoTex(buf) {
  const tex = parseTex(buf);
  const { header, container, images } = tex;
  if (container.magic !== 'TEXB0004') throw new Error(`输出容器不是 TEXB0004: ${container.magic}`);
  if (container.imageFormat !== FREE_IMAGE.UNKNOWN || container.videoMp4 !== 0) throw new Error('输出被标成了 MP4 容器');
  if (header.format !== TEX_FORMAT.RGBA8888) throw new Error(`输出格式不是 RGBA8888: ${header.format}`);
  if (!(header.flags & TEX_FLAGS.IsVideoTexture)) throw new Error('输出缺少 IsVideoTexture 标志，手机端会把它当裸像素');
  if (!images.length || !images[0].mips.length) throw new Error('输出没有图像数据');
  const mip = images[0].mips[0];
  if (mip.lz4 !== 0) throw new Error('视频 mip 不该是 LZ4');
  if (mip.decompressedBytes) throw new Error('视频 mip 不该声明解压后字节数');
  const health = videoHealth(mip.bytes);
  if (!health || !health.isMp4) throw new Error('输出载荷不是 MP4');
  if (health.codec !== 'avc1') throw new Error(`输出编码不是 H.264（${health.codec || '未知'}）`);
  if (health.truncated) throw new Error('输出的 MP4 被截断');
  if (header.textureWidth !== mip.width || header.textureHeight !== mip.height) throw new Error('输出纹理尺寸与视频尺寸不一致');
  return true;
}

// ---- 图片解码（直通载荷）----
// Rust 引擎是必需组件，PNG/JPEG 解码只有 Rust 一条路；失败就返回 null，调用方保留原文件。

/**
 * 解码 PNG 到直色 RGBA8（不做预乘）。尺寸从 IHDR 直接读（PNG 规定 IHDR 是第一个 chunk）。
 * 隔行图等 Rust 不支持的形态解码会失败，返回 null，由调用方保留原文件。
 * @returns {{width:number,height:number,data:Buffer}|null}
 */
function decodePng(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  if (buf.readUInt32BE(12) !== 0x49484452) return null;
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (!w || !h) return null;
  try {
    return { width: w, height: h, data: rusttex.pngDecode(buf, w, h) };
  } catch (e) {
    return null;
  }
}

/** 解码 JPEG（baseline / 扩展 / 渐进式，全部由 Rust 实现，输出与 jpeg-js 逐字节一致） */
function decodeJpeg(buf) {
  try {
    const r = rusttex.jpegDecode(buf);
    return { width: r.width, height: r.height, data: Buffer.from(r.data) };
  } catch (e) {
    return null;
  }
}


// ---- 语义判定：数据图不许有损 ----
const DATA_TOKENS = new Set([
  'normal', 'normals', 'nrm', 'bump', 'mask', 'masks', 'alpha', 'opacity', 'spec', 'specular',
  'metal', 'metallic', 'rough', 'roughness', 'ao', 'occlusion', 'height', 'disp', 'displacement',
  'lut', 'gradient', 'curve', 'data', 'sdf', 'thickness', 'flow', 'velocity', 'depth', 'id',
]);
const COLOR_TOKENS = new Set([
  'albedo', 'diffuse', 'color', 'colour', 'basecolor', 'basecolour', 'texture', 'tex', 'image',
  'bg', 'background', 'sky', 'cloud', 'clouds', 'light', 'glow', 'noise', 'pattern', 'emissive',
  'sticker', 'sprite', 'photo', 'poster',
]);

/**
 * 纹理语义：'data'（数据图，禁止降采样）、'color'（彩色图，允许降采样）、'unknown'。
 * 只用文件名启发式 —— 判不准就当 unknown，按最保守的方式处理。
 */
function semanticOf(relPath) {
  const base = String(relPath || '').replace(/\\/g, '/').split('/').pop() || '';
  const tokens = base.toLowerCase().replace(/\.[a-z0-9]+$/, '').split(/[^a-z0-9]+/).filter(Boolean);
  if (!tokens.length) return 'unknown';
  if (tokens.some((t) => DATA_TOKENS.has(t))) return 'data';
  if (tokens.some((t) => COLOR_TOKENS.has(t))) return 'color';
  return 'unknown';
}

// ---- 路由 ----
/**
 * 决定一个 .tex 该怎么处理（不读写）。
 * @returns {{route:string, reason:string, pixels:number, width:number, height:number, animated:boolean}}
 */
function inspectTex(buf, opts = {}) {
  const maxRgbaBytes = opts.maxRgbaBytes || DEFAULT_MAX_RGBA_BYTES;
  let tex;
  try {
    tex = parseTex(buf);
  } catch (e) {
    return { route: 'failed', reason: `TEX 解析失败: ${e.message}`, pixels: 0, width: 0, height: 0, animated: false };
  }
  const { header } = tex;
  const animated = (header.flags & TEX_FLAGS.IsGif) !== 0;
  const video = videoPayload(tex);
  if (video) {
    const target = videoUtil.targetLongEdge(video.width, video.height, opts.videoPreset || opts.preset, opts);
    const health = videoHealth(video.data) || { codec: '', truncated: false };
    // 手机端只认 tex 头：缺 IsVideoTexture 会把 MP4 码流当裸像素上传（整屏雪花），
    // AV1/WebM 多数机器没有解码器，被截断的 MP4 播到断点就没画面。这三种都得重做，不能原样保留。
    const needsRepair = (header.flags & TEX_FLAGS.IsVideoTexture) === 0
      || health.truncated
      || (health.isMp4 && health.codec && health.codec !== 'avc1');
    return {
      route: target > 0 || needsRepair ? 'video-texture-shrink' : 'video-texture',
      reason: target > 0
        ? `视频纹理 ${video.width}x${video.height}，档位 ${videoUtil.videoTarget(opts.videoPreset || opts.preset).label} 将缩到最长边 ${target}px`
        : (needsRepair
          ? `视频纹理 ${video.width}x${video.height}（${health.truncated ? 'MP4 被截断' : (health.codec || '编码未知')}），要按 H.264 重做一份`
          : '视频纹理（H.264 载荷 + IsVideoTexture 标志，手机端可直接解码）'),
      pixels: 0, width: video.width, height: video.height, animated: true,
    };
  }
  const kind = classify(tex);
  const largest = tex.images.reduce((max, img) => {
    const w = img.mips.length ? img.mips[0].width : 0;
    const h = img.mips.length ? img.mips[0].height : 0;
    return Math.max(max, w * h);
  }, 0);
  const width = header.imageWidth;
  const height = header.imageHeight;

  if (kind === 'video') {
    const ok = isVerifiedVideo(tex);
    return {
      route: ok ? 'keep-video' : 'keep-video-unverified',
      reason: ok ? '视频纹理，移动端可读' : '视频纹理结构不完整，原样保留',
      pixels: largest, width, height, animated,
    };
  }
  if (kind === 'noimages') return { route: 'keep-empty', reason: '没有图像数据', pixels: 0, width, height, animated };
  if (kind === 'mobile') return { route: 'keep-mobile', reason: '已是移动端形态（单 mip + RGBA8/ETC2）', pixels: largest, width, height, animated };
  if (kind === 'unknown') return { route: 'keep-unsupported', reason: `不支持的源格式 ${header.format}`, pixels: largest, width, height, animated };
  if (largest * 4 > maxRgbaBytes) {
    return {
      route: 'keep-budget',
      reason: `解码需要约 ${(largest * 4 / 1048576).toFixed(1)}MB，超过 ${(maxRgbaBytes / 1048576).toFixed(0)}MB 预算；`
        + '原样保留会让手机端读不出来，建议调高 --max-texture-mb 或改用均衡/流畅档位',
      pixels: largest, width, height, animated,
    };
  }
  if (animated) return { route: 'convert-animated', reason: '动图逐帧转 RGBA8（不改尺寸/帧表）', pixels: largest, width, height, animated };
  return {
    route: kind === 'passthrough' ? 'convert-image' : (kind === 'dxt' ? 'convert-dxt' : 'convert-raw'),
    reason: kind === 'passthrough' ? '直通编码图 -> RGBA8+LZ4' : (kind === 'dxt' ? 'DXT -> RGBA8+LZ4' : '原始像素 -> RGBA8+LZ4'),
    pixels: largest, width, height, animated,
  };
}

/**
 * 整包统一缩放倍率：先按 reduction 取 1/2、1/4，再用 maxDimension 约束最大的一条纹理。
 * 关键是这个倍率由「整包最大的纹理」算出来，之后所有纹理都乘同一个倍率，
 * 这样 8K 背景和 512 的小贴图会一起等比缩小，不会出现各自缩、图层错位。
 */
function uniformScale(maxSourceDim, preset) {
  if (!preset || maxSourceDim <= 0) return 1;
  let scale = preset.reduction > 1 ? 1 / preset.reduction : 1;
  if (preset.maxDimension && maxSourceDim * scale > preset.maxDimension) {
    scale = preset.maxDimension / maxSourceDim;
  }
  return scale > 1 ? 1 : scale;
}

/** 自校验：重新解析输出，确认移动端真的能读。不通过就抛错（调用方回退原文件）。 */
function verifyMobileTex(buf, expect = {}) {
  const tex = parseTex(buf);
  const { header, container, images } = tex;
  if (header.format !== TEX_FORMAT.RGBA8888) throw new Error(`输出格式不是 RGBA8888: ${header.format}`);
  if (container.magic !== 'TEXB0004') throw new Error(`输出容器不是 TEXB0004: ${container.magic}`);
  if (container.imageFormat !== FREE_IMAGE.UNKNOWN) throw new Error('输出的 imageFormat 不是 -1');
  if (container.videoMp4 !== 0) throw new Error('输出被标成了 MP4');
  if (!images.length) throw new Error('输出没有图像');
  for (const img of images) {
    if (img.mips.length !== 1) throw new Error(`输出 mip 数为 ${img.mips.length}，应为 1`);
    const mip = img.mips[0];
    const need = checkedSize(mip.width, mip.height, 4);
    if (mip.lz4 === 1 && mip.decompressedBytes !== need) throw new Error(`输出解压长度不符: ${mip.decompressedBytes} != ${need}`);
    if (mip.lz4 === 0 && mip.bytes.length !== need) throw new Error(`输出未压缩长度不符: ${mip.bytes.length} != ${need}`);
  }
  if (typeof expect.width === 'number' && header.imageWidth !== expect.width) {
    throw new Error(`输出宽度不符: ${header.imageWidth} != ${expect.width}`);
  }
  if (typeof expect.height === 'number' && header.imageHeight !== expect.height) {
    throw new Error(`输出高度不符: ${header.imageHeight} != ${expect.height}`);
  }
  if (expect.framesTail) {
    const tail = buf.subarray(tex.framesStart);
    if (!tail.equals(expect.framesTail)) throw new Error('动图帧表在转换后被改动了');
  }
  return true;
}

/**
 * 把视频纹理重做成手机端能直接解的形式：H.264/yuv420p + IsVideoTexture 标志 + dec=0 的 mip。
 *
 * 高画质档不再「原样保留」——源包里缺标志、AV1 编码、被截断的 MP4 都会在手机上出花屏或
 * 播到一半断掉，这三类一律重做（不用缩边时按原始最长边重编码）。
 * 已经完好的 H.264 且不用缩边时只补 tex 头，码流一个字节都不动，也不依赖 ffmpeg。
 */
function shrinkVideoTex(buf, info, opts = {}) {
  const tex = parseTex(buf);
  const video = videoPayload(tex);
  if (!video) return { changed: false, route: 'video-texture', reason: '视频载荷异常，原样保留' };
  const health = videoHealth(video.data) || { codec: '', truncated: false };
  const missingFlag = (tex.header.flags & TEX_FLAGS.IsVideoTexture) === 0;
  const naturalLong = Math.max(video.width, video.height);
  const target = videoUtil.targetLongEdge(video.width, video.height, opts.videoPreset || opts.preset, opts) || naturalLong;
  const flags = (tex.header.flags & ~TEX_FLAGS.IsGif) | TEX_FLAGS.IsVideoTexture;
  const format = tex.header.format;
  const unk = tex.header.unk;

  // 码流是完好的 H.264、又不需要缩边：只补头
  if (!health.truncated && health.codec === 'avc1' && target >= naturalLong) {
    const out = buildVideoTex({ format, flags, unk, width: video.width, height: video.height, mp4: video.data });
    try {
      verifyVideoTex(out);
    } catch (e) {
      return { changed: false, route: 'keep-video', reason: `视频头重写校验失败，原样保留（${e.message}）` };
    }
    return {
      changed: true,
      bytes: out,
      route: 'video-texture-header',
      reason: missingFlag ? '视频纹理补齐 IsVideoTexture 标志（码流未动）' : '视频纹理头已规范化（码流未动）',
      width: video.width,
      height: video.height,
    };
  }

  const ffmpeg = videoUtil.findFfmpeg(opts);
  if (!ffmpeg) {
    return {
      changed: false,
      route: 'keep-video-noffmpeg',
      reason: `视频纹理 ${video.width}x${video.height} 需要重做成 H.264，但没找到 ffmpeg，只能原样保留 —— ${require('./ffmpeg').missingHelpShort()}`,
    };
  }

  let lastError = '';
  let res = null;
  let frameOnly = false;
  for (const mode of [false, true]) {
    try {
      res = videoUtil.transcodeBuffer(video.data, {
        width: video.width, height: video.height, target, ffmpeg,
        opts: { ...opts, frameOnly: mode, keepAudio: !mode && opts.preserveAudio === true },
      });
      if (res && res.mp4) { frameOnly = mode; break; }
    } catch (e) {
      res = null;
      lastError = String((e && e.message) || e).split('\n')[0];
    }
  }
  if (!res || !res.mp4) {
    const tail = /ETIMEDOUT|timed out/i.test(lastError) ? '（转码超时）' : '';
    return { changed: false, route: 'keep-video-transcode-failed', reason: `视频转码失败，原样保留${tail}（${lastError || '没有产出 MP4'}）` };
  }

  const dims = { width: res.width, height: res.height };
  const out = buildVideoTex({ format, flags, unk, width: dims.width, height: dims.height, mp4: res.mp4 });
  try {
    verifyVideoTex(out);
  } catch (e) {
    return { changed: false, route: 'keep-video', reason: `视频输出校验失败，原样保留（${e.message}）` };
  }
  return {
    changed: true,
    bytes: out,
    route: frameOnly ? 'video-texture-frame' : 'video-texture-shrink',
    reason: frameOnly
      ? `视频纹理 ${video.width}x${video.height} 的码流${health.truncated ? '被截断' : '解不开'}，退化成单帧 H.264（图层保留，画面静止）`
      : `视频纹理 ${video.width}x${video.height} -> ${dims.width}x${dims.height}（H.264/yuv420p，手机端兼容）`,
    width: dims.width,
    height: dims.height,
  };
}
/**
 * 判断一份纹理能否整包交给 rust-tex（目录转换里用来批量收集任务）。
 * 与 convertTexBuffer 的路由条件保持一致：非直通图 / 直通 PNG、JPEG / 动图 GIF。
 */
function rustPacketJob(buf, opts, info) {
  let tex;
  try { tex = parseTex(buf); } catch { return null; }
  const preset = typeof opts.preset === 'string' ? presetOf(opts.preset) : (opts.preset || presetOf('high'));
  let semantic = opts.semantic || semanticOf(opts.relPath);
  // 文件名没有线索时按彩色图对待：真正需要保真的 mask/normal/roughness 等会命中词表，
  // 命中不了的（俄文/中文文件名、截图、无名贴图）不该被当成数据图锁死原尺寸。
  if (semantic === 'unknown') semantic = 'color';
  const animated = (tex.header.flags & TEX_FLAGS.IsGif) !== 0;
  // 视频纹理（包括被写成裸 RGBA 坏头的那种）一律不让路给 rust-tex：那边只认像素，
  // 会把 H.264/AV1 码流当 RGBA 上传（手机端整屏雪花），或直接判"载荷不足"丢掉修复机会。
  // 让给 convertTexBuffer 的视频分支统一规范化：补 IsVideoTexture、转 H.264、必要时只留一帧。
  if ((tex.header.flags & TEX_FLAGS.IsVideoTexture) !== 0 || videoPayload(tex)) return null;
  const scale = (!animated && semantic !== 'data')
    ? (typeof opts.scale === 'number' ? opts.scale : uniformScale(Math.max(tex.header.imageWidth, tex.header.imageHeight), preset))
    : 1;
  const rustPacket = tex.container.imageFormat < 0
    || tex.container.imageFormat === FREE_IMAGE.PNG
    || tex.container.imageFormat === FREE_IMAGE.JPEG
    || (animated && tex.container.imageFormat === FREE_IMAGE.GIF);
  if (!rustPacket) return null;
  const mip0 = tex.images[0] && tex.images[0].mips[0];
  return {
    scale,
    framesTail: animated,
    reason: (info && info.reason) || '转换',
    tail: tex.framesStart < buf.length ? buf.subarray(tex.framesStart) : null,
    // 补偿 autosize 图层 scale 时要用「转之前的真实像素尺寸」
    sourceWidth: mip0 ? mip0.width : tex.header.imageWidth,
    sourceHeight: mip0 ? mip0.height : tex.header.imageHeight,
  };
}

/**
 * 单个纹理转换（不写盘）。
 * @param {Buffer} buf
 * @param {{relPath?:string, preset?:object|string, maxRgbaBytes?:number, semantic?:string, force?:boolean,
 *          videoMaxWidth?:number, scale?:number}} opts
 * @returns {{changed:boolean, bytes?:Buffer, reason:string, route:string, width?:number, height?:number, downsampled?:boolean}}
 */
function convertTexBuffer(buf, opts = {}) {
  const info = inspectTex(buf, opts);
  if (info.route === 'video-texture') {
    return { changed: false, route: 'video-texture', reason: info.reason, width: info.width, height: info.height };
  }
  if (info.route === 'video-texture-shrink') {
    return shrinkVideoTex(buf, info, opts);
  }
  if (!opts.force && !info.route.startsWith('convert')) {
    return { changed: false, route: info.route, reason: info.reason };
  }

  let tex;
  try {
    tex = parseTex(buf);
  } catch (e) {
    return { changed: false, route: 'keep', reason: `TEX 解析失败: ${e.message}` };
  }
  const preset = typeof opts.preset === 'string' ? presetOf(opts.preset) : (opts.preset || presetOf('high'));
  let semantic = opts.semantic || semanticOf(opts.relPath);
  // 文件名没有语义线索时按彩色图对待，允许按画质档位降采样：
  // 真正需要保真的蒙版/法线/粗糙度通常带 mask/normal/roughness 等词，会命中词表。
  // 判不出来的大图（4K 截图、俄文/中文文件名）一直锁原尺寸会把画质档位架空。
  if (semantic === 'unknown') semantic = 'color';
  const animated = (tex.header.flags & TEX_FLAGS.IsGif) !== 0;
  const framesTail = tex.framesStart < buf.length ? buf.subarray(tex.framesStart) : null;

  const logicalW = tex.header.imageWidth;
  const logicalH = tex.header.imageHeight;
  // 数据图不做有损缩放；动图尺寸一变帧表就对不上，也保持原尺寸
  const scale = (!animated && semantic !== 'data')
    ? (typeof opts.scale === 'number' ? opts.scale : uniformScale(Math.max(logicalW, logicalH), preset))
    : 1;

  // 非直通图（DXT / RGBA8 / R8 / RG88）以及直通 PNG，整包交给 Rust：
  // 容器读写、解码、裁剪、缩放、LZ4 都在一个进程里做完，不再每张图拆成多次调用。
  // 动图（GIF）连帧表和尾巴一起进 Rust：帧载荷都是 PNG/JPEG，尺寸不变、不缩放。
  {
    const fast = rusttex.texConvert(buf, scale, animated);
    verifyMobileTex(fast.bytes, {
      width: fast.width,
      height: fast.height,
      framesTail: animated ? framesTail : null,
    });
    return {
      changed: true,
      bytes: fast.bytes,
      route: info.route,
      reason: info.reason + (fast.downsampled ? '（已降采样）' : ''),
      width: fast.width,
      height: fast.height,
      sourceWidth: tex.header.textureWidth || fast.width,
      sourceHeight: tex.header.textureHeight || fast.height,
      downsampled: fast.downsampled,
    };
  }

  throw new Error('这个纹理形态没有可用的转换路径（JS 逐帧管线已删除，全部由 Rust 处理）');
}

/**
 * 批量处理目录里的 .tex。
 * @param {string} dir
 * @param {{onLog?:Function, preset?:object|string, maxRgbaBytes?:number, maxFileBytes?:number,
 *          skipRelPaths?:Set<string>, semanticOf?:Function, onResource?:Function,
 *          checkpoint?:object}} opts
 *        checkpoint 是 convertplan.Checkpoint 实例；给了就支持断点续转
 * @returns {{stats:object, warnings:string[], outcomes:Array}}
 */
/**
 * 扫一遍目录，用「整包最大的可缩放静态纹理」算出统一倍率。
 * 按 header 的逻辑尺寸算：多数源包 imageWidth/Height 等于 mip 尺寸。
 * autosize 图层的尺寸补偿由 pack 阶段按实际缩放倍率改场景 scale 完成。
 */
function measureUniformScale(dir, preset, semanticFn, skip, maxFileBytes) {
  if (!preset || (preset.reduction <= 1 && !preset.maxDimension)) return 1;
  let maxDim = 0;
  // 量尺阶段读不了目录就抛：算出的倍率会偏小，背景缩不下去、还得重打
  walkFiles(dir, (abs, rel) => {
    if (!/\.tex$/i.test(abs)) return;
    if (skip.has(rel)) return;
    try {
      if (maxFileBytes && fs.statSync(abs).size > maxFileBytes) return;
      const buf = fs.readFileSync(abs);
      const tex = parseTex(buf);
      if (videoPayload(tex)) return;
      if (tex.header.flags & TEX_FLAGS.IsGif) return;
      const kind = classify(tex);
      // mobile（上次已转好的 RGBA8）也要参与量尺：换档位再转时它们同样是可缩放彩色纹理，
      // 漏掉它们会让「整包统一倍率」偏小，背景反而没缩。
      if (kind === 'noimages') return;
      let semantic = semanticFn(rel);
      // 和 convertTexBuffer 的兜底保持一致：判不出语义就当彩色图
      if (semantic === 'unknown') semantic = 'color';
      if (semantic === 'data') return;
      // 以「实际 mip 尺寸」为准：部分包 header.imageWidth 比真实载荷小
      // （4K 截图可能只写 2048），按 header 量会漏掉最大的一张，整包倍率退回 1。
      const mipW = tex.images[0] && tex.images[0].mips[0] ? tex.images[0].mips[0].width : 0;
      const mipH = tex.images[0] && tex.images[0].mips[0] ? tex.images[0].mips[0].height : 0;
      maxDim = Math.max(maxDim, tex.header.imageWidth, tex.header.imageHeight, mipW, mipH);
    } catch { /* 坏文件留给正式转换阶段报错 */ }
  });
  return uniformScale(maxDim, preset);
}

function convertTexDir(dir, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const preset = typeof opts.preset === 'string' ? presetOf(opts.preset) : (opts.preset || presetOf('high'));
  const maxRgbaBytes = opts.maxRgbaBytes || DEFAULT_MAX_RGBA_BYTES;
  const maxFileBytes = opts.maxFileBytes || DEFAULT_MAX_FILE_BYTES;
  const semanticFn = opts.semanticOf || semanticOf;
  const skip = opts.skipRelPaths || new Set();
  const checkpoint = opts.checkpoint || null;
  const isCancelled = typeof opts.isCancelled === 'function' ? opts.isCancelled : null;
  const checkCancelled = () => {
    if (!isCancelled || !isCancelled()) return;
    const e = new Error('任务已取消');
    e.cancelled = true;
    e.code = 'CANCELLED';
    throw e;
  };
  checkCancelled();
  // 先算整包统一倍率：所有静态纹理乘同一个比例；autosize 图层在 pack 阶段补 scale
  const scale = measureUniformScale(dir, preset, semanticFn, skip, maxFileBytes);
  if (scale < 1) onLog(`  统一缩放: ${(scale * 100).toFixed(1)}%（整包静态纹理按同一比例缩小）`);

  const stats = {
    total: 0, converted: 0, kept: 0, failed: 0, video: 0, budget: 0, resumed: 0,
    downsampled: 0, bytesIn: 0, bytesOut: 0,
    routes: Object.create(null),
  };
  const warnings = [];
  const outcomes = [];

  const files = [];
  // 列不出目录就抛：漏掉的纹理不会被转换，会以未转换格式进包
  walkFiles(dir, (abs, rel) => {
    if (!/\.tex$/i.test(abs)) return;
    files.push({ abs, rel });
  });

  const pending = [];
  for (const { abs, rel } of files) {
      checkCancelled();
      stats.total++;
      if (skip.has(rel)) { stats.kept++; continue; }

      const st = fs.statSync(abs);
      if (st.size > maxFileBytes) {
        stats.budget++;
        warnings.push(`${rel}: 文件 ${(st.size / 1048576).toFixed(1)}MB 超过读取上限，原样保留`);
        outcomes.push({ path: rel, route: 'keep-budget', reason: '文件过大', changed: false, bytesIn: st.size, bytesOut: st.size });
        continue;
      }
      const buf = fs.readFileSync(abs);

      // 断点续转：有记录 + 磁盘上这份已经是移动端可读产物，就直接跳过。
      // 不再对整个文件算 sha256 —— 换算子比哈希便宜，省掉每张大图一次全量哈希。
      const shaIn = null;
      if (checkpoint && checkpoint.has(rel) && looksLikeMobileOutput(buf)) {
        stats.resumed++;
        onLog(`  [纹理] ${rel}: 已是上次转换的产物，跳过`);
        continue;
      }

      const job = rustPacketJob(buf, { relPath: rel, preset, maxRgbaBytes, semantic: semanticFn(rel), scale }, { reason: '转换' });
      if (job) {
        pending.push({ abs, rel, size: st.size, shaIn, job });
        continue;
      }
      let r;
      try {
        r = convertTexBuffer(buf, {
          relPath: rel, preset, maxRgbaBytes, semantic: semanticFn(rel), scale,
          videoMaxWidth: opts.videoMaxWidth, videoPreset: opts.videoPreset,
          preserveAudio: opts.preserveAudio === true,
        });
      } catch (e) {
        stats.failed++;
        warnings.push(`${rel}: 转换失败，已保留原文件（${e.message}）`);
        outcomes.push({ path: rel, route: 'failed', reason: e.message, changed: false, bytesIn: st.size, bytesOut: st.size });
        onLog(`  [纹理] ${rel}: 转换失败 -> 保留原文件（${e.message}）`);
        continue;
      }
      stats.routes[r.route] = (stats.routes[r.route] || 0) + 1;

      if (r.changed) {
        writeFileAtomic(abs, r.bytes);
        if (checkpoint) checkpoint.record(rel, shaIn, null, r.route);
        stats.converted++;
        if (r.downsampled) stats.downsampled++;
        stats.bytesIn += buf.length;
        stats.bytesOut += r.bytes.length;
        const ratio = buf.length ? ((1 - r.bytes.length / buf.length) * 100).toFixed(0) : '0';
        onLog(`  [纹理] ${rel}: ${r.reason} ${r.width}x${r.height} (${(buf.length / 1048576).toFixed(2)} -> ${(r.bytes.length / 1048576).toFixed(2)} MB, ${ratio}%)`);
      } else {
        if (r.route === 'keep-budget') stats.budget++;
        else if (r.route.startsWith('keep-video') || r.route.startsWith('video-texture')) stats.video++;
        else if (r.route === 'failed') stats.failed++;
        else stats.kept++;
        // 原样保留的也记一笔，续转时不会反复解析
        if (checkpoint && r.route !== 'failed') checkpoint.record(rel, shaIn, null, r.route);
        if (r.route === 'keep-budget' || r.route === 'keep-unsupported' || r.route === 'keep-video-unverified'
          || r.route === 'keep-video-noffmpeg' || r.route === 'keep-video-transcode-failed' || r.route === 'failed') {
          warnings.push(`${rel}: ${r.reason}`);
        }
      }
      const outcome = {
        path: rel, route: r.route, reason: r.reason, changed: !!r.changed,
        width: r.width, height: r.height, downsampled: !!r.downsampled,
        sourceWidth: r.sourceWidth, sourceHeight: r.sourceHeight,
        bytesIn: buf.length, bytesOut: r.changed ? r.bytes.length : buf.length,
      };
      outcomes.push(outcome);
      if (opts.onResource) opts.onResource(outcome);
  }

  // 一批纹理交给 rust-tex 一个进程跑完：先写临时文件，校验通过再原子替换，
  // 中途失败或校验不过就保留原文件（与单张转换语义一致）。
  if (pending.length) {
    const tmpPaths = pending.map((p) => `${p.abs}.wempkg.tmp`);
    const cleanupTmp = () => {
      for (const t of tmpPaths) { try { fs.unlinkSync(t); } catch { /* ignore */ } }
    };
    // 分批 + 逐张兜底：一个进程崩了/超时不该让整包纹理全灭。
    // 性能 32 / 平衡 16 / 省电 8；低内存设备强制 8 张，避免一次解太多大图把后台进程撑爆。
    const wantBatch = Number(opts.textureBatchMax);
    const BATCH_MAX = opts.lowMemory ? 8 : (Number.isFinite(wantBatch) && wantBatch > 0 ? Math.max(1, Math.min(32, Math.floor(wantBatch))) : 32);
    let results = [];
    try {
      for (let start = 0; start < pending.length; start += BATCH_MAX) {
        checkCancelled();
        const slice = pending.slice(start, start + BATCH_MAX);
        const jobs = slice.map((p, i) => ({
          inPath: p.abs,
          outPath: `${p.abs}.wempkg.tmp`,
          scale: p.job.scale,
          framesTail: p.job.framesTail,
        }));
        let chunk = null;
        try {
          chunk = rusttex.texConvertBatch(jobs);
        } catch (e) {
          warnings.push(`纹理批处理失败，改为逐张重试（${e.message}）`);
        }
        if (!chunk) {
          chunk = slice.map((p, i) => {
            try { fs.unlinkSync(jobs[i].outPath); } catch { /* ignore */ }
            try {
              const r = rusttex.texConvert(fs.readFileSync(p.abs), p.job.scale, p.job.framesTail);
              if (!r) return { ok: false, error: '引擎不可用' };
              fs.writeFileSync(jobs[i].outPath, r.bytes);
              return { ok: true, verified: false, width: r.width, height: r.height, downsampled: r.downsampled, outBytes: r.bytes.length };
            } catch (per) {
              return { ok: false, error: per.message };
            }
          });
        }
        results = results.concat(chunk);
      }
      checkCancelled();
    } catch (e) {
      if (e && e.cancelled) cleanupTmp();
      throw e;
    }
    pending.forEach((p, i) => {
      const res = (results && results[i]) || { ok: false, error: '无结果' };
      if (!res.ok) {
        try { fs.unlinkSync(tmpPaths[i]); } catch { /* ignore */ }
        stats.failed++;
        warnings.push(`${p.rel}: 转换失败，已保留原文件（${res.error}）`);
        outcomes.push({ path: p.rel, route: 'failed', reason: res.error, changed: false, bytesIn: p.size, bytesOut: p.size });
        onLog(`  [纹理] ${p.rel}: 转换失败 -> 保留原文件（${res.error}）`);
        return;
      }
      // Rust 端已自校验（verified），这里不再回读产物重解析；断点也不再需要产物哈希
      let bytes = null;
      try {
        if (res.verified) {
          fs.renameSync(tmpPaths[i], p.abs);
        } else {
          bytes = fs.readFileSync(tmpPaths[i]);
          verifyMobileTex(bytes, { width: res.width, height: res.height, framesTail: p.job.framesTail ? p.job.tail : null });
          fs.renameSync(tmpPaths[i], p.abs);
        }
      } catch (e) {
        try { fs.unlinkSync(tmpPaths[i]); } catch { /* ignore */ }
        stats.failed++;
        warnings.push(`${p.rel}: 转换产物校验失败，已保留原文件（${e.message}）`);
        outcomes.push({ path: p.rel, route: 'failed', reason: e.message, changed: false, bytesIn: p.size, bytesOut: p.size });
        return;
      }
      stats.routes['convert-image'] = (stats.routes['convert-image'] || 0) + 1;
      stats.converted++;
      if (res.downsampled) stats.downsampled++;
      stats.bytesIn += p.size;
      const outBytes = bytes ? bytes.length : (res.outBytes || p.size);
      stats.bytesOut += outBytes;
      if (checkpoint) checkpoint.record(p.rel, null, null, 'convert-image');
      const reason = p.job.reason + (res.downsampled ? '（已降采样）' : '');
      const ratio = p.size ? ((1 - outBytes / p.size) * 100).toFixed(0) : '0';
      onLog(`  [纹理] ${p.rel}: ${reason} ${res.width}x${res.height} (${(p.size / 1048576).toFixed(2)} -> ${(outBytes / 1048576).toFixed(2)} MB, ${ratio}%)`);
      const outcome = {
        path: p.rel, route: 'convert-image', reason, changed: true,
        width: res.width, height: res.height, downsampled: !!res.downsampled,
        // 少了这两个，pack 阶段就没法反向放大 autosize 图层的 scale（整层会缩成小块）
        sourceWidth: p.job.sourceWidth, sourceHeight: p.job.sourceHeight,
        bytesIn: p.size, bytesOut: outBytes,
      };
      outcomes.push(outcome);
      if (opts.onResource) opts.onResource(outcome);
    });
  }

  if (stats.total) {
    onLog(`  纹理统计: 共 ${stats.total} 条，转换 ${stats.converted}（其中降采样 ${stats.downsampled}），保留 ${stats.kept}，视频 ${stats.video}，超预算 ${stats.budget}，失败 ${stats.failed}${stats.resumed ? `，续转跳过 ${stats.resumed}` : ''}`);
  }
  return { stats, warnings, outcomes, scale };
}


// ---------- TEX -> 独立图片/视频文件（工具箱导出用） ----------
const PNG_CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function pngCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ PNG_CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(pngCrc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

/** 把直色 RGBA8 编码成无交错 PNG（filter 0，zlib 压缩）；尺寸与长度先做硬校验 */
function encodePngRgba(width, height, rgba, opts = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`PNG 尺寸非法: ${width}x${height}`);
  }
  if (!Buffer.isBuffer(rgba) || rgba.length !== width * height * 4) {
    throw new Error(`PNG 像素数据长度不符: 期望 ${width * height * 4}，实际 ${rgba ? rgba.length : 0}`);
  }
  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = 0;
    rgba.copy(raw, row + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const level = Number.isFinite(opts.level) ? opts.level : 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function mipPayload(mip) {
  if (!mip) throw new Error('纹理没有图像数据');
  if (mip.lz4 === 1) {
    if (!Number.isInteger(mip.decompressedBytes) || mip.decompressedBytes < 0) throw new Error('mip 解压长度非法');
    const out = rusttex.lz4Decompress(Buffer.from(mip.bytes), mip.decompressedBytes);
    if (!out || out.length !== mip.decompressedBytes) throw new Error('mip LZ4 解压失败');
    return Buffer.from(out);
  }
  return mip.bytes;
}

/**
 * 把一份 .tex 解码为可独立查看的媒体文件。
 * 直通 PNG/JPEG/GIF 保留原始图片字节；视频纹理取出 MP4/WebM；DXT/RGBA/R8/RG88 解码后用 PNG 无损写出。
 * ETC2（当前 Rust 引擎未提供解码）等不支持的形态会抛错，由调用方跳过并汇总。
 * @returns {{ext:string, bytes:Buffer, width:number, height:number, format:string}}
 */
function texToImage(buf, opts = {}) {
  if (!Buffer.isBuffer(buf)) throw new Error('TEX 输入不是 Buffer');
  const tex = parseTex(buf);
  const video = videoPayload(tex);
  if (video) {
    const isMp4 = video.data.subarray(4, 8).toString('latin1') === 'ftyp';
    return { ext: isMp4 ? '.mp4' : '.webm', bytes: video.data, width: video.width, height: video.height, format: isMp4 ? 'mp4' : 'webm' };
  }
  const img = tex.images[0];
  const mip = img && img.mips[0];
  if (!mip) throw new Error('纹理没有图像数据');
  const width = mip.width || tex.header.imageWidth;
  const height = mip.height || tex.header.imageHeight;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error('纹理尺寸非法');
  const maxDim = Number.isFinite(opts.maxDimension) ? opts.maxDimension : 8192;
  if (width > maxDim || height > maxDim) throw new Error(`纹理尺寸 ${width}x${height} 超过导出上限 ${maxDim}px`);

  const freeImage = tex.container.imageFormat;
  if (freeImage >= 0) {
    const payload = mipPayload(mip);
    if (freeImage === FREE_IMAGE.PNG) {
      if (payload.length < 24 || payload.readUInt32BE(0) !== 0x89504e47) throw new Error('直通 PNG 载荷无效');
      return { ext: '.png', bytes: payload, width, height, format: 'png' };
    }
    if (freeImage === FREE_IMAGE.JPEG) {
      if (payload.length < 4 || payload[0] !== 0xff || payload[1] !== 0xd8) throw new Error('直通 JPEG 载荷无效');
      return { ext: '.jpg', bytes: payload, width, height, format: 'jpeg' };
    }
    if (freeImage === FREE_IMAGE.GIF) {
      if (payload.length >= 6 && payload.subarray(0, 3).toString('latin1') === 'GIF') {
        return { ext: '.gif', bytes: payload, width, height, format: 'gif' };
      }
      if (payload.length >= 24 && payload.readUInt32BE(0) === 0x89504e47) {
        return { ext: '.png', bytes: payload, width, height, format: 'png' };
      }
      throw new Error('GIF 纹理载荷无法直接导出为静态图片');
    }
    throw new Error(`不支持的直通图片格式: ${freeImage}`);
  }

  const maxRgbaBytes = Number.isFinite(opts.maxRgbaBytes) ? opts.maxRgbaBytes : DEFAULT_MAX_RGBA_BYTES;
  if (width * height * 4 > maxRgbaBytes) {
    throw new Error(`纹理解码需要约 ${(width * height * 4 / 1048576).toFixed(1)}MB，超过导出预算`);
  }
  let rgba;
  let format = '';
  if (DXT_FORMATS.has(tex.header.format)) {
    const blockBytes = tex.header.format === TEX_FORMAT.DXT1 ? 8 : 16;
    const need = Math.ceil(width / 4) * Math.ceil(height / 4) * blockBytes;
    const raw = mipPayload(mip);
    if (raw.length < need) throw new Error(`DXT 载荷不足: 需要 ${need}，实际 ${raw.length}`);
    const names = { [TEX_FORMAT.DXT1]: 'dxt1', [TEX_FORMAT.DXT3]: 'dxt3', [TEX_FORMAT.DXT5]: 'dxt5' };
    rgba = Buffer.from(rusttex.dxtDecode(raw.subarray(0, need), names[tex.header.format], width, height));
    format = names[tex.header.format];
  } else if (tex.header.format === TEX_FORMAT.RGBA8888) {
    const raw = mipPayload(mip);
    if (raw.length < width * height * 4) throw new Error(`RGBA8 载荷不足: 需要 ${width * height * 4}，实际 ${raw.length}`);
    rgba = raw.subarray(0, width * height * 4);
    format = 'rgba8';
  } else if (tex.header.format === TEX_FORMAT.R8) {
    const raw = mipPayload(mip);
    const need = width * height;
    if (raw.length < need) throw new Error(`R8 载荷不足: 需要 ${need}，实际 ${raw.length}`);
    rgba = Buffer.allocUnsafe(need * 4);
    for (let i = 0; i < need; i++) {
      const v = raw[i];
      const o = i * 4;
      rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = 255;
    }
    format = 'r8';
  } else if (tex.header.format === TEX_FORMAT.RG88) {
    const raw = mipPayload(mip);
    const need = width * height * 2;
    if (raw.length < need) throw new Error(`RG88 载荷不足: 需要 ${need}，实际 ${raw.length}`);
    const pixels = width * height;
    rgba = Buffer.allocUnsafe(pixels * 4);
    for (let i = 0; i < pixels; i++) {
      const v = raw[i * 2];
      const o = i * 4;
      rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = raw[i * 2 + 1];
    }
    format = 'rg88';
  } else {
    throw new Error(`不支持解码的纹理格式: ${tex.header.format}`);
  }
  if (!rgba || rgba.length !== width * height * 4) throw new Error('纹理解码输出长度异常');
  return { ext: '.png', bytes: encodePngRgba(width, height, rgba, { level: 6 }), width, height, format };
}

module.exports = {
  parseTex, classify, isMobileCompatible, inspectTex, convertTexBuffer, convertTexDir, rustPacketJob,
  verifyMobileTex, buildVideoTex, videoPayload, semanticOf, presetOf, PRESETS,
  decodePng, decodeJpeg, encodePngRgba, texToImage,
  FREE_IMAGE, TEX_FORMAT, TEX_FLAGS, videoHealth, verifyVideoTex,
};

