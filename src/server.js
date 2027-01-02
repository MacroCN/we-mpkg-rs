'use strict';
/**
 * Web 界面后端：浏览 / 详情 / 下载任务队列 / 成品下载
 */
const http = require('http');
const { pipeline } = require('stream');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const configMod = require('./config');
const { config, ensureDirs } = configMod;
const workshop = require('./workshop');
const logsafe = require('./logsafe');

/**
 * packjob 会连带拉 pack / tex / video / shadercompat / convertplan（合计约 250KB JS），
 * 而 serve 首屏（启动 → 列表）用不到它们。改成就用到时才 require，冷启动少解析一大坨模块。
 */
let packjobMod = null;
function getPackJob() {
  if (!packjobMod) packjobMod = require('./packjob');
  return packjobMod;
}
/**
 * 引擎名与 packjob.activeEngine() 保持一致（那边目前是常量 'steamjs'）。
 * 这个字段只是回报给界面用的，没必要为了它把 packjob 整包拉进来。
 */
const ENGINE_NAME = 'steamjs';

/**
 * 工坊列表一次请求最多让界面等多久。
 *
 * workshop.browse 可能串行翻多页 / 跑多个标签组合，单次 20s 的 timeout 加起来
 * 会拖到一分半以上；缓存列表已经先铺在屏幕上时，后台刷新不该把用户卡这么久。
 * 到点回 504，客户端会保留旧列表并显示“刷新失败，显示的是上次结果”。
 */
const BROWSE_DEADLINE_MS = 25_000;

const dlhub = require('./dlhub');
const cdn = require('./cdn');
let nearMod = null;
function nearShare() {
  if (!nearMod) nearMod = require('./nearshare');
  return nearMod;
}

/**
 * 后台常驻配对服务的启动补偿：Node 随 App 冷启动时 Wi-Fi/热点可能尚未就绪，
 * 首次 startStation 会因没有局域网地址失败；仅靠打开配对弹窗重试会让已配对接收在重启后失效。
 * 这里周期性重试，直到服务真正就绪或调用方显式停止；默认间隔 3 秒，定时器 unref 不阻塞退出。
 * @param {any} near
 * @param {number} retryMs
 * @returns {() => void} 停止重试
 */
function ensureNearStationOnLan(near, retryMs) {
  let timer = null;
  let busy = false;
  let lastState = '';
  const stop = () => {
    if (timer) { clearInterval(timer); timer = null; }
  };
  const attempt = () => {
    if (busy) return;
    if (near.isStationActive()) { stop(); return; }
    busy = true;
    Promise.resolve()
      .then(() => near.startStation({}))
      .then(() => {
        busy = false;
        stop();
        const addrs = (near.listLanAddresses() || []).map((x) => `${x.iface}:${x.address}`).join(', ');
        console.log(`  📡 附近配对服务已在局域网就绪${addrs ? `（本机 ${addrs}）` : ''}`);
      })
      .catch((e) => {
        busy = false;
        const msg = e && e.message ? e.message : String(e);
        // 没有局域网（飞行模式/待机无 Wi-Fi）是正常环境，不记为异常，避免每次重试都刷告警
        const noLan = /没有找到局域网地址|无可用局域网地址/.test(msg);
        const state = noLan ? 'no-lan' : msg;
        if (state === lastState) return;
        lastState = state;
        if (noLan) {
          console.log('  · 附近配对服务待有局域网地址后可用（连上 Wi-Fi/热点或打开配对弹窗时会重试）');
        } else {
          console.log(`  ⚠ 附近配对服务后台启动失败（连上 Wi-Fi/热点或打开配对弹窗时会重试）: ${msg}`);
        }
      });
  };
  attempt();
  timer = setInterval(attempt, Math.max(10, Number(retryMs) || 3000));
  if (timer.unref) timer.unref();
  return stop;
}

/** 后台自动启动配对服务的停止句柄；用户显式停止配对时一并取消重试。 */
let stopAutoStation = null;

/**
 * 是否需要在冷启动后自动常驻配对服务：只有存在已配对设备时才值得后台监听；
 * 从未配对过的用户打开配对页时仍会按需启动（/api/near/pair/start），
 * 不应每次冷启动都白白占着局域网端口、组播和通知。
 */
function hasPairedNearDevices(near) {
  try {
    return !!(near && typeof near.listPaired === 'function' && (near.listPaired() || []).length > 0);
  } catch { return false; }
}
let outputInfoMod = null;
function outputInfo() {
  if (!outputInfoMod) outputInfoMod = require('./outputinfo');
  return outputInfoMod;
}
const guard = require('./guard');
const { json, readBody, withDeadline, intParam } = require('./http-util');
const safeEqual = guard.safeEqual;

const serverInfo = require('./server-info');
const { redactProxy, proxyHasAuth } = serverInfo;
const { outputFileByName, toolboxOutputDir, resolveStagedInput, removeStagedFile } = require('./server-files');
const { humanBytes } = require('./fsutil');

/** 只暴露版本/引擎摘要，不返回本机路径、探测候选等内部细节 */
function runtimeVersionInfo() {
  return serverInfo.runtimeVersionInfo();
}


// 回环判定统一走 guard，避免两处正则各写一份（原来 :51 带 $、:413 不带，::1 的扩展形式判断不一致）
const isLoopbackAddress = guard.isLoopbackAddress;

function requestToken(req, u) {
  // 本机 ui-token：普通 JSON 走 X-Wempkg-Ui 头；SSE / 播放器加不了自定义头，允许本机 query token。
  // 远程模式已移除，不再接受 cookie / Bearer。
  const ui = String(req.headers['x-wempkg-ui'] || '').trim();
  if (ui) return ui;
  return u.searchParams.get('token') || '';
}

/**
 * 本机请求直接放行；局域网/远程请求必须带令牌。
 * 同时拒绝跨站写请求，防止任意网页通过表单/简单 POST 操控本地服务。
 * @returns {boolean} true 表示已经响应并应结束
 */
function guardRequest(req, res, u, pn) {
  // Host 白名单：DNS rebinding 下 Origin 可以和 Host 完全相同，只有 Host 本身能判断。
  const hc = guard.checkHost(req.headers.host);
  if (!hc.ok) {
    if (pn.startsWith('/api/')) json(res, 403, { error: `拒绝请求：${hc.reason}` });
    else {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`拒绝请求：${hc.reason}`);
    }
    return true;
  }
  // 远程电脑模式已移除：API 端口只服务本机（回环）请求。
  const remote = !isLoopbackAddress(req.socket && req.socket.remoteAddress);
  if (remote) {
    if (pn.startsWith('/api/')) json(res, 403, { error: '仅允许本机访问（远程电脑模式已移除）' });
    else { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('仅允许本机访问'); }
    return true;
  }
  if (UI_TOKEN && !(pn === '/api/ping' && req.method === 'GET')) {
    // 本机请求也要口令：同机其它 App 能连上 127.0.0.1，但没有 App 私有目录里的 token。
    // /api/ping 只回 ok，用于启动探测，不暴露任何数据。
    if (!safeEqual(requestToken(req, u), UI_TOKEN)) {
      if (pn.startsWith('/api/')) json(res, 401, { error: '本机访问口令无效' });
      else { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('本机访问口令无效'); }
      return true;
    }
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    const origin = req.headers.origin;
    if (origin) {
      let originHost = '';
      try { originHost = new URL(origin).host; } catch { /* invalid */ }
      if (!originHost || originHost !== req.headers.host) {
        json(res, 403, { error: '拒绝跨站写入' });
        return true;
      }
    }
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') {
      json(res, 403, { error: '拒绝跨站写入' });
      return true;
    }
  }
  // 写请求必须是 application/json：text/plain 属于「简单请求」，不触发预检，
  // 只有服务端能拦（guard.jsonBodyOk 已对空 body 的 POST 放行，pause/shutdown 不受影响）
  if (pn.startsWith('/api/') && !guard.jsonBodyOk(req)) {
    json(res, 415, { error: '写请求必须使用 application/json' });
    return true;
  }
  return false;
}

/** CDN 测速状态（页面轮询用） */
let cdnTestState = { state: 'idle', startedAt: 0, finishedAt: 0, error: null, progress: null, network: null };

/** 正在进行的更新检查数（/api/activity 给 Android 保活服务判断是否还有活要干） */
let activeUpdateChecks = 0;

/**
 * 启动时预热社区站登录的任务。
 *
 * 社区站登录和 CDN 测速都会用同一个 Steam refresh token 各建一条 CM 会话；
 * 以前两者在 start() 里并发执行，Steam 会互踢（LogonSessionReplaced），
 * Android 上曾在会话被替换/清理时触发 Node native SIGSEGV。
 * 测速前统一等这个任务结束，保证同一个 token 不会同时 logOn 两次。
 */
let webLoginTask = null;

function prewarmWebLogin() {
  if (!webLoginTask) {
    webLoginTask = (async () => {
      try {
        const webcookie = require('./webcookie');
        const c = await webcookie.getLoginCookie({ onLog: (m) => console.log(`  ${m}`) });
        if (c && c.cookie) {
          require('./net').setLoginCookie(c.cookie);
          console.log(`  社区站登录态就绪：${logsafe.account(c.accountName || c.steamId)}（创意工坊按账号内容返回）`);
        } else {
          console.log('  社区站登录态：未启用（按匿名范围抓取，条目会比客户端少）');
        }
      } catch {
        // 保持匿名态；这里必须吞掉异常，否则 webLoginTask 变成 rejected，所有测速都会被拖死
      }
    })();
  }
  return webLoginTask;
}

/**
 * 等下载中心把手上的任务跑完（同一个 refresh token 不能同时开两条 CM 会话，
 * 否则 Steam 会互踢）。原来这里直接抛错让用户「等任务结束再点」，实测基本等于让人干瞪眼：
 * 一个几百 MB 的条目要跑几分钟。改成排队等，最多等 maxMs。
 * @returns {Promise<any>} 最后一次探测到的 hub 状态（可能仍 busy）
 */
async function waitHubIdle(port, maxMs) {
  const until = Date.now() + maxMs;
  let last = null;
  for (;;) {
    try { last = await dlhub.pingHub(port, 800); } catch { last = null; }
    if (!last || (last.running || 0) === 0) return last;
    if (Date.now() >= until) return last;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** 下载中心在跑就直接问它要（复用它的 CM 连接），否则本进程临时连一次 */
async function runCdnTest() {
  if (cdnTestState.state === 'running') return cdnTestState;
  // 手动测速也可能在启动预热期间被点击：先等社区站登录结束，避免两条 CM 会话互踢。
  if (webLoginTask) await webLoginTask;
  // 等待期间可能已经有另一个测速请求把状态置为 running，重新检查一次。
  if (cdnTestState.state === 'running') return cdnTestState;
  const steamjs = require('./steamjs');
  const token = steamjs.readToken();
  if (!token || !token.refreshToken) throw new Error('还没有登录 Steam，无法测速');
  cdnTestState = { state: 'running', startedAt: Date.now(), finishedAt: 0, error: null, progress: null, network: cdn.networkInfo() };
  try {
    let data = null;
    let alive = await dlhub.pingHub(HUB_PORT, 800);
    if (alive && (alive.running || 0) > 0) {
      console.log(`  CDN 节点: 有 ${alive.running} 个下载任务在跑，等它们结束再测速（最多等 3 分钟）`);
      alive = await waitHubIdle(HUB_PORT, 180000);
    }
    if (alive) {
      if ((alive.running || 0) > 0) throw new Error('下载任务一直在跑，本次跳过测速（不影响正在进行的下载）');
      try {
        const r = await dlhub.hubJson(HUB_PORT, 'POST', '/api/hub/cdn/test', {}, 120000);
        if (r.status === 200 && r.body && r.body.ok !== false) data = r.body;
        // 404 = 老版本下载中心还没有这个接口，下面退回本进程测
      } catch { /* 退回本进程 */ }
    }
    if (!data) {
      const client = await steamjs.connect(token.refreshToken, { onLog: () => {} });
      try {
        data = await cdn.testRanking(client, {
          onProgress: (p) => { cdnTestState.progress = p; },
        });
      } finally {
        try { client.logOff(); } catch { /* ignore */ }
        cdn.releaseIdleSockets();
      }
    }
    cdnTestState = {
      state: 'done',
      startedAt: cdnTestState.startedAt,
      finishedAt: Date.now(),
      error: null,
      progress: null,
      testedAt: data.testedAt,
      geo: data.geo,
      network: data.network || cdn.networkInfo(),
      servers: data.servers,
    };
    return cdnTestState;
  } catch (e) {
    cdnTestState = { state: 'error', startedAt: cdnTestState.startedAt, finishedAt: Date.now(), error: e.message, progress: null };
    throw e;
  }
}

/** 当前的节点排序：优先当前网络的内存测速结果，其次当前网络的磁盘缓存 */
function currentRanking() {
  const nowNet = cdn.networkInfo();
  if (cdnTestState.servers && cdnTestState.network && cdnTestState.network.key === nowNet.key) {
    return {
      testedAt: cdnTestState.testedAt,
      geo: cdnTestState.geo,
      network: cdnTestState.network,
      servers: cdnTestState.servers,
    };
  }
  const cached = cdn.loadCached();
  return cached
    ? { testedAt: cached.testedAt, geo: cached.geo, network: cached.network || nowNet, servers: cached.servers }
    : { testedAt: 0, geo: null, network: nowNet, servers: [] };
}

/** 手机端登录会话状态（/api/login/*） */
let pendingLogin = null;
/** 账号密码登录时保留的 LoginSession（提交 Steam Guard 验证码要用） */
let pendingSession = null;
/** 扫码登录时保留的 LoginSession；重新生成/退出时必须主动 cancel，不能让它继续轮询 */
let pendingQrSession = null;
/** 扫码等待的 AbortController：取消时让 awaitQrSession 立即结束，不留下 3 分钟定时器 */
let pendingQrAbort = null;
/** 登录尝试代际编号：每次新登录/取消/退出都会自增，旧会话的回调一律失效 */
let loginGeneration = 0;

function cancelSession(session) {
  if (!session || typeof session.cancelLoginAttempt !== 'function') return;
  try { session.cancelLoginAttempt(); } catch { /* ignore */ }
}

/**
 * 作废当前进行中的登录（扫码 + 密码）：
 * - 主动取消两个 LoginSession 的轮询；
 * - 让所有旧回调因代际编号不匹配而失效，避免退出后又被旧会话写回 token，
 *   或旧会话的 timeout/error 覆盖新登录的状态；
 * - 清空 pendingLogin / pendingSession，后续由调用方按需写入新状态。
 */
function cancelActiveLogin() {
  loginGeneration++;
  const pw = pendingSession;
  const qr = pendingQrSession;
  const ac = pendingQrAbort;
  pendingSession = null;
  pendingQrSession = null;
  pendingQrAbort = null;
  pendingLogin = null;
  if (ac) {
    try { ac.abort(); } catch { /* ignore */ }
  }
  cancelSession(pw);
  cancelSession(qr);
}

function beginLoginAttempt() {
  cancelActiveLogin();
  return loginGeneration;
}
/** 下载中心端口（按需拉起，见 dlhub.ensureHub） */
const HUB_PORT = dlhub.DEFAULT_PORT;
/** 已解析出来的下载中心地址（懒加载） */
let hubReady = null;
/** 主界面实际监听端口：下载中心页面要靠它拼链接（不能写死 3090） */
let mainPort = config.PORT;
/**
 * 本机接口的共享口令。只在安卓壳带 --ui-auth 启动时启用：
 * 桌面 `npm start` 没有这个参数，行为保持不变。
 * 启动时读入内存，运行中 token 文件被删也不降级。
 */
let UI_TOKEN = '';
/** 是否由 --ui-auth 启用本机鉴权；启用后所有二次校验都只看启动快照，不再读运行期文件 */
let UI_AUTH = false;
function uiAuthToken() {
  return UI_AUTH ? UI_TOKEN : configMod.uiToken();
}

/**
 * 本机回环转发专用 agent：hub 与主服务同进程、端口固定，
 * 用 keep-alive 复用几条本地连接，避免每个 Range 请求都新建一条 socket。
 * 空闲 5 秒回收（拖动停手即释放），单 host 上限 6 条。
 */
const hubLoopAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 5000, maxSockets: 6, maxFreeSockets: 4 });

/** 确保下载中心进程在跑；安卓端退回进程内 */
async function hub() {
  if (hubReady) {
    const alive = await dlhub.pingHub(hubReady.port, 1500);
    if (alive) return hubReady;
    hubReady = null;
  }
  hubReady = await dlhub.ensureHub({ port: HUB_PORT, mainPort, logger: (m) => console.log(`  ${m}`) });
  return hubReady;
}

const ACCOUNT_LOGOUT_REASON = '账号已退出，下载已停止；重新登录后点「重试」继续';
const ACCOUNT_SWITCH_REASON = '账号已切换，下载已停止；重新点「重试」继续';

/**
 * 退出/换号时停掉属于旧账号的活动任务：先让下载中心立刻把在途任务标成可重试失败并关播放会话，
 * 再重置主服务里的共享 Steam 连接。调用方应在把登录状态对外置为完成前 await，避免新任务被旧清理误伤。
 */
async function stopActiveAccountWork(reason) {
  // hubReady 只记录本进程拉起/用过的下载中心；桌面独立进程场景下主服务重启后可能已有旧 hub 在跑，
  // 所以这里按固定端口探测一下，能 ping 到就发中止，避免漏掉旧账号任务。
  const hubPort = hubReady ? hubReady.port : HUB_PORT;
  try {
    const alive = hubReady ? true : await dlhub.pingHub(hubPort, 800);
    if (alive) await dlhub.hubJson(hubPort, 'POST', '/api/hub/account-abort', { reason }, 3000);
  } catch (e) {
    try { console.log(`  ⚠ 下载中心停止任务失败: ${e && e.message ? e.message : e}`); } catch { /* ignore */ }
  }
  try { getPackJob().resetSharedClient(); } catch { /* ignore */ }
}


/**
 * 读并解析 JSON 请求体。畸形 JSON 抛 400 级错误（外层统一回 400），不再落到兜底的 500。
 * @param {import('http').IncomingMessage} req
 * @param {object} fallback 空 body 时返回的默认值
 */
async function readJsonBody(req, fallback = {}, opts = {}) {
  const raw = await readBody(req, opts);
  if (!raw || !String(raw).trim()) return fallback;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const err = new Error(`请求体不是合法 JSON：${e.message}`);
    err.statusCode = 400;
    err.code = 'BAD_JSON';
    throw err;
  }
  // 所有写接口都按对象取字段；null / 数组 / 字符串会让 body.xxx 直接抛 TypeError，
  // 变成 500。这里统一挡在入口，按 400 返回。
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('请求体必须是 JSON 对象');
    err.statusCode = 400;
    err.code = 'BAD_JSON';
    throw err;
  }
  return parsed;
}

/**
 * 3.2 起网页界面（public/）整体下线：这个端口只提供 /api/*，浏览器直接访问根路径给一句说明。
 * 安卓端界面是 Compose，PC 端只走 CLI，不再有浏览器 UI。
 */
function noUi(res) {
  return json(res, 404, {
    error: 'web 界面已移除（3.2 起）',
    hint: '这个端口只提供 /api/*；打包请用 node bin/wempkg.js 的命令行参数',
  });
}

let toolboxChain = Promise.resolve();
let toolboxActive = 0;
function runToolboxTask(fn) {
  const run = async () => {
    toolboxActive++;
    try {
      // 与附近分享入库/删除成品共用输出锁（可重入，cleanStorage 内部 deleteOutputNames 不会自锁）
      return await require('./outputlock').runWithOutputLock(() => fn());
    } finally { toolboxActive = Math.max(0, toolboxActive - 1); }
  };
  const p = toolboxChain.then(run, run);
  toolboxChain = p.catch(() => {});
  return p;
}

/** 校验并归一化转换任务参数（/api/jobs 与桌面 pkg 导入共用口径） */
function parsePackingOptions(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const presetIds = ['high', 'balanced', 'smooth', 'original'];
  const out = { preset: undefined, videoPreset: undefined, videoMagic: undefined, preserveAudio: false };
  if (b.preset !== undefined && b.preset !== null && b.preset !== '') {
    if (typeof b.preset !== 'string' || !presetIds.includes(b.preset.toLowerCase())) {
      return { error: 'preset 不支持（可选 high / balanced / smooth / original）' };
    }
    out.preset = b.preset.toLowerCase();
  }
  if (b.videoPreset !== undefined && b.videoPreset !== null && b.videoPreset !== '') {
    if (typeof b.videoPreset !== 'string' || !presetIds.includes(b.videoPreset.toLowerCase())) {
      return { error: 'videoPreset 不支持（可选 high / balanced / smooth / original）' };
    }
    out.videoPreset = b.videoPreset.toLowerCase();
  }
  if (b.videoMagic !== undefined && b.videoMagic !== null && b.videoMagic !== '') {
    if (typeof b.videoMagic !== 'string' || !['0014', '0020'].includes(b.videoMagic.toLowerCase())) {
      return { error: 'videoMagic 不支持（可选 0014 / 0020）' };
    }
    out.videoMagic = b.videoMagic.toLowerCase();
  }
  if (b.preserveAudio !== undefined && b.preserveAudio !== null) {
    if (typeof b.preserveAudio !== 'boolean') return { error: 'preserveAudio 必须是布尔值' };
    out.preserveAudio = b.preserveAudio;
  }
  return out;
}


/** 登录 / 换账号后重新取一次社区站登录态（旧 cookie 属于旧账号，必须作废） */
function refreshWebLogin() {
  try {
    require('./webcookie').clear();
    workshop.resetWebLogin();
    workshop.ensureWebLogin((m) => console.log(`  ${m}`));
  } catch { /* ignore */ }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const pn = u.pathname;
  // 慢请求取证：界面「读取中…」到底卡多久、卡在哪个接口，看这条日志
  // SSE 长连接（/api/events）天然持续到页面关闭，不能按普通请求记成慢请求
  if (pn.startsWith('/api/') && pn !== '/api/events') {
    const t0 = require('./clock').nowMs();
    res.on('finish', () => {
      const ms = require('./clock').nowMs() - t0;
      // 事件流请求在后台被冻结时墙钟能有十几分钟，扣掉冻结段才是「真正慢了多少」
      const frozen = require('./freeze').frozenBetween(t0, require('./clock').nowMs());
      const active = Math.max(0, ms - frozen);
      if (active >= 1000) {
        const tail = frozen >= 1000 ? `（另有 ${(frozen / 1000).toFixed(0)} s 系统冻结已扣除）` : '';
        console.log(`  ⏱ ${req.method} ${pn} ${active} ms${tail}`);
      }
    });
  }
  try {
    if (guardRequest(req, res, u, pn)) return;
    // 启动探测：只证明端口通了，不带任何业务数据；不要求 token，否则 App 首次冷启动
    // 在 ui-token 还没读出来时会一直探测失败。带 nonce 时额外回 HMAC proof，让 App
    // 确认对端不是同机恶意 App 伪造的 /api/ping。
    if (pn === '/api/ping' && req.method === 'GET') {
      const nonce = String(u.searchParams.get('nonce') || '').trim().slice(0, 128);
      if (nonce && UI_TOKEN) {
        return json(res, 200, {
          ok: true,
          nonce,
          proof: require('./ping-auth').proof(UI_TOKEN, nonce),
        });
      }
      return json(res, 200, { ok: true });
    }
    // 运行时版本信息：给设置页和诊断包显示 App/Node/Rust/buildId，走和其它接口一样的本机口令守卫。
    if (pn === '/api/version' && req.method === 'GET') {
      return json(res, 200, runtimeVersionInfo());
    }
    // 性能摘要：给诊断包的 perf-summary.json 用，只读当前进程/队列/附近分享计数，
    // 不主动发起网络探测、不返回任何本机路径；供定位「界面卡、Node 慢、下载慢」时对账。
    if (pn === '/api/diagnostics/performance' && req.method === 'GET') {
      const memory = process.memoryUsage();
      const cpu = process.cpuUsage();
      let jobs = null;
      try {
        const st = await dlhub.pingHub(HUB_PORT, 800);
        if (st) {
          jobs = {
            total: Number(st.total) || 0,
            running: Number(st.running) || 0,
            runningDownload: Number(st.runningDownload) || 0,
            runningConvert: Number(st.runningConvert) || 0,
            maxConcurrent: Number(st.maxConcurrent) || 0,
            maxConvertConcurrent: Number(st.maxConvertConcurrent) || 0,
            queued: Number(st.queued) || 0,
            queuedConvert: Number(st.queuedConvert) || 0,
            active: Number(st.active) || 0,
            done: Number(st.done) || 0,
            failed: Number(st.failed) || 0,
          };
        }
      } catch { /* 下载中心没起来或正在重启：jobs 留空，不影响其它指标 */ }
      let threads = null;
      try {
        const ts = require('./threadstat');
        const child = ts.childCpuTotalMs();
        threads = {
          nodeCpuMs: Math.round(ts.nodeCpuMs()),
          childCpuMs: child == null ? null : Math.round(child),
        };
      } catch { /* 非 Linux/Android 或 /proc 不可读 */ }
      let near = null;
      try {
        const n = nearShare().activeActivity();
        near = {
          active: !!(n && n.active),
          sending: !!(n && n.sending),
          receiving: !!(n && n.receiving),
          locks: !!(n && n.locks),
        };
      } catch { /* 附近分享模块异常不影响性能摘要 */ }
      let mainThreadMs = {};
      let freezeStats = {};
      try { mainThreadMs = require('./mstats').snapshot(); } catch { /* ignore */ }
      try { freezeStats = require('./freeze').stats(); } catch { /* ignore */ }
      return json(res, 200, {
        ok: true,
        at: Date.now(),
        node: { version: process.versions.node, uptimeMs: Math.round(process.uptime() * 1000) },
        memory: {
          rss: Math.round(memory.rss),
          heapUsed: Math.round(memory.heapUsed),
          heapTotal: Math.round(memory.heapTotal),
          external: Math.round(memory.external),
          arrayBuffers: Math.round(memory.arrayBuffers || 0),
        },
        cpuMs: { user: Math.round(cpu.user / 1000), system: Math.round(cpu.system / 1000) },
        mainThreadMs,
        threads,
        freeze: freezeStats,
        jobs,
        near,
      });
    }
    // Android 保活服务轮询：只读本机状态，绝不在这里启动下载中心或做网络请求。
    // 只有真正有任务在推进（排队/下载/打包、CDN 测速、检查更新）才返回 active=true。
    if (pn === '/api/activity' && req.method === 'GET') {
      let st = null;
      try { st = await dlhub.pingHub(HUB_PORT, 600); } catch { /* 没起下载中心就是空闲 */ }
      const activeJobs = st ? Number(st.active) || 0 : 0;
      const cdnRunning = cdnTestState.state === 'running';
      const updateChecking = activeUpdateChecks > 0;
      let near = { sending: false, receiving: false, station: false, armed: false, active: false, locks: false };
      try { near = nearShare().activeActivity(); } catch { /* 附近分享模块异常不影响保活判定 */ }
      const toolboxRunning = toolboxActive > 0;
      const dataSync = activeJobs > 0 || cdnRunning || updateChecking || toolboxRunning;
      // near.locks 已包含真实传输/配对页发现，以及最近配对或传输后的 30 分钟限时待接收窗口。
      const nearLocks = !!(near && near.locks);
      return json(res, 200, {
        ok: true,
        active: dataSync || near.active || toolboxRunning,
        dataSync,
        // 限时窗口内仍由 Java 侧持唤醒锁与组播锁；窗口结束后只保持 connectedDevice 前台服务、释放两把锁。
        holdLocks: dataSync || nearLocks,
        nearLocks,
        nearStandby: !!(near && near.standbyGrace),
        toolbox: toolboxRunning,
        jobs: {
          active: activeJobs,
          running: st ? Number(st.running) || 0 : 0,
          queued: st ? Number(st.queued) || 0 : 0,
        },
        cdn: cdnRunning,
        updateCheck: updateChecking,
        near,
      });
    }
    if (pn === '/api/filters') {
      try {
        // 有磁盘/内存缓存就先给旧的（stale=1），后台自己刷新；前端稍后再拉一次即可拿新分组
        const st = await workshop.getFiltersState({ force: u.searchParams.get('force') === '1' });
        // labels 是官方中英对照（只用于显示），拿不到就返回 null，前端会退回内置词表
        return json(res, 200, {
          groups: st.groups,
          labels: workshop.getFilterLabels(),
          stale: !!st.stale,
          updatedAt: st.at || null,
        });
      } catch (e) {
        // 刷新失败但手里还有旧分组（手动重试、或首次并发失败）：宁可给旧的，也别让筛选器整块空掉
        const old = workshop.getFiltersCached();
        if (old) {
          return json(res, 200, {
            groups: old.groups,
            labels: old.labels,
            stale: true,
            updatedAt: old.at || null,
            warning: `筛选条件刷新失败：${e.message}`,
          });
        }
        return json(res, 502, { error: `筛选条件拉取失败：${e.message}` });
      }
    }
    if (pn === '/api/settings') {
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = {};
        const patch = {};
        try {
          if (body.outputDir !== undefined) {
            // 改输出目录会影响成品落点和清理范围，安卓端要求带 App 侧口令：
            // 该口令只存在于应用私有目录，其它本机进程拿不到（桌面端没有文件即不校验）。
            const need = uiAuthToken();
            if (need && !safeEqual(String(req.headers['x-wempkg-ui'] || '').trim(), need)) {
              return json(res, 403, { ok: false, error: '修改输出目录需要 App 端确认' });
            }
            const raw = String(body.outputDir || '').trim();
            if (!raw) throw new Error('目录不能为空');
            configMod.assertOutputDirAllowed(raw);
            patch.outputDir = raw;
          }
          if (body.proxy !== undefined) patch.proxy = configMod.normalizeProxy(body.proxy);
          if (body.decodeBudgetMs !== undefined) {
            // 解码预算：每秒最多花多少毫秒 CPU 在解密/解压/sha1 上，0 = 不限速。
            // 这是「网络很快但手机发烫」唯一的有效旋钮（LZMA 解压 69 ms/MB 是硬成本）。
            const n = Number(body.decodeBudgetMs);
            if (!Number.isFinite(n) || n < 0 || n > 2000) {
              throw new Error('解码预算要在 0~2000 之间（毫秒/秒）');
            }
            patch.decodeBudgetMs = Math.round(n);
          }
          if (body.decodeThreads !== undefined) {
            // 解码线程数：1~8。下一次取块时按新值重建线程池（旧线程 term 掉）。
            const n = Number(body.decodeThreads);
            if (!Number.isFinite(n) || n < 1 || n > 8) {
              throw new Error('解码线程数要在 1~8 之间');
            }
            patch.decodeThreads = Math.floor(n);
          }
          if (body.githubMirrors !== undefined) patch.githubMirrors = configMod.normalizeGithubMirrors(body.githubMirrors);
          if (body.powerMode !== undefined) patch.powerMode = configMod.parsePowerMode(body.powerMode);
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
        // 全部字段纯校验通过后才应用，避免一个参数非法时前面的 outputDir/proxy 已经生效
        try {
          if ('outputDir' in patch) out.outputDir = configMod.setOutputDir(patch.outputDir);
          if ('proxy' in patch) {
            out.proxy = redactProxy(configMod.setProxy(patch.proxy));
            out.proxyHasAuth = proxyHasAuth(config.PROXY);
            // 已连接的 Steam 客户端还带着旧代理，下次下载前重建
            try { getPackJob().resetSharedClient(); } catch { /* ignore */ }
          }
          if ('decodeBudgetMs' in patch) {
            out.decodeBudgetMs = configMod.writeSettings({ decodeBudgetMs: patch.decodeBudgetMs }).decodeBudgetMs;
            try { require('./chunkfetch').setDecodeBudget(out.decodeBudgetMs); } catch { /* ignore */ }
          }
          if ('decodeThreads' in patch) {
            out.decodeThreads = configMod.writeSettings({ decodeThreads: patch.decodeThreads }).decodeThreads;
            // 旧池先收掉，下一次 available() 会按新值重建；默认预算也要跟着按新池重算，
            // 否则「3 条线程 → 1 条」之后还在按 600 ms/s 的额度解，反而更容易烫。
            try {
              require('./decodepool').shutdown();
              out.decodeBudgetMs = require('./chunkfetch').resetDefaultBudget();
            } catch { /* ignore */ }
          }
          if ('githubMirrors' in patch) {
            out.githubMirrors = configMod.setGithubMirrors(patch.githubMirrors);
            // 下一次检查必须重新解析附件候选，不能沿用旧加速地址的缓存
            try { require('./update').clearCache(); } catch { /* ignore */ }
          }
          if ('powerMode' in patch) out.powerMode = configMod.setPowerMode(patch.powerMode);
          return json(res, 200, Object.assign({ ok: true }, out));
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }
      const steamjs = require('./steamjs');
      const token = steamjs.readToken();
      return json(res, 200, {
        outputDir: config.OUTPUT_DIR,
        defaultOutputDir: configMod.DEFAULT_OUTPUT_DIR,
        proxy: redactProxy(config.PROXY),
        // 脱敏后不回显账号密码：客户端未编辑保存时不传 proxy 字段，服务端保留原值
        proxyHasAuth: proxyHasAuth(config.PROXY),
        // 留空 = 跟随系统：安卓读外壳写的 net.json（系统代理/VPN），其它平台是环境变量/注册表
        defaultProxy: redactProxy(configMod.effectiveProxy()),
        systemNet: configMod.systemNetInfo(),
        // 更新包下载加速：空数组表示使用内置模板，effective 是本次真正会用的顺序
        githubMirrors: Array.isArray(config.GITHUB_MIRRORS) ? config.GITHUB_MIRRORS : [],
        defaultGithubMirrors: configMod.DEFAULT_GITHUB_MIRRORS,
        effectiveGithubMirrors: configMod.effectiveGithubMirrors(),
        accountName: token ? token.accountName || null : null,
        hasToken: !!token,
        powerMode: config.POWER_MODE || 'performance',
        // 解码限速：0 = 不限速；不写就是默认值（见 chunkfetch 的 decodeBudgetMs）
        decodeThreads: (() => {
          try { return require('./decodepool').snapshot().workers; } catch { return null; }
        })(),
        decodeBudgetMs: (() => {
          try {
            const { decodeStats } = require('./chunkfetch');
            return decodeStats().pace.budgetMs;
          } catch { return null; }
        })(),
        platform: `${process.platform}/${process.arch}`,
        engine: ENGINE_NAME || 'none',
      });
    }
    // 只走指定代理做一次连通性测试（不等同于“下载时先直连再回退”）
    if (pn === '/api/proxy/test' && req.method === 'POST') {
      const body = await readJsonBody(req);
      // 与 /api/settings 用同一套校验：只允许 http:// 代理；空值仍表示跟随系统代理。
      // 未带 proxy 字段 = 测试已保存的代理（用完整凭据，避免把脱敏后的 host 当新代理去连）。
      let proxy = '';
      try {
        proxy = body && Object.prototype.hasOwnProperty.call(body, 'proxy')
          ? configMod.normalizeProxy(body.proxy)
          : (config.PROXY || configMod.effectiveProxy());
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
      try {
        const r = await require('./net').testProxy(proxy || configMod.effectiveProxy(), undefined, 10000);
        return json(res, 200, { ok: true, status: r.status, ms: r.ms });
      } catch (e) {
        return json(res, 200, { ok: false, error: e.message });
      }
    }
    // 手机端免扫码登录：把 Steam 扫码地址交给手机上的 Steam App 确认
    if (pn === '/api/login/start' && req.method === 'POST') {
      const steamjs = require('./steamjs');
      const gen = beginLoginAttempt();
      try {
        const { session, url } = await steamjs.createQrSession();
        if (gen !== loginGeneration) {
          cancelSession(session);
          return json(res, 409, { ok: false, error: '登录请求已被新的登录操作取消' });
        }
        pendingQrSession = session;
        const ac = new AbortController();
        pendingQrAbort = ac;
        pendingLogin = { state: 'pending', url, error: null, accountName: null, needsConfirm: false, confirmType: null };
        // 不在 awaitQrSession 里直接落盘：先校验这次登录仍是当前会话，避免旧二维码确认后把刚退出的账号写回来
        steamjs.awaitQrSession(session, { save: false, signal: ac.signal }).then(async (r) => {
          if (gen !== loginGeneration) return;
          try {
            const saved = steamjs.finishSession(session, r.accountName);
            // 换号成功：先把旧账号的在途下载/播放会话停掉，再把登录状态置为完成
            await stopActiveAccountWork(ACCOUNT_SWITCH_REASON);
            if (gen !== loginGeneration) return;
            pendingLogin = { state: 'done', url, error: null, accountName: saved.accountName, needsConfirm: false, confirmType: null };
            refreshWebLogin();
          } catch (e) {
            if (gen !== loginGeneration) return;
            pendingLogin = { state: 'failed', url, error: require('./errors').humanizeMessage(e), accountName: null, needsConfirm: false, confirmType: null };
          }
        }).catch((e) => {
          if (gen !== loginGeneration) return;
          pendingLogin = { state: 'failed', url, error: require('./errors').humanizeMessage(e), accountName: null, needsConfirm: false, confirmType: null };
        }).finally(() => {
          if (pendingQrAbort === ac) pendingQrAbort = null;
          if (pendingQrSession === session) pendingQrSession = null;
        });
        return json(res, 200, { ok: true, url });
      } catch (e) {
        if (gen === loginGeneration) {
          pendingLogin = { state: 'failed', error: require('./errors').humanizeMessage(e), accountName: null, needsConfirm: false, confirmType: null };
        }
        return json(res, 500, { ok: false, error: require('./errors').humanizeMessage(e) });
      }
    }
    // 账号密码登录（手机上没有第二块屏幕可扫二维码时的备选）
    if (pn === '/api/login/credentials' && req.method === 'POST') {
      const steamjs = require('./steamjs');
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return json(res, 400, { ok: false, error: `请求体不是合法 JSON：${e.message}` });
      }
      const accountName = String(body.accountName || '').trim();
      const pass = String(body.password || '');
      if (accountName.length > 128) return json(res, 400, { ok: false, error: 'Steam 账号过长（最多 128 个字符）' });
      if (pass.length > 512) return json(res, 400, { ok: false, error: 'Steam 密码过长（最多 512 个字符）' });
      const gen = beginLoginAttempt();
      try {
        const { session, needsCode, codeType, codeDetail, codeAvailable, needsConfirm, confirmType } = await steamjs.createPasswordSession({
          user: accountName,
          pass,
        });
        if (gen !== loginGeneration) {
          cancelSession(session);
          return json(res, 409, { ok: false, error: '登录请求已被新的登录操作取消' });
        }
        pendingSession = session;
        // Steam 可能同时给出「手机/邮箱确认」和「Steam Guard 验证码」，满足其一即可登录。
        // 只要 Steam 给了确认方式，就以确认优先（state=pending，验证码只作为可选备用入口）；
        // 只有 Steam 明确没给确认方式时，才强制进入 needCode 让用户填验证码。
        const confirm = needsConfirm ? (confirmType || null) : null;
        const codeRequired = !!needsCode && !confirm;
        const codeReady = !!(codeAvailable || codeType || needsCode);
        pendingLogin = {
          state: codeRequired ? 'needCode' : 'pending',
          error: null,
          accountName: accountName || null,
          codeType: codeType || null,
          codeDetail: codeDetail || '',
          codeAvailable: codeReady,
          needsConfirm: !!confirm,
          confirmType: confirm,
        };
        const isCurrent = () => gen === loginGeneration && pendingSession === session;
        session.on('authenticated', async () => {
          if (!isCurrent()) return;
          let r;
          try {
            r = steamjs.finishSession(session, accountName);
          } catch (e) {
            if (isCurrent()) {
              pendingLogin = { state: 'failed', error: require('./errors').humanizeMessage(e), accountName: null, codeType: null, needsConfirm: false, confirmType: null };
              pendingSession = null;
            }
            return;
          }
          pendingSession = null;
          // 换号成功：先停止旧账号的在途下载/播放会话，再对外置为完成
          await stopActiveAccountWork(ACCOUNT_SWITCH_REASON);
          if (gen !== loginGeneration) return;
          pendingLogin = { state: 'done', error: null, accountName: r.accountName, codeType: null, needsConfirm: false, confirmType: null };
          refreshWebLogin();
        });
        session.on('error', (e) => {
          if (!isCurrent()) return;
          pendingLogin = { state: 'failed', error: require('./errors').humanizeMessage(e), accountName: null, codeType: null, needsConfirm: false, confirmType: null };
          pendingSession = null;
        });
        session.on('timeout', () => {
          if (!isCurrent()) return;
          pendingLogin = { state: 'failed', error: '登录超时，请重试', accountName: null, codeType: null, needsConfirm: false, confirmType: null };
          pendingSession = null;
        });
        return json(res, 200, {
          ok: true,
          state: pendingLogin.state,
          codeType: pendingLogin.codeType || null,
          codeDetail: pendingLogin.codeDetail || '',
          codeAvailable: !!pendingLogin.codeAvailable,
          needsConfirm: pendingLogin.needsConfirm,
          confirmType: pendingLogin.confirmType,
        });
      } catch (e) {
        if (gen !== loginGeneration) {
          return json(res, 409, { ok: false, error: '登录请求已被新的登录操作取消' });
        }
        const message = require('./errors').humanizeMessage(e);
        // Steam 要求人机验证（EResult 101 / NeedCaptcha）：这是风控拦截而不是密码错误，
        // 明确告诉前端弹出提示，引导改用不经过密码风控的扫码登录。
        if (typeof steamjs.isCaptchaRequiredError === 'function' && steamjs.isCaptchaRequiredError(e)) {
          pendingLogin = {
            state: 'needCaptcha', needCaptcha: true, error: message,
            accountName: accountName || null, codeType: null, codeDetail: '', codeAvailable: false,
            needsConfirm: false, confirmType: null,
          };
          return json(res, 200, { ok: false, state: 'needCaptcha', needCaptcha: true, error: message });
        }
        pendingLogin = { state: 'failed', error: message, accountName: null, codeType: null, codeDetail: '', codeAvailable: false, needsConfirm: false, confirmType: null };
        return json(res, 200, { ok: false, error: message });
      }
    }
    if (pn === '/api/login/code' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return json(res, 400, { ok: false, error: `请求体不是合法 JSON：${e.message}` });
      }
      const code = String(body.code || '').trim();
      if (!code) return json(res, 200, { ok: false, error: '请输入 Steam Guard 验证码' });
      if (code.length > 32) return json(res, 400, { ok: false, error: 'Steam Guard 验证码过长' });
      const session = pendingSession;
      const gen = loginGeneration;
      if (!session) return json(res, 400, { ok: false, error: '没有进行中的登录' });
      try {
        await session.submitSteamGuardCode(code);
        if (gen !== loginGeneration || pendingSession !== session) {
          return json(res, 409, { ok: false, error: '登录会话已失效，请重新登录' });
        }
        const confirm = pendingLogin && pendingLogin.confirmType;
        pendingLogin = {
          state: 'pending', error: null, accountName: pendingLogin && pendingLogin.accountName,
          codeType: null, codeDetail: '', codeAvailable: false,
          needsConfirm: !!confirm, confirmType: confirm || null,
        };
        return json(res, 200, { ok: true, state: 'pending', needsConfirm: !!confirm, confirmType: confirm || null });
      } catch (e) {
        return json(res, 200, { ok: false, error: require('./errors').humanizeMessage(e) });
      }
    }
    if (pn === '/api/login/cancel' && req.method === 'POST') {
      cancelActiveLogin();
      return json(res, 200, { ok: true });
    }
    /**
     * 导入电脑端 `steamjs token` 输出的 Base64 凭据。
     * 单一写入方：解析后交给 steamjs.saveToken → securestore.writeJson 加密落盘，
     * 与扫码/密码登录走同一条加密通道，避免明文与密文两种格式并存。
     */
    if (pn === '/api/login/import-token' && req.method === 'POST') {
      // 这个接口能换掉整台设备的登录态，和「改输出目录」同级：
      // 本机要求 App 侧口令（.cache/ui-token），其它本机进程拿不到。
      const need = uiAuthToken();
      if (need && !safeEqual(String(req.headers['x-wempkg-ui'] || '').trim(), need)) {
        return json(res, 403, { ok: false, error: '导入凭据需要 App 端确认' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return json(res, 400, { ok: false, error: `请求体不是合法 JSON：${e.message}` });
      }
      if (body.blob !== undefined && typeof body.blob !== 'string') {
        return json(res, 400, { ok: false, error: '凭据内容必须是 Base64 字符串' });
      }
      if (typeof body.blob === 'string' && body.blob.length > 1024 * 1024) {
        return json(res, 400, { ok: false, error: '凭据内容过长' });
      }
      let parsed;
      try {
        parsed = require('./tokenimport').decodeTokenBlob(body.blob);
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
      try {
        const steamjs = require('./steamjs');
        // 导入成功会换掉整个登录态：先取消进行中的扫码/密码登录，避免旧会话之后又把账号覆盖回去
        beginLoginAttempt();
        // replace: true —— 换账号时不能继承旧账号名，否则界面会显示「旧名字 + 新 token」
        steamjs.saveToken(
          { refreshToken: parsed.refreshToken, accountName: parsed.accountName },
          { replace: true, newAccount: true },
        );
        // 与扫码/密码登录一致：先停旧账号的在途下载/播放会话，再作废旧社区站 cookie
        await stopActiveAccountWork(ACCOUNT_SWITCH_REASON);
        refreshWebLogin();
        return json(res, 200, { ok: true, accountName: parsed.accountName || null });
      } catch (e) {
        return json(res, 500, { ok: false, error: require('./errors').humanizeMessage(e) });
      }
    }
    if (pn === '/api/login/status') {
      const steamjs = require('./steamjs');
      const token = steamjs.readToken();
      const hasToken = !!(token && token.refreshToken);
      // 没有进行中的登录时以磁盘上的凭据为准：页面刚打开、服务重启过、或登录很快就完成
      // 而前端还没开始轮询，这几种情况下 pendingLogin 是 null，不能一律回 idle。
      if (!pendingLogin) {
        return json(res, 200, {
          state: hasToken ? 'done' : 'idle',
          url: null,
          accountName: token ? token.accountName : null,
          hasToken,
        });
      }
      return json(res, 200, Object.assign({ hasToken }, pendingLogin));
    }
    if (pn === '/api/logout' && req.method === 'POST') {
      cancelActiveLogin();
      require('./steamjs').clearToken();
      require('./webcookie').clear();   // 登录态 cookie 也要一起作废
      workshop.resetWebLogin();
      // 退出时正在下载的任务立即停止并标为可重试的失败态
      await stopActiveAccountWork(ACCOUNT_LOGOUT_REASON);
      return json(res, 200, { ok: true });
    }
    // 退出程序：只接受本机（网页/安卓 WebView）发来的关闭请求，避免局域网别人关你的服务
    if (pn === '/api/shutdown' && req.method === 'POST') {
      const ra = (req.socket && req.socket.remoteAddress) || '';
      if (!isLoopbackAddress(ra)) return json(res, 403, { ok: false, error: '只允许本机关闭服务' });
      json(res, 200, { ok: true });
      setTimeout(() => {
        // 显式退出＝整套都停（下载中心也停，队列已落盘，下次启动接着排）。
        // 先验证端口上的 hub 归属（带口令时 pingHub 会校验 challenge-response），
        // 再发送仅应交给自家 hub 的口令头；绝不向占端口的未知进程发 X-Wempkg-Ui。
        try { if (nearMod) { nearMod.stopSender('程序退出'); nearMod.stopStation('程序退出'); } } catch { /* ignore */ }
        try { server.close(); } catch { /* ignore */ }
        void (async () => {
          try {
            const alive = await dlhub.pingHub(HUB_PORT, 1000);
            if (alive) await dlhub.hubJson(HUB_PORT, 'POST', '/api/hub/shutdown', {}, 2000);
          } catch { /* ignore */ }
          // 必须等归属校验/关闭转发结束再退出，否则慢一点的本地 hub 会在 600ms 时被直接截断
          setTimeout(() => process.exit(0), 150);
        })();
      }, 300);
      return;
    }
    if (pn === '/api/config') {
      const engine = ENGINE_NAME;
      const hasToken = (() => {
        try {
          const t = require('./steamjs').readToken();
          return !!(t && t.refreshToken);
        } catch { return false; }
      })();
      return json(res, 200, {
        appId: config.APP_ID,
        outputDir: config.OUTPUT_DIR,
        downloadDir: config.DOWNLOAD_DIR,
        hasApiKey: !!config.API_KEY,
        proxy: redactProxy(config.PROXY),
        platform: `${process.platform}/${process.arch}`,
        engine: engine || 'none',
        loggedIn: hasToken,
        // 社区站登录态：有它网页抓到的条目才是「你账号」的范围（跟客户端一致）
        webLogin: (() => {
          try { return require('./webcookie').cachedStatus(); } catch { return { loggedIn: false, fresh: false }; }
        })(),
        // 引擎恒定可用（纯 JS）；没登录时仍允许点下载按钮，由前端引导去登录
        canDownload: true,
        canDownloadReason: '',
        version: require('./update').currentVersion(),
      });
    }
    // 自动更新：查 GitHub 最新 Release（默认 6 小时缓存，?force=1 强制刷新）
    if (pn === '/api/update/check') {
      activeUpdateChecks++;
      try {
        const rawCurrent = String(u.searchParams.get('current') || '').trim();
        const current = rawCurrent.length <= 64 && /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(rawCurrent)
          ? rawCurrent
          : null;
        const data = await require('./update').check({
          force: u.searchParams.get('force') === '1',
          channel: u.searchParams.get('channel') || 'stable',
          current,
        });
        return json(res, 200, data);
      } catch (e) {
        return json(res, 500, { error: e.message });
      } finally {
        activeUpdateChecks = Math.max(0, activeUpdateChecks - 1);
      }
    }
    if (pn === '/api/cdn/nodes') {
      const rank = currentRanking();
      const hosts = (rank.servers || []).map((s) => s.host).filter(Boolean);
      return json(res, 200, {
        ...rank,
        health: cdn.healthSnapshot(hosts),
        state: cdnTestState.state,
        error: cdnTestState.error,
        progress: cdnTestState.progress,
      });
    }
    if (pn === '/api/cdn/test' && req.method === 'POST') {
      if (cdnTestState.state === 'running') return json(res, 202, { ok: true, running: true });
      try {
        const st = await runCdnTest();
        return json(res, 200, { ok: true, ...st });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    }
    if (pn === '/api/browse') {
      const search = u.searchParams.get('search') || '';
      if (search.length > 200) {
        return json(res, 400, { error: '搜索词过长（最多 200 个字符）', code: 'BAD_FILTERS' });
      }
      const sortRaw = u.searchParams.get('sort') || 'trend';
      const sort = ['trend', 'recent', 'updated', 'top'].includes(sortRaw) ? sortRaw : 'trend';
      // groups：[{ name, tags }]，官方语义的载体（组内或 / 组间与 / 空组不过滤）。
      // 必须显式携带：旧版 tags= 仍兼容；groups 或 tags 完全缺失时拒绝，
      // 参数非法时返回 400，绝不静默降级成「无筛选」。
      let tags = [];
      let groups = null;
      const rawGroups = u.searchParams.get('groups');
      const rawTags = u.searchParams.get('tags');
      if (rawGroups !== null) {
        try {
          groups = workshop.parseFilterGroups(rawGroups);
        } catch (e) {
          return json(res, 400, { error: `筛选参数不合法：${e.message}`, code: e.code || 'BAD_FILTERS' });
        }
      } else if (rawTags !== null) {
        try {
          tags = workshop.parseLegacyTags(rawTags);
        } catch (e) {
          return json(res, 400, { error: `筛选参数不合法：${e.message}`, code: e.code || 'BAD_FILTERS' });
        }
      } else {
        return json(res, 400, { error: '缺少筛选参数 groups（清空筛选请传 groups=[]）', code: 'BAD_FILTERS' });
      }
      try {
        const out = await withDeadline(workshop.browse({
          search,
          sort,
          tags,
          groups,
          page: intParam(u, 'page', 1, 1, 1000),
          perPage: intParam(u, 'perPage', 24, 1, 100),
          // pages：一次连续抓多少页（网页模式一页 30 条，客户端是无限滚动，服务端替它把后面的页抓回来）
          pages: intParam(u, 'pages', 1, 1, workshop.MAX_DEEP_PAGES),
          days: intParam(u, 'days', 0, 0, 3650),
          // 诊断用：anon=1 强制按匿名范围抓（对比「匿名 vs 账号」差多少）
          anon: u.searchParams.get('anon') === '1',
        }), BROWSE_DEADLINE_MS, `创意工坊检索超过 ${BROWSE_DEADLINE_MS / 1000} 秒`, 'BROWSE_TIMEOUT');
        return json(res, 200, out);
      } catch (e) {
        if (e && e.code === 'BAD_FILTERS') {
          return json(res, 400, { error: e.message, code: 'BAD_FILTERS' });
        }
        // 单次请求的总超时（net 的 totalTimeout）也归到 504，别让前端显示成
        // “创意工坊检索失败”并清空列表 —— 它手里通常还有上次的缓存。
        if (e && (e.code === 'BROWSE_TIMEOUT' || e.code === 'ETIMEDOUT_TOTAL' || e.timeout)) {
          return json(res, 504, {
            error: `创意工坊检索超时（${BROWSE_DEADLINE_MS / 1000} 秒），已保留上次列表`,
            hint: 'Steam 社区站当前响应慢或被网络拦截，可以稍后下拉刷新，或在设置页检查代理。',
          });
        }
        return json(res, 502, {
          error: `创意工坊检索失败：${e.message}`,
          hint: 'steamcommunity.com 在国内常被阻断。开着 VPN/系统代理时应用会自动跟随（设置页可看检测结果），也可手动填代理地址；或配置 STEAM_API_KEY 走 api.steampowered.com。',
        });
      }
    }
    if (pn === '/api/item') {
      let id;
      try { id = guard.assertItemId(u.searchParams.get('id')); } catch (e) { return json(res, 400, { error: e.message }); }
      const item = await workshop.getItemDetail(id, { strict: u.searchParams.get('strict') === '1' });
      // 下载前兼容性摘要：只依据工坊标签与体积做预判，详情页展示；下载后工具箱有完整预检
      const preDownload = require('./compat').summarizeItem(item);
      return json(res, 200, Object.assign({}, item, { preDownload }));
    }
    // 作者主页与作品列表（只读）：steamId 必须 17 位数字
    if (pn === '/api/author' && req.method === 'GET') {
      let steamId;
      try { steamId = workshop.assertSteamId(u.searchParams.get('id')); } catch (e) { return json(res, 400, { error: e.message }); }
      try {
        const data = await workshop.getAuthorPage(steamId, intParam(u, 'page', 1));
        return json(res, 200, Object.assign({ ok: true }, data));
      } catch (e) {
        const status = e && e.statusCode ? e.statusCode : 502;
        return json(res, status, { error: e && e.message ? e.message : '读取作者主页失败' });
      }
    }
    // 详情页评论（只读翻页）：不提供发表/点赞/删除等写操作
    if (pn === '/api/comments' && req.method === 'GET') {
      let id, creator;
      try { id = guard.assertItemId(u.searchParams.get('id')); } catch (e) { return json(res, 400, { error: e.message }); }
      try { creator = workshop.assertSteamId(u.searchParams.get('creator')); } catch (e) { return json(res, 400, { error: '缺少作者 ID，暂时无法读取评论' }); }
      const start = Math.max(0, Math.min(10_000, intParam(u, 'start', 0)));
      const count = Math.max(1, Math.min(50, intParam(u, 'count', 20)));
      try {
        const data = await workshop.getComments(id, creator, start, count);
        return json(res, 200, data);
      } catch (e) {
        const status = e && e.statusCode ? e.statusCode : 502;
        return json(res, status, { error: e && e.message ? e.message : '读取评论失败' });
      }
    }
    // 我的订阅（仅保存在本机，不上传账号）
    if (pn === '/api/subscriptions' && req.method === 'GET') {
      try {
        const subs = require('./subs');
        return json(res, 200, Object.assign({ ok: true }, subs.getStore()));
      } catch (e) {
        return json(res, 500, { error: `读取本地订阅失败：${e.message}` });
      }
    }
    if (pn === '/api/subscriptions/sync' && req.method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
      const mode = body.mode === 'replace' ? 'replace' : 'merge';
      try {
        const subs = require('./subs');
        const r = await withDeadline(subs.syncFromAccount(mode), 100_000, '导入账号订阅超时（可稍后重试）');
        return json(res, 200, r);
      } catch (e) {
        const status = e && e.statusCode ? e.statusCode : 502;
        return json(res, status, { error: e && e.message ? e.message : '导入账号订阅失败' });
      }
    }
    if (pn === '/api/subscriptions/import-file' && req.method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
      const staged = resolveStagedInput(body.path, ['.json']);
      if (!staged) return json(res, 400, { error: '订阅备份文件无效（请重新选择 .json 备份文件）' });
      try {
        const subs = require('./subs');
        const r = await subs.importFromBackupFile(staged, body.mode === 'replace' ? 'replace' : 'merge');
        return json(res, 200, r);
      } catch (e) {
        return json(res, e && e.statusCode ? e.statusCode : 500, { error: e && e.message ? e.message : '导入订阅备份失败' });
      } finally {
        await removeStagedFile(staged);
      }
    }
    if (pn === '/api/subscriptions/import' && req.method === 'POST') {
      let body = {};
      try {
        // 最多 5000 条 × 1200 字简介，自身导出的 JSON 可能超过普通 2MB 上限；上限仍控制在 8MB 内
        body = await readJsonBody(req, {}, { max: 8 * 1024 * 1024, hard: 16 * 1024 * 1024 });
      } catch (e) { return json(res, e && e.statusCode === 413 ? 413 : 400, { error: e.message }); }
      if (!Array.isArray(body.items) || body.items.length > 5000) {
        return json(res, 400, { error: '订阅数据格式不正确（items 必须是不超过 5000 条的数组）' });
      }
      try {
        const subs = require('./subs');
        const r = await subs.importItems(body.items, body.mode === 'replace' ? 'replace' : 'merge');
        return json(res, 200, r);
      } catch (e) {
        return json(res, 500, { error: `导入本地订阅失败：${e.message}` });
      }
    }
    if (pn === '/api/subscriptions/remove' && req.method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, 5000) : (body.id ? [body.id] : []);
      if (!ids.length) return json(res, 400, { error: '缺少要移除的订阅 id' });
      try {
        const subs = require('./subs');
        return json(res, 200, await subs.removeIds(ids));
      } catch (e) {
        return json(res, 500, { error: `移除订阅失败：${e.message}` });
      }
    }
    if (pn === '/api/subscriptions/clear' && req.method === 'POST') {
      try {
        const subs = require('./subs');
        return json(res, 200, await subs.clearAll());
      } catch (e) {
        return json(res, 500, { error: `清空订阅失败：${e.message}` });
      }
    }
    if (pn === '/api/subscriptions/export' && req.method === 'POST') {
      ensureDirs();
      try {
        const subs = require('./subs');
        return json(res, 200, await subs.exportToFile(config.OUTPUT_DIR));
      } catch (e) {
        return json(res, 500, { error: `导出订阅失败：${e.message}` });
      }
    }
    // 视频壁纸预览：真正的取流在下载中心（共享那条 Steam 连接），这里只做转发。
    if (pn === '/api/play/close' && req.method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req); } catch (e) { return json(res, 400, { error: `请求体不是合法 JSON：${e.message}` }); }
      let id;
      try { id = guard.assertItemId(body.id); } catch (e) { return json(res, 400, { error: e.message }); }
      try {
        const h = await hub();
        const r = await dlhub.hubJson(h.port, 'POST', '/api/hub/play/close', { id }, 15000);
        return json(res, r.status, r.body);
      } catch (e) {
        return json(res, 502, { error: `下载中心不可用：${e.message}` });
      }
    }
    if (pn === '/api/play/cache' && req.method === 'GET') {
      try {
        const h = await hub();
        const r = await dlhub.hubJson(h.port, 'GET', '/api/hub/play/cache', undefined, 30000);
        return json(res, r.status, r.body);
      } catch (e) {
        return json(res, 502, { error: `下载中心不可用：${e.message}` });
      }
    }
    if (pn === '/api/play/cache' && req.method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req); } catch (e) { return json(res, 400, { error: `请求体不是合法 JSON：${e.message}` }); }
      try {
        const h = await hub();
        const r = await dlhub.hubJson(h.port, 'POST', '/api/hub/play/cache', body, 30000);
        return json(res, r.status, r.body);
      } catch (e) {
        return json(res, 502, { error: `下载中心不可用：${e.message}` });
      }
    }
    if (pn === '/api/play/faststart') {
      let id;
      try { id = guard.assertItemId(u.searchParams.get('id')); } catch (e) { return json(res, 400, { error: e.message }); }
      try {
        const h = await hub();
        const force = u.searchParams.get('force') ? '&force=1' : '';
        const r = await dlhub.hubJson(h.port, 'GET', `/api/hub/play/faststart?id=${encodeURIComponent(id)}${force}`, undefined, 110000);
        return json(res, r.status, r.body);
      } catch (e) {
        return json(res, 502, { error: `下载中心不可用：${e.message}` });
      }
    }
    if (pn === '/api/play/meta') {
      let id;
      try { id = guard.assertItemId(u.searchParams.get('id')); } catch (e) { return json(res, 400, { error: e.message }); }
      try {
        const h = await hub();
        const r = await dlhub.hubJson(h.port, 'GET', `/api/hub/play/meta?id=${encodeURIComponent(id)}`, undefined, 110000);
        return json(res, r.status, r.body);
      } catch (e) {
        return json(res, 502, { error: `下载中心不可用：${e.message}` });
      }
    }
    if ((pn === '/api/play/video' || pn === '/api/play/audio') && (req.method === 'GET' || req.method === 'HEAD')) {
      let id;
      try { id = guard.assertItemId(u.searchParams.get('id')); } catch (e) { return json(res, 400, { error: e.message }); }
      const tail = pn === '/api/play/video' ? 'video' : 'audio';
      try {
        const h = await hub();
        const headers = {};
        if (UI_TOKEN) headers['X-Wempkg-Ui'] = UI_TOKEN;
        for (const k of ['range', 'if-range', 'accept', 'user-agent']) {
          if (req.headers[k]) headers[k] = req.headers[k];
        }
        const raw = u.searchParams.get('raw') === '1' ? '&raw=1' : '';
        // hub 就在本进程里，但转发仍走本机回环：拉住连接复用，别每个 Range 都新建一条 socket
        // （拖动进度条时几十个 Range 就是几十条本地连接 + 双份拷贝）
        const proxy = http.request({
          host: '127.0.0.1', port: h.port,
          path: `/api/hub/play/${tail}?id=${encodeURIComponent(id)}${raw}`,
          method: req.method, headers,
          agent: hubLoopAgent,
        }, (up) => {
          const out = {};
          for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
            if (up.headers[k]) out[k.replace(/(^|-)(\w)/g, (m) => m.toUpperCase())] = up.headers[k];
          }
          res.writeHead(up.statusCode || 502, out);
          // pipeline：一端出错/断开时两头一起收，不会留一条半死的上游
          pipeline(up, res, () => { try { proxy.destroy(); } catch { /* ignore */ } });
        });
        proxy.on('error', (e) => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`下载中心不可用：${e.message}`);
          } else { try { res.destroy(); } catch { /* ignore */ } }
        });
        // GET 没有请求体，req 的 'close' 在消息读完时就触发了（Node 14+），
        // 拿它当“客户端断开”会在响应还没发出去时就把 upstream 拆掉 —— 只能认 res/aborted
        res.on('close', () => { try { proxy.destroy(); } catch { /* ignore */ } });
        req.on('aborted', () => { try { proxy.destroy(); } catch { /* ignore */ } });
        proxy.end();
        return;
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(`下载中心不可用：${e.message}`);
      }
    }
    // 任务事件流：主服务按 SSE 转发下载中心的 /api/hub/events，页面用 EventSource 订阅，
    // 不再每秒轮询 /api/jobs。hub 断开时流会结束，浏览器 EventSource 自动重连。
    if (pn === '/api/events' && req.method === 'GET') {
      let h;
      try { h = await hub(); } catch (e) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
        res.write(`event: error\ndata: ${JSON.stringify({ error: `下载中心不可用：${e.message}` })}\n\n`);
        return res.end();
      }
      req.socket.setTimeout(0);
      if (req.socket.setNoDelay) req.socket.setNoDelay(true);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      const upstream = http.get({
        host: '127.0.0.1',
        port: h.port,
        path: '/api/hub/events',
        headers: Object.assign(
          { Accept: 'text/event-stream', Host: `127.0.0.1:${h.port}` },
          UI_TOKEN ? { 'X-Wempkg-Ui': UI_TOKEN } : {}
        ),
      }, (up) => {
        up.on('data', (c) => {
          if (res.writableEnded) return;
          try { res.write(c); } catch { /* 客户端已断 */ }
        });
        up.on('end', () => { try { res.end(); } catch { /* ignore */ } });
        up.on('error', () => { try { res.end(); } catch { /* ignore */ } });
      });
      upstream.on('error', () => {
        try {
          if (!res.writableEnded) res.write(`event: error\ndata: ${JSON.stringify({ error: '下载中心不可用' })}\n\n`);
          res.end();
        } catch { /* ignore */ }
      });
      const close = () => { try { upstream.destroy(); } catch { /* ignore */ } };
      req.on('close', close);
      res.on('close', close);
      return;
    }
    if (pn === '/api/jobs' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.id) return json(res, 400, { error: '缺少 id' });
      // id 会被拼进 downloads/js-<id>：必须纯数字，否则 "../evil" 能写到下载目录之外
      let id;
      try { id = guard.assertItemId(body.id); } catch (e) { return json(res, 400, { error: e.message }); }
      // reference 会让打包器读取任意本地路径（还可能是输出目录外的 mpkg）。
      // HTTP 接口不接受自定义参考包；需要时把文件放进 refs/<id>.mpkg 由后端自动发现。
      if (body.reference !== undefined && body.reference !== null && body.reference !== '') {
        return json(res, 400, { error: '不支持通过接口指定参考 mpkg（请放到 refs/<id>.mpkg）' });
      }
      let title;
      if (body.title !== undefined && body.title !== null) {
        if (typeof body.title !== 'string') return json(res, 400, { error: 'title 必须是字符串' });
        if (body.title.length > 200) return json(res, 400, { error: '标题过长（最多 200 个字符）' });
        title = body.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
      }
      const presetIds = ['high', 'balanced', 'smooth', 'original'];
      let preset;
      if (body.preset !== undefined && body.preset !== null && body.preset !== '') {
        if (typeof body.preset !== 'string' || !presetIds.includes(body.preset.toLowerCase())) {
          return json(res, 400, { error: 'preset 不支持（可选 high / balanced / smooth / original）' });
        }
        preset = body.preset.toLowerCase();
      }
      let videoPreset;
      if (body.videoPreset !== undefined && body.videoPreset !== null && body.videoPreset !== '') {
        if (typeof body.videoPreset !== 'string' || !presetIds.includes(body.videoPreset.toLowerCase())) {
          return json(res, 400, { error: 'videoPreset 不支持（可选 high / balanced / smooth / original）' });
        }
        videoPreset = body.videoPreset.toLowerCase();
      }
      let videoMagic;
      if (body.videoMagic !== undefined && body.videoMagic !== null && body.videoMagic !== '') {
        if (typeof body.videoMagic !== 'string' || !['0014', '0020'].includes(body.videoMagic.toLowerCase())) {
          return json(res, 400, { error: 'videoMagic 不支持（可选 0014 / 0020）' });
        }
        videoMagic = body.videoMagic.toLowerCase();
      }
      for (const k of ['raw', 'preserveAudio']) {
        if (body[k] !== undefined && body[k] !== null && typeof body[k] !== 'boolean') {
          return json(res, 400, { error: `${k} 必须是布尔值` });
        }
      }
      try {
        const h = await hub();
        const r = await dlhub.hubJson(h.port, 'POST', '/api/hub/jobs', {
          id,
          title,
          raw: body.raw === true,
          preset,
          videoPreset,
          preserveAudio: body.preserveAudio === true,
          videoMagic,
          // 让「暂停」按钮能按引擎区分：历史记录里的 steamcmd 任务（旧版本）不支持暂停
          engine: ENGINE_NAME,
        });
        if (r.status !== 200 || !r.body.jobId) {
          const status = r.status === 409 ? 409 : (r.status === 400 ? 400 : 502);
          return json(res, status, { error: (r.body && r.body.error) || '下载中心拒绝了这条任务' });
        }
        return json(res, 200, { jobId: r.body.jobId, hub: h.url });
      } catch (e) {
        return json(res, 500, { error: `下载中心不可用：${e.message}` });
      }
    }
    // 下载中心信息（前端拿它拼「在下载中心查看」按钮）
    if (pn === '/api/hub') {
      try {
        const h = await hub();
        const st = await dlhub.pingHub(h.port, 1500);
        return json(res, 200, { ok: true, url: h.url, port: h.port, embedded: !!h.embedded, stats: st || null });
      } catch (e) {
        return json(res, 200, { ok: false, error: e.message });
      }
    }
    if (pn === '/api/jobs' && req.method === 'GET') {
      try {
        const h = await hub();
        const r = await dlhub.hubJson(h.port, 'GET', '/api/hub/jobs');
        return json(res, r.status, r.body);
      } catch (e) {
        return json(res, 502, { error: `下载中心不可用：${e.message}` });
      }
    }
    if (pn.startsWith('/api/jobs/')) {
      const jobId = pn.split('/')[3];
      const action = pn.split('/')[4];
      if (!guard.isValidJobId(jobId)) return json(res, 400, { error: '任务 id 不合法' });
      if (action && !guard.isValidJobAction(action)) return json(res, 400, { error: '不支持的任务动作' });
      if (action) {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json(res, 405, { error: '任务动作只允许 POST' });
        }
      } else if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return json(res, 405, { error: '查询任务只允许 GET/HEAD' });
      }
      try {
        const h = await hub();
        const pathname = action ? `/api/hub/jobs/${encodeURIComponent(jobId)}/${action}` : `/api/hub/jobs/${encodeURIComponent(jobId)}`;
        const r = await dlhub.hubJson(h.port, action ? 'POST' : 'GET', pathname);
        return json(res, r.status, r.body);
      } catch (e) {
        return json(res, 502, { error: `下载中心不可用：${e.message}` });
      }
    }
    // 成品下载：直接流式转发下载中心的文件接口（不在主服务里读整文件）
    if (pn.startsWith('/api/file/')) {
      const jobId = pn.split('/')[3];
      if (!guard.isValidJobId(jobId)) { res.writeHead(400); return res.end('Bad job id'); }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        return res.end('Method Not Allowed');
      }
      try {
        const h = await hub();
        const target = new URL(`/api/hub/file/${encodeURIComponent(jobId)}`, h.url);
        const fwdHeaders = {};
        if (UI_TOKEN) fwdHeaders['X-Wempkg-Ui'] = UI_TOKEN;
        // 下载中心 sendFile 已支持断点续传和 HEAD；这里必须把条件请求头一起透传，
        // 否则浏览器/桌面端的 Range 请求会被当成整包 200 或直接断流。
        for (const k of ['range', 'if-range']) {
          if (req.headers[k]) fwdHeaders[k] = req.headers[k];
        }
        const proxy = http.request({
          host: '127.0.0.1',
          port: h.port,
          path: target.pathname,
          method: req.method,
          agent: hubLoopAgent,
          headers: fwdHeaders,
        }, (up) => {
          // 5 秒只约束「本地下载中心开始响应」；开始传文件后不能因为慢网/暂停取数
          // 5 秒没新字节就杀掉整条下载流。
          proxy.setTimeout(0);
          const headers = {};
          const pass = ['content-type', 'content-length', 'content-range', 'accept-ranges',
            'content-disposition', 'etag', 'last-modified', 'cache-control'];
          for (const k of pass) {
            if (up.headers[k] !== undefined) {
              headers[k.replace(/(^|-)(\w)/g, (m) => m.toUpperCase())] = up.headers[k];
            }
          }
          if (up.statusCode !== 200 && up.statusCode !== 206 && up.statusCode !== 416
            && up.statusCode !== 404) {
            up.resume();
            res.writeHead(up.statusCode && up.statusCode >= 400 && up.statusCode < 500 ? up.statusCode : 502);
            return res.end('Not Found');
          }
          res.writeHead(up.statusCode || 502, headers);
          if (req.method === 'HEAD') { up.resume(); return res.end(); }
          pipeline(up, res, () => { try { proxy.destroy(); } catch { /* ignore */ } });
        });
        const timeout = setTimeout(() => {
          proxy.destroy(Object.assign(new Error('下载中心响应超时'), { code: 'ETIMEDOUT' }));
        }, 5000);
        if (timeout.unref) timeout.unref();
        const clearTimeout0 = () => clearTimeout(timeout);
        proxy.on('response', clearTimeout0);
        proxy.on('close', clearTimeout0);
        proxy.on('timeout', () => proxy.destroy());
        proxy.on('error', (e) => {
          clearTimeout0();
          if (!res.headersSent) {
            res.writeHead(e && e.code === 'ETIMEDOUT' ? 504 : 502);
            res.end(e && e.code === 'ETIMEDOUT' ? '下载中心响应超时' : `下载中心不可用：${e.message}`);
          } else {
            try { res.destroy(); } catch { /* ignore */ }
          }
        });
        res.on('close', () => {
          clearTimeout0();
          if (!res.writableEnded) { try { proxy.destroy(); } catch { /* ignore */ } }
        });
        proxy.end();
        return;
      } catch (e) {
        res.writeHead(502);
        return res.end(`下载中心不可用：${e.message}`);
      }
    }
    if (pn === '/api/outputs') {
      ensureDirs();
      const near = nearShare();
      const meta = near.getReceivedMeta();
      const files = await near.listOutputFiles();
      const oi = outputInfo();
      const jobMap = oi.loadJobOutputMap();
      const localMeta = oi.readLocalOutputs();
      // 先秒出文件清单：类型只查任务结果 + 缓存，绝不阻塞在子进程识别上
      const out = files.map((f) => {
        let info = { type: 'unknown', itemId: '' };
        try {
          info = oi.describeOutputCached(path.join(config.OUTPUT_DIR, f.name), f.name, f, jobMap, localMeta);
        } catch { /* 类型识别失败不影响成品列出 */ }
        const fromNear = !!(meta[f.name] && meta[f.name].fromNear);
        return {
          name: f.name,
          size: f.size,
          mtime: f.mtime,
          kind: f.name.toLowerCase().endsWith('.zip') ? 'zip' : 'mpkg',
          type: info.type,
          itemId: info.itemId,
          fromNear,
          source: fromNear ? 'near' : (info.itemId ? 'workshop' : 'local'),
          receivedAt: (meta[f.name] && meta[f.name].receivedAt) || 0,
        };
      });
      // 尚未识别的类型后台补齐（写缓存），下次进入/刷新直接命中，不阻塞本次响应
      const toInfer = [];
      for (const o of out) {
        if (o.type !== 'unknown') continue;
        const f = files.find((x) => x.name === o.name);
        if (f) toInfer.push({ name: f.name, full: path.join(config.OUTPUT_DIR, f.name), size: f.size, mtime: f.mtime });
      }
      if (toInfer.length) oi.warmOutputTypes(toInfer, jobMap, localMeta);
      out.sort((a, b) => b.mtime - a.mtime);
      return json(res, 200, { files: out });
    }
    // 成品库删除：只允许删输出目录里、以 .mpkg / .zip 结尾的文件；支持批量
    if (pn === '/api/outputs/delete' && req.method === 'POST') {
      ensureDirs();
      const body = await readJsonBody(req);
      const names = Array.isArray(body.names) ? body.names : (body.name ? [body.name] : []);
      if (!names.length) return json(res, 400, { error: '缺少要删除的文件名' });
      const deleted = [];
      const failed = [];
      const near = nearShare();
      const storage = require('./storage');
      const withLock = typeof near.runWithOutputLock === 'function' ? near.runWithOutputLock : (fn) => fn();
      // 与 createSession 共用输出锁，避免「检查活跃分享 → unlink」之间刚好开始一个新的分享会话。
      return await withLock(async () => {
        let activeNear = new Set();
        try { activeNear = await storage.activeNearNames(); } catch { /* 忽略，按未分享处理 */ }
        for (const raw of names) {
          const rawName = String(raw);
          const name = path.basename(rawName);
          // 以前会静默 basename 截断 ../evil.mpkg 后继续尝试删除；含路径分隔符的项直接拒绝
          if (name !== rawName || !name || name === '.' || name === '..' || /[\\/\0]/.test(rawName)) {
            failed.push({ name: rawName, error: '路径不合法' }); continue;
          }
          const full = path.join(config.OUTPUT_DIR, name);
          const lower = name.toLowerCase();
          if (!lower.endsWith('.mpkg') && !lower.endsWith('.zip')) { failed.push({ name: rawName, error: '只能删除 mpkg 或 zip 成品' }); continue; }
          if (path.dirname(path.resolve(full)) !== path.resolve(config.OUTPUT_DIR)) { failed.push({ name, error: '路径不合法' }); continue; }
          if (activeNear.has(name)) { failed.push({ name, error: '正在附近分享中，无法删除' }); continue; }
          try {
            await fs.promises.unlink(full);
            deleted.push(name);
          } catch (e) {
            failed.push({ name, error: e && e.code === 'ENOENT' ? '文件不存在' : (e && e.message) });
          }
        }
        if (deleted.length) {
          try { near.forgetReceived(deleted); } catch { /* 元数据清理失败不影响删除结果 */ }
          try {
            const oi = outputInfo();
            for (const name of deleted) oi.forgetLocalOutput(name);
          } catch { /* 元数据清理失败不影响删除结果 */ }
        }
        return json(res, failed.length ? 207 : 200, { ok: failed.length === 0, deleted, failed });
      });
    }
    // ---- 成品库工具箱：预检 / 元数据 / 修复 / 提取 / 解包 / 替换重打包 / 系统导入 ----
    if (pn === '/api/outputs/inspect' && req.method === 'POST') {
      ensureDirs();
      const body = await readJsonBody(req);
      const f = outputFileByName(body.name, { mpkgOnly: false });
      if (!f) return json(res, 404, { error: '成品不存在或文件名不合法' });
      const mpkgtool = require('./mpkgtool');
      const inspect = await mpkgtool.inspectOutput(f.full);
      // 关联工坊 ID / 收到来源（供详情页显示「来自创意工坊 / 附近分享 / 本机」）
      let itemId = '';
      let typeHint = '';
      try {
        const oi = outputInfo();
        const st = await fs.promises.stat(f.full);
        const info = await oi.describeOutput(f.full, f.name, { size: st.size, mtime: st.mtimeMs }, oi.loadJobOutputMap());
        itemId = info.itemId || '';
        typeHint = info.type || '';
      } catch { /* ignore */ }
      let nearMeta = null;
      try { nearMeta = nearShare().getReceivedMeta()[f.name] || null; } catch { /* ignore */ }
      if (inspect.type === 'unknown' && typeHint) inspect.type = typeHint;
      if (!inspect.title) inspect.title = f.name.replace(/\.(mpkg|zip)$/i, '');
      inspect.itemId = itemId;
      inspect.fromNear = !!(nearMeta && nearMeta.fromNear);
      inspect.receivedAt = (nearMeta && nearMeta.receivedAt) || 0;
      inspect.source = inspect.fromNear ? 'near' : (itemId ? 'workshop' : 'local');
      return json(res, 200, { ok: true, inspect });
    }
    if (pn === '/api/outputs/repair' && req.method === 'POST') {
      ensureDirs();
      const body = await readJsonBody(req);
      const f = outputFileByName(body.name, { mpkgOnly: true });
      if (!f) return json(res, 404, { error: 'MPKG 不存在或文件名不合法' });
      const mpkgtool = require('./mpkgtool');
      const r = await runToolboxTask(() => mpkgtool.repairMpkg(f.full, config.OUTPUT_DIR));
      return json(res, 200, r);
    }
    if (pn === '/api/outputs/extract' && req.method === 'POST') {
      ensureDirs();
      const body = await readJsonBody(req);
      const zipMedia = body.which === 'zip-media';
      const zipEntry = body.which === 'zip-entry';
      const zipRequest = zipMedia || zipEntry;
      const f = outputFileByName(body.name, { mpkgOnly: !zipRequest });
      if (!f) return json(res, 404, { error: zipRequest ? 'ZIP 成品不存在或文件名不合法' : 'MPKG 不存在或文件名不合法' });
      const mpkgtool = require('./mpkgtool');
      let r;
      let message;
      if (zipMedia) {
        if (path.extname(f.name).toLowerCase() !== '.zip') return json(res, 400, { error: '只有离线网页 ZIP 支持导出媒体' });
        r = await runToolboxTask(() => mpkgtool.extractZipMedia(f.full, toolboxOutputDir()));
        message = `已导出 ${r.entries} 个媒体文件到 toolbox/${r.dir}/（${humanBytes(r.totalBytes)}，可在「清理」中清除）`;
      } else if (zipEntry) {
        if (path.extname(f.name).toLowerCase() !== '.zip') return json(res, 400, { error: '只有离线网页 ZIP 支持提取单个条目' });
        if (typeof body.entry !== 'string' || !body.entry) return json(res, 400, { error: '缺少要提取的条目路径' });
        r = await runToolboxTask(() => mpkgtool.extractZipEntry(f.full, body.entry, toolboxOutputDir()));
        message = `已提取到工具箱目录 toolbox/${r.file}（可在「清理」中清除）`;
      } else if (body.which === 'main') {
        r = await runToolboxTask(() => mpkgtool.extractMain(f.full, 'main', toolboxOutputDir()));
        message = r.decoded
          ? `已导出场景主图 ${r.entry}：原始 TEX 在 toolbox/${r.rawDir}/，解码图片在 toolbox/${r.decodedDir}/（可在「清理」中清除）`
          : `已导出场景主图 ${r.entry} 的原始 TEX 到 toolbox/${r.rawDir}/，但解码失败：${r.decodeError || '未知原因'}`;
      } else if (body.which === 'preview' || body.which === 'video') {
        r = await runToolboxTask(() => mpkgtool.extractMain(f.full, body.which, toolboxOutputDir()));
        message = `已提取到工具箱目录 toolbox/${r.file}（可在「清理」中清除）`;
      } else {
        if (typeof body.entry !== 'string' || !body.entry) return json(res, 400, { error: '缺少要提取的条目路径' });
        r = await runToolboxTask(() => mpkgtool.extractEntry(f.full, body.entry, toolboxOutputDir()));
        message = `已提取到工具箱目录 toolbox/${r.file}（可在「清理」中清除）`;
      }
      return json(res, 200, { ok: true, ...r, message });
    }
    if (pn === '/api/outputs/unpack' && req.method === 'POST') {
      ensureDirs();
      const body = await readJsonBody(req);
      const f = outputFileByName(body.name, { mpkgOnly: true });
      if (!f) return json(res, 404, { error: 'MPKG 不存在或文件名不合法' });
      const mpkgtool = require('./mpkgtool');
      const r = await runToolboxTask(() => mpkgtool.unpackMpkg(f.full, toolboxOutputDir()));
      let msg = `已解包到工具箱目录 toolbox/${r.dir}（${r.entries} 个文件，可在「清理」中清除）`;
      if (r.decoded && (r.decoded.count || r.decoded.failed || r.decoded.skipped)) {
        msg += `；纹理解码到 ${r.decoded.dir}/：成功 ${r.decoded.count}，失败 ${r.decoded.failed + r.decoded.skipped}`;
      }
      return json(res, 200, { ok: true, ...r, message: msg });
    }
    if (pn === '/api/outputs/decode' && req.method === 'POST') {
      ensureDirs();
      const body = await readJsonBody(req);
      const f = outputFileByName(body.name, { mpkgOnly: true });
      if (!f) return json(res, 404, { error: 'MPKG 不存在或文件名不合法' });
      const entry = typeof body.entry === 'string' ? body.entry.trim() : '';
      const mpkgtool = require('./mpkgtool');
      const r = await runToolboxTask(() => mpkgtool.decodeTextures(f.full, entry, toolboxOutputDir()));
      let msg = entry
        ? `已解码 ${entry} → ${r.files[0].path.split('/').pop()}，输出到 toolbox/${r.dir}/`
        : `已解码 ${r.count} 个纹理文件到 toolbox/${r.dir}/`;
      const bad = r.failed + r.skipped;
      if (bad > 0) msg += `（另有 ${bad} 个失败或跳过）`;
      msg += '，可直接用系统应用打开';
      const openFile = r.files && r.files[0] ? path.join(toolboxOutputDir(), r.dir, r.files[0].path) : '';
      return json(res, 200, { ok: true, ...r, openFile, message: msg });
    }
    if (pn === '/api/outputs/entry-view' && req.method === 'POST') {
      ensureDirs();
      const body = await readJsonBody(req);
      const f = outputFileByName(body.name, { mpkgOnly: false });
      if (!f) return json(res, 404, { error: '成品不存在或文件名不合法' });
      if (typeof body.entry !== 'string' || !body.entry.trim()) return json(res, 400, { error: '缺少要打开的文件路径' });
      const mpkgtool = require('./mpkgtool');
      const r = await runToolboxTask(() => mpkgtool.previewEntry(f.full, body.entry, toolboxOutputDir()));
      return json(res, 200, { ok: true, ...r });
    }
    if (pn === '/api/outputs/replace' && req.method === 'POST') {
      ensureDirs();
      const body = await readJsonBody(req);
      const f = outputFileByName(body.name, { mpkgOnly: true });
      if (!f) return json(res, 404, { error: 'MPKG 不存在或文件名不合法' });
      if (typeof body.entry !== 'string' || !body.entry) return json(res, 400, { error: '缺少要替换的条目路径' });
      const staged = resolveStagedInput(body.path, ['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.opus', '.tex']);
      if (!staged) return json(res, 400, { error: '替换文件无效（需要重新选择文件）' });
      const mpkgtool = require('./mpkgtool');
      let r;
      try {
        r = await runToolboxTask(() => mpkgtool.replaceMedia(f.full, body.entry, staged, config.OUTPUT_DIR));
      } finally {
        // 先清暂存副本再回响应，避免客户端刚拿到结果时暂存文件还在
        await removeStagedFile(staged);
      }
      return json(res, 200, { ok: true, ...r });
    }
    // ---- 下载库：浏览已下载的原始资源 / 删除 / 批量重新转换 ----
    if (pn === '/api/library' && req.method === 'GET') {
      try {
        const library = require('./library');
        const items = await library.listLibrary();
        return json(res, 200, { ok: true, items, count: items.length });
      } catch (e) {
        return json(res, 500, { error: `读取下载库失败：${e.message}` });
      }
    }
    if (pn === '/api/library/convert' && req.method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
      const list = Array.isArray(body.items) ? body.items : [];
      if (!list.length || list.length > 50) return json(res, 400, { error: '批量重转需要选择 1–50 个下载库条目' });
      const parsedOpts = parsePackingOptions(body);
      if (parsedOpts.error) return json(res, 400, { error: parsedOpts.error });
      if (body.raw !== undefined && typeof body.raw === 'boolean' && body.raw) {
        return json(res, 400, { error: '下载库重转不支持原始资源导出，请选择画质档位' });
      }
      let library, h;
      try {
        library = require('./library');
        h = await hub();
      } catch (e) { return json(res, 500, { error: `下载中心不可用：${e.message}` }); }
      const libItems = await library.listLibrary();
      const byId = new Map(libItems.map((x) => [x.itemId, x]));
      const seen = new Set();
      const jobs = [];
      const failed = [];
      for (const entry of list) {
        const rawId = entry && typeof entry === 'object' ? (entry.itemId != null ? entry.itemId : entry.id) : entry;
        let id;
        try { id = guard.assertItemId(rawId); } catch { failed.push({ itemId: String(rawId || ''), error: '条目 id 不合法' }); continue; }
        if (seen.has(id)) continue;
        seen.add(id);
        const lib = byId.get(id);
        if (!lib) { failed.push({ itemId: id, error: '下载库中没有该条目的完整原始资源' }); continue; }
        try {
          const r = await dlhub.hubJson(h.port, 'POST', '/api/hub/jobs', {
            id,
            title: lib.title,
            fromLibrary: true,
            raw: false,
            preset: parsedOpts.preset,
            videoPreset: parsedOpts.videoPreset,
            preserveAudio: parsedOpts.preserveAudio === true,
            videoMagic: parsedOpts.videoMagic,
            engine: 'library',
          });
          if (r.status === 200 && r.body && r.body.jobId) jobs.push({ itemId: id, jobId: r.body.jobId, title: lib.title });
          else failed.push({ itemId: id, error: (r.body && r.body.error) || '下载中心拒绝了这条任务' });
        } catch (e) {
          failed.push({ itemId: id, error: e && e.message ? e.message : '提交失败' });
        }
      }
      if (!jobs.length) {
        const status = failed.some((x) => /已有任务/.test(x.error)) ? 409 : 400;
        return json(res, status, { ok: false, jobs: [], failed, error: failed[0] ? failed[0].error : '没有可转换的条目' });
      }
      return json(res, 200, { ok: true, jobs, failed, queued: jobs.length });
    }
    if (pn === '/api/library/remove' && req.method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
      let id;
      try { id = guard.assertItemId(body.itemId != null ? body.itemId : body.id); } catch (e) { return json(res, 400, { error: e.message }); }
      try {
        const h = await hub();
        const r = await dlhub.hubJson(h.port, 'POST', '/api/hub/library-remove', { itemId: id }, 10000);
        if (r.status === 200) {
          console.log(`  已删除下载库条目 ${id}`);
          return json(res, 200, r.body);
        }
        if (r.status === 400 || r.status === 409) {
          return json(res, r.status, { error: (r.body && r.body.error) || '该条目正在下载或转换中，请等待任务结束后再删除' });
        }
        return json(res, r.status >= 400 ? r.status : 500, { error: (r.body && r.body.error) || '下载中心拒绝删除该条目' });
      } catch { /* 下载中心不可用时仍按库文件本身处理 */ }
      try {
        const library = require('./library');
        const gone = await library.removeItem(id, (m) => console.log(`  ${m}`));
        return json(res, 200, gone);
      } catch (e) {
        return json(res, e && e.statusCode ? e.statusCode : 500, { error: `删除下载库条目失败：${e.message}` });
      }
    }
    if (pn === '/api/outputs/import' && req.method === 'POST') {
      ensureDirs();
      const body = await readJsonBody(req);
      const IMPORT_VIDEO_EXTS = ['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi', '.wmv'];
      const staged = resolveStagedInput(body.path, ['.mpkg', '.pkg', '.zip', ...IMPORT_VIDEO_EXTS]);
      if (!staged) return json(res, 400, { error: '导入文件无效（只支持 .mpkg、桌面 .pkg、原格式 .zip 或本地视频）' });
      const stagedExt = path.extname(staged).toLowerCase();
      // 本地视频：按官方 video 壁纸结构（project.json type=video + file）打包，复用暂存与本机转换任务流程
      if (IMPORT_VIDEO_EXTS.includes(stagedExt)) {
        const parsedOpts = parsePackingOptions(body);
        if (parsedOpts.error) {
          await removeStagedFile(staged);
          return json(res, 400, { error: parsedOpts.error });
        }
        try {
          const st = await fs.promises.stat(staged);
          if (!st.isFile() || st.size <= 0) { await removeStagedFile(staged); return json(res, 400, { error: '本地视频文件为空' }); }
          if (st.size > 3 * 1024 * 1024 * 1024) { await removeStagedFile(staged); return json(res, 400, { error: '本地视频超过 3 GB 上限，无法打包' }); }
        } catch (e) {
          await removeStagedFile(staged);
          return json(res, 400, { error: `读取本地视频失败：${e.message}` });
        }
        let moved = null;
        let out = null;
        try {
          const rawTitle = String(body.filename || path.basename(staged) || 'local_video');
          const title = path.basename(rawTitle).replace(new RegExp(`${stagedExt.replace('.', '\\.')}$`, 'i'), '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200) || 'local_video';
          const localDir = path.join(config.CACHE_DIR, 'local-import');
          await fs.promises.mkdir(localDir, { recursive: true });
          const token = require('crypto').randomBytes(8).toString('hex');
          moved = path.join(localDir, `${Date.now()}_${token}${stagedExt}`);
          try {
            await fs.promises.rename(staged, moved);
          } catch (e) {
            if (e && e.code === 'EXDEV') {
              await fs.promises.copyFile(staged, moved);
              await fs.promises.unlink(staged);
            } else throw e;
          }
          await removeStagedFile(staged);
          const h = await hub();
          let r;
          try {
            r = await dlhub.hubJson(h.port, 'POST', '/api/hub/jobs', {
              localVideo: moved,
              title,
              preset: parsedOpts.preset,
              videoPreset: parsedOpts.videoPreset,
              preserveAudio: parsedOpts.preserveAudio === true,
              videoMagic: parsedOpts.videoMagic,
              engine: ENGINE_NAME,
            });
          } catch (e) {
            const err = new Error('下载中心响应异常，任务可能已创建，请稍后在任务页确认；未出现时可重新导入');
            err.statusCode = 502;
            err.cause = e;
            moved = null;
            throw err;
          }
          if (r.status !== 200 || !r.body || !r.body.jobId) {
            try { await fs.promises.unlink(moved); } catch { /* ignore */ }
            moved = null;
            const status = r.status === 400 || r.status === 409 ? r.status : 502;
            out = { status, body: { error: (r.body && r.body.error) || '下载中心拒绝了这条任务' } };
          } else {
            moved = null;
            out = {
              status: 200,
              body: {
                ok: true, queued: true, local: true, video: true, jobId: r.body.jobId,
                task: { id: r.body.jobId, title },
                message: `已加入本地视频转换：${title}`,
              },
            };
          }
        } catch (e) {
          if (moved) { try { await fs.promises.unlink(moved); } catch { /* ignore */ } moved = null; }
          const status = e && e.statusCode ? e.statusCode : 500;
          out = { status, body: { error: e && e.message ? e.message : String(e) } };
        } finally {
          await removeStagedFile(staged);
          if (moved) { try { await fs.promises.unlink(moved); } catch { /* ignore */ } }
        }
        return json(res, out.status, out.body);
      }
      if (stagedExt === '.mpkg') {
        const mpkgtool = require('./mpkgtool');
        let r;
        try {
          r = await runToolboxTask(() => mpkgtool.importMpkg(staged, config.OUTPUT_DIR, { name: body.filename || path.basename(staged) }));
        } finally {
          await removeStagedFile(staged);
        }
        return json(res, 200, { ok: true, ...r });
      }
      // 桌面 .pkg / 原格式 .zip：先预检容器/工程类型，再移入本机导入目录并创建本地转换任务
      // （任务里解包后走手机端转换管线）
      const parsedOpts = parsePackingOptions(body);
      if (parsedOpts.error) {
        await removeStagedFile(staged);
        return json(res, 400, { error: parsedOpts.error });
      }
      const mpkgtool = require('./mpkgtool');
      let moved = null;
      let out = null;
      try {
        let inspect = null;
        let inspectError = '';
        if (stagedExt === '.zip') {
          const zi = await runToolboxTask(() => require('./zipimport').inspectRawZip(staged));
          if (!zi.ok) inspectError = zi.error || '不是有效的原格式 zip';
          else inspect = { ok: true, type: zi.type };
        } else {
          inspect = await mpkgtool.inspectMpkg(staged);
          if (!inspect.ok) {
            const firstErr = (inspect.issues || []).find((x) => x.level === 'error') || (inspect.issues || [])[0];
            inspectError = `不是有效的桌面 pkg 容器${firstErr && firstErr.message ? `：${firstErr.message}` : ''}`;
          }
        }
        if (inspectError) {
          out = { status: 422, body: { error: inspectError } };
        } else if (inspect.type === 'web') {
          out = {
            status: 422,
            body: {
              error: stagedExt === '.zip'
                ? '网页类型原格式 zip 不支持转换为 MPKG：手机端没有桌面浏览器运行环境'
                : '网页类型 pkg 不支持转换为 MPKG：手机端没有桌面浏览器运行环境',
            },
          };
        } else if (inspect.type === 'application') {
          out = {
            status: 422,
            body: {
              error: stagedExt === '.zip'
                ? 'Application 类型原格式 zip 是桌面端程序，手机端没有运行环境，无法转换'
                : 'Application 类型 pkg 是桌面端程序，手机端没有运行环境，无法转换',
            },
          };
        } else {
          const rawTitle = String(body.filename || path.basename(staged) || 'imported');
          let baseTitle = path.basename(rawTitle).replace(/\.(pkg|zip)$/i, '');
          if (stagedExt === '.zip') baseTitle = baseTitle.replace(/_raw$/i, '');
          const title = baseTitle.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200) || 'imported';
          const localDir = path.join(config.CACHE_DIR, 'local-import');
          await fs.promises.mkdir(localDir, { recursive: true });
          const token = require('crypto').randomBytes(8).toString('hex');
          moved = path.join(localDir, `${Date.now()}_${token}${stagedExt}`);
          try {
            await fs.promises.rename(staged, moved);
          } catch (e) {
            if (e && e.code === 'EXDEV') {
              await fs.promises.copyFile(staged, moved);
              await fs.promises.unlink(staged);
            } else throw e;
          }
          await removeStagedFile(staged);
          const h = await hub();
          let r;
          try {
            r = await dlhub.hubJson(h.port, 'POST', '/api/hub/jobs', {
              localPkg: moved,
              title,
              preset: parsedOpts.preset,
              videoPreset: parsedOpts.videoPreset,
              preserveAudio: parsedOpts.preserveAudio === true,
              videoMagic: parsedOpts.videoMagic,
              engine: ENGINE_NAME,
            });
          } catch (e) {
            // 请求可能已被下载中心接收但响应超时：不能删除源包，否则会留下「源包不存在」的必败任务。
            // 未创建成功的孤儿文件由存储清理按 30 分钟活跃期回收。
            const err = new Error('下载中心响应异常，任务可能已创建，请稍后在任务页确认；未出现时可重新导入');
            err.statusCode = 502;
            err.cause = e;
            moved = null;
            throw err;
          }
          if (r.status !== 200 || !r.body || !r.body.jobId) {
            try { await fs.promises.unlink(moved); } catch { /* ignore */ }
            moved = null;
            const status = r.status === 400 || r.status === 409 ? r.status : 502;
            out = { status, body: { error: (r.body && r.body.error) || '下载中心拒绝了这条任务' } };
          } else {
            // 源包已归任务所有，失败/取消后再由任务清理，这里不能删
            moved = null;
            out = {
              status: 200,
              body: {
                ok: true, queued: true, local: true, jobId: r.body.jobId,
                task: { id: r.body.jobId, title },
                message: `已加入任务转换：${title}`,
              },
            };
          }
        }
      } catch (e) {
        if (moved) { try { await fs.promises.unlink(moved); } catch { /* ignore */ } moved = null; }
        const status = e && e.statusCode ? e.statusCode : 500;
        out = { status, body: { error: e && e.message ? e.message : String(e) } };
      } finally {
        // 先把暂存副本清理干净再回响应，客户端拿到结果时源文件一定已不在 .cache/import
        await removeStagedFile(staged);
        if (moved) { try { await fs.promises.unlink(moved); } catch { /* ignore */ } }
      }
      return json(res, out.status, out.body);
    }
    // ---- 存储与缓存清理 ----
    if (pn === '/api/storage' && req.method === 'GET') {
      ensureDirs();
      const storage = require('./storage');
      const summary = await storage.storageSummary({ olderThanDays: u.searchParams.get('days') });
      return json(res, 200, summary);
    }
    if (pn === '/api/storage/clean' && req.method === 'POST') {
      ensureDirs();
      const body = await readJsonBody(req);
      const storage = require('./storage');
      const r = await runToolboxTask(() => storage.cleanStorage(body));
      return json(res, 200, r);
    }
    // ---- 附近分享（应用内二维码扫码直传） ----
    if (pn === '/api/near/network' && req.method === 'GET') {
      const addresses = nearShare().listLanAddresses();
      return json(res, 200, {
        ok: true,
        addresses,
        selected: addresses.length ? addresses[0] : null,
        hint: addresses.length ? '' : '没有找到局域网地址，请先连接 Wi-Fi 或开启热点',
      });
    }
    if (pn === '/api/near/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const names = Array.isArray(body.names) ? body.names.map((x) => String(x)) : [];
      const snap = await nearShare().createSession({
        names,
        deviceName: body.deviceName,
        host: body.host,
      });
      return json(res, 200, snap);
    }
    if (pn === '/api/near/status' && req.method === 'GET') {
      return json(res, 200, nearShare().senderSnapshot());
    }
    if (pn === '/api/near/active' && req.method === 'GET') {
      const near = nearShare();
      return json(res, 200, {
        ok: true,
        sending: near.senderSnapshot(),
        receiving: near.receiverSnapshot(),
      });
    }
    if (pn === '/api/near/history' && req.method === 'GET') {
      return json(res, 200, { ok: true, records: nearShare().listHistory() });
    }
    if (pn === '/api/near/history/clear' && req.method === 'POST') {
      return json(res, 200, nearShare().clearHistory());
    }
    if (pn === '/api/near/stop' && req.method === 'POST') {
      const out = nearShare().stopSender('用户停止分享');
      return json(res, 200, out);
    }
    if (pn === '/api/near/pair' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const out = await nearShare().pairWithQr(String(body.qr || ''), { deviceName: body.deviceName });
      return json(res, 200, out);
    }
    if (pn === '/api/near/pair/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const out = await nearShare().startStation({
        deviceName: body.deviceName,
        host: body.host,
        ui: true,
      });
      return json(res, 200, out);
    }
    if (pn === '/api/near/pair/stop' && req.method === 'POST') {
      try { if (stopAutoStation) stopAutoStation(); } catch { /* ignore */ }
      stopAutoStation = null;
      return json(res, 200, nearShare().stopStation('用户停止配对'));
    }
    if (pn === '/api/near/pair/status' && req.method === 'GET') {
      return json(res, 200, nearShare().stationSnapshot({ ui: true }));
    }
    if (pn === '/api/near/pair/unpair' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const out = await nearShare().unpairTrusted(String(body.id || ''));
      return json(res, 200, out);
    }
    if (pn === '/api/near/paired' && req.method === 'GET') {
      return json(res, 200, { ok: true, devices: nearShare().listPaired() });
    }
    if (pn === '/api/near/paired/remove' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return json(res, 200, await nearShare().removePaired(String(body.id || '')));
    }
    if (pn === '/api/near/send' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const names = Array.isArray(body.names) ? body.names.map((x) => String(x)) : [];
      const out = await nearShare().sendToPaired({
        deviceId: String(body.deviceId || ''),
        names,
        deviceName: body.deviceName,
        host: body.host,
      });
      return json(res, 200, out);
    }
    if (pn === '/api/near/receive' && req.method === 'GET') {
      return json(res, 200, nearShare().receiverSnapshot());
    }
    if (pn === '/api/near/receive/pause' && req.method === 'POST') {
      return json(res, 200, nearShare().pauseReceive());
    }
    if (pn === '/api/near/receive/resume' && req.method === 'POST') {
      return json(res, 200, nearShare().resumeReceive());
    }
    if (pn === '/api/near/receive/cancel' && req.method === 'POST') {
      return json(res, 200, await nearShare().cancelReceive());
    }
    if (pn === '/api/near/receive/retry' && req.method === 'POST') {
      return json(res, 200, nearShare().retryReceive());
    }
    // 下载中心页面：单独端口、单独进程，主页面关掉也不影响下载
    if (pn === '/downloads' || pn === '/downloads/') {
      try {
        const h = await hub();
        res.writeHead(302, { Location: `${h.url}/` });
        return res.end();
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(`下载中心不可用：${e.message}`);
      }
    }
    return noUi(res);
  } catch (e) {
    // readBody 超限时可能已经把响应头发出去或把连接断掉了，
    // 再写一次会抛 ERR_STREAM_WRITE_AFTER_END / ERR_STREAM_DESTROYED，
    // 而这个异常没人接，会直接把进程带走。
    if (res.headersSent || res.writableEnded || res.destroyed) {
      try { res.destroy(); } catch { /* ignore */ }
      return;
    }
    // 请求本身有问题（畸形 JSON、id 不合法、body 过大）按自带状态码回，别一律报 500
    if (e && e.statusCode) return json(res, e.statusCode, { error: e.message, code: e.code || null });
    return json(res, 500, { error: e.message });
  }
});

/**
 * 启动时清掉 24 小时以前的下载缓存目录。
 * 失败任务会保留缓存以便断点续传，但一直留着会占空间，过一天就自动回收。
 *
 * 异步做：一个下载目录可能是几百 MB 的树，同步删会把启动时的首个请求一起卡住。
 * 目录多时每条之间让出一次事件循环，界面连上来时不会感到停顿。
 */
async function pruneStaleDownloads(maxAgeMs = 24 * 3600 * 1000) {
  if (config.KEEP_DOWNLOAD) return 0;
  const base = config.DOWNLOAD_DIR;
  let entries = [];
  try { entries = await fs.promises.readdir(base); } catch { return 0; }
  const now = Date.now();
  let removed = 0;
  for (const name of entries) {
    if (!/^js-/.test(name)) continue;
    const p = path.join(base, name);
    try {
      const st = await fs.promises.stat(p);
      if (now - st.mtimeMs > maxAgeMs) {
        await fs.promises.rm(p, { recursive: true, force: true });
        console.log(`  已回收过期下载缓存: ${p}`);
        removed++;
      }
    } catch { /* ignore */ }
    await new Promise((r) => setImmediate(r));
  }
  return removed;
}

/** 成品目录里的写入临时文件命名（异常退出后才可能残留）；与 storage.js 的清理统计共用一处规则。 */
function isStaleOutputTempName(name) {
  if (!name) return false;
  return require('./storage').isOutputResidueName(name);
}

/**
 * 清掉成品目录里超过一定年龄的临时写入文件（.recv-* / .mpkgtool-* / *.tmp-<pid>-*）。
 * 只扫成品目录一层，按批让出事件循环；正在写入的新临时文件有年龄保护不会被误删。
 */
async function pruneStaleOutputTemps(maxAgeMs = 24 * 3600 * 1000) {
  const dir = config.OUTPUT_DIR;
  let entries = [];
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  const now = Date.now();
  let removed = 0;
  for (const ent of entries) {
    if (!ent.isFile() || !isStaleOutputTempName(ent.name)) continue;
    const p = path.join(dir, ent.name);
    try {
      const st = await fs.promises.stat(p);
      if (now - st.mtimeMs > maxAgeMs) {
        await fs.promises.unlink(p);
        console.log(`  已清理残留临时文件: ${p}`);
        removed++;
      }
    } catch { /* 已被其他清理删掉/正在变化，忽略 */ }
    await new Promise((r) => setImmediate(r));
  }
  return removed;
}

function start(port = config.PORT, opts = {}) {
  mainPort = port;
  // 进程级兜底：安卓上 libnode 就在 App 进程里，node::Start 只能调一次，
  // 一次没人 await 的 rejection 就足以让整个服务消失。测试可以传 crashGuard:false 关掉。
  if (opts.crashGuard !== false) {
    require('./crashguard').install({ logDir: config.LOG_DIR, logger: (m) => console.log(m) });
  }
  // 只有安卓壳显式带 --ui-auth 才开本机鉴权；桌面/测试不传，保持旧行为。
  UI_AUTH = !!opts.uiAuth;
  UI_TOKEN = UI_AUTH ? String(opts.uiToken || configMod.uiToken() || '') : '';
  if (opts.uiAuth && !UI_TOKEN) {
    // 显式要了鉴权却读不到口令：宁可起不来，也不要静默降级成「同机任意 App 都能调」。
    // 安卓壳只在 token 文件可读时才传 --ui-auth，正常路径不会走到这里；桌面 CLI 带这个参数说明确实要鉴权。
    throw new Error('未读到本机访问口令（.cache/ui-token），拒绝在 --ui-auth 下无鉴权启动');
  }
  dlhub.setUiToken(UI_TOKEN);
  ensureDirs();
  // 关键：端口要尽早就绪。缓存回收/日志治理要遍历目录（首次冷启动可能涉及上万条目），
  // 一律推到 listen 之后在空跑时段做，界面先连上再慢慢收尾。
  // 两者都是异步的（内部按批 setImmediate 让出），所以既不会卡住请求，也不会拖住进程退出。
  const deferredMaintenance = () => {
    setImmediate(() => {
      pruneStaleDownloads()
        .catch((e) => console.log(`  ⚠ 过期缓存回收跳过: ${e.message}`));
      pruneStaleOutputTemps()
        .catch((e) => console.log(`  ⚠ 成品目录临时文件清理跳过: ${e.message}`));
      require('./cachegc')
        .run({ cacheDir: config.CACHE_DIR, logDir: config.LOG_DIR, logger: (m) => console.log(m) })
        .catch((e) => console.log(`  ⚠ 缓存治理跳过: ${e.message}`));
    });
    // 预热筛选分组：首次抓取要连社区站，用户进页面才发就白等一次跨境请求。
    // 失败不写缓存，下次用户进页面还会重试，所以这里吞掉异常即可。
    setImmediate(() => {
      workshop.getFilters().catch(() => {});
    });
  };
  // 下载任务进行中不新建 CM 连接去换社区站 cookie（避免两条会话互相干扰）
  // 任务现在跑在下载中心进程里，因此查它的状态（查不到就不拦，最多是多一次 cookie 刷新）
  workshop.setLoginBusyCheck(async () => {
    try {
      const st = await dlhub.pingHub(HUB_PORT, 800);
      return !!(st && st.running > 0);
    } catch { return false; }
  });
  // 端口先 listen，再预热社区站登录态和 CDN 测速。
  // 这两项都要走网络，放在 listen 前会和首个 /api/settings 抢启动窗口；
  // 但顺序必须保持：先社区站登录，再测速，避免同一 refresh token 建两条 CM 会话互踢。
  let warmupStarted = false;
  const startWarmup = () => {
    if (warmupStarted) return;
    warmupStarted = true;
    const webLogin = prewarmWebLogin();
    // 每次启动（打开客户端）测一遍 CDN 节点延迟，结果落 .cache/cdn-ranking.json 给下载层用。
    // 再等 1.5s，让界面先完成首帧和 /api/settings；测速本身不阻塞浏览。
    const timer = setTimeout(() => {
      (async () => {
        await webLogin;
        try {
          const steamjs = require('./steamjs');
          const token = steamjs.readToken();
          if (!token || !token.refreshToken) return;
          const cached = cdn.loadCached();
          // 两小时内测过、且就是当前网络（UU/直连各自有槽）就复用，不重复测。
          if (cached && Date.now() - cached.testedAt < 2 * 3600 * 1000) {
            console.log(`  CDN 节点: 使用 ${Math.round((Date.now() - cached.testedAt) / 60000)} 分钟前的测速结果（${cdn.networkInfo().label}）`);
            return;
          }
          // 正在播壁纸就先别测：22 个节点并发测延迟全在 Node 主线程上做 TLS，
          // 和「往外吐视频分块」抢的是同一个线程和同一条网卡 —— 真机上表现为起播后
          // 连续几次 100~250 ms 的缓冲（诊断包里缓冲 #1~#3 正好落在测速那 10 秒里）。
          // 播放不依赖测速结果（缓存齐了直接从盘上读），等它停了再补测。
          for (let i = 0; i < 20; i++) {
            // 播放会话在下发播放的那个进程里（安卓端 hub 与主服务同进程，模块实例共享）
            if (require('./videoplay').activeStreams() === 0) break;
            await new Promise((r) => setTimeout(r, 3000));
          }
          console.log(`  CDN 节点: 当前网络（${cdn.networkInfo().label}）没有测速缓存，开始测速…`);
          const st = await runCdnTest();
          console.log(`  CDN 节点: 测速完成（${(st.servers || []).filter((s) => s.ok).length}/${(st.servers || []).length} 可用）`);
        } catch (e) {
          console.log(`  CDN 节点: 测速失败 ${e.message}`);
        }
      })();
    }, 1500);
    if (timer.unref) timer.unref();
  };

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const host = '127.0.0.1';
    server.listen(port, host, () => {
      // 纯净的 Node 冷启动耗时（进程起 → 端口可用），不打跨进程对时：
      // 和 Java 侧的 BootTrace 相减≈进程创建 + so 加载 + 线程调度
      console.log(`\n  we-mpkg 已启动: http://localhost:${port}`);
      console.log(`  node 冷启动: ${Math.round(process.uptime() * 1000)}ms（含 require 链与解包检查）`);
      // 测试里只关心路由与守卫，缓存治理/预热/线程采样都关掉，免得跑一次测试就对外发请求。
      if (opts.maintenance !== false) deferredMaintenance();
      // 冻结探针：正式版也要开，否则上报的「用时」会被后台挂起撑大（见 src/freeze.js）
      if (opts.maintenance !== false) {
        try { require('./freeze').install(); } catch { /* 记账失败只影响用时精确度 */ }
      }
      // 线程级 CPU / 事件循环卡顿取证：下载大文件时界面要等，日志里能直接看出是谁在烧核
      if (opts.threadstat !== false) {
        try { require('./threadstat').start(); } catch { /* 采集失败不影响服务 */ }
      }
      // 端口已就绪后再同步设置 webLoginTask；这样手动测速也不会和预热并发建 CM 会话。
      if (opts.warmup !== false) startWarmup();
      // 安卓（--ui-auth）进程内模式：启动即拉起下载中心。上次进程被杀前未完成的任务
      // 会在这里 load() 重新排队并 tick 恢复，不依赖用户再点开任务页。桌面走独立的
      // cmdDlHub 进程，不传这个选项；测试也不传，避免在 CI 里占 3091 端口。
      if (opts.autoResumeHub === true) {
        setImmediate(() => {
          hub().catch((e) => console.log(`  ⚠ 下载中心拉起失败（启动恢复）: ${e.message}`));
          // 附近配对服务只在已有配对设备时后台常驻：配对弹窗关闭后仍可接收已配对设备发来的文件；
          // 从未配对时打开配对页会按需启动，冷启动不必空转监听。
          // 启动时 Wi-Fi/热点可能还没连上，由 ensureNearStationOnLan 周期重试直到局域网可用。
          const near = nearShare();
          if (hasPairedNearDevices(near)) {
            stopAutoStation = ensureNearStationOnLan(near, 3000);
            server.once('close', () => {
              try { if (stopAutoStation) stopAutoStation(); } catch { /* ignore */ }
              stopAutoStation = null;
            });
          } else {
            console.log('  · 附近配对服务按需启动（尚无已配对设备）');
          }
        });
      }
      console.log(`  输出目录: ${config.OUTPUT_DIR}`);
      if (!config.PROXY) console.log('  （可用 WE_MPKG_PROXY / HTTPS_PROXY 指定代理）\n');
      resolve(server);
    });
  });
}

module.exports = { start, server, redactProxy, readJsonBody, pruneStaleOutputTemps, isStaleOutputTempName, __warmHub: () => hub(), __ensureNearStationOnLanForTest: ensureNearStationOnLan, __hasPairedNearDevicesForTest: hasPairedNearDevices };

if (require.main === module) {
  start().catch((e) => { console.error('启动失败:', e.message); process.exit(1); });
}

