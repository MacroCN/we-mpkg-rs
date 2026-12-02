#!/usr/bin/env node
'use strict';
/**
 * 把发布版本号写进 package.json（只改文件，不产生提交）。
 *
 * 为什么需要：打进 APK assets 的 package.json 会被两处读到——pack.js 写 .mpkg 元数据、
 * update.js 拿它当版本兜底，所以包里那份必须等于本次发版的版本。
 * 以前的做法是发版前手改 package.json，再让 armv7 流水线校验「tag 必须等于 package.json」，
 * 忘改就直接红（历史 commit「bump package.json to 3.2.8 so the armv7 pipeline matches」
 * 就是这么来的）。
 *
 * 现在反过来：tag 是唯一来源，构建开始时用它回写 package.json，仓库里的值只当本地开发占位。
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
if (before === raw) {
  console.log(`package.json 已是 ${raw}，无需改动`);
  process.exit(0);
}

pkg.version = raw;
// 保持和仓库里一致的 2 空格缩进 + 结尾换行，避免整份文件的 diff 噪音
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`package.json version: ${before} -> ${raw}`);
