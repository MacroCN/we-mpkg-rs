'use strict';
/**
 * 下载库：保留下载完成的原始素材，供「下载库」页浏览、批量重新转换。
 *
 * 元数据来自 .cache/downloads-complete/<itemId>.json（由 packjob 在下载完成后写入），
 * 原始文件仍在 DOWNLOAD_DIR/js-<itemId>。旧版本只有 itemId/dir/completedAt 三个字段，
 * 这里统一归一化并补齐体积/类型/标题；任何路径都必须落在配置的 DOWNLOAD_DIR 内。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { config } = require('./config');
const guard = require('./guard');

const MAX_LIBRARY_ITEMS = 5000;

function markDir() {
  return path.join(config.CACHE_DIR, 'downloads-complete');
}

function markFile(itemId) {
  const safeId = guard.assertItemId(itemId);
  return path.join(markDir(), `${safeId}.json`);
}

function safeItemDir(itemId) {
  const safeId = guard.assertItemId(itemId);
  const base = path.resolve(config.DOWNLOAD_DIR);
  const dir = path.resolve(base, `js-${safeId}`);
  if (dir !== path.join(base, `js-${safeId}`)) return null;
  return dir;
}

async function dirBytes(dir) {
  let total = 0;
  let ents = [];
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const ent of ents) {
    const abs = path.join(dir, ent.name);
    try {
      if (ent.isDirectory()) total += await dirBytes(abs);
      else if (ent.isFile()) total += (await fsp.stat(abs)).size;
    } catch { /* 边遍历边删：跳过 */ }
  }
  return total;
}

function readProjectInfo(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object') return {};
    const type = typeof raw.type === 'string' ? raw.type.toLowerCase().slice(0, 32) : '';
    const title = typeof raw.title === 'string' ? raw.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200) : '';
    return { type, title };
  } catch { return {}; }
}

function normalizeMark(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') return null;
  let itemId;
  try { itemId = guard.assertItemId(raw.itemId || fallbackId); } catch { return null; }
  const num = (v, def = 0) => (Number.isFinite(Number(v)) ? Number(v) : def);
  return {
    itemId,
    title: typeof raw.title === 'string' ? raw.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200) : '',
    type: typeof raw.type === 'string' ? raw.type.toLowerCase().slice(0, 32) : '',
    author: typeof raw.author === 'string' ? raw.author.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120) : '',
    preset: typeof raw.preset === 'string' ? raw.preset.slice(0, 32) : '',
    bytes: Math.max(0, num(raw.bytes, 0)),
    completedAt: Math.max(0, num(raw.completedAt, 0)),
    updatedAt: Math.max(0, num(raw.updatedAt, 0)),
  };
}

/** 读取所有完整标记并校验目录确实可复用（project.json 存在）。 */
async function listLibrary() {
  let names = [];
  try { names = await fsp.readdir(markDir()); } catch { return []; }
  names = names.filter((n) => /^\d+\.json$/.test(n)).slice(0, MAX_LIBRARY_ITEMS);
  const out = [];
  for (const name of names) {
    const id = name.replace(/\.json$/i, '');
    const dir = safeItemDir(id);
    if (!dir) continue;
    let markRaw;
    try { markRaw = JSON.parse(await fsp.readFile(path.join(markDir(), name), 'utf8')); } catch { continue; }
    const meta = normalizeMark(markRaw, id);
    if (!meta) continue;
    if (!fs.existsSync(path.join(dir, 'project.json'))) continue;
    const info = readProjectInfo(dir);
    let bytes = meta.bytes;
    if (!(bytes > 0)) bytes = await dirBytes(dir);
    out.push({
      itemId: id,
      title: meta.title || info.title || `壁纸 ${id}`,
      type: meta.type || info.type || 'unknown',
      author: meta.author,
      preset: meta.preset,
      bytes,
      completedAt: meta.completedAt || meta.updatedAt || 0,
      updatedAt: meta.updatedAt || meta.completedAt || 0,
    });
  }
  out.sort((a, b) => (b.completedAt - a.completedAt) || a.itemId.localeCompare(b.itemId));
  return out;
}

async function getItem(itemId) {
  let id;
  try { id = guard.assertItemId(itemId); } catch { return null; }
  const list = await listLibrary();
  return list.find((x) => x.itemId === id) || null;
}

/** 下载完成时写入/合并元数据（保留旧字段，旧格式标记也能被 listLibrary 识别） */
function markDownloaded(itemId, dir, meta = {}) {
  try {
    const safeId = guard.assertItemId(itemId);
    const mdir = markDir();
    fs.mkdirSync(mdir, { recursive: true });
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(path.join(mdir, `${safeId}.json`), 'utf8')); } catch { /* 新建 */ }
    const now = Date.now();
    const next = Object.assign({}, prev && typeof prev === 'object' ? prev : {}, {
      itemId: safeId,
      dir,
      completedAt: prev && prev.completedAt ? prev.completedAt : now,
      updatedAt: now,
    });
    if (meta.title) next.title = meta.title;
    if (meta.type) next.type = meta.type;
    if (meta.author) next.author = meta.author;
    if (meta.preset) next.preset = meta.preset;
    if (Number.isFinite(Number(meta.bytes))) next.bytes = Number(meta.bytes);
    const tmp = path.join(mdir, `${safeId}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(next));
    fs.renameSync(tmp, path.join(mdir, `${safeId}.json`));
  } catch { /* 元数据写入失败不影响下载/打包 */ }
}

function updateMeta(itemId, patch = {}) {
  markDownloaded(itemId, safeItemDir(itemId), patch);
}

/** 删除库条目：仅在调用方确认没有活跃任务后调用 */
async function removeItem(itemId, onLog = () => {}) {
  const id = guard.assertItemId(itemId);
  const dir = safeItemDir(id);
  const mark = markFile(id);
  if (!dir) throw new Error('条目 id 不合法');
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.rm(mark, { force: true });
  try { onLog(`已删除下载库条目 ${id}`); } catch { /* ignore */ }
  return { ok: true, itemId: id };
}

module.exports = {
  listLibrary,
  getItem,
  markDownloaded,
  updateMeta,
  removeItem,
  _markFile: markFile,
  _safeItemDir: safeItemDir,
};
