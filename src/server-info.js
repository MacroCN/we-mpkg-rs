'use strict';
/**
 * 服务端基础信息与代理展示辅助：不依赖 server 内部状态，供 /api/settings、/api/version、
 * /api/config 以及测试复用。
 */
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

function redactProxy(raw) {
  if (!raw) return '';
  return String(raw).split(';').map((entry) => {
    const eq = entry.indexOf('=');
    const prefix = eq > 0 && /^[a-z][a-z0-9+.-]*=$/i.test(entry.slice(0, eq + 1))
      ? entry.slice(0, eq + 1)
      : '';
    const endpoint = entry.slice(prefix.length).trim();
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `http://${endpoint}`);
      return `${prefix}${url.host || '已配置'}`;
    } catch {
      return prefix ? `${prefix}已配置` : '已配置';
    }
  }).join(';');
}

/** 代理配置是否包含账号密码（界面只回显脱敏后的 host，保存时未编辑就保留原值） */
function proxyHasAuth(raw) {
  const v = String(raw || '').trim();
  if (!v) return false;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `http://${v}`);
    return !!(url.username || url.password);
  } catch {
    return false;
  }
}

/**
 * 当前运行时的 assets buildId：
 *   - 安卓：NodeRunner 解包时把 `zip:<buildId>` 写在 files/.nodejs-stamp（与 nodejs-project 同级）；
 *   - 桌面/本地：读仓库里的 android/.../nodejs-build.json，方便诊断与测试。
 * 读不到就返回空串，不影响版本接口。
 */
function readBuildId() {
  const env = String(process.env.WE_MPKG_BUILD_ID || '').trim();
  if (env) return env.slice(0, 128);
  try {
    const stamp = fs.readFileSync(path.resolve(__dirname, '..', '..', '.nodejs-stamp'), 'utf8').trim();
    if (stamp.startsWith('zip:')) return stamp.slice(4).trim();
  } catch { /* 桌面/测试环境没有戳文件 */ }
  try {
    const j = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'android', 'app', 'src', 'main', 'assets', 'nodejs-build.json'), 'utf8'));
    return String(j.buildId || '').trim();
  } catch { /* 清单缺失时返回空 */ }
  return '';
}

/** 只暴露版本/引擎摘要，不返回本机路径、探测候选等内部细节 */
function runtimeVersionInfo() {
  let app = '';
  try { app = String(require('../package.json').version || ''); } catch { /* ignore */ }
  let rust = { enabled: false, engine: 'JS', mode: '', version: '' };
  try {
    const info = require('./rusttex').info();
    rust = {
      enabled: !!info.enabled,
      engine: info.engine || (info.enabled ? 'Rust' : 'JS'),
      mode: info.mode || '',
      version: info.version || '',
    };
  } catch { /* ignore */ }
  return {
    ok: true,
    app,
    node: process.versions.node || '',
    napi: process.versions.napi || '',
    openssl: process.versions.openssl || '',
    buildId: readBuildId(),
    rust,
  };
}

module.exports = { redactProxy, proxyHasAuth, readBuildId, runtimeVersionInfo };
