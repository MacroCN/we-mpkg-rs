'use strict';
/**
 * 文件系统小工具：目录遍历 + 跨平台相对路径归一。
 *
 * 为什么收口到一处：打包/转码流程里有七八份手写的
 * `const walk = (d) => { for (const ent of fs.readdirSync(d, ...)) ... }`，
 * 写法相似但错误处理各不相同（有的吞掉读目录失败、有的直接抛），
 * 路径归一也常被漏掉（Windows 下 `path.relative` 给的是反斜杠）。
 *
 * 错误语义仍由调用方显式选择，不在这里替它决定：
 *  - 默认严格：读不了目录就抛。打包器静默少文件比直接报错更难查。
 *  - 传 `{ swallowErrors: true }` 才静默跳过，给量尺/复检这类「尽力而为」的场景。
 */
const fs = require('fs');
const path = require('path');

/** 统一的正斜杠相对路径：包内路径、断点续转的 key 都要求跨平台一致 */
function relPath(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

/**
 * 递归遍历目录里的普通文件，对每个文件回调 `onFile(abs, rel)`。
 *
 * @param {string} root 遍历起点
 * @param {(abs: string, rel: string) => void} onFile rel 是相对 root 的 POSIX 路径
 * @param {{ swallowErrors?: boolean }} [opts]
 */
function walkFiles(root, onFile, opts = {}) {
  const swallow = opts.swallowErrors === true;
  const walk = (d) => {
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      if (swallow) return;
      throw e;
    }
    for (const ent of ents) {
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) onFile(abs, relPath(root, abs));
    }
  };
  walk(root);
}

module.exports = { relPath, walkFiles };
