// @ts-check
'use strict';
/**
 * .cache / logs 的体积治理。
 *
 * - `pkg-*` 是打包的临时目录，进程被强杀时来不及删，会一直堆着；
 *   按天数 + 条数双重回收，最近 30 分钟动过的算「正在用」不碰。
 * - `item-<id>` 是着色器 blob 缓存，复用价值高，单独用更宽的天数（30 天 / 留 20 份）。
 * - `pack-plan/<id>` 是续转工作目录（断点，可能上 GB）。策略偏保守：
 *   最新的 8 份一定保留；要删必须「目录超过 30 天没动」且「source-stamp.json 记的时间也超过 30 天」；
 *   超出名额的额外计划也至少 3 天没动才清，避免连打几个包就把昨天的断点删掉。
 * - `logs/*.log` 没有轮转：单文件超限截尾保留最后一段，整目录再压总量上限；
 *   只处理 10 分钟内没写入的文件，避免和正在写的句柄打架（Windows 上尤其）。
 *
 * 全程异步：遍历目录 / 统计体积 / 删除都可能涉及上万个条目（用户缓存攒了大半年时），
 * 以前整份同步实现是在 Node 主线程里一口气跑完，冷启动能被它吃掉好几秒，
 * 期间界面所有请求都排在后面。现在每一步都是 fs.promises，
 * 并且每处理一批就 setImmediate 让出一次，让 HTTP 请求和播放流插得进来。
 *
 * 全部操作都容错：任何一步失败只打日志，不影响主流程。
 */
const fs = require('fs');
const path = require('path');
const activeMarker = require('./active-marker');

const fsp = fs.promises;

const DAY = 24 * 3600 * 1000;

const DEFAULT = {
  // 临时目录（打包 / 渲染中间产物）
  tempPrefixes: ['pkg-', 'pack-'],
  tempMaxAgeMs: 3 * DAY,
  // 下载中心最多同时跑 3 条，每条都可能留下 pkg-<ts> 临时目录；
  // 再加一条刚建的，保留 4 份才不会被 3 并发的边角情况误删。
  tempKeepNewest: 4,
  tempActiveMs: 30 * 60 * 1000,
  // 着色器 blob 缓存
  itemPrefix: 'item-',
  itemMaxAgeMs: 30 * DAY,
  itemKeepNewest: 20,
  itemActiveMs: 30 * 60 * 1000,
  // 续转工作目录
  planDirMaxAgeMs: 30 * DAY,
  planKeepNewest: 8,
  planEvictMinAgeMs: 3 * DAY,
  planActiveMs: 30 * 60 * 1000,
  // 一次让出事件循环前最多连续处理多少个条目
  yieldEvery: 40,
  // manifest 缓存（按 manifestId 存），不可变但可能越积越多
  manifestMaxAgeMs: 30 * DAY,
  manifestKeepNewest: 100,
  // 日志
  logMaxBytes: 8 * 1024 * 1024,
  logTailBytes: 2 * 1024 * 1024,
  logDirMaxBytes: 32 * 1024 * 1024,
  logQuietMs: 10 * 60 * 1000,
};

const nowMs = () => Date.now();

/** 让出事件循环：治理可能持续几秒，别让它独占主线程 */
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 每处理 step 个条目让出一次。
 * 用闭包而不是全局计数：两次 run 并发时互不影响。
 */
function makeYielder(step) {
  let n = 0;
  const every = Math.max(1, Number(step) || 40);
  return async () => {
    if (++n < every) return;
    n = 0;
    await yieldToLoop();
  };
}

async function rmDir(p) {
  // Windows 上文件被占用时 rm 会失败：maxRetries 让它等一会儿再试
  try {
    await fsp.rm(p, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    return true;
  } catch { return false; }
}

/** 递归统计目录体积；符号链接不跟随（避免环路与统计到别处去） */
async function dirSize(p, tick) {
  let total = 0;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const abs = path.join(cur, ent.name);
      try {
        if (ent.isDirectory()) stack.push(abs);
        else if (ent.isFile()) total += (await fsp.stat(abs)).size;
      } catch { /* 边遍历边被删 / 没权限：跳过 */ }
      if (tick) await tick();
    }
  }
  return total;
}

async function readNames(dir) {
  try { return await fsp.readdir(dir); } catch { return []; }
}

/** 读续转目录里的 source-stamp.json，失败返回 null */
async function readStamp(dir) {
  try {
    const obj = JSON.parse(await fsp.readFile(path.join(dir, 'source-stamp.json'), 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch { return null; }
}

/** 列出目录下匹配前缀的子目录，按 mtime 降序（新的在前） */
async function listDirs(root, pred, tick) {
  let entries = [];
  try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const ent of entries) {
    if (tick) await tick();
    if (!ent.isDirectory() || !pred(ent.name)) continue;
    const abs = path.join(root, ent.name);
    try { out.push({ abs, name: ent.name, mtimeMs: (await fsp.stat(abs)).mtimeMs }); } catch { /* ignore */ }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * 清理缓存目录里的临时产物与续转计划。
 * @param {string} cacheDir
 * @param {object} [opts] 可覆盖 DEFAULT 里的任意字段
 * @returns {Promise<{removed:number, bytes:number, kept:number}>}
 */
async function pruneCache(cacheDir, opts = {}) {
  const o = Object.assign({}, DEFAULT, opts);
  const result = { removed: 0, bytes: 0, kept: 0 };
  if (!cacheDir) return result;
  const now = nowMs();
  const tick = makeYielder(o.yieldEvery);

  // 通用回收：rank 是「按 mtime 的新旧排名」，越小越新
  const sweep = async (list, policy) => {
    for (let rank = 0; rank < list.length; rank++) {
      const d = list[rank];
      const age = now - d.mtimeMs;
      const markAt = await activeMarker.markerMtime(d.abs);
      // 跨进程心跳：长任务/等待阶段目录 mtime 可能很久不变，但 `.active` 标记仍在刷新
      if (age < policy.activeMs || (markAt && now - markAt < policy.activeMs)) { result.kept++; continue; }        // 正在用
      if (rank < policy.keepNewest && age <= policy.maxAgeMs) continue; // 名额内且没过期
      const bytes = await dirSize(d.abs, tick);
      if (await rmDir(d.abs)) { result.removed++; result.bytes += bytes; }
    }
  };

  // 1) 打包 / 渲染临时目录
  // 注意排除 pack-plan：它是续转计划目录，不是 pack-<ts>-xxx 临时目录，不能被当临时残骸清掉
  await sweep(await listDirs(cacheDir, (n) => n !== 'pack-plan' && o.tempPrefixes.some((p) => n.startsWith(p)), tick), {
    activeMs: o.tempActiveMs,
    maxAgeMs: o.tempMaxAgeMs,
    keepNewest: o.tempKeepNewest,
  });

  // 2) 着色器 blob 缓存（item-<id>），避让 pack-plan，只处理根目录下的
  await sweep(await listDirs(cacheDir, (n) => n.startsWith(o.itemPrefix), tick), {
    activeMs: o.itemActiveMs,
    maxAgeMs: o.itemMaxAgeMs,
    keepNewest: o.itemKeepNewest,
  });

  // 3) pack-plan/<id>：最新的保留，删除需要「目录老 + 指纹也老」双条件
  const planRoot = path.join(cacheDir, 'pack-plan');
  const plans = await listDirs(planRoot, (n) => !n.startsWith(o.itemPrefix), tick);
  for (let rank = 0; rank < plans.length; rank++) {
    const p = plans[rank];
    const stamp = await readStamp(p.abs);
    const stampAt = stamp && Number(stamp.at) ? Number(stamp.at) : 0;
    const age = now - p.mtimeMs;
    const markAt = await activeMarker.markerMtime(p.abs);
    if (age < o.planActiveMs || (markAt && now - markAt < o.planActiveMs)) { result.kept++; continue; }
    const stampAge = stampAt ? now - stampAt : Infinity;
    // 名额内：只有 30 天没动且指纹也过期才删
    // 名额外的：3 天没动 + 指纹过期就清
    const inQuota = rank < o.planKeepNewest;
    const needAge = inQuota ? o.planDirMaxAgeMs : o.planEvictMinAgeMs;
    if (age < needAge) continue;
    if (stampAge < needAge) continue;
    const bytes = await dirSize(p.abs, tick);
    if (await rmDir(p.abs)) { result.removed++; result.bytes += bytes; }
  }

  // 4) manifest 缓存：不可变，但按天数 + 条数回收，避免长期下载把 .cache 撑大
  const manifestRoot = path.join(cacheDir, 'manifests');
  let manifests = [];
  try {
    const entries = await fsp.readdir(manifestRoot, { withFileTypes: true });
    for (const e of entries) {
      await tick();
      if (!e.isFile() || !e.name.endsWith('.json')) continue;
      const abs = path.join(manifestRoot, e.name);
      try {
        const st = await fsp.stat(abs);
        manifests.push({ abs, mtimeMs: st.mtimeMs, size: st.size });
      } catch { /* ignore */ }
    }
    manifests.sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch { /* 没有 manifest 缓存 */ }
  for (let rank = 0; rank < manifests.length; rank++) {
    const f = manifests[rank];
    if (rank < o.manifestKeepNewest && now - f.mtimeMs <= o.manifestMaxAgeMs) continue;
    try {
      await fsp.unlink(f.abs);
      result.removed++;
      result.bytes += f.size;
    } catch { /* ignore */ }
    await tick();
  }

  // 5) pack-plan 里的 item-<id> 残骸（旧版遗留，跟 blob 缓存同一条天数线）
  for (const name of await readNames(planRoot)) {
    await tick();
    if (!name.startsWith(o.itemPrefix)) continue;
    const abs = path.join(planRoot, name);
    try {
      if (now - (await fsp.stat(abs)).mtimeMs > o.itemMaxAgeMs) { if (await rmDir(abs)) result.removed++; }
    } catch { /* ignore */ }
  }

  return result;
}

/**
 * 日志治理：单文件超限时截尾保留最后一段，整个目录再压总量。
 * 只处理一段时间内没有写入的文件，避免截断正在写的句柄。
 * @param {string} logDir
 * @param {object} [opts]
 * @returns {Promise<{trimmed:number, removed:number, bytes:number, skipped:number}>}
 */
async function pruneLogs(logDir, opts = {}) {
  const o = Object.assign({}, DEFAULT, opts);
  const result = { trimmed: 0, removed: 0, bytes: 0, skipped: 0 };
  const now = nowMs();
  const tick = makeYielder(o.yieldEvery);
  const files = [];
  try {
    const entries = await fsp.readdir(logDir, { withFileTypes: true });
    for (const e of entries) {
      await tick();
      if (!e.isFile() || !e.name.endsWith('.log')) continue;
      const abs = path.join(logDir, e.name);
      try {
        const st = await fsp.stat(abs);
        files.push({ abs, name: e.name, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* ignore */ }
    }
  } catch { return result; }

  // 单文件截尾
  for (const f of files) {
    await tick();
    if (now - f.mtimeMs < o.logQuietMs) { result.skipped++; continue; }
    if (f.size <= o.logMaxBytes) continue;
    try {
      const keep = Math.min(o.logTailBytes, f.size);
      const start = Math.max(0, f.size - keep);
      const fh = await fsp.open(f.abs, 'r');
      let buf;
      try {
        // 用实际读到的字节数：文件可能刚被别处截短，按 keep 全量回写会带一串 NUL
        const alloc = Buffer.alloc(keep);
        const { bytesRead } = await fh.read(alloc, 0, keep, start);
        buf = alloc.subarray(0, bytesRead);
      } finally {
        await fh.close().catch(() => {});
      }
      await fsp.writeFile(f.abs, `--- 日志超出 ${(o.logMaxBytes / 1048576).toFixed(0)} MB，已截断，仅保留最后 ${(keep / 1048576).toFixed(1)} MB ---\n${buf.toString('utf8')}`);
      result.trimmed++;
    } catch { /* 正在写的文件可能被占用，下次再来 */ }
  }

  // 总量压缩：按修改时间删最旧的，直到总量达标（最近在写的不删）
  let total = 0;
  for (const f of files) {
    try { total += (await fsp.stat(f.abs)).size; } catch { /* ignore */ }
    await tick();
  }
  if (total > o.logDirMaxBytes) {
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const f of files) {
      if (total <= o.logDirMaxBytes) break;
      if (now - f.mtimeMs < o.logQuietMs) continue;
      let size = 0;
      try { size = (await fsp.stat(f.abs)).size; } catch { size = 0; }
      try {
        await fsp.unlink(f.abs);
        total -= size;
        result.removed++;
        result.bytes += size;
      } catch { /* ignore */ }
      await tick();
    }
  }
  return result;
}

/**
 * 一次跑完两处治理。失败不影响调用方。
 *
 * 返回 Promise：调用方不要在请求路径上 await 到底（几秒都有可能），
 * 但必须 .catch 掉，否则会变成 unhandledRejection。
 * @param {{cacheDir?:string, logDir?:string, logger?:Function}} opts
 */
async function run(opts = {}) {
  const logger = opts.logger || (() => {});
  let cache = { removed: 0, bytes: 0, kept: 0 };
  let logs = { trimmed: 0, removed: 0, bytes: 0, skipped: 0 };
  try { cache = await pruneCache(opts.cacheDir, opts); } catch (e) { logger(`⚠ 缓存治理失败: ${e.message}`); }
  try { logs = await pruneLogs(opts.logDir, opts); } catch (e) { logger(`⚠ 日志治理失败: ${e.message}`); }
  const mb = (n) => (n / 1048576).toFixed(1);
  if (cache.removed) logger(`  .cache 回收: ${cache.removed} 项 / ${mb(cache.bytes)} MB` + (cache.kept ? `（${cache.kept} 项正在用，已跳过）` : ''));
  if (logs.trimmed || logs.removed) logger(`  logs 治理: 截断 ${logs.trimmed} 个 / 删除 ${logs.removed} 个`);
  return { cache, logs };
}

module.exports = { run, DEFAULT, pruneCache, pruneLogs };
