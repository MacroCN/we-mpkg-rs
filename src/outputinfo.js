'use strict';
/**
 * 成品库条目的关联信息：类型（视频/场景/网页/原格式等）与来源工坊条目 ID。
 *
 * 来源优先级：
 *   1. 下载中心状态文件里该成品对应的任务结果（最准，能区分 web 的 _raw.zip 离线网页包）；
 *   2. 成品文件名（pack/rawexport/webexport 都按 <标题>_<id>[_raw|_web][ (n)].<ext> 命名）；
 *   3. 文件内容：mpkg 读 project.json 的 type，zip 看是否带离线网页标记。
 *
 * 检测结果按 路径+大小+mtime 缓存，避免成品库每次刷新都去解容器目录。
 */
const fs = require('fs');
const path = require('path');
const configMod = require('./config');
const rusttex = require('./rusttex');
const pkgformat = require('./pkgformat');
const compat = require('./compat');

const { config } = configMod;

const TYPE_SET = new Set(['video', 'scene', 'web', 'raw', 'application', 'preset', 'unknown']);
// 与 mpkgtool 的 project.json 解析上限保持一致：超大工程文件不要整块读进成品库列表
const PROJECT_MAX_BYTES = 4 * 1024 * 1024;
const cache = new Map();
const pending = new Map();

// ---- 类型识别结果磁盘缓存 ----
// 进程内 cache 在 Android 上随 Node 冷启动频繁清空（诊断包一天几十次 boot），
// 每次重启后第一次进成品库都要为「任务记录里没有」的文件 spawn rust-tex 子进程。
// 把识别结果按「文件名 + size + mtime」落盘，冷启动后直接命中，跳过子进程。
const TYPE_CACHE_MAX = 500;
const typeCacheFile = () => path.join(config.CACHE_DIR, 'output-types-cache.json');
let diskCache = null;          // { name: { type, size, mtimeMs, at } }
let diskCacheDirty = false;
let diskFlushTimer = null;

function loadDiskTypeCache() {
  if (diskCache !== null) return diskCache;
  try {
    const obj = JSON.parse(fs.readFileSync(typeCacheFile(), 'utf8'));
    diskCache = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch { diskCache = {}; }
  return diskCache;
}

function trimDiskTypeCache() {
  const keys = Object.keys(diskCache);
  if (keys.length <= TYPE_CACHE_MAX) return;
  const keep = keys
    .map((k) => [k, diskCache[k]])
    .sort((a, b) => (Number(b[1] && b[1].at) || 0) - (Number(a[1] && a[1].at) || 0))
    .slice(0, TYPE_CACHE_MAX)
    .map((e) => e[0]);
  const keepSet = new Set(keep);
  for (const k of keys) if (!keepSet.has(k)) delete diskCache[k];
}

function flushDiskTypeCache() {
  if (!diskCacheDirty || diskCache === null) return;
  diskCacheDirty = false;
  try {
    fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    const tmp = `${typeCacheFile()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(diskCache));
    fs.renameSync(tmp, typeCacheFile());
  } catch { /* 写失败只影响下次冷启动的识别速度，不影响正确性 */ }
}

function scheduleDiskTypeFlush() {
  if (diskFlushTimer) return;
  // 一次下拉刷新可能连着识别好几个，合并写盘
  diskFlushTimer = setTimeout(() => {
    diskFlushTimer = null;
    flushDiskTypeCache();
  }, 800);
}
// 成品库里一次可能有很多个「任务记录里没有」的 mpkg；并发起一堆 rust-tex
// 子进程反而抢 CPU，限 2 路即可，既快又不会把手机拖慢。
const INFER_MAX_CONCURRENCY = 2;
let inferActive = 0;
/** @type {Array<() => void>} */
const inferWaiters = [];

async function withInferSlot(fn) {
  if (inferActive >= INFER_MAX_CONCURRENCY) {
    // 槽位满时排队：被唤醒的请求直接继承释放者的槽位，这里不递增 inferActive，
    // 释放方也不递减，避免「一减一加」之间的空窗被新请求插队导致并发超上限。
    await new Promise((resolve) => inferWaiters.push(resolve));
  } else {
    inferActive++;
  }
  try {
    return await fn();
  } finally {
    const next = inferWaiters.shift();
    if (next) {
      // 直接交接槽位给下一个等待者：inferActive 不变。
      next();
    } else {
      inferActive--;
    }
  }
}

function normalizeType(raw) {
  const t = String(raw || '').trim().toLowerCase();
  if (t === 'app' || t === 'application') return 'application';
  if (t === 'preset') return 'preset';
  if (t === 'video') return 'video';
  if (t === 'scene') return 'scene';
  if (t === 'web') return 'web';
  if (t === 'raw' || t === 'original') return 'raw';
  return 'unknown';
}

/**
 * 从成品文件名解析工坊条目 ID 和命名里的类型提示。
 * 兼容重名时系统追加的 " (2)"、「_raw」、「_web」。
 */
function parseOutputName(name) {
  const raw = path.basename(String(name || ''));
  const ext = path.extname(raw).toLowerCase();
  let stem = raw.slice(0, raw.length - ext.length);
  stem = stem.replace(/\s+\(\d+\)$/, '');
  const m = /_(\d{1,20})(?:_(raw|web))?$/i.exec(stem);
  if (!m) return { itemId: '', hint: '' };
  const hint = m[2] ? m[2].toLowerCase() : '';
  return { itemId: m[1], hint };
}

function localOutputsFile() {
  return path.join(config.CACHE_DIR, 'local-outputs.json');
}

function readLocalOutputs() {
  try {
    const obj = JSON.parse(fs.readFileSync(localOutputsFile(), 'utf8'));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch { return {}; }
}

function writeLocalOutputs(meta) {
  fs.mkdirSync(config.CACHE_DIR, { recursive: true });
  const tmp = `${localOutputsFile()}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(meta));
  fs.renameSync(tmp, localOutputsFile());
}

/** 记录本机导入产出的成品，供任务历史被淘汰后仍能识别为「本机」而不是工坊 ID */
function recordLocalOutput(outFile, type) {
  const name = path.basename(String(outFile || ''));
  if (!name) return;
  try {
    const meta = readLocalOutputs();
    const nt = normalizeType(type);
    meta[name] = { at: Date.now(), type: nt !== 'unknown' && TYPE_SET.has(nt) ? nt : '' };
    const entries = Object.entries(meta)
      .filter(([, v]) => v && typeof v === 'object')
      .sort((a, b) => (Number(b[1].at) || 0) - (Number(a[1].at) || 0))
      .slice(0, 300);
    writeLocalOutputs(Object.fromEntries(entries));
  } catch { /* 记录失败只影响历史淘汰后的来源提示，不影响成品本身 */ }
}

function forgetLocalOutput(outFile) {
  const name = path.basename(String(outFile || ''));
  if (!name) return;
  try {
    const meta = readLocalOutputs();
    if (!Object.prototype.hasOwnProperty.call(meta, name)) return;
    delete meta[name];
    writeLocalOutputs(meta);
  } catch { /* ignore */ }
}

/** 读取下载中心落盘的任务结果（以及本机成品元数据），按成品文件名建立映射。 */
function loadJobOutputMap() {
  const map = new Map();
  try {
    const file = path.join(config.CACHE_DIR, 'dlhub-state.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    const jobs = Array.isArray(state && state.jobs) ? state.jobs : [];
    for (const job of jobs) {
      const r = job && job.result;
      const out = r && r.outFile ? path.basename(String(r.outFile)) : '';
      if (!out) continue;
      let type = 'unknown';
      if (r.webExport) type = 'web';
      else if (r.rawExport) type = 'raw';
      else type = normalizeType(r.type);
      map.set(out, { type, itemId: job.itemId ? String(job.itemId) : '', local: !!job.localPkg || !job.itemId });
    }
  } catch { /* 状态文件不存在/还在写就回退文件名和内容检测 */ }
  // 历史任务被淘汰后仍能从本机成品元数据确认来源，避免把文件名里的 _<数字> 当成工坊 ID
  for (const [name, meta] of Object.entries(readLocalOutputs())) {
    if (map.has(name)) continue;
    if (!meta || typeof meta !== 'object') continue;
    const type = normalizeType(meta.type);
    map.set(name, { type: type !== 'unknown' && TYPE_SET.has(type) ? type : '', itemId: '', local: true });
  }
  return map;
}

/** stat 字段名在两个调用方间不一致（listOutputFiles 给 mtime，fs.stat 给 mtimeMs），统一取毫秒 */
function mtimeKey(st) {
  const v = st && (st.mtimeMs != null ? st.mtimeMs : st.mtime);
  return Math.floor(Number(v) || 0);
}

function safeStatKey(full, st) {
  return `${full}\0${st.size}\0${mtimeKey(st)}`;
}

/**
 * 从 mpkg 容器里的 project.json 判断类型；没有 project.json 时看容器条目兜底。
 * 必须走异步 CLI：这个函数在 /api/outputs 的主线程请求路径上，execFileSync 会把
 * 事件循环整段卡住（诊断包实测一次成品刷新把事件循环堵了 1.9 s）。
 */
async function detectMpkgType(full) {
  try {
    const pkg = await rusttex.pkgListAsync(full);
    const entries = pkg && Array.isArray(pkg.entries) ? pkg.entries : [];
    const idx = entries.findIndex((e) => pkgformat.normalizeEntryPath(e.path) === 'project.json');
    if (idx >= 0) {
      const entry = entries[idx];
      const declaredLen = Number(entry && entry.length);
      if (Number.isFinite(declaredLen) && declaredLen > PROJECT_MAX_BYTES) {
        // 超大 project.json 不读：inspectMpkg 也只把它记成 warning，成品库列表不能因此整块载入
      } else {
        try {
          const project = JSON.parse((await rusttex.pkgReadAsync(full, idx)).toString('utf8').replace(/^\uFEFF/, ''));
          if (compat.desktopPayloadOf(project)) return 'application';
          const declared = normalizeType(project && project.type);
          if (declared !== 'unknown') return declared;
        } catch { /* project.json 坏了就继续看条目 */ }
      }
    }
    const names = entries.map((e) => pkgformat.normalizeEntryPath(e.path).toLowerCase());
    if (names.some((n) => /\.(mp4|webm|mkv)$/.test(n))) return 'video';
    if (names.some((n) => /(^|\/)index\.html?$/.test(n) || /\.html?$/.test(n))) return 'web';
    if (names.some((n) => /(^|\/)scene\.json$/.test(n)) || names.some((n) => /\.tex$/.test(n))) return 'scene';
  } catch { /* 损坏/非常规容器不阻塞成品库 */ }
  return 'unknown';
}

async function readExact(fh, buf, offset, length, position) {
  let done = 0;
  while (done < length) {
    const r = await fh.read(buf, offset + done, length - done, position + done);
    if (!r || !r.bytesRead) break;
    done += r.bytesRead;
  }
  return done;
}

/**
 * 只读 zip 的中央目录，列出条目名（不解压数据）。
 * 我们的 zip 写入器不支持 ZIP64，标准 EOCD + 中央目录足够。
 */
async function listZipNames(full) {
  let fh;
  try {
    fh = await fs.promises.open(full, 'r');
    const st = await fh.stat();
    const tailLen = Math.min(st.size, 66560);
    const tail = Buffer.alloc(tailLen);
    if (await readExact(fh, tail, 0, tailLen, st.size - tailLen) !== tailLen) return [];
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return [];
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (!cdSize || !Number.isFinite(cdOffset) || cdSize > 64 * 1024 * 1024) return [];
    if (cdOffset + cdSize > st.size) return [];
    const cd = Buffer.alloc(cdSize);
    if (await readExact(fh, cd, 0, cdSize, cdOffset) !== cdSize) return [];
    const names = [];
    let pos = 0;
    while (pos + 46 <= cd.length && cd.readUInt32LE(pos) === 0x02014b50) {
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const endName = pos + 46 + nameLen;
      if (endName > cd.length) break;
      names.push(cd.toString('utf8', pos + 46, endName).replace(/\\/g, '/'));
      pos = endName + extraLen + commentLen;
    }
    return names;
  } catch {
    return [];
  } finally {
    if (fh) { try { await fh.close(); } catch { /* ignore */ } }
  }
}

async function detectZipType(full, name) {
  const names = await listZipNames(full);
  const lower = names.map((n) => n.toLowerCase());
  const root = new Set(lower.filter((n) => !n.includes('/')));
  // 离线网页包（含 web 类型走「下载原始资源」生成的 _raw.zip）会带这几个根文件
  if (root.has('manifest.webmanifest') && (root.has('sw.js') || root.has('we-touch.js') || root.has('we-pwa.js'))) return 'web';
  if (root.has('sw.js') && root.has('we-pwa.js')) return 'web';
  if (lower.some((n) => /(^|\/)index\.html?$/.test(n))) return 'web';
  if (/_web\.zip$/i.test(name)) return 'web';
  return 'raw';
}

async function inferOutputInfo(full, name, st) {
  const key = safeStatKey(full, st);
  const hit = cache.get(key);
  if (hit) return hit;
  const inflight = pending.get(key);
  if (inflight) return inflight;

  // 磁盘缓存命中（跨 Node 冷启动复用，避免每次都 spawn rust-tex）
  const dc = loadDiskTypeCache();
  const rec = dc[name];
  if (rec && rec.size === st.size && Math.floor(Number(rec.mtimeMs) || 0) === mtimeKey(st)) {
    const t = TYPE_SET.has(rec.type) ? rec.type : 'unknown';
    const info = { type: t };
    cache.set(key, info);
    return info;
  }

  const job = (async () => {
    const ext = path.extname(name).toLowerCase();
    const type = await withInferSlot(async () => {
      if (ext === '.mpkg') return detectMpkgType(full);
      if (ext === '.zip') return detectZipType(full, name);
      return 'unknown';
    });
    if (cache.size > 500) cache.clear();
    const info = { type: TYPE_SET.has(type) ? type : 'unknown' };
    cache.set(key, info);
    dc[name] = { type: info.type, size: st.size, mtimeMs: mtimeKey(st), at: Date.now() };
    trimDiskTypeCache();
    diskCacheDirty = true;
    scheduleDiskTypeFlush();
    return info;
  })().finally(() => { pending.delete(key); });
  pending.set(key, job);
  return job;
}

/**
 * 解析一个成品条目的类型与关联工坊 ID。
 * @param {string} full 绝对路径
 * @param {string} name 文件名
 * @param {{size:number,mtime:number}} stat 文件状态
 * @param {Map<string,{type:string,itemId:string}>} [jobMap] 任务结果映射
 */
async function describeOutput(full, name, stat, jobMap, localMeta) {
  const parsed = parseOutputName(name);
  const job = jobMap && jobMap.get(name);
  let type = job && job.type ? job.type : '';
  if (!TYPE_SET.has(type)) type = '';
  if (!type) {
    const inferred = await inferOutputInfo(full, name, stat);
    type = inferred.type;
  }
  const local = localMeta && typeof localMeta === 'object' ? localMeta : readLocalOutputs();
  const isLocal = !!(job && job.local) || Object.prototype.hasOwnProperty.call(local, name);
  const itemId = isLocal ? '' : ((job && job.itemId) || parsed.itemId || '');
  if (type === 'unknown' && parsed.hint === 'raw' && path.extname(name).toLowerCase() === '.zip') {
    // 内容读不出来时按命名兜底：_raw.zip 是原格式，_web.zip 是网页
    type = 'raw';
  } else if (type === 'unknown' && parsed.hint === 'web') {
    type = 'web';
  }
  return { type, itemId };
}

/**
 * describeOutput 的「快速版」：只查任务结果 + 内存缓存 + 磁盘缓存，绝不 spawn 子进程。
 * 供 /api/outputs 先秒出文件清单，未识别的类型后台用 warmOutputTypes 补齐。
 * 命名兜底（_raw/_web）与 describeOutput 保持一致。
 */
function describeOutputCached(full, name, stat, jobMap, localMeta) {
  const parsed = parseOutputName(name);
  const job = jobMap && jobMap.get(name);
  let type = job && job.type ? job.type : '';
  if (!TYPE_SET.has(type)) type = '';
  if (!type) {
    const key = safeStatKey(full, stat);
    const hit = cache.get(key);
    if (hit) {
      type = hit.type;
    } else {
      const dc = loadDiskTypeCache();
      const rec = dc[name];
      if (rec && rec.size === stat.size && Math.floor(Number(rec.mtimeMs) || 0) === mtimeKey(stat)) {
        const t = TYPE_SET.has(rec.type) ? rec.type : '';
        if (t) {
          type = t;
          cache.set(key, { type: t });
        }
      }
    }
  }
  const local = localMeta && typeof localMeta === 'object' ? localMeta : readLocalOutputs();
  const isLocal = !!(job && job.local) || Object.prototype.hasOwnProperty.call(local, name);
  const itemId = isLocal ? '' : ((job && job.itemId) || parsed.itemId || '');
  if (!type) type = 'unknown';
  if (type === 'unknown' && parsed.hint === 'raw' && path.extname(name).toLowerCase() === '.zip') {
    type = 'raw';
  } else if (type === 'unknown' && parsed.hint === 'web') {
    type = 'web';
  }
  return { type, itemId };
}

/**
 * 后台补齐 /api/outputs 快速返回里尚未识别的类型。
 * 结果写进程内 + 磁盘缓存，供下一次刷新直接命中；调用方不 await，失败不阻塞成品库。
 */
function warmOutputTypes(items, jobMap, localMeta) {
  for (const it of items) {
    if (!it || !it.name || !it.full) continue;
    describeOutput(it.full, it.name, it, jobMap, localMeta).catch(() => {});
  }
}

module.exports = {
  parseOutputName,
  loadJobOutputMap,
  readLocalOutputs,
  recordLocalOutput,
  forgetLocalOutput,
  detectMpkgType,
  detectZipType,
  listZipNames,
  describeOutput,
  describeOutputCached,
  warmOutputTypes,
  _clearCache: () => cache.clear(),
};