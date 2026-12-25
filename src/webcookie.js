'use strict';
/**
 * 社区站登录态（steamLoginSecure）
 *
 * 为什么需要：
 *  steamcommunity.com 的创意工坊页面在**匿名**状态下按「未登录用户」的范围做内容过滤
 *  （成人内容、部分地区受限条目直接被裁掉），而桌面客户端用的是你账号的登录态，
 *  所以网页抓出来的条目总比客户端少一截。
 *
 * 怎么拿：
 *  复用已保存的 refresh token 连一次 Steam（steam-user），调 `webLogOn()` 走 CM 通道换
 *  `steamLoginSecure=<steamID64>%7C%7C<accessToken>`。这就是 Steam 客户端/手机端那套 web 会话，
 *  steamcommunity.com 认它，内容范围就变成「你的账号」。
 *
 * 注意两点：
 *  1) 这不是「伪装成客户端」——HTTP 头改成什么样都不会改变服务端返回的物品集合，
 *     真正起作用的是**登录态**。伪造 UA / 客户端标识只会增加风控概率，所以这里不做。
 *  2) 换 cookie 只需要一次 CM 连接，拿到后缓存 12 小时（access token 本身能活很久），
 *     避免在下载任务进行中反复建连、和下载用的连接互相打扰。
 */
const fs = require('fs');
const path = require('path');
const { config, effectiveProxy } = require('./config');
const securestore = require('./securestore');
const logsafe = require('./logsafe');
const { warnOnce } = require('./warn');

const COOKIE_FILE = path.join(config.CACHE_DIR, 'webcookies.json');
const TOKEN_FILE = path.join(config.CACHE_DIR, 'steam-token.json');
/** 每次按当前 config.CACHE_DIR 取路径，测试可切临时目录避免碰真实锁文件 */
function lockFilePath() {
  return path.join(config.CACHE_DIR, 'webcookie.lock');
}
const TTL_MS = Number(process.env.WE_MPKG_WEBSESSION_TTL_MS || 12 * 60 * 60 * 1000);
const LOCK_STALE_MS = 120 * 1000;
// 社区 cookie 刷新总超时 30 秒，下载建连等锁要能覆盖它一轮（以前 20 秒会在对方刷新到一半时提前失败）
const LOCK_WAIT_MS = 35000;

function proxyOptions() {
  // 手动代理优先；没填时跟随系统（安卓从 net.json 读，见 config.effectiveProxy）。
  // SteamUser 只认 httpProxy（URL 字符串，带凭据时写在 URL 里，由它内部的 CONNECT agent 解析）。
  // 这里以前写的是 steam-session 的字段名 proxy/proxyUsername/proxyPassword，steam-user 会
  // 静默忽略，导致填了手动代理或跟随系统代理时，换社区站登录态的这条 CM 连接绕过代理直连。
  // 与 steamjs.js 的 proxyOptions() 保持同一写法。
  const proxy = effectiveProxy();
  return proxy ? { httpProxy: proxy } : {};
}

function readToken() {
  const j = securestore.readJson(TOKEN_FILE);
  return j && j.refreshToken ? j : null;
}

function readCache() {
  const j = securestore.readJson(COOKIE_FILE);
  if (!j || !j.cookie || !j.at) return null;
  return j;
}

function freshCache() {
  const j = readCache();
  if (!j) return null;
  if (Date.now() - j.at > TTL_MS) return null;
  return j;
}

function writeCache(data) {
  try {
    securestore.writeJson(COOKIE_FILE, data);
    try { fs.chmodSync(COOKIE_FILE, 0o600); } catch { /* Windows 忽略 */ }
  } catch (e) {
    // 不影响本次会话，但下次要重新走 CM 换 cookie；留一行便于排查权限/磁盘问题
    warnOnce('webcookie.write', 'Web 会话缓存写入失败，下次会重新登录', e);
  }
}

// 会话代次：clear()（退出/换号/刷新登录态）时递增；在途刷新回来发现代次已变，不得写缓存或返回旧 cookie
let sessionEpoch = 0;

function clear() {
  sessionEpoch++;
  try { fs.unlinkSync(COOKIE_FILE); } catch { /* ignore */ }
}

/** 建一条临时 CM 连接，只为了换 web cookie，拿到就断开 */
async function fetchCookies(refreshToken, onLog = () => {}) {
  const SteamUser = require('steam-user');
  const steamjs = require('./steamjs');
  const TOTAL_MS = 30000;
  const deadline = Date.now() + TOTAL_MS;

  const attempt = (client, timeoutMs) => new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.logOff(); } catch { /* ignore */ }
      if (err) reject(err); else resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('等待 webSession 超时（请检查加速器/代理）')), timeoutMs);

    client.on('loggedOn', () => {
      try { client.webLogOn(); } catch (e) { finish(e); }
    });
    client.on('webSession', (sessionId, cookies) => {
      const cookie = (cookies || []).join('; ');
      const steamId = client.steamID ? client.steamID.getSteamID64() : '';
      if (!cookie.includes('steamLoginSecure=')) { finish(new Error('没有拿到 steamLoginSecure')); return; }
      finish(null, { cookie, steamId, sessionId });
    });
    client.on('error', (e) => finish(e));
    client.logOn({ refreshToken });
  });

  const make = () => new SteamUser(Object.assign({
    autoRelogin: false,
    renewRefreshTokens: false, // 不要轮换 refresh token，免得把下载用的凭据换掉
  }, proxyOptions()));

  // 和下载连接同一套策略：有 :443 的 CM 节点就先走 443（很多加速器只接管 443），
  // 经代理探测可达性并把其余节点拉黑；失败再退回全部节点
  const first = make();
  const proxy = proxyOptions().httpProxy || '';
  let plan = { n443: 0, try443: false, budget: 0 };
  try { plan = await steamjs.prepareCm443(first, { deadline, proxy, onLog }); } catch {
    // prepareCm443 可能已把 client 切到 443 限定模式后才抛错，回退前必须复位
    try { first.options.webCompatibilityMode = false; } catch { /* ignore */ }
    plan = { n443: 0, try443: false, budget: 0 };
  }
  if (plan.try443) {
    const remain = Math.max(1000, deadline - Date.now());
    const phase1 = plan.budget || Math.max(1000, Math.min(15000, Math.floor(remain * 0.5)));
    try {
      return await attempt(first, phase1);
    } catch (e) {
      if (!steamjs.isRetryableLogonError(e)) throw e;
      if (Date.now() >= deadline - 1000) throw e;
    }
  }
  const fallbackMs = deadline - Date.now();
  if (fallbackMs < 200) throw new Error('等待 webSession 超时（请检查加速器/代理）');
  // 443 全不可达时 first 已被 prepareCm443 切回普通模式且保留列表缓存，直接复用；
  // 只有真正走过 443 阶段并失败时才新建普通客户端。
  const fallbackClient = (plan.try443 && plan.n443 > 0) ? make() : first;
  return await attempt(fallbackClient, Math.max(1000, fallbackMs));
}

let inflight = null; // { epoch: number, promise: Promise }
// 测试注入点：模拟换取 cookie 的耗时/返回，生产路径始终用 fetchCookies
let fetchImpl = null;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 跨进程登录锁：主服务和下载中心是两个 Node 进程，各自内存里的 inflight 互不可见。
 * 两边同时用同一个 refresh token logOn 会触发 LogonSessionReplaced，下载中心的
 * CM 连接随后收到 403。锁文件放在共享的 .cache 下，拿不到就等，超时则退回缓存/匿名。
 */
/** 锁文件内容格式：<pid>-<时间戳>-<随机串>；旧版本也是同样前缀，缺 pid 返回 0 */
function lockOwnerPid(raw) {
  const m = String(raw || '').trim().match(/^(\d+)-/);
  return m ? Number(m[1]) : 0;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return !(e && e.code === 'ESRCH'); }
}

/**
 * 原子创建锁：先把 token 写进临时文件，再用 linkSync 硬链接到 LOCK_FILE。
 * 这样 LOCK_FILE 一旦可见就已有完整内容，不会出现「进程死在 open 与 write 之间」
 * 留下空锁、然后所有进程白等 2 分钟的情况。文件系统不支持硬链接时退回 wx 创建，
 * 写入失败会立刻删掉自己刚创建的空文件。
 * @returns {{acquired: boolean, exists: boolean}}
 */
function createLoginLockFile(token) {
  const lock = lockFilePath();
  const tmp = `${lock}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    fs.writeFileSync(tmp, token, { flag: 'wx', mode: 0o600 });
    try {
      fs.linkSync(tmp, lock);
      return { acquired: true, exists: false };
    } catch (e) {
      if (e && e.code === 'EEXIST') return { acquired: false, exists: true };
      // 某些文件系统不支持硬链接：退回原来的 open('wx') 方式
      let fd = null;
      try {
        fd = fs.openSync(lock, 'wx');
      } catch (oe) {
        if (oe && oe.code === 'EEXIST') return { acquired: false, exists: true };
        throw oe;
      }
      try {
        fs.writeFileSync(fd, token);
      } catch (we) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        fd = null;
        try { fs.unlinkSync(lock); } catch { /* ignore */ }
        throw we;
      }
      try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
      return { acquired: true, exists: false };
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function lockIsStale(st, raw) {
  const age = Date.now() - st.mtimeMs;
  if (age > LOCK_STALE_MS) return true;
  const ownerPid = lockOwnerPid(raw);
  // 上次进程被系统杀掉时锁文件会留在盘上：以前只看 mtime 要等 2 分钟，
  // 这期间新进程的下载/预览建连都会等锁 35 秒后失败（诊断包 d2 任务）。
  if (ownerPid && ownerPid !== process.pid && !pidAlive(ownerPid)) return true;
  // 兜底：极老的锁文件若内容为空（旧版本写到一半崩溃），不再让它卡满 2 分钟
  if (!String(raw || '').trim() && age > 10 * 1000) return true;
  return false;
}

async function acquireLoginLock(onLog, { waitMs = LOCK_WAIT_MS } = {}) {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const lock = lockFilePath();
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const r = createLoginLockFile(token);
      if (r.acquired) return token;
    } catch (e) {
      onLog(`⚠ 创建登录锁失败（${e && e.message ? e.message : e}），本次不预热`);
      return null;
    }
    try {
      const st = fs.statSync(lock);
      let raw = '';
      try {
        raw = fs.readFileSync(lock, 'utf8');
      } catch (re) {
        if (re && re.code === 'ENOENT') continue; // 锁文件刚好被删，下一轮重试
      }
      if (lockIsStale(st, raw)) {
        // 删前复核：确认还是刚才那份陈旧内容再删。否则 A 判死锁后、B 已建好新锁，
        // A 的无条件 rm 会把 B 的新锁误删，导致两边同时 logOn 再次顶号。
        try {
          const st2 = fs.statSync(lock);
          const raw2 = fs.readFileSync(lock, 'utf8');
          if (raw2 === raw && st2.mtimeMs === st.mtimeMs && lockIsStale(st2, raw2)) {
            try { fs.rmSync(lock, { force: true }); } catch { /* ignore */ }
          }
        } catch { /* 文件刚好变化/被删除，下一轮重试 */ }
        continue;
      }
    } catch { /* 文件刚好被删除，下一轮重试 */ }
    if (Date.now() >= deadline) {
      onLog('⚠ 另一个进程正在刷新社区站登录态，本次先用现有缓存');
      return null;
    }
    await sleep(200);
  }
}

function releaseLoginLock(token) {
  const lock = lockFilePath();
  try {
    if (fs.readFileSync(lock, 'utf8') === token) fs.rmSync(lock, { force: true });
  } catch { /* 没有或已被清理 */ }
}

/**
 * 取社区站登录 cookie（带缓存）。
 * @returns {Promise<{cookie:string, steamId:string, accountName?:string, at:number}|null>}
 *          没登录凭据 / 取不到时返回 null，调用方按匿名态继续
 */
async function getLoginCookie({ force = false, onLog = () => {}, allowFetch = true } = {}) {
  for (;;) {
    const startEpoch = sessionEpoch;
    const cached = freshCache();
    if (cached && !force) return cached;

    const token = readToken();
    if (!token) return null;
    if (!allowFetch) return cached; // 例如下载任务进行中：先用旧 cookie，不去建新连接

    if (inflight) {
      const old = inflight;
      if (old.epoch === startEpoch) {
        const got = await old.promise.catch(() => null);
        // 等待期间如果退出/换号，旧结果作废，按新账号状态重新走一遍
        if (sessionEpoch === startEpoch) return got;
        continue;
      }
      // 旧代次的刷新还在收尾：等它释放登录锁再建新连接，避免同一 refresh token 并发 logOn
      try { await old.promise; } catch { /* ignore */ }
      continue;
    }

    const my = { epoch: startEpoch, promise: null };
    my.promise = (async () => {
      let lock = null;
      try {
        lock = await acquireLoginLock(onLog);
        if (!lock) {
          if (sessionEpoch !== startEpoch) return null;
          return freshCache() || cached || null;
        }
        // 等锁期间退出/换号：不能在旧代次里继续换 cookie
        if (sessionEpoch !== startEpoch) return null;
        // 等锁期间别的进程可能刚刷新完，再读一次缓存，避免重复 logOn
        const again = freshCache();
        if (again && !force) return again;
        const r = await (fetchImpl || fetchCookies)(token.refreshToken, onLog);
        // 换取期间退出/换号：结果只属于旧账号，不能写磁盘缓存也不能交给调用方
        if (sessionEpoch !== startEpoch) return null;
        const data = { cookie: r.cookie, steamId: r.steamId, accountName: token.accountName || null, at: Date.now() };
        writeCache(data);
        onLog(`✔ 已启用社区站登录态（${logsafe.account(data.accountName || data.steamId)}），内容范围跟随账号`);
        return data;
      } catch (e) {
        if (sessionEpoch !== startEpoch) return null;
        onLog(`⚠ 取社区站登录态失败（${e.message}），本次按匿名态抓取`);
        return cached || null;
      } finally {
        if (lock) releaseLoginLock(lock);
        if (inflight === my) inflight = null;
      }
    })();
    inflight = my;
    return my.promise;
  }
}

/** 只读缓存，不发起网络请求（给 /api/config、状态显示用） */
function cachedStatus() {
  const j = readCache();
  if (!j) return { loggedIn: false, fresh: false };
  return {
    loggedIn: true,
    fresh: Date.now() - j.at <= TTL_MS,
    accountName: j.accountName || '',
    steamId: j.steamId || '',
    at: j.at,
  };
}

/** 供测试用：直接解析一段 cookie 字符串里的 steamID64 */
function steamIdFromCookie(cookie) {
  const m = String(cookie || '').match(/steamLoginSecure=(\d{17})/);
  return m ? m[1] : '';
}

module.exports = {
  getLoginCookie,
  cachedStatus,
  clear,
  steamIdFromCookie,
  acquireLoginLock,
  releaseLoginLock,
  lockOwnerPid,
  get LOCK_FILE() { return lockFilePath(); },
  COOKIE_FILE,
  TTL_MS,
  __proxyOptions: proxyOptions,
  __setFetcherForTest(fn) { fetchImpl = typeof fn === 'function' ? fn : null; },
};
