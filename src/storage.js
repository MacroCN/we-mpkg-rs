'use strict';
/**
 * 存储治理：汇总成品库/缓存占用，列出重复成品与旧成品，并按用户选择清理。
 *
 * 所有删除都只作用于：
 *  - config.CACHE_DIR 下的临时/续转/着色器/旧播放缓存（正在使用的由 mtime 保护）；
 *  - config.OUTPUT_DIR 下的临时残留（断点 .part、.mpkgtool/.recv/pack 临时文件，保留活跃接收的 part）
 *    与工具箱产物（toolbox/ 及旧版 *_解包 目录）；
 *  - config.OUTPUT_DIR 下的 .mpkg / .zip 成品（仅显式勾选旧成品或重复文件时）。
 * 不会碰设置、登录态、配对记录等小文件。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const { config, ensureDirs } = require('./config');
const { freeBytes, humanBytes } = require('./fsutil');
const cachegc = require('./cachegc');

const DAY = 24 * 3600 * 1000;
const OUTPUT_EXTS = ['.mpkg', '.zip'];
const MAX_HASH_TOTAL = 6 * 1024 * 1024 * 1024;
const MAX_HASH_FILES = 40;

function httpError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

function isOutputName(name) {
  const lower = String(name || '').toLowerCase();
  return OUTPUT_EXTS.some((e) => lower.endsWith(e));
}

function safeChild(dir, name) {
  const base = path.basename(String(name || ''));
  if (!base || base !== name || base === '.' || base === '..' || /[\\/\0]/.test(String(name))) return null;
  const full = path.resolve(dir, base);
  if (path.dirname(full) !== path.resolve(dir)) return null;
  return full;
}

async function pathBytes(p) {
  let st;
  try { st = await fsp.lstat(p); } catch { return 0; }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.isFile() ? st.size : 0;
  let total = 0;
  let ents = [];
  try { ents = await fsp.readdir(p, { withFileTypes: true }); } catch { return 0; }
  for (const ent of ents) {
    const abs = path.join(p, ent.name);
    if (ent.isDirectory()) total += await pathBytes(abs);
    else if (ent.isFile()) { try { total += (await fsp.stat(abs)).size; } catch { /* ignore */ } }
  }
  return total;
}

/** 成品目录里可能残留的传输/打包/工具箱临时文件（不是用户成品，需纳入统计与清理） */
const RESIDUE_FILE_PATTERNS = [
  /^\.near-[0-9a-f]{24}\.part$/i,
  /^\.recv-.+\.tmp$/i,
  /^\.mpkgtool-.+\.tmp$/i,
  // 与 server.js 的启动清理保持一致：<成品>.tmp-<pid>-<时间戳>-<随机>[.mp4] / <成品>.tmp-<pid>-<随机>
  /\.tmp-\d+(?:-\d+)?-[a-z0-9]{4,20}(?:\.mp4)?$/i,
  /\.wempkg\.tmp$/i,
];

function isOutputResidueName(name) {
  const n = String(name || '');
  return RESIDUE_FILE_PATTERNS.some((re) => re.test(n));
}

function isToolboxUnpackDirName(name) {
  return /^.+_解包(?: \(\d+\))?$/.test(String(name || ''));
}

/** 扫描 OUTPUT_DIR 下不入成品库的临时残留与工具箱提取/解包目录 */
async function scanOutputResidues() {
  ensureDirs();
  const result = {
    files: [],
    toolboxDirs: [],
    residueBytes: 0,
    residueCount: 0,
    toolboxBytes: 0,
    toolboxCount: 0,
  };
  let ents = [];
  try { ents = await fsp.readdir(config.OUTPUT_DIR, { withFileTypes: true }); } catch { return result; }
  for (const ent of ents) {
    const full = path.join(config.OUTPUT_DIR, ent.name);
    if (ent.isFile() && isOutputResidueName(ent.name)) {
      try {
        const st = await fsp.lstat(full);
        if (!st.isFile()) continue;
        result.files.push({ name: ent.name, full, size: st.size, mtime: st.mtimeMs });
        result.residueBytes += st.size;
        result.residueCount++;
      } catch { /* ignore */ }
    } else if (ent.isDirectory() && (ent.name === 'toolbox' || isToolboxUnpackDirName(ent.name))) {
      try {
        const st = await fsp.lstat(full);
        if (!st.isDirectory()) continue;
        const bytes = await pathBytes(full);
        result.toolboxDirs.push({ name: ent.name, full, size: bytes, mtime: st.mtimeMs });
        result.toolboxBytes += bytes;
        result.toolboxCount++;
      } catch { /* ignore */ }
    }
  }
  return result;
}

/** 清理成品目录临时残留（30 分钟活跃保护 + 保护接收任务仍可续传的 .part）与工具箱产物 */
const OUTPUT_RESIDUE_PROTECT_MS = 30 * 60 * 1000;

async function cleanOutputResidues() {
  const scan = await scanOutputResidues();
  const protectMs = OUTPUT_RESIDUE_PROTECT_MS;
  const now = Date.now();
  let activeParts = new Set();
  try {
    const names = require('./nearshare').activePartNames();
    if (Array.isArray(names)) activeParts = new Set(names);
  } catch { /* 附近分享模块不可用时按 mtime 保护 */ }
  let removed = 0;
  let bytes = 0;
  for (const f of scan.files) {
    if (activeParts.has(f.name)) continue;
    if (now - f.mtime < protectMs) continue;
    try {
      await fsp.unlink(f.full);
      removed++;
      bytes += f.size;
    } catch (e) {
      if (e && e.code === 'ENOENT') { removed++; bytes += f.size; }
    }
  }
  for (const d of scan.toolboxDirs) {
    // 与普通残留同样保留 30 分钟活跃保护：刚提取/解包出来的工具箱产物不能被缓存清理立刻删掉。
    if (now - d.mtime < protectMs) continue;
    try {
      await fsp.rm(d.full, { recursive: true, force: true });
      removed++;
      bytes += d.size;
    } catch { /* ignore */ }
  }
  return { removed, bytes };
}

async function listOutputEntries() {
  ensureDirs();
  let ents = [];
  try { ents = await fsp.readdir(config.OUTPUT_DIR, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const ent of ents) {
    if (!ent.isFile() || !isOutputName(ent.name)) continue;
    try {
      const st = await fsp.stat(path.join(config.OUTPUT_DIR, ent.name));
      out.push({ name: ent.name, size: st.size, mtime: st.mtimeMs });
    } catch { /* ignore */ }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

async function cacheBreakdown() {
  const root = config.CACHE_DIR;
  const groups = {
    temp: { bytes: 0, count: 0, label: '打包临时文件' },
    local: { bytes: 0, count: 0, label: '本机导入任务缓存' },
    plans: { bytes: 0, count: 0, label: '续转计划' },
    shader: { bytes: 0, count: 0, label: '着色器缓存' },
    preview: { bytes: 0, count: 0, label: '旧预览/播放缓存' },
    manifests: { bytes: 0, count: 0, label: '清单缓存' },
    residue: { bytes: 0, count: 0, label: '成品目录临时残留' },
    toolbox: { bytes: 0, count: 0, label: '工具箱提取/解包' },
    other: { bytes: 0, count: 0, label: '其他缓存' },
    logs: { bytes: 0, count: 0, label: '日志' },
  };
  let ents = [];
  try { ents = await fsp.readdir(root, { withFileTypes: true }); } catch { /* 无缓存 */ }
  for (const ent of ents) {
    const name = ent.name;
    if (!ent.isDirectory()) continue;
    const abs = path.join(root, name);
    let bytes = 0;
    try { bytes = await pathBytes(abs); } catch { /* ignore */ }
    if (name === 'pack-plan') { groups.plans.bytes += bytes; groups.plans.count++; }
    else if (name.startsWith('item-')) { groups.shader.bytes += bytes; groups.shader.count++; }
    else if (name === 'play' || /^preview/i.test(name)) { groups.preview.bytes += bytes; groups.preview.count++; }
    else if (name === 'manifests') { groups.manifests.bytes += bytes; groups.manifests.count++; }
    else if (name === 'local-import' || name === 'local-jobs') {
      groups.local.bytes += bytes; groups.local.count++;
    }
    else if (name.startsWith('pkg-') || name.startsWith('pack-') || name === 'import' || name.startsWith('wempkg-video-')) {
      groups.temp.bytes += bytes; groups.temp.count++;
    } else if (name === 'downloads-complete') {
      groups.other.bytes += bytes; groups.other.count++;
    }
  }
  // 当前播放缓存放在 <输出目录>/play（旧版在 .cache/play，上面已扫到）
  try {
    const outPlay = path.join(config.OUTPUT_DIR, 'play');
    const playBytes = await pathBytes(outPlay);
    if (playBytes > 0) { groups.preview.bytes += playBytes; groups.preview.count++; }
  } catch { /* ignore */ }
  try {
    const outResidue = await scanOutputResidues();
    groups.residue.bytes += outResidue.residueBytes;
    groups.residue.count += outResidue.residueCount;
    groups.toolbox.bytes += outResidue.toolboxBytes;
    groups.toolbox.count += outResidue.toolboxCount;
  } catch { /* ignore */ }
  try { groups.logs.bytes = await pathBytes(config.LOG_DIR); groups.logs.count = groups.logs.bytes ? 1 : 0; } catch { /* ignore */ }
  const totalBytes = Object.values(groups).reduce((s, g) => s + g.bytes, 0);
  const items = Object.entries(groups)
    .filter(([, g]) => g.bytes > 0 || g.count > 0)
    .map(([key, g]) => ({ key, label: g.label, bytes: g.bytes, count: g.count }));
  return { totalBytes, items };
}

function sha256Stream(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (c) => h.update(c));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

async function activeNearNames() {
  try {
    const snap = require('./nearshare').senderSnapshot();
    const files = snap && snap.session && Array.isArray(snap.session.files) ? snap.session.files : [];
    return new Set(files.map((f) => f.name));
  } catch { return new Set(); }
}

/**
 * 找重复成品：先按大小分组，再对候选组算 SHA-256。
 * 保护大库：单次最多哈希 40 个文件 / 6 GB，超出则标记 incomplete。
 */
async function findDuplicateGroups(files) {
  const bySize = new Map();
  for (const f of files) {
    if (!(f.size > 0)) continue;
    if (!bySize.has(f.size)) bySize.set(f.size, []);
    bySize.get(f.size).push(f);
  }
  const candidates = [...bySize.values()].filter((g) => g.length >= 2);
  let hashed = 0, hashedBytes = 0, skipped = 0;
  const groups = [];
  for (const list of candidates) {
    const groupSize = list.length * list[0].size;
    if (hashed + list.length > MAX_HASH_FILES || hashedBytes + groupSize > MAX_HASH_TOTAL) { skipped++; continue; }
    if (list[0].size > 512 * 1024 * 1024) { skipped++; continue; }
    const byHash = new Map();
    for (const f of list) {
      hashed++;
      const full = path.join(config.OUTPUT_DIR, f.name);
      let h;
      try { h = await sha256Stream(full); } catch { continue; }
      hashedBytes += f.size;
      if (!byHash.has(h)) byHash.set(h, []);
      byHash.get(h).push(f);
    }
    for (const [hash, same] of byHash) {
      if (same.length < 2) continue;
      same.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
      groups.push({
        sha256: hash,
        size: same[0].size,
        keep: same[0].name,
        duplicates: same.slice(1).map((x) => ({ name: x.name, mtime: x.mtime, size: x.size })),
        wastedBytes: same[0].size * (same.length - 1),
      });
    }
  }
  groups.sort((a, b) => b.wastedBytes - a.wastedBytes);
  return { groups, incomplete: skipped > 0, skippedGroups: skipped };
}

async function storageSummary(opts = {}) {
  const olderThanDays = Math.max(1, Math.min(3650, Number(opts.olderThanDays) || 30));
  const files = await listOutputEntries();
  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  const cutoff = Date.now() - olderThanDays * DAY;
  const oldFiles = files.filter((f) => f.mtime < cutoff).map((f) => ({
    name: f.name, size: f.size, mtime: f.mtime,
  }));
  const dup = await findDuplicateGroups(files);
  const cache = await cacheBreakdown();
  return {
    ok: true,
    outputDir: config.OUTPUT_DIR,
    outputCount: files.length,
    outputBytes: totalBytes,
    freeBytes: freeBytes(config.OUTPUT_DIR),
    cacheBytes: cache.totalBytes,
    cacheItems: cache.items,
    olderThanDays,
    oldFiles,
    oldBytes: oldFiles.reduce((s, f) => s + f.size, 0),
    duplicateGroups: dup.groups,
    duplicateWastedBytes: dup.groups.reduce((s, g) => s + g.wastedBytes, 0),
    duplicateScanIncomplete: dup.incomplete,
  };
}

/**
 * 清理 <输出目录>/play：下载中心在跑时走它的清缓存接口（先关掉在播会话、释放句柄），
 * 下载中心没起说明没有活跃播放会话，直接删目录即可。
 */
async function clearPlayCache() {
  const root = path.join(config.OUTPUT_DIR, 'play');
  const bytes = await pathBytes(root);
  if (bytes <= 0) return { removed: 0, bytes: 0 };
  let reachable = false;
  try {
    const dlhub = require('./dlhub');
    const port = dlhub.DEFAULT_PORT || 3093;
    reachable = await dlhub.pingHub(port, 500);
    if (reachable) {
      const r = await dlhub.hubJson(port, 'POST', '/api/hub/play/cache', { all: true }, 15000);
      if (r && r.status >= 200 && r.status < 300) return { removed: 1, bytes };
      return { removed: 0, bytes: 0, skipped: true };
    }
  } catch {
    if (reachable) return { removed: 0, bytes: 0, skipped: true };
  }
  try {
    await fsp.rm(root, { recursive: true, force: true });
    return { removed: 1, bytes };
  } catch { return { removed: 0, bytes: 0, skipped: true }; }
}

/** 当前下载中心状态里仍被引用的本机导入源包与解包工作目录（失败/取消/重试任务必须保留） */
function activeLocalRefs() {
  const refs = { pkgs: new Set(), jobDirs: new Set(), ok: false };
  try {
    const state = JSON.parse(fs.readFileSync(path.join(config.CACHE_DIR, 'dlhub-state.json'), 'utf8'));
    if (!state || !Array.isArray(state.jobs)) return refs;
    refs.ok = true;
    for (const j of state.jobs) {
      if (!j) continue;
      // done 任务的成功路径本应已清理源包；若进程在清理前退出留下的残骸可当孤儿回收
      if (j.localPkg && j.state !== 'done') {
        refs.pkgs.add(path.basename(String(j.localPkg)));
        refs.jobDirs.add(String(j.id || 'job').replace(/[^a-zA-Z0-9_-]/g, '_'));
      }
    }
  } catch { /* 状态文件缺失/损坏时 ok=false，清理侧直接跳过，避免误删活跃任务 */ }
  return refs;
}

/** 清理本机导入的孤儿源包/解包目录：仅删未被任何任务引用且 30 分钟未活动的条目 */
async function cleanLocalImportCache() {
  const refs = activeLocalRefs();
  const activeMs = 30 * 60 * 1000;
  const now = Date.now();
  let removed = 0;
  let bytes = 0;
  // 状态文件缺失/损坏时无法确认哪些任务仍活跃：宁可这次不清本机导入缓存
  if (!refs.ok) return { removed: 0, bytes: 0, skipped: true };
  const activeMarker = require('./active-marker');
  const importDir = path.join(config.CACHE_DIR, 'local-import');
  try {
    for (const ent of await fsp.readdir(importDir, { withFileTypes: true })) {
      if (!ent.isFile() || refs.pkgs.has(ent.name)) continue;
      const full = path.join(importDir, ent.name);
      try {
        const st = await fsp.lstat(full);
        if (!st.isFile() || now - st.mtimeMs < activeMs) continue;
        await fsp.unlink(full);
        removed++;
        bytes += st.size;
      } catch { /* ignore */ }
    }
  } catch { /* 目录不存在 */ }
  const jobsDir = path.join(config.CACHE_DIR, 'local-jobs');
  try {
    for (const ent of await fsp.readdir(jobsDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || refs.jobDirs.has(ent.name)) continue;
      const full = path.join(jobsDir, ent.name);
      try {
        const st = await fsp.lstat(full);
        if (!st.isDirectory() || now - st.mtimeMs < activeMs) continue;
        const markAt = await activeMarker.markerMtime(full);
        if (markAt && now - markAt < activeMs) continue;
        const b = await pathBytes(full);
        await fsp.rm(full, { recursive: true, force: true });
        removed++;
        bytes += b;
      } catch { /* ignore */ }
    }
  } catch { /* 目录不存在 */ }
  return { removed, bytes };
}

async function deleteOutputNames(names, opts = {}) {
  const near = require('./nearshare');
  const withLock = typeof near.runWithOutputLock === 'function' ? near.runWithOutputLock : (fn) => fn();
  return withLock(async () => {
    const active = await activeNearNames();
    const deleted = [];
    const failed = [];
    for (const raw of names) {
      const name = String(raw);
      const full = safeChild(config.OUTPUT_DIR, name);
      if (!full || !isOutputName(name)) { failed.push({ name, error: '路径不合法' }); continue; }
      if (active.has(name)) { failed.push({ name, error: '正在附近分享中，无法删除' }); continue; }
      try {
        const st = await fsp.stat(full);
        if (opts.cutoff && st.mtimeMs >= opts.cutoff) { failed.push({ name, error: '文件不够旧，已跳过' }); continue; }
        await fsp.unlink(full);
        deleted.push(name);
      } catch (e) {
        failed.push({ name, error: e && e.code === 'ENOENT' ? '文件不存在' : (e && e.message) });
      }
    }
    if (deleted.length) {
      try { near.forgetReceived(deleted); } catch { /* ignore */ }
      try {
        const oi = require('./outputinfo');
        for (const name of deleted) oi.forgetLocalOutput(name);
      } catch { /* ignore */ }
    }
    return { deleted, failed };
  });
}

/**
 * 清理：targets 可选 cache / old / duplicates；olderThanDays 仅用于 old。
 * 一次清理可能耗时（遍历/哈希），返回实际删除列表与释放字节。
 */
async function cleanStorage(body = {}) {
  ensureDirs();
  const targets = Array.isArray(body.targets) ? body.targets.map(String) : [];
  const allowed = new Set(['cache', 'old', 'duplicates']);
  const picked = [...new Set(targets.filter((t) => allowed.has(t)))];
  if (!picked.length) throw httpError(400, '请选择要清理的项目（cache / old / duplicates）');
  const olderThanDays = Math.max(1, Math.min(3650, Number(body.olderThanDays) || 30));
  const result = {
    ok: true,
    targets: picked,
    cacheRemoved: 0,
    cacheBytes: 0,
    old: { deleted: [], failed: [] },
    duplicates: { deleted: [], failed: [], groups: 0 },
    bytesFreed: 0,
  };

  if (picked.includes('cache')) {
    // 用户主动清理：把保留名额/天数压到 0，但仍尊重 30 分钟活跃保护，避免删掉正在写的包。
    const r = await cachegc.pruneCache(config.CACHE_DIR, {
      tempMaxAgeMs: 0, tempKeepNewest: 0, itemMaxAgeMs: 0, itemKeepNewest: 0,
      planDirMaxAgeMs: 0, planKeepNewest: 0, planEvictMinAgeMs: 0, manifestMaxAgeMs: 0, manifestKeepNewest: 0,
      activeMs: 30 * 60 * 1000,
    });
    result.cacheRemoved += r.removed || 0;
    result.cacheBytes += r.bytes || 0;
    // 旧版播放缓存目录（.cache/play）与导入暂存目录：30 分钟内有活动就跳过
    for (const name of ['play', 'import']) {
      const full = path.join(config.CACHE_DIR, name);
      let st;
      try { st = await fsp.stat(full); } catch { continue; }
      if (Date.now() - st.mtimeMs < 30 * 60 * 1000) continue;
      const bytes = await pathBytes(full);
      try {
        await fsp.rm(full, { recursive: true, force: true });
        result.cacheRemoved++;
        result.cacheBytes += bytes;
      } catch { /* ignore */ }
    }
    // 本机导入残留：只清未被任务引用（失败待重试/运行中）且超过 30 分钟的孤儿
    const lr = await cleanLocalImportCache();
    result.cacheRemoved += lr.removed;
    result.cacheBytes += lr.bytes;
    // 当前播放缓存 <输出目录>/play：优先交给下载中心关闭会话后再删
    const play = await clearPlayCache();
    result.cacheRemoved += play.removed;
    result.cacheBytes += play.bytes;
    // 成品目录里的断点/临时残留与工具箱提取/解包产物：以前完全不可见，长期会吃掉大量磁盘
    const outResidue = await cleanOutputResidues();
    result.cacheRemoved += outResidue.removed;
    result.cacheBytes += outResidue.bytes;
    // 旧日志目录里也顺手回收一次（保留最近日志，不全部清空）
    try {
      const lr = await cachegc.pruneLogs(config.LOG_DIR);
      result.cacheRemoved += lr.removed || 0;
      result.cacheBytes += lr.bytes || 0;
    } catch { /* ignore */ }
    result.bytesFreed += result.cacheBytes;
  }

  if (picked.includes('old')) {
    const cutoff = Date.now() - olderThanDays * DAY;
    const files = await listOutputEntries();
    const names = files.filter((f) => f.mtime < cutoff).map((f) => f.name);
    const r = await deleteOutputNames(names, { cutoff });
    result.old.deleted = r.deleted;
    result.old.failed = r.failed;
    for (const name of r.deleted) {
      const f = files.find((x) => x.name === name);
      if (f) result.bytesFreed += f.size;
    }
  }

  if (picked.includes('duplicates')) {
    const files = await listOutputEntries();
    const dup = await findDuplicateGroups(files);
    result.duplicates.groups = dup.groups.length;
    const names = [];
    const sizeBy = new Map(files.map((f) => [f.name, f.size]));
    for (const g of dup.groups) for (const d of g.duplicates) names.push(d.name);
    const r = await deleteOutputNames(names);
    result.duplicates.deleted = r.deleted;
    result.duplicates.failed = r.failed;
    for (const name of r.deleted) result.bytesFreed += sizeBy.get(name) || 0;
  }

  return result;
}

function summaryText(s) {
  const gb = (n) => humanBytes(n);
  return `成品 ${s.outputCount} 个（${gb(s.outputBytes)}），缓存 ${gb(s.cacheBytes)}，剩余空间 ${s.freeBytes == null ? '未知' : gb(s.freeBytes)}`;
}

module.exports = {
  storageSummary,
  cleanStorage,
  cacheBreakdown,
  findDuplicateGroups,
  listOutputEntries,
  activeNearNames,
  scanOutputResidues,
  cleanOutputResidues,
  isOutputResidueName,
  isOutputName,
  safeChild,
  _summaryText: summaryText,
  _activeLocalRefs: activeLocalRefs,
  _cleanLocalImportCache: cleanLocalImportCache,
};