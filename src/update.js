/**
 * 自动更新检查：只查 GitHub 最新 Release，不做静默替换。
 *
 * 安卓正在运行时直接覆盖文件会占用产物；覆盖安装还要过系统安装器。
 * 所以这里只负责“告诉你有没有新版本、差在哪、去哪下”，下载与安装交给浏览器/系统。
 */
const net = require('./net');

const OWNER = 'MacroCN';
const REPO = 'we-mpkg-rs';
const API_LATEST = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
// beta 通道要翻列表：latest 只会给正式版，预发布全被挡在外面
const API_LIST = `https://api.github.com/repos/${OWNER}/${REPO}/releases?per_page=30`;
// 匿名访问 api.github.com 很容易吃 403（限流），应用内检查更新不能赌运气。
// releases.atom 是公开网页源，不用 token、不限流，正式版和预发布都在里面。
const FEED = `https://github.com/${OWNER}/${REPO}/releases.atom`;

let cached = null; // { at, data }
const TTL_MS = 6 * 60 * 60 * 1000;

function currentVersion() {
  try {
    return require('../package.json').version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 只比较 x.y.z；非数字段按 0 处理。
 * 支持 prerelease（2.4.0-beta.1）：核心版本相同则「带 beta 的」比正式版低。
 */
function parseVer(v) {
  const s = String(v || '').replace(/^v/i, '').trim();
  const cut = s.search(/[-+]/);
  const core = cut >= 0 ? s.slice(0, cut) : s;
  const pre = cut >= 0 ? s.slice(cut + 1) : '';
  return { core: core.split('.').map((n) => parseInt(n, 10) || 0), pre };
}

function compare(a, b) {
  const A = parseVer(a);
  const B = parseVer(b);
  for (let i = 0; i < Math.max(A.core.length, B.core.length); i++) {
    const x = A.core[i] || 0;
    const y = B.core[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  if (A.pre === B.pre) return 0;
  if (!A.pre) return 1;   // 正式版高于同版本号的 prerelease
  if (!B.pre) return -1;
  return A.pre.localeCompare(B.pre, 'en', { numeric: true }) > 0 ? 1 : -1;
}

/** 只比核心版本号 */
function coreCompare(a, b) {
  const A = parseVer(a).core;
  const B = parseVer(b).core;
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const x = A[i] || 0;
    const y = B[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function pickAssets(assets) {
  const list = (assets || []).map((a) => ({
    name: a.name,
    size: a.size,
    url: a.browser_download_url,
  }));
  return {
    all: list,
    portable: list.find((a) => /portable.*\.zip$/i.test(a.name)) || null,
    apk: list.find((a) => /\.apk$/i.test(a.name)) || null,
    src: list.find((a) => /src.*\.zip$/i.test(a.name)) || null,
  };
}

function toRelease(j) {
  return {
    tag: j.tag_name,
    name: j.name,
    version: String(j.tag_name || '').replace(/^v/i, ''),
    url: j.html_url,
    notes: j.body || '',
    publishedAt: j.published_at,
    prerelease: !!j.prerelease,
    assets: pickAssets(j.assets),
  };
}

function decodeXml(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 按发布命名规则拼出 APK 直链（workflow 固定叫 we-mpkg-rs-android-<version>.apk） */
function assetsForTag(tag, version) {
  const name = `we-mpkg-rs-android-${version}.apk`;
  const url = `https://github.com/${OWNER}/${REPO}/releases/download/${encodeURIComponent(tag)}/${name}`;
  const list = [{ name, size: null, url }];
  return { all: list, apk: list[0], portable: null, src: null };
}

async function fetchFeed() {
  const body = await net.getText(FEED, { timeout: 12000, cookie: false });
  const entries = [];
  const re = /<entry>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = re.exec(body))) {
    const e = m[1];
    const idm = /<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/.exec(e);
    if (!idm) continue;
    const tag = idm[1].trim();
    const version = tag.replace(/^v/i, '');
    const link = /<link[^>]*href="([^"]+)"/.exec(e);
    const notes = /<content[^>]*>([\s\S]*?)<\/content>/.exec(e);
    const updated = /<updated>([^<]+)<\/updated>/.exec(e);
    entries.push({
      tag,
      name: tag,
      version,
      url: link ? link[1] : `https://github.com/${OWNER}/${REPO}/releases/tag/${tag}`,
      notes: decodeXml(notes ? notes[1] : ''),
      publishedAt: updated ? updated[1] : '',
      prerelease: /-/.test(version),
      assets: assetsForTag(tag, version),
    });
  }
  if (!entries.length) throw new Error('releases.atom 里没有解析到版本');
  return entries;
}

function newest(list) {
  let best = null;
  list.forEach((r) => { if (!best || compare(r.version, best.version) > 0) best = r; });
  return best;
}

async function fetchStable() {
  const body = await net.getText(API_LATEST, { timeout: 12000, cookie: false });
  return toRelease(JSON.parse(body));
}

async function fetchBeta() {
  const body = await net.getText(API_LIST, { timeout: 12000, cookie: false });
  const list = JSON.parse(body);
  if (!Array.isArray(list)) throw new Error('releases list unavailable');
  const betas = list.filter((r) => r.prerelease || /-beta\./i.test(r.tag_name || ''));
  let best = null;
  betas.forEach((r) => {
    const v = String(r.tag_name || '').replace(/^v/i, '');
    if (!best || compare(v, best.version) > 0) best = toRelease(r);
  });
  return best;
}

/**
 * @param channel 'stable' 只查正式版；'beta' 在预发布里取版本最高的那个（并顺带把正式版信息给出）
 * @param current 客户端自己报的版本（安卓传 BuildConfig.VERSION_NAME），不传才退回 package.json
 */
/**
 * 是否算「有新版本」。
 * 常规就是比版本号；但 beta 通道要多一层容错：老包的 versionName 只有 x.y.z（没带 -beta.N），
 * 按语义会被判成「正式版高于同核心的 beta」，结果永远查不到测试版。用户既然选了 beta 通道，
 * 就把同核心/更高核心的 beta 也算作可用更新。
 */
function isNewer(latest, current, channel) {
  if (!latest) return false;
  if (compare(latest, current) > 0) return true;
  if (channel !== 'beta') return false;
  if (parseVer(current).pre) return false;          // 自己已经带着 beta 标记，按正常比较
  if (!parseVer(latest).pre) return false;
  return coreCompare(latest, current) >= 0;
}

async function check({ force = false, channel = 'stable', current: clientVersion = null } = {}) {
  const current = String(clientVersion || currentVersion());
  const ch = channel === 'beta' ? 'beta' : 'stable';
  if (!force && cached && cached.channel === ch && cached.current === current && Date.now() - cached.at < TTL_MS) {
    return cached.data;
  }

  let release = null;
  let error = null;
  try {
    // 先走 atom（无需鉴权、不限流），失败再回退 API
    const feed = await fetchFeed();
    release = ch === 'beta'
      ? newest(feed.filter((r) => r.prerelease))
      : newest(feed.filter((r) => !r.prerelease));
    if (!release) throw new Error('atom 源里没有对应通道的版本');
  } catch (e1) {
    try {
      release = ch === 'beta' ? await fetchBeta() : await fetchStable();
      error = null;
    } catch (e2) {
      error = require('./errors').humanizeMessage(e2) || require('./errors').humanizeMessage(e1);
    }
  }

  const data = {
    channel: ch,
    current,
    latest: release ? release.version : null,
    hasUpdate: !!(release && isNewer(release.version, current, ch)),
    release,
    platform: process.platform,
    checkedAt: new Date().toISOString(),
    error,
  };
  // 只缓存成功结果；一次网络抖动不能把错误状态锁 6 小时
  if (!error) cached = { at: Date.now(), data, channel: ch, current };
  return data;
}

module.exports = { check, currentVersion, compare };
