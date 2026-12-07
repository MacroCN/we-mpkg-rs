'use strict';
/**
 * 原子写 JSON：先写同目录临时文件，再 rename 覆盖目标文件。
 *
 * rename 只在同一文件系统内才是原子的，所以临时文件必须和目标文件同目录，
 * 不能放系统临时目录。这样进程中途被杀时，读到的要么是旧文件，要么是新文件，
 * 不会读到写了一半的 JSON。
 */
const fs = require('fs');
const path = require('path');

function writeJsonAtomic(file, value) {
  // 先序列化：循环引用等错误在创建临时文件之前就抛，不留下垃圾
  const json = JSON.stringify(value, null, 2);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能还没创建 */ }
    throw e;
  }
}

module.exports = { writeJsonAtomic };
