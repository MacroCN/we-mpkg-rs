'use strict';
/**
 * 全局配置：常量、目录、代理、账号。
 * 所有可调项都可以用环境变量覆盖，方便在不同网络环境下跑。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { writeJsonAtomic } = require('./atomic-file');

const ROOT = path.resolve(__dirname, '..');

/** Wallpaper Engine 的 Steam AppID（桌面版）。创意工坊内容都挂在它下面。 */
const APP_ID = 431960;


function env(...names) {
  for (const n of names) {
    const v = process.env[n];
    if (v && String(v).trim()) return String(v).trim();
  }
  return '';
}

const DEFAULT_PROXY = env('WE_MPKG_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy')
  || '';

/**
 * GitHub Release 下载加速前缀。
 *
 * 这些地址只用于「公开的 GitHub 下载链接」：统一按 <mirror>/<原始 GitHub URL> 拼接，
 * 不携带 Steam Cookie / GitHub token。国内直连 github.com 经常超时，
 * 更新包几十 MB 走这里更稳；所有地址都能在设置里被用户覆盖。
 */
const DEFAULT_GITHUB_MIRRORS = Object.freeze([
  'https://ghfast.top',
  'https://gh-proxy.com',
  'https://ghproxy.net',
]);

// ---------------- 安卓：跟随系统代理 / VPN ----------------
/**
 * 安卓外壳（SystemProxy.java）把系统当前代理写到 .cache/net.json：
 *   { proxy: "http://host:port" | "", vpn: bool, transport: "vpn|wifi|cellular|ethernet", at }
 * - VPN(TUN) 模式下 proxy 为空 → 直连就由系统路由进 VPN，不需要代理
 * - 「系统代理 / 允许局域网」模式下 proxy 有值 → Node 走它
 * 每次请求都按 mtime 判断，切 VPN、开关代理立刻生效，不绑死任何端口。
 */
const NET_FILE = path.join(ROOT, '.cache', 'net.json');
let netCache = { at: 0, data: null, checked: 0 };

function readAndroidNet() {
  if (process.platform !== 'android') return null;
  const now = Date.now();
  if (netCache.data && now - netCache.checked < 2000) return netCache.data;
  netCache.checked = now;
  try {
    const st = fs.statSync(NET_FILE);
    if (netCache.data && netCache.at === st.mtimeMs) return netCache.data;
    const data = JSON.parse(fs.readFileSync(NET_FILE, 'utf8')) || {};
    netCache = { at: st.mtimeMs, data, checked: now };
    return data;
  } catch {
    netCache = { at: 0, data: null, checked: now };
    return null;
  }
}

/**
 * net.json → 代理地址（纯函数，方便单测）
 * proxy 只认 http://host:port；PAC 脚本在 Node 里跑不了，按「无代理」处理
 */
function systemProxyFromNet(net) {
  if (!net || !net.proxy) return '';
  const v = String(net.proxy).trim();
  if (!v) return '';
  const withScheme = /^\w+:\/\//.test(v) ? v : `http://${v}`;
  if (!/^http:\/\//i.test(withScheme)) return '';
  try {
    if (!new URL(withScheme).hostname) return '';
  } catch { return ''; }
  return withScheme;
}

/** 系统层面的代理地址（安卓读 net.json；其它平台就是启动时算出来的默认值） */
function systemProxy() {
  if (process.platform === 'android') return systemProxyFromNet(readAndroidNet());
  return DEFAULT_PROXY;
}

/** 网络状态（给设置页展示：是否在 VPN 上、走的是 Wi-Fi 还是移动网络） */
function systemNetInfo() {
  if (process.platform === 'android') {
    const net = readAndroidNet() || {};
    return { proxy: net.proxy || '', vpn: !!net.vpn, transport: net.transport || '', at: net.at || 0 };
  }
  return { proxy: DEFAULT_PROXY, vpn: false, transport: '', at: 0 };
}

/** 实际生效的代理：手动填的优先，没填就用系统（空串 = 直连） */
function effectiveProxy() {
  return config.PROXY || systemProxy();
}

/**
 * 安卓端的默认输出目录：公共「下载」目录下的 mpkg。
 * 下载目录的真实路径由外壳（NodeRunner）用 Environment 算好后经 WEM_PUBLIC_DOWNLOAD 传进来：
 * 应用分身 / 工作资料的 userId 不是 0，写死 /storage/emulated/0 会落到不存在的目录。
 * 没拿到「所有文件访问」权限时写不进去，那就退回应用私有目录（网页里可以再改）。
 */
function androidDefaultOutput() {
  if (process.platform !== 'android') return null;
  const base = env('WEM_PUBLIC_DOWNLOAD') || '/storage/emulated/0/Download';
  const p = path.join(base, 'mpkg');
  try {
    fs.mkdirSync(p, { recursive: true });
    fs.accessSync(p, fs.constants.W_OK);
    return p;
  } catch {
    return null;
  }
}

const DEFAULT_OUTPUT_DIR = androidDefaultOutput() || path.join(ROOT, 'output');

const config = {
  APP_ID,
  ROOT,
  CACHE_DIR: path.join(ROOT, '.cache'),
  // 下载缓存目录。安卓端由外壳（NodeRunner）在启动前写进 settings.json，
  // 指到外置储存的应用专属目录，避免把几 GB 的原始素材堆在应用私有空间里。
  DOWNLOAD_DIR: env('WE_MPKG_DOWNLOAD_DIR') || path.join(ROOT, 'downloads'),
  OUTPUT_DIR: DEFAULT_OUTPUT_DIR,
  LOG_DIR: path.join(ROOT, 'logs'),
  PROXY: DEFAULT_PROXY,
  PROXY_DEFAULT: DEFAULT_PROXY,
  /** 用户自定义 GitHub 加速前缀；空数组 = 使用内置 DEFAULT_GITHUB_MIRRORS */
  GITHUB_MIRRORS: [],
  GITHUB_MIRRORS_DEFAULT: DEFAULT_GITHUB_MIRRORS,
  /** 可选：Steam Web API key，用于 IPublishedFileService/QueryFiles 检索 */
  API_KEY: env('STEAM_API_KEY'),
  /** 语言/地区 Cookie 偏好，影响 steamcommunity 返回的语言 */
  LANG: env('STEAM_LANG') || 'schinese',
  COUNTRY: env('STEAM_COUNTRY') || '',
  PORT: parseInt(env('PORT') || '3090', 10),
};

// ---------------- 用户设置（下载/输出目录） ----------------
const SETTINGS_FILE = path.join(config.CACHE_DIR, 'settings.json');

function readSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) || {}; } catch { return {}; }
}

function writeSettings(patch) {
  const next = Object.assign(readSettings(), patch);
  // 写失败必须抛给调用方：以前 catch 后返回 null，界面会以为保存成功，
  // 重启后设置却丢了。
  writeJsonAtomic(SETTINGS_FILE, next);
  return next;
}

/** 输出目录不能落在这些名字的目录里：凭据、密钥、设置就放在里面 */
const OUTPUT_DENY_SEGMENTS = new Set(['.cache', 'shared_prefs', 'databases', 'app_webview', 'no_backup']);
/** 系统目录一律不接：写进去要么失败，要么污染系统 */
const OUTPUT_DENY_PREFIXES = ['/system/', '/proc/', '/sys/', '/dev/', '/data/misc/'];

/**
 * 解析路径对应的真实位置：目录还没创建时，从最深的已存在祖先开始 realpath 再拼回剩余段。
 * 只对最后一级做 realpath 不够——父目录是软链（例如 link/sub 指向 .cache）时，
 * 目标目录尚未创建会 realpath 失败并退回字面路径，从而绕过禁用目录检查。
 */
function canonicalOutputPath(abs) {
  const resolved = path.resolve(abs);
  const tail = [];
  let cur = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * 输出目录的安全校验。
 * 只挡「凭据/配置所在目录」和系统目录，不限制具体根目录——
 * 用户通过 SAF 目录选择器选中的位置必须继续可用（报告 F2）。
 */
function assertOutputDirAllowed(abs) {
  // 先沿最深的已存在父级解开软链再判断，否则 ln -s 指到 .cache 就能绕过去
  const real = canonicalOutputPath(abs);
  const norm = String(real).replace(/\\/g, '/').replace(/\/+$/, '');
  const lower = norm.toLowerCase();
  // Windows 上 path.resolve('/system/etc') 会变成当前盘符下的 D:/system/etc，
  // 但配置也可能从安卓/测试代码里传入 POSIX 绝对路径；两边都按原样再查一次。
  const rawPosix = String(abs || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const candidates = [lower];
  if (rawPosix.startsWith('/') && !/^[a-z]:\//i.test(rawPosix)) candidates.push(rawPosix.toLowerCase());
  if (candidates.some((v) => v.split('/').filter(Boolean).some((s) => OUTPUT_DENY_SEGMENTS.has(s)))) {
    throw new Error('输出目录不能指向应用私有数据目录（缓存和凭据在里面）');
  }
  if (candidates.some((v) => {
    const withSlash = v + '/';
    return OUTPUT_DENY_PREFIXES.some((p) => withSlash.startsWith(p));
  })) {
    throw new Error(`输出目录不能放在系统目录下：${norm}`);
  }
  const rootNorm = String(ROOT).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  if (lower === rootNorm) {
    throw new Error('输出目录不能是程序目录本身');
  }
}

/**
 * App 与本地 Node 的共享口令：安卓外壳启动前写 .cache/ui-token，
 * 用来确认「改输出目录」是界面发起的，而不是本机其它进程随手调的。
 * 桌面端没有这个文件 → 返回空串 → 不启用校验，CLI/网页版行为不变。
 */
function uiToken() {
  try {
    const s = fs.readFileSync(path.join(ROOT, '.cache', 'ui-token'), 'utf8').trim();
    return /^[0-9a-f]{32,128}$/i.test(s) ? s : '';
  } catch {
    return '';
  }
}

/** 校验并切换输出目录（必须是可写目录），返回绝对路径 */
function setOutputDir(dir) {
  const raw = String(dir || '').trim();
  if (!raw) throw new Error('目录不能为空');
  const abs = path.resolve(raw);
  // 必须把用户原始输入交给校验：Windows 下 resolve('/system/etc') 会变成
  // D:\system\etc，只传 abs 会让 POSIX 系统路径检查失效。
  assertOutputDirAllowed(raw);
  fs.mkdirSync(abs, { recursive: true });
  // 创建后对真实路径再校验一次（防御竞态/父级软链新建），并确认可写
  assertOutputDirAllowed(canonicalOutputPath(abs));
  fs.accessSync(abs, fs.constants.W_OK); // 不可写会抛错
  // 先落盘再改内存：写失败时保持旧目录，接口返回错误，避免“界面显示改了、重启又回去”
  writeSettings({ outputDir: abs });
  config.OUTPUT_DIR = abs;
  return abs;
}

/** 规范化代理字符串；空串表示“跟随系统/环境变量”，非法抛错 */
function normalizeProxy(raw) {
  const v = String(raw || '').trim();
  if (!v) return '';
  const withScheme = /^\w+:\/\//.test(v) ? v : `http://${v}`;
  let u;
  try { u = new URL(withScheme); } catch { throw new Error('代理格式不对，示例：http://127.0.0.1:7890（一般留空跟随系统即可）'); }
  if (!u.hostname) throw new Error('代理格式不对，示例：http://127.0.0.1:7890（一般留空跟随系统即可）');
  if (!/^http:\/\//i.test(withScheme)) throw new Error('只支持 http:// 代理（SOCKS 请让代理软件开 TUN/系统代理），例如 http://127.0.0.1:7890');
  return withScheme;
}

/** 保存并立即生效；传空串则回退到系统/环境变量里的代理 */
function setProxy(raw) {
  const v = normalizeProxy(raw);
  writeSettings({ proxy: v });
  config.PROXY = v || config.PROXY_DEFAULT;
  return config.PROXY;
}

/**
 * 规范化 GitHub 加速地址。
 * - 空值 = 使用内置默认列表；
 * - 支持多个地址（数组，或逗号/分号/换行分隔的字符串）；
 * - 支持前缀式（https://ghfast.top）和带 {url} 占位符的自定义代理；
 * - 只接受 https：加速器是「把更新包递到手上」的环节，明文 http 等于把安装包交给中间人；
 *   （旧配置里存下来的 http 条目会在读取时过滤掉）
 */
function normalizeGithubMirrors(raw) {
  const items = Array.isArray(raw)
    ? raw
    : String(raw || '').split(/[\s,，;；]+/);
  const out = [];
  const seen = new Set();
  for (const item of items) {
    let s = String(item || '').trim();
    if (!s) continue;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
    if (s.length > 300) throw new Error('GitHub 加速地址太长（最多 300 个字符）');
    if (!/\{url(?:enc)?\}/.test(s)) s = s.replace(/\/+$/, '');
    const hasPlaceholder = /\{url(?:enc)?\}/.test(s);
    let u;
    try {
      u = new URL(s.replace(/\{url(?:enc)?\}/g, 'https://github.com/MacroCN/we-mpkg-rs/releases/download/v0/x.apk'));
    } catch {
      throw new Error(`GitHub 加速地址格式不对：${s}`);
    }
    if (u.protocol !== 'https:') throw new Error('GitHub 加速地址只支持 https://');
    if (!u.hostname) throw new Error(`GitHub 加速地址格式不对：${s}`);
    if (!hasPlaceholder && (u.search || u.hash)) {
      throw new Error('GitHub 加速地址不要带查询参数或 #；需要占位符请用 {url} 或 {urlenc}');
    }
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  if (out.length > 8) throw new Error('GitHub 加速地址最多填 8 个');
  return out;
}

/** 当前生效的加速地址：用户填了就用用户的，否则用内置模板 */
function effectiveGithubMirrors() {
  // 老配置里可能有 http:// 条目：静默丢掉，别让它参与「下载安装包」这条链路
  const saved = Array.isArray(config.GITHUB_MIRRORS)
    ? config.GITHUB_MIRRORS.filter((v) => /^https:\/\//i.test(String(v || '').trim()))
    : [];
  return saved.length ? saved.slice() : DEFAULT_GITHUB_MIRRORS.slice();
}

/** 性能模式：performance / balanced / saver；未知值一律拒绝（设置接口校验用） */
const POWER_MODES = ['performance', 'balanced', 'saver'];
function parsePowerMode(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!POWER_MODES.includes(s)) throw new Error('性能模式只能是 performance / balanced / saver');
  return s;
}

/** 当前生效的性能模式（默认 performance，保持旧行为） */
config.POWER_MODE = 'performance';

/** 保存性能模式并立即生效 */
function setPowerMode(raw) {
  const mode = parsePowerMode(raw);
  writeSettings({ powerMode: mode });
  config.POWER_MODE = mode;
  return mode;
}

/** 保存 GitHub 加速地址；空值恢复内置模板 */
function setGithubMirrors(raw) {
  const list = normalizeGithubMirrors(raw);
  writeSettings({ githubMirrors: list });
  config.GITHUB_MIRRORS = list;
  return list;
}

/**
 * 应用启动时加载的单条设置：坏配置只丢弃自己那一项，不能连坐其它合法设置
 * （例如旧版本残留的非法 outputDir 不应导致 proxy / githubMirrors 全部失效）。
 */
function applySavedSettings(saved) {
  if (saved && saved.outputDir) {
    // 启动时不能只检查“可写”：settings.json 可能被手工改成 .cache、系统目录，
    // 或从旧版本保留了一个已经不安全的路径。与 setOutputDir 使用同一套校验。
    try {
      assertOutputDirAllowed(saved.outputDir);
      const abs = path.resolve(saved.outputDir);
      fs.accessSync(abs, fs.constants.W_OK);
      config.OUTPUT_DIR = abs;
    } catch { /* 目录已不存在/不可写或不安全 → 用默认 */ }
  }
  if (saved && saved.proxy) {
    try { config.PROXY = normalizeProxy(saved.proxy); } catch { /* 代理失效 → 用默认 */ }
  }
  if (saved && saved.powerMode) {
    try { config.POWER_MODE = parsePowerMode(saved.powerMode); } catch { /* 旧/坏配置 → 用默认 */ }
  }
  if (saved && Array.isArray(saved.githubMirrors) && saved.githubMirrors.length) {
    try { config.GITHUB_MIRRORS = normalizeGithubMirrors(saved.githubMirrors); } catch { /* 旧/坏配置 → 用默认 */ }
  }
}

applySavedSettings(readSettings());

/** 下载缓存目录同样可以由 settings.json 指定（安卓外壳用它把缓存放到外置储存） */
if (!env('WE_MPKG_DOWNLOAD_DIR')) {
  try {
    const savedDown = readSettings();
    if (savedDown.downloadDir) {
      const abs = path.resolve(savedDown.downloadDir);
      fs.mkdirSync(abs, { recursive: true });
      fs.accessSync(abs, fs.constants.W_OK);
      config.DOWNLOAD_DIR = abs;
    }
  } catch { /* 外置储存没挂载/不可写 → 用默认 */ }
}

/**
 * 设备屏幕参数（安卓外壳 NodeRunner 启动前写进 settings.json）。
 *
 * 用途只有一个：视频档位选默认值。1080p 屏给 1080p 档、2K 屏给 1440p 档，
 * 拿不到屏幕信息（桌面端、旧外壳）时为 null，调用方回落到 high 档。
 */
config.SCREEN = null;
try {
  const s = readSettings();
  const w = parseInt(s.screenWidth, 10);
  const h = parseInt(s.screenHeight, 10);
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    const dpi = parseInt(s.screenDensityDpi, 10);
    config.SCREEN = {
      width: w, height: h,
      dpi: Number.isFinite(dpi) ? dpi : 0,
      longEdge: Math.max(w, h),
    };
  }
} catch { /* 读不到就不按屏幕推荐 */ }

/** 用户显式选的视频档位（settings.json 的 videoQuality）；没选就按屏幕推荐。 */
config.VIDEO_PRESET = null;
try {
  const v = String(readSettings().videoQuality || '').toLowerCase();
  if (['high', 'balanced', 'smooth', 'original'].includes(v)) config.VIDEO_PRESET = v;
} catch { /* 忽略 */ }

/** 下载任务结束后是否保留原始缓存（调试用 WE_MPKG_KEEP_DOWNLOAD=1） */
config.KEEP_DOWNLOAD = env('WE_MPKG_KEEP_DOWNLOAD') === '1';

/** 确保运行期目录存在 */
function ensureDirs() {
  for (const d of [config.CACHE_DIR, config.DOWNLOAD_DIR, config.OUTPUT_DIR, config.LOG_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
  }
}

/** 生成一个本次运行专用的临时目录 */
function tempDir(prefix = 'run') {
  ensureDirs();
  const dir = path.join(config.CACHE_DIR, `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = { config, ensureDirs, tempDir, env, os, setOutputDir, setProxy, normalizeProxy, DEFAULT_OUTPUT_DIR, systemProxyFromNet, systemNetInfo, effectiveProxy, uiToken, assertOutputDirAllowed, canonicalOutputPath,
  DEFAULT_GITHUB_MIRRORS, normalizeGithubMirrors, effectiveGithubMirrors, setGithubMirrors,
  POWER_MODES, parsePowerMode, setPowerMode,
  readSettings, writeSettings, applySavedSettings,
};
