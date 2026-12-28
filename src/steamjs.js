'use strict';

/**
 * 纯 JS 的 Steam 下载层：不依赖 SteamCMD，任何能跑 Node 的平台都能用（Windows / Linux / Android）。
 *
 * 流程（全部基于官方 Steam 客户端协议，无 x86 依赖）：
 *   1) steam-session 二维码登录 → refresh token（存 .cache/steam-token.json）
 *   2) steam-user 用 refresh token 连 Steam
 *   3) IPublishedFileService 拿条目详情 → hcontent_file 即内容 manifest id
 *   4) getManifest 取 depot manifest → downloadFile 逐文件下载（内部按 chunk 拉取 + AES 解密 + sha1 校验）
 *
 * 前置条件：账号必须拥有 Wallpaper Engine（431960），否则 getDepotDecryptionKey 会被 Steam 拒绝。
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const { config, ensureDirs, effectiveProxy } = require('./config');
const netagent = require('./netagent');
const netpref = require('./netpref');
const securestore = require('./securestore');
const cdn = require('./cdn');
const logsafe = require('./logsafe');
const { warnOnce } = require('./warn');
const mstats = require('./mstats');

/** TLS SNI 不能写 IP 字面量（Node 22+ 会报 DEP0123 且握手本来就无法按 IP 做 SNI）；IP 直接留空。 */
function tlsServername(host) {
  const h = String(host || '').trim().replace(/^\[|\]$/g, '');
  return h && !net.isIP(h) ? h : undefined;
}

const APP_ID = 431960;
const DEPOT_ID = 431960;
const TOKEN_FILE = path.join(config.CACHE_DIR, 'steam-token.json');
const MANIFEST_CACHE_DIR = path.join(config.CACHE_DIR, 'manifests');
const MANIFEST_CACHE_TTL = 30 * 24 * 3600 * 1000;
/** 登录会话等待时间：二维码有效期、手机确认和验证码输入都给足 3 分钟。 */
const LOGIN_TIMEOUT_MS = 180000;

/** 合并节点列表：新网络排序在前，旧网络的节点留作兜底，避免新缓存全是坏节点时直接失败 */
function mergeServerLists(primary, fallback) {
  const out = [];
  const seen = new Set();
  for (const list of [primary || [], fallback || []]) {
    for (const s of list) {
      const host = String((s && (s.Host || s.host)) || '');
      if (!host || seen.has(host)) continue;
      seen.add(host);
      out.push(s);
    }
  }
  return out;
}

// CDN 分块下载：资源直连优先、失败回退代理；Steam 元信息请求由 netagent 优先走代理
netagent.installDirectFirstAgents();

function readToken() {
  const j = securestore.readJson(TOKEN_FILE);
  return j && j.refreshToken ? j : null;
}

/**
 * 账号代次：退出/换号时递增。旧 Steam 连接异步回来的 refreshToken 回调只在代次未变时落盘，
 * 避免把上一个账号轮换出的 token 写到新账号凭据里。
 */
let accountEpoch = 0;

function invalidateAccount() {
  accountEpoch++;
}

function saveToken(data, opts = {}) {
  // 带 epoch 的回调（例如旧连接的 refreshToken）必须确认账号没变
  if (opts.epoch !== undefined && opts.epoch !== accountEpoch) return false;
  ensureDirs();
  // replace=true 不做旧值继承（导入凭据换账号走这条），其余调用方行为不变
  const prev = opts.replace ? {} : (readToken() || {});
  // Steam 有些登录流程不回报账号名，别把已有的名字丢掉（否则界面会显示"未登录"）
  const merged = Object.assign({}, data);
  if (!merged.accountName && prev.accountName) merged.accountName = prev.accountName;
  securestore.writeJson(TOKEN_FILE, Object.assign({ savedAt: new Date().toISOString() }, merged));
  try { fs.chmodSync(TOKEN_FILE, 0o600); } catch { /* Windows 上忽略 */ }
  // 新账号凭据落盘成功后才切换代次，旧连接的后续回调因此全部失效
  if (opts.newAccount) accountEpoch++;
  return true;
}

function clearToken() {
  // 先递增代次再删文件：旧连接此刻之后回来的 refreshToken 一律丢弃
  accountEpoch++;
  try { fs.unlinkSync(TOKEN_FILE); } catch { /* ignore */ }
}

/** 计算一段数据的 SHA-1（Steam 分块和整文件都用这个格式） */
function sha1Hex(buf) {
  return require('crypto').createHash('sha1').update(buf).digest('hex');
}

/** Steam 的 bytes 字段可能是 Buffer、hex 或 base64；统一成小写 hex */
function shaHex(v) {
  if (Buffer.isBuffer(v)) return v.length === 20 ? v.toString('hex') : '';
  const s = String(v == null ? '' : v);
  if (/^[0-9a-f]{40}$/i.test(s)) return s.toLowerCase();
  if (s.length >= 20 && /^[A-Za-z0-9+/=]+$/.test(s)) {
    const b = Buffer.from(s, 'base64');
    if (b.length === 20) return b.toString('hex');
  }
  // 保留测试/自定义 manifest 里的非标准 sha 字符串；真实 Steam manifest 都是 40 位 hex。
  return s ? s.toLowerCase() : '';
}

function intOf(v, fallback = 0) {
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

/**
 * 把 Steam manifest 的 chunks 规整成 { offset, size, sha }。
 *
 * Steam 的 ContentManifestPayload.ChunkData 没有 `size` 字段：原始长度叫
 * `cb_original`（protobufjs 可能转成 cbOriginal），压缩后叫 `cb_compressed`。
 * 我们不能拿压缩长度当写入长度，否则 preview.jpg 这类单块文件会直接报
 * 「期望 undefined」。有些 manifest 不写逐块长度，则用相邻 offset 推算，
 * 最后一块补到文件总大小。
 */
function normalizeChunks(fileManifest) {
  const list = (fileManifest && Array.isArray(fileManifest.chunks) ? fileManifest.chunks : [])
    .map((c) => {
      const rawSize = c.cb_original != null ? c.cb_original
        : c.cbOriginal != null ? c.cbOriginal
          : c.size != null ? c.size
            : c.cb_compressed != null ? c.cb_compressed
              : c.cbCompressed;
      return {
        offset: intOf(c.offset),
        size: intOf(rawSize),
        sha: shaHex(c.sha),
      };
    })
    .filter((c) => c.sha)
    .sort((a, b) => a.offset - b.offset);

  const fileSize = intOf(fileManifest && fileManifest.size);
  const total = fileSize
    || (list.length ? list[list.length - 1].offset + list[list.length - 1].size : 0);
  for (let i = 0; i < list.length; i++) {
    if (!list[i].size) {
      const next = i + 1 < list.length ? list[i + 1].offset : total;
      list[i].size = Math.max(0, next - list[i].offset);
    }
  }
  return list.filter((c) => c.size > 0);
}

/**
 * 没有整文件 sha 时的兜底：按 offset 校验分块覆盖连续、无重叠，并逐块校验 sha。
 * 有整文件 sha 时不需要再逐块读一遍。
 */
async function verifyChunks(target, chunks, size, verifiedOffsets) {
  let fd = null;
  try {
    // 续传遗留的块要在这里读一遍，几 GB 时同步读盘会把事件循环按住，
    // 表现为状态接口/日志短暂无响应，这里统一走 fs.promises
    fd = await fs.promises.open(target, 'r');
    const skip = verifiedOffsets instanceof Set ? verifiedOffsets : null;
    let expected = 0;
    const sorted = (chunks || []).slice().sort((a, b) => Number(a.offset) - Number(b.offset));
    for (const c of sorted) {
      const offset = Number(c.offset);
      const len = Number(c.size);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(len) || offset !== expected || len <= 0) return false;
      // 本次下载已经逐块校验过的 offset 不再重复读盘；续传遗留的块仍会在这里读一遍。
      if (!skip || !skip.has(String(offset))) {
        const buf = Buffer.alloc(len);
        let read = 0;
        while (read < len) {
          const { bytesRead } = await fd.read(buf, read, len - read, offset + read);
          if (!bytesRead) return false;
          read += bytesRead;
        }
        if (c.sha && sha1Hex(buf) !== String(c.sha).toLowerCase()) return false;
      }
      expected += len;
    }
    return expected === Number(size);
  } catch {
    return false;
  } finally {
    if (fd) await fd.close().catch(() => {});
  }
}

/** 成功返回前的最终完整性检查：优先逐块 sha；没有逐块 sha 时才整文件 sha。 */
async function verifyDownloaded(target, fileManifest, opts = {}) {
  const chunks = normalizeChunks(fileManifest);
  const size = intOf(fileManifest && fileManifest.size)
    || (chunks.length ? chunks[chunks.length - 1].offset + chunks[chunks.length - 1].size : 0);
  const fileSha = shaHex(fileManifest && (fileManifest.sha_content != null ? fileManifest.sha_content
    : fileManifest.shaContent != null ? fileManifest.shaContent : fileManifest.sha));
  // Steam manifest 的每个 chunk 都带 sha；逐块校验 + offset 连续性足以确认文件内容，
  // 不需要再把几 GB 文件完整读一遍。只有缺少逐块 sha 时才退回整文件 sha。
  if (chunks.length && chunks.every((c) => /^[0-9a-f]{40}$/i.test(String(c.sha)))) {
    return await verifyChunks(target, chunks, size, opts.verifiedOffsets);
  }
  if (fileSha) {
    return (await sha1File(target)) === fileSha;
  }
  return await verifyChunks(target, chunks, size, opts.verifiedOffsets);
}

/** 代理选项：Node 不读系统代理，必须显式传 */
function proxyOptions() {
  // 安卓「跟随系统代理」写入的是 net.json，而不是 settings.json 的 PROXY；
  // 这里必须走 effectiveProxy()，否则 Steam 登录/CDN 会绕过系统代理直连。
  const proxy = effectiveProxy();
  return proxy ? { httpProxy: proxy } : {};
}

/** 把回调风格方法包成 Promise */
function invoke(obj, method, ...args) {
  return new Promise((resolve, reject) => {
    obj[method](...args, (err, ...res) => {
      if (err) return reject(err);
      return resolve(res.length <= 1 ? res[0] : res);
    });
  });
}

/** 超时时间展示：整秒报「10 s」，非整秒保留毫秒（与连接日志的「超时 10 s」对齐） */
function fmtTimeout(ms) {
  const n = Number(ms);
  if (Number.isFinite(n) && n >= 1000 && n % 1000 === 0) return `${n / 1000} s`;
  return `${n} ms`;
}

function once(emitter, event, { timeoutMs = 30000, label = event, failEvents = [], signal } = {}) {
  const fails = Array.from(new Set(Array.isArray(failEvents) ? failEvents : []));
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      emitter.removeListener(event, onEvent);
      emitter.removeListener('error', onError);
      for (const ev of fails) emitter.removeListener(ev, onFail);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onEvent = (...a) => finish(resolve, a);
    const onError = (err) => finish(reject, err);
    const onFail = () => finish(reject, new Error(`${label}超时，请重试`));
    const onAbort = () => finish(reject, new Error('登录已取消'));
    if (signal && signal.aborted) {
      reject(new Error('登录已取消'));
      return;
    }
    timer = setTimeout(() => {
      finish(reject, new Error(`${label} 超时（${fmtTimeout(timeoutMs)}）`));
    }, timeoutMs);
    emitter.once(event, onEvent);
    emitter.once('error', onError);
    for (const ev of fails) {
      if (ev !== event && ev !== 'error') emitter.once(ev, onFail);
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 在终端渲染二维码 */
function printQr(url) {
  console.log('\n用手机 Steam App 扫码登录（Steam App → 右下「Steam 令牌」→「扫一扫」）：\n');
  try {
    const qr = require('qrcode-terminal');
    qr.generate(url, { small: true }, (s) => console.log(s));
  } catch {
    console.log('（未安装 qrcode-terminal，直接复制下面的地址也可）');
  }
  console.log(`\n二维码内容: ${url}\n`);
}

/**
 * 创建扫码登录会话（不等待）。返回 { session, url }。
 * 手机端用它把 url 交给 Steam App 打开确认，就能在本机完成登录。
 */
async function createQrSession() {
  const { LoginSession, EAuthTokenPlatformType } = require('steam-session');
  const session = new LoginSession(EAuthTokenPlatformType.SteamClient, proxyOptions());
  // 默认 loginTimeout 只有 30 秒，扫码还没扫会话就被库自己 cancel 了；和 awaitQrSession 对齐成 3 分钟
  try { session.loginTimeout = LOGIN_TIMEOUT_MS; } catch { /* 老版本没有该属性时忽略 */ }
  try {
    const started = await session.startWithQR();
    if (!started || !started.qrChallengeUrl) throw new Error('Steam 没有返回二维码地址');
    return { session, url: started.qrChallengeUrl };
  } catch (e) {
    try { if (typeof session.cancelLoginAttempt === 'function') session.cancelLoginAttempt(); } catch { /* ignore */ }
    throw e;
  }
}

/** 等待会话被确认，成功后保存凭据 */
async function awaitQrSession(session, { timeoutMs = LOGIN_TIMEOUT_MS, save = true, signal } = {}) {
  try {
    await once(session, 'authenticated', {
      timeoutMs,
      label: '扫码登录',
      failEvents: ['timeout'],
      signal,
    });
    const refreshToken = session.refreshToken;
    if (!refreshToken) throw new Error('认证通过但没有拿到 refresh token，请重试');
    const accountName = session.accountName || null;
    if (save) saveToken({ refreshToken, accountName }, { newAccount: true });
    return { refreshToken, accountName };
  } catch (e) {
    try {
      if (!session.refreshToken && typeof session.cancelLoginAttempt === 'function') session.cancelLoginAttempt();
    } catch { /* ignore */ }
    throw e;
  }
}

/**
 * 从 startWithCredentials 的返回里识别是否需要二次确认。
 * steam-session 在 startWithCredentials 返回 { actionRequired, validActions }，
 * DeviceConfirmation(4) 表示要在 Steam 手机应用里确认登录，
 * EmailConfirmation(5) 表示要去邮箱点确认链接；老代码监听的 'deviceConfirmation'
 * 事件在当前库版本里根本不会触发，所以必须以返回的 validActions 为准。
 */
function confirmTypeFromStart(res, guardTypes) {
  const actions = res && Array.isArray(res.validActions) ? res.validActions : [];
  const has = (t) => actions.some((a) => a && a.type === t);
  if (has(guardTypes.DeviceConfirmation)) return 'device';
  if (has(guardTypes.EmailConfirmation)) return 'email';
  return null;
}

/**
 * 从 startWithCredentials 的返回里识别需要哪种 Steam Guard 验证码。
 * steam-session 1.9.x 的 LoginSession 没有 steamGuardCodeType 属性（旧代码读它永远是 undefined），
 * 必须和二次确认一样从 validActions 判断：
 *   DeviceCode(3) = 手机令牌动态码，EmailCode(2) = 邮箱验证码。
 * 两者同时可用时按库 submitSteamGuardCode 的优先级取 EmailCode。
 */
function codeTypeFromStart(res, guardTypes) {
  const actions = res && Array.isArray(res.validActions) ? res.validActions : [];
  const has = (t) => actions.some((a) => a && a.type === t);
  if (has(guardTypes.EmailCode)) return 'email';
  if (has(guardTypes.DeviceCode)) return 'device';
  return null;
}

/**
 * 从 startWithCredentials 的返回里汇总登录保护信息。
 * - confirmType：Steam 允许的免验证码确认方式（手机确认优先于邮箱确认）；
 * - codeType/codeDetail：Steam 给出的验证码方式（邮箱验证码带掩码邮箱 detail）。
 * Steam 可能同时给出「手机确认 + 令牌动态码」，两者满足其一即可登录，
 * 因此调用方要按 confirmType 优先走确认，只有没有确认方式时验证码才是必须的。
 */
function guardInfoFromStart(res, guardTypes) {
  const actions = res && Array.isArray(res.validActions) ? res.validActions : [];
  const find = (t) => actions.find((a) => a && a.type === t);
  const emailCode = find(guardTypes.EmailCode);
  const deviceCode = find(guardTypes.DeviceCode);
  const codeAction = emailCode || deviceCode;
  const codeType = emailCode ? 'email' : deviceCode ? 'device' : null;
  const codeDetail = codeAction && typeof codeAction.detail === 'string' ? codeAction.detail : '';
  const confirmType = find(guardTypes.DeviceConfirmation) ? 'device'
    : find(guardTypes.EmailConfirmation) ? 'email' : null;
  return { codeType, codeDetail, confirmType };
}

/** 判断账号密码登录的异常是不是 Steam 要求人机验证（EResult 101 / NeedCaptcha） */
function isCaptchaRequiredError(e) {
  if (!e) return false;
  if (Number(e.eresult) === 101) return true;
  const msg = typeof e === 'string' ? e : String((e && e.message) || e);
  return /NeedCaptcha|EResult[^0-9]{0,4}101\b|captcha/i.test(msg);
}

/**
 * 账号密码登录（网页/手机端用）。返回 { session, codeType, needsCode, needsConfirm, confirmType }，
 * 调用方按需 submitSteamGuardCode，然后 await once(session,'authenticated')。
 * 有 Steam App 的账号会收到「确认登录」推送，直接在手机上点确认即可。
 */
async function createPasswordSession({ user, pass } = {}) {
  if (!user || !pass) throw new Error('需要账号与密码');
  const { LoginSession, EAuthTokenPlatformType, EAuthSessionGuardType } = require('steam-session');
  const session = new LoginSession(EAuthTokenPlatformType.SteamClient, proxyOptions());
  // 默认 loginTimeout 只有 30 秒：手机确认/输入验证码稍慢就会被库判超时，统一放宽到 3 分钟
  try { session.loginTimeout = LOGIN_TIMEOUT_MS; } catch { /* 老版本没有该属性时忽略 */ }
  let started;
  try {
    started = await session.startWithCredentials({ accountName: user, password: pass });
  } catch (e) {
    try { if (typeof session.cancelLoginAttempt === 'function') session.cancelLoginAttempt(); } catch { /* ignore */ }
    throw e;
  }
  const info = guardInfoFromStart(started, EAuthSessionGuardType);
  const codeType = info.codeType;
  const confirmType = info.confirmType;
  // 只有 Steam 没给任何「确认登录」方式时，验证码才是必须的；
  // 同时给出手机确认和令牌动态码时以确认优先，验证码仅作为可选的备用入口。
  const needsCode = !!codeType && !confirmType;
  return {
    session,
    codeType,
    codeDetail: info.codeDetail,
    codeAvailable: !!codeType,
    confirmType,
    deviceConfirm: confirmType === 'device',
    needsConfirm: !!confirmType,
    needsCode,
  };
}

/** 登录成功后的收尾：校验 token 并落盘 */
function finishSession(session, fallbackName) {
  const refreshToken = session.refreshToken;
  if (!refreshToken) throw new Error('认证通过但没有拿到 refresh token');
  const accountName = session.accountName || fallbackName || null;
  saveToken({ refreshToken, accountName }, { newAccount: true });
  return { refreshToken, accountName };
}

/**
 * 二维码登录，成功后把 refresh token 落盘。
 */
async function qrLogin({ onLog = () => {}, onQr = printQr, timeoutMs = 180000 } = {}) {
  const { session, url } = await createQrSession();
  onQr(url);
  onLog('等待手机确认…');
  const res = await awaitQrSession(session, { timeoutMs });
  onLog(`✔ 已登录: ${res.accountName ? logsafe.account(res.accountName) : '（未知账号）'}`);
  return res;
}

/**
 * 账号密码登录（可选路径）。getCode() 在需要 Steam Guard 验证码时被调用。
 */
async function passwordLogin({ user, pass, getCode, onLog = () => {}, onPrompt = () => {}, timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  if (!user || !pass) throw new Error('需要账号与密码');
  const { LoginSession, EAuthTokenPlatformType, EAuthSessionGuardType } = require('steam-session');
  const session = new LoginSession(EAuthTokenPlatformType.SteamClient, proxyOptions());
  try { session.loginTimeout = timeoutMs; } catch { /* 老版本没有该属性时忽略 */ }

  session.on('steamGuard', () => { onPrompt('需要 Steam Guard 验证码'); });

  const started = await session.startWithCredentials({ accountName: user, password: pass });
  const { codeType, confirmType } = guardInfoFromStart(started, EAuthSessionGuardType);

  // 设备确认/邮箱确认的事件在当前 steam-session 里不会触发，按 validActions 主动提示；
  // 有确认方式就不强制要验证码，只有 Steam 明确只给验证码时才向用户索要。
  if (confirmType === 'device') {
    onPrompt('请在手机 Steam App 上点“确认登录”');
    onLog('等待在 Steam 手机应用确认登录…');
  } else if (confirmType === 'email') {
    onPrompt('请在注册邮箱点击 Steam 确认链接');
    onLog('等待在注册邮箱确认登录…');
  } else if (codeType) {
    // 需要验证码时，startWithCredentials 已完成但 authenticated 还没触发
    const code = await getCode(codeType);
    await session.submitSteamGuardCode(code);
  }

  await once(session, 'authenticated', {
    timeoutMs,
    label: '密码登录',
    failEvents: ['timeout'],
  });
  const refreshToken = session.refreshToken;
  if (!refreshToken) throw new Error('认证通过但没有拿到 refresh token');
  saveToken({ refreshToken, accountName: session.accountName || user }, { newAccount: true });
  onLog(`✔ 已登录: ${logsafe.account(session.accountName || user)}`);
  return { refreshToken, accountName: session.accountName || user };
}

/**
 * 连 Steam 的超时（毫秒）：默认 15 秒。
 *
 * 以前写死 30 秒。跨境线路卡住时，用户要盯着任务卡满半分钟才看到「连接 Steam 超时」——
 * 而超时之后上层（packjob / videoplay）本来就会 resetSharedClient()，下一次重试用一条新线路，
 * 所以早失败并不会让结果更糟，只会让重试提前开始。
 *
 * 3.2.34-beta.5 起默认放宽到 15 秒：经代理/加速器时「取 CM 列表 → 并发探测 → CONNECT 握手 → LogOn」
 * 每一步都可能要 1~3 秒，10 秒预算在真机日志里被两段探测耗掉一半，连得上的节点也被分段超时误杀。
 * 仍可用 settings.json 的 steamConnectTimeoutMs 或环境变量 WEMP_CONNECT_TIMEOUT_MS 覆盖（3~60 秒）。
 */
function connectTimeoutMs() {
  const pick = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 3000 && n <= 60000 ? Math.round(n) : null;
  };
  const env = pick(process.env.WEMP_CONNECT_TIMEOUT_MS);
  if (env) return env;
  try {
    const { config } = require('./config');
    const file = require('path').join(config.CACHE_DIR, 'settings.json');
    const j = JSON.parse(require('fs').readFileSync(file, 'utf8')) || {};
    const fromSettings = pick(j.steamConnectTimeoutMs);
    if (fromSettings) return fromSettings;
  } catch { /* 没配、读不到都按默认走 */ }
  return 15000;
}

/**
 * Steam 的 EResult 里这些属于连接/临时故障，可以换节点再试；认证错误、风控、
 * LogonSessionReplaced 等重试只会再次失败甚至二次顶号，必须立刻抛给用户。
 */
const RETRYABLE_LOGON_ERESULTS = new Set([
  2,  // Fail
  3,  // NoConnection
  10, // Busy
  16, // Timeout
  20, // ServiceUnavailable
  35, // ConnectFailed
  36, // HandshakeFailed
  37, // IOFailure
  38, // RemoteDisconnect
  48, // TryAnotherCM
]);

function isRetryableLogonError(e) {
  if (!e) return false;
  if (e.accountChanged) return false; // 退出/换号导致的连接作废不要换节点重试
  const msg = String(e.message || '');
  if (/^连接 Steam 超时/.test(msg)) return true;
  if (e.eresult === undefined || e.eresult === null || e.eresult === '') return true;
  return RETRYABLE_LOGON_ERESULTS.has(Number(e.eresult));
}

/** 建一个 steam-user 实例；prefer443 时打开 webCompatibilityMode（CM 只挑 websockets 且端口 :443） */
function createSteamClient(prefer443) {
  const SteamUser = require('steam-user');
  const opts = Object.assign({ autoRelogin: false, renewRefreshTokens: true }, proxyOptions());
  if (prefer443) opts.webCompatibilityMode = true;
  return new SteamUser(opts);
}

/**
 * 取一次 websocket 类型的 CM 列表（steamglobal）。
 * 走 steam-user 自己的 _apiRequest，结果会进它 5 分钟的 TTL 缓存（缓存 key 不含 query string，
 * 因此后续 _doConnection——包括 fallback 阶段——命中的都是这份 websockets 列表，这是有意行为：
 * 443 策略开启后统一只从 websocket CM 里选点）。紧接着的 logOn 直接复用，不多一次网络请求。
 */
async function listWebsocketCm(client) {
  try {
    if (!client || typeof client._apiRequest !== 'function') return [];
    const res = await client._apiRequest('GET', 'ISteamDirectory', 'GetCMListForConnect', 1,
      { format: 'vdf', cellid: '0', cmtype: 'websockets' }, 300);
    // logOn() 会重建 _ttlCache，探测时拿到的列表缓存会被清掉；留一份原始响应，
    // 选点前（patchCmSelection）原样塞回 TTL 缓存，避免 _doConnection 又经代理请求一遍（2~3 秒）
    try { client._wempkgCmRaw = res; } catch { /* ignore */ }
    const raw = (res && res.response && res.response.serverlist) || [];
    const arr = Array.isArray(raw) ? raw : Object.keys(raw).map((k) => raw[k]);
    return arr.filter((s) => s && s.realm === 'steamglobal' && s.type === 'websockets');
  } catch { return []; }
}

/**
 * 有 :443 的 websocket CM 节点时，给 client 打开 webCompatibilityMode，让登录走 443。
 * 不少加速器只接管 443（商店/社区那类），而 steam-user 默认挑的 CM 在 27017–27025 端口，
 * 那些端口不被加速就会一直超时（表现：扫码登录正常，下载报「连接 Steam 超时」）。
 * 探测本身限时（默认 2.5 秒；connect() 里配了代理时会给 5 秒，经代理取列表实测要 2~3 秒）：
 * 拿不到列表、超时都按「没开」处理，不能把连接预算耗在探测上。
 * @returns {Promise<number>} 443 候选数量（0 = 未开启）
 */
async function preferCmOn443(client, { timeoutMs = 2500 } = {}) {
  let timer = null;
  const list = await Promise.race([
    listWebsocketCm(client),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
  ]);
  if (timer) clearTimeout(timer);
  if (!list || !list.length) return 0;
  const endpoints = [];
  for (const s of list) {
    const ep = String((s && s.endpoint) || '');
    if (ep.endsWith(':443') && !endpoints.includes(ep)) endpoints.push(ep);
  }
  if (endpoints.length > 0) {
    // 直接改 options：这里值一定合法，也不需要 setOption 的其它联动
    client.options.webCompatibilityMode = true;
    // connect() 接着要对这批端点做并发可达性探测，记在实例上，省得再取一次列表
    try { client._wempkg443 = endpoints; } catch { /* ignore */ }
  }
  return endpoints.length;
}

/**
 * 单个 CM 端点可达性探测：只做 TCP + TLS 握手（不校验证书，只为判断通不通），
 * 成功返回耗时 ms，失败/超时返回 null。
 */
function probeCmEndpoint(endpoint, timeoutMs) {
  return new Promise((resolve) => {
    const ep = String(endpoint || '');
    const idx = ep.lastIndexOf(':');
    const host = idx > 0 ? ep.slice(0, idx) : ep;
    const port = idx > 0 ? Number(ep.slice(idx + 1)) || 443 : 443;
    let done = false;
    let sock = null;
    const t0 = Date.now();
    const finish = (ms) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (sock) sock.destroy(); } catch { /* ignore */ }
      resolve(ms);
    };
    // 定时器不能 unref：正等在这个 Promise 上，提前退出进程会把结果变成假成功
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      const tls = require('tls');
      const opts = { host, port, servername: tlsServername(host), rejectUnauthorized: false };
      if (!net.isIP(host)) opts.family = netpref.family();
      sock = tls.connect(opts);
      sock.once('secureConnect', () => finish(Date.now() - t0));
      sock.once('error', () => finish(null));
    } catch { finish(null); }
  });
}

/**
 * 经 HTTP 代理探测单个 CM 端点：与 steam-user 走同一条 CONNECT + TLS 路径
 * （@doctormckay/stdlib 的 getProxyAgent），成功返回耗时 ms，失败/超时返回 null。
 * 配了代理（手动代理 / 安卓系统代理）时不能拿直连探测结果当依据，必须走代理测。
 */
function probeCmEndpointViaProxy(endpoint, proxyUrl, timeoutMs) {
  return new Promise((resolve) => {
    const ep = String(endpoint || '');
    const idx = ep.lastIndexOf(':');
    const host = idx > 0 ? ep.slice(0, idx) : ep;
    const port = idx > 0 ? Number(ep.slice(idx + 1)) || 443 : 443;
    let done = false;
    let req = null;
    let agent = null;
    const t0 = Date.now();
    const finish = (ms) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (req) req.destroy(); } catch { /* ignore */ }
      try { if (agent) agent.destroy(); } catch { /* ignore */ }
      resolve(ms);
    };
    // 定时器不能 unref：正在等这个 Promise，提前退出进程会把结果变成假成功
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      const { getProxyAgent } = require('@doctormckay/stdlib/http');
      const https = require('https');
      agent = getProxyAgent(true, proxyUrl, timeoutMs);
      const requestOpts = {
        host,
        hostname: host,
        port,
        path: '/',
        method: 'GET',
        agent,
        servername: tlsServername(host),
        rejectUnauthorized: false,
        headers: { Connection: 'close' },
      };
      if (!net.isIP(host)) requestOpts.family = netpref.family();
      req = https.request(requestOpts);
      req.on('socket', (sock) => {
        if (!sock) return;
        if (sock.connecting === false) { finish(Date.now() - t0); return; }
        if (typeof sock.once === 'function') {
          sock.once('secureConnect', () => finish(Date.now() - t0));
          sock.once('error', () => finish(null));
        }
      });
      req.on('response', () => finish(Date.now() - t0));
      req.on('error', () => finish(null));
      req.end();
    } catch { finish(null); }
  });
}

/**
 * 并发探测一批 CM 端点：只要有一个握手成功就立刻返回（其余端点一并拉黑，让 steam-user
 * 只能用这个可达节点）；全部失败/超时返回 best=null。
 *
 * 为什么不等全部：总连接预算有限（默认 15 秒，还要分给取列表与握手），而 steam-user 自己只在按负载排序的前 5 个里随机
 * 挑一个、单次连接超时 1s→2s 翻倍，慢线路/多数节点不通时往往只来得及试 2 个就耗完预算
 * （3.2.34-beta.1 真机日志）。这里并发测一遍，首个可达的就能直接交给它，并按实测耗时放宽
 * 单次握手超时。配了代理时走代理测（3.2.34-beta.2 真机日志：有代理时跳过了探测，又退回到
 * steam-user 随机试错，1s/2s 超时下连不上）。
 * @returns {Promise<{best: {endpoint: string, ms: number}|null, total: number, failed: string[]}>}
 */
async function probeCmEndpoints(endpoints, { timeoutMs = 3000, probe, proxy } = {}) {
  const list = Array.from(new Set((endpoints || []).map((e) => String(e || '')).filter(Boolean)));
  if (!list.length) return { best: null, total: 0, failed: [] };
  const fn = typeof probe === 'function' ? probe
    : (proxy
      ? ((ep) => probeCmEndpointViaProxy(ep, proxy, timeoutMs))
      : ((ep) => probeCmEndpoint(ep, timeoutMs)));
  return new Promise((resolve) => {
    let settled = false;
    let pending = list.length;
    const finish = (best) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 除了选中的那个，其余端点（含还没探完的）一律算作不可达，避免 steam-user 再随机抽中
      const failed = best ? list.filter((ep) => ep !== best.endpoint) : list.slice();
      resolve({ best, total: list.length, failed });
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    for (const ep of list) {
      Promise.resolve().then(() => fn(ep)).then((ms) => {
        const v = Number.isFinite(ms) ? ms : null;
        if (v !== null) finish({ endpoint: ep, ms: v });
        else if (--pending === 0) finish(null);
      }, () => { if (--pending === 0) finish(null); });
    }
  });
}

const CM_LIST_CACHE_KEY = 'API_GET_https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v0001/';

/**
 * steam-user 的 logOn() 会调用 _initProperties(true)，把 _ttlCache 整个重建：
 *  - 之前写进去的 CM_DQ_* 黑名单全被清空（beta.4 真机日志：探测选中 fra1，它仍随机抽中 lax1）；
 *  - 探测时拿到的 CM 列表缓存也没了，_doConnection() 会再经代理请求一次列表（又 2~3 秒）。
 * 所以在实例的 _doConnection 上包一层：每次选点前把黑名单和 CM 列表补回去，
 * 让它只能在探测出的可达节点里选，并且不再重复请求列表。
 */
function patchCmSelection(client, bestEndpoint, dqEndpoints) {
  if (!client || typeof client._doConnection !== 'function') return;
  const orig = client._doConnection.bind(client);
  const raw = client._wempkgCmRaw;
  const bestKey = bestEndpoint ? `CM_DQ_websockets_${bestEndpoint}` : '';
  const dqKeys = (dqEndpoints || []).map((ep) => `CM_DQ_websockets_${ep}`);
  client._doConnection = function patchedDoConnection(...args) {
    try {
      const cache = client._ttlCache;
      if (cache && typeof cache.add === 'function') {
        if (raw) cache.add(CM_LIST_CACHE_KEY, raw, 1000 * 300);
        // 选中的可达节点如果上一轮失败被 steam-user 自己写进黑名单，先摘掉：
        // 否则其余端点又被我们全拉黑，它会判定「全被拉黑」而清空黑名单，退回随机抽
        if (bestKey && typeof cache.delete === 'function') cache.delete(bestKey);
        for (const k of dqKeys) cache.add(k, 1, 1000 * 60 * 2);
      }
    } catch { /* ignore */ }
    return orig(...args);
  };
}

/**
 * 443 优先策略的公共前半段（下载连接 connect 与社区 cookie 连接 fetchCookies 共用）：
 * 取 CM 列表 → 有 :443 候选就开 webCompatibilityMode → 并发探测可达性（有代理就走代理）→
 * 把可达节点留给 steam-user、其余拉黑并挂钩补回 TTL 缓存。
 * @returns {Promise<{n443: number, try443: boolean, budget: number}>}
 *          budget>0 表示探测到可达节点、该给 443 阶段分配的总预算（ms）；0 表示按默认比例分段。
 */
async function prepareCm443(client, { deadline, proxy = '', probeCm, onLog = () => {} } = {}) {
  // 经代理取 CM 列表实测要 2~3 秒，2.5 秒限时会让前两次 attempt 直接拿不到候选、退回默认端口
  const n443 = await preferCmOn443(client, proxy ? { timeoutMs: 5000 } : undefined);
  if (n443 <= 0) return { n443: 0, try443: false, budget: 0 };
  onLog(`Steam CM 优先走 443 端口（候选 ${n443} 个）`);
  const endpoints = Array.isArray(client._wempkg443) ? client._wempkg443 : [];
  const canProbe = endpoints.length > 0
    && !!(client._ttlCache && typeof client._ttlCache.add === 'function');
  if (!canProbe) {
    onLog('443 端口探测跳过：客户端不支持探测，按原分段策略尝试');
    return { n443, try443: true, budget: 0 };
  }
  // 配了 HTTP 代理时经代理探测（与 steam-user 同一条 CONNECT + TLS 路径）；
  // 不能像 beta.2 那样直接跳过探测，否则又退回 steam-user 默认 1s/2s 超时的随机试错。
  const via = proxy ? '（经代理）' : '';
  const probe = typeof probeCm === 'function'
    ? probeCm
    : ((eps) => probeCmEndpoints(eps, proxy ? { proxy, timeoutMs: 4000 } : { timeoutMs: 3000 }));
  let res = { best: null, total: endpoints.length, failed: endpoints };
  try { res = await probe(endpoints); } catch { res = { best: null, total: endpoints.length, failed: endpoints }; }
  if (!res || !res.best) {
    onLog(`443 端口探测${via}：${(res && res.total) || endpoints.length} 个节点全部不可达（加速器/代理可能未接管 Steam CM 流量）`);
    // 443 全不可达：回退普通端口时继续复用客户端里已经取到的 websockets 列表
    // （线上实测 74 个 websockets 节点里只有 14 个是 443，其余 27018/27019 等可直接回退），
    // 不再新建 client 重新请求一次列表。
    // 注意不要把探测失败的 443 端点写进 CM_DQ：探测只有 3~4 秒超时，经加速器/TUN 时可能误判；
    // 若加速器实际只接管 443，全拉黑后回退只能抽中 27018/27028 等非 443 节点，反而必然超时。
    // 这里只补回列表缓存（logOn 重建 _ttlCache 后会丢），让 steam-user 在完整列表里自行选点。
    try { client.options.webCompatibilityMode = false; } catch { /* ignore */ }
    patchCmSelection(client, null, []);
    return { n443, try443: false, budget: 0 };
  }
  const best = res.best;
  onLog(`443 端口探测${via}：可达 ${best.endpoint}（${best.ms} ms），共 ${res.total || endpoints.length} 个候选`);
  // 把其余端点写进 steam-user 的 CM 黑名单（键名与它内部 _ttlCache 的黑名单一致），
  // 这样它按负载排序后只会挑中这个可达节点
  for (const ep of (res.failed || [])) {
    try { client._ttlCache.add(`CM_DQ_websockets_${ep}`, 1, 1000 * 60 * 2); } catch { /* ignore */ }
  }
  // logOn() 会重建 _ttlCache，上面这份黑名单和列表缓存会被清掉：在 _doConnection 前补回去
  patchCmSelection(client, best.endpoint, res.failed || []);
  // 单次握手超时按实测延迟放宽（steam-user 默认 1s 起步，慢线路/代理会误杀可达节点）
  try {
    client._connectTimeout = Math.min(6000, Math.max(2000, Math.round(best.ms * 2 + 500)));
  } catch { /* ignore */ }
  // 探测已证明有可达节点：剩余预算全给 443 阶段（退回阶段只在 443 很快失败时还有余量才试）
  const budget = Math.max(1000, (deadline || (Date.now() + 15000)) - Date.now());
  return { n443, try443: true, budget };
}

/** 用给定 client 完成一次 logOn 并等 loggedOn；失败就地清理，不留半开连接 */
async function logOnOnce(client, refreshToken, { timeoutMs, onLog, epoch }) {
  // 准备/探测期间账号已经退出或切换：不能再拿旧 refresh token 发起 logOn
  if (epoch !== undefined && epoch !== accountEpoch) {
    throw Object.assign(new Error('账号已退出或切换，连接作废'), { accountChanged: true });
  }
  // 把 steam-user 选点/连接失败的关键 debug 透到任务日志：真机排查时能直接看到抽中了哪个 CM、
  // 是握手超时还是被断开。只转发这几类，避免把内部 debug 全量刷进任务卡。
  try {
    client.on('debug', (m) => {
      const s = String(m || '');
      if (/Randomly chose|Connecting to WebSocket CM|WS connection timed out|WebSocket disconnected with error/.test(s)) {
        onLog(`[steam] ${s}`);
      }
    });
  } catch { /* 假 client 不一定实现了 debug 事件，忽略 */ }
  // Steam 会在连接期间轮换 refresh token（renewRefreshTokens: true）：新 token 只存在内存里，
  // 不落盘的话进程重启后还在用旧的，旧 token 被作废就表现为「隔一阵又要重新登录」
  client.on('refreshToken', (t) => {
    // 连接建立后账号被退出/切换：旧连接轮换出的 token 不能覆盖新账号的凭据
    if (epoch !== undefined && epoch !== accountEpoch) return;
    try { if (t) saveToken({ refreshToken: t }, { epoch }); } catch (e) { onLog(`⚠ 新 refresh token 落盘失败: ${e.message}`); }
  });
  const loggedOn = once(client, 'loggedOn', { timeoutMs, label: '连接 Steam' });
  client.logOn({ refreshToken });
  try {
    await loggedOn;
  } catch (e) {
    // 超时（或握手期报错）时，这条连接还没交给任何调用方 —— packjob 的 sharedClient 尚未赋值，
    // resetSharedClient() 拿不到它。不就地收掉的话：半开连接仍在后台握手，甚至稍后连上，
    // 占着一条没人用的 CM 会话；而 once() 已把 'error' 监听摘掉，后续 socket 报错会被
    // EventEmitter 抛成未捕获异常（crashguard 一分钟 3 次直接退出进程）。
    try { client.logOff(); } catch { /* 未连上时 logOff 自己也可能抛 */ }
    client.on('error', () => {}); // 挡住后续报错，直到 GC
    throw e;
  }
  if (epoch !== undefined && epoch !== accountEpoch) {
    try { client.logOff(); } catch { /* ignore */ }
    throw Object.assign(new Error('账号已退出或切换，连接作废'), { accountChanged: true });
  }
  try {
    if (typeof client.setPersona === 'function') client.setPersona(1); // 1 = EPersonaState.Online
  } catch { /* 无所谓 */ }
  onLog(`已连接: ${client.steamID ? logsafe.account(client.steamID.getSteamID64()) : 'unknown'}`);
  // 分块下载换成本地实现：steam-user 的 downloadChunk 收包用 latin1 字符串 + O(n²) 拼接，
  // 真机上一个大文件就能把一个核钉满（见 src/chunkfetch.js 头注释）
  require('./chunkfetch').install(client);
  return client;
}

/**
 * 用 refresh token 连上 Steam。
 *
 * 先探一次 CM 列表，有 :443 的 websocket 节点就先只连这些（很多加速器只接管 443，
 * 默认的 27017–27025 端口会一直连不上）；443 阶段失败再退回全部节点。
 * 拿到 443 候选后会先并发探测一遍（配了 HTTP 代理就走代理测）：首个可达节点留给 steam-user，
 * 其余拉黑，并按实测耗时放宽单次握手超时 —— 避免它随机抽中不通的节点、被 1s/2s
 * 的默认超时早早判死。全部不可达时直接跳过 443 阶段，日志写明原因。
 * 两段共用同一个总超时预算；都失败时报的仍是总超时，不把分段数字露给用户。
 */
async function connect(refreshToken, { onLog = () => {}, createClient, probeCm } = {}) {
  if (!refreshToken) throw new Error('还没有登录凭据，先执行: node bin/wempkg.js steamjs login');
  // 15 秒而不是 30 秒：超时后上层会换一条新线路重试（见 packjob 的 resetSharedClient）
  const timeoutMs = connectTimeoutMs();
  onLog(`连接 Steam（超时 ${fmtTimeout(timeoutMs)}）`);
  // 测试注入口：用例传一个假 client 工厂（443 那轮一次、退回那轮再要一个），不必真连 Steam。
  // 生产调用方从不传这个参数。
  const make = (prefer443) => (createClient ? createClient(prefer443) : createSteamClient(prefer443));

  const deadline = Date.now() + timeoutMs;
  const epoch = accountEpoch;
  let lastErr = null;
  const first = make(false);
  const cfgProxy = proxyOptions().httpProxy || '';
  const plan = await prepareCm443(first, { deadline, proxy: cfgProxy, probeCm, onLog });
  const { n443, try443, budget: phase1Budget } = plan;
  if (try443) {
    const remain = Math.max(1000, deadline - Date.now());
    const phase1 = phase1Budget || Math.max(1000, Math.min(6000, Math.floor(remain * 0.6)));
    try {
      return await logOnOnce(first, refreshToken, { timeoutMs: phase1, onLog, epoch });
    } catch (e) {
      lastErr = e;
      if (!isRetryableLogonError(e)) throw e;
      onLog(`443 端口连接失败（${e.message}），退回全部 CM 节点`);
    }
  }
  // 443 阶段用满预算（探测到可达节点时）后不会再留保底时间：过期就不要再白试一轮
  const fallbackMs = deadline - Date.now();
  if (fallbackMs >= 200) {
    // 全不可达时 prepareCm443 已把 first 切回普通模式并保留了列表缓存，直接复用；
    // 只有真正尝试过 443 且失败时，才需要新建一个普通客户端（first 已 opt-in 443 并带黑名单）。
    const client = (try443 && n443 > 0) ? make(false) : first;
    try {
      return await logOnOnce(client, refreshToken, { timeoutMs: Math.max(200, fallbackMs), onLog, epoch });
    } catch (e) {
      lastErr = e;
    }
  }
  // 分段超时统一折回总预算的文案
  if (lastErr && /^连接 Steam 超时/.test(String(lastErr.message || ''))) {
    throw new Error(`连接 Steam 超时（${fmtTimeout(timeoutMs)}）`);
  }
  throw lastErr || new Error(`连接 Steam 超时（${fmtTimeout(timeoutMs)}）`);
}

/** 拉取创意工坊条目详情（steam-user 返回的是按 id 索引的对象，不是数组） */
async function getPublishedFileDetails(client, ids) {
  const raw = await invoke(client, 'getPublishedFileDetails', ids.map(String));
  const bag = (raw && raw.files) || raw || {};
  const arr = Array.isArray(bag) ? bag : Object.keys(bag).map((k) => bag[k]);
  return arr.filter((d) => {
    if (!d || !d.publishedfileid) return false;
    // 有 result 字段时必须为 1（OK）
    if (d.result !== undefined && String(d.result) !== '1') return false;
    return true;
  });
}

/**
 * 断点续传：按 chunk 自己下载单个文件。
 *
 * steam-user 自带的 downloadFile 用 'w' 打开文件（会截断）且每次都把所有 chunk 重下一遍，
 * 意外退出后只能从头再来。这里改成：
 *   - 文件按 r+ 打开、ftruncate 到完整大小，chunk 按自己的 offset 直接写进去；
 *   - 每下完一个 chunk 把它的 offset 记到 <文件>.part.json，下次启动只补缺的 chunk；
 *   - 全部下完后按 manifest 的 sha1 校验整个文件，再删掉 .part.json。
 */
async function downloadFileResumable(client, fileManifest, target, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const onProgress = opts.onProgress || (() => {});
  const chunks = normalizeChunks(fileManifest);
  const size = parseInt(fileManifest.size, 10)
    || (chunks.length ? chunks[chunks.length - 1].offset + chunks[chunks.length - 1].size : 0);
  const partFile = target + '.part.json';
  // 本次进程里已经按 manifest 逐块校验过的 offset；最终校验不再重复读这些块。
  const verifiedOffsets = new Set();

  let have = -1;
  try { have = fs.statSync(target).size; } catch { /* 没有 */ }
  const partExists = fs.existsSync(partFile);

  // 没有断点记录但大小已经对：可能是上一次完整下完的，也可能是老版本中断留下的
  // 「整份长度但内容是空洞」的文件 —— 必须做一次完整性检查，确认过才跳过。
  if (have === size && !partExists) {
    const ok = await verifyDownloaded(target, fileManifest).catch(() => false);
    if (ok) {
      onLog(`跳过（已下载完成 ${have} B）`);
      return { resumed: false, skipped: true, bytes: 0 };
    }
    onLog('已有文件校验不通过，重新下载');
  }

  let doneOffsets = new Set();
  if (have > 0) {
    try {
      const st = JSON.parse(fs.readFileSync(partFile, 'utf8'));
      // 2.2.4 及更早的断点记录用 sha 标识分块；同一文件可能出现内容相同、
      // 但 offset 不同的块，继续沿用会误判为“已完成”。旧格式一律丢弃重下。
      // v 是断点格式版本：缺省=1（3.2.27 之前没有这个字段）。将来改格式时按版本分支，
      // 不能靠「字段还在就照用」，否则新格式会被老代码按老语义解析出错块。
      const ver = Number(st.v || 1);
      if (ver === 1 && Number(st.size) === size && Array.isArray(st.doneOffsets)) {
        doneOffsets = new Set(st.doneOffsets
          .map((o) => String(parseInt(o, 10)))
          .filter((o) => /^\d+$/.test(o)));
      }
    } catch { /* 没有断点记录：旧数据不可信，重下 */ }
  }

  const chunkOffset = (c) => String(parseInt(c.offset, 10));

  const fd = fs.openSync(target, have > 0 ? 'r+' : 'w+');
  try {
    fs.ftruncateSync(fd, size);
    // 没有可信断点记录就把已有内容当无效（避免把半截乱序数据当成已下载）
    if (have > 0 && doneOffsets.size === 0) {
      fs.ftruncateSync(fd, 0);
      fs.ftruncateSync(fd, size);
    }
    // 先落一个断点标记：以后就算进程被杀，也能看出「这个文件是下到一半的」。
    // 写盘策略：先写 .tmp 再 rename（原子），并且串成一条链 —— 既不会写一半被 kill
    // 留下半个 JSON，也不会让几个节流写互相覆盖成「更旧的一份进度」。
    let partChain = Promise.resolve();
    const partBody = () => JSON.stringify({ v: 1, size, doneOffsets: Array.from(doneOffsets) });
    const writePart = () => {
      const body = partBody();
      // 上一次写失败（磁盘满/权限）不能把整条链毒死：清掉错误再排下一次，
      // 否则后面所有进度都写不进去，一次偶发失败会把断点变成「永远停在那一刻」。
      partChain = partChain.catch(() => {}).then(async () => {
        const tmp = `${partFile}.tmp`;
        await fs.promises.writeFile(tmp, body);
        await fs.promises.rename(tmp, partFile);
      });
      return partChain;
    };
    try { await writePart(); } catch (e) {
      warnOnce('steam.part.save', '下载断点写入失败，进程被杀后可能需要重下', e);
    }
  
    const pending = chunks.filter((c) => !doneOffsets.has(chunkOffset(c)));
    const totalDone = chunks
      .filter((c) => doneOffsets.has(chunkOffset(c)))
      .reduce((s, c) => s + (Number(c.size) || 0), 0);
    let bytesDone = totalDone;
    if (totalDone > 0) onLog(`断点续传: 已有 ${(totalDone / 1048576).toFixed(1)} MB，还需 ${pending.length} 个分块`);
    onProgress({ bytesDownloaded: bytesDone, totalSizeBytes: size });
  
    if (!pending.length) {
      // 兼容旧断点：.part.json 可能是伪造/写坏的，不能因为“所有 offset 都在”
      // 就把文件当完成。成功返回前再做一次最终校验。
      const ok = await verifyDownloaded(target, fileManifest).catch(() => false);
      if (!ok) {
        try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
        try { fs.rmSync(partFile, { force: true }); } catch { /* ignore */ }
        throw new Error('下载校验失败（断点记录与文件内容不一致），已删除重下');
      }
      try { fs.rmSync(partFile, { force: true }); } catch { /* ignore */ }
      return { resumed: totalDone > 0, bytes: totalDone };
    }
  
    // 按测速排序拿节点（开机那次测速的结果 + 运行时失败降级都在 src/cdn.js 里）
    const allServers = opts.servers && opts.servers.length
      ? opts.servers
      : await cdn.getOrderedServers(client, { onLog });
    if (!allServers.length) throw new Error('拿不到 Steam 内容服务器列表');
    const picker = new cdn.ServerPicker(allServers);
    // 下载途中如果 UU/代理被关掉，网络指纹会变化：这时不重新测速，只把当前网络的
    // 缓存排序读出来重排（直连槽通常就是启动时/之前测好的那份）。
    let pickerNetKey = cdn.networkInfo().key;
    let switchTask = null;
    const refreshServersForNetwork = async () => {
      const key = cdn.networkInfo().key;
      if (key === pickerNetKey) return;
      if (!switchTask) {
        switchTask = (async () => {
          const nextKey = key;
          try {
            const next = opts.onNetworkSwitch ? await opts.onNetworkSwitch(nextKey) : null;
            if (next && next.length) {
              picker.reorder(mergeServerLists(next, picker.servers));
              onLog('网络已切换：按新网络缓存重排 CDN 节点（不重新测速，旧节点保留兜底）');
            } else {
              onLog('网络已切换：当前网络暂无缓存排序，沿用现有节点顺序');
            }
          } catch (e) {
            onLog(`网络已切换，但重排节点失败（${e.message}），沿用现有顺序`);
          } finally {
            pickerNetKey = nextKey;
            switchTask = null;
          }
        })();
      }
      await switchTask;
    };
    // 上一轮遗留的 keep-alive 连接可能已经被对端静默丢弃，先清掉，免得首个请求撞死
    cdn.releaseIdleSockets();
  
    let saveTimer = null;
    let savePending = false;
    const saveState = () => {
      if (savePending) return;
      savePending = true;
      saveTimer = setTimeout(() => {
        savePending = false;
        const tS = mstats.mark();
        // 断点状态里有几百个块偏移，400 ms 一次序列化+落盘也要计入主线程账
        const pWrite = writePart();
        if (pWrite && typeof pWrite.then === 'function') pWrite.then(() => mstats.add('save', tS), () => mstats.add('save', tS));
        else mstats.add('save', tS);
        pWrite.catch((e) => {
          warnOnce('steam.part.save', '下载断点写入失败，进程被杀后可能需要重下', e);
        });
      }, 400);
    };
  
    let next = 0;
    let failure = null;

    // Valve CDN 的 keep-alive 连接空闲几秒后会被对端直接关掉，复用旧 socket 就会
    // "socket hang up"。这类错误不代表节点坏了：清掉闲置连接、原地重试即可，
    // 不能像真失败那样把节点判死（否则最快的节点一被误判，后面全走慢节点）。
    const staleSocketError = (err) => {
      const msg = String((err && err.message) || err || '');
      return /socket hang up|ECONNRESET|EPIPE|ECONNABORTED/i.test(msg);
    };
    let lastChunkAt = Date.now();
    let staleNotices = 0;
    const dropIdleIfStale = () => {
      if (Date.now() - lastChunkAt > 2500) cdn.releaseIdleSockets();
    };
  
    // 取消 / 暂停探针：队列侧传同步函数，分块循环在每个分块开始前检查。
    const cancelledProbe = () => !!(opts.isCancelled && opts.isCancelled());
    const pausedProbe = () => !!(opts.isPaused && opts.isPaused());
    const cancelledError = () => Object.assign(new Error('任务已取消'), { cancelled: true });
    const gate = async () => {
      let announced = false;
      while (pausedProbe()) {
        if (cancelledProbe()) throw cancelledError();
        if (!announced) { announced = true; onLog('已暂停（已下的分块保留，继续后接着下）'); }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (cancelledProbe()) throw cancelledError();
    };

    // 解压输出的缓冲是借来的（chunkfetch 的池子），写完必须还回去，否则下一块又要新分配 1 MB
    const giveBack = (buf) => { try { require('./chunkfetch').releaseDecoded(buf); } catch { /* ignore */ } };
    const writeChunk = (c, data) => new Promise((resolve, reject) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const want = Number(c.size);
      if (!Number.isSafeInteger(want) || buf.length !== want) {
        giveBack(buf);
        reject(new Error(`分块长度不一致：期望 ${want}，实际 ${buf.length}`));
        return;
      }
      // 装了 chunkfetch 的 client，sha1 已在解码步骤校验过（同一份数据、同一个 sha），不再重复算：
      // 大文件每 MB 一次全量 sha1 纯属白烧 CPU。没装的 client（外部传入/测试桩）
      // 仍然按原来的方式校验，避免坏块落盘。
      if (!client.__fastChunk) {
        const wantSha = String(c.sha || '').toLowerCase();
        if (/^[0-9a-f]{40}$/.test(wantSha) && sha1Hex(buf) !== wantSha) {
          giveBack(buf);
          reject(new Error(`分块 hash 不一致：${c.offset}`));
          return;
        }
      }
      let written = 0;
      const next = () => {
        const tW = mstats.mark();
        fs.write(fd, buf, written, buf.length - written, Number(c.offset) + written, (err, n) => {
          if (err) { giveBack(buf); return reject(err); }
          if (!n) { giveBack(buf); return reject(new Error('分块写入 0 字节')); }
          written += n;
          if (written < buf.length) return next();
          giveBack(buf);
          resolve();
        });
        // 只记「提交写请求」的同步开销：等磁盘的时间不是 CPU，别混进来
        mstats.add('write', tW);
      };
      try { next(); } catch (e) { giveBack(buf); reject(e); }
    });
  
    const oneChunk = async (c) => {
      let lastErr = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        // 每个重试回合前也响应暂停/取消：否则网络差时一个分块要重试 8 次，
        // 点取消/暂停要等半分钟以上才生效
        await gate();
        await refreshServersForNetwork();
        const server = picker.next();
        if (!server) break;
        dropIdleIfStale();
        const t0 = Date.now();
        // 第六个参数：让解码线程解完直接落到这个 fd 的这个偏移上。
        // 明文不回主线程，主线程就不会每块做一次 1 MB 的外部内存分配
        // （V8 会按「外部内存压力」触发新生代回收，诊断里正好是一块一次）。
        const res = await new Promise((resolve) => {
          client.downloadChunk(APP_ID, DEPOT_ID, c.sha, server, (err, data) => resolve({ err, data }),
            { fd, offset: Number(c.offset), size: Number(c.size) });
        });
        const elapsedMs = Date.now() - t0;
        lastChunkAt = Date.now();
        if (!res.err && res.data && res.data.written) {
          // 解码线程已经校验过长度和 sha 并写完这块
          cdn.recordSuccess(server.Host, { bytes: res.data.written, ms: elapsedMs });
          doneOffsets.add(chunkOffset(c));
          verifiedOffsets.add(chunkOffset(c));
          bytesDone += Number(c.size);
          onProgress({ bytesDownloaded: bytesDone, totalSizeBytes: size });
          saveState();
          return;
        }
        if (!res.err && res.data) {
          // CDN 返回短块/长块时绝不能写进文件：否则会留下空洞或错位，
          // 最终 SHA 能兜底，但没有 sha 的分块只能靠这里拦住。
          if (res.data.length !== Number(c.size)) {
            giveBack(res.data);
            lastErr = new Error(`分块长度不一致：期望 ${c.size}，实际 ${res.data.length}`);
            onLog(`分块长度异常：${server.Host || '?'} 返回 ${res.data.length}/${c.size} B，换下一台节点`);
            picker.fail(server, lastErr.message);
            continue;
          }
          // 真实下载吞吐比测速首字节更能识别“延迟低但几乎不动”的节点，
          // 成功一次也会清掉跨进程健康记录里的连续失败。
          cdn.recordSuccess(server.Host, { bytes: res.data.length, ms: elapsedMs });
          await writeChunk(c, res.data);
          doneOffsets.add(chunkOffset(c));
          verifiedOffsets.add(chunkOffset(c));
          bytesDone += Number(c.size);
          onProgress({ bytesDownloaded: bytesDone, totalSizeBytes: size });
          saveState();
          return;
        }
        lastErr = res.err;
        if (staleSocketError(res.err)) {
          // 连接被对端回收：节点本身没问题，清掉闲置连接后原地再试一次
          cdn.releaseIdleSockets();
          lastChunkAt = Date.now();
          if (staleNotices++ < 3) {
            onLog(`分块重连：${server.Host || '?'} 连接已失效（${res.err.message}），重建连接重试`);
          }
          continue;
        }
        // 任何失败（含 Request timed out）都算这台节点这一轮不行：换排序里的下一台，
        // 而不是对着同一个节点重试到整份文件失败。
        onLog(`分块重试：${server.Host || '?'} 失败（${(res.err && res.err.message) || '无数据'}），换下一台节点`);
        picker.fail(server, (res.err && res.err.message) || '无数据');
        if (!picker.alive().length) await new Promise((r) => setTimeout(r, 300));
      }
      throw new Error(`分块 ${c.sha} 下载失败: ${lastErr ? lastErr.message : '未知错误'}`);
    };
  
    const worker = async () => {
      while (!failure) {
        try {
          // 暂停 / 取消都在分块边界响应：暂停不丢已下的分块，取消抛错让队列记「已取消」
          await gate();
          const idx = next++;
          if (idx >= pending.length) return;
          await oneChunk(pending[idx]);
        } catch (e) {
          failure = e;
          return;
        }
      }
    };
  
    const workers = [];
    const parallel = Math.min(4, pending.length);
    for (let i = 0; i < parallel; i++) workers.push(worker());
    // 不能用 Promise.all：它一收到第一条拒绝就返回，另外几条 worker 手里那块可能还在
    // 解码线程里往同一个 fd 写 —— 随后 finally 里的 closeSync(fd) 会把 fd 号放回池子，
    // 线程再写就是 EBADF，更糟的是这个号可能已经被别的文件/连接复用，数据就写串了。
    // 取消/失败都要等所有 worker 真正收手，再关 fd。
    const settledAll = await Promise.allSettled(workers);
    if (!failure) {
      const bad = settledAll.find((r) => r.status === 'rejected');
      if (bad) failure = bad.reason;
    }
  
    if (saveTimer) clearTimeout(saveTimer);
    try { await writePart(); } catch (e) {
      warnOnce('steam.part.save', '下载断点写入失败，进程被杀后可能需要重下', e);
    }
  
    if (failure) throw failure;
  
    // 整体校验：优先整文件 sha；没有 sha 时逐块校验覆盖和 hash。
    // 这一步必须放在删除 .part.json 之前，否则坏文件会被下一次当成“已完成”。
    const verified = await verifyDownloaded(target, fileManifest, { verifiedOffsets }).catch(() => false);
    if (!verified) {
      try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
      try { fs.rmSync(partFile, { force: true }); } catch { /* ignore */ }
      throw new Error('下载校验失败（文件 hash 或分块不一致），已删除重下');
    }
    try { fs.rmSync(partFile, { force: true }); } catch { /* ignore */ }
    return { resumed: totalDone > 0, bytes: bytesDone };
  } finally {
    fs.closeSync(fd);
  }
}

function sha1File(file) {
  return new Promise((resolve, reject) => {
    const h = require('crypto').createHash('sha1');
    const rs = fs.createReadStream(file);
    rs.on('data', (d) => h.update(d));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 从指定节点取 manifest（steam-user 的 getManifest 内部会随机挑节点，
 * 这里临时把 getContentServers 固定成单台，就能强制它走我们选好的线路）。
 *
 * 共享 client 上的方法替换必须串行，否则并发调用会互相覆盖，最终把
 * getContentServers 永久固定在某个节点，导致后续 failover 失效。
 */
const clientMethodLocks = new WeakMap();

function withClientMethodLock(client, fn) {
  const prev = clientMethodLocks.get(client) || Promise.resolve();
  const run = prev.then(fn, fn);
  clientMethodLocks.set(client, run.catch(() => {}));
  return run;
}

async function getManifestFrom(client, manifestId, server) {
  return withClientMethodLock(client, async () => {
    const orig = client.getContentServers;
    client.getContentServers = async () => ({ servers: [server] });
    try {
      return await invoke(client, 'getManifest', APP_ID, DEPOT_ID, String(manifestId), 'public');
    } finally {
      client.getContentServers = orig;
    }
  });
}

/**
 * 取 manifest 时按测速顺序逐台重试：steam-user 默认只有一次机会、10 秒硬超时，
 * 国内链路一次抖动就整条任务判死（就是「第一个下载完后面全报 Request timed out」的病根）。
 */
async function getManifestWithFailover(client, manifestId, orderedServers, { onLog = () => {} } = {}) {
  const picker = new cdn.ServerPicker(orderedServers);
  const attempts = Math.min(4, Math.max(2, orderedServers.length));
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const server = picker.next();
    if (!server) break;
    const t0 = Date.now();
    try {
      const m = await getManifestFrom(client, manifestId, server);
      const ms = Date.now() - t0;
      // manifest 成功也清掉该节点的连续失败；不把 manifest 字节算进吞吐均值
      cdn.recordSuccess(server.Host, { ms });
      writeManifestCache(manifestId, m);
      onLog(`manifest 已取回（${server.Host}，${ms}ms）`);
      return m;
    } catch (err) {
      lastErr = err;
      onLog(`manifest 节点 ${server.Host} 失败（${Date.now() - t0}ms）：${err.message}，按测速顺序换下一台`);
      picker.fail(server, err.message);
    }
  }
  throw lastErr || new Error('取 manifest 失败：没有可用节点');
}

/** manifest 是不可变内容，按 manifestId 缓存；重复下载同一条目可跳过启动握手 */
function manifestCachePath(manifestId) {
  const id = String(manifestId || '');
  if (!/^\d+$/.test(id)) return null;
  return path.join(MANIFEST_CACHE_DIR, `${id}.json`);
}

function readManifestCache(manifestId) {
  const file = manifestCachePath(manifestId);
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs > MANIFEST_CACHE_TTL) return null;
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!m || !Array.isArray(m.files)) return null;
    return m;
  } catch {
    return null;
  }
}

/**
 * 缓存只存「下载真正会用到」的字段：filename / size / flags / sha / chunks(offset,size,sha)。
 * 整份 manifest 里还有大量下载用不到的结构（各种 cb_*、平台标记、重复字段），
 * 几千条文件的地方光缩进就能堆到几 MB —— 而这份缓存每次下载都要 stringify 一遍。
 */
/** 单条文件的瘦身结果（流式写缓存与整体序列化共用） */
function slimFile(f) {
  const out = {
    filename: String(f.filename || ''),
    size: intOf(f.size),
    flags: String(f.flags == null ? 0 : f.flags),
  };
  const sha = shaHex(f.sha);
  if (sha) out.sha = sha;
  const sc = shaHex(f.sha_content != null ? f.sha_content : f.shaContent);
  if (sc) out.sha_content = sc;
  const chunks = normalizeChunks(f);
  if (chunks.length) {
    // normalizeChunks 已经归一成 { offset, size, sha }，这里只重排字段顺序，不重复计算
    out.chunks = chunks.map((c) => ({ offset: c.offset, size: c.size, sha: c.sha }));
  }
  return out;
}

/**
 * 把清单写进缓存文件：**逐文件流式序列化**，不再把整份瘦身结果攒成一个对象再 stringify。
 * 原因：几千条文件的 manifest 一次性 stringify 是 5~15 ms 的主线程突刺，
 * 而这里每条文件的 JSON 只有几十到几百字节，边算边写，任何一次 await 都能让出事件循环。
 * 逐条之间每 200 条主动让一次（写流背压时 await drain），避免把一次下载启动卡住。
 */
async function writeManifestCacheAsync(file, manifest) {
  fs.mkdirSync(MANIFEST_CACHE_DIR, { recursive: true });
  // 临时名要唯一：同一条目被连着重下两次时，两次写可能落在同一毫秒里，
  // 同名 tmp 会互相截断，写出来的缓存就可能是半份
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  const out = fs.createWriteStream(tmp);
  // 错误只挂一次监听：逐块写的时候每块都挂 once('error') 会堆出几千个监听器
  let failed = null;
  out.on('error', (e) => { failed = failed || e; });
  const write = (chunk) => new Promise((resolve, reject) => {
    if (failed) { reject(failed); return; }
    if (out.write(chunk)) { resolve(); return; }
    out.once('drain', () => (failed ? reject(failed) : resolve()));
  });
  try {
    await new Promise((resolve, reject) => { out.once('open', resolve); out.once('error', reject); });
    await write('{"v":2,"files":[');
    const files = (manifest.files || []);
    for (let i = 0; i < files.length; i++) {
      const json = JSON.stringify(slimFile(files[i]));
      await write((i ? ',' : '') + json);
      if (i % 200 === 199) await new Promise((r) => setImmediate(r));
    }
    await write(']}');
    await new Promise((resolve, reject) => {
      out.end((err) => (err ? reject(err) : resolve()));
    });
    await fs.promises.rename(tmp, file);
  } catch (e) {
    try { out.destroy(); } catch { /* ignore */ }
    try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function writeManifestCache(manifestId, manifest) {
  const file = manifestCachePath(manifestId);
  if (!file || !manifest || !Array.isArray(manifest.files)) return;
  try {
    ensureDirs();
    // 不 await：缓存是纯附加物，写不进去也不能拖住下载启动
    writeManifestCacheAsync(file, manifest).catch(() => {});
  } catch { /* 缓存失败不影响下载 */ }
}

/**
 * 启动握手的最后一步：把分块下载真正需要的 depot key / CDN token 先拿到。
 * 之后即使关闭加速器、CM 连接被切走，已缓存的密钥和 token 仍能支撑当前任务。
 */
async function prewarmTransferAuth(client, servers, onLog = () => {}) {
  let keyOk = false;
  try {
    await client.getDepotDecryptionKey(APP_ID, DEPOT_ID);
    keyOk = true;
  } catch (e) {
    onLog(`⚠ depot key 预热失败（${e.message}），首块可能仍会走一次 CM`);
  }
  const candidates = (servers || []).slice(0, 4);
  const needToken = candidates.filter((s) => {
    const v = s && s.usetokenauth;
    return v === 1 || v === '1' || v === true;
  });
  let tokenOk = 0;
  if (needToken.length && typeof client.getCDNAuthToken === 'function') {
    await Promise.all(needToken.map(async (s) => {
      try {
        await client.getCDNAuthToken(APP_ID, DEPOT_ID, s.vhost || s.Host);
        tokenOk += 1;
      } catch { /* 某个节点 token 失败不影响整体，失败后由分块重试处理 */ }
    }));
  }
  onLog(`传输准备：depot key ${keyOk ? '已就绪' : '未就绪'}，CDN token ${needToken.length ? `${tokenOk}/${needToken.length}` : '无需（节点未要求）'}`);
}

/**
 * 下载一个创意工坊条目到目录。
 */
async function downloadItem({ id, outDir, refreshToken, client: extClient, onLog = () => {}, onProgress = () => {}, isCancelled, isPaused }) {
  ensureDirs();
  // 同一个进程里多条任务共用一条 CM 连接（同一 refresh token 同时两条会被 Steam 判 403），
  // 分块请求本身是并发的，所以多任务共用一个 client 仍然能跑满带宽。
  const client = extClient || await connect(refreshToken, { onLog });
  const ownsClient = !extClient;
  try {
    const details = await getPublishedFileDetails(client, [id]);
    if (!details.length) throw new Error(`条目 ${id} 不存在、不可见，或详情接口返回异常`);
    const d = details[0];
    onLog(`条目: ${d.title} | 体积 ${d.file_size} B`);

    const manifestId = d.hcontent_file;
    if (!manifestId) throw new Error('条目没有内容 manifest（可能不是标准工坊物品）');
    onLog(`内容 manifest: ${manifestId}`);

    // 按测速排序拿节点；manifest / 分块都走同一份顺序
    const orderedServers = await cdn.getOrderedServers(client, { onLog });
    if (!orderedServers.length) throw new Error('拿不到 Steam 内容服务器列表');
    onLog('下载分流：资源直连优先，直连失败才走代理；元信息请求优先代理');

    // manifest 不可变，优先命中本地缓存：重复下载同一条目时连 CM/manifest 都不需要再走
    let manifest = readManifestCache(manifestId);
    if (manifest) {
      onLog(`manifest 缓存命中（${manifestId}），跳过启动阶段的 manifest 请求`);
    } else {
      try {
        manifest = await getManifestWithFailover(client, manifestId, orderedServers, { onLog });
      } catch (err) {
        throw new Error(`取内容 manifest 失败（账号是否拥有 Wallpaper Engine 431960？）: ${err.message}`);
      }
    }
    if (!manifest || !manifest.files) throw new Error('manifest 结构异常（没有 files 字段）');

    const files = (manifest.files || []).filter((f) => !(parseInt(f.flags, 10) & 64)); // 64 = Directory
    onLog(`manifest 内文件数: ${files.length}`);

    const root = path.resolve(outDir);
    fs.mkdirSync(root, { recursive: true });
    // 作者更新条目后 manifest 里的文件列表可能变了；旧版本下载留下的文件如果不清掉，
    // 打包时会把上一版的废弃资源/旧 project.json 一起带进去。只删 manifest 里没有的
    // 普通文件（不跟随符号链接），保留目录本身和本次要下载的目标。
    // 断点记录 <文件>.part.json（以及写入中的 .part.json.tmp）不是旧版本残留：
    // 重试/重启恢复时 downloadFileResumable() 要靠它跳过已完成分块，必须一并保留。
    const keep = new Set();
    for (const f of files) {
      const rel = String(f.filename || '').replace(/\\/g, '/');
      if (!rel) continue;
      keep.add(rel);
      keep.add(`${rel}.part.json`);
      keep.add(`${rel}.part.json.tmp`);
    }
    const stale = [];
    const sweep = (dir, relBase) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        const abs = path.join(dir, ent.name);
        const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          sweep(abs, rel);
          try { if (!fs.readdirSync(abs).length) fs.rmdirSync(abs); } catch { /* ignore */ }
          continue;
        }
        if (ent.isFile() && !keep.has(rel)) {
          try { fs.rmSync(abs, { force: true }); stale.push(rel); } catch { /* ignore */ }
        }
      }
    };
    sweep(root, '');
    if (stale.length) onLog(`清理旧版本残留 ${stale.length} 个文件`);
    const written = [];
    const skipped = [];
    // 整个条目的进度：manifest 里所有文件大小的总和，按已完成文件 + 当前文件字节累计
    const grandTotal = files.reduce((s, f) => s + (Number(f.size) || 0), 0);
    // 启动握手到此结束：先预热传输阶段需要的密钥和 token，再开始分块。
    // 这样用户可以在这时关掉加速器；后面的分块资源仍直连，代理只做失败兜底。
    await prewarmTransferAuth(client, orderedServers, onLog);
    onLog('启动握手完成：可以关闭加速器，后续分块按测速结果选择直连/代理');
    onProgress({
      bytesDownloaded: 0,
      totalSizeBytes: grandTotal,
      detail: '启动握手完成，可关闭加速器，后续下载直连优先',
    });
    let doneBytes = 0;
    // 网络切换可能发生在两个文件之间；把最新排序带到下一条文件，避免下一条又用回启动时的 UU 顺序。
    let currentServers = orderedServers;
    let lastNetworkKey = cdn.networkInfo().key;
    const refreshCurrentServers = async () => {
      const key = cdn.networkInfo().key;
      if (key === lastNetworkKey) return [];
      const next = await cdn.getCachedOrderedServers(client);
      lastNetworkKey = key;
      if (next && next.length) {
        currentServers = mergeServerLists(next, currentServers);
      }
      return next || [];
    };
    const progressTo = (rel) => (p) => {
      const cur = Number(p.bytesDownloaded) || 0;
      const total = Number(p.totalSizeBytes) || 0;
      onProgress({
        bytesDownloaded: Math.min(grandTotal, doneBytes + cur),
        totalSizeBytes: grandTotal || total,
        currentFile: rel,
        fileBytes: cur,
        fileTotal: total,
      });
    };
    for (const f of files) {
      if (isCancelled && isCancelled()) throw Object.assign(new Error('任务已取消'), { cancelled: true });
      const rel = String(f.filename || '').replace(/\\/g, '/');
      if (!rel) continue;
      const target = path.resolve(root, rel);
      if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`manifest 含非法路径: ${rel}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });

      // 断点续传判断一律交给 downloadFileResumable：
      // 只看文件大小是不够的（预分配会把文件撑到完整长度，内容其实是空洞），
      // 它会在没有断点记录时用 sha1 校验，有断点记录时按 chunk 补齐。
      onLog(`下载 ${rel} (${f.size} B)…`);
      // 网络在文件之间切换时，先读当前网络缓存重排，再开始下一条文件。
      await refreshCurrentServers().catch((e) => onLog(`网络切换后重排节点失败（${e.message}），沿用现有顺序`));
      let r;
      try {
        r = await downloadFileResumable(client, f, target, {
          onLog,
          onProgress: progressTo(rel),
          servers: currentServers,
          onNetworkSwitch: refreshCurrentServers,
          isCancelled,
          isPaused,
        });
      } catch (e) {
        if (e && e.cancelled) throw e;
        throw new Error(`下载 ${rel} 失败: ${e.message}`);
      }
      doneBytes += Number(f.size) || 0;
      onProgress({ bytesDownloaded: Math.min(grandTotal, doneBytes), totalSizeBytes: grandTotal, currentFile: rel });
      if (r && r.skipped) skipped.push({ rel, size: Number(f.size) || 0 });
      else written.push(rel);
    }

    if (skipped.length) {
      onLog(`✔ 断点续传：跳过 ${skipped.length} 个已完成文件（${(skipped.reduce((s, x) => s + x.size, 0) / 1048576).toFixed(1)} MB）`);
    }
    onLog(`下载完成: ${written.length} 个文件（跳过 ${skipped.length} 个） → ${root}`);
    return { dir: root, files: written, skipped, title: d.title, fileSize: Number(d.file_size) || 0 };
  } finally {
    // 别把 Valve CDN 的 keep-alive 连接留到下一次任务：对端静默丢掉的连接被复用就会挂 10 秒
    cdn.releaseIdleSockets();
    if (ownsClient) { try { client.logOff(); } catch { /* ignore */ } }
  }
}

module.exports = {
  // videoplay 取域名/分块时要用这两个常量：只导 APP_ID 会让 downloadChunk 收到
  // depot_id=undefined → Steam 的 GetDepotDecryptionKey 直接回 Fail(EResult=2)，
  // 表现就是「分块重试：xxx 失败（Fail）」/「depot 密钥预热失败」。
  APP_ID, DEPOT_ID, TOKEN_FILE,
  readToken, saveToken, clearToken, invalidateAccount, connectTimeoutMs, isRetryableLogonError,
  qrLogin, passwordLogin, connect, preferCmOn443, probeCmEndpoints, prepareCm443,
  __CM_LIST_CACHE_KEY: CM_LIST_CACHE_KEY,
  __accountEpoch: () => accountEpoch,
  createQrSession, awaitQrSession,
  createPasswordSession, finishSession, isCaptchaRequiredError,
  getPublishedFileDetails, downloadItem, downloadFileResumable,
  getManifestFrom,
  // 播放侧复用同一份 manifest 缓存：刚下完的条目再点播放时不必重新走一次网络请求
  readManifestCache, writeManifestCache,
  printQr,
  // 完整性校验对测试开放：逐块 sha / 块连续性 / verifiedOffsets 跳过这些边界
  // 都在 verifyDownloaded 里，不需要为测试单独开 verifyChunks 的口子
  verifyDownloaded,
  __fmtTimeout: fmtTimeout,
  __confirmTypeFromStart: confirmTypeFromStart,
  __codeTypeFromStart: codeTypeFromStart,
  __guardInfoFromStart: guardInfoFromStart,
  __isCaptchaRequiredError: isCaptchaRequiredError,
};
