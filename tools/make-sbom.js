#!/usr/bin/env node
'use strict';
/**
 * 生成 CycloneDX 1.5 JSON 格式的 SBOM（软件物料清单）。
 *
 * 覆盖两类第三方依赖：
 *   - npm：package-lock.json 中的 packages（含开发依赖，便于复现构建环境）
 *   - Rust：rust/tex-cli/Cargo.lock 与 rust/decode/Cargo.lock 中的 crate
 *
 * 不联网、不依赖外部工具；release 流水线在 stamp 版本后调用，输出挂到 Release 附件。
 * 用法：
 *   node tools/make-sbom.js [输出文件] [版本]
 * 版本缺省取 VERSION 环境变量或 package.json 的 version。
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function npmComponents() {
  const lock = readJson(path.join(repoRoot, 'package-lock.json'));
  const out = [];
  for (const [key, pkg] of Object.entries(lock.packages || {})) {
    if (!key || !pkg || typeof pkg !== 'object') continue;
    if (pkg.link) continue;
    const version = String(pkg.version || '').trim();
    if (!version) continue;
    const marker = 'node_modules/';
    const at = key.lastIndexOf(marker);
    const name = String(pkg.name || (at >= 0 ? key.slice(at + marker.length) : key)).trim();
    if (!name) continue;
    const purl = `pkg:npm/${encodeURIComponent(name)}@${encodeURIComponent(version)}`;
    out.push({
      type: 'library',
      name,
      version,
      purl,
      'bom-ref': purl,
      properties: [{ name: 'we-mpkg-rs:ecosystem', value: 'npm' }],
    });
  }
  return out;
}

function parseCargoLock(text) {
  const out = [];
  let cur = null;
  const flush = () => {
    if (!cur || !cur.name || !cur.version) return;
    const name = cur.name;
    const version = cur.version;
    const purl = `pkg:cargo/${encodeURIComponent(name)}@${encodeURIComponent(version)}`;
    out.push({
      type: 'library',
      name,
      version,
      purl,
      'bom-ref': purl,
      properties: [{ name: 'we-mpkg-rs:ecosystem', value: 'cargo' }],
    });
  };
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '[[package]]') {
      flush();
      cur = {};
      continue;
    }
    if (!cur) continue;
    const m = /^([a-z-]+)\s*=\s*"(.*)"$/.exec(line);
    if (m && (m[1] === 'name' || m[1] === 'version')) cur[m[1]] = m[2];
  }
  flush();
  return out;
}

function main() {
  const pkg = readJson(path.join(repoRoot, 'package.json'));
  const outFile = path.resolve(process.argv[2] || path.join(repoRoot, 'dist', 'we-mpkg-rs-sbom.cdx.json'));
  const version = String(process.argv[3] || process.env.VERSION || pkg.version || '').trim();

  const seen = new Map();
  for (const c of npmComponents()) seen.set(c['bom-ref'], c);
  for (const rel of ['rust/tex-cli/Cargo.lock', 'rust/decode/Cargo.lock']) {
    const lock = path.join(repoRoot, rel);
    if (!fs.existsSync(lock)) continue;
    for (const c of parseCargoLock(fs.readFileSync(lock, 'utf8'))) seen.set(c['bom-ref'], c);
  }
  const components = [...seen.values()].sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref']));
  if (!components.length) throw new Error('没有从 package-lock.json / Cargo.lock 解析到任何依赖');

  const appRef = `pkg:generic/we-mpkg-rs@${encodeURIComponent(version)}`;
  const sbom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: [{ vendor: 'we-mpkg-rs', name: 'tools/make-sbom.js', version: '1.0.0' }],
      component: {
        type: 'application',
        name: 'we-mpkg-rs',
        version,
        purl: appRef,
        'bom-ref': appRef,
      },
    },
    components,
    dependencies: [
      {
        ref: appRef,
        dependsOn: components.map((c) => c['bom-ref']),
      },
    ],
  };

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(sbom, null, 2) + '\n');
  console.log(`SBOM: ${components.length} 个组件（${version || '未知版本'}）→ ${outFile}`);
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`生成 SBOM 失败: ${e && e.message ? e.message : e}`);
    process.exit(1);
  }
}

module.exports = { npmComponents, parseCargoLock };