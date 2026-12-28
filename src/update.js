/**
 * 自动更新检查：只查 GitHub 最新 Release，不做静默替换。
 *
 * 安卓正在运行时直接覆盖文件会占用产物；覆盖安装还要过系统安装器。
 * 所以这里只负责“告诉你有没有新版本、差在哪、去哪下”，下载与安装交给浏览器/系统。
 */
const net = require('./net');
const configMod = require('./config');
const updateManifest = require('./update-manifest');

const OWNER = 'MacroCN';
const REPO = 'we-mpkg-rs';
// GitHub 仓库的不可变数字 ID（api.github.com/repos/MacroCN/we-mpkg-rs -> id）。
// atom 里的 <id>tag:github.com,2008:Repository/<id>/<tag></id> 用它绑定到本仓库，
// 防止加速镜像拿别的仓库/伪造 feed 冒充最新版本。
const REPO_ID = '1475164646';
const API_LATEST = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
// beta 通道要翻列表：latest 只会给正式版，预发布全被挡在外面
const API_LIST = `https://api.github.com/repos/${OWNER}/${REPO}/releases?per_page=30`;
// 匿名访问 api.github.com 很容易吃 403（限流），应用内检查更新不能赌运气。
// releases.atom 是公开网页源，不用 token、不限流，正式版和预发布都在里面。
const FEED = `https://github.com/${OWNER}/${REPO}/releases.atom`;
// 直链只用于“优先信任”的探测：国内直连经常不可达，不能每次都白等满超时。
// 直连在 DIRECT_HEDGE_DELAY_MS 内成功就直接用它，不再发任何镜像请求；
// 超过这个时间还没结果，就让加速节点并行兜底，谁先返回合法内容用谁（都要过仓库/链接校验）。
const DIRECT_TEXT_TIMEOUT_MS = 3000;
const DIRECT_HEDGE_DELAY_MS = 600;

// Release 里除了应用版本，还挂着构建用的预编译原生库（android-node-prebuilt-v2 /
// android-armv7-prebuilt-v1 这类 tag）。它们是 prerelease，又不在 feed 前 10 条之外，
// 不挡掉就会被当成「最新的 beta 版本」，beta 通道直接推一个没有 APK 的假更新。
// 应用版本一律是 vX.Y.Z、vX.Y.Z-beta.N / -rc.N（可带 +build 元数据）；整串匹配并只允许版本号安全字符，
// 防止带 ../ 或空白/路径分隔符的异常 tag 被拼进下载文件名。
const APP_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/i;
const isAppTag = (tag) => APP_TAG_RE.test(String(tag || '').trim());

/**
 * 把一个 GitHub 地址套到加速前缀上。
 * 默认模板是「前缀 + 原始 URL」；高级用户也可以用 {url}（原样）或 {urlenc}（URL 编码）占位符。
 */
function mirrorUrl(base, target) {
  const b = String(base || '').trim();
  if (!b) return target;
  if (b.includes('{urlenc}')) return b.replace(/\{urlenc\}/g, encodeURIComponent(target)).replace(/\{url\}/g, target);
  if (b.includes('{url}')) return b.replace(/\{url\}/g, target);
  return `${b.replace(/\/+$/, '')}/${target}`;
}

/**
 * 下载候选地址：先走用户/内置加速地址，最后保留 GitHub 直链兜底。
 * 只处理 github.com 的公开链接；api.github.com 属于元信息，由 netagent 代理优先、失败直连，github.com 大文件仍直连优先。
 */
function githubCandidates(url) {
  const target = String(url || '').trim();
  if (!/^https:\/\/github\.com\//i.test(target)) return target ? [target] : [];
  const out = [];
  for (const base of configMod.effectiveGithubMirrors()) {
    const u = mirrorUrl(base, target);
    if (u && !out.includes(u)) out.push(u);
  }
  if (!out.includes(target)) out.push(target);
  return out;
}

// 这几家是纯文件代理：Release 资产和 .sha256 能下，但 releases.atom / releases/latest
// 会返回 403。更新检查只试已知能代理网页的节点（以及用户自定义的未知节点），
// 避免每次检查都先去撞 403。
const CHECK_FILE_ONLY_HOSTS = new Set(['ghfast.top', 'ghproxy.net']);

/** 更新检查页（atom / latest HTML）用的候选：跳过已知不支持网页的文件代理，直链兜底 */
function githubCheckCandidates(url) {
  const all = githubCandidates(url);
  if (!all.length) return all;
  const target = String(url || '').trim();
  const mirrors = all.filter((u) => u !== target).filter((u) => {
    try {
      return !CHECK_FILE_ONLY_HOSTS.has(new URL(u).hostname.toLowerCase());
    } catch {
      return true;
    }
  });
  return [...mirrors, target];
}

/**
 * 当前包的 ABI。安卓 64 位 Node 报 arch 'arm64'，32 位报 'arm'。
 * 附件名一律带 ABI 后缀，同一个 Release（同一个 tag）里靠它区分：
 *   we-mpkg-rs-android-arm64-<v>.apk / we-mpkg-rs-android-armv7-<v>.apk
 * 3.2.6 之前那种不分 ABI 的 we-mpkg-rs-android-<v>.apk 已经不再发布，也不再兜底。
 */
let ABI = process.platform === 'android'
  ? (process.arch === 'arm' ? 'armv7' : 'arm64')
  : null;

/** 仅测试用：在非 Android 宿主上模拟不同 ABI（恢复时传 null） */
function __setAbiForTest(abi) {
  ABI = abi || null;
}
const TAG_ARMV7 = /-armv7$/i;
// ARMv7 兜底包最小编译产物在 35MB 以上；比这还小说明拿到的不是 APK（比如 404 页面 / 占位文件）
const MIN_APK_BYTES = 20 * 1024 * 1024;

let cached = null; // { at, data }

/** 设置变更（例如换加速地址）后让下一次检查重新解析，不沿用旧候选 */
function clearCache() {
  cached = null;
}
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
  return comparePre(A.pre, B.pre);
}

/**
 * 预发布段比较：beta.9 vs beta.11 必须按数字 9 < 11。
 * 不能用 localeCompare({numeric:true})：安卓里跑的 Node 是 small-icu 构建，
 * numeric collation 不生效，退化成字符串比较 → "beta.10" < "beta.9"，
 * 结果就是新版 App 检查更新反而报一个更旧的 beta（实测报 beta.9）。
 */
function comparePre(a, b) {
  const A = String(a).split(/[.\-_]/);
  const B = String(b).split(/[.\-_]/);
  const n = Math.max(A.length, B.length);
  for (let i = 0; i < n; i++) {
    const x = A[i] || '';
    const y = B[i] || '';
    if (x === y) continue;
    const nx = /^\d+$/.test(x) ? parseInt(x, 10) : NaN;
    const ny = /^\d+$/.test(y) ? parseInt(y, 10) : NaN;
    if (!isNaN(nx) && !isNaN(ny)) {
      if (nx !== ny) return nx > ny ? 1 : -1;
      continue;
    }
    return x > y ? 1 : -1;
  }
  return 0;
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

/** "sha256:ab12..." 或裸 hex 都收，格式不对就当没有（宁可无校验值，也不要错的值） */
function normSha(v) {
  const s = String(v || '').trim().toLowerCase().replace(/^sha256:/, '');
  return /^[0-9a-f]{64}$/.test(s) ? s : '';
}

function pickAssets(assets, abi = ABI) {
  const list = (assets || []).map((a) => {
    const url = a.browser_download_url;
    return {
      name: a.name,
      size: a.size,
      url,
      // 下载器按顺序回退；url 仍指向原始 GitHub，兼容旧客户端/旧服务端
      urls: githubCandidates(url),
      // GitHub 的 release asset 自带 digest（"sha256:<hex>"），与抖音/加速器无关，是仓库侧的
      sha256: normSha(a.digest),
    };
  });
  // .apk.sha256 旁路文件的名字里同样带 ABI 段，挑安装包时必须先排掉，
  // 否则正则会把校验值文件当成 APK 交给下载器（下完 64 字节才炸）
  const apks = list.filter((a) => /\.apk$/i.test(a.name));
  // 附件名带 ABI，只认本机那一个；对不上就是没有可装的包，别退而求其次
  const byAbi = abi ? apks.find((a) => new RegExp(`-${abi}-`, 'i').test(a.name)) : null;
  return {
    all: list,
    portable: list.find((a) => /portable.*\.zip$/i.test(a.name)) || null,
    apk: byAbi,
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

/**
 * 按发布命名规则拼出 APK 直链。命名是分 ABI 的：
 *   we-mpkg-rs-android-arm64-<v>.apk   （release.yml）
 *   we-mpkg-rs-android-armv7-<v>.apk  （android-armv7.yml，tag 带 -armv7）
 * 只拼本机 ABI 那一个：不分 ABI 的老名字已经不再发布，列出来只会多一次 404。
 */
function assetNames(version) {
  // 历史上 armv7 用过 v<版本>-armv7 这种 tag，附件名里的版本号不带后缀，这里先剥掉
  const bare = String(version || '').replace(TAG_ARMV7, '');
  if (!ABI) return [];   // 不是安卓运行（没有 ABI），不去猜附件名
  return [`we-mpkg-rs-android-${ABI}-${bare}.apk`];
}

function assetsForTag(tag, version) {
  const list = assetNames(version).map((name) => {
    const url = `https://github.com/${OWNER}/${REPO}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
    return {
      name,
      size: null,
      url,
      urls: githubCandidates(url),
      sha256: '',
    };
  });
  return { all: list, apk: list[0], portable: null, src: null, guessed: true };
}

/**
 * 探一个附件直链是否真的可下，并尽量拿到真实体积。
 *
 * GitHub 的 release 附件现在挂在 Azure Blob 上，对 HEAD 只回 Content-Length: 0
 * （302 跟完之后是 200，但体积是 0）。老代码把 0 当成「不是 APK」→ 判不可用，
 * 于是 atom 源（预发布都在里面）找到新版本也报「已是最新」，大版本 beta 永远检测不到。
 * 所以 HEAD 拿不到体积时，再用 1 字节 Range GET 读 content-range 里的总长度。
 */
async function probeApk(url) {
  try {
    const res = await net.request(url, { method: 'HEAD', timeout: 5000, cookie: false, retries: 0 });
    const headers = res.headers || {};
    // HEAD 只有 200 才可信；405/403 等交给下面的 Range 探测，别因为服务端不支持 HEAD 就判死
    if (res.status === 200) {
      const type = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
      // 加速节点失败时经常回 200 + HTML 错误页；不能把它当成 APK
      if (type.includes('text/html') || type.includes('application/json')) return { reachable: false, size: 0 };
      const size = parseInt(headers['content-length'] || headers['Content-Length'] || '0', 10);
      // 体积已经像 APK 就直接用；0 或异常小仍走 Range，避免 HEAD 只回了占位头
      if (size >= MIN_APK_BYTES) return { reachable: true, size };
    }
  } catch {
    // HEAD 不通就交给 Range 探测
  }
  try {
    const res = await net.request(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-0' },
      timeout: 8000,
      cookie: false,
      retries: 0,
      // 服务端忽略 Range 时可能把整个 APK 发回来；只收 1 字节就断开
      maxBytes: 1,
    });
    const headers = res.headers || {};
    const type = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
    if (type.includes('text/html') || type.includes('application/json')) return { reachable: false, size: 0 };
    const len = parseInt(headers['content-length'] || headers['Content-Length'] || '0', 10);
    // 200 = 服务端不认 Range，只能信 Content-Length；长度为 0 当不可用，别误把错误页当 APK
    if (res.status === 200) {
      return len >= MIN_APK_BYTES ? { reachable: true, size: len } : { reachable: false, size: 0 };
    }
    if (res.status !== 206) return { reachable: false, size: 0 };
    const cr = headers['content-range'] || headers['Content-Range'] || '';
    const m = /\/(\d+)\s*$/.exec(cr);
    if (m) return { reachable: true, size: parseInt(m[1], 10) };
    // 206 已经能说明链接是活的；体积未知就当未知，别再拿 0 判死
    return { reachable: true, size: 0 };
  } catch {
    return { reachable: false, size: 0 };
  }
}

/**
 * 并行探测一组候选地址，谁先返回可用结果就用谁。
 * 不按顺序等前一个慢节点：默认列表里任何一个加速节点挂掉，都不该把「检查更新」拖十几秒。
 */
async function probeApkCandidates(urls) {
  const list = (urls || []).filter(Boolean);
  if (!list.length) return null;
  return await new Promise((resolve) => {
    let left = list.length;
    let settled = false;
    for (const url of list) {
      probeApk(url).then((p) => {
        if (settled) return;
        if (p.reachable && (!p.size || p.size >= MIN_APK_BYTES)) {
          settled = true;
          resolve({ url, ...p });
        } else if (--left === 0) {
          settled = true;
          resolve(null);
        }
      }).catch(() => {
        if (!settled && --left === 0) {
          settled = true;
          resolve(null);
        }
      });
    }
  });
}

/** 按命名规则猜出来的链接要探一次，确认真的存在、体积像 APK 才用 */
async function resolveApk(assets) {
  // API 给的是真实附件名，直接用；urls 已经由 pickAssets 备好，下载器可以自己回退。
  if (!assets || !assets.guessed || !assets.all || !assets.all.length) return assets;
  for (const a of assets.all) {
    // 名字必须带本机 ABI，这条与网络无关，先判
    if (ABI && !new RegExp(`-${ABI}-`, 'i').test(a.name)) continue;
    const candidates = a.urls && a.urls.length ? a.urls : githubCandidates(a.url);
    const hit = await probeApkCandidates(candidates);
    if (!hit) continue;
    // 体积已知时才做「像不像 APK」的检查；未知（HEAD 给 0、也没有 content-range）按可达处理
    if (hit.size && hit.size < MIN_APK_BYTES) continue;
    const urls = [hit.url, ...candidates.filter((u) => u !== hit.url)];
    // 旁路 .sha256 只用于人工核对，不作为更新信任来源；真正的 sha256/大小来自
    // 随后签名更新清单校验（P2-01），在 check() 里覆盖到 apk 上。
    // url 仍保留 GitHub 直链：老客户端不认识 urls，不能被强行带到可能失效的加速节点
    return { ...assets, reachable: true, apk: { ...a, url: a.url, urls, sha256: '' }, verifiedSize: hit.size || null };
  }
  // 一个候选都没探通：链接大概率是 404，标记出来，界面别把它当成可点的安装包
  return { ...assets, reachable: false };
}

async function fetchVerifiedUpdateManifest({ tag, version, abi, apkName, manifestUrl: customUrl, publicKeyPem } = {}) {
  const target = customUrl || updateManifest.manifestUrl(tag, abi, version);
  const expected = { version, abi, apk: apkName };
  const pub = publicKeyPem || updateManifest.UPDATE_MANIFEST_PUBLIC_KEY;
  const validate = (text) => !!updateManifest.verifyManifest(text, expected, pub);
  const body = await getGithubTextPreferDirect(
    target,
    { timeout: 8000, cookie: false },
    validate,
    githubCandidates,
    400,
  );
  const parsed = updateManifest.verifyManifest(body, expected, pub);
  if (!parsed) throw new Error('更新包签名清单校验失败');
  return parsed;
}

/** 网络抖动很常见（尤其手机挂着本地代理时），一次 CONNECT 超时不该直接判定「检查失败」 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getTextRetry(url, opt, tries = 3) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    try {
      return await net.getText(url, opt);
    } catch (e) {
      last = e;
      if (i < tries - 1) await sleep(350 + i * 250);
    }
  }
  throw last;
}

/**
 * 更新检查页（releases.atom / releases/latest）也走加速候选。
 * 直链优先：在 hedge 时间内返回合法内容就直接用直链，不发镜像请求；
 * 直连失败/校验不通过会立刻改走加速节点；直连只是慢（超过 hedge 时间）时让加速节点并行兜底，
 * 直连和加速节点谁先返回合法内容用谁。加速节点只是通道，内容仍必须通过本仓库的校验。
 */
async function getGithubTextPreferDirect(
  url,
  opt,
  validate,
  candidateFn = githubCandidates,
  hedgeMs = DIRECT_HEDGE_DELAY_MS,
) {
  const candidates = candidateFn(url);
  const mirrors = candidates.filter((u) => u !== url);
  const check = (body) => {
    try {
      return !validate || validate(body) ? body : null;
    } catch {
      return null;
    }
  };
  const fetchValid = (u, extra) => {
    let request;
    try {
      request = net.getText(u, { ...opt, ...extra });
    } catch (e) {
      request = Promise.reject(e);
    }
    return Promise.resolve(request).then((body) => {
      const ok = check(body);
      if (!ok) throw new Error(`GitHub 返回内容校验失败：${u}`);
      return ok;
    });
  };
  const raceMirrors = () => new Promise((resolve, reject) => {
    if (!mirrors.length) {
      reject(new Error(`GitHub 不可达：${url}`));
      return;
    }
    let left = mirrors.length;
    let settled = false;
    let lastErr = null;
    for (const u of mirrors) {
      fetchValid(u, { ...opt, retries: 0 }).then((body) => {
        if (settled) return;
        settled = true;
        resolve(body);
      }).catch((e) => {
        lastErr = lastErr || e;
        if (!settled && --left === 0) {
          settled = true;
          reject(lastErr || new Error(`所有 GitHub 加速地址都不可用：${url}`));
        }
      });
    }
  });

  // 候选里没有直链（例如调用方只给了镜像）就直接并行竞速，不做直连等待
  if (!candidates.includes(url)) return await raceMirrors();

  const direct = fetchValid(url, {
    timeout: Math.min(Number(opt.timeout) || 12000, DIRECT_TEXT_TIMEOUT_MS),
    retries: 0,
  });
  if (!mirrors.length) {
    try {
      return await direct;
    } catch {
      throw new Error(`GitHub 不可达：${url}`);
    }
  }

  // 直连先跑；它早成功就直接返回（镜像一个都不发），早失败就立刻启动镜像。
  // 只有直连超过 hedgeMs 仍未返回时才让镜像并行追，避免弱网下每次白等满 3 秒。
  return await new Promise((resolve, reject) => {
    let settled = false;
    let pending = 1;
    let lastErr = null;
    let mirrorStarted = false;
    let timer = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const succeed = (body) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(body);
    };
    const fail = (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(e || new Error(`所有 GitHub 加速地址都不可用：${url}`));
    };
    const trackMirror = (p) => {
      pending += 1;
      p.then(succeed, (e) => {
        lastErr = lastErr || e;
        pending -= 1;
        if (!settled && pending === 0) fail(lastErr);
      });
    };
    const startMirrors = () => {
      if (mirrorStarted || settled) return;
      mirrorStarted = true;
      for (const u of mirrors) trackMirror(fetchValid(u, { ...opt, retries: 0 }));
    };
    direct.then(succeed, (e) => {
      lastErr = lastErr || e;
      pending -= 1;
      if (settled) return;
      startMirrors();
      if (pending === 0) fail(lastErr);
    });
    timer = setTimeout(() => {
      timer = null;
      startMirrors();
    }, Math.max(0, Number(hedgeMs) || 0));
  });
}

function isExpectedRepoTagLink(raw, tag) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') return false;
    if (u.search || u.hash) return false;
    const wantPath = `/${OWNER}/${REPO}/releases/tag/${encodeURIComponent(tag)}`;
    return u.pathname.toLowerCase() === wantPath.toLowerCase();
  } catch {
    return false;
  }
}

/** 解析 releases.atom：只接受本仓库 ID、应用版本 tag 且链接落回本仓库发布页的条目 */
function parseFeedEntries(body) {
  const entries = [];
  const re = /<entry>([\s\S]*?)<\/entry>/g;
  const idRe = new RegExp(`<id>tag:github\\.com,2008:Repository/${REPO_ID}/([^<]+)<\\/id>`);
  let m;
  while ((m = re.exec(body))) {
    const e = m[1];
    const idm = idRe.exec(e);
    if (!idm) continue;
    const tag = idm[1].trim();
    // 预编译原生库这类非版本 tag 不参与更新比较
    if (!isAppTag(tag)) continue;
    const canonical = `https://github.com/${OWNER}/${REPO}/releases/tag/${tag}`;
    const link = /<link[^>]*href="([^"]+)"/.exec(e);
    let url = canonical;
    if (link) {
      const href = decodeXml(link[1]);
      if (!isExpectedRepoTagLink(href, tag)) continue;
      url = href;
    }
    const version = tag.replace(/^v/i, '');
    const notes = /<content[^>]*>([\s\S]*?)<\/content>/.exec(e);
    const updated = /<updated>([^<]+)<\/updated>/.exec(e);
    entries.push({
      tag,
      name: tag,
      version,
      url,
      notes: decodeXml(notes ? notes[1] : ''),
      publishedAt: updated ? updated[1] : '',
      prerelease: /-/.test(version),
      assets: assetsForTag(tag, version),
    });
  }
  if (!entries.length) throw new Error('releases.atom 里没有解析到版本');
  return entries;
}

async function fetchFeed() {
  const valid = (text) => {
    try { parseFeedEntries(text); return true; } catch { return false; }
  };
  const body = await getGithubTextPreferDirect(
    FEED,
    { timeout: 12000, cookie: false },
    valid,
    githubCheckCandidates,
  );
  return parseFeedEntries(body);
}

function newest(list) {
  let best = null;
  list.forEach((r) => { if (!best || compare(r.version, best.version) > 0) best = r; });
  return best;
}

/**
 * 正式版：github.com/<o>/<r>/releases/latest 会 302 到最新正式版的 tag 页，
 * 页面 meta[property=og:url] 就是 .../releases/tag/vX.Y.Z。这是公开网页，无限流。
 * 之所以不能用 atom：release feed 只给最近 10 条，beta 发多了正式版会被挤出去，
 * 然后稳定通道就查不到任何正式版（表现为「未检测到更新」）。
 */
/** 从 og:url 取本仓库 releases/tag/<tag> 里的 tag；不是本仓库发布页返回空串 */
function repoTagFromUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    const prefix = `/${OWNER}/${REPO}/releases/tag/`;
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com'
      || u.search || u.hash || u.pathname.toLowerCase().indexOf(prefix.toLowerCase()) !== 0) {
      return '';
    }
    const tail = u.pathname.slice(prefix.length);
    if (!tail || tail.includes('/')) return '';
    return decodeURIComponent(tail);
  } catch {
    return '';
  }
}

function parseStableHtml(html) {
  const m = /<meta property="og:url" content="([^"]+)"/.exec(String(html || ''));
  if (!m) throw new Error('releases/latest 页面里没解析到版本号');
  const rawUrl = decodeXml(m[1]).trim();
  const tag = repoTagFromUrl(rawUrl);
  if (!tag) throw new Error(`releases/latest 页面里的发布页地址不属于本仓库（${rawUrl}）`);
  // releases/latest 只会 302 到正式版，预编译原生库那类 tag 现在是 prerelease 进不来；
  // 但万一以后谁把它们标成正式 Release，这条路径就会把 android-node-prebuilt-v2
  // 当成「最新版本」推进稳定通道。这里按 tag 形态再挡一道。
  if (!isAppTag(tag)) throw new Error(`releases/latest 指向的不是应用版本 tag（${tag}）`);
  const version = tag.replace(/^v/i, '');
  return {
    tag,
    name: tag,
    version,
    url: `https://github.com/${OWNER}/${REPO}/releases/tag/${tag}`,
    notes: '',
    publishedAt: '',
    prerelease: /-/.test(version),
    assets: assetsForTag(tag, version),
  };
}

async function fetchStableHtml() {
  const html = await getGithubTextPreferDirect(
    `https://github.com/${OWNER}/${REPO}/releases/latest`,
    { timeout: 15000, cookie: false },
    (text) => {
      const m = /<meta property="og:url" content="([^"]+)"/.exec(text);
      // 只要求页面声明的发布页属于本仓库；tag 是否为应用版本交给 parseStableHtml 报具体原因
      return !!(m && repoTagFromUrl(decodeXml(m[1])));
    },
    githubCheckCandidates,
  );
  return parseStableHtml(html);
}

async function fetchStable() {
  const body = await net.getText(API_LATEST, { timeout: 12000, cookie: false });
  const rel = toRelease(JSON.parse(body));
  if (!isAppTag(rel.tag)) throw new Error(`releases/latest 不是应用版本（${rel.tag}）`);
  return rel;
}

async function fetchBeta() {
  const body = await net.getText(API_LIST, { timeout: 12000, cookie: false });
  const list = JSON.parse(body);
  if (!Array.isArray(list)) throw new Error('releases list unavailable');
  const betas = list.filter((r) => isAppTag(r.tag_name) && (r.prerelease || /-beta\./i.test(r.tag_name || '')));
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
  // 用户选了什么通道就查什么通道：不能因为当前装的是 beta 包就强行改成 beta。
  // beta 包在稳定通道只和正式版比（同核心的正式版高于 beta，会正常提示升级）；
  // 如果正式版没有新版本，就回「已最新」并附带 betaLatest 提示，由用户自己决定是否切到 Beta。
  const ch = channel === 'beta' ? 'beta' : 'stable';
  if (!force && cached && cached.channel === ch && cached.current === current && Date.now() - cached.at < TTL_MS) {
    return cached.data;
  }

  let release = null;
  let error = null;
  // 另一个通道的最新版：用来在「已是最新」时给出可行动提示
  // （稳定通道里躺着 beta 版、或者 beta 通道里刚出了正式版，光说一句「已是最新」会让人以为没发布）
  let feedCache = null;
  // atom 里两个通道的最新（beta 一定在前 10 条里；正式版可能被挤出去，只用来做「另一通道」提示）
  try { feedCache = await fetchFeed(); } catch { feedCache = null; }

  if (ch === 'stable') {
    // atom 只有 9KB，先试它；正式版被 beta 挤出前 10 条时再走 releases/latest 网页（150KB）
    let atomErr = null;
    try {
      release = feedCache ? newest(feedCache.filter((r) => !r.prerelease)) : null;
      if (!release) throw new Error('atom 里没有正式版条目');
      error = null;
    } catch (e1) {
      atomErr = e1;
      try {
        release = await fetchStableHtml();
        error = null;
      } catch (e2) {
        try {
          release = await fetchStable();
          error = null;
        } catch (e3) {
          error = require('./errors').humanizeMessage(e2)
            || require('./errors').humanizeMessage(e3)
            || require('./errors').humanizeMessage(atomErr);
        }
      }
    }
  } else {
    try {
      release = feedCache ? newest(feedCache.filter((r) => r.prerelease)) : null;
      if (!release) throw new Error('atom 源里没有预发布版本');
      error = null;
    } catch (e1) {
      try {
        release = await fetchBeta();
        error = null;
      } catch (e2) {
        error = require('./errors').humanizeMessage(e2) || require('./errors').humanizeMessage(e1);
      }
    }
    // beta 通道下预发布被清空（beta 收尾后只留正式版）时不能把装着 beta 的人晾在旧包上：
    // 只查预发布会稳稳地回一句「已最新」——诊断包里 3.2.14-beta.8 就是这么卡住的。
    // 回落到正式版即可：compare('3.2.14', '3.2.14-beta.8') > 0，isNewer 会判成有更新。
    // （稳定通道不会走到这里：它本来就只查正式版，beta 版本只能作为「另一通道」提示。）
    if (!release) {
      const st = feedCache ? newest(feedCache.filter((r) => !r.prerelease)) : null;
      if (st) {
        release = st;
        error = null;
      } else {
        try {
          release = await fetchStable();
          error = null;
        } catch (e3) {
          // 回落也失败：前面 atom 空、API 没预发布时 error 还是 null，
          // 这里不留一句原因，界面就只剩「已是最新」，看不出是取数链路全挂了
          if (!error) error = require('./errors').humanizeMessage(e3);
        }
      }
    }
  }

  // 兜底：atom 已在解析时过滤，html / API 两条 latest 路径各自也挡了一道，
  // 这里再统一收口一次，避免以后新增取数路径时漏掉预编译库那种 tag
  if (release && !isAppTag(release.tag)) {
    error = error || `最新 Release（${release.tag}）不是应用版本`;
    release = null;
  }

  // 「另一通道最新」：atom 里有就按 feed 取（atom 只给最近 10 条，取不到才用本次 release 补）。
  // betaLatest 只在 release 确实是预发布时填——预发布清空后 beta 通道会回落看到正式版，
  // 把正式版号写进去会让 latest 与 betaLatest 变成同一个号，提示自相矛盾。
  const feedStable = feedCache ? newest(feedCache.filter((r) => !r.prerelease)) : null;
  const feedBeta = feedCache ? newest(feedCache.filter((r) => r.prerelease)) : null;
  const stableLatest = feedStable ? feedStable.version
    : (ch === 'stable' && release ? release.version : null);
  const betaLatest = feedBeta ? feedBeta.version
    : (ch === 'beta' && release && release.prerelease ? release.version : null);

  // atom 分支的附件名是按规则猜的，探一次确认真实存在、体积像 APK 的那个，
  // 避免把另一个 ABI 的包（或 404 链接）推给用户
  if (release && release.assets) {
    release = { ...release, assets: await resolveApk(release.assets) };
    // 猜出来的直链没探通时，用 API 拉一次真实附件清单兜底。
    // API 有匿名限流，只在探测失败时用一次，不放在常规路径上。
    if (release.assets && release.assets.reachable === false) {
      try {
        const apiRel = ch === 'stable' ? await fetchStable() : await fetchBeta();
        if (apiRel && compare(apiRel.version, release.version) === 0 && apiRel.assets && apiRel.assets.apk) {
          release = apiRel;
        }
      } catch {
        // 限流/断网就保持猜出来的链接，下面 hasUpdate 不再依赖 reachable
      }
    }
  }

  const hasUpdate = !!(release && isNewer(release.version, current, ch));

  // P2-01：只有签名清单验签通过、且版本/ABI/APK 文件名/大小/sha256 都对得上，
  // 才把 sha256 交给客户端自动下载；否则清空 sha256 并标记 apkUnverified，
  // 界面只保留「去发布页」入口。API digest、.sha256 旁路和加速节点内容都不作为信任来源。
  let manifestVerified = false;
  let manifestError = '';
  if (hasUpdate && release && release.assets && release.assets.apk) {
    let trusted = null;
    if (ABI) {
      try {
        trusted = await fetchVerifiedUpdateManifest({
          tag: release.tag,
          version: release.version,
          abi: ABI,
          apkName: release.assets.apk.name,
        });
        if (trusted.size < MIN_APK_BYTES) {
          trusted = null;
          manifestError = '签名更新清单里的 APK 体积异常';
        }
      } catch (e) {
        manifestError = (e && e.message) ? e.message : '未取得签名更新清单';
      }
    } else {
      manifestError = '当前平台没有可验证的 Android ABI';
    }
    if (trusted) {
      manifestVerified = true;
      release = {
        ...release,
        assets: {
          ...release.assets,
          verified: true,
          reachable: release.assets.reachable !== false,
          manifestVerified: true,
          manifest: { keyId: updateManifest.MANIFEST_KEY_ID, version: trusted.version, abi: trusted.abi },
          apk: {
            ...release.assets.apk,
            size: trusted.size,
            sha256: trusted.sha256,
            verified: true,
          },
        },
      };
    } else {
      release = {
        ...release,
        assets: {
          ...release.assets,
          verified: false,
          manifestVerified: false,
          manifest: { verified: false, error: manifestError },
          apk: { ...release.assets.apk, sha256: '', verified: false },
        },
      };
    }
  }

  const data = {
    channel: ch,
    current,
    latest: release ? release.version : null,
    stableLatest,
    betaLatest,
    // 版本号说了算：附件探测只是给下载按钮用的，不能因为一次 HEAD 失败就把「有新版本」吞掉
    hasUpdate,
    // 没有通过签名更新清单校验时关闭自动下载，只允许用户走「下载页」手工装。
    apkUnverified: !!(hasUpdate && release && release.assets && (
      !manifestVerified
      || !release.assets.apk
      || !release.assets.apk.sha256
      || release.assets.reachable === false
    )),
    release,
    platform: process.platform,
    checkedAt: new Date().toISOString(),
    error,
  };
  // 只缓存成功结果；一次网络抖动不能把错误状态锁 6 小时
  if (!error) cached = { at: Date.now(), data, channel: ch, current };
  return data;
}

module.exports = { check, __setAbiForTest, currentVersion, compare, isNewer, isAppTag, parseStableHtml, parseFeedEntries, pickAssets, normSha, githubCandidates, githubCheckCandidates, mirrorUrl, clearCache, probeApk, getGithubTextPreferDirect, fetchVerifiedUpdateManifest, REPO_ID };
