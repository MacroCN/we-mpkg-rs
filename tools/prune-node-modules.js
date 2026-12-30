#!/usr/bin/env node
'use strict';
/**
 * node_modules 瘦身：删掉运行时用不到的东西，保留能 require 的最小集合。
 *
 * 删什么：
 *   - 文档 / 测试 / 示例 / 覆盖率 / CI 配置（*.md、test/、docs/、.github/ …）
 *   - TypeScript/Proto 源码、source map、.tsbuildinfo（Node 运行时只加载编译后的 JS/JSON）
 *   - protobufjs 的 cli/（里面还挂着一整套 lodash，2000+ 个文件，运行时用不到）
 *   - lodash 的 fp/ amd/ cjs/ modules/ jsdoc/ 多份副本，只留 lodash.js
 *   - 依赖包里的浏览器/重复构建、生成脚本、类型提示与 npm 安装清单
 *
 * 不删什么：dist/ lib/ src/ protobufs/ 这些可能被 package.json 的 main 指向的目录。
 *
 * 用法：node tools/prune-node-modules.js [node_modules 目录]
 *   默认目标是 android/app/src/main/assets/nodejs-project/node_modules
 */
const fs = require('fs');
const path = require('path');

const DROP_DIRS = new Set([
  'test', 'tests', '__tests__', 'spec', 'specs', 'benchmark', 'benchmarks',
  'docs', 'doc', 'jsdoc', 'examples', 'example', 'coverage', '.github',
  '.vscode', '.idea', 'man',
]);

const DROP_FILE = [
  /\.md$/i,
  /\.markdown$/i,
  /\.map$/i,
  /\.d\.ts$/i,
  /\.ts$/i,
  /\.proto$/i,
  /\.tsbuildinfo$/i,
  /^(changelog|history|authors|contributing)(\.|$)/i,
  /^\.(eslintrc|prettierrc|editorconfig|travis|appveyor|npmignore|gitignore|gitattributes)/i,
];

// 许可/版权声明不能跟着文档一起删；否则打包后的 node_modules 不再满足 MIT/BSD/Apache 的
// 「随副本保留版权与许可声明」要求。LICENSE.md / NOTICE.txt 之类都必须留下。
const KEEP_LICENSE = /^(license|licence|copying|copyright|notice|third[-_. ]?party)(\.|$)/i;

// lodash 只留运行时唯一入口
const LODASH_KEEP = new Set(['lodash.js', 'package.json', 'LICENSE']);

function isLodashDir(p) {
  return path.basename(p) === 'lodash';
}

function isProtobufCli(p) {
  return path.basename(p) === 'cli' && path.basename(path.dirname(p)) === 'protobufjs';
}

function walk(dir, ctx) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (DROP_DIRS.has(ent.name) || isProtobufCli(abs)) {
        ctx.drop(abs, 'dir'); continue;
      }
      if (isLodashDir(abs)) {
        // lodash 特例：只留 lodash.js / package.json / LICENSE
        let subs = [];
        try { subs = fs.readdirSync(abs, { withFileTypes: true }); } catch { /* ignore */ }
        for (const s of subs) {
          if (LODASH_KEEP.has(s.name)) continue;
          ctx.drop(path.join(abs, s.name), s.isDirectory() ? 'dir' : 'file');
        }
        continue;
      }
      walk(abs, ctx);
      continue;
    }
    if (ent.name === '.bin') continue;
    if (!KEEP_LICENSE.test(ent.name) && DROP_FILE.some((re) => re.test(ent.name))) {
      ctx.drop(abs, 'file');
      continue;
    }
    try { ctx.count++; ctx.bytes += fs.statSync(abs).size; } catch { /* ignore */ }
  }
}

function main() {
  const arg = process.argv.slice(2).find((a) => !a.startsWith('-'));
  const root = path.resolve(arg || path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'assets', 'nodejs-project', 'node_modules'));
  if (!fs.existsSync(root)) {
    console.error(`找不到 node_modules: ${root}`);
    process.exit(1);
  }

  // 先统计
  let files = 0;
  let bytes = 0;
  const stat = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) stat(abs);
      else { try { files++; bytes += fs.statSync(abs).size; } catch { /* ignore */ } }
    }
  };
  stat(root);

  const ctx = { count: 0, bytes: 0, dropped: 0, dropBytes: 0, drop: (abs, kind) => {
    let size = 0;
    try {
      if (kind === 'dir') {
        const sub = (d) => {
          let e = [];
          try { e = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
          for (const x of e) {
            const p = path.join(d, x.name);
            if (x.isDirectory()) sub(p);
            else { try { size += fs.statSync(p).size; } catch { /* ignore */ } }
          }
        };
        sub(abs);
      } else {
        size = fs.statSync(abs).size;
      }
    } catch { /* ignore */ }
    try {
      fs.rmSync(abs, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      ctx.dropped++; ctx.dropBytes += size;
    } catch (e) {
      console.warn(`  跳过（被占用?）: ${abs}: ${e.message}`);
    }
  } };

  walk(root, ctx);

  // 先删开发依赖：typescript 有 23 MB、@types 2 MB，全进 APK 就是白送 25 MB。
  // 只删「src/ bin/ 里没有任何 require 引用」的开发依赖，避免误删被运行时用到的包。
  const pkgPath = path.join(__dirname, '..', 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const dev = Object.keys(pkg.devDependencies || {});
    const runtimeSrc = ['src', 'bin']
      .map((d) => path.join(__dirname, '..', d))
      .filter((d) => fs.existsSync(d))
      .map((d) => {
        let text = '';
        const walkSrc = (dir) => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const abs = path.join(dir, ent.name);
            if (ent.isDirectory()) walkSrc(abs);
            else if (ent.name.endsWith('.js')) text += fs.readFileSync(abs, 'utf8');
          }
        };
        walkSrc(d);
        return text;
      })
      .join('\n');
    for (const name of dev) {
      if (runtimeSrc.includes(`require('${name}')`) || runtimeSrc.includes(`require("${name}")`)) continue;
      const abs = path.join(root, ...name.split('/'));
      if (!fs.existsSync(abs)) continue;
      ctx.drop(abs, 'dir');
      console.log(`  删除开发依赖: ${name}`);
    }
    // TypeScript 7 把编译器拆成 @typescript/typescript-* 平台可选依赖（linux-x64 约 30 MB），
    // 只在类型检查时需要；对运行时代码没有任何 require，不能跟着 APK 发出去。
    const tsPlatformScope = path.join(root, '@typescript');
    if (fs.existsSync(tsPlatformScope)) {
      ctx.drop(tsPlatformScope, 'dir');
      console.log('  删除开发依赖: @typescript（TypeScript 平台包）');
    }
  } catch (e) {
    console.warn(`  开发依赖裁剪跳过: ${e.message}`);
  }

  // 明确不会被运行时加载的文件：保留各包 package.json 指向的入口、LICENSE 与运行时数据。
  // 逐个列出而不是按名字全局删，避免以后新增依赖时误删运行时需要的文件。
  const PACKAGE_DROP = [
    'lzma-wasm/dist/esm', 'lzma-wasm/dist/iife',               // require 走 dist/cjs
    'psl/dist/psl.mjs', 'psl/dist/psl.umd.cjs', 'psl/data',    // main/require 指向自包含的 psl.cjs
    'psl/browserstack-logo.svg', 'psl/vite.config.js',
    'pngjs/browser.js',                                        // Node 入口是 lib/png.js
    'protobufjs/dist', 'protobufjs/scripts',                   // main -> src，dist 仅浏览器构建
    'steam-user/scripts', 'steam-appticket/scripts',
    'steam-user/protobufs/generated/_types.js',                // 只给生成脚本/类型提示用
    '.package-lock.json',                                      // npm 安装清单，运行时不需要
  ];
  for (const rel of PACKAGE_DROP) {
    const abs = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(abs)) continue;
    let kind = 'file';
    try { kind = fs.lstatSync(abs).isDirectory() ? 'dir' : 'file'; } catch { /* ignore */ }
    ctx.drop(abs, kind);
  }

  // .bin 里全是给 shell 用的符号链接（tsc、prettier…），APK 里没有 shell，
  // 而且删掉开发依赖后它们会变成悬空链接，打包时 stat 直接 ENOENT。
  const binDir = path.join(root, '.bin');
  if (fs.existsSync(binDir)) {
    ctx.drop(binDir, 'dir');
    console.log('  删除 node_modules/.bin（shell 用的符号链接，运行时不需要）');
  }

  // 再统计一次，避免把目录数和文件数混在一起
  let leftFiles = 0;
  let leftBytes = 0;
  const statLeft = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) statLeft(abs);
      else { try { leftFiles++; leftBytes += fs.statSync(abs).size; } catch { /* ignore */ } }
    }
  };
  statLeft(root);

  const mb = (n) => (n / 1048576).toFixed(2);
  console.log(`node_modules 瘦身: ${root}`);
  console.log(`  删除 ${ctx.dropped} 项，释放 ${mb(bytes - leftBytes)} MB`);
  console.log(`  文件 ${files} → ${leftFiles}，体积 ${mb(bytes)} MB → ${mb(leftBytes)} MB`);
}

main();
