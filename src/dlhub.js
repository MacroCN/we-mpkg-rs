// @ts-check
'use strict';
/**
 * 下载中心（独立进程）
 *
 * 为什么单独一个进程：网页一关、主界面一退，下载/打包不能跟着断。
 *   - 安卓端（nodejs-mobile 不能多进程）：同一个模块在主进程内起服务，
 *     页面关掉不影响任务，只有 App 被系统杀掉才会中断。
 *
 * 并发：最多同时跑 3 条任务（其余排队），队列与进度落盘，进程重启后自动接着排队。
 */
const fs = require('fs');
const diag = require('./diag');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const pingAuth = require('./ping-auth');

const configMod = require('./config');
const { config, ensureDirs } = configMod;
const guard = require('./guard');
const { nodeCpuMs, cpuMark, cpuSince, childCpuTotalMs } = require('./threadstat');
const { sendFile } = require('./filesend');

// 诊断采样的最短间隔（毫秒）：进度回调每块一次，逐次全量采样会把「测自己」的成本
// 记进被测算的账里。见 makeProgressTracker 里的注释。
const CPU_SAMPLE_MS = 250;
const mstats = require('./mstats');
const { json, readBody } = require('./http-util');
const safeEqual = guard.safeEqual;
const videoUtil = require('./video');
const { classifyError } = require('./errors');

// 播放、CDN 这两个模块体积大、且只在部分路由里用到，保持懒加载；
// 但同一文件里写七处 `const vp = require('./videoplay')` 会被 TS 判成重复声明
// （JS 里的 const-require 被当成 import 别名），所以收成一个带缓存的取值函数。
let _videoplay = null;
function videoplayMod() {
  if (!_videoplay) _videoplay = require('./videoplay');
  return _videoplay;
}
let _cdn = null;
function cdnMod() {
  if (!_cdn) _cdn = require('./cdn');
  return _cdn;
}

/**
 * 视频档位的默认值：按设备屏幕推荐。
 * 1080p 屏→1080p 档、2K 屏→1440p、2K 以上→2160p；拿不到屏幕信息回落 high。
 * 只影响视频（含视频纹理），图片档位仍由用户选择的 preset 决定。
 */
function defaultVideoPreset() {
  return videoUtil.resolveVideoPreset(config.VIDEO_PRESET, config.SCREEN ? config.SCREEN.longEdge : 0);
}

// /api/hub/ping 报的版本号直接取 package.json，避免改版本时漏改一处
let PKG_VERSION = 'unknown';
try { PKG_VERSION = require('../package.json').version || PKG_VERSION; } catch { /* 资源包被裁剪时退 unknown */ }

const DEFAULT_PORT = parseInt(String(process.env.WE_MPKG_DLHUB_PORT || '').trim() || '3091', 10);
const MAX_CONCURRENT = 3;
const MAX_CONVERT_CONCURRENT = 1;
const LOCAL_VIDEO_EXT = new Set(['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi', '.wmv']);

/**
 * 本机下载中心的共享口令，由主服务在 start 时同步过来。
 * 桌面独立跑 `dlhub` 时不设置，行为不变。
 */
let HUB_UI_TOKEN = '';
function setUiToken(token) {
  HUB_UI_TOKEN = String(token || '');
}

function uiHeaders() {
  return HUB_UI_TOKEN ? { 'X-Wempkg-Ui': HUB_UI_TOKEN } : {};
}

// ---------------- 文件位置 ----------------

function stateFile() {
  return path.join(config.CACHE_DIR, 'dlhub-state.json');
}

// 快照写盘走异步「最后写入者胜」：任务状态更新很密，同步写会把主线程卡在
// 几百 KB 的 stringify + writeFileSync 上（每条任务还带几百行日志）。
const { createJsonWriter, writeJsonAtomic } = require('./atomic-file');
// 按文件路径各持一个写入器：同一个进程里可能同时存在多个 hub（测试、桌面多实例），
// 用模块级单例的话第二个 hub 的快照会写进第一个的文件里
const snapshotWriters = new Map();
function writeSnapshot(file, obj) {
  let w = snapshotWriters.get(file);
  if (!w) { w = createJsonWriter(file); snapshotWriters.set(file, w); }
  return w.write(obj);
}

function readJsonSafe(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

// ---------------- 队列 ----------------

const KEEP_HISTORY = 20;
const JOB_PARAMS = ['itemId', 'title', 'raw', 'preset', 'videoPreset', 'preserveAudio', 'videoMagic', 'reference', 'mode'];

function defaultProgress() {
  return {
    phase: 'queued', percent: null, detail: '排队中',
    bytes: 0, total: 0, speed: 0, eta: null,
    dlPercent: 0, packPercent: 0, packDone: 0, packTotal: 0,
  };
}

/**
 * 创建队列（不涉及 HTTP，方便单测）。
 * @param {{maxConcurrent?:number, runner?:Function, file?:string, logger?:Function}} opts
 */
/**
 * 任务收尾的一行汇总（纯函数，便于测试）。
 *
 * 之前失败任务只打「failed：用时 X s」，真实原因只存在 job.log（界面上能看到，诊断包里没有），
 * 拿着诊断包只能看到「失败」两个字——2026-12-12 那个 1309 MB 的条目就是这么查不下去的。
 * @param {{id:string, state:string, error?:string, phaseMs?:Record<string,number>,
 *          phaseCpu?:Record<string,number>, phaseBill?:Record<string,any>,
 *          phaseChild?:Record<string,number>}} job
 * @param {{wallMs:number, frozenMs:number, cpuMs?:number|null, nodeMs?:number|null,
 *          mb?:number, mbTotal?:number, bill?:Record<string,number>|null}} stat
 */
function jobSummaryLine(job, stat) {
  const activeS = Math.max(0, stat.wallMs - stat.frozenMs) / 1000;
  let line = `  [job ${job.id}] ${job.state}：用时 ${activeS.toFixed(0)} s`;
  if (stat.frozenMs >= 1000) line += `（另有 ${(stat.frozenMs / 1000).toFixed(0)} s 系统冻结已扣除）`;
  // 下载 / 打包各占多久：只报总时长的话，「下载很快却觉得慢」永远查不到打包头上
  if (job.phaseMs && (job.phaseMs.download >= 1000 || job.phaseMs.packing >= 1000)) {
    const d = (job.phaseMs.download || 0) / 1000;
    const p = (job.phaseMs.packing || 0) / 1000;
    const cd = job.phaseCpu && job.phaseCpu.download ? `，CPU ${(job.phaseCpu.download / 1000).toFixed(1)} s` : '';
    const cp = job.phaseCpu && job.phaseCpu.packing ? `，CPU ${(job.phaseCpu.packing / 1000).toFixed(1)} s` : '';
    const fb = (k) => job.phaseBill && job.phaseBill[k]
      ? `［主 ${(job.phaseBill[k].main / 1000).toFixed(1)} / 解 ${(job.phaseBill[k].decode / 1000).toFixed(1)}`
        + ` / 平台 ${(job.phaseBill[k].platform / 1000).toFixed(1)}］`
      : '';
    // 打包段的真开销在子进程（ffmpeg）：本进程账只有几秒，但那一栏才是"打包为什么慢"的答案
    const ch = job.phaseChild && job.phaseChild.packing
      ? `，子进程 ${(job.phaseChild.packing / 1000).toFixed(1)} s` : '';
    line += `（下载 ${d.toFixed(0)} s${cd}${fb('download')} / 打包 ${p.toFixed(0)} s${cp}${fb('packing')}${ch}）`;
  }
  if (job.state !== 'done') {
    const reason = String(job.error || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (reason) line += `，原因：${reason}`;
  }
  if (stat.cpuMs != null) {
    // 两个数分开报：Node 自己的线程 / 整个进程（后者含安卓渲染线程，界面动画也算在里面）。
    // ms/MB 一律用 Node 的数和**实际下到的字节**：任务被取消时以前拿整份文件大小当分母，
    // 900 MB 的文件下了 36 MB 就取消，也会报出一个「8.5 ms/MB」的假数字。
    const mbNode = stat.nodeMs != null ? stat.nodeMs : stat.cpuMs;
    const bill = stat.bill ? `（主线程 ${(stat.bill.main / 1000).toFixed(1)} / 解码 ${(stat.bill.decode / 1000).toFixed(1)} / V8 平台 ${(stat.bill.platform / 1000).toFixed(1)} / worker ${(stat.bill.worker / 1000).toFixed(1)} s）` : '';
    line += `，Node CPU ${(mbNode / 1000).toFixed(1)} s${bill} / 进程 ${(stat.cpuMs / 1000).toFixed(1)} s`;
    if (stat.mb >= 4) {
      const partial = stat.mbTotal > stat.mb * 1.05 ? `已下 ${stat.mb.toFixed(0)} / 共 ${stat.mbTotal.toFixed(0)} MB` : `${stat.mb.toFixed(0)} MB`;
      line += `（${partial} → ${(mbNode / stat.mb).toFixed(1)} ms/MB）`;
    }
  }
  return line;
}

/**
 * 「界面上看得出来的东西」的指纹。客户端的任务卡只显示这些字段，
 * 数字在最后一位抖一抖（速度 3.21→3.19 MB/s）用户根本分辨不出，却会让整个列表重排重绘。
 * 改成指纹不变就不推：真机上排查发热时，线程明细里渲染线程长期 17%~28%，
 * 而这段时间界面上其实什么都没变，纯属每 400 ms 白重绘一次。
 */
function logFingerprint(logs) {
  // 日志最多只给界面最近 120 行，length 满了之后不会再变；对内容做一次短 hash，
  // 保证后面追加的每一行仍能触发 SSE 推送。
  const arr = logs || [];
  let h = 5381;
  for (const line of arr) {
    const text = String(line);
    for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) | 0;
    h = ((h * 33) ^ 10) | 0;
  }
  return `${arr.length}:${(h >>> 0).toString(36)}`;
}

/** 同一 itemId 的互斥判定：hidden 也是「runner 还没真正退出」，必须继续占位 */
function isItemBusy(j) {
  return !!(j && (j.hidden || j.workerActive || j.state === 'queued' || j.state === 'downloading' || j.state === 'packing'));
}

/** 本机导入任务（桌面 pkg / 原格式 zip / 本地视频）：不依赖 Steam 账号 */
function isLocalJob(j) {
  return !!(j && (j.localPkg || j.localVideo));
}

/** 只走转换队列的任务：本机导入与下载库重转都不重新下载 */
function isConvertOnly(j) {
  return !!(j && (j.localPkg || j.localVideo || j.fromLibrary));
}

const ACCOUNT_ABORT_DEFAULT = '账号已退出或切换，下载已停止；重新登录后点「重试」继续';

function visibleSignature(snap) {
  return snap.jobs.map((j) => {
    const p = j.progress || {};
    const spd = Math.round((Number(p.speed) || 0) / 102400);        // 100 KB/s 一档
    const eta = Math.round((Number(p.eta) || 0) / 5);               // 5 s 一档
    return `${j.id}:${j.state}:${p.percent == null ? '' : p.percent}`
      + `:${p.dlPercent == null ? '' : p.dlPercent}:${p.packPercent == null ? '' : p.packPercent}`
      + `:${spd}:${eta}:${j.paused ? 1 : 0}:${logFingerprint(j.log)}:${j.error ? 1 : 0}`;
  }).join('|');
}

function createHub(opts = {}) {
  const maxConcurrent = Math.max(1, Math.min(MAX_CONCURRENT, Number(opts.maxConcurrent) || MAX_CONCURRENT));
  const maxConvertConcurrent = Math.max(1, Math.min(2, Number(opts.maxConvertConcurrent) || MAX_CONVERT_CONCURRENT));
  const runner = opts.runner || require('./packjob').runJob;
  const file = opts.file || stateFile();
  const logger = opts.logger || (() => {});
  const jobs = new Map();
  // 正在删除下载库条目的 itemId：检查与删除必须原子，避免删除目录和并发重转/任务启动撞车
  const deletingItems = new Set();
  let seq = 0;
  let running = 0;
  let runningConvert = 0;
  let persistTimer = null;
  let stopped = false;
  let lastGcAt = 0;

  // ---- 持久化（节流写盘，进程退出前 flush）----
  function compactPrecheck(p) {
    if (!p || typeof p !== 'object') return null;
    return {
      ok: !!p.ok, kind: p.kind || 'mpkg', magic: p.magic || '', magicCompatible: !!p.magicCompatible,
      type: p.type || 'unknown', width: p.width || 0, height: p.height || 0,
      durationSec: p.durationSec || 0, hasAudio: !!p.hasAudio,
      entryCount: p.entryCount || 0, errorCount: p.errorCount || 0, warnCount: p.warnCount || 0,
      issues: Array.isArray(p.issues) ? p.issues.slice(0, 30) : [],
    };
  }

  function serializeJob(j) {
    return {
      id: j.id, itemId: j.itemId, title: j.title,
      localPkg: j.localPkg || null,
      localVideo: j.localVideo || null,
      fromLibrary: !!j.fromLibrary,
      raw: !!j.raw, preset: j.preset, videoPreset: j.videoPreset, preserveAudio: !!j.preserveAudio,
      mode: j.mode || null,
      videoMagic: j.videoMagic, engine: j.engine || null, reference: j.reference || null,
      state: j.state, progress: j.progress, error: j.error,
      result: j.result ? {
        outFile: j.result.outFile, size: j.result.size, type: j.result.type,
        magic: j.result.magic, entryCount: j.result.entryCount,
        preset: j.result.preset, tex: j.result.tex, shader: j.result.shader,
        audio: j.result.audio, warnings: j.result.warnings,
        rawDir: j.result.rawDir, raw: !!j.result.raw,
        files: j.result.raw ? (j.result.files || []).length : undefined,
        webExport: !!j.result.webExport, mode: j.result.mode || null,
        rawExport: !!j.result.rawExport, unpacked: j.result.unpacked,
        entry: j.result.entry, htmlCount: j.result.htmlCount,
        precheck: compactPrecheck(j.result.precheck),
      } : null,
      createdAt: j.createdAt, startedAt: j.startedAt, finishedAt: j.finishedAt,
      // 快照只留最后 40 行：日志是给界面看实时的，重启后没人翻 400 行，
      // 但每写一次快照都要把这几百行 stringify 一遍（任务多时是几百 KB）
      log: j.log.slice(-40),
    };
  }

  function snapshotState() {
    return {
      version: 2,
      savedAt: new Date().toISOString(),
      maxConcurrent,
      maxConvertConcurrent,
      jobs: [...jobs.values()].filter((j) => !j.hidden).map(serializeJob),
    };
  }

  function persistNow() {
    // 先推 SSE（界面要立刻看到），再排队写盘；返回 Promise 供关键终态等待落盘
    notifySse();
    try {
      return Promise.resolve(writeSnapshot(file, snapshotState()))
        .catch((e) => { logger(`⚠ 队列写盘失败: ${e.message}`); });
    } catch (e) {
      logger(`⚠ 队列写盘失败: ${e.message}`);
      return Promise.resolve();
    }
  }

  // ---- SSE：只有真的有订阅者时才建定时器，没人看就完全不推 ----
  const sseSubs = new Set();
  let sseTimer = null;

  function snapshot() {
    return { maxConcurrent, maxConvertConcurrent, running, runningConvert, jobs: list().map((j) => view(j, { logs: true })) };
  }

  let lastSig = '';

  function sseFlush(force) {
    if (!sseSubs.size) return;
    const tSse = mstats.mark();
    let snap;
    try { snap = snapshot(); } catch { return; }
    const sig = visibleSignature(snap);
    // 状态没变就不写：但新订阅者（或刚重连）必须立刻拿到一份完整快照
    if (!force && sig === lastSig) return;
    lastSig = sig;
    let payload;
    try { payload = `data: ${JSON.stringify(snap)}\n\n`; } catch { return; }
    mstats.add('sse', tSse);
    for (const res of sseSubs) {
      try {
        // 客户端已经断开（EPIPE）就顺手摘掉，别一直往上写
        if (res.writableEnded || res.destroyed) { sseSubs.delete(res); continue; }
        res.write(payload);
      } catch {
        sseSubs.delete(res);
      }
    }
  }

  /** 节流推送：进度变化很密，400ms 一次足够；有任务在跑就持续推，跑完自然停 */
  function notifySse() {
    if (stopped || !sseSubs.size) return;
    if (sseTimer) return;
    sseTimer = setTimeout(() => {
      sseTimer = null;
      sseFlush(false);
      if (running && sseSubs.size) notifySse();
    }, 400);
    if (sseTimer.unref) sseTimer.unref();
  }

  function subscribe(res) {
    sseSubs.add(res);
    // 新订阅者（含断线重连）先补一份完整快照，否则指纹相同会一直不推，界面空着
    try { sseFlush(true); } catch { /* ignore */ }
    notifySse();
  }

  function unsubscribe(res) {
    sseSubs.delete(res);
  }

  function persist() {
    if (stopped) return;
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistNow();
    }, 600);
    if (persistTimer.unref) persistTimer.unref();
  }

  function load() {
    const st = readJsonSafe(file);
    if (!st || !Array.isArray(st.jobs)) return;
    for (const raw of st.jobs) {
      if (!raw || !raw.id) continue;
      let localPkg = null;
      let localVideo = null;
      if (raw.localPkg) {
        try { localPkg = normalizeLocalPkg(raw.localPkg, { mustExist: false }); } catch { localPkg = null; }
      }
      if (!localPkg && raw.localVideo) {
        try { localVideo = normalizeLocalVideo(raw.localVideo, { mustExist: false }); } catch { localVideo = null; }
      }
      if (!raw.itemId && !localPkg && !localVideo) continue;
      const itemId = raw.itemId ? String(raw.itemId) : '';
      const localSrc = localPkg || localVideo;
      const job = {
        id: raw.id, itemId, localPkg, localVideo,
        fromLibrary: !localSrc && raw.fromLibrary === true,
        title: raw.title || (localSrc ? path.basename(localSrc, path.extname(localSrc)) : `wallpaper_${itemId}`),
        raw: localSrc ? false : !!raw.raw, preset: raw.preset || 'high', videoPreset: raw.videoPreset || defaultVideoPreset(),
        preserveAudio: !!raw.preserveAudio,
        mode: raw.mode || null,
        videoMagic: raw.videoMagic || '0020', engine: raw.engine || null, reference: raw.reference || null,
        state: raw.state === 'downloading' || raw.state === 'packing' ? 'queued' : (raw.state || 'queued'),
        progress: defaultProgress(), error: raw.error || null, result: raw.result || null,
        log: Array.isArray(raw.log) ? raw.log.slice(-400) : [],
        createdAt: raw.createdAt || Date.now(), startedAt: raw.startedAt || null,
        finishedAt: raw.finishedAt || null, cancelRequested: false, paused: false, hidden: false,
        workerActive: false, accountAbort: false, accountAbortReason: '',
      };
      if (raw.state === 'downloading' || raw.state === 'packing') {
        job.log.push(localSrc ? '上次进程中断，已重新排队（将重新解包并转换）' : (job.fromLibrary ? '上次进程中断，已重新排队（将从下载库重新转换）' : '上次进程中断，已重新排队（下载支持按块续传）'));
        job.progress = Object.assign(defaultProgress(), { phase: 'queued', detail: '上次中断，重新排队' });
      }
      if (job.state === 'done' || job.state === 'failed' || job.state === 'cancelled') {
        job.progress = raw.progress || job.progress;
      }
      jobs.set(job.id, job);
      const n = parseInt(String(job.id).replace(/^d/, ''), 10);
      if (Number.isFinite(n) && n > seq) seq = n;
    }
  }

  function pruneHistory() {
    const finished = [...jobs.values()].filter((j) => !j.hidden
      && (j.state === 'done' || j.state === 'failed' || j.state === 'cancelled'));
    if (finished.length <= KEEP_HISTORY) return;
    finished.sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
    for (const j of finished.slice(KEEP_HISTORY)) {
      jobs.delete(j.id);
      if (isLocalJob(j)) purgeJobCache(j);
    }
  }

  function pushLog(job, line) {
    if (!line) return;
    job.log.push(String(line));
    if (job.log.length > 800) job.log.splice(0, job.log.length - 800);
  }

  // ---- 进度：下载层按字节算，打包层按子阶段合成 ----
  // 两层分开以后，下载到 99% 不会再「退回 8% 重新涨」，用户也不会误以为下载出了问题。
  // 打包子阶段在「打包进度」里的占比区间；没有细粒度计数的阶段按时间缓慢爬升，
  // 免得进度条长时间钉在一个数字上看起来像卡死。
  const PACK_SPAN = {
    prepare: [0, 8],
    convert: [8, 66],
    shader: [66, 74],
    reference: [74, 84],
    rawexport: [8, 66],
    webexport: [8, 66],
    write: [84, 99],
    done: [100, 100],
  };

  function makeProgressTracker(job) {
    let sampleAt = 0;      // 上次速率采样的时间点
    let sampleBytes = 0;   // 上次速率采样的字节数
    let speed = 0;
    let lastKind = '';
    let dlPercent = 0;
    let packPercent = 0;
    let packStage = '';
    let stageAt = 0;
    let cpuSampleAt = 0;

    return (p) => {
      if (!p || typeof p !== 'object') return;
      const tProg = mstats.mark();
      const now = Date.now();
      const raw = p.phase || job.progress.phase;
      const kind = raw === 'download' ? 'download' : (raw === 'done' ? 'done' : 'packing');

      const phaseSwitch = kind !== lastKind;
      if (phaseSwitch) {
        if (kind === 'download') pushLog(job, '开始下载');
        if (kind === 'packing') {
          if (lastKind === 'download') pushLog(job, '下载完成，开始打包（纹理 / 着色器适配）');
          dlPercent = 100;
          // 任务状态要跟着阶段走：以前 state 一直停在 downloading，
          // 于是界面永远显示「下载中」，打包层也画不出来。
          if (job.state === 'downloading' || job.state === 'queued') job.state = 'packing';
        }
        if (kind === 'done') { dlPercent = 100; packPercent = 100; }
        lastKind = kind;
        // 阶段切换必须重建采样窗口：沿用上一段的基准会把打包耗时算进速率里
        sampleAt = 0;
        sampleBytes = 0;
        speed = 0;
      }

      const bytes = Number(p.bytes) || 0;
      const total = Number(p.total) || 0;
      const prev = job.progress || {};
      let dlBytes = Number(prev.bytes) || 0;
      let dlTotal = Number(prev.total) || 0;
      let packDone = Number(prev.packDone) || 0;
      let packTotal = Number(prev.packTotal) || 0;

      if (kind === 'download') {
        dlBytes = bytes;
        if (total > 0) dlTotal = total;
        // 速率：采样窗口满 600ms 才算一次，并且同时移动基准点。
        // 之前每次回调都刷新 lastTime，窗口永远凑不满 → 速率长期不动或忽大忽小。
        if (sampleAt && bytes >= sampleBytes) {
          const dt = (now - sampleAt) / 1000;
          if (dt >= 0.6) {
            const inst = (bytes - sampleBytes) / dt;
            speed = speed ? speed * 0.7 + inst * 0.3 : inst; // 平滑，避免跳字
            sampleAt = now;
            sampleBytes = bytes;
          }
        } else {
          // 换了文件 / 重试导致字节回退时重新开窗，旧速率作废
          sampleAt = now;
          sampleBytes = bytes;
          speed = 0;
        }
        let pct = null;
        if (dlTotal > 0) pct = (bytes / dlTotal) * 100;
        else if (typeof p.percent === 'number' && Number.isFinite(p.percent)) pct = p.percent;
        // 只增不减：多个文件并行时字节是汇总的，个别文件重下也不该让进度倒退
        if (pct !== null) dlPercent = Math.max(dlPercent, Math.min(99, pct));
        packDone = 0;
        packTotal = 0;
      } else {
        const span = PACK_SPAN[raw];
        if (Number(p.total) > 0 && Number(p.done) >= 0) {
          packDone = Number(p.done);
          packTotal = Number(p.total);
        } else {
          // 当前子阶段没有细粒度计数（如写入 mpkg）：清掉上一阶段的 x/y，改按时间爬
          packDone = 0;
          packTotal = 0;
        }
        if (span) {
          if (packStage !== raw) { packStage = raw; stageAt = now; }
          const [from, to] = span;
          let v;
          if (packTotal > 0) {
            v = from + (to - from) * Math.min(1, packDone / packTotal);
          } else {
            // 没有细分计数：每 2 秒爬 1 个百分点，最多爬到区间末尾
            v = Math.min(to, from + ((now - stageAt) / 1000) * 0.5);
          }
          packPercent = Math.max(packPercent, v); // 子阶段之间只进不退
        }
      }

      // 阶段耗时：任务结束时能直接说「下载 8 s / 打包 25 s」，
      // 否则只看总时长永远分不清是网络慢还是 ffmpeg 慢（267 MB 条目就有过 34 s 里 25 s 在打包）
      const at = now;
      const prevAt = job.phaseAt;
      if (prevAt && job.phaseLast) {
        job.phaseMs = job.phaseMs || {};
        job.phaseMs[job.phaseLast] = (job.phaseMs[job.phaseLast] || 0) + (at - prevAt);
      }
      job.phaseAt = at;
      const phaseBefore = job.phaseLast;
      job.phaseLast = kind;
      // 阶段 CPU 分栏要单独记：一个 267 MB 的条目打包阶段就要烧十几秒，混进总 CPU
      // 算 ms/MB，「下载到底贵不贵」就永远看不出来。
      //
      // 但采样必须节流：nodeCpuMs()/cpuMark() 每次都是 readdir + 逐线程读 stat，
      // 30 条线程约 2 ms，一次回调打两回。进度回调是「每块一次」（36 MB/s ≈ 36 次/s），
      // 白送 4~5 ms/MB 的主线程开销 —— beta.13 诊断包里就是这么回事：
      // 同一屏里「收包拷贝 0.1 / 线程收发 0.2」，只有「进度 4.7」离谱，因为量的是自己。
      // 诊断只要 4 Hz 就够，账不会丢：差值一律从上次采样点累加，只是把采样点稀疏化。
      if (diag.verbose() && (phaseSwitch || now - cpuSampleAt >= CPU_SAMPLE_MS)) {
        // 阶段切换时，这次采样统计的是「刚刚结束的那一段」，别记到新阶段头上
        const billPhase = (phaseSwitch && phaseBefore) || kind;
        cpuSampleAt = now;
        try {
          const n = nodeCpuMs();
          const d = n - (job.phaseCpuAt || 0);
          job.phaseCpu = job.phaseCpu || {};
          if (d > 0) job.phaseCpu[billPhase] = (job.phaseCpu[billPhase] || 0) + d;
          job.phaseCpuAt = n;
        } catch { /* 拿不到就算了 */ }
        try {
          const b = cpuSince(job.phaseMark);
          job.phaseBill = job.phaseBill || {};
          const acc = job.phaseBill[billPhase] || (job.phaseBill[billPhase] = { main: 0, decode: 0, platform: 0, worker: 0 });
          acc.main += b.main; acc.decode += b.decode; acc.platform += b.platform; acc.worker += b.worker;
          job.phaseMark = cpuMark();
        } catch { job.phaseMark = null; }
        // 子进程（rust-tex / ffmpeg）的 CPU：打包段真正的开销全在这里，而且不计入本进程的账。
        // 用 cutime 而不是扫 /proc：rust-tex 是 execFileSync 启动的，同步阻塞期间这个回调
        // 压根不会跑，等它跑起来子进程已被回收 —— 那一栏以前永远是空的。
        // 口径提醒：cutime 是「进程级累计」，不按任务归属。MAX_CONCURRENT > 1 时多个并发
        // 任务会各自拿旧基线减同一份增量，子进程 CPU 会被重复记、还可能记到没烧它的任务头上，
        // 所以这一栏只作量级参考，不能按任务精确归因。
        try {
          const c = childCpuTotalMs();
          if (c != null && job.phaseChildAt != null) {
            const d = c - job.phaseChildAt;
            if (d > 0) {
              job.phaseChild = job.phaseChild || {};
              job.phaseChild[billPhase] = (job.phaseChild[billPhase] || 0) + d;
            }
          }
          if (c != null) job.phaseChildAt = c;
        } catch { /* 读不到就算了 */ }
      }

      const percent = kind === 'done' ? 100 : Math.round(kind === 'download' ? dlPercent : packPercent);
      const eta = kind === 'download' && speed > 1024 && dlTotal > dlBytes
        ? Math.round((dlTotal - dlBytes) / speed) : null;

      job.progress = {
        phase: raw || prev.phase,
        percent,
        detail: p.detail || prev.detail,
        bytes: dlBytes,
        total: dlTotal,
        speed: kind === 'download' ? Math.round(speed) : 0, // 打包阶段不再挂一个 0 B/s 的速度
        eta,
        dlPercent: Math.round(dlPercent),
        packPercent: Math.round(packPercent),
        packDone,
        packTotal,
        // 兼容性预检结果只在 inspect 阶段来一次，之前被整个丢掉，
        // 于是网页/安卓详情页在打包过程中永远看不到「会不会黑屏」
        compat: p.compat || prev.compat || null,
        updatedAt: now,
      };
      job.progressAt = now;
      notifySse(); // 有 SSE 订阅者时按 400ms 节流推进度，没有订阅者时什么都不做
      mstats.add('progress', tProg);   // 进度记账本身的 CPU（主线程账里的一项）
    };
  }

  function noLoginHint(err) {
    return /还没有登录/.test(err.message || '') ? '（先登录 Steam 再重试）' : '';
  }

  async function run(job) {
    const convertOnly = isConvertOnly(job);
    if (convertOnly) runningConvert++; else running++;
    job.workerActive = true;
    job.accountAbort = false;
    job.accountAbortReason = '';
    job.state = convertOnly ? 'packing' : 'downloading';
    job.startedAt = job.startedAt || Date.now();
    job.error = null;
    const cpu0 = process.cpuUsage();
    const cpuNode0 = nodeCpuMs();
    const cpuTaskMark = cpuMark();
    // 子进程 CPU 的基准值：必须在任务开始时取，否则第一次算出来的是「开机以来所有子进程」的总量
    job.phaseChildAt = childCpuTotalMs();
    // 计时走单调时钟：任务跨越系统校时/用户改时间时，「用时」不能被墙钟跳变污染
    const clock = require('./clock');
    const t0 = clock.nowMs();
    const onProgress = makeProgressTracker(job);
    try {
      const { result } = await runner(job, {
        onLog: (l) => pushLog(job, l),
        onProgress,
        isCancelled: () => !!job.cancelRequested || !!job.accountAbort,
        isPaused: () => !!job.paused,
        // 本机任务在清理源包前先把 done/result 落盘：清理阶段进程被杀也不会重启成缺源包的排队任务
        onResultReady: async (ready) => {
          if (!isLocalJob(job) || !ready) return;
          job.result = ready;
          job.state = 'done';
          job.finishedAt = Date.now();
          job.progress = Object.assign(defaultProgress(), {
            phase: 'done', percent: 100, detail: '完成',
            bytes: job.progress.total || 0, total: job.progress.total || 0,
            speed: 0, eta: 0, dlPercent: 100, packPercent: 100, updatedAt: Date.now(),
          });
          await persistNow();
        },
      });
      job.result = result;
      // 本机任务产出成品后会清理源包/解包目录（耗时阶段）；期间到达的取消请求按已完成处理，
      // 否则状态会变成 cancelled 但源包已删，用户重试只会得到「源包已不存在」。
      const localOutputReady = !!(isLocalJob(job) && result && result.outFile);
      if (job.accountAbort) {
        // 账号退出/切换时已经提前把界面状态标成可重试的失败；即使 runner 在断开瞬间恰好跑完，
        // 也不能把旧账号下出来的成品标成新账号的成功结果
        job.state = 'failed';
        job.error = job.accountAbortReason || ACCOUNT_ABORT_DEFAULT;
      } else if (job.cancelRequested && !localOutputReady) {
        job.state = 'cancelled';
        pushLog(job, '任务在阶段边界被取消（成品若已生成会保留）');
      } else {
        if (job.cancelRequested && localOutputReady) {
          pushLog(job, '取消请求在成品产出后到达，按已完成处理');
        }
        if (!isLocalJob(job) && result && result.outFile) {
          try { require('./outputinfo').forgetLocalOutput(result.outFile); } catch { /* ignore */ }
        }
        job.state = 'done';
        job.progress = Object.assign(defaultProgress(), {
          phase: 'done', percent: 100, detail: '完成',
          bytes: job.progress.total || 0, total: job.progress.total || 0,
          speed: 0, eta: 0, dlPercent: 100, packPercent: 100, updatedAt: Date.now(),
        });
      }
    } catch (e) {
      if (job.accountAbort) {
        job.state = 'failed';
        job.error = job.accountAbortReason || ACCOUNT_ABORT_DEFAULT;
      } else {
        job.error = e && e.message ? e.message : String(e);
        job.state = e && e.cancelled ? 'cancelled' : 'failed';
        pushLog(job, `✘ ${job.error}${noLoginHint({ message: job.error })}`);
      }
    } finally {
      job.workerActive = false;
      job.paused = false; // 无论完成/失败/取消都不该再把「已暂停」留在卡片上
      job.finishedAt = Date.now();
      // 小任务（< 64 MB）等不到周期窗口，任务收尾时把最后一段解码统计补打出来：
      // native 解密/sha1 分路、TLS 收包基准、线程取块引擎计数都靠这一屏留痕
      try { require('./chunkfetch').flushDecodeStats('任务结束'); } catch { /* 诊断失败不影响任务收尾 */ }
      if (convertOnly) runningConvert--; else running--;
      // 任务级开销：一个条目的总 CPU 到底花在哪一段，诊断包里能直接对比改前改后。
      // 正式版只留「用时」（排障要知道一个条目多久跑完），CPU 明细属于采样日志，仅在诊断模式打。
      try {
        const wallMs = clock.nowMs() - t0;
        // 收尾时把「最后一小段」也记进阶段账，否则总数永远比用时少一截
        if (job.phaseAt && job.phaseLast) {
          job.phaseMs = job.phaseMs || {};
          job.phaseMs[job.phaseLast] = (job.phaseMs[job.phaseLast] || 0) + Math.max(0, Date.now() - job.phaseAt);
          if (diag.verbose() && job.phaseChildAt != null) {
            try {
              const now = childCpuTotalMs();
              const c = now == null ? 0 : now - job.phaseChildAt;
              if (c > 0) {
                job.phaseChild = job.phaseChild || {};
                job.phaseChild[job.phaseLast] = (job.phaseChild[job.phaseLast] || 0) + c;
              }
            } catch { /* ignore */ }
            job.phaseChildAt = null;
          }
          if (diag.verbose() && job.phaseCpuAt) {
            job.phaseCpu = job.phaseCpu || {};
            try {
              const c = nodeCpuMs() - job.phaseCpuAt;
              if (c > 0) job.phaseCpu[job.phaseLast] = (job.phaseCpu[job.phaseLast] || 0) + c;
            } catch { /* ignore */ }
          }
          job.phaseAt = 0;
          job.phaseCpuAt = 0;
        }
        // 后台被系统冻结的那段不该算进「用时」：诊断包里出现过 267 MB 任务「用时 847 s」，
        // 而进程 CPU 只有 29.3 s——中间 13 分钟进程根本没被调度
        const frozenMs = require('./freeze').frozenBetween(t0, clock.nowMs());
        job.frozenMs = frozenMs;
        const stat = { wallMs, frozenMs, cpuMs: null, nodeMs: null, mb: 0, mbTotal: 0, bill: null };
        if (diag.verbose()) {
          const d = process.cpuUsage(cpu0);
          stat.cpuMs = (d.user + d.system) / 1000;
          try {
            stat.nodeMs = Math.max(0, nodeCpuMs() - cpuNode0);
            // 任务级账单：同一个任务从头到尾各栏线程烧了多少，不含并发重复记账
            stat.bill = cpuSince(cpuTaskMark);
          } catch { stat.nodeMs = null; stat.bill = null; }
          // 分母用实际下到的字节：取消/失败时分子分母都要是同一段活
          const p = job.progress || {};
          const done = Number(p.bytes) || 0;
          const total = Number(p.total) || 0;
          stat.mb = (done > 0 ? done : total) / 1048576;
          stat.mbTotal = total / 1048576;
        }
        console.log(jobSummaryLine(job, stat));
        // 失败任务的最后几行是「到底卡在哪」的唯一线索，诊断包里必须有；
        // 已经写进 node.log，导出时自然带上
        if (job.state === 'failed' && diag.verbose()) {
          for (const l of job.log.slice(-5)) {
            console.log(`    · ${String(l).replace(/\s+/g, ' ').trim().slice(0, 200)}`);
          }
        }
      } catch { /* 统计失败不影响收尾 */ }
      // 「移除」运行中任务时记录先隐藏，等这里真的停下来再从队列里彻底删掉，
      // 避免下载器还在写目录、记录却已经没了（同条目立刻重下会互相踩文件）
      if (job.hidden) {
        jobs.delete(job.id);
        purgeJobCache(job);
      }
      pruneHistory();
      persist();
      // 每个任务结束后顺手治理一次缓存/日志，但最多一小时一次（扫描目录别太勤）
      if (Date.now() - lastGcAt > 3600 * 1000) {
        lastGcAt = Date.now();
        setImmediate(() => {
          try {
            require('./cachegc')
              .run({ cacheDir: config.CACHE_DIR, logDir: config.LOG_DIR, logger })
              .catch((e) => logger(`⚠ 缓存治理失败: ${e && e.message}`));
          } catch { /* 治理失败不影响任务 */ }
        });
      }
      setImmediate(tick);
    }
  }

  function tick() {
    if (stopped) return;
    // 下载队列与转换队列分开调度：下载最多 maxConcurrent 条，转换队列单独限额（默认 1 条），
    // 下载中的条目不会占住转换槽位，转换中的条目也不会占住下载槽位。
    while (running < maxConcurrent || runningConvert < maxConvertConcurrent) {
      let next = null;
      if (runningConvert < maxConvertConcurrent) {
        next = [...jobs.values()]
          .filter((j) => j.state === 'queued' && !j.cancelRequested && isConvertOnly(j))
          .sort((a, b) => a.createdAt - b.createdAt)[0] || null;
      }
      if (!next && running < maxConcurrent) {
        next = [...jobs.values()]
          .filter((j) => j.state === 'queued' && !j.cancelRequested && !isConvertOnly(j))
          .sort((a, b) => a.createdAt - b.createdAt)[0] || null;
      }
      if (!next) return;
      const convert = isConvertOnly(next);
      next.progress = Object.assign(defaultProgress(), convert
        ? { phase: 'prepare', percent: 0, detail: next.fromLibrary ? '准备从下载库转换' : '准备解包转换' }
        : { phase: 'download', percent: 0, detail: '准备下载' });
      run(next); // 不 await：并发由各自 running 计数控制
    }
  }

  function normalizeTitle(raw, itemId) {
    const s = String(raw || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
    return s || `wallpaper_${itemId}`;
  }

  function normalizeReference(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    const s = String(raw).trim();
    if (!s) return null;
    let refsDir = path.resolve(config.ROOT, 'refs');
    try { refsDir = fs.realpathSync(refsDir); } catch { /* 目录不存在时按字面校验，打包阶段再报错 */ }
    let abs = path.resolve(config.ROOT, s);
    try { abs = fs.realpathSync(abs); } catch { /* 不存在时按字面校验 */ }
    const rel = path.relative(refsDir, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !abs.toLowerCase().endsWith('.mpkg')) {
      const err = new Error('参考包只允许使用 refs 目录下的 .mpkg 文件');
      err.statusCode = 400;
      throw err;
    }
    return abs;
  }

  /**
   * 本机导入的桌面 .pkg / 原格式 .zip：只接受 <CACHE_DIR>/local-import 根目录下的 .pkg/.zip 文件，
   * 防止任务接口被用来读取/解包任意本地文件。
   */
  function normalizeLocalPkg(raw, opts = {}) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string') {
      const err = new Error('localPkg 必须是字符串路径');
      err.statusCode = 400;
      throw err;
    }
    const baseDir = path.resolve(config.CACHE_DIR, 'local-import');
    let realDir = baseDir;
    try { realDir = fs.realpathSync(baseDir); } catch { /* 目录尚未创建时按字面校验 */ }
    let abs = path.resolve(raw);
    if (opts.mustExist !== false) {
      try { abs = fs.realpathSync(abs); } catch {
        const err = new Error('本机导入的文件不存在或已被清理，请重新导入');
        err.statusCode = 400;
        throw err;
      }
    }
    const rel = path.relative(realDir, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || !/\.(pkg|zip)$/i.test(abs)) {
      const err = new Error('本地导入文件只允许来自本机导入目录');
      err.statusCode = 400;
      throw err;
    }
    if (opts.mustExist !== false) {
      let st = null;
      try { st = fs.statSync(abs); } catch { /* 不存在按无效处理 */ }
      if (!st || !st.isFile() || st.size <= 0) {
        const err = new Error('本机导入的文件无效或为空');
        err.statusCode = 400;
        throw err;
      }
    }
    return abs;
  }

  /**
   * 本机导入的本地视频：只接受 <CACHE_DIR>/local-import 根目录下的视频文件（防止读取任意路径）。
   */
  function normalizeLocalVideo(raw, opts = {}) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string') {
      const err = new Error('localVideo 必须是字符串路径');
      err.statusCode = 400;
      throw err;
    }
    const baseDir = path.resolve(config.CACHE_DIR, 'local-import');
    let realDir = baseDir;
    try { realDir = fs.realpathSync(baseDir); } catch { /* 目录尚未创建时按字面校验 */ }
    let abs = path.resolve(raw);
    if (opts.mustExist !== false) {
      try { abs = fs.realpathSync(abs); } catch {
        const err = new Error('本机视频文件不存在或已被清理，请重新导入');
        err.statusCode = 400;
        throw err;
      }
    }
    const rel = path.relative(realDir, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || !LOCAL_VIDEO_EXT.has(path.extname(abs).toLowerCase())) {
      const err = new Error('本地视频只允许来自本机导入目录');
      err.statusCode = 400;
      throw err;
    }
    if (opts.mustExist !== false) {
      let st = null;
      try { st = fs.statSync(abs); } catch { /* 不存在按无效处理 */ }
      if (!st || !st.isFile() || st.size <= 0) {
        const err = new Error('本机视频文件无效或为空');
        err.statusCode = 400;
        throw err;
      }
    }
    return abs;
  }

  function add(req = {}) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) throw new Error('任务参数必须是对象');
    const input = /** @type {any} */ (req);
    const localPkg = normalizeLocalPkg(input.localPkg);
    const localVideo = localPkg ? null : normalizeLocalVideo(input.localVideo);
    if (localPkg && input.localVideo) throw new Error('同一条任务不能同时指定 pkg 和视频');
    const local = !!(localPkg || localVideo);
    const fromLibrary = !local && input.fromLibrary === true;
    if (!local && !input.id) throw new Error('缺少 id');
    // 这个值会拼成 downloads/js-<id>，必须纯数字（防 "../evil" 写到下载目录之外）；本机导入任务不需要工坊 ID
    const itemId = local ? '' : guard.assertItemId(input.id);
    if (!local && deletingItems.has(itemId)) {
      const err = new Error('该条目正在删除，请稍后再试');
      err.code = 'ITEM_BUSY';
      err.statusCode = 409;
      throw err;
    }
    if (fromLibrary && !require('./packjob').reusableDownloadDir(itemId)) {
      const err = new Error('下载库中没有该条目的完整原始资源，请重新下载');
      err.code = 'LIBRARY_MISSING';
      err.statusCode = 400;
      throw err;
    }
    const localSrc = localPkg || localVideo;
    const job = {
      id: `d${++seq}`,
      itemId,
      localPkg,
      localVideo,
      fromLibrary,
      title: normalizeTitle(input.title, local ? path.basename(localSrc, path.extname(localSrc)) : itemId),
      raw: local ? false : !!input.raw,
      mode: input.mode === 'web' ? 'web' : null,
      preset: typeof input.preset === 'string' && input.preset ? input.preset : 'high',
      videoPreset: typeof input.videoPreset === 'string' && input.videoPreset ? input.videoPreset : defaultVideoPreset(),
      preserveAudio: !!input.preserveAudio,
      videoMagic: typeof input.videoMagic === 'string' ? input.videoMagic : '0020',
      engine: local ? 'local' : (fromLibrary ? 'library' : (input.engine || null)),
      reference: local ? null : normalizeReference(input.reference),
      state: 'queued',
      progress: defaultProgress(),
      error: null,
      result: null,
      log: [local ? `已加入本机转换队列（并发上限 ${maxConvertConcurrent}）`
        : fromLibrary ? `已加入转换队列（下载库重转，并发上限 ${maxConvertConcurrent}）`
        : `已加入下载中心（并发上限 ${maxConcurrent}）`],
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      cancelRequested: false,
      paused: false,
      hidden: false,
      workerActive: false,
      accountAbort: false,
      accountAbortReason: '',
    };
    for (const k of JOB_PARAMS) if (job[k] === undefined) job[k] = input[k];
    // 同一个条目同时只允许一条任务：两条同时写 downloads/js-<id> 会互相截断文件、
    // 互相删目录（尤其是「移除运行中任务后马上重新下载」这种操作）；本机导入各自输出独立文件，不限同条目
    if (!local) {
      const busy = [...jobs.values()].find((j) => j.itemId === itemId && isItemBusy(j));
      if (busy) {
        const err = new Error(`该条目已有任务在跑（${busy.id}，${busy.hidden ? '正在停止' : busy.state}），请等它结束再下`);
        err.code = 'ITEM_BUSY';
        throw err;
      }
    }
    jobs.set(job.id, job);
    persistNow();
    setImmediate(tick);
    return job;
  }

  function get(id) {
    return jobs.get(String(id)) || null;
  }

  function list() {
    // 被「移除」的运行中任务是 hidden：立刻从界面/列表里消失，等它真停下来再从 Map 删
    return [...jobs.values()].filter((j) => !j.hidden).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 下载库条目删除：同步占位后再异步删目录，期间拒绝同条目任务启动，失败/完成后释放占位 */
  function removeLibraryItem(itemId) {
    const id = guard.assertItemId(itemId);
    const busy = [...jobs.values()].find((j) => j.itemId === id && isItemBusy(j));
    if (busy) {
      const err = new Error(`该条目正在下载或转换中（${busy.hidden ? '正在停止' : busy.state}），请等待任务结束后再删除`);
      err.code = 'ITEM_BUSY';
      err.statusCode = 409;
      throw err;
    }
    if (deletingItems.has(id)) {
      const err = new Error('该条目正在删除，请稍后再试');
      err.code = 'ITEM_BUSY';
      err.statusCode = 409;
      throw err;
    }
    deletingItems.add(id);
    return (async () => {
      try {
        const library = require('./library');
        return await library.removeItem(id);
      } finally {
        deletingItems.delete(id);
      }
    })();
  }

  function cancel(id) {
    const job = get(id);
    if (!job) return false;
    if (job.state === 'done' || job.state === 'failed' || job.state === 'cancelled') return false;
    job.cancelRequested = true;
    job.paused = false; // 暂停中的任务也要能被取消（否则分块循环还停在暂停等待里）
    if (job.state === 'queued') {
      job.state = 'cancelled';
      job.finishedAt = Date.now();
      job.progress = Object.assign(defaultProgress(), { phase: 'cancelled', detail: '已取消', dlPercent: job.progress.dlPercent || 0 });
      pushLog(job, '已取消（排队中）');
      persistNow();
    } else {
      pushLog(job, '已请求取消，将在当前阶段边界停止');
      persist();
    }
    return true;
  }

  function retry(id) {
    const job = get(id);
    if (!job) return null;
    if (job.state === 'queued' || job.state === 'downloading' || job.state === 'packing') return job;
    if (isItemBusy(job)) {
      // hidden 但还没停稳：runner 仍可能持有同一个下载目录，不能重排
      const err = new Error(`该任务正在停止（${job.id}），请等它结束后再重试`);
      err.code = 'ITEM_BUSY';
      throw err;
    }
    if (!isLocalJob(job) && deletingItems.has(String(job.itemId || ''))) {
      const err = new Error('下载库条目正在删除，不能重试该任务');
      err.code = 'ITEM_BUSY';
      err.statusCode = 409;
      throw err;
    }
    const busy = (!isLocalJob(job) && job.itemId)
      ? [...jobs.values()].find((j) => j !== job && j.itemId === job.itemId && isItemBusy(j))
      : null;
    if (busy) {
      const err = new Error(`该条目已有任务在跑（${busy.id}，${busy.hidden ? '正在停止' : busy.state}），请等它结束再重试`);
      err.code = 'ITEM_BUSY';
      throw err;
    }
    if (job.fromLibrary && !require('./packjob').reusableDownloadDir(job.itemId)) {
      const err = new Error('下载库中已没有该条目的原始资源，请重新下载');
      err.code = 'LIBRARY_MISSING';
      throw err;
    }
    job.state = 'queued';
    job.error = null;
    job.result = null;
    job.cancelRequested = false;
    job.accountAbort = false;
    job.accountAbortReason = '';
    job.paused = false; // 暂停中失败的任务重试时不能带着暂停标记，否则一进下载就卡住等「继续」
    job.startedAt = null;
    job.finishedAt = null;
    job.progress = defaultProgress();
    pushLog(job, `重新排队（第 ${job.attempts = (job.attempts || 0) + 1} 次重试）`);
    persistNow();
    setImmediate(tick);
    return job;
  }

  /**
   * 账号退出/切换：立即停止仍在下载或打包的任务并标为可重试的失败态。
   * queued 直接失败；downloading/packing 先把界面状态改成 failed（带原因与重试入口），
   * 同时置 accountAbort 让 runner / worker 在断连或阶段边界停下——workerActive 保持 true
   * 直到 run 的 finally 执行，避免旧 runner 还没退出时就重试写同一目录。
   */
  function abortForAccountChange(reason) {
    const msg = (typeof reason === 'string' ? reason.trim() : '').slice(0, 200) || ACCOUNT_ABORT_DEFAULT;
    let count = 0;
    const now = Date.now();
    for (const job of jobs.values()) {
      if (isLocalJob(job) || job.fromLibrary) continue; // 本机导入/下载库重转不依赖 Steam 账号，退出/换号不应打断
      if (job.state === 'queued') {
        job.state = 'failed';
        job.error = msg;
        job.cancelRequested = false;
        job.paused = false;
        job.finishedAt = now;
        job.progress = Object.assign(defaultProgress(), { phase: 'failed', percent: 0, detail: msg });
        pushLog(job, `✘ ${msg}`);
        count++;
      } else if (job.state === 'downloading' || job.state === 'packing') {
        job.accountAbort = true;
        job.accountAbortReason = msg;
        job.state = 'failed';
        job.error = msg;
        job.cancelRequested = false;
        job.paused = false;
        job.finishedAt = now;
        if (job.progress) {
          job.progress.speed = 0;
          job.progress.eta = null;
          job.progress.detail = msg;
        }
        pushLog(job, `✘ ${msg}`);
        count++;
      }
    }
    if (count) persistNow();
    return count;
  }

  /** 暂停：只对正在下载的任务有效；已下的分块和断点记录都保留 */
  function pause(id) {
    const job = get(id);
    if (!job) return false;
    if (job.state !== 'downloading' || job.cancelRequested || job.hidden) return false;
    // 暂停只对 steamjs 生效；历史记录里可能还有旧版 steamcmd 引擎的任务，那些不支持暂停
    if (job.engine && job.engine !== 'steamjs') return false;
    // 打包阶段是 CPU 活儿，没有可暂停的下载循环，按钮不该在这个阶段出现
    if (job.progress && job.progress.phase && job.progress.phase !== 'download') return false;
    if (job.paused) return true;
    job.paused = true;
    pushLog(job, '已暂停（已下的分块保留，点「继续」接着下）');
    persistNow();
    return true;
  }

  /** 继续：把暂停中的任务放回下载循环 */
  function resume(id) {
    const job = get(id);
    if (!job || !job.paused) return false;
    job.paused = false;
    pushLog(job, '继续下载');
    persistNow();
    return true;
  }

  /**
   * 任务卡片移除时清理下载缓存。缓存现在默认保留到「移除卡片」才删：
   * 同一条目换画质档位重打包时不重新下载。若还有同条目的活跃任务在跑，缓存先留着。
   */
  function purgeJobCache(job) {
    if (!job) return;
    if (isLocalJob(job)) {
      try {
        require('./packjob').clearLocalJobFiles(job).catch((e) => logger(`清理本机导入缓存失败: ${e.message}`));
      } catch (e) { /* 清理失败不影响移除记录 */ }
      return;
    }
    // 工坊条目的原始资源归「下载库」所有：移除任务记录不再删除下载缓存，
    // 这样之后还能在下载库里批量重转；删除下载库条目才真正清理缓存（见 /api/library/remove）。
  }

  /**
   * 从列表移除。
   * 已完成/失败/取消 → 直接删记录；
   * 排队中/下载中/打包中 → 发取消信号 + 标 hidden（立刻从列表消失），
   * 等 runner 真正退出后由 run() 的 finally 删掉记录。
   * 这样「移除」点一下卡片就没了，同时不会出现「记录已删、下载还在写目录」的竞态。
   */
  function forget(id) {
    const job = get(id);
    if (!job) return false;
    // workerActive 涵盖「账号切换后已标 failed、但旧 runner 还在收尾」的情况：
    // 这时也必须等 runner 真正退出再删记录/清缓存，否则会和新任务互踩目录
    const running = !!job.workerActive || job.state === 'downloading' || job.state === 'packing';
    if (running) {
      job.cancelRequested = true;
      job.paused = false;
      job.hidden = true;
      if (!['done', 'failed', 'cancelled'].includes(job.state)) {
        job.state = 'cancelled';
        job.finishedAt = Date.now();
      }
      job.log.push('已移除：任务正在停止，停止后自动清理记录');
      persistNow();
      return true;
    }
    if (!['done', 'failed', 'cancelled'].includes(job.state)) {
      job.cancelRequested = true;
      job.paused = false;
      job.state = 'cancelled';
      job.finishedAt = Date.now();
    }
    jobs.delete(job.id);
    purgeJobCache(job);
    persistNow();
    return true;
  }

  function view(j, { logs = false } = {}) {
    const base = {
      id: j.id, itemId: j.itemId, title: j.title, state: j.state,
      local: isLocalJob(j),
      localVideo: !!j.localVideo,
      fromLibrary: !!j.fromLibrary,
      convertOnly: isConvertOnly(j),
      raw: j.raw, preset: j.preset, videoPreset: j.videoPreset, preserveAudio: j.preserveAudio, videoMagic: j.videoMagic,
      progress: j.progress, error: j.error,
      errorInfo: j.error ? classifyError(j.error) : null, createdAt: j.createdAt,
      finishedAt: j.finishedAt, hasResult: !!j.result, paused: !!j.paused,
      outFile: j.result && j.result.outFile ? path.basename(j.result.outFile) : null,
      // 绝对路径只给本机网页/安卓外壳用：安卓要靠它拉起壁纸引擎导入，绕开 WebView 下载
      outPath: j.result && j.result.outFile ? j.result.outFile : null,
      size: j.result ? j.result.size : null,
      type: j.result ? j.result.type : null,
      rawDir: j.result && j.result.raw ? j.result.rawDir : null,
      result: j.result ? (j.result.raw ? { raw: true, files: (j.result.files || []).length } : (j.result.rawExport ? {
        type: j.result.type, size: j.result.size, rawExport: true, entries: j.result.entries,
        unpacked: j.result.unpacked, warnings: j.result.warnings,
        outPath: j.result.outFile || null,
        outFile: j.result.outFile ? path.basename(j.result.outFile) : null,
      } : {
        type: j.result.type, size: j.result.size, magic: j.result.magic,
        preset: j.result.preset, tex: j.result.tex, shader: j.result.shader, audio: j.result.audio,
        warnings: j.result.warnings, entryCount: j.result.entryCount, precheck: j.result.precheck || null,
        // 详情抽屉直接读 result.outPath 决定「保存 .mpkg」还是「导入壁纸引擎」
        outPath: j.result.outFile || null,
        outFile: j.result.outFile ? path.basename(j.result.outFile) : null,
      })) : null,
    };
    if (logs) base.log = j.log.slice(-120);
    return base;
  }

  function stop() {
    stopped = true;
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    notifySse();
    // 收尾必须落地：异步写在这里赌不到进程还活着（而且测试与退出流程都是同步 stop）
    try {
      writeJsonAtomic(file, snapshotState());
    } catch (e) {
      logger(`⚠ 队列写盘失败: ${e.message}`);
    }
  }

  load();
  const restored = [...jobs.values()].filter((j) => j.state === 'queued').length;
  if (restored) setImmediate(tick);

  return {
    maxConcurrent,
    add, get, list, cancel, retry, forget, pause, resume, abortForAccountChange, view, stop, persistNow,
    removeLibraryItem,
    subscribe, unsubscribe, snapshot,
    maxConvertConcurrent,
    stats: () => ({
      total: jobs.size, running, runningDownload: running, runningConvert,
      maxConvertConcurrent,
      queued: [...jobs.values()].filter((j) => j.state === 'queued').length,
      queuedConvert: [...jobs.values()].filter((j) => j.state === 'queued' && isConvertOnly(j)).length,
      // 真正在推进的工作：暂停中的任务不算，避免 Android 保活服务被暂停任务一直吊着耗电
      active: [...jobs.values()].filter((j) => !j.paused
        && (j.state === 'queued' || j.state === 'downloading' || j.state === 'packing')).length,
      done: [...jobs.values()].filter((j) => j.state === 'done').length,
      failed: [...jobs.values()].filter((j) => j.state === 'failed').length,
      restored,
    }),
    tick,
    _jobs: jobs, // 测试用（只读）
  };
}

// ---------------- HTTP ----------------

/** 下载中心的写接口只接受同源请求，避免任意网页跨站操控本机队列 */
function sameOriginRequest(req) {
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch {
      return false;
    }
  }
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return true;
}

/**
 * 给 hub 配一个 HTTP 服务。
 * @param {{hub?:ReturnType<typeof createHub>, port?:number, host?:string, mainPort?:number, onShutdown?:Function, logger?:Function}} opts
 */
function createServer({ hub, port = DEFAULT_PORT, host = '127.0.0.1', onShutdown, mainPort = 3090, logger = () => {} } = {}) {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const pn = u.pathname;
    try {
      // Host 白名单：下载中心只监听回环，rebinding 过来的请求 Host 是攻击者域名，这里直接拒
      const hc = guard.checkHost(req.headers.host);
      if (!hc.ok) return json(res, 403, { error: `拒绝请求：${hc.reason}` });
      // 本机共享口令：主服务启动时同步过来；桌面独立跑没有口令，行为不变。
      // ping 只回健康状态，不要求口令，避免主服务重启后误判 hub 已死而重复拉起。
      if (HUB_UI_TOKEN && pn !== '/api/hub/ping') {
        const got = String(req.headers['x-wempkg-ui'] || '').trim() || String(u.searchParams.get('token') || '');
        if (!safeEqual(got, HUB_UI_TOKEN)) {
          return json(res, 401, { error: '本机访问口令无效' });
        }
      }
      // 写请求必须是 application/json：text/plain 之类是「简单请求」，浏览器不预检
      if (!guard.jsonBodyOk(req)) return json(res, 415, { error: '写请求必须使用 application/json' });
      if (pn.startsWith('/api/') && !sameOriginRequest(req)) {
        return json(res, 403, { error: '拒绝跨站请求' });
      }
      // 主界面端口由主进程传入（安卓 RS 版用 3092，与主线 3090 错开）。
      // 下载中心页面靠它拼「返回主界面」和成品下载链接，不能在前端写死。
      if (pn === '/api/hub/info') {
        const addr = /** @type {import('net').AddressInfo} */ (server.address());
        return json(res, 200, {
          ok: true, mainPort,
          hubPort: (addr && addr.port) || portOf(port),
          version: PKG_VERSION,
        });
      }
      if (pn === '/api/hub/ping') {
        /** @type {Record<string, any>} */
        const payload = { ok: true, pid: process.pid, version: PKG_VERSION, maxConcurrent: hub.maxConcurrent, ...hub.stats() };
        const nonce = String(u.searchParams.get('nonce') || '').trim().slice(0, 128);
        if (nonce && HUB_UI_TOKEN) {
          payload.nonce = nonce;
          payload.proof = pingAuth.hubProof(HUB_UI_TOKEN, nonce);
        }
        return json(res, 200, payload);
      }
      if (pn === '/api/hub/account-abort') {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json(res, 405, { error: '账号切换清理接口只允许 POST' });
        }
        let body = {};
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) {
          return json(res, e.statusCode || 400, { error: e.statusCode === 413 ? '请求体过大' : `请求体不是合法 JSON：${e.message}` });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { error: '请求体必须是 JSON 对象' });
        }
        const input = /** @type {any} */ (body);
        const count = hub.abortForAccountChange(typeof input.reason === 'string' ? input.reason : '');
        // 桌面端下载中心是独立进程，主服务里的代次/共享连接重置管不到这里：
        // 必须在本进程也让旧 Steam 连接（含 refreshToken 回调）失效并作废旧社区站 cookie。
        try { require('./steamjs').invalidateAccount(); } catch { /* ignore */ }
        try { require('./webcookie').clear(); } catch { /* ignore */ }
        // 播放会话可能持有旧账号的共享连接/句柄：一并关掉（不动磁盘缓存）
        let playClosed = 0;
        try { playClosed = await videoplayMod().closeAllSessions(); } catch { /* ignore */ }
        // 清掉本进程缓存的下载/播放共享连接，避免新账号任务复用旧账号连接
        try { require('./packjob').resetSharedClient(); } catch { /* ignore */ }
        return json(res, 200, { ok: true, count, playClosed });
      }
      if (pn === '/api/hub/library-remove') {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json(res, 405, { error: '删除下载库条目只允许 POST' });
        }
        let body = {};
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) {
          return json(res, e.statusCode || 400, { error: e.statusCode === 413 ? '请求体过大' : `请求体不是合法 JSON：${e.message}` });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { error: '请求体必须是 JSON 对象' });
        }
        const input = /** @type {any} */ (body);
        let id;
        try { id = guard.assertItemId(input.itemId != null ? input.itemId : input.id); } catch (e) {
          return json(res, 400, { error: e.message });
        }
        try {
          const gone = await hub.removeLibraryItem(id);
          return json(res, 200, gone);
        } catch (e) {
          const code = e && (e.statusCode || (e.code === 'ITEM_BUSY' ? 409 : 0));
          return json(res, code || 500, { error: e && e.message ? e.message : '删除下载库条目失败' });
        }
      }
      if (pn === '/api/hub/jobs' && req.method === 'GET') {
        const st = hub.stats();
        return json(res, 200, {
          maxConcurrent: hub.maxConcurrent, running: st.running,
          maxConvertConcurrent: hub.maxConvertConcurrent, runningConvert: st.runningConvert,
          jobs: hub.list().map((j) => hub.view(j, { logs: true })),
        });
      }
      if (pn === '/api/hub/events' && req.method === 'GET') {
        // SSE：任务列表/进度变化主动推给页面，代替 1s 轮询
        req.socket.setTimeout(0);
        if (req.socket.setNoDelay) req.socket.setNoDelay(true);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write('retry: 2000\n\n');
        hub.subscribe(res);
        const hb = setInterval(() => {
          try { if (!res.writableEnded) res.write(': ping\n\n'); } catch { /* 连接已断，close 回调会清理 */ }
        }, 15000);
        if (hb.unref) hb.unref();
        const cleanup = () => {
          clearInterval(hb);
          hub.unsubscribe(res);
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }
      if (pn === '/api/hub/jobs' && req.method === 'POST') {
        let body;
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) {
          return json(res, e.statusCode || 400, { error: e.statusCode === 413 ? '请求体过大' : `请求体不是合法 JSON：${e.message}` });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { error: '请求体必须是 JSON 对象' });
        }
        try {
          const job = hub.add(body);
          return json(res, 200, { jobId: job.id });
        } catch (e) {
          return json(res, e && e.code === 'ITEM_BUSY' ? 409 : 400, { error: e.message });
        }
      }
      if (pn.startsWith('/api/hub/jobs/')) {
        const parts = pn.split('/').filter(Boolean); // api hub jobs <id> [action]
        const id = parts[3];
        const action = parts[4];
        if (!guard.isValidJobId(id)) return json(res, 400, { error: '任务 id 不合法' });
        if (action && !guard.isValidJobAction(action)) return json(res, 400, { error: '不支持的任务动作' });
        if (action) {
          if (req.method !== 'POST') {
            res.setHeader('Allow', 'POST');
            return json(res, 405, { error: '任务动作只允许 POST' });
          }
        } else if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          return json(res, 405, { error: '查询任务只允许 GET/HEAD' });
        }
        if (action === 'cancel' && req.method === 'POST') {
          const ok = hub.cancel(id);
          return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: '任务不存在或已结束' });
        }
        if (action === 'retry' && req.method === 'POST') {
          try {
            const job = hub.retry(id);
            return json(res, job ? 200 : 404, job ? { ok: true, jobId: job.id } : { error: '任务不存在' });
          } catch (e) {
            return json(res, e && e.code === 'ITEM_BUSY' ? 409 : 500, { error: e.message });
          }
        }
        if (action === 'pause' && req.method === 'POST') {
          const ok = hub.pause(id);
          return json(res, ok ? 200 : 409, ok ? { ok: true } : { error: '只有正在下载的任务可以暂停' });
        }
        if (action === 'resume' && req.method === 'POST') {
          const ok = hub.resume(id);
          return json(res, ok ? 200 : 409, ok ? { ok: true } : { error: '任务不在暂停状态' });
        }
        if (action === 'forget' && req.method === 'POST') {
          const ok = hub.forget(id);
          return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: '任务不存在（可能已被清除）' });
        }
        const job = hub.get(id);
        if (!job) return json(res, 404, { error: '任务不存在' });
        return json(res, 200, hub.view(job, { logs: true }));
      }
      if (pn.startsWith('/api/hub/file/')) {
        const id = pn.split('/')[4];
        if (!guard.isValidJobId(id)) { res.writeHead(400); return res.end('Bad job id'); }
        const job = hub.get(id);
        if (!job || !job.result || !job.result.outFile) { res.writeHead(404); return res.end('Not Found'); }
        return sendFile(req, res, job.result.outFile);
      }
      // 视频壁纸预览：直接抽 manifest 里的 mp4，按 Range 边下边播。
      // 必须跑在下载中心这条共享 Steam 连接上：播放与下载不会各自开一条会话
      // （Steam 不允许同一 refresh token 同时开两条 CM 会话）。
      if (pn === '/api/hub/play/meta' && req.method === 'GET') {
        let id;
        try { id = guard.assertItemId(u.searchParams.get('id')); } catch (e) { return json(res, 400, { error: e.message }); }
        const vp = videoplayMod();
        try {
          const s = await vp.openSession(id);
          return json(res, 200, vp.metaOf(s));
        } catch (e) {
          return json(res, e.needLogin ? 401 : 502, { error: e.message, needLogin: !!e.needLogin });
        }
      }
      if (pn === '/api/hub/play/video' && (req.method === 'GET' || req.method === 'HEAD')) {
        let id;
        try { id = guard.assertItemId(u.searchParams.get('id')); } catch (e) { return json(res, 400, { error: e.message }); }
        const vp = videoplayMod();
        try {
          return await vp.serveMedia(id, req, res);
        } catch (e) {
          if (!res.headersSent) {
            res.writeHead(e.needLogin ? 401 : 502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end(JSON.stringify({ error: e.message, needLogin: !!e.needLogin }));
          }
          try { res.destroy(); } catch { /* ignore */ }
          return;
        }
      }
      // 播放器报错后来问「能不能重排一份索引在头的副本」：先催满缓存，再本地重排
      if (pn === '/api/hub/play/faststart' && req.method === 'GET') {
        let id;
        try { id = guard.assertItemId(u.searchParams.get('id')); } catch (e) { return json(res, 400, { error: e.message }); }
        const vp = videoplayMod();
        try {
          return json(res, 200, await vp.ensureFaststart(id, !!u.searchParams.get('force')));
        } catch (e) {
          return json(res, e.needLogin ? 401 : 502, { error: e.message, needLogin: !!e.needLogin });
        }
      }
      // 音频兜底：视频音轨平台解不了时，原生播放器来这里取「只含音轨」的 AAC；
      // 用内置 ffmpeg 抽（视频还没缓存完就先回 202，客户端过几秒再来）。
      if (pn === '/api/hub/play/audio' && (req.method === 'GET' || req.method === 'HEAD')) {
        let id;
        try { id = guard.assertItemId(u.searchParams.get('id')); } catch (e) { return json(res, 400, { error: e.message }); }
        const vp = videoplayMod();
        try {
          return await vp.serveAudioFallback(id, req, res);
        } catch (e) {
          if (!res.headersSent) {
            res.writeHead(e.needLogin ? 401 : 502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end(JSON.stringify({ error: e.message, needLogin: !!e.needLogin }));
          }
          try { res.destroy(); } catch { /* ignore */ }
          return;
        }
      }
      // 关掉播放页：停掉后台补块（省流量），会话静置后由 sweep 回收
      if (pn === '/api/hub/play/close' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) {
          return json(res, e.statusCode || 400, { error: e.statusCode === 413 ? '请求体过大' : `请求体不是合法 JSON：${e.message}` });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { error: '请求体必须是 JSON 对象' });
        }
        const input = /** @type {any} */ (body);
        const vp = videoplayMod();
        try {
          const id = guard.assertItemId(input.id);
          const ok = vp.pauseSession(id);
          return json(res, 200, { ok: true, id, paused: ok });
        } catch (e) {
          return json(res, 400, { error: e.message });
        }
      }
      // 播放缓存管理：列一下占了多大、清单个 / 清全部
      if (pn === '/api/hub/play/cache' && req.method === 'GET') {
        const vp = videoplayMod();
        try { return json(res, 200, vp.cacheList()); } catch (e) {
          return json(res, 500, { error: e.message });
        }
      }
      if (pn === '/api/hub/play/cache' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) {
          return json(res, e.statusCode || 400, { error: e.statusCode === 413 ? '请求体过大' : `请求体不是合法 JSON：${e.message}` });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { error: '请求体必须是 JSON 对象' });
        }
        const input = /** @type {any} */ (body);
        const vp = videoplayMod();
        try {
          const all = input.all === true;
          const id = all ? undefined : guard.assertItemId(input.id);
          await vp.clearCache(id);
          return json(res, 200, { ok: true, cleared: all ? 'all' : id });
        } catch (e) {
          return json(res, 400, { error: e.message });
        }
      }
      if (pn === '/api/hub/cdn' && req.method === 'GET') {
        const cdn = cdnMod();
        const cached = cdn.loadCached();
        return json(res, 200, {
          ok: true,
          testedAt: cached ? cached.testedAt : 0,
          geo: cached ? cached.geo : null,
          servers: cached ? cached.servers : [],
        });
      }
      // 复用下载中心这条 CM 连接测速，避免同一 refresh token 同时开两条会话
      if (pn === '/api/hub/cdn/test' && req.method === 'POST') {
        const cdn = cdnMod();
        const packjob = require('./packjob');
        const client = await packjob.getSharedClient(() => {});
        try {
          const data = await cdn.testRanking(client, { onLog: () => {} });
          return json(res, 200, { ok: true, testedAt: data.testedAt, network: data.network, geo: data.geo, servers: data.servers });
        } finally {
          cdn.releaseIdleSockets();
        }
      }
      if (pn === '/api/hub/outputs') {
        ensureDirs();
        const files = [];
        for (const f of await fs.promises.readdir(config.OUTPUT_DIR, { withFileTypes: true })) {
          if (!f.isFile() || !f.name.toLowerCase().endsWith('.mpkg')) continue;
          try {
            const st = await fs.promises.stat(path.join(config.OUTPUT_DIR, f.name));
            files.push({ name: f.name, size: st.size, mtime: st.mtimeMs });
          } catch { /* 读取瞬间被删，跳过 */ }
        }
        files.sort((a, b) => b.mtime - a.mtime);
        return json(res, 200, { dir: config.OUTPUT_DIR, files });
      }
      if (pn === '/api/hub/shutdown' && req.method === 'POST') {
        json(res, 200, { ok: true });
        setTimeout(() => { try { hub.stop(); } catch { /* ignore */ } if (onShutdown) onShutdown(); }, 50);
        return;
      }
      if (pn.startsWith('/api/')) return json(res, 404, { error: 'Not Found' });
      // 3.2 起下载中心页面（public/downloads*）下线，界面在 Compose 里；这里只留 /api/*\r
      return json(res, 404, { error: 'web 界面已移除（3.2 起），只提供 /api/*' });
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  });
  // 监听失败（多是最常见的 EADDRINUSE：上一进程的 hub 还占着 3093）时别让整条 Node 挂掉，
  // 'error' 没有监听者会变成未捕获异常；同时通过 server.ready 把失败明确交给 ensureHub。
  let readySettled = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // 调用方不 await server.ready 时不能产生 unhandledRejection
  ready.catch(() => {});
  /** @type {any} */ (server).ready = ready;
  // 「已启动」必须等 listening 事件：listen() 是异步的，提前打印会在 EADDRINUSE 时
  // 出现「已启动」和「监听失败」两条自相矛盾的日志
  server.on('listening', () => {
    if (!readySettled) { readySettled = true; resolveReady(server); }
    const addr = /** @type {import('net').AddressInfo} */ (server.address());
    logger(`下载中心已在应用进程内启动: ${hubUrl(addr && addr.port ? addr.port : port)}`);
  });
  server.on('error', (e) => {
    if (!readySettled) { readySettled = true; rejectReady(e); }
    console.error('[dlhub] 下载中心监听失败:', (e && e.code) || (e && e.message) || e);
  });
  server.listen(port, host);
  return server;
}

// ---------------- 主服务侧：按需拉起 ----------------

function portOf(port) {
  return Number(port) || DEFAULT_PORT;
}

function hubUrl(port) {
  return `http://127.0.0.1:${portOf(port)}`;
}

/** 问一次 hub 是否活着（3 秒超时；配置了口令时必须通过域分离的 challenge-response 验证归属） */
function pingHub(port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const nonce = HUB_UI_TOKEN ? crypto.randomBytes(16).toString('hex') : '';
    const pathname = nonce ? `/api/hub/ping?nonce=${nonce}` : '/api/hub/ping';
    const req = http.get({ host: '127.0.0.1', port: portOf(port), path: pathname, timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          if (!(res.statusCode === 200 && j && j.ok)) return resolve(null);
          if (nonce) {
            if (j.nonce !== nonce || !pingAuth.hubVerify(HUB_UI_TOKEN, nonce, j.proof)) return resolve(null);
          }
          resolve(j);
        } catch { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/** 转发一个 JSON 请求到 hub，返回 {status, body} */
function hubJson(port, method, pathname, body, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port: portOf(port), path: pathname, method,
      headers: Object.assign(
        payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
        uiHeaders()
      ),
      timeout: timeoutMs,
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
        catch { resolve({ status: res.statusCode, body: { error: text.slice(0, 200) } }); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('下载中心响应超时')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}


/**
 * 确保 hub 在跑：安卓端必须进程内起服务（手机上不能多进程）。
 * 并发首请求共享同一次拉起流程，避免重复建服务抢端口。
 * @returns {Promise<{port:number,url:string,embedded:boolean}>}
 */
let hubEnsure = null;

async function ensureHub({ port = DEFAULT_PORT, logger = (/** @type {string} */ _m) => {}, mainPort = 3090 } = {}) {
  const p = portOf(port);
  const key = String(p);
  if (hubEnsure && hubEnsure.key === key) return hubEnsure.promise;
  const promise = (async () => {
  const alive = await pingHub(p);
  if (alive) {
    // 上一个进程还没退干净（装更新后短暂重叠）时会走到这里：没有这行日志，
    // 诊断包里就只剩「这次启动没有下载中心」，看起来像启动失败
    logger(`下载中心已在运行，直接复用: ${hubUrl(p)}（pid=${alive.pid ?? '?'}）`);
    return { port: p, url: hubUrl(p), embedded: !!alive.embedded };
  }

  const hub = createHub({ logger });
  // 成功日志挂在 server 的 listening 事件里打（见 createServer），这里不再先打一行
  const server = createServer({ hub, port: p, onShutdown: () => process.exit(0), mainPort, logger });
  try {
    await /** @type {any} */ (server).ready;
  } catch (e) {
    try { hub.stop(); } catch { /* ignore */ }
    // 可能是并发抢端口：只有通过口令校验的真实 hub 才能复用，否则明确报错
    const alive = await pingHub(p);
    if (alive) {
      logger(`下载中心已在运行，直接复用: ${hubUrl(p)}（pid=${alive.pid ?? '?'}）`);
      return { port: p, url: hubUrl(p), embedded: !!alive.embedded };
    }
    const err = new Error(`下载中心启动失败：${(e && e.code) || (e && e.message) || e}`);
    if (e && e.code) /** @type {any} */ (err).code = e.code;
    throw err;
  }
  return { port: p, url: hubUrl(p), embedded: true };
  })();
  hubEnsure = { key, promise };
  try {
    return await promise;
  } finally {
    if (hubEnsure && hubEnsure.promise === promise) hubEnsure = null;
  }
}

module.exports = {
  DEFAULT_PORT,
  jobSummaryLine,
  visibleSignature,
  createHub, createServer, ensureHub, pingHub, hubJson, setUiToken,
};
