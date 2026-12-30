'use strict';
/**
 * 我的订阅（仅保存在本机，不上传账号）：
 *  - 从当前 Steam 账号导入已订阅条目（只读抓取工坊页面）
 *  - 本地增删、去重、JSON 导入/导出
 * 文件位置：<CACHE_DIR>/subscriptions.json（原子写入；字段全部清洗并限长）
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { config } = require('./config');
const guard = require('./guard');

const MAX_ITEMS = 5000;
const MAX_DESC = 1200;
const MAX_TAGS = 24;
const MAX_BACKUP_BYTES = 16 * 1024 * 1024;

let chain = Promise.resolve();
let syncInflight = null;

function storeFile() {
  return path.join(config.CACHE_DIR, 'subscriptions.json');
}

function cleanPlain(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, max);
}

function safePreview(v) {
  const s = cleanPlain(v, 600);
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' || u.protocol === 'http:') return s;
  } catch { /* ignore */ }
  return '';
}

function num(v, def = 0) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

function sanitizeItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let id;
  try { id = guard.assertItemId(raw.id != null ? raw.id : raw.itemId); } catch { return null; }
  const creatorRaw = String(raw.creator == null ? '' : raw.creator).trim();
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t) => cleanPlain(t, 40)).filter(Boolean).slice(0, MAX_TAGS)
    : [];
  const title = cleanPlain(raw.title, 200) || `壁纸 ${id}`;
  return {
    id,
    title,
    preview: safePreview(raw.preview),
    author: cleanPlain(raw.author, 120),
    creator: /^\d{17}$/.test(creatorRaw) ? creatorRaw : '',
    description: cleanPlain(raw.description, MAX_DESC),
    subscriptions: Math.floor(num(raw.subscriptions, 0)),
    fileSize: Math.floor(num(raw.fileSize, 0)),
    timeUpdated: Math.floor(num(raw.timeUpdated, 0)),
    timeCreated: Math.floor(num(raw.timeCreated, 0)),
    tags,
    source: raw.source === 'account' ? 'account' : (raw.source === 'import' ? 'import' : 'local'),
    addedAt: Math.floor(num(raw.addedAt, 0)) || Date.now(),
  };
}

function readStoreSync() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(storeFile(), 'utf8')); } catch { /* 首次使用/文件损坏 */ }
  const arr = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
  const seen = new Set();
  const items = [];
  for (const it of arr) {
    const s = sanitizeItem(it);
    if (!s || seen.has(s.id)) continue;
    seen.add(s.id);
    items.push(s);
    if (items.length >= MAX_ITEMS) break;
  }
  return {
    version: 1,
    updatedAt: raw && typeof raw === 'object' && !Array.isArray(raw) ? num(raw.updatedAt, 0) : 0,
    items,
  };
}

async function writeStore(store) {
  const dir = path.dirname(storeFile());
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${storeFile()}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(store));
  await fsp.rename(tmp, storeFile());
}

function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

function mergeInto(existing, incoming, mode) {
  const base = mode === 'replace' ? [] : existing.slice();
  const map = new Map(base.map((it) => [it.id, it]));
  let added = 0;
  let updated = 0;
  for (const raw of incoming) {
    const s = sanitizeItem(raw);
    if (!s) continue;
    const prev = map.get(s.id);
    if (prev) {
      // 已有条目保留本地 addedAt/source，仅更新账号侧元数据（标题/预览/简介等）
      map.set(s.id, Object.assign({}, prev, s, { addedAt: prev.addedAt || s.addedAt, source: prev.source === 'local' ? 'local' : s.source }));
      updated++;
    } else {
      if (map.size >= MAX_ITEMS) continue;
      map.set(s.id, s);
      added++;
    }
  }
  return { items: Array.from(map.values()), added, updated };
}

function getStore() {
  const st = readStoreSync();
  return Object.assign({}, st, { count: st.items.length });
}

function importItems(items, mode = 'merge') {
  const list = Array.isArray(items) ? items : [];
  if (list.length > MAX_ITEMS) list.length = MAX_ITEMS;
  return withLock(async () => {
    const cur = readStoreSync();
    const m = mergeInto(cur.items, list, mode === 'replace' ? 'replace' : 'merge');
    const next = { version: 1, updatedAt: Date.now(), items: m.items };
    await writeStore(next);
    return { ok: true, count: next.items.length, added: m.added, updated: m.updated };
  });
}

function removeIds(ids) {
  const drop = new Set((Array.isArray(ids) ? ids : [ids]).map((v) => String(v == null ? '' : v).trim()).filter((v) => guard.isValidItemId(v)));
  if (!drop.size) return Promise.resolve({ ok: true, removed: 0, count: readStoreSync().items.length });
  return withLock(async () => {
    const cur = readStoreSync();
    const kept = cur.items.filter((it) => !drop.has(it.id));
    const removed = cur.items.length - kept.length;
    await writeStore({ version: 1, updatedAt: Date.now(), items: kept });
    return { ok: true, removed, count: kept.length };
  });
}

function clearAll() {
  return withLock(async () => {
    await writeStore({ version: 1, updatedAt: Date.now(), items: [] });
    return { ok: true, count: 0, removed: 0 };
  });
}

/** 从当前登录账号只读抓取订阅并合并到本机；不写回 Steam 账号 */
function syncFromAccount(mode = 'merge') {
  if (syncInflight) return syncInflight;
  syncInflight = (async () => {
    const workshop = require('./workshop');
    const fetched = await workshop.fetchMySubscriptions();
    const incoming = fetched.items.map((it) => Object.assign({}, it, { source: 'account' }));
    const r = await importItems(incoming, mode === 'replace' ? 'replace' : 'merge');
    return Object.assign(r, { steamId: fetched.steamId, fetched: incoming.length, pages: fetched.pages, total: fetched.total });
  })().finally(() => { syncInflight = null; });
  return syncInflight;
}

/**
 * 从本应用导出的 JSON 备份文件导入订阅。
 * 兼容标准备份对象（format=wempkg-subscriptions + items）与裸 items 数组；失败抛 statusCode=400。
 */
async function importFromBackupFile(file, mode = 'merge') {
  const bad = (msg) => { const e = new Error(msg); e.statusCode = 400; return e; };
  let st;
  try { st = await fsp.stat(file); } catch { throw bad('订阅备份文件已不存在，请重新选择'); }
  if (!st.isFile() || st.size <= 0) throw bad('订阅备份文件为空或无法读取');
  if (st.size > MAX_BACKUP_BYTES) throw bad('订阅备份文件超过 16 MB 上限');
  let data;
  try {
    data = JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw bad('订阅备份文件不是有效的 JSON');
  }
  const legacyArray = Array.isArray(data);
  if (!legacyArray) {
    if (!data || typeof data !== 'object') throw bad('订阅备份文件格式不正确');
    if (data.format && data.format !== 'wempkg-subscriptions') {
      throw bad('不是本应用的订阅备份文件（format 不匹配）');
    }
  }
  const items = legacyArray ? data : data.items;
  if (!Array.isArray(items)) throw bad('订阅备份文件格式不正确（缺少 items 数组）');
  if (items.length > MAX_ITEMS) throw bad(`订阅备份条目超过 ${MAX_ITEMS} 条上限`);
  const r = await importItems(items, mode === 'replace' ? 'replace' : 'merge');
  return Object.assign(r, { backupItems: items.length });
}

function exportPayload() {
  const st = readStoreSync();
  return {
    format: 'wempkg-subscriptions',
    version: 1,
    exportedAt: new Date().toISOString(),
    count: st.items.length,
    items: st.items,
  };
}

async function exportToFile(outDir) {
  const dir = outDir || config.OUTPUT_DIR;
  await fsp.mkdir(dir, { recursive: true });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const name = `subscriptions-${stamp}.json`;
  const file = path.join(dir, name);
  const payload = exportPayload();
  await fsp.writeFile(file, JSON.stringify(payload, null, 2));
  return { ok: true, name, path: file, count: payload.count };
}

module.exports = {
  getStore,
  importItems,
  importFromBackupFile,
  removeIds,
  clearAll,
  syncFromAccount,
  exportPayload,
  exportToFile,
  sanitizeItem,
  MAX_ITEMS,
  _storeFile: storeFile,
};
