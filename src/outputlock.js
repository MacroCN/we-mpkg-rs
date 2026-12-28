// @ts-check
'use strict';
/**
 * 输出目录写入协调：附近分享入库、工具箱、存储删除共用同一把进程内锁，
 * 避免「查重名 → 写入」之间被另一条路径抢跑后 rename 覆盖成品。
 *
 * 锁可重入：例如工具箱清理任务里会调用 deleteOutputNames，后者也走同一把锁，
 * 用 AsyncLocalStorage 标记当前异步上下文，避免自己把自己锁死。
 */
const fs = require('fs');
const fsp = fs.promises;
const { AsyncLocalStorage } = require('async_hooks');

let outputGate = Promise.resolve();
const lockCtx = new AsyncLocalStorage();

function runWithOutputLock(fn) {
  if (typeof fn !== 'function') return Promise.reject(new TypeError('fn 必须是函数'));
  if (lockCtx.getStore()) return Promise.resolve().then(fn);
  const run = () => lockCtx.run(true, () => Promise.resolve().then(fn));
  const p = outputGate.then(run, run);
  outputGate = p.then(() => undefined, () => undefined);
  return p;
}

/**
 * 把已写完的临时文件放到最终文件名，且绝不覆盖已有目标。
 * 先用 O_EXCL 占住目标名，再把临时文件 rename 到自己占的占位上；
 * 目标已存在时返回 false，由调用方重新选名。
 * @param {string} tmp
 * @param {string} dest
 * @returns {Promise<boolean>}
 */
async function commitTempExclusive(tmp, dest) {
  let fh = null;
  try {
    fh = await fsp.open(dest, 'wx', 0o644);
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    await fh.close();
    fh = null;
  } catch { /* 关闭失败也继续尝试 rename，失败会清掉占位 */ }

  try {
    await fsp.rename(tmp, dest);
    return true;
  } catch (e) {
    // POSIX rename 会原子替换自己创建的占位；Windows 不允许覆盖已有文件，
    // 此时占位是我们自己排他创建的，先删占位再重试一次。
    if (e && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EEXIST')) {
      try {
        await fsp.unlink(dest);
        await fsp.rename(tmp, dest);
        return true;
      } catch (e2) {
        try { await fsp.unlink(dest); } catch { /* ignore */ }
        throw e2;
      }
    }
    try { await fsp.unlink(dest); } catch { /* ignore */ }
    throw e;
  }
}

module.exports = { runWithOutputLock, commitTempExclusive };