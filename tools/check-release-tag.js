#!/usr/bin/env node
'use strict';
/**
 * 发版纪律校验：版本号必须往前走，正式 tag 必须落在 main 上。
 *
 * 为什么需要：tag 只写版本号，GitHub 不会拦「从 beta 随手打的正式 tag」，
 * 也不会拦「v3.2.27 之后又打 v3.2.20」。这类错误在发布后才发现，代价是删 tag、
 * 删 Release、重跑两条流水线（大约 10 分钟 + 一次用户可见的版本错乱）。
 *
 * 两个阶段都能用：
 *   - 打 tag 之前（推荐）：tag 还不存在，只校验格式 + 版本号大于同通道最高版本；
 *   - tag 已存在：额外校验 tag 提交落在正确的分支线上（正式 → main，beta → beta）。
 *
 * 用法：
 *   node tools/check-release-tag.js v3.2.28                    # 本地预检（缺远端分支只警告）
 *   node tools/check-release-tag.js v3.2.28 --strict           # 缺远端信息也算失败（CI 用）
 *   node tools/check-release-tag.js v3.2.28 --strict-version   # 仓库版本必须已按 tag 回写（Release 用）
 *
 * 退出码：0 通过（可能带警告）、1 失败。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '..');
const args = process.argv.slice(2);
const tag = (args.find((a) => !a.startsWith('--')) || '').trim();
const strict = args.includes('--strict');
const strictVersion = args.includes('--strict-version');

if (!tag) {
  console.error('用法: node tools/check-release-tag.js <tag> [--strict]');
  process.exit(1);
}

const warnings = [];
const errors = [];

function tryGit(argv) {
  try {
    return execFileSync('git', argv, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

const isBeta = /-beta(\.|$)/i.test(tag);
const m = /^v(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/.exec(tag);
if (!m) {
  errors.push(`tag 格式不对: ${tag}（期望 v3.2.27 或 v3.2.27-beta.3）`);
}
const ver = m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], bn: m[4] ? Number(m[4]) : 0 } : null;

/** @returns {number} a>b 返回 1，相等 0，小于 -1 */
function cmpVer(a, b) {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  if (a.bn === b.bn) return 0;
  return a.bn > b.bn ? 1 : -1;
}

function parseTag(t) {
  const mm = /^v(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/.exec(t);
  if (!mm) return null;
  return { core: [Number(mm[1]), Number(mm[2]), Number(mm[3])], bn: mm[4] ? Number(mm[4]) : 0 };
}

// ---- 版本必须往前进（同通道比较：beta 只跟 beta 比，正式只跟正式比）----
if (ver) {
  const all = (tryGit(['tag', '--list', 'v*']) || '').split('\n').filter(Boolean);
  let highest = null;
  let highestTag = null;
  for (const t of all) {
    if (t === tag) continue;
    if (/-armv7$/i.test(t)) continue; // 32 位包的构建锚点，不是发布版本
    const b = /-beta(\.|$)/i.test(t);
    if (b !== isBeta) continue;
    const parsed = parseTag(t);
    if (!parsed) continue;
    if (!highest || cmpVer(parsed, highest) > 0) {
      highest = parsed;
      highestTag = t;
    }
  }
  if (highest) {
    const c = cmpVer(ver, highest);
    if (c <= 0) {
      errors.push(`版本号没往前进: ${tag} 不大于已发布的 ${highestTag}`);
    }
  }
}

// ---- tag 存在时，校验它落在对的线上 ----
const tagSha = tryGit(['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]);
if (tagSha) {
  const wantBranch = isBeta ? 'beta' : 'main';
  const branchSha = tryGit(['rev-parse', '--verify', `refs/remotes/origin/${wantBranch}`]);
  if (!branchSha) {
    const msg = `拿不到 origin/${wantBranch}，无法确认 ${tag} 是否落在 ${wantBranch} 线上`;
    if (strict) errors.push(msg);
    else warnings.push(msg);
  } else {
    let merged = false;
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', tagSha, branchSha], { cwd: repoRoot, stdio: 'ignore' });
      merged = true;
    } catch {
      merged = false;
    }
    if (!merged) {
      errors.push(`${tag} 不在 origin/${wantBranch} 线上（正式 tag 只能从 main 打，beta tag 只能从 beta 打）`);
    }
  }
} else if (strict) {
  // CI 模式下 tag 必须已经存在：手动触发填错 tag 时，宁可现在红，也别在 checkout 阶段再绕一圈
  errors.push(`CI 模式下 ${tag} 必须已经推送到远端`);
} else {
  warnings.push(`${tag} 本地还不存在，按「打 tag 前预检」处理（只校验版本号）`);
}

// ---- 仓库版本必须与 tag 一致：正式值由发版前 stamp-version 回写并提交 ----
try {
  const pkgVer = require(path.join(repoRoot, 'package.json')).version;
  if (ver) {
    const cur = parseTag(`v${String(pkgVer).replace(/^v/, '')}`);
    if (cur && cmpVer(cur, ver) !== 0) {
      const msg = `package.json 是 ${pkgVer}，本次发 ${tag}`
        + (strictVersion ? '：请先运行 node tools/stamp-version.js ' + tag + ' 并提交' : '（流水线会回写，仅提示）');
      if (strictVersion) errors.push(msg);
      else warnings.push(msg);
    }
    // package-lock 根版本也要跟 package.json 保持一致，避免版本号漂移进 SBOM / 本地构建
    try {
      const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
      const lockVer = String(lock.version || '');
      const rootVer = String((lock.packages && lock.packages[''] && lock.packages[''].version) || '');
      if (lockVer !== String(pkgVer) || rootVer !== String(pkgVer)) {
        const msg = `package-lock.json 版本（${lockVer || '?'} / ${rootVer || '?'}）与 package.json（${pkgVer}）不一致`
          + (strictVersion ? '：请运行 node tools/stamp-version.js ' + tag + ' 回写' : '（仅提示）');
        if (strictVersion) errors.push(msg);
        else warnings.push(msg);
      }
    } catch {
      /* 锁文件缺失时忽略 */
    }
  }
} catch {
  /* package.json 缺失时忽略 */
}

for (const w of warnings) console.warn(`警告: ${w}`);
if (errors.length) {
  for (const e of errors) console.error(`错误: ${e}`);
  process.exit(1);
}
console.log(`发版纪律校验通过: ${tag}`);
