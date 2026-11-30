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
async function check({ force = false, channel = 'stable', current: clientVersion = null } = {}) {
  const current = String(clientVersion || currentVersion());
  const ch = channel === 'beta' ? 'beta' : 'stable';
  if (!force && cached && cached.channel === ch && cached.current === current && Date.now() - cached.at < TTL_MS) {
    return cached.data;
  }

  let release = null;
  let error = null;
  try {
    release = ch === 'beta' ? await fetchBeta() : await fetchStable();
  } catch (e) {
    error = require('./errors').humanizeMessage(e);
  }

  const data = {
    channel: ch,
    current,
    latest: release ? release.version : null,
    hasUpdate: !!(release && compare(release.version, current) > 0),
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
