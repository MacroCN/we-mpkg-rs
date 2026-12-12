/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 * 容器读写实现参考 nxdyy/pkg2mpkg（MIT），版权归原作者；
 * 见 THIRD-PARTY-NOTICES.md 与 licenses/pkg2mpkg-MIT.txt。
 */
'use strict';
/**
 * Wallpaper Engine 容器格式（.pkg / .mpkg）编解码。
 *
 * 容器结构（桌面版 PKGV0024 与手机版 PKGM0020 完全一致，只有 magic 不同）：
 *   [int32 长度][magic 字符串]                  // "PKGV0024" / "PKGM0020"
 *   [int32 条目数]
 *   N × ( [int32 路径长度][路径 UTF-8][int32 offset][int32 length] )   // offset 相对数据区起点
 *   [数据区]
 *
 * 3.0.5 起容器解析/解包/重封装全部在 Rust（rust/tex-cli/src/pkg.rs）：
 * 本文件只留 magic 常量与路径工具，**不再有任何读写实现**。
 * 别再往这里加 buildPkg/parsePkg 之类的函数，测试基准见 test/golden/container/。
 */
const path = require('path');

/**
 * 容器头部用 i32 存 offset/length（WE 的读取器就是这么解的），
 * 所以「数据区总量」和「单条目」都封顶 2 GiB。留 8 MiB 给目录与对齐。
 * 这是唯一出处：video.js 的体积预算与 pack.js 的写前预检都引用它。
 */
const PKG_DATA_LIMIT = 2 * 1024 * 1024 * 1024 - 8 * 1024 * 1024;

const VIDEO_EXT_RE = /\.(mp4|webm|mov|mkv|avi|wmv|m4v)$/i;

/**
 * 体积超限时的报错（没超返回 null）。
 * 单独成函数是为了能直接单测文案与判定，不必真的造一个 2 GiB 的目录。
 */
function pkgSizeError(total, biggest, limit = PKG_DATA_LIMIT) {
  if (!(Number(total) > limit)) return null;
  const gb = (n) => (n / 1073741824).toFixed(2);
  const e = new Error(
    `打包内容 ${gb(total)} GB 超过 mpkg 上限（2 GiB）：`
    + (biggest && biggest.file ? `最大的是 ${biggest.file}（${gb(biggest.size)} GB）。` : '')
    + '当前 .pkg 头部用 32 位 offset 记录位置，装不下更大的容器。'
    + (biggest && VIDEO_EXT_RE.test(biggest.file)
      ? '这条视频太长，请换更短的视频；或把视频画质档位调低后重试。'
      : '请把画质档位调低后重试。')
  );
  e.code = 'PKG_TOO_LARGE';
  return e;
}

/** 桌面版来源包的魔数。运行时不参与写盘，只有测试/对照造源包时用（config.js 里那份已删，这里是唯一出处） */
const MAGIC_PC = 'PKGV0024';
/** 输出容器魔数：pack.js 的 pickMagic 选它（scene 及默认 video） */
const MAGIC_MOBILE = 'PKGM0020';
/** 输出容器魔数：video 且带 0014 标记时用（部分实现用 PKGM0014） */
const MAGIC_MOBILE_VIDEO = 'PKGM0014';

/** 统一用正斜杠，去掉危险片段 */
function normalizeEntryPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\/+/, '');
}

/** 把条目相对路径拼到 baseDir，拒绝 .. 与绝对路径（写盘前的最后一道检查） */
function safeJoin(baseDir, relPath) {
  const norm = normalizeEntryPath(relPath);
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length) throw new Error('条目路径为空');
  if (parts.some((p) => p === '.' || p === '..') || /^[A-Za-z]:/.test(norm)) {
    throw new Error(`不安全的条目路径（可能逃逸目录）: ${relPath}`);
  }
  return path.join(baseDir, ...parts);
}

module.exports = {
  PKG_DATA_LIMIT,
  pkgSizeError,
  MAGIC_PC,
  MAGIC_MOBILE,
  MAGIC_MOBILE_VIDEO,
  normalizeEntryPath,
  safeJoin,
};
