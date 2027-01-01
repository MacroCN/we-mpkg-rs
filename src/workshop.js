// @ts-check
'use strict';
/**
 * 创意工坊检索：
 *  1) HTML 抓取 steamcommunity.com/workshop/browse/ —— 无需 API key（默认）
 *  2) IPublishedFileService/QueryFiles —— 需要 STEAM_API_KEY，api.steampowered.com 走通时更稳
 *  3) ISteamRemoteStorage/GetPublishedFileDetails —— 无需 key，批量拿元数据
 */
const fs = require('fs');
const path = require('path');
const net = require('./net');
const { config } = require('./config');
const { warnOnce } = require('./warn');
const { Memo } = require('./memo');

const APP_ID = config.APP_ID;

/** 排序别名 -> steamcommunity browsesort */
const SORT_MAP = {
  trend: 'trend',
  recent: 'mostrecent',
  updated: 'lastupdated',
  top: 'totaluniquesubscribers',
};

/** QueryFiles 的 query_type（经验值，官方文档未完整列出枚举） */
const QUERY_TYPE_MAP = { trend: 3, recent: 1, updated: 1, top: 0 };

/**
 * 趋势榜的时间窗。
 *
 * trend 是「最近 N 天里涨得最快」，Steam 侧这个 N 是必填的（UGC 接口 SetRankedByTrendDays
 * 的有效值只有 1–365）。以前「全部」传 0、URL 干脆不带 days，等于让服务端自己去猜，
 * 拿回来的经常不是趋势榜；现在「全部」按上限 365 发，其余按选择的天数夹到 1–365。
 */
const TREND_DAYS_MAX = 365;
function trendDays(days) {
  const n = parseInt(days, 10) || 0;
  if (n < 1) return TREND_DAYS_MAX;
  return Math.min(TREND_DAYS_MAX, n);
}

/** Wallpaper Engine 创意工坊常见标签（界面筛选用）
 *  注意：`Application`（应用）类型官方已于 2025 年取消，列表里不再出现，
 *  旧缓存/旧页面若还带这个标签，getFilters() 会把它剔掉。
 */
const POPULAR_TAGS = [
  'Video', 'Scene', 'Web',
  'Abstract', 'Anime', 'Cartoon', 'CGI', 'Cyberpunk', 'Fantasy', 'Game', 'Girls', 'Guys',
  'Landscape', 'Medieval', 'Meme', 'Music', 'Nature', 'Pixel', 'Relaxing', 'Retro', 'Sci-Fi',
  'Sports', 'Technology', 'Television', 'Vehicle', 'Unspecified',
  '4K', '1080p', '720p', 'Ultrawide Resolution',
  'Audio Responsive', 'Adult',
];

/** 官方已下线的类型标签：出现即剔除（大小写不敏感） */
const REMOVED_TAGS = new Set(['application', '应用']);

function isRemovedTag(name) {
  return REMOVED_TAGS.has(String(name || '').trim().toLowerCase());
}

/**
 * 官方筛选语义（对齐 Wallpaper Engine 客户端）：
 *   • 同一分组内勾选多个 → 逻辑或（命中任意一个即可）
 *   • 不同分组之间       → 逻辑与（必须同时满足）
 *   • 某分组一个都不勾   → 该分组不过滤
 * Steam 的 requiredtags[] 本身只支持「与」，所以组内多选必须拆成多个
 * 「每组合一个标签」的请求，再对结果取并集，才是官方的行为。
 *
 * 返回 { combos: [[tag...], ...], truncated }
 *   truncated=true 表示组合数超过 MAX_TAG_COMBOS，已退化为「每组取第一个标签」。
 */
function normalizeTagGroups(groups) {
  return (Array.isArray(groups) ? groups : [])
    .map((g) => ({
      name: String((g && g.name) || '').trim(),
      tags: Array.from(new Set((Array.isArray(g && g.tags) ? g.tags : [])
        // 兼容 { name } 形式（早期安卓端传的就是对象，会被 String() 变成 "[object Object]"）
        .map((t) => String((t && typeof t === 'object' ? (t.name || t.label || '') : t) || '').trim())))
        .filter((t) => t && !isRemovedTag(t)),
    }))
    .filter((g) => g.name && g.tags.length);
}

function expandTagGroups(groups) {
  const norm = normalizeTagGroups(groups);
  if (!norm.length) return { combos: [[]], truncated: false };

  let combos = [[]];
  for (const g of norm) {
    // 组合爆炸：退化成「每组取第一个标签」的一个交集组合（组间仍然是「与」）。
    // 不能展开成「每组各自一个组合」——那会被 browseUncached 当成并集，反而丢掉其他分组
    // 的条件（例如年龄分级 Everyone 被 Genre 的单标签请求绕开）。
    if (combos.length * g.tags.length > MAX_TAG_COMBOS) {
      return { combos: [norm.map((x) => x.tags[0])], truncated: true };
    }
    const next = [];
    for (const base of combos) for (const t of g.tags) next.push(base.concat([t]));
    combos = next;
  }
  return { combos, truncated: false };
}


/** 组内「或」展开后允许的组合数上限（每个组合要发一次请求）：超过就退化 */
const MAX_TAG_COMBOS = 8;
/** Steam 工坊页面单次查询最多可靠带 8 个 requiredtags[] */
const MAX_TAGS_PER_QUERY = 8;
/** 筛选参数硬上限：防止把超长 JSON / 标签塞进 GET query 或上游请求 */
const MAX_FILTER_GROUPS = 8;
const MAX_FILTER_TAGS = 200;
const MAX_FILTER_TEXT = 80;

function badFilter(message) {
  const err = new Error(message);
  err.code = 'BAD_FILTERS';
  err.statusCode = 400;
  return err;
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function normalizeTagText(t) {
  if (typeof t === 'string') return t.trim();
  if (isPlainObject(t)) return String(t.name || t.label || '').trim();
  return '';
}

/**
 * 解析并校验 /api/browse 的 groups 参数。
 * - 空串或 [] = 用户主动清空筛选（合法，表示不加标签条件）；
 * - 非法 JSON、非数组、空分组、空标签、超限一律抛 BAD_FILTERS，绝不静默降级成无筛选。
 * 返回规范化后的 [{ name, tags: [] }]，同时作为 browse 缓存 key 的稳定输入。
 */
function parseFilterGroups(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badFilter('groups 不是合法 JSON');
  }
  if (!Array.isArray(parsed)) throw badFilter('groups 必须是数组');
  if (!parsed.length) return [];
  if (parsed.length > MAX_FILTER_GROUPS) throw badFilter(`筛选分组过多（最多 ${MAX_FILTER_GROUPS} 个）`);
  let total = 0;
  for (const g of parsed) {
    if (!isPlainObject(g)) throw badFilter('筛选分组格式不对');
    const name = String(g.name || '').trim();
    if (!name) throw badFilter('筛选分组缺少名称');
    if (name.length > MAX_FILTER_TEXT) throw badFilter('筛选分组名称过长');
    if (!Array.isArray(g.tags) || !g.tags.length) throw badFilter(`分组「${name}」缺少标签`);
    if (g.tags.length > MAX_FILTER_TAGS) throw badFilter(`分组「${name}」标签过多`);
    for (const t of g.tags) {
      const tag = normalizeTagText(t);
      if (!tag) throw badFilter(`分组「${name}」包含无效标签`);
      if (tag.length > MAX_FILTER_TEXT) throw badFilter(`分组「${name}」有标签过长`);
    }
    total += g.tags.length;
    if (total > MAX_FILTER_TAGS) throw badFilter(`筛选标签总数过多（最多 ${MAX_FILTER_TAGS} 个）`);
  }
  const norm = normalizeTagGroups(parsed);
  if (!norm.length) throw badFilter('没有任何有效筛选标签');
  return norm;
}

/** 旧版 tags=a,b,c 参数：仍然支持，但同样做数量/长度校验 */
function parseLegacyTags(raw) {
  const tags = String(raw == null ? '' : raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (tags.length > MAX_TAGS_PER_QUERY) throw badFilter(`筛选标签最多 ${MAX_TAGS_PER_QUERY} 个`);
  for (const t of tags) {
    if (t.length > MAX_FILTER_TEXT) throw badFilter('筛选标签过长');
  }
  return tags;
}

function normalizeBrowseTags(tags) {
  const rawList = (Array.isArray(tags) ? tags : [tags]).map((t) => normalizeTagText(t)).filter(Boolean);
  const list = rawList.filter((t) => !isRemovedTag(t));
  if (rawList.length && !list.length) throw badFilter('筛选标签均已下线，请重新选择');
  if (list.length > MAX_TAGS_PER_QUERY) {
    throw badFilter(`筛选标签最多 ${MAX_TAGS_PER_QUERY} 个（当前 ${list.length} 个），请减少勾选`);
  }
  return list;
}

function mapLookup(map, key, fallback) {
  const k = String(key == null ? '' : key);
  return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : fallback;
}

/** 单次连续翻页的上限（页），防止误传参数把社区站刷爆 */
const MAX_DEEP_PAGES = 8;

/** 常见实体 + 数字/十六进制实体解码；解不出的保持原样，别把用户的字吃掉 */
function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => {
      const n = Number.parseInt(h, 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    })
    .replace(/&#(\d+);/g, (m, d) => {
      const n = Number.parseInt(d, 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 工坊文本（标题/描述/作者/标签）统一清洗成纯文本。
 *
 * 必须**先解实体、再删标签**：反过来的话 `&lt;img src=x onerror=…&gt;` 会先躲过
 * 标签过滤、再被还原成真标签，等于假清洗。两层转义（`&amp;lt;`）再跑一轮，
 * 固定两轮，避免构造出的无限嵌套。标签只认「< 后面紧跟字母」的形态，
 * 这样正文里的「1 < 2」不会被误删。
 */
function cleanText(v) {
  let s = String(v == null ? '' : v);
  if (!s) return '';
  s = s.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  for (let i = 0; i < 2; i++) {
    s = decodeEntities(s)
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?[a-z][^<>]*>/gi, '');
  }
  return s
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseTotal(html) {
  const m1 = html.match(/Showing\s+[\d,]+-[\d,]+\s+of\s+([\d,]+)/i);
  if (m1) return parseInt(m1[1].replace(/,/g, ''), 10);
  const m2 = html.match(/共\s*([\d,]+)\s*(?:项|条|个)/);
  if (m2) return parseInt(m2[1].replace(/,/g, ''), 10);
  const m3 = html.match(/workshopBrowsePagingInfo[^>]*>([\s\S]{0,200}?)<\/div>/i);
  if (m3) {
    const n = m3[1].match(/([\d,]+)\s*(entries|项|条)/i);
    if (n) return parseInt(n[1].replace(/,/g, ''), 10);
  }
  return 0;
}

/** 递归下钻：在任意嵌套结构/JSON 字符串里找到 results 数组 */
function deepFindResults(node, depth = 0) {
  if (depth > 10 || node === null || node === undefined) return null;
  if (typeof node === 'string') {
    const t = node.trim();
    if (t.length > 2 && (t[0] === '{' || t[0] === '[')) {
      try {
        return deepFindResults(JSON.parse(t), depth + 1);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (Array.isArray(node)) {
    if (node.length && node[0] && typeof node[0] === 'object' && node[0].publishedfileid) {
      return { results: node, total: 0 };
    }
    for (const v of node) {
      const r = deepFindResults(v, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof node === 'object') {
    if (Array.isArray(node.results) && node.results.length && node.results[0] && node.results[0].publishedfileid) {
      return { results: node.results, total: parseInt(node.total_count, 10) || 0 };
    }
    for (const v of Object.values(node)) {
      const r = deepFindResults(v, depth + 1);
      if (r) return r;
    }
  }
  return null;
}

/**
 * 新版创意工坊页面把 SSR 状态放在
 * <script type="application/json" id="valve-ssr-data">，里面 loaderData 是嵌套 JSON 字符串，
 * 最深处才有 results 数组（publishedfileid / title / preview_url / tags / file_size）。
 */
function parseSsrResults(html) {
  const blocks = [];
  const preferred = html.match(/<script[^>]*id="valve-ssr-data"[^>]*>([\s\S]*?)<\/script>/i);
  if (preferred) blocks.push(preferred[1]);
  for (const m of html.matchAll(/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (!blocks.includes(m[1])) blocks.push(m[1]);
  }
  for (const raw of blocks) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const found = deepFindResults(parsed);
    if (found && found.results.length) return found;
  }
  return null;
}

/** 把内嵌结果的字段归一化。SSR 的 title/description 是工坊作者写的原文（含 HTML），必须清洗后再下发 */
function normalizeSsrItem(d) {
  const tags = (d.tags || [])
    .map((t) => cleanText(typeof t === 'string' ? t : (t.display_name || t.tag)))
    .filter(Boolean);
  return {
    id: String(d.publishedfileid),
    title: cleanText(d.title) || `壁纸 ${d.publishedfileid}`,
    preview: d.preview_url || '',
    author: '',
    creator: cleanText(d.creator),
    description: cleanText(d.short_description || d.description),
    subscriptions: d.subscriptions || d.lifetime_subscriptions || 0,
    favorited: d.favorited || d.lifetime_favorited || 0,
    views: d.views || 0,
    fileSize: parseInt(d.file_size, 10) || 0,
    timeUpdated: d.time_updated || 0,
    timeCreated: d.time_created || 0,
    tags,
    appId: d.consumer_appid || APP_ID,
  };
}

/** 从 browse 页面 HTML 里提取条目卡片（新结构优先，旧结构兜底） */
function parseBrowseHtml(html) {
  const ssr = parseSsrResults(html);
  if (ssr) {
    return { items: ssr.results.map(normalizeSsrItem), total: ssr.total, legacy: false };
  }
  const items = [];
  const seen = new Set();
  const re = /data-publishedfileid="(\d+)"/g;
  const marks = [];
  let m;
  while ((m = re.exec(html))) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    marks.push({ id: m[1], index: m.index });
  }
  for (let i = 0; i < marks.length; i++) {
    const cur = marks[i];
    const end = i + 1 < marks.length ? marks[i + 1].index : Math.min(html.length, cur.index + 3400);
    // 条目内容一定在 data-publishedfileid 之后，避免把上一条的标题读进来
    const block = html.slice(cur.index, Math.max(end, cur.index + 400));
    const title = block.match(/class="workshopItemTitle[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const img = block.match(/class="workshopItemPreviewImage[^"]*"[^>]*src="([^"]+)"/i)
      || block.match(/src="(https:\/\/images\.steamusercontent\.com[^"]+)"/i)
      || block.match(/src="([^"]+\.(?:jpg|png|gif|jpeg))"/i);
    const author = block.match(/class="workshopItemAuthorName[^"]*"[\s\S]{0,1000}?<a[^>]*>([\s\S]*?)<\/a>/i);
    items.push({
      id: cur.id,
      title: title ? cleanText(title[1]) : '',
      preview: img ? cleanText(img[1]) : '',
      author: author ? cleanText(author[1]) : '',
    });
  }
  return { items, total: parseTotal(html), legacy: true };
}

/** 批量取详情（无需 API key） */
async function getFileDetails(ids) {
  // 只会拼进表单参数，但仍统一按数字过滤：避免调用方把任意串塞进请求
  const uniq = Array.from(new Set((ids || []).map((v) => String(v).trim()).filter(require('./guard').isValidItemId)));
  if (!uniq.length) return [];
  const parts = [`itemcount=${uniq.length}`];
  uniq.forEach((id, i) => parts.push(`publishedfileids[${i}]=${id}`));
  const text = await net.postForm(
    'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/',
    parts,
    { timeout: 15000, totalTimeout: 20_000, retries: 0 }
  );
  const data = JSON.parse(text);
  const list = (data && data.response && data.response.publishedfiledetails) || [];
  return list.filter((d) => d && d.result === 1);
}

/** API 返回的字段同样来自工坊作者，和 HTML 路径一样清洗后再给上层合并 */
function normalizeDetail(d, hint = {}) {
  return {
    id: String(d.publishedfileid || hint.id || ''),
    title: cleanText(d.title) || hint.title || `壁纸 ${d.publishedfileid}`,
    preview: d.preview_url || hint.preview || '',
    author: hint.author || '',
    creator: cleanText(d.creator),
    description: cleanText(d.short_description || d.description),
    subscriptions: d.lifetime_subscriptions || d.subscriptions || 0,
    favorited: d.lifetime_favorited || d.favorited || 0,
    views: d.views || 0,
    fileSize: d.file_size || 0,
    timeUpdated: d.time_updated || 0,
    timeCreated: d.time_created || 0,
    tags: (d.tags || [])
      .map((t) => cleanText(typeof t === 'string' ? t : t.tag))
      .filter(Boolean),
    appId: d.consumer_appid || d.appid || APP_ID,
  };
}

/** 单条详情（含社区页面上的描述/作者）。strict=true 时，查不到条目直接报错。 */
async function getItemDetail(id, opts = {}) {
  // id 会被拼进社区页 URL，只接受纯数字
  id = require('./guard').assertItemId(id);
  await ensureWebLogin();
  const scope = !net.hasLoginCookie() ? 'anon' : 'account';
  const key = JSON.stringify([
    scope,
    scope === 'account' ? net.loginCookieFingerprint() : '',
    id,
    !!opts.strict,   // strict 会抛错，不能和懒加载那次的结果混用
  ]);
  const r = await detailMemo.run(key, () => getItemDetailUncached(id, opts, key));
  const out = Object.assign({}, r.value);
  // 两路都失败时这里只剩一个「壁纸 <id>」的空壳：别把它缓存 4 分钟，
  // 否则用户重试一次也还是空壳（网络恢复后要能立刻成功）。
  const thin = !out.fileSize && !out.timeUpdated && !out.timeCreated;
  // partial：详情页 HTML 还没回来就先返回了基础数据。这种结果也不能进缓存，
  // 不然接下来 4 分钟里每次打开都少描述/作者；后台那份拿到后会自己写进 memo。
  const partial = !!out.partial;
  if ((thin || partial) && r.state === 'miss') detailMemo.delete(key);
  // partial 要传给客户端：客户端据此不把「缺描述/作者」的详情放进本地缓存，下次打开会重新拉全
  if (partial) out.partial = true;
  else delete out.partial;
  if (r.state !== 'miss') out.cached = r.state;
  return out;
}

/** 真正去抓的那一层（不含缓存）；id 已由 getItemDetail 归一化 */
async function getItemDetailUncached(id, opts = {}, memoKey = '') {
  // 基础数据（Web API）和详情页 HTML 互不依赖，串行跑等于白等一次跨境请求：
  // HTML 那路在国内 5–10 秒是常态。两路各自兜底，失败语义与串行版本一致。
  const htmlCooling = Date.now() < htmlCooldownUntil;
  /** 详情页那一路（可能被 429 冷却直接短路） */
  const htmlPromise = htmlCooling
    ? Promise.resolve({ ok: false, e: Object.assign(new Error('社区页 429 冷却中，先用基础数据'), { cooling: true }) })
    : net.getText(`https://steamcommunity.com/sharedfiles/filedetails/?id=${id}`, {
      timeout: 12000,
      totalTimeout: 20_000,
      retries: 0,
      headers: { Cookie: net.steamCookie(), 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
    }).then((text) => ({ ok: true, text }), (e) => ({ ok: false, e }));

  const basePromise = getFileDetails([id]).then((list) => ({ ok: true, list }), (e) => ({ ok: false, e }));
  // 详情页只是「描述/作者/更多标签」，缺了它页面照样能开。跨境链路下它动辄 5 s，
  // 所以给它一个软期限：超时先用基础数据把页面放出来，HTML 到了再回填缓存。
  // strict（按 id 精确搜索）不走软期限，那种请求要的是「有没有这个条目」的确定答案。
  const soft = opts.strict ? 0 : DETAIL_HTML_SOFT_WAIT_MS;
  let softTimer = null;
  const softHit = soft
    ? new Promise((resolve) => { softTimer = setTimeout(() => resolve({ ok: false, e: { soft: true } }), soft); })
    : null;
  /** @type {[any, any]} 两路各自 {ok, ...}，形状不同，narrowing 交给下面的 if */
  const [baseRes, htmlRes] = /** @type {any} */ (await Promise.all([
    basePromise,
    softHit ? Promise.race([htmlPromise, softHit]) : htmlPromise,
  ]));
  if (softTimer) clearTimeout(softTimer);
  const htmlLate = !!(htmlRes.e && htmlRes.e.soft);

  let base = null;
  let baseFailed = false;
  if (baseRes.ok) {
    base = baseRes.list[0] || null;
  } else {
    baseFailed = true;
    warnOnce('workshop.detail.base', '工坊详情基础数据获取失败', baseRes.e);
  }

  // 详情页 HTML 的结果（可能这次还没到）：解析并合并到基础数据上
  const applyHtml = (html) => {
    if (!html) return {};
    const fromHtml = {};
    const t = html.match(/<div class="workshopItemTitle">([^<]+)<\/div>/);
    if (t) fromHtml.title = cleanText(t[1]);
    const img = html.match(/id="previewImageMain"[^>]+src="([^"]+)"/) || html.match(/id="previewImage"[^>]+src="([^"]+)"/);
    if (img) fromHtml.preview = img[1];
    const desc = html.match(/id="highlightContent"[^>]*>([\s\S]*?)<\/div>/) || html.match(/class="workshopItemDescription[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    if (desc) fromHtml.description = cleanText(desc[1]);
    const author = html.match(/class="friendBlockContent"[^>]*>\s*([\s\S]*?)<br/i) || html.match(/class="workshopItemAuthorName[^"]*"[\s\S]{0,600}?<a[^>]*>([\s\S]*?)<\/a>/i);
    if (author) fromHtml.author = cleanText(author[1]);
    const tags = [];
    for (const [, tag] of html.matchAll(/class="[^"]*workshopTagFilterItem[^"]*"[^>]*>\s*([^<]+)\s*<\/a>/g)) {
      const v = cleanText(tag);
      if (v && !tags.includes(v)) tags.push(v);
    }
    fromHtml.tags = tags;
    return fromHtml;
  };
  const mergeHtml = (fromHtml) => {
    const merged = normalizeDetail(
      Object.assign({ publishedfileid: id }, base || {}),
      { id, title: fromHtml.title, preview: fromHtml.preview }
    );
    if (fromHtml.description) merged.description = fromHtml.description;
    if (fromHtml.author) merged.author = fromHtml.author;
    if (fromHtml.tags && fromHtml.tags.length) merged.tags = fromHtml.tags;
    return merged;
  };

  /** 详情页这一路的失败处理（429 冷却 / 告警）；软期限到期时也会在后台补跑 */
  const noteHtmlFailure = (e) => {
    if (isRateLimited(e)) {
      // 连续被限流时指数退避（60 s → 120 → … → 480 s）：诊断包里一次浏览会连着刷出
      // 四五条「被限流」，说明 60 s 一到就去撞同一面墙，白白多一轮网络请求与界面刷新
      const waitMs = DETAIL_429_COOLDOWN_MS * htmlBackoff;
      htmlCooldownUntil = Date.now() + waitMs;
      console.log(`  工坊详情页被限流（HTTP 429），${waitMs / 1000} s 内只用基础数据`);
      htmlBackoff = Math.min(8, htmlBackoff * 2);
    } else if (e && e.cooling) {
      // 冷却期内是我们自己主动不拉 HTML，不是抓取失败，别打告警污染日志
    } else {
      // 国内网络常失败；基础数据还在时只是少了描述/作者，留一行便于区分「没抓到」和「条目不存在」
      warnOnce('workshop.detail.html', '工坊详情页 HTML 拉取失败，改用基础信息', e);
    }
  };

  let html = '';
  if (htmlRes.ok) {
    html = htmlRes.text;
    htmlBackoff = 1;   // 恢复了就把退避清零，下次再被限流从 60 s 起
  } else if (htmlLate) {
    // 软期限到期：先把基础数据放出去，HTML 到了再回填 memo，下一次打开就是全的
    if (memoKey) {
      /** @type {Promise<any>} */
      const lateHtml = htmlPromise;
      lateHtml.then((late) => {
        if (late && late.ok) {
          htmlBackoff = 1;
          const filled = mergeHtml(applyHtml(late.text));
          if (!opts.strict) detailMemo.set(memoKey, filled);
        } else if (late && late.e) {
          noteHtmlFailure(late.e);
        }
      }).catch(() => {});
    }
    warnOnce('workshop.detail.htmlslow', `工坊详情页 HTML 超过 ${DETAIL_HTML_SOFT_WAIT_MS} ms，先用基础数据返回（后台继续取）`);
  } else {
    noteHtmlFailure(htmlRes.e);
  }

  const fromHtml = applyHtml(html);
  const merged = mergeHtml(fromHtml);
  // 详情页还没到就先放出去了：标上 partial，让上层别把这份「少描述/作者」的结果缓存住
  if (htmlLate) merged.partial = true;
  // 普通详情页允许「先用 id 打开、后面再补」，所以默认不报错；
  // 按 id 精确搜索必须区分「确实没有这个条目」和「网络查不到」。
  if (opts.strict && !base && !fromHtml.title) {
    const err = new Error(baseFailed ? '查询条目失败，请稍后重试' : '没有找到该条目');
    err.statusCode = baseFailed ? 502 : 404;
    err.code = baseFailed ? 'ITEM_LOOKUP_FAILED' : 'ITEM_NOT_FOUND';
    throw err;
  }
  return merged;
}

function buildBrowseUrl({ search = '', sort = 'trend', tags = [], page = 1, perPage = 30, days = 0 }) {
  const browsesort = mapLookup(SORT_MAP, sort, SORT_MAP.trend);
  const qs = [
    `appid=${APP_ID}`,
    `browsesort=${browsesort}`,
    'section=readytouseitems',
    `actualsort=${browsesort}`,
    `p=${page}`,
    `numperpage=${perPage}`,
  ];
  if (search) qs.push(`searchtext=${encodeURIComponent(search)}`);
  // trend 的天数窗必须带上：不发 days 时服务端会自己挑一个窗口，结果就不是选的那个「热门」
  if (browsesort === 'trend') qs.push(`days=${trendDays(days)}`);
  // 标签超过 Steam 上限时必须明确报错；绝不能像以前那样直接不传 requiredtags[]，
  // 否则用户以为在筛选，实际拿到的是全量结果（连带年龄分级也一起失效）。
  const tagList = normalizeBrowseTags(tags);
  for (const t of tagList) qs.push(`requiredtags%5B%5D=${encodeURIComponent(t)}`);
  return `https://steamcommunity.com/workshop/browse/?${qs.join('&')}`;
}

/** 确保爬到的是「登录态」的内容范围（有凭据时自动启用；失败就继续匿名） */
let loginChecked = false;
let loginBusyCheck = null;
let webLoginEpoch = 0;
let loginPending = null;
let loginPendingEpoch = -1;
/** 由 server 注入：下载任务进行中就别再建第二条 CM 连接去换 cookie */
function setLoginBusyCheck(fn) {
  loginBusyCheck = typeof fn === 'function' ? fn : null;
}
function ensureWebLogin(onLog) {
  if (loginChecked) return Promise.resolve();
  const epoch = webLoginEpoch;
  // 同一进程里 browse 与 filters 会同时触发登录态准备：共享同一次 Promise，
  // 避免两个请求各自跑一遍 busy 检查/等待 cookie 刷新。
  if (loginPending && loginPendingEpoch === epoch) return loginPending;
  loginPendingEpoch = epoch;
  const p = (async () => {
    try {
      const webcookie = require('./webcookie');
      const busy = loginBusyCheck ? !!(await loginBusyCheck()) : false;
      const c = await webcookie.getLoginCookie({ onLog, allowFetch: !busy });
      // 等待期间退出/换号：旧账号的 cookie 不能装到新会话上
      if (epoch !== webLoginEpoch) return;
      if (c && c.cookie) {
        net.setLoginCookie(c.cookie);
        loginChecked = true;
      }
    } catch { /* 保持匿名态 */ }
  })().finally(() => {
    if (loginPending === p) { loginPending = null; loginPendingEpoch = -1; }
  });
  loginPending = p;
  return p;
}

/** 换账号 / 重新登录后重新取一次登录态 */
function resetWebLogin() {
  webLoginEpoch++;
  loginChecked = false;
  net.setLoginCookie('');
  clearBrowseCache();   // 换号后旧号的浏览结果不能留给新号
  clearDetailCache();   // 详情同理（含 429 冷却，新号重新开始）
}

/**
 * 创意工坊请求闸门：同一时刻只放一条上游请求出去。
 *
 * 账号 cookie 只有一份，两个请求前后脚打到 steamcommunity.com，Steam 很容易直接回一个
 * 「解析不到任何条目」的空页。beta.8 诊断包里 13:02 那次首屏 0 条就是这么来的：
 * filters 的后台刷新和 browse 在 20ms 内各打了一次，browse 被拦成了空列表。
 *
 * maxWaitMs 是「最多等别人多久」：等不到也放行，宁可偶发并发，也不要让用户卡在加载中。
 */
let workshopActive = 0;
/** @type {Array<{rank:number, seq:number, grant:Function}>} */
const workshopWaiters = [];
let workshopSeq = 0;
// 前台浏览（用户正在等）优先于后台筛选/标签刷新：后台任务如果把唯一的上游
// 请求闸门占上十几秒，browse 等锁超时后并发出去，Steam 会回空页（首屏 0 条）。
const WORKSHOP_RANK = { high: 0, normal: 1, low: 2 };
function pickWorkshopWaiter() {
  if (!workshopWaiters.length) return null;
  let best = 0;
  for (let i = 1; i < workshopWaiters.length; i++) {
    const a = workshopWaiters[i];
    const b = workshopWaiters[best];
    if (a.rank < b.rank || (a.rank === b.rank && a.seq < b.seq)) best = i;
  }
  return workshopWaiters.splice(best, 1)[0];
}
function acquireWorkshop(maxWaitMs = 10000, priority = 'normal') {
  return new Promise((resolve) => {
    let settled = false;
    let released = false;
    let timer = null;
    const release = () => {
      if (released) return;
      released = true;
      if (workshopActive > 0) workshopActive--;
      const next = pickWorkshopWaiter();
      if (next) next.grant();
    };
    const grant = () => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      workshopActive++;
      resolve(release);
    };
    if (workshopActive === 0) return grant();
    const waiter = { rank: WORKSHOP_RANK[priority] ?? 1, seq: ++workshopSeq, grant };
    workshopWaiters.push(waiter);
    timer = setTimeout(() => {
      timer = null;
      if (settled) return;
      const i = workshopWaiters.indexOf(waiter);
      if (i >= 0) workshopWaiters.splice(i, 1);
      grant();
    }, Math.max(0, maxWaitMs));
  });
}

async function withWorkshopLock(fn, maxWaitMs = 10000, priority = 'normal') {
  const release = await acquireWorkshop(maxWaitMs, priority);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** 单页/单次工坊请求的硬上限：socket 的 timeout 只是空闲超时，慢速滴漏时仍可能拖到一分多钟 */
const BROWSE_REQUEST_TOTAL_MS = 22_000;

async function browseHtmlOnce(opts) {
  const url = buildBrowseUrl(opts);
  const html = await withWorkshopLock(() => net.getText(url, {
    timeout: 20000,
    totalTimeout: BROWSE_REQUEST_TOTAL_MS,
    retries: 0,
    headers: {
      Cookie: net.steamCookie({ anon: !!opts.anon }),
      'Accept-Language': opts.lang === 'en' ? 'en-US,en;q=0.9' : 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  }), 12000, 'high');
  const parsed = parseBrowseHtml(html);
  const hints = parsed.items;
  if (!hints.length) {
    return { items: [], total: 0, backend: 'html', url, warning: '页面未解析到任何条目（可能被网络/风控拦截，或没有匹配结果）' };
  }
  // 新版页面内嵌结果已包含标题/预览/标签/体积，无需再调详情接口
  if (!parsed.legacy) {
    // Steam 现在固定一页返回 30 条，这里按请求的 perPage 截断，保证翻页逻辑正确
    const items = hints.slice(0, opts.perPage || 30);
    return { items, total: parsed.total || hints.length, backend: 'html-ssr', url };
  }
  let details = [];
  try {
    details = await getFileDetails(hints.map((h) => h.id));
  } catch { /* 详情接口失败时退回卡片信息 */ }
  const map = new Map(details.map((d) => [String(d.publishedfileid), d]));
  const items = hints.map((h) => normalizeDetail(Object.assign({ publishedfileid: h.id }, map.get(h.id) || {}), h));
  return { items, total: parsed.total || items.length, backend: 'html', url };
}

/**
 * HTML 抓取模式（连续多页）
 * 社区页面一页固定 30 条、没有「无限滚动」，客户端却能一直滚到底，
 * 所以这里按 pages 连续翻页并合并去重（单次上限 MAX_DEEP_PAGES 页）。
 */
async function browseHtml(opts) {
  const pages = Math.max(1, Math.min(MAX_DEEP_PAGES, parseInt(opts.pages, 10) || 1));
  const firstPage = Math.max(1, parseInt(opts.page, 10) || 1);
  const perPage = opts.perPage || 30;
  if (pages === 1) return browseHtmlOnce({ ...opts, page: firstPage, perPage });

  const seen = new Set();
  const items = [];
  let total = 0;
  let backend = 'html-ssr';
  let warning = '';
  let fetched = 0;
  for (let i = 0; i < pages; i++) {
    const p = firstPage + i;
    let once;
    try {
      once = await browseHtmlOnce({ ...opts, page: p, perPage: perPage * pages });
    } catch (e) {
      warning = warning || `第 ${p} 页抓取失败（${e.message}）`;
      break;
    }
    if (once.backend) backend = once.backend;
    if (once.total) total = Math.max(total, once.total);
    if (once.warning && !warning) warning = once.warning;
    fetched++;
    for (const it of once.items) {
      if (!it || !it.id || seen.has(it.id)) continue;
      seen.add(it.id);
      items.push(it);
    }
    if (once.items.length < 30) break; // 已经到最后一页
    if (i < pages - 1) await new Promise((r) => setTimeout(r, 600)); // 别把社区站请求打太急
  }
  return {
    items: items.slice(0, perPage * pages),
    total: total || items.length,
    backend,
    url: buildBrowseUrl({ ...opts, page: firstPage }),
    warning,
    pagesFetched: fetched,
    pageStart: firstPage,
    pageEnd: firstPage + fetched - 1,
  };
}

/** QueryFiles 模式（需要 key） */
async function browseApi(opts) {
  const { search = '', sort = 'trend', tags = [], page = 1, perPage = 30, days = 0 } = opts;
  // Steam 的 numperpage 上限是 100，网页模式只有 30
  const numperpage = Math.max(1, Math.min(100, parseInt(perPage, 10) || 30));
  const pages = Math.max(1, Math.min(MAX_DEEP_PAGES, parseInt(opts.pages, 10) || 1));
  const startPage = Math.max(1, parseInt(page, 10) || 1);
  const tagList = normalizeBrowseTags(tags);

  const items = [];
  const seen = new Set();
  let total = 0;
  for (let i = 0; i < pages; i++) {
    const fields = [`key=${encodeURIComponent(config.API_KEY)}`, `appid=${APP_ID}`,
      `query_type=${mapLookup(QUERY_TYPE_MAP, sort, 3)}`, `page=${startPage + i}`, `numperpage=${numperpage}`,
      'return_metadata=1', 'return_short_description=1'];
    if (search) fields.push(`search_text=${encodeURIComponent(search)}`);
    // 同上：QueryFiles 的 trend 也靠 days 定时间窗，缺了就按默认窗口算
    if (sort === 'trend') fields.push(`days=${trendDays(days)}`);
    for (const t of tagList) fields.push(`requiredtags[]=${encodeURIComponent(t)}`);

    const text = await withWorkshopLock(() => net.postForm('https://api.steampowered.com/IPublishedFileService/QueryFiles/v1/', fields, { timeout: 25000, totalTimeout: BROWSE_REQUEST_TOTAL_MS, retries: 0 }), 12000, 'high');
    const data = JSON.parse(text);
    const resp = (data && data.response) || {};
    if (resp.total) total = Math.max(total, resp.total);
    for (const d of resp.publishedfiledetails || []) {
      const id = String(d.publishedfileid);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        title: d.title || `壁纸 ${id}`,
        preview: d.preview_url || '',
        author: '',
        creator: d.creator || '',
        description: d.short_description || d.description || '',
        subscriptions: d.lifetime_subscriptions || d.subscriptions || 0,
        favorited: d.lifetime_favorited || d.favorited || 0,
        views: d.views || 0,
        fileSize: d.file_size || 0,
        timeUpdated: d.time_updated || 0,
        timeCreated: d.time_created || 0,
        tags: (d.tags || []).map((t) => t.tag).filter((t) => t && !isRemovedTag(t)),
        appId: d.consumer_appid || APP_ID,
      });
    }
    if ((resp.publishedfiledetails || []).length < numperpage) break;
  }
  return {
    items,
    total: total || items.length,
    backend: 'api',
    pagesFetched: pages,
    pageStart: startPage,
    pageEnd: startPage + pages - 1,
  };
}

/** 单个组合的实际抓取（含 API 模式与回退），不含筛选语义 */
async function browseOne(merged) {
  let out;
  if (config.API_KEY) {
    try {
      out = await browseApi(merged);
    } catch (e) {
      const fallback = await browseHtml(merged).catch((e2) => { throw e2; });
      fallback.warning = `QueryFiles 失败（${e.message}），已回退到 HTML 抓取`;
      out = fallback;
    }
  } else {
    out = await browseHtml(merged);
  }
  return out;
}

/**
 * 浏览结果缓存。
 *
 * 界面下拉刷新、切标签、来回翻页都会打同一条 URL，而一次抓取是跨境请求，
 * 真机冷启 2.4 s、热态 1 s 出头，全花在这上面。缓存策略：
 *   - 90 秒内直接复用（用户连点刷新不重复抓）；
 *   - 90 秒~10 分钟内先回旧结果（界面立刻有内容），后台刷新；
 *   - 同 key 并发只发一次真实请求（单飞），避免「狂点刷新打出十条请求被风控」。
 *
 * key 里带上 scope（账号/匿名）与登录 cookie 的账号指纹：换号之后不能拿到上一个号的结果。
 */
const BROWSE_TTL_MS = 90 * 1000;
const BROWSE_STALE_MS = 10 * 60 * 1000;
const browseMemo = new Memo({
  ttlMs: BROWSE_TTL_MS,
  staleMs: BROWSE_STALE_MS,
  max: 24,
  // 空列表 + warning 是「被风控/并发拦成空页」的壳，不是真实结果：不写缓存，
  // 否则 90 秒内每次刷新都拿到 0 条，还把缓存里原本的好结果覆盖掉。
  cacheable: (v) => !(v && v.warning && (!Array.isArray(v.items) || v.items.length === 0)),
});

/** 换账号 / 退出登录时清掉：旧号能看到的私密内容不该留给新号 */
function clearBrowseCache() {
  browseMemo.clear();
}

/**
 * 详情缓存 + 社区页 429 冷却。
 *
 * 详情页 HTML 是跨境请求（国内 5–10 s），而界面从任务卡片回详情、来回点同一条会反复打同一 id；
 * 诊断包里出现过同一批 id 连续 HTTP 429 —— Steam 对 /sharedfiles/filedetails 有频控。
 *   - 同一 id 4 分钟内直接复用（工坊详情变化很慢，4 分钟足够）；
 *   - HTML 撞到 429 后 60 秒内干脆不拉 HTML，只回 Web API 的基础数据：
 *     界面照样能打开，也不去加剧封禁。
 * 429 之外的失败（超时、断网）不进冷却，下一次照常重试。
 */
const DETAIL_TTL_MS = 4 * 60 * 1000;
const DETAIL_429_COOLDOWN_MS = 60 * 1000;
/**
 * 详情页 HTML 的软期限。跨境访问 steamcommunity 详情页 5~10 s 是常态，
 * 而描述/作者只是页面上的一小块：超过这个时间就先用基础数据把页面放出去，
 * HTML 到了再回填缓存（真机上「点进详情卡 5 秒」主要就是这一段）。
 */
const DETAIL_HTML_SOFT_WAIT_MS = 800;
const detailMemo = new Memo({ ttlMs: DETAIL_TTL_MS, staleMs: 0, max: 32 });
let htmlCooldownUntil = 0;
/** 连续 429 的退避倍数：1 = 60 s，最多 8 = 480 s */
let htmlBackoff = 1;

function clearDetailCache() {
  detailMemo.clear();
  htmlCooldownUntil = 0;
  htmlBackoff = 1;
}

function isRateLimited(e) {
  const msg = e && (e.message || e.error) ? String(e.message || e.error) : String(e || '');
  return /\b429\b/.test(msg) || (e && e.statusCode === 429);
}

/**
 * 统一入口
 *  opts: { search, sort, tags, groups, page, perPage, pages, days, anon, onLog }
 *  tags   = 旧参数，等价于「所有标签同属一个分组」（全 AND，保留兼容）
 *  groups = [{ name, tags: [] }]，按官方语义解释：组内「或」、组间「与」、空组不过滤
 *  pages  = 一次连续抓多少页（合并去重后返回），用于对齐客户端「一直往下滚」的效果
 *
 *  返回值多一个 `cached`：'hit' 表示复用的新鲜结果，'stale' 表示先给的旧结果（后台在刷新）。
 */
/**
 * @param {{search?:string, sort?:string, tags?:string[], groups?:any, page?:number,
 *   perPage?:number, pages?:number, days?:number, anon?:boolean, onLog?:Function}} [opts]
 */
async function browse(opts = {}) {
  const merged = Object.assign({ search: '', sort: 'trend', tags: [], groups: null, page: 1, perPage: 30, pages: 1, days: 0 }, opts);
  merged.tags = (merged.tags || []).filter((t) => t && !isRemovedTag(t));
  // anon:true 只用于对比「匿名 vs 账号」抓到的数量差，正常浏览不要传
  if (!merged.anon) await ensureWebLogin(merged.onLog);
  const scope = merged.anon || !net.hasLoginCookie() ? 'anon' : 'account';

  const key = JSON.stringify([
    scope,
    scope === 'account' ? net.loginCookieFingerprint() : '',
    merged.search || '', merged.sort || '', merged.page || 1, merged.perPage || 30,
    merged.pages || 1, merged.days || 0,
    merged.tags || [], merged.groups || null,
  ]);

  const r = await browseMemo.run(key, () => browseUncached(merged));
  const out = Object.assign({}, r.value);
  if (r.state !== 'miss') out.cached = r.state;
  return out;
}

/** 真正去抓的那一层（不含缓存） */
async function browseUncached(merged) {
  const { combos, truncated } = expandTagGroups(merged.groups);
  const notes = [];
  if (truncated) notes.push(`同组勾选过多（超过 ${MAX_TAG_COMBOS} 种组合），已改为每组只取第一个标签`);

  if (combos.length === 1) {
    // 只有一个组合：就是纯交集，走原来的整段连续翻页
    const tags = merged.groups ? combos[0] : merged.tags;
    const out = await browseOne(Object.assign({}, merged, { tags }));
    out.scope = merged.anon || !net.hasLoginCookie() ? 'anon' : 'account'; // 让前端明确显示这次抓到的是「账号范围」还是「匿名范围」
    if (notes.length) out.warning = [out.warning, notes.join('；')].filter(Boolean).join(' · ');
    return out;
  }

  // 组内多选 → 每个组合单独请求一次，再对结果取并集（官方的「组内或」）
  const seen = new Set();
  const items = [];
  let total = 0;
  let backend = '';
  let warning = '';
  let pageStart = merged.page;
  let pageEnd = merged.page;
  if ((parseInt(merged.pages, 10) || 1) > 1) {
    notes.push('多选组合模式下每次只抓 1 页（每个组合各一页）');
  }
  for (const combo of combos) {
    let once;
    try {
      once = await browseOne(Object.assign({}, merged, { tags: combo, pages: 1 }));
    } catch (e) {
      warning = warning || `组合 ${combo.join(' / ')} 抓取失败（${e.message}）`;
      continue;
    }
    if (once.backend) backend = once.backend;
    if (once.total) total = Math.max(total, once.total); // 并集后的真实总值拿不到，用最大组合估
    if (once.warning && !warning) warning = once.warning;
    if (once.pageStart) pageStart = Math.min(pageStart, once.pageStart);
    if (once.pageEnd) pageEnd = Math.max(pageEnd, once.pageEnd);
    for (const it of once.items || []) {
      if (!it || !it.id || seen.has(it.id)) continue;
      seen.add(it.id);
      items.push(it);
    }
  }
  return {
    items,
    total,
    backend: backend || 'html-ssr',
    pageStart,
    pageEnd,
    pagesFetched: 1,
    scope: merged.anon || !net.hasLoginCookie() ? 'anon' : 'account',
    unionCombos: combos.length,
    warning: [`已按官方「组内或 / 组间与」合并 ${combos.length} 个筛选组合`, ...notes, warning]
      .filter(Boolean).join(' · '),
  };
}

/**
 * 从创意工坊页面 SSR 状态里读出官方筛选分组（Type / Age Rating / Genre / Resolution …）。
 * Steam 只在页面状态里给这套定义，没有独立接口，所以解析后缓存。
 */
let filtersCache = { at: 0, data: null, labels: null };
/** 同一次抓取只跑一遍：listen 后会预热，用户进页面时若还在抓就复用同一个 promise */
let filtersInflight = null;
const FILTERS_TTL = 30 * 60 * 1000;
/** 中文对照表拉取失败时，隔一会儿再补，不用等满 30 分钟 */
const LABEL_RETRY_MS = 5 * 60 * 1000;

/**
 * 筛选分组的磁盘缓存。
 *
 * Steam 只在创意工坊页面的 SSR 状态里给这套定义（没有独立接口），冷启动必须跨境抓一次；
 * 弱网/CDN 抖动时 25 秒超时，整块筛选器就空了。分组结构一个月也未必变一次，
 * 所以把上次抓到的结果落盘：启动直接读盘就能用；过期了也先给旧数据，再后台刷新。
 */
const FILTERS_FILE = path.join(config.CACHE_DIR, 'filters.json');
/** 过期后隔多久才允许再踢一次后台刷新（失败也按此退避，免得弱网下每进一次页面就白等 25 秒） */
const REFRESH_MIN_MS = 60 * 1000;
let lastRefreshKick = 0;

/** 读盘：文件不存在/内容坏了都当没有，下次抓成功会重建 */
function readFiltersDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILTERS_FILE, 'utf8'));
    if (!raw || !Array.isArray(raw.groups) || !raw.groups.length) return false;
    filtersCache = {
      at: Number(raw.at) || 0,
      data: raw.groups,
      labels: raw.labels && typeof raw.labels === 'object' ? raw.labels : null,
    };
    return true;
  } catch {
    return false;
  }
}

/** 落盘用临时文件 + rename：写到一半被杀也不会留下半个 JSON */
function writeFiltersDisk() {
  if (!filtersCache.data) return;
  try {
    fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    const tmp = `${FILTERS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      v: 1,
      at: filtersCache.at,
      groups: filtersCache.data,
      labels: filtersCache.labels,
    }));
    fs.renameSync(tmp, FILTERS_FILE);
  } catch { /* 落盘失败不影响本次使用，下次成功再写 */ }
}

/** 内置兜底快照（src/filters-snapshot.json）：新装/清数据且从没联网成功过时，至少让筛选器有东西可点 */
function loadBuiltinFilters() {
  const src = require('./filters-snapshot.json');
  return (Array.isArray(src.groups) ? src.groups : [])
    .map((g) => ({
      name: String((g && g.name) || ''),
      element: g && g.element === 'checkbox' ? 'checkbox' : 'select',
      tags: (Array.isArray(g && g.tags) ? g.tags : [])
        .map((t) => ({ name: String(t || '').trim(), id: '' }))
        .filter((t) => t.name && !isRemovedTag(t.name)),
    }))
    .filter((g) => g.name && g.tags.length);
}

// 模块加载即读盘：几 KB 的同步读，换来弱网冷启动时筛选器立刻可用。
// 盘里没有（新装/清数据）就用内置快照兜底；at=0 视为过期，照常触发后台刷新。
if (!readFiltersDisk()) {
  const builtin = loadBuiltinFilters();
  if (builtin.length) filtersCache = { at: 0, data: builtin, labels: null };
}

/**
 * 官方英文页和中文页的筛选分组/标签是同构的（标签 id 是稳定的数字 id），
 * 用它生成「英文名 → 官方中文名」对照表：译名来自官方，不依赖机翻，也不用维护词表。
 * 只用于显示；请求筛选时仍然传英文原名（requiredtags[] 只认规范 tag 名）。
 */
function sharedTagIds(a, b) {
  const ids = new Set(((a && a.tags) || []).filter((t) => t && t.id).map((t) => String(t.id)));
  if (!ids.size) return 0;
  let n = 0;
  for (const t of ((b && b.tags) || [])) {
    if (t && t.id && ids.has(String(t.id))) n++;
  }
  return n;
}

/**
 * 把英、中两组分组配对：优先按「共同 tag id 数量」找最佳匹配，不依赖两边顺序；
 * 完全没有 id 交集的分组退回按剩余顺序配对。
 * 之前按下标硬对齐，中文页分组数量/顺序一变，后面的分组（Asset Type / Asset Genre /
 * Script Type 这几个排在最后的）就整体错位，标签全部对不上。
 */
function pairGroups(enGroups, zhGroups) {
  const pairs = [];
  const usedZh = new Set();
  for (const en of enGroups) {
    let pick = -1;
    let best = 0;
    zhGroups.forEach((zh, i) => {
      if (usedZh.has(i)) return;
      const score = sharedTagIds(en, zh);
      if (score > best) { best = score; pick = i; }
    });
    if (pick >= 0 && best > 0) {
      usedZh.add(pick);
      pairs.push([en, zhGroups[pick]]);
    } else {
      pairs.push([en, null]);
    }
  }
  for (const p of pairs) {
    if (p[1]) continue;
    const idx = zhGroups.findIndex((_, i) => !usedZh.has(i));
    if (idx >= 0) { usedZh.add(idx); p[1] = zhGroups[idx]; }
  }
  return pairs;
}

function buildFilterLabels(enGroups, zhGroups) {
  if (!Array.isArray(enGroups) || !Array.isArray(zhGroups) || !enGroups.length || !zhGroups.length) return null;
  const groups = {};
  const tags = {};
  for (const [en, zh] of pairGroups(enGroups, zhGroups)) {
    if (!en || !zh) continue;
    if (en.name && zh.name && en.name !== zh.name) groups[en.name] = zh.name;
    const enTags = en.tags || [];
    const zhTags = zh.tags || [];
    const zhById = new Map(zhTags.filter((t) => t && t.id).map((t) => [String(t.id), t.name]));
    const sameOrder = zhTags.length === enTags.length;
    for (let j = 0; j < enTags.length; j++) {
      const t = enTags[j];
      if (!t || !t.name) continue;
      // 优先按稳定的 tag id 对齐；没有 id 时退回按顺序对齐（长度一致才敢用）
      let zhName = t.id ? zhById.get(String(t.id)) : null;
      if (!zhName && sameOrder && zhTags[j]) zhName = zhTags[j].name;
      if (zhName && zhName !== t.name) tags[t.name] = zhName;
    }
  }
  if (!Object.keys(groups).length && !Object.keys(tags).length) return null;
  return { groups, tags };
}

async function fetchFilterPage(lang, priority = 'normal') {
  await ensureWebLogin(undefined);
  const cookie = net.steamCookie().replace(/Steam_Language=[^;]*/, `Steam_Language=${lang}`);
  // 后台筛选/中文对照表占着工坊请求闸门时最多给 10 秒预算：
  // 超时就放弃这次刷新继续用旧缓存/内置词表，不能把前台 browse 堵在锁上。
  const low = priority === 'low';
  const html = await withWorkshopLock(() => net.getText(
    `https://steamcommunity.com/app/${APP_ID}/workshop/?l=${lang}`,
    {
      timeout: low ? 8000 : 25000,
      totalTimeout: low ? 10_000 : 30_000,
      retries: low ? 0 : 1,
      headers: {
        Cookie: cookie,
        'Accept-Language': lang === 'english' ? 'en-US,en;q=0.9' : 'zh-CN,zh;q=0.9',
      },
    },
  ), 12000, priority);
  return extractFilterGroups(html);
}

/**
 * 真去抓一次（并发复用同一个 promise），成功后同时刷新内存和磁盘。
 * background=true（有旧缓存时的后台刷新）只先抓英文页并低优先级排队，
 * 中文对照表等筛选可用后再后台补，别占着工坊请求闸门挡住界面的 browse。
 */
function refreshFilters({ background = false } = {}) {
  if (filtersInflight) return filtersInflight;
  lastRefreshKick = Date.now();
  const job = (async () => {
    // 先串行确保登录态，避免两个请求同时去取凭据
    await ensureWebLogin(undefined);
    // 英文页拿规范 tag 名；中文页只用来生成显示用的对照表，抓不到不影响筛选本身
    const groups = await fetchFilterPage('english', background ? 'low' : 'normal');
    if (!groups) throw new Error('创意工坊页面结构变化，未能解析出筛选分组');
    filtersCache = { at: Date.now(), data: groups, labels: filtersCache.labels || null };
    writeFiltersDisk();
    if (background) {
      refreshLabels(groups, 'low').catch(() => {});
      return filtersCache;
    }
    const zhGroups = await fetchFilterPage('schinese', 'low').catch(() => null);
    const labels = buildFilterLabels(groups, zhGroups);
    if (labels) {
      filtersCache = { at: Date.now(), data: groups, labels };
      writeFiltersDisk();
    }
    return filtersCache;
  })();
  filtersInflight = job;
  const clear = () => { if (filtersInflight === job) filtersInflight = null; };
  job.then(clear, clear);
  return job;
}

/**
 * 给 HTTP 层用的状态版：除了分组，还告诉前端拿到的是不是旧数据。
 * stale=true 表示「先返回了缓存，后台正在刷新」，前端可稍后再拉一次。
 */
async function getFiltersState({ force = false } = {}) {
  const now = Date.now();
  const fresh = filtersCache.data && now - filtersCache.at < FILTERS_TTL;
  if (!force && fresh) {
    // 分组有了但中文对照表还没拿到（上次中文页抓失败）：过几分钟再补一次
    if (!filtersCache.labels && now - filtersCache.at > LABEL_RETRY_MS) {
      refreshLabels(filtersCache.data, 'low').catch(() => {});
    }
    return { groups: filtersCache.data, labels: filtersCache.labels, stale: false, at: filtersCache.at };
  }
  // 有旧分组（内存或上次落盘的）：先给旧的，后台补新的，别让用户干等一次 25 秒超时
  if (!force && filtersCache.data) {
    if (!filtersInflight && now - lastRefreshKick > REFRESH_MIN_MS) {
      refreshFilters({ background: true }).catch(() => {});
    }
    return { groups: filtersCache.data, labels: filtersCache.labels, stale: true, at: filtersCache.at };
  }
  // 一点数据都没有：只能等这次抓取（失败由调用方转 502）
  const st = await refreshFilters();
  return { groups: st.data, labels: st.labels, stale: false, at: st.at };
}

async function getFilters({ force = false } = {}) {
  return (await getFiltersState({ force })).groups;
}

/** 抓取抛错时的兜底：手里还有任何旧分组就返回，别让筛选器整块空掉 */
function getFiltersCached() {
  if (!filtersCache.data) return null;
  return { groups: filtersCache.data, labels: filtersCache.labels, at: filtersCache.at };
}

/** 单独补抓中文页，不阻塞筛选返回 */
async function refreshLabels(groups, priority = 'low') {
  try {
    const zhGroups = await fetchFilterPage('schinese', priority);
    const labels = buildFilterLabels(groups || [], zhGroups);
    if (labels && filtersCache.data) {
      filtersCache.labels = labels;
      writeFiltersDisk();
    }
  } catch { /* 中文页抓不到就继续用内置词表兜底 */ }
}

function getFilterLabels() {
  return filtersCache.labels || null;
}

function extractFilterGroups(html) {
  const m = html.match(/<script[^>]*id="valve-ssr-data"[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  let data;
  try { data = JSON.parse(m[1]); } catch { return null; }

  // queryData 本身是 JSON 字符串，第 8 个 query 是「可立即使用的物品」这一页
  let qd = data.renderContext && data.renderContext.queryData;
  if (typeof qd === 'string') { try { qd = JSON.parse(qd); } catch { return null; } }
  const queries = (qd && qd.queries) || [];
  for (const q of queries) {
    const d = q.state && q.state.data;
    if (d && Array.isArray(d.readytouse_tags) && d.readytouse_tags.length) {
      return d.readytouse_tags
        .filter((g) => g && g.name && Array.isArray(g.tags) && g.tags.length)
        .map((g) => ({
          name: g.name,
          element: g.htmlelement === 'checkbox' ? 'checkbox' : 'select',
          // 官方已取消「应用」类型：即使旧页面/缓存里还带着也剔掉
          tags: g.tags
            .filter((t) => t && t.name && !isRemovedTag(t.name))
            .map((t) => ({ name: t.name, id: String(t.id || '') })),
        }))
        .filter((g) => g.tags.length);
    }
  }
  return null;
}


// ---------------------------------------------------------------------------
// 作者主页 / 账号订阅 / 详情评论（只读）
// HTML 结构与工坊列表复用同一套 SSR 解析；所有文本先 cleanText 再返回。
// ---------------------------------------------------------------------------
const STEAM_ID_RE = /^\d{17}$/;
const authorPageMemo = new Memo({ ttlMs: 60_000, staleMs: 0, max: 16 });
const profileMemo = new Memo({ ttlMs: 10 * 60_000, staleMs: 0, max: 16 });
const commentsMemo = new Memo({ ttlMs: 120_000, staleMs: 0, max: 32 });

function assertSteamId(v) {
  const id = String(v == null ? '' : v).trim();
  if (!STEAM_ID_RE.test(id)) {
    const err = new Error('作者 Steam ID 不合法');
    err.statusCode = 400;
    err.code = 'BAD_STEAM_ID';
    throw err;
  }
  return id;
}

async function fetchWorkshopPageHtml(url, opts = {}) {
  const useAccountCookie = opts.account === true && net.hasLoginCookie();
  return withWorkshopLock(() => net.getText(url, {
    timeout: 15000,
    totalTimeout: 22_000,
    retries: 0,
    headers: {
      Cookie: net.steamCookie(useAccountCookie ? {} : { anon: true }),
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  }));
}

async function parseWorkshopPage(html, hintAuthor = '') {
  const parsed = parseBrowseHtml(html);
  const hints = parsed.items || [];
  if (!hints.length) return { items: [], total: parsed.total || 0, backend: 'html', legacy: !!parsed.legacy };
  if (!parsed.legacy) {
    const items = hints.map((it) => Object.assign({}, it, {
      author: it.author || hintAuthor || '',
      creator: it.creator || '',
    }));
    return { items, total: parsed.total || items.length, backend: 'html-ssr', legacy: false };
  }
  let details = [];
  try { details = await getFileDetails(hints.map((h) => h.id)); } catch { /* 详情失败退回卡片数据 */ }
  const map = new Map(details.map((d) => [String(d.publishedfileid), d]));
  const items = hints.map((h) => {
    const it = normalizeDetail(Object.assign({ publishedfileid: h.id }, map.get(h.id) || {}), h);
    if (!it.author) it.author = hintAuthor || '';
    return it;
  });
  return { items, total: parsed.total || items.length, backend: 'html', legacy: true };
}

/** 作者资料（公开 XML，无 API key 也能用；失败时降级为只有 steamId） */
async function getAuthorProfile(steamId) {
  const id = assertSteamId(steamId);
  const r = await profileMemo.run(id, async () => {
    let xml = '';
    try {
      xml = await net.getText(`https://steamcommunity.com/profiles/${id}/?xml=1`, {
        timeout: 8000,
        totalTimeout: 12_000,
        retries: 0,
        headers: { 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      });
    } catch { /* 资料缺失不影响作品列表 */ }
    const pick = (tag) => {
      const m = xml.match(new RegExp(`<${tag}>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))\\s*</${tag}>`, 'i'));
      return m ? cleanText(m[1] != null ? m[1] : m[2]).slice(0, 160) : '';
    };
    return {
      id,
      name: pick('steamID') || pick('realname') || `Steam 用户 ${id}`,
      avatar: pick('avatarFull'),
      onlineState: pick('onlineState'),
      summary: pick('summary').slice(0, 600),
      profileUrl: `https://steamcommunity.com/profiles/${id}/`,
    };
  });
  return r.value;
}

/**
 * 作者主页作品列表（只读）：profiles/<steamId>/myworkshopfiles/?appid=431960
 */
async function getAuthorPage(steamId, page = 1) {
  const id = assertSteamId(steamId);
  const p = Math.max(1, Math.min(50, Number.parseInt(String(page), 10) || 1));
  const pageRes = await authorPageMemo.run(JSON.stringify([id, p]), async () => {
    const profile = await getAuthorProfile(id);
    const url = `https://steamcommunity.com/profiles/${id}/myworkshopfiles/?appid=${APP_ID}&numperpage=30&p=${p}`;
    const html = await fetchWorkshopPageHtml(url, { account: false });
    const parsed = await parseWorkshopPage(html, profile.name);
    const items = parsed.items.slice(0, 30);
    const total = parsed.total || 0;
    const hasMore = items.length >= 30 && (total ? p * 30 < total : p < 50);
    return { profile, items, total, page: p, hasMore, backend: parsed.backend };
  });
  return Object.assign({}, pageRes.value, { cached: pageRes.state !== 'miss' });
}

/**
 * 读取当前登录账号的工坊订阅（只读 HTML 翻页），用于「首次登录后询问是否导入」。
 * 返回原始条目数组；调用方（subs.js）负责去重并保存到本机。
 */
/** 判断返回页是否其实是登录/跳转页（登录态失效时 Steam 会回 200 的登录页，不能当成 0 条订阅） */
function looksLikeLoginPage(html) {
  const h = String(html || '');
  return /id=["']loginForm["']/i.test(h) || /<title>\s*(?:Sign In|登录)/i.test(h);
}

/** 从任意版式的订阅页里抠出 publishedfileid（新老页面结构兜底，随后统一补详情） */
function extractPublishedFileIds(html) {
  const h = String(html || '');
  const seen = new Set();
  const out = [];
  const patterns = [
    /data-publishedfileid=["'](\d{1,20})["']/gi,
    /publishedfileid\\?["']?\s*[:=]\s*\\?["']?(\d{1,20})/gi,
    /sharedfile_(\d{1,20})/gi,
    /[?&]id=(\d{1,20})(?:["'&\s<]|$)/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(h))) {
      const id = m[1];
      if (!require('./guard').isValidItemId(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= 200) return out;
    }
  }
  return out;
}

/** 解析订阅列表一页：先走通用工坊解析，失败时从 HTML/JSON 提取 ID 再用详情接口补齐 */
async function parseSubscriptionPage(html) {
  const parsed = await parseWorkshopPage(html);
  if (parsed.items.length) return parsed;
  const ids = extractPublishedFileIds(html);
  if (!ids.length) return { items: [], total: parsed.total || 0, backend: 'empty' };
  let details = [];
  try { details = await getFileDetails(ids); } catch { /* 详情失败仍用 ID 占位 */ }
  const map = new Map(details.map((d) => [String(d.publishedfileid), d]));
  const items = ids.map((id) => normalizeDetail(Object.assign({ publishedfileid: id }, map.get(id) || {})));
  return { items, total: Math.max(parsed.total || 0, items.length), backend: 'html-ids' };
}

async function fetchMySubscriptions(opts = {}) {
  await ensureWebLogin();
  const cookie = net.steamCookie();
  const steamId = require('./webcookie').steamIdFromCookie(cookie);
  if (!steamId || !STEAM_ID_RE.test(steamId)) {
    const err = new Error('Steam 社区登录态尚未就绪，请稍后再试或重新登录');
    err.statusCode = 409;
    err.code = 'WEB_LOGIN_PENDING';
    throw err;
  }
  const maxPages = Math.max(1, Math.min(20, Number.parseInt(opts.maxPages, 10) || 10));
  const deadline = Date.now() + Math.max(10_000, Math.min(90_000, Number.parseInt(opts.timeoutMs, 10) || 55_000));
  const out = [];
  let pages = 0;
  let total = 0;
  // 首选创意工坊「已订阅」浏览页（与现有浏览解析链路同一套页面结构）；历史个人资料页与 /my/ 作为兜底。
  const pageUrls = (p) => [
    `https://steamcommunity.com/workshop/browse/?appid=${APP_ID}&browsefilter=mysubscriptions&section=readytouseitems&numperpage=30&p=${p}`,
    `https://steamcommunity.com/profiles/${steamId}/myworkshopfiles/?appid=${APP_ID}&browsefilter=mysubscriptions&sortmethod=lastupdated&numperpage=30&p=${p}`,
    `https://steamcommunity.com/my/myworkshopfiles/?appid=${APP_ID}&browsefilter=mysubscriptions&sortmethod=lastupdated&numperpage=30&p=${p}`,
  ];
  for (let p = 1; p <= maxPages; p++) {
    if (Date.now() > deadline) break;
    let parsed = null;
    let sawLogin = false;
    for (const url of pageUrls(p)) {
      const html = await fetchWorkshopPageHtml(url, { account: true });
      if (looksLikeLoginPage(html)) { sawLogin = true; continue; }
      parsed = await parseSubscriptionPage(html);
      if (parsed.items.length) break;
    }
    if (!parsed || !parsed.items.length) {
      if (p === 1 && sawLogin) {
        const err = new Error('Steam 社区登录态已失效，请重新登录后再导入订阅');
        err.statusCode = 401;
        err.code = 'WEB_LOGIN_EXPIRED';
        throw err;
      }
      break;
    }
    pages = p;
    if (parsed.total) total = Math.max(total, parsed.total);
    out.push(...parsed.items);
    if (parsed.items.length < 30) break;
    if (total && out.length >= total) break;
    if (p < maxPages && Date.now() < deadline) await net.sleep(350);
  }
  // 去重（多页边界/兜底解析可能重复），保持首次出现的顺序
  const seen = new Set();
  const items = out.filter((it) => {
    const id = String(it && it.id || '');
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { steamId, items, pages, total: total || items.length };
}

function htmlCommentText(v) {
  // 评论正文允许换行：cleanText 会保留 <br> 转成 \n；限制长度避免异常长文拖垮列表
  return cleanText(v).replace(/\r/g, '').slice(0, 4000).trim();
}

/**
 * 详情页评论（只读，不提供发表/点赞）
 * Steam 社区公开评论渲染接口：/comment/PublishedFile_Public/render/<creator>/<id>/?start=&count=
 */
async function getComments(id, creator, start = 0, count = 20) {
  id = require('./guard').assertItemId(id);
  const cr = assertSteamId(creator);
  const s = Math.max(0, Math.min(10_000, Number.parseInt(String(start), 10) || 0));
  const c = Math.max(1, Math.min(50, Number.parseInt(String(count), 10) || 20));
  const key = JSON.stringify([id, cr, s, c]);
  const r = await commentsMemo.run(key, async () => {
    const url = `https://steamcommunity.com/comment/PublishedFile_Public/render/${cr}/${id}/?start=${s}&count=${c}&oldestfirst=0`;
    const text = await net.getText(url, {
      timeout: 12_000,
      totalTimeout: 18_000,
      retries: 0,
      headers: {
        Cookie: net.steamCookie(),
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
    let data;
    try { data = JSON.parse(text); } catch {
      const err = new Error('评论接口返回了非 JSON 内容（可能被风控拦截）');
      err.statusCode = 502;
      throw err;
    }
    const html = String((data && data.comments_html) || '');
    const total = Math.max(0, Number.parseInt(data && data.total_count, 10) || 0);
    const re = /<div[^>]*class="[^"]*commentthread_comment\b[^"]*"[^>]*id="comment_(\d+)"[^>]*>/g;
    const marks = [];
    let m;
    while ((m = re.exec(html))) marks.push({ id: m[1], index: m.index, end: re.lastIndex });
    const comments = [];
    for (let i = 0; i < marks.length && comments.length < c; i++) {
      const cur = marks[i];
      const block = html.slice(cur.index, i + 1 < marks.length ? marks[i + 1].index : Math.min(html.length, cur.index + 20_000));
      const openTag = html.slice(cur.index, cur.end);
      const author = block.match(/class="commentthread_author_link[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
      const body = block.match(/class="commentthread_comment_text"[^>]*>([\s\S]*?)<\/div>/i);
      const tsMatch = block.match(/data-timestamp="(\d+)"/i);
      const upMatch = block.match(/class="commentthread_upvote_count[^>]*>\s*([^<]*)</i);
      const up = Math.max(0, Number.parseInt(String(upMatch ? upMatch[1] : '').replace(/[^\d]/g, ''), 10) || 0);
      const textVal = htmlCommentText(body ? body[1] : '');
      const hidden = /commentthread_comment_hidden/i.test(openTag) || /commentthread_comment_hidden/i.test(block.slice(0, 600));
      const createdAt = tsMatch ? Math.max(0, Number.parseInt(tsMatch[1], 10) || 0) * 1000 : 0;
      if (!textVal && !hidden) continue;
      comments.push({
        id: cur.id,
        author: author ? cleanText(author[1]).slice(0, 120) : '',
        text: hidden ? '' : textVal,
        hidden,
        upvotes: up,
        createdAt,
      });
    }
    const nextStart = s + comments.length;
    const hasMore = comments.length >= c && nextStart < Math.max(total, nextStart + 1);
    return { comments, start: s, count: c, total, nextStart, hasMore };
  });
  return Object.assign({ ok: true, id, creator: cr }, r.value, { cached: r.state !== 'miss' });
}


module.exports = {
  clearBrowseCache,
  APP_ID,
  POPULAR_TAGS,
  MAX_DEEP_PAGES,
  MAX_TAGS_PER_QUERY,
  MAX_FILTER_GROUPS,
  MAX_FILTER_TAGS,
  MAX_FILTER_TEXT,
  parseFilterGroups,
  parseLegacyTags,
  expandTagGroups,
  isRemovedTag,
  ensureWebLogin,
  setLoginBusyCheck,
  resetWebLogin,
  browse,
  browseHtml,
  trendDays,
  getFilters,
  getFiltersState,
  getFiltersCached,
  readFiltersDisk,
  loadBuiltinFilters,
  getFilterLabels,
  buildFilterLabels,
  getItemDetail,
  getAuthorProfile,
  getAuthorPage,
  fetchMySubscriptions,
  extractPublishedFileIds,
  getComments,
  assertSteamId,
  parseBrowseHtml,
  cleanText,
  buildBrowseUrl,
  extractFilterGroups,
};
