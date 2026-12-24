'use strict';
/**
 * 打包/续转工作目录的活跃心跳标记。
 *
 * cachegc 可能在另一个进程里跑（桌面端主服务与下载中心是不同进程），
 * 只靠目录 mtime 无法识别「正在下载/等待中的长任务」：任务可能 30 分钟不写目录。
 * 任务运行期间在 workDir 根写 `.active` 并定时刷新 mtime；GC 看到新鲜标记就跳过回收。
 * 标记放在 workDir 根，不放 project/ 子目录，避免被打进 mpkg 成品。
 */
const fs = require('fs');
const path = require('path');

const MARKER_NAME = '.active';

function markerPath(dir) {
  return path.join(dir, MARKER_NAME);
}

function touch(marker, token) {
  const now = new Date();
  try {
    fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, at: Date.now(), token }));
  } catch {
    try { fs.utimesSync(marker, now, now); } catch { /* 目录被删/无权限：尽力而为 */ }
  }
}

/**
 * 开始标记一个正在使用的工作目录。
 * @param {string} dir
 * @param {{intervalMs?:number}} [opts]
 * @returns {{stop:()=>void, marker:string}}
 */
function start(dir, opts = {}) {
  const marker = markerPath(dir);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  touch(marker, token);
  // 间隔远小于 GC 的 30 分钟活跃窗口；unref 不阻止进程正常退出
  const interval = Math.max(1000, Math.min(60000, Number(opts.intervalMs) || 30000));
  const timer = setInterval(() => touch(marker, token), interval);
  if (timer.unref) timer.unref();
  let stopped = false;
  return {
    marker,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      try {
        // 同名 workDir 可能正被另一个任务接管：只删自己写的标记
        if (fs.readFileSync(marker, 'utf8').includes(token)) fs.unlinkSync(marker);
      } catch { /* 已随目录清理或已被覆盖 */ }
    },
  };
}

/** 目录的活跃标记 mtime（毫秒）；不存在/损坏返回 0 */
async function markerMtime(dir) {
  try {
    const st = await fs.promises.stat(markerPath(dir));
    return st.isFile() ? st.mtimeMs : 0;
  } catch { return 0; }
}

module.exports = { MARKER_NAME, start, markerMtime };