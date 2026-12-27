#!/usr/bin/env node
'use strict';
/**
 * 把发布版本号写进 package.json 和 package-lock.json（只改文件，不产生提交）。
 *
 * 为什么需要：打进 APK assets 的 package.json 会被两处读到——pack.js 写 .mpkg 元数据、
 * update.js 拿它当版本兜底，所以包里那份必须等于本次发版的版本；package-lock 根版本
 * 也保持一致，避免「package.json 是 3.4.5、lock 还停在 3.2.8」的版本漂移。
 *
 * 发版纪律：tag 是唯一来源。打 tag 前先运行本脚本回写并提交，Release 流水线的
 * check-release-tag.js --strict-version 会拦住没回写的 tag；构建时也会再回写一次，
 * 保证 assets 里的版本与 tag 一致。
 *
 * 用法：node tools/stamp-version.js v3.2.8        → 3.2.8
 *       node tools/stamp-version.js 3.2.8-beta.3  → 3.2.8-beta.3
 */

const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'package.json');
const raw = (process.argv[2] || '').trim().replace(/^v/, '');

if (!raw) {
  console.error('用法: node tools/stamp-version.js <版本号，可带 v 前缀>');
  process.exit(1);
}

// semver 主版本.次版本.修订号[.额外段][-预发布][+构建]。
// 注意 beta 用的是 -beta.N 这种预发布段，不是第四段数字，这里一并收下。
if (!/^\d+\.\d+\.\d+(?:[.-][0-9A-Za-z.-]+)?(?:[+][0-9A-Za-z.-]+)?$/.test(raw)) {
  console.error(`版本号不合法: ${process.argv[2]}（期望形如 3.2.8 或 3.2.8-beta.3）`);
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
const before = pkg.version;
let changed = false;
if (before !== raw) {
  pkg.version = raw;
  // 保持和仓库里一致的 2 空格缩进 + 结尾换行，避免整份文件的 diff 噪音
  fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`package.json version: ${before} -> ${raw}`);
  changed = true;
}

// package-lock 根版本跟随 package.json；字段缺失时不动它，避免手工精简锁文件时报错。
const lockFile = path.join(__dirname, '..', 'package-lock.json');
if (fs.existsSync(lockFile)) {
  try {
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    let lockChanged = false;
    if (typeof lock.version === 'string' && lock.version !== raw) {
      console.log(`package-lock.json version: ${lock.version} -> ${raw}`);
      lock.version = raw;
      lockChanged = true;
    }
    const root = lock.packages && lock.packages[''];
    if (root && typeof root === 'object' && typeof root.version === 'string' && root.version !== raw) {
      console.log(`package-lock.json packages[""].version: ${root.version} -> ${raw}`);
      root.version = raw;
      lockChanged = true;
    }
    if (lockChanged) {
      fs.writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
      changed = true;
    }
  } catch (e) {
    console.error(`package-lock.json 更新失败: ${e && e.message ? e.message : e}`);
    process.exit(1);
  }
}

if (!changed) console.log(`package.json / package-lock.json 已是 ${raw}，无需改动`);
