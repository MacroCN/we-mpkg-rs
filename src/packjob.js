'use strict';
/**
 * 一条下载任务的实际执行：下载 → 手机端适配打包 → 清理缓存。
 * 只做业务，不管队列与状态 —— 队列/并发/持久化在 dlhub.js。
 */
const fs = require('fs');
const path = require('path');
const configMod = require('./config');
const { config } = configMod;
const packer = require('./pack');
let Worker = null;
try { ({ Worker } = require('worker_threads')); } catch { /* 不支持 worker 的旧运行时走同步兜底 */ }

/** 取消信号：由调用方在阶段边界检查 */
class CancelledError extends Error {
  constructor(msg = '任务已取消') {
    super(msg);
    this.name = 'CancelledError';
    this.cancelled = true;
  }
}

/** 下载引擎：只剩纯 JS 一条路径（steamjs），保留函数名给 server/dlhub 复用 */
function activeEngine() {
  return 'steamjs';
}

function noLoginMessage() {
  return '还没有登录 Steam：请点右上角 ⚙ 填账号密码登录，或导入 Steam 凭据（node bin/wempkg.js steamjs token 得到的那段 Base64）';
}

/**
 * 整个进程共用一条 Steam 连接。
 * Steam 不允许同一个 refresh token 同时建两条 CM 会话（第二条取 manifest 会 403），
 * 而分块下载本身是并发的，所以多条任务共用一个 client 既安全又不浪费带宽。
 */
let sharedClient = null;
let sharedClientPending = null;
let sharedClientGen = 0;

function staleClientError() {
  const err = new Error('Steam 连接在建立期间已被重置');
  err.code = 'STALE_CLIENT';
  return err;
}

/**
 * 重置共享连接。
 * 传 client 时只在它仍是当前共享连接才清理：旧任务的迟到错误不能把别的任务刚建好的新连接踢掉。
 * 不传参仍是强制重置（设置改代理、换号、外部主动断开用）。
 */
function resetSharedClient(client) {
  const conditional = client !== undefined;
  if (conditional && sharedClient !== client) return false;
  sharedClientGen++;
  const c = sharedClient;
  sharedClient = null;
  sharedClientPending = null;
  if (c) { try { c.logOff(); } catch { /* ignore */ } }
  return true;
}

async function getSharedClient(onLog = () => {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (sharedClient) return sharedClient;
    let pending = sharedClientPending;
    if (!pending) {
      const steamjs = require('./steamjs');
      const token = steamjs.readToken();
      if (!token || !token.refreshToken) throw new Error(noLoginMessage());
      const webcookie = require('./webcookie');
      const gen = sharedClientGen;
      pending = (async () => {
        // 主服务的社区站预热也会用同一个 refresh token 登录。两边同时 logOn 会触发
        // LogonSessionReplaced，下载连接随后 403；这里复用 webcookie 的跨进程锁，
        // 把 connect 的 logOn 阶段和预热串行化。锁只覆盖建连，不覆盖整条下载连接。
        const lock = await webcookie.acquireLoginLock(onLog);
        if (!lock) throw new Error('另一个进程正在建立 Steam 登录，请稍后重试');
        try {
          return await steamjs.connect(token.refreshToken, { onLog });
        } finally {
          webcookie.releaseLoginLock(lock);
        }
      })()
        .then((c) => {
          // 建立期间被 reset（或已有更新的 pending）：这份连接已过期，直接收掉，绝不装回共享位
          if (sharedClientGen !== gen || sharedClientPending !== pending) {
            try { c.logOff(); } catch { /* ignore */ }
            throw staleClientError();
          }
          sharedClientPending = null;
          c.on('error', () => { if (sharedClient === c) sharedClient = null; });
          c.on('disconnected', () => { if (sharedClient === c) sharedClient = null; });
          sharedClient = c;
          return c;
        }, (e) => {
          if (sharedClientPending === pending) sharedClientPending = null;
          if (sharedClientGen !== gen) throw staleClientError();
          throw e;
        });
      sharedClientPending = pending;
    }
    try {
      return await pending;
    } catch (e) {
      // 建连途中被重置：有限重试，避免调用方（播放超时自动重连等）正好撞上旧连接而直接失败
      if (e && e.code === 'STALE_CLIENT') continue;
      throw e;
    }
  }
  throw staleClientError();
}

async function downloadWithEngine(itemId, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const onProgress = opts.onProgress || (() => {});
  // 再兜一层：itemId 会拼成 downloads/js-<id>，非数字可能穿越到下载目录之外
  const safeId = require('./guard').assertItemId(itemId);
  onLog('[engine] steamjs');
  const steamjs = require('./steamjs');
  const cdn = require('./cdn');
  const token = steamjs.readToken();
  if (!token || !token.refreshToken) throw new Error(noLoginMessage());
  const outDir = path.join(config.DOWNLOAD_DIR, `js-${safeId}`);
  // 空间预检只告警、不拦：manifest 里的字节数只是下载量，纹理转换后的产物更大，
  // 拿它去硬性拒绝会误杀本来能成功的条目。这里只在余量明显不够时提前说一声，
  // 免得用户下到一半才撞上 ENOSPC（那时候已经白下几百 MB）。
  try {
    const fsutil = require('./fsutil');
    const free = fsutil.freeBytes(config.DOWNLOAD_DIR);
    if (free !== null && free < 1024 * 1024 * 1024) {
      onLog(`⚠ 存储余量偏低：下载目录只剩 ${fsutil.humanBytes(free)}，较大的条目可能下到一半失败`);
    }
  } catch { /* 读不到余量就不提示 */ }
  const client = await getSharedClient(onLog);
  try {
    const r = await steamjs.downloadItem({ id: safeId, outDir, refreshToken: token.refreshToken, client, onLog, onProgress, isCancelled: opts.isCancelled, isPaused: opts.isPaused });
    return { ok: true, dir: r.dir };
  } catch (e) {
    if (e instanceof CancelledError || e.name === 'CancelledError') throw e;
    // 连接被 Steam 踢掉/过期/超时类故障时，下次重试用新连接
    if (/403|HTTP error|Not Logged On|not logged on|disconnected|timed out|ETIMEDOUT|timeout/i.test(e.message || '')) resetSharedClient(client);
    throw require('./errors').humanize(e);
  } finally {
    cdn.releaseIdleSockets();
  }
}

/**
 * 删除下载缓存目录，但只在 config.DOWNLOAD_DIR 之内动手：
 * 传进来的目录若是其它地方（比如 Steam 自己的 steamapps），一律不碰。
 */
async function purgeDownloadDir(dir, onLog) {
  if (!dir) return null;
  if (config.KEEP_DOWNLOAD) {
    if (onLog) onLog(`下载缓存保留（WE_MPKG_KEEP_DOWNLOAD=1）: ${dir}`);
    return null;
  }
  try {
    const base = path.resolve(config.DOWNLOAD_DIR);
    const abs = path.resolve(dir);
    const rel = path.relative(base, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    // 缓存可能有几百 MB；用异步删除，别在打包完成后再把本机 API 卡住一次
    await fs.promises.rm(abs, { recursive: true, force: true });
    if (onLog) onLog(`✔ 已清理下载缓存: ${abs}`);
    return abs;
  } catch (e) {
    if (onLog) onLog(`⚠ 清理下载缓存失败: ${e.message}`);
    return null;
  }
}

/** 一条条目的下载缓存目录：config.DOWNLOAD_DIR/js-<id> */
function downloadCacheDir(itemId) {
  const safeId = require('./guard').assertItemId(itemId);
  return path.join(config.DOWNLOAD_DIR, `js-${safeId}`);
}

/**
 * 「下载完整」标记文件。下载缓存目录不能塞标记文件，否则会被打包器当项目资源带进 mpkg；
 * 放在 .cache 下与目录分离，复用与否只看这个标记 + 目录里的 project.json 双保险。
 */
function downloadCompleteMark(itemId) {
  const safeId = require('./guard').assertItemId(itemId);
  return path.join(config.CACHE_DIR, 'downloads-complete', `${safeId}.json`);
}

/** 下载缓存是否完整可复用；是则返回缓存目录，否则返回 null */
function reusableDownloadDir(itemId) {
  try {
    const dir = downloadCacheDir(itemId);
    if (!fs.existsSync(downloadCompleteMark(itemId))) return null;
    if (!fs.existsSync(path.join(dir, 'project.json'))) return null;
    return dir;
  } catch { return null; }
}

/** 下载完整后落一个标记，供下次「降画质重打包」跳过下载直接复用 */
function markDownloadComplete(itemId, dir, meta = {}) {
  try {
    const lib = require('./library');
    const info = lib.readProjectInfo(dir);
    lib.markDownloaded(itemId, dir, Object.assign({}, info, meta || {}));
  } catch { /* 标记写不进去只影响下次复用，不影响本次任务 */ }
}

/**
 * 清理某条条目的下载缓存与完整标记。
 * 现在是「任务卡片移除时」才删：任务还挂在列表里时保留缓存，方便降画质重打包不再下载。
 */
async function clearDownloadCache(itemId, onLog = () => {}) {
  try {
    const dir = downloadCacheDir(itemId);
    const mark = downloadCompleteMark(itemId);
    await fs.promises.rm(dir, { recursive: true, force: true });
    await fs.promises.rm(mark, { force: true });
    if (onLog) onLog(`已清理下载缓存: ${dir}`);
  } catch (e) {
    if (onLog) onLog(`⚠ 清理下载缓存失败: ${e.message}`);
  }
}

/**
 * 打包 worker 串行队列：手机上同时跑 3 个 worker 会把 CPU/内存打满，
 * 下载可以并发，但纹理转换和 ZIP 写入一次只做一个。
 */
let packQueue = Promise.resolve();

/**
 * 在 worker 线程里跑同步打包，避免把主 Node 线程（本机 API）一起堵死。
 * worker 不可用时退回同步执行：功能不变，只是老运行时仍会有卡 UI 的风险。
 */
function packInWorker(itemDir, opts, hooks = {}, mode = 'pack') {
  const run = () => packInWorkerOnce(itemDir, opts, hooks, mode);
  const p = packQueue.then(run, run);
  packQueue = p.catch(() => {});
  return p;
}

function packInWorkerOnce(itemDir, opts, hooks, mode = 'pack') {
  const cancelled = !!(hooks && typeof hooks.isCancelled === 'function' && hooks.isCancelled());
  if (cancelled) return Promise.reject(new CancelledError());
  const syncOpts = hooks && hooks.isCancelled ? Object.assign({}, opts, { isCancelled: hooks.isCancelled }) : opts;
  const fallbackSync = () => (mode === 'raw'
    ? require('./rawexport').exportRaw(itemDir, syncOpts)
    : packer.packFromItemDir(itemDir, syncOpts));
  if (!Worker) return fallbackSync();
  const onLog = hooks.onLog || (() => {});
  const onProgress = hooks.onProgress || (() => {});
  // 只传可结构化克隆的字段；回调函数不能进 workerData
  const workerOpts = {};
  for (const [k, v] of Object.entries(opts)) {
    if (typeof v !== 'function') workerOpts[k] = v;
  }
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(path.join(__dirname, 'packworker.js'), {
        workerData: { itemDir, opts: workerOpts, mode },
      });
    } catch (e) {
      // 个别 Android Node 运行时没有 worker_threads 实现：退回同步打包
      onLog(`⚠ ${mode === 'raw' ? '导出' : '打包'}线程不可用，退回主线程: ${e.message}`);
      try { resolve(fallbackSync()); } catch (err) { reject(err); }
      return;
    }
    let settled = false;
    let sawMessage = false;
    // 取消巡检的句柄：结算时统一清掉，避免空转到进程退出
    let cancelRequested = false;
    let cancelTimer = null;
    let cancelKillTimer = null;
    const clearCancel = () => {
      if (cancelTimer) { clearInterval(cancelTimer); cancelTimer = null; }
      if (cancelKillTimer) { clearTimeout(cancelKillTimer); cancelKillTimer = null; }
    };
    const finish = (e) => {
      if (settled) return;
      settled = true;
      clearCancel();
      try { worker.terminate(); } catch { /* ignore */ }
      reject(e);
    };
    const fail = (e) => {
      if (settled) return;
      // 少数 Android Node 构建能 new Worker，但初始化线程时失败；这时退回同步打包，
      // 至少任务能完成，不要让用户只看到「打包线程意外退出」。
      if (!sawMessage && /ERR_WORKER_INIT_FAILED|ERR_WORKER_PATH|Cannot find module/i.test(String(e && e.message || e))) {
        settled = true;
        clearCancel();
        try { worker.terminate(); } catch { /* ignore */ }
        onLog(`⚠ ${mode === 'raw' ? '导出' : '打包'}线程初始化失败，退回主线程: ${e.message}`);
        // 这是异步 'error' / 'exit' 回调：fallbackSync 抛错若不接住会变成
        // uncaughtException，而 Promise 永不 settle，任务卡死并占着并发槽。
        try { resolve(fallbackSync()); } catch (err) { reject(err); }
        return;
      }
      finish(e);
    };
    // 导出/打包期间主线程在等 worker：用户点取消要先让线程在阶段边界自己收尾，
    // 收不到再终止线程，避免主线程抢先硬杀留下半截临时目录。
    if (hooks.isCancelled) {
      cancelTimer = setInterval(() => {
        if (settled || cancelRequested || !hooks.isCancelled()) return;
        cancelRequested = true;
        if (cancelTimer) { clearInterval(cancelTimer); cancelTimer = null; }
        try { worker.postMessage({ type: 'cancel' }); } catch { /* ignore */ }
        cancelKillTimer = setTimeout(() => { finish(new CancelledError()); }, 500);
        if (cancelKillTimer.unref) cancelKillTimer.unref();
      }, 500);
      if (cancelTimer.unref) cancelTimer.unref();
    }
    worker.on('message', (msg) => {
      if (!msg || !msg.type) return;
      sawMessage = true;
      if (msg.type === 'log') {
        onLog(msg.message);
      } else if (msg.type === 'progress') {
        onProgress(msg.progress);
      } else if (msg.type === 'done') {
        if (settled) return;
        settled = true;
        clearCancel();
        resolve(msg.result);
        // 结果已经传回，worker 里没有需要保留的状态；主动回收线程，避免连续打包堆积线程
        try { worker.terminate(); } catch { /* ignore */ }
      } else if (msg.type === 'error') {
        const code = msg.error && msg.error.code;
        if (code === 'CANCELLED' || cancelRequested) {
          finish(new CancelledError((msg.error && msg.error.message) || '任务已取消'));
          return;
        }
        const e = new Error((msg.error && msg.error.message) || '打包线程失败');
        if (code) e.code = code;
        if (msg.error && msg.error.stack) e.stack = msg.error.stack;
        fail(e);
      }
    });
    worker.once('error', (e) => {
      if (cancelRequested) finish(new CancelledError());
      else { clearCancel(); fail(e); }
    });
    worker.once('exit', (code) => {
      if (settled) return;   // 取消导致的退出不算异常
      if (cancelRequested) { finish(new CancelledError()); return; }
      clearCancel();
      fail(new Error(`${mode === 'raw' ? '导出' : '打包'}线程意外退出（code=${code}）`));
    });
  });
}

/** 正在占用的本机导入输出文件名（小写）；两条同名 pkg 同时转换时避免互相覆盖 */
const localOutReserved = new Set();

function localWorkRoot(job) {
  const id = String((job && job.id) || 'job').replace(/[^a-zA-Z0-9_-]/g, '_');
  // 从源 pkg 的 <cache>/local-import/ 位置反推缓存根，避免异步清理时读到后来变化的 config.CACHE_DIR
  let cacheRoot = config.CACHE_DIR;
  const localSrc = job && (job.localPkg || job.localVideo);
  if (localSrc) {
    const importDir = path.dirname(String(localSrc));
    if (path.basename(importDir) === 'local-import') cacheRoot = path.dirname(importDir);
  }
  return path.join(cacheRoot, 'local-jobs', id);
}

/** 解包根目录若只套了一层文件夹，就往下找真正的项目目录 */
function resolveExtractedItemDir(sourceDir) {
  try {
    const top = fs.readdirSync(sourceDir);
    if (!top.includes('project.json') && !top.includes('scene.pkg') && !top.includes('scene.json') && top.length === 1) {
      const only = path.join(sourceDir, top[0]);
      if (fs.statSync(only).isDirectory() && (
        fs.existsSync(path.join(only, 'project.json'))
        || fs.existsSync(path.join(only, 'scene.pkg'))
        || fs.existsSync(path.join(only, 'scene.json'))
      )) return only;
    }
  } catch { /* 保持根目录 */ }
  return sourceDir;
}

/** 给本机导入任务挑一个不重名的成品名：优先 <标题>.mpkg，冲突时追加 (2) / (3)（与通用成品命名一致） */
function reserveLocalOutName(title) {
  const outDir = config.OUTPUT_DIR;
  try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* ignore */ }
  const base = packer.safeFileName(String(title || '')).replace(/\.mpkg$/i, '') || 'imported';
  let name = `${base}.mpkg`;
  let n = 2;
  while (localOutReserved.has(name.toLowerCase()) || fs.existsSync(path.join(outDir, name))) {
    name = `${base} (${n}).mpkg`;
    n++;
  }
  localOutReserved.add(name.toLowerCase());
  return name;
}

/** 移除本机导入任务的源文件（.pkg / .zip）与解包目录（成功后 / 任务卡片移除时调用） */
async function clearLocalJobFiles(job) {
  if (!job || !(job.localPkg || job.localVideo)) return;
  if (job.localPkg) { try { await fs.promises.unlink(String(job.localPkg)); } catch { /* 已不存在 */ } }
  if (job.localVideo) { try { await fs.promises.unlink(String(job.localVideo)); } catch { /* 已不存在 */ } }
  try { await fs.promises.rm(localWorkRoot(job), { recursive: true, force: true }); } catch { /* ignore */ }
}

const LOCAL_VIDEO_EXT = new Set(['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi', '.wmv']);

/**
 * 本机视频导入：把选中的本地视频包装成官方 video 类型工程（project.json type=video + file）
 * 后复用现有转换/打包管线（含按档位降分辨率与写入 mpkg）。
 */
async function runLocalVideoJob(job, hooks = {}) {
  const onLog = hooks.onLog || (() => {});
  const onProgress = hooks.onProgress || (() => {});
  const cancelled = () => !!(hooks.isCancelled && hooks.isCancelled());
  const checkpoint = () => { if (cancelled()) throw new CancelledError(); };
  const src = String(job.localVideo || '');
  const ext = path.extname(src).toLowerCase();
  if (!src || !LOCAL_VIDEO_EXT.has(ext)) throw new Error('本地视频任务缺少本机视频文件');
  let st;
  try { st = fs.statSync(src); } catch { throw new Error('本机视频源文件已不存在，请重新导入'); }
  if (!st.isFile() || st.size <= 0) throw new Error('本机视频源文件无效或为空');
  if (st.size > 3 * 1024 * 1024 * 1024) throw new Error('本地视频超过 3 GB 上限，无法打包');
  onLog(`本机视频导入：${path.basename(src)}（${(st.size / 1048576).toFixed(1)} MB）`);

  const workRoot = localWorkRoot(job);
  const sourceDir = path.join(workRoot, 'source');
  const readyMark = path.join(workRoot, 'video.ok');
  const title = job.title || path.basename(src, ext) || 'local_video';
  const videoName = `video${ext}`;
  let prepared = false;
  try { prepared = fs.existsSync(readyMark) && fs.existsSync(path.join(sourceDir, videoName)) && fs.existsSync(path.join(sourceDir, 'project.json')); } catch { prepared = false; }
  if (!prepared) {
    onProgress({ phase: 'prepare', detail: '准备本地视频工程' });
    try { await fs.promises.rm(workRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    await fs.promises.mkdir(sourceDir, { recursive: true });
    checkpoint();
    const dest = path.join(sourceDir, videoName);
    // 同盘优先硬链接（不额外占空间），跨盘/不支持时退回复制
    try { fs.linkSync(src, dest); } catch {
      try { await fs.promises.copyFile(src, dest); } catch (e) { throw new Error(`读取本地视频失败：${e && e.message ? e.message : e}`); }
    }
    const project = {
      title,
      type: 'video',
      file: videoName,
      tags: ['Video'],
      description: '',
      contentrating: 'Everyone',
      general: {
        properties: {
          schemecolor: { order: 0, text: 'ui_browse_properties_scheme_color', type: 'color', value: '0 0 0 1' },
        },
        supportsaudioprocessing: false,
      },
    };
    fs.writeFileSync(path.join(sourceDir, 'project.json'), JSON.stringify(project, null, 2));
    try { fs.writeFileSync(readyMark, JSON.stringify({ size: st.size, at: Date.now() })); } catch { /* ignore */ }
    onLog('已按官方视频壁纸结构生成 project.json');
  } else {
    onLog('复用上次已准备的视频工程目录');
  }
  checkpoint();
  onProgress({ phase: 'prepare', detail: '准备转换' });
  const outName = reserveLocalOutName(title);
  let res = null;
  try {
    res = await packInWorker(sourceDir, {
      id: 'local',
      title,
      outName,
      preset: job.preset,
      videoPreset: job.videoPreset,
      preserveAudio: job.preserveAudio,
      videoMagic: job.videoMagic,
      outDir: config.OUTPUT_DIR,
      onLog,
      onProgress: (p) => onProgress(Object.assign({ phase: p.phase }, p)),
    }, { onLog, onProgress, isCancelled: hooks.isCancelled });
  } catch (e) {
    if ((e && e.cancelled) || cancelled()) {
      try { fs.rmSync(path.join(config.OUTPUT_DIR, outName), { force: true }); } catch { /* ignore */ }
      throw e;
    }
    const rawMsg = e && e.message ? String(e.message) : String(e);
    const wrapped = new Error(/本机|本地视频/.test(rawMsg) ? rawMsg : `本地视频转换失败：${rawMsg}`);
    if (e && e.code) wrapped.code = e.code;
    throw wrapped;
  } finally {
    localOutReserved.delete(outName.toLowerCase());
  }
  if (cancelled()) {
    try { if (res && res.outFile) fs.rmSync(res.outFile, { force: true }); } catch { /* ignore */ }
    throw new CancelledError('任务已取消（本次生成的成品已删除）');
  }
  try { require('./outputinfo').recordLocalOutput(res.outFile, res.type); } catch { /* ignore */ }
  onLog('全部完成');
  if (hooks.onResultReady) {
    try { await hooks.onResultReady(res); } catch (e) { onLog(`⚠ 任务终态预落盘失败: ${e && e.message ? e.message : e}`); }
  }
  try {
    await clearLocalJobFiles(job);
    onLog('已清理本地视频源文件与工程缓存');
  } catch (e) {
    onLog(`⚠ 清理本地视频临时文件失败: ${e && e.message ? e.message : e}`);
  }
  return { result: res, dlDir: null };
}

/**
 * 本机导入的桌面 .pkg / 原格式 .zip：跳过 Steam 下载，先解包源文件，再走现有手机端转换管线。
 * 失败时保留源包和解包目录以便原地重试；成功后清理。
 */
async function runLocalPkgJob(job, hooks = {}) {
  const onLog = hooks.onLog || (() => {});
  const onProgress = hooks.onProgress || (() => {});
  const cancelled = () => !!(hooks.isCancelled && hooks.isCancelled());
  const checkpoint = () => { if (cancelled()) throw new CancelledError(); };

  const src = String(job.localPkg || '');
  if (!src || !/\.(pkg|zip)$/i.test(src)) throw new Error('本地任务缺少本机导入源文件');
  const isZip = /\.zip$/i.test(src);
  const kindLabel = isZip ? '原格式 zip' : '桌面 pkg';
  let st;
  try { st = fs.statSync(src); } catch { throw new Error('本机导入的源文件已不存在，请重新导入'); }
  if (!st.isFile() || st.size <= 0) throw new Error('本机导入的源文件无效或为空');
  onLog(`本机导入转换：${path.basename(src)}（${(st.size / 1048576).toFixed(1)} MB，${kindLabel}）`);

  const workRoot = localWorkRoot(job);
  const sourceDir = path.join(workRoot, 'source');
  const readyMark = path.join(workRoot, 'extracted.ok');
  let extractedCount = 0;
  try { extractedCount = fs.readdirSync(sourceDir).length; } catch { /* 尚未解包 */ }
  if (fs.existsSync(readyMark) && extractedCount > 0) {
    onLog('复用上次已解包的目录');
  } else {
    onProgress({ phase: 'prepare', detail: `解包${kindLabel}` });
    onLog(`解包${kindLabel} ...`);
    try { await fs.promises.rm(workRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    await fs.promises.mkdir(workRoot, { recursive: true });
    checkpoint();
    let ex;
    try {
      if (isZip) {
        ex = await require('./zipimport').extractZip(src, sourceDir, {
          isCancelled: hooks.isCancelled,
          onProgress: (p) => onProgress({
            phase: 'prepare',
            detail: `解包原格式 zip（${p.entriesDone}/${p.totalEntries}）`,
            percent: p.totalBytes > 0 ? Math.min(100, Math.floor((p.doneBytes / p.totalBytes) * 100)) : 100,
          }),
        });
      } else {
        ex = await require('./rusttex').pkgExtractAsync(src, sourceDir);
      }
    } catch (e) {
      if (e && (e.cancelled || e.code === 'CANCELLED')) throw e;
      throw new Error(`${kindLabel} 解包失败：${e && e.message ? e.message : e}`);
    }
    checkpoint();
    const count = ex && ex.entryCount ? ex.entryCount : 0;
    if (!count) throw new Error(`${kindLabel} 解包后没有文件`);
    try {
      fs.writeFileSync(readyMark, JSON.stringify({ magic: isZip ? 'ZIP' : (ex.magic || ''), entryCount: count, at: Date.now() }));
    } catch { /* 标记写不了只是下次重新解包 */ }
    onLog(`✔ 解包完成：${count} 个文件（${isZip ? 'ZIP' : (ex.magic || 'pkg')}）`);
  }
  checkpoint();
  onProgress({ phase: 'prepare', detail: '准备转换' });

  const fallbackTitle = path.basename(src, path.extname(src));
  const title = job.title || fallbackTitle;
  const itemDir = resolveExtractedItemDir(sourceDir);
  // 桌面 pkg 可能只装了场景资源；scene 原格式 zip 导出时也只带解包后的 scene.json、不带 project.json：
  // 补一份最小工程描述，让转换管线能按 scene 类型产出手机端可识别的 mpkg。
  try {
    const projFile = path.join(itemDir, 'project.json');
    if (!fs.existsSync(projFile)) {
      let synthetic = null;
      if (fs.existsSync(path.join(itemDir, 'scene.json'))) synthetic = { type: 'scene', file: 'scene.json', title };
      // 裸 scene.pkg 会被打包管线解包成 scene.json；工程描述直接指向解包后的文件，避免「引用的文件不存在」告警
      else if (fs.existsSync(path.join(itemDir, 'scene.pkg'))) synthetic = { type: 'scene', file: 'scene.json', title };
      if (!synthetic) {
        // 已解包的视频文件夹可能只有视频文件：挑主视频生成最小 video 工程描述
        const zimp = require('./zipimport');
        const relFiles = [];
        const scan = (dir, prefix) => {
          let ents = [];
          try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const ent of ents) {
            if (ent.name === '__MACOSX' || ent.name === '.DS_Store') continue;
            const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
            if (ent.isDirectory()) { scan(path.join(dir, ent.name), rel); continue; }
            if (!ent.isFile()) continue;
            let size = 0;
            try { size = fs.statSync(path.join(dir, ent.name)).size; } catch { /* ignore */ }
            relFiles.push({ rel, size });
          }
        };
        scan(itemDir, '');
        const primary = zimp.pickPrimaryVideo(relFiles);
        if (primary) synthetic = { type: 'video', file: primary.rel, title };
      }
      if (synthetic) {
        fs.writeFileSync(projFile, JSON.stringify(synthetic, null, 2));
        onLog(synthetic.type === 'video' ? '未找到 project.json，按视频文件生成最小工程描述' : '未找到 project.json，按场景资源生成最小工程描述');
      }
    }
  } catch { /* 生成失败不影响后续打包，由打包阶段按原样处理 */ }
  const outName = reserveLocalOutName(title);
  let res = null;
  try {
    res = await packInWorker(itemDir, {
      id: 'local',
      title,
      outName,
      preset: job.preset,
      videoPreset: job.videoPreset,
      preserveAudio: job.preserveAudio,
      videoMagic: job.videoMagic,
      outDir: config.OUTPUT_DIR,
      onLog,
      onProgress: (p) => onProgress(Object.assign({ phase: p.phase }, p)),
    }, { onLog, onProgress, isCancelled: hooks.isCancelled });
  } catch (e) {
    if ((e && e.cancelled) || cancelled()) {
      try { fs.rmSync(path.join(config.OUTPUT_DIR, outName), { force: true }); } catch { /* ignore */ }
      throw e;
    }
    // 统一带上本机导入上下文：失败分类据此给出「本机导入转换失败」而不是「删除缓存后重新下载」
    // 存储/内存/类型不支持等规则排在 local-import 之前，仍保留更具体的分类。
    const rawMsg = e && e.message ? String(e.message) : String(e);
    const wrapped = new Error(/本机导入|桌面 pkg|原格式/.test(rawMsg) ? rawMsg : `本机导入转换失败：${rawMsg}`);
    if (e && e.code) wrapped.code = e.code;
    throw wrapped;
  } finally {
    localOutReserved.delete(outName.toLowerCase());
  }
  if (cancelled()) {
    try { if (res && res.outFile) fs.rmSync(res.outFile, { force: true }); } catch { /* ignore */ }
    throw new CancelledError('任务已取消（本次生成的成品已删除）');
  }
  // 成品已经生成：先记下本机来源，之后即使任务历史被淘汰也能正确显示为「本机」成品
  try { require('./outputinfo').recordLocalOutput(res.outFile, res.type); } catch { /* 元数据写入失败不影响成品 */ }
  onLog('全部完成');
  // 清理源包/解包目录可能耗时：先让下载中心把 done/result 落盘，期间到达的取消按完成处理。
  if (hooks.onResultReady) {
    try { await hooks.onResultReady(res); } catch (e) { onLog(`⚠ 任务终态预落盘失败: ${e && e.message ? e.message : e}`); }
  }
  try {
    await clearLocalJobFiles(job);
    onLog(`已清理本机导入的${isZip ? '原格式 zip' : 'pkg'}与解包缓存`);
  } catch (e) {
    onLog(`⚠ 清理本机导入临时文件失败: ${e && e.message ? e.message : e}`);
  }
  return { result: res, dlDir: null };
}

/** 下载完成后的打包/导出（普通任务与下载库重转共用） */
async function packDownloaded(job, itemId, dlDir, hooks, onLog, onProgress, checkpoint) {
  const cancelled = () => !!(hooks.isCancelled && hooks.isCancelled());
  // 「下载原始资源」：不产出 mpkg，把原始资源打成 zip（scene 先解包 pkg，web 走离线网页包）
  if (job.raw) {
    onLog('导出模式：下载原始资源（打包 zip）');
    const res = await packInWorker(dlDir, {
      id: itemId,
      title: job.title,
      outDir: config.OUTPUT_DIR,
    }, {
      onLog,
      onProgress: (p) => onProgress(Object.assign({ phase: p.phase || 'rawexport' }, p)),
      isCancelled: hooks.isCancelled,
    }, 'raw');
    if (cancelled()) {
      try { if (res.outFile) fs.rmSync(res.outFile, { force: true }); } catch { /* ignore */ }
      throw new CancelledError('任务已取消（本次导出的原始资源包已删除）');
    }
    checkpoint();
    onLog('全部完成');
    return { result: res, dlDir };
  }

  let reference = job.reference || null;
  if (!reference) {
    const refGuess = path.join(config.ROOT, 'refs', `${itemId}.mpkg`);
    if (fs.existsSync(refGuess)) {
      reference = refGuess;
      onLog(`发现参考 mpkg: ${refGuess}`);
    }
  }
  checkpoint();
  const res = await packInWorker(dlDir, {
    id: itemId,
    title: job.title,
    reference,
    preset: job.preset,
    videoPreset: job.videoPreset,
    preserveAudio: job.preserveAudio,
    videoMagic: job.videoMagic,
    outDir: config.OUTPUT_DIR,
    onLog,
    onProgress: (p) => onProgress(Object.assign({ phase: p.phase }, p)),
  }, { onLog, onProgress, isCancelled: hooks.isCancelled });
  // 打包中途被「移除」：成品已经落盘了，删掉它，别留下没人认领的 mpkg（缓存保留可续传）
  if (cancelled()) {
    try { if (res.outFile) fs.rmSync(res.outFile, { force: true }); } catch { /* ignore */ }
    throw new CancelledError('任务已取消（本次生成的成品已删除）');
  }
  checkpoint();
  onLog('全部完成');
  return { result: res, dlDir };
}

/** 下载库重转：直接复用已下载的原始资源，不重新下载 */
async function runLibraryConvertJob(job, hooks = {}) {
  const onLog = hooks.onLog || (() => {});
  const onProgress = hooks.onProgress || (() => {});
  const checkpoint = () => { if (hooks.isCancelled && hooks.isCancelled()) throw new CancelledError(); };
  const itemId = String(job.itemId);
  onLog(`开始从下载库重新转换条目 ${itemId}`);
  const cachedDir = reusableDownloadDir(itemId);
  if (!cachedDir) {
    const e = new Error('下载库中没有该条目的完整原始资源，请重新下载后再转换');
    e.code = 'LIBRARY_MISSING';
    throw e;
  }
  onLog('下载库原始资源完整，跳过下载直接转换');
  try { require('./library').updateMeta(itemId, { title: job.title }); } catch { /* ignore */ }
  return packDownloaded(job, itemId, cachedDir, hooks, onLog, onProgress, checkpoint);
}

/**
 * 执行一条任务。
 * @param {{itemId:string,title:string,raw:boolean,reference?:string,preset?:string,
 *          videoPreset?:string,preserveAudio?:boolean,videoMagic?:string,localPkg?:string,
 *          localVideo?:string,fromLibrary?:boolean}} job
 * @param {{onLog?:Function,onProgress?:Function,isCancelled?:Function}} hooks
 */
async function runJob(job, hooks = {}) {
  if (job.localVideo) return runLocalVideoJob(job, hooks);
  if (job.localPkg) return runLocalPkgJob(job, hooks);
  if (job.fromLibrary) return runLibraryConvertJob(job, hooks);
  const onLog = hooks.onLog || (() => {});
  const onProgress = hooks.onProgress || (() => {});
  const cancelled = () => !!(hooks.isCancelled && hooks.isCancelled());
  const checkpoint = () => { if (cancelled()) throw new CancelledError(); };

  const itemId = String(job.itemId);
  onLog(`开始处理条目 ${itemId}`);

  // 同一条目已有完整下载缓存时直接复用：换画质档位重打包不用重新下载原始资源。
  let dl;
  const cachedDir = reusableDownloadDir(itemId);
  if (cachedDir) {
    onLog('下载缓存完整，跳过下载直接打包');
    dl = { ok: true, dir: cachedDir, reused: true };
  } else {
    // 下载阶段：0-100% 由字节数推进（下载器逐文件汇总）
    dl = await downloadWithEngine(itemId, {
      onLog,
      isCancelled: hooks.isCancelled,
      isPaused: hooks.isPaused,
      onProgress: (p) => {
        onProgress({
          phase: 'download',
          percent: p.totalSizeBytes ? Math.min(99, Math.floor((p.bytesDownloaded / p.totalSizeBytes) * 100)) : null,
          bytes: p.bytesDownloaded,
          total: p.totalSizeBytes,
          currentFile: p.currentFile,
          detail: p.detail || (p.currentFile ? `下载 ${p.currentFile}` : '下载中'),
        });
      },
    });
  }
  if (!dl.ok) throw new Error(dl.reason || '下载失败（匿名与账号尝试均未产出文件）');
  checkpoint();

  const dlDir = dl.dir || null;
  if (!dl.reused) markDownloadComplete(itemId, dlDir, { title: job.title, preset: job.preset, bytes: job.progress && job.progress.total ? job.progress.total : undefined });

  // 下载阶段到此结束：趁打包还没开始把下载窗口的解码统计结掉。
  try { require('./chunkfetch').flushDecodeStats('下载结束'); } catch { /* 诊断失败不影响任务 */ }

  return packDownloaded(job, itemId, dlDir, hooks, onLog, onProgress, checkpoint);
}

module.exports = {
  CancelledError, activeEngine, purgeDownloadDir, runJob,
  getSharedClient, resetSharedClient,
  packInWorker, // 测试/诊断用：确认打包确实跑在 worker 线程
  downloadCacheDir, reusableDownloadDir, markDownloadComplete, clearDownloadCache,
  clearLocalJobFiles,
  runLocalVideoJob, runLibraryConvertJob, LOCAL_VIDEO_EXT,
};
