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

/**
 * 每个目标文件的「最新写入序号」。
 *
 * 为什么需要：同步写和异步写会同时存在于同一个文件上（退出时 stop() 必须同步落盘，
 * 平时 persistNow 走异步）。异步写要经过 writeFile → rename 两步，中间会让出事件循环：
 * 如果这期间来了一次更新的同步写，旧异步写的 rename 后到，就会把新状态盖回旧状态
 * —— 表现为「任务明明完成了，重开应用又变回排队中」。
 * 所以每写一次先领一个序号，异步写在真正 rename 之前比一下：自己不是最新就丢 tmp 走人。
 */
let seqCounter = 0;
const latestSeq = new Map();

function nextSeq(file) {
  const s = ++seqCounter;
  latestSeq.set(file, s);
  // 目标文件是有限的几个固定路径；万一被当成通用工具用出上百个 key，清一次即可
  if (latestSeq.size > 512) latestSeq.clear();
  return s;
}

function isStale(file, seq) {
  const cur = latestSeq.get(file);
  return cur != null && cur > seq;
}

let tmpCounter = 0;
/** 临时文件名必须唯一：同一毫秒里并发写同一个文件时，同名 tmp 会互相截断 */
function tmpName(file) {
  return `${file}.${process.pid}.${Date.now()}.${++tmpCounter}.${Math.random().toString(36).slice(2, 6)}.tmp`;
}

function renameWithRetry(tmp, file) {
  const retryable = new Set(['EPERM', 'EACCES', 'EBUSY']);
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    try { fs.renameSync(tmp, file); return; }
    catch (e) {
      lastErr = e;
      if (!retryable.has(e && e.code) || i === 3) throw e;
      // Windows 上目标文件被短暂占用时 rename 会失败：绝不能删旧文件再改名，只能稍等重试
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1)); } catch { /* 平台不支持就快速重试 */ }
    }
  }
  throw lastErr;
}

/**
 * 通用同步原子写：tmp（独占打开，0600）→ 写入 → fsync → rename。
 * 不删除旧目标再 rename；Windows 上 rename 被占用会重试，仍失败则保留旧文件并抛错。
 * @param {string} file
 * @param {string|Buffer} data
 * @param {{mode?:number}} [opts]
 */
function writeFileAtomicSync(file, data, opts = {}) {
  const mode = Number.isInteger(opts.mode) ? Number(opts.mode) : 0o600;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = tmpName(file);
  let fd = -1;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    try { fs.chmodSync(tmp, mode); } catch { /* Windows 等平台不支持时忽略 */ }
    renameWithRetry(tmp, file);
    // rename 本身落盘：目录 fsync 失败不影响已经可见的新文件
    try {
      const dfd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch { /* 尽力而为 */ }
  } catch (e) {
    if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * 仅当目标不存在时原子创建文件；已存在返回 false，绝不覆盖胜者内容。
 * 优先 tmp + link（原子且内容已完整落盘）；不支持 hardlink 的文件系统退回 O_EXCL 写目标。
 * @param {string} file
 * @param {string|Buffer} data
 * @param {{mode?:number}} [opts]
 * @returns {boolean} true=本次创建成功；false=目标已存在
 */
function writeFileExclusiveSync(file, data, opts = {}) {
  const mode = Number.isInteger(opts.mode) ? Number(opts.mode) : 0o600;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = tmpName(file);
  let fd = -1;
  let tmpWritten = false;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    try { fs.chmodSync(tmp, mode); } catch { /* ignore */ }
    tmpWritten = true;
    try {
      fs.linkSync(tmp, file);
      return true;
    } catch (e) {
      if (e && e.code === 'EEXIST') return false;
      if (!e || !['EPERM', 'EACCES', 'ENOSYS', 'EOPNOTSUPP', 'EXDEV'].includes(e.code)) throw e;
    }
    // 极少数文件系统不支持 hardlink：退回独占创建最终文件，仍保证不覆盖已有密钥
    let out = -1;
    try {
      out = fs.openSync(file, 'wx', mode);
      fs.writeFileSync(out, data);
      fs.fsyncSync(out);
      fs.closeSync(out);
      out = -1;
      try { fs.chmodSync(file, mode); } catch { /* ignore */ }
      return true;
    } catch (e) {
      if (out >= 0) { try { fs.closeSync(out); } catch { /* ignore */ } }
      if (e && e.code === 'EEXIST') return false;
      throw e;
    }
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (tmpWritten || fd >= 0) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
  }
}

function writeJsonAtomic(file, value) {
  // 先序列化：循环引用等错误在创建临时文件之前就抛，不留下垃圾
  const json = JSON.stringify(value, null, 2);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  nextSeq(file); // 同步写一定是最新的：让更早发出的异步写在 rename 前自己放弃
  const tmp = tmpName(file);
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
 * @returns {Promise<boolean>} false 表示这期间已有更新的写入落了盘，本次主动作废
 */
async function writeJsonAtomicAsync(file, value, opts = {}) {
  const seq = nextSeq(file);
  const json = JSON.stringify(value, null, opts.pretty ? 2 : 0);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = tmpName(file);
  try {
    await fsp.writeFile(tmp, json, 'utf8');
    // 写 tmp 这段时间里可能有更新的写入（典型是退出时的同步落盘）已经落过盘了：
    // 这时再 rename 就是把旧状态盖回去，直接丢掉这份 tmp。
    if (isStale(file, seq)) {
      try { await fsp.unlink(tmp); } catch { /* ignore */ }
      return false;
    }
    await fsp.rename(tmp, file);
    return true;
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

module.exports = { writeJsonAtomic, writeJsonAtomicAsync, createJsonWriter, writeFileAtomicSync, writeFileExclusiveSync };
