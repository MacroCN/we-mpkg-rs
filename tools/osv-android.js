#!/usr/bin/env node
'use strict';
/**
 * 依赖审计补充：把 android/ 里声明的 Maven 依赖（含 Compose BOM 管理的版本）
 * 提交给 OSV.dev 查询已知漏洞。
 *
 * 为什么不用 gradle.lockfile：当前 Android 工程没有启用 Gradle dependency locking，
 * build.gradle 里的依赖数量不多且集中声明，直接解析可避免改动构建配置；
 * 新增依赖或 BOM 时若解析不到版本会直接报错，防止静默漏扫。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OSV_API = 'https://api.osv.dev/v1/querybatch';
const BOM_REPO = 'https://dl.google.com/dl/android/maven2';

function parseDependencies(buildGradle, rootGradle) {
  const deps = new Map();
  const bom = buildGradle.match(/platform\(['"]([^:'"]+):([^:'"]+):([^'"]+)['"]\)/);
  if (!bom) throw new Error('未在 android/app/build.gradle 找到 Compose/AndroidX BOM 声明');
  const bomGroup = bom[1], bomArtifact = bom[2], bomVersion = bom[3];
  deps.set(`${bomGroup}:${bomArtifact}`, bomVersion);
  if (bomGroup === 'androidx.compose' && bomArtifact === 'compose-bom') {
    // BOM 版本由后续异步加载，先记录占位
  }
  const depRe = /^\s*(?:implementation|debugImplementation|testImplementation)\s+['"]([^:'"]+):([^:'"]+)(?::([^'"]+))?['"]/gm;
  let m;
  const versionless = [];
  while ((m = depRe.exec(buildGradle))) {
    const group = m[1], artifact = m[2], version = m[3] || '';
    const key = `${group}:${artifact}`;
    if (version) deps.set(key, version);
    else versionless.push(key);
  }
  // 插件版本也纳入：AGP 是实际挂进构建 classpath 的 Maven 依赖
  const pluginRe = /id\s+['"]([^'"]+)['"]\s+version\s+['"]([^'"]+)['"]/g;
  const pluginVersions = [];
  while ((m = pluginRe.exec(rootGradle || ''))) pluginVersions.push({ id: m[1], version: m[2] });
  for (const p of pluginVersions) {
    if (p.id === 'com.android.application') deps.set('com.android.tools.build:gradle', p.version);
    else if (p.id === 'org.jetbrains.kotlin.plugin.compose') deps.set('org.jetbrains.kotlin:kotlin-compose-compiler-plugin-embeddable', p.version);
  }
  return { deps, versionless, bom: { group: bomGroup, artifact: bomArtifact, version: bomVersion } };
}

function parseBomVersions(xml) {
  const map = new Map();
  const depRe = /<dependency>\s*<groupId>([^<]+)<\/groupId>\s*<artifactId>([^<]+)<\/artifactId>\s*<version>([^<]+)<\/version>/g;
  let m;
  while ((m = depRe.exec(xml))) map.set(`${m[1].trim()}:${m[2].trim()}`, m[3].trim());
  return map;
}

async function fetchBomVersions(bom) {
  const url = `${BOM_REPO}/${bom.group.replace(/\./g, '/')}/${bom.artifact}/${bom.version}/${bom.artifact}-${bom.version}.pom`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`读取 Compose BOM 失败（HTTP ${res.status}）：${url}`);
  return parseBomVersions(await res.text());
}

async function queryOsv(deps) {
  const queries = [...deps.entries()].map(([coordinate, version]) => {
    const idx = coordinate.indexOf(':');
    return {
      package: { ecosystem: 'Maven', name: coordinate.slice(0, idx) + ':' + coordinate.slice(idx + 1) },
      version,
    };
  });
  let res = null;
  let lastErr = null;
  // OSV 公共服务偶发 503/超时：有限退避重试，避免巡检因一次抖动误报失败
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      res = await fetch(OSV_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ queries }),
        signal: AbortSignal.timeout(45000),
      });
      if (res.ok) break;
      lastErr = new Error(`OSV API 返回 HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) {
      lastErr = e;
    }
    if (attempt < 4) await new Promise((r) => setTimeout(r, attempt * 1500));
  }
  if (!res || !res.ok) throw lastErr || new Error('OSV API 请求失败');
  const data = await res.json();
  if (!Array.isArray(data.results) || data.results.length !== queries.length) {
    throw new Error('OSV API 返回结果数量与查询不一致');
  }
  return data.results.map((r, i) => ({ query: queries[i], vulns: (r && r.vulns) || [] }));
}

async function main() {
  const buildGradle = fs.readFileSync(path.join(ROOT, 'android/app/build.gradle'), 'utf8');
  const rootGradle = fs.readFileSync(path.join(ROOT, 'android/build.gradle'), 'utf8');
  const parsed = parseDependencies(buildGradle, rootGradle);
  const bomVersions = await fetchBomVersions(parsed.bom);
  for (const key of parsed.versionless) {
    const v = bomVersions.get(key);
    if (!v) throw new Error(`依赖 ${key} 未声明版本，且 Compose BOM ${parsed.bom.version} 中找不到对应版本`);
    parsed.deps.set(key, v);
  }
  if (parsed.deps.size === 0) throw new Error('未解析到任何 Android Maven 依赖');
  console.log(`🔎 Android Maven 依赖 ${parsed.deps.size} 项，提交 OSV.dev 查询…`);
  const results = await queryOsv(parsed.deps);
  const hits = results.filter((r) => r.vulns.length > 0);
  if (hits.length === 0) {
    console.log('✅ 未发现已知漏洞');
    return;
  }
  console.error(`❌ 发现 ${hits.length} 个依赖存在 OSV 已知漏洞：`);
  for (const hit of hits) {
    const { package: pkg, version } = hit.query;
    console.error(`\n- ${pkg.name}:${version}`);
    for (const v of hit.vulns) {
      const summary = v.summary || v.details || v.id;
      console.error(`  * ${v.id}${v.aliases && v.aliases.length ? ` (${v.aliases.join(', ')})` : ''}: ${String(summary).split('\n')[0]}`);
    }
  }
  process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => {
    console.error('❌ Android Maven OSV 扫描失败：' + (e && e.message ? e.message : e));
    process.exit(1);
  });
}

module.exports = { parseDependencies, parseBomVersions, fetchBomVersions, queryOsv };
