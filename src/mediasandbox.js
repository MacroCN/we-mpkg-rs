/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 不可信媒体子进程的公共沙箱约束。
 *
 * 所有解析工坊/用户提供的图片、纹理、容器、视频的子进程（rust-tex、rust-decode、
 * ffmpeg）都必须通过这里取最小环境变量与固定启动选项：
 *   - 不继承主服务的 refresh token、代理凭据、签名密钥等敏感环境变量；
 *   - 不经过 shell，参数始终是数组，避免文件路径/内容拼进命令行；
 *   - Windows 下隐藏控制台窗口（与 ffmpeg / rust-tex 既有行为一致）。
 *
 * 原生崩溃/内存失控由子进程边界隔离，主 Node 进程只通过 stdout/文件读结果。
 */

/** 子进程仍然需要的最小系统变量（动态库加载、临时目录、时区/语言、rustls 根证书） */
const CHILD_ENV_KEYS = Object.freeze([
  'PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
  'LD_LIBRARY_PATH', 'LANG', 'LC_ALL', 'TZ', 'WEM_NATIVE_LIB_DIR',
  'ANDROID_ROOT', 'ANDROID_DATA', 'ANDROID_ART_ROOT', 'ANDROID_I18N_ROOT', 'ANDROID_TZDATA_ROOT',
  // rust-decode fetch-helper / rust-tex 不主动读代理，但保留可选自定义证书路径给 TLS 栈
  'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
]);

/**
 * 生成子进程环境变量：只保留白名单键。
 * @param {Record<string,string>} [extra] 额外必需项（例如测试注入的路径）；不传即可
 */
function childEnv(extra) {
  const out = {};
  for (const k of CHILD_ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
  }
  if (extra && typeof extra === 'object') {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined || v === null) continue;
      out[k] = String(v);
    }
  }
  return out;
}

/** 通用的固定启动选项：禁止 shell、隐藏窗口、最小环境；调用方再合并 timeout/stdio 等 */
function spawnOptions(extra) {
  return Object.assign({
    shell: false,
    windowsHide: true,
    env: childEnv(),
  }, extra || {});
}

module.exports = { CHILD_ENV_KEYS, childEnv, spawnOptions };
