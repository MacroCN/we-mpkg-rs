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
 * 把不可信工程文件里的相对路径解析到 root 内；越出 root（如 ../../etc/passwd）返回 null。
 * 仅做词法边界检查，不要求目标存在；调用方仍应自己处理读取失败。
 */
function resolveInside(root, rel) {
  const base = path.resolve(String(root));
  const target = path.resolve(base, String(rel == null ? '' : rel).replace(/\\/g, '/'));
  if (target === base || !target.startsWith(base + path.sep)) return null;
  return target;
}

/**
 * 按 UTF-8 字节截断，避免中文标题在 255 字节的文件名上限下触发 ENAMETOOLONG。
 * 按 Unicode 码点迭代，不会截断代理对。
 */
function truncateUtf8(s, maxBytes) {
  const text = String(s == null ? '' : s);
  const limit = Math.max(0, Number(maxBytes) || 0);
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > limit) break;
    out += ch;
    bytes += b;
  }
  return out;
}

/**
 * 把完整文件名截到 maxBytes（默认 255 字节）以内，尽量保留末尾扩展名（.mpkg/.zip 等）。
 * 调用方需要给重名后缀 " (2)" 预留空间时，传更小的 maxBytes。
 */
function truncateFileName(name, maxBytes = 255) {
  const text = String(name == null ? '' : name);
  const limit = Math.max(1, Number(maxBytes) || 255);
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  const m = /\.[^./\\]{1,20}$/.exec(text);
  const ext = m && m.index > 0 ? m[0] : '';
  if (!ext) return truncateUtf8(text, limit);
  const stem = text.slice(0, text.length - ext.length);
  const stemBudget = limit - Buffer.byteLength(ext, 'utf8');
  if (stemBudget <= 0) return truncateUtf8(text, limit);
  const cut = truncateUtf8(stem, stemBudget);
  return cut ? cut + ext : truncateUtf8(text, limit);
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

/**
 * 目录所在分区的可用字节数；拿不到（老运行时/平台不支持）返回 null。
 *
 * 用途是打包前的空间预检：手机存储写满时，现在甩给用户的是 `ENOSPC` / `No space left`，
 * 看不出「要清多少」。
 */
function freeBytes(dir) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(dir);
      const bytes = Number(st.bavail) * Number(st.bsize);
      return Number.isFinite(bytes) ? bytes : null;
    }
  } catch { /* 路径不存在 / 平台不支持 */ }
  return null;
}

/** 人话的体积：日志与错误提示统一口径（1 位小数，够用且不啰嗦） */
function humanBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '未知';
  if (v < 1024) return `${v} B`;
  if (v < 1048576) return `${(v / 1024).toFixed(0)} KB`;
  if (v < 1073741824) return `${(v / 1048576).toFixed(1)} MB`;
  return `${(v / 1073741824).toFixed(2)} GB`;
}

/**
 * 把磁盘写满一类错误翻译成能行动的话；不是这类错误返回空串。
 * 打包与下载都复用它，免得各处各写一句。
 */
function diskErrorHint(e) {
  const msg = String((e && (e.message || e.stderr || e)) || '');
  const code = String((e && e.code) || '');
  if (code === 'ENOSPC' || /ENOSPC|No space left on device|设备上没有空间|磁盘空间不足/i.test(msg)) {
    return '存储空间不足：请清理手机存储或把输出目录改到大容量分区后重试';
  }
  if (code === 'EACCES' || code === 'EPERM' || /permission denied/i.test(msg)) {
    return '没有写入权限：请检查输出目录权限，或换个目录';
  }
  return '';
}

module.exports = { relPath, resolveInside, walkFiles, freeBytes, humanBytes, diskErrorHint, truncateUtf8, truncateFileName };
