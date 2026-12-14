'use strict';
/**
 * 原子写 JSON：先写同目录临时文件，再 rename 覆盖目标文件。
 *
 * rename 只在同一文件系统内才是原子的，所以临时文件必须和目标文件同目录，
 * 不能放系统临时目录。这样进程中途被杀时，读到的要么是旧文件，要么是新文件，
 * 不会读到写了一半的 JSON。
 */
const fs = require('fs');
const fsp = require('fs').promises;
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

/**
 * 异步版原子写：热路径（清单缓存、任务快照、CDN 健康度）用它，主线程不必再付
 * 「几 MB 的 stringify + 同步写 + fsync 排队」这段时间 —— 那正是下载一启动就卡一下的来源。
 *
 * pretty 默认关：这些文件只有本程序读，两空格缩进能占掉 30% 左右的体积与 CPU。
 * 诊断模式想要可读的 JSON 时再传 { pretty: true }。
 *
 * @param {string} file
 * @param {unknown} value
 * @param {{pretty?: boolean}} [opts]
 */
async function writeJsonAtomicAsync(file, value, opts = {}) {
  const json = JSON.stringify(value, null, opts.pretty ? 2 : 0);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(tmp, json, 'utf8');
    await fsp.rename(tmp, file);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* 临时文件可能还没创建 */ }
    throw e;
  }
}

/**
 * 给同一个文件做一个「最后写入者胜」的异步写入器：
 * 热路径可能连续 checkpoint 几十次，这里合并成「正在写的那次 + 之后立刻补一次」，
 * 既不会并发 rename 互相覆盖，也不会把主线程塞满 pending 的 promise。
 *
 * @param {string} file
 * @param {{pretty?: boolean}} [opts]
 */
function createJsonWriter(file, opts = {}) {
  let queued = null;   // null=没有待写；否则是待写的 value（只留最后一个）
  let lastError = null;

  let pumping = null;

  function pump() {
    if (pumping) return pumping;
    pumping = (async () => {
      try {
        while (queued !== null) {
          const value = queued;
          queued = null;
          try {
            await writeJsonAtomicAsync(file, value, opts);
            lastError = null;
          } catch (e) {
            lastError = e;
          }
        }
      } finally {
        pumping = null;
      }
    })();
    return pumping;
  }

  return {
    /** 排一次写；不 await 也安全（内部自己串行） */
    write(value) {
      queued = value;
      return pump();
    },
    /**
     * 等到「当前排队的 + 正在写的」都落盘。
     * 必须循环等：pump 收尾的那一瞬间可能又有新值进来，单次 await 会漏掉。
     */
    async flush() {
      let guard = 0;
      while (pumping || queued !== null) {
        await pump();
        if (++guard > 1000) break;   // 防呆：写入一直不停时不要死等
      }
    },
    get error() { return lastError; },
  };
}

module.exports = { writeJsonAtomic, writeJsonAtomicAsync, createJsonWriter };
