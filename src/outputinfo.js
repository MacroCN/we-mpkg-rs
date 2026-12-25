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
const cache = new Map();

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

/** 读取下载中心落盘的任务结果，按成品文件名建立映射（成品被删后也不会失效）。 */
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
      map.set(out, { type, itemId: job.itemId ? String(job.itemId) : '' });
    }
  } catch { /* 状态文件不存在/还在写就回退文件名和内容检测 */ }
  return map;
}

function safeStatKey(full, st) {
  return `${full}\0${st.size}\0${Math.floor(st.mtimeMs)}`;
}

/** 从 mpkg 容器里的 project.json 判断类型；没有 project.json 时看容器条目兜底。 */
function detectMpkgType(full) {
  try {
    const pkg = rusttex.pkgList(full);
    const entries = pkg && Array.isArray(pkg.entries) ? pkg.entries : [];
    const idx = entries.findIndex((e) => pkgformat.normalizeEntryPath(e.path) === 'project.json');
    if (idx >= 0) {
      try {
        const project = JSON.parse(rusttex.pkgRead(full, idx).toString('utf8').replace(/^\uFEFF/, ''));
        if (compat.desktopPayloadOf(project)) return 'application';
        const declared = normalizeType(project && project.type);
        if (declared !== 'unknown') return declared;
      } catch { /* project.json 坏了就继续看条目 */ }
    }
    const names = entries.map((e) => pkgformat.normalizeEntryPath(e.path).toLowerCase());
    if (names.some((n) => /\.(mp4|webm|mkv)$/.test(n))) return 'video';
    if (names.some((n) => /(^|\/)index\.html?$/.test(n) || /\.html?$/.test(n))) return 'web';
    if (names.some((n) => /(^|\/)scene\.json$/.test(n)) || names.some((n) => /\.tex$/.test(n))) return 'scene';
  } catch { /* 损坏/非常规容器不阻塞成品库 */ }
  return 'unknown';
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
    await fh.read(tail, 0, tailLen, st.size - tailLen);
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
    await fh.read(cd, 0, cdSize, cdOffset);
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
  const ext = path.extname(name).toLowerCase();
  let type = 'unknown';
  if (ext === '.mpkg') type = detectMpkgType(full);
  else if (ext === '.zip') type = await detectZipType(full, name);
  if (cache.size > 500) cache.clear();
  const info = { type: TYPE_SET.has(type) ? type : 'unknown' };
  cache.set(key, info);
  return info;
}

/**
 * 解析一个成品条目的类型与关联工坊 ID。
 * @param {string} full 绝对路径
 * @param {string} name 文件名
 * @param {{size:number,mtime:number}} stat 文件状态
 * @param {Map<string,{type:string,itemId:string}>} [jobMap] 任务结果映射
 */
async function describeOutput(full, name, stat, jobMap) {
  const parsed = parseOutputName(name);
  const job = jobMap && jobMap.get(name);
  let type = job && job.type ? job.type : '';
  if (!TYPE_SET.has(type)) type = '';
  if (!type) {
    const inferred = await inferOutputInfo(full, name, stat);
    type = inferred.type;
  }
  const itemId = (job && job.itemId) || parsed.itemId || '';
  if (type === 'unknown' && parsed.hint === 'raw' && path.extname(name).toLowerCase() === '.zip') {
    // 内容读不出来时按命名兜底：_raw.zip 是原格式，_web.zip 是网页
    type = 'raw';
  } else if (type === 'unknown' && parsed.hint === 'web') {
    type = 'web';
  }
  return { type, itemId };
}

module.exports = {
  parseOutputName,
  loadJobOutputMap,
  detectMpkgType,
  detectZipType,
  listZipNames,
  describeOutput,
  _clearCache: () => cache.clear(),
};