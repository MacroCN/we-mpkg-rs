'use strict';
/**
 * Steam 内容 CDN 节点优选（国内链路支持的核心）。
 *
 * 为什么要这一层：
 *  - Steam 的 GetServersForSteamPipe 会一次返回十几到二十台 CDN（阿里/Edgenext/Akamai/
 *    Fastly/Google，以及 cache*-hkg1、cache*-tpe 这类就近集群），但 steam-user 取 manifest
 *    是「随机挑一台、10 秒硬超时、失败不换源」，只要随机到一条抖动的线路整条任务就报
 *    Request timed out。国内到这些边缘节点的建连抖动很常见（实测同一主机首连 10s+，二连 0.2s）。
 *  - 所以这里做三件事：按客户端出口 IP 决定优先哪个地域的节点 → 开机测一遍延迟并排序 →
 *    下载时严格按这个顺序走，失败就换下一台（见 ServerPicker）。
 *
 * 产出的排序结果落到 .cache/cdn-ranking.json，dlhub 独立进程也能直接读。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { config, ensureDirs, effectiveProxy, systemNetInfo } = require('./config');
const { writeJsonAtomic } = require('./atomic-file');

const APP_ID = config.APP_ID || '431960';
const RANK_FILE = path.join(config.CACHE_DIR, 'cdn-ranking.json');
const HEALTH_FILE = path.join(config.CACHE_DIR, 'cdn-health.json');
const DISK_TTL = 24 * 3600 * 1000; // 排序结果 24 小时内可直接用（网络变化会提前失效）
const MEM_TTL = 10 * 60 * 1000;    // 进程内 10 分钟内不重复测
const FAIL_COOLDOWN = 5 * 60 * 1000; // 运行时判死的节点 5 分钟内排在最后
const HEALTH_FAIL_COOLDOWN = 15 * 60 * 1000; // 连续失败的节点跨进程降权 15 分钟
const HEALTH_KEEP_MS = 7 * 24 * 3600 * 1000; // 健康记录最多保留 7 天
const SPEED_SAMPLE_BYTES = Math.max(0, Math.min(512 * 1024,
  parseInt(process.env.WE_MPKG_CDN_PROBE_BYTES || '65536', 10) || 0));
const MIN_SPEED_SAMPLE_BYTES = 4096;

/** 集群代码 → 大致地域（只用于「是否就近」的判断，不求精确） */
const CLUSTER_REGION = {
  hkg: 'hk', tpe: 'tw', tyo: 'jp', osa: 'jp', seo: 'kr', sin: 'sg', sha: 'cn', can: 'cn',
  bj: 'cn', tsn: 'cn', chengdu: 'cn', ams: 'nl', lax: 'us', sea: 'us', iad: 'us', ord: 'us',
  dfw: 'us', fra: 'de', lon: 'gb', par: 'fr', syd: 'au', gru: 'br', bom: 'in', mad: 'es',
  sto: 'se', vie: 'at', waw: 'pl',
};

/** 国家 → 就近集群优先级（按顺序） */
const COUNTRY_CLUSTERS = {
  CN: ['cn', 'hk', 'tw', 'sg', 'jp', 'kr'],
  HK: ['hk', 'cn', 'tw', 'sg', 'jp'],
  MO: ['hk', 'cn', 'tw', 'sg', 'jp'],
  TW: ['tw', 'hk', 'cn', 'jp', 'sg'],
  JP: ['jp', 'kr', 'tw', 'hk', 'sg'],
  KR: ['kr', 'jp', 'tw', 'hk', 'sg'],
  SG: ['sg', 'hk', 'tw', 'jp', 'cn'],
  US: ['us', 'ca', 'br', 'gb', 'nl'],
  CA: ['us', 'ca', 'gb', 'nl', 'de'],
  GB: ['gb', 'nl', 'fr', 'de', 'us'],
  DE: ['de', 'nl', 'fr', 'gb', 'pl'],
  NL: ['nl', 'de', 'gb', 'fr', 'us'],
  FR: ['fr', 'gb', 'nl', 'de', 'es'],
  AU: ['au', 'sg', 'jp', 'us'],
  BR: ['br', 'us', 'gb'],
};

/** 国内可直接落地的 CDN 厂商（阿里/Edgenext 在国内有边缘节点） */
const CN_PROVIDERS = new Set(['alibaba', 'edgenext']);

/**
 * 从主机名判断厂商 / 边缘集群。
 * 例：cache10-hkg1.steamcontent.com → { provider:'steamcache', cluster:'hkg', region:'hk' }
 *     alibaba.cdn.steampipe.steamcontent.com → { provider:'alibaba', cluster:'cn', region:'cn' }
 */
function classifyHost(host) {
  const h = String(host || '').toLowerCase();
  let provider = 'other';
  if (/^alibaba\./.test(h) || /alibaba\.cdn\./.test(h)) provider = 'alibaba';
  else if (/^edgenext\./.test(h) || /edgenext\.cdn\./.test(h)) provider = 'edgenext';
  else if (/akamaized\.net$/i.test(h) || /akamai/i.test(h)) provider = 'akamai';
  else if (/^fastly\./.test(h)) provider = 'fastly';
  else if (/^google\d*\./.test(h)) provider = 'google';
  else if (/^cache\d*-/i.test(h)) provider = 'steamcache';

  let cluster = '';
  const m = h.match(/^cache\d+-([a-z]{2,5})(?:\d)?[-.]/);
  if (m && CLUSTER_REGION[m[1]]) cluster = m[1];
  if (!cluster) {
    if (provider === 'alibaba' || provider === 'edgenext') cluster = 'cn';
  }
  const region = CLUSTER_REGION[cluster] || (cluster === 'cn' ? 'cn' : '');
  return { provider, cluster, region, domestic: CN_PROVIDERS.has(provider) || cluster === 'cn' };
}

/** 根据客户端国家给出候选集群的优先级顺序 */
function preferredClusters(countryCode) {
  const cc = String(countryCode || '').toUpperCase();
  return COUNTRY_CLUSTERS[cc] || [];
}

/**
 * 当前网络指纹。排序结果绑定“代理 / VPN / Wi-Fi/移动网络”，
 * 这样 UU 开关、系统代理切换后不会继续拿旧网络测出来的顺序用 24 小时。
 * key 里只放哈希，不把带账号密码的代理字符串写进 cdn-ranking.json。
 */
function networkInfo() {
  const net = typeof systemNetInfo === 'function' ? (systemNetInfo() || {}) : {};
  const proxy = String(effectiveProxy() || '');
  const transport = String(net.transport || '');
  const vpn = !!net.vpn;
  const key = crypto.createHash('sha256')
    .update(`${proxy}\n${vpn ? 'vpn' : 'direct'}\n${transport}`)
    .digest('hex')
    .slice(0, 24);
  const parts = [];
  if (vpn) parts.push('VPN');
  else if (transport) parts.push(transport);
  if (proxy) parts.push('应用代理');
  else parts.push('无应用代理');
  return { key, vpn, transport, proxy: proxy ? 'configured' : '', label: parts.join(' / ') };
}

/** 磁盘里的排序是否属于当前网络；老版本没有 network 字段时视为失效，重新测一次 */
function matchesCurrentNetwork(ranking) {
  return !!(ranking && ranking.network && ranking.network.key && ranking.network.key === networkInfo().key);
}

/**
 * 给节点打 tier：越小越优先。
 *  - 客户端在国内：国内厂商/国内集群 = 0，港台新日韩 = 1，其它 = 2，欧美远端 = 3
 *  - 其它地区：按客户端国家对应的就近集群顺序排，越靠前越小
 *  - 拿不到国家时：只按延迟排（tier 全 0）
 */
function tierOf(server, countryCode) {
  const cls = classifyHost(server.Host || server.host);
  const region = cls.region; // 'hk' / 'tw' / 'cn' / 'us' …（cluster 是 hkg / tpe 这类机器码）
  const pref = preferredClusters(countryCode);
  if (!pref.length) return 0;
  if (String(countryCode).toUpperCase() === 'CN') {
    if (cls.domestic) return 0;
    if (region === 'hk' || region === 'tw') return 1; // 港台离得近，抖动通常比日韩小
    if (pref.includes(region)) return 2;
    return 3;
  }
  const idx = pref.indexOf(region);
  if (cls.domestic && pref.includes('cn')) return Math.max(1, idx < 0 ? pref.length : idx);
  if (idx >= 0) return idx;
  return pref.length + 1;
}

/**
 * 单台节点测延迟与吞吐：TLS/TCP 建连 + 首个响应字节，再取一小段做速度样本。
 * 只测延迟会被“延迟低但吞吐烂”的节点骗到；64KB 样本足够做排序惩罚，又不会把测速本身跑成下载。
 */
function probeServer(server, { timeoutMs = 5000, sampleTimeoutMs = 1500, sampleBytes = SPEED_SAMPLE_BYTES } = {}) {
  const host = server.Host || server.host;
  if (!host) return Promise.resolve({ ok: false, error: 'no host' });
  const secure = server.https_support === 'mandatory';
  const mod = secure ? https : http;
  const want = Math.max(1024, Number(sampleBytes) || 0);
  const headers = {
    Host: server.vhost || host,
    'User-Agent': 'Valve/Steam HTTP Client 1.0',
    Connection: 'close',
    Range: want ? `bytes=0-${want - 1}` : 'bytes=0-1023',
  };
  return new Promise((resolve) => {
    let settled = false;
    const t0 = process.hrtime.bigint();
    let headersAt = 0;
    let statusCode = 0;
    let firstByteAt = 0;
    let received = 0;
    let sampleTimer = null;
    const clearSampleTimer = () => {
      if (sampleTimer) {
        clearTimeout(sampleTimer);
        sampleTimer = null;
      }
    };
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearSampleTimer();
      resolve(v);
    };
    const finishOk = (status) => {
      const now = process.hrtime.bigint();
      const first = firstByteAt || now;
      const sampleMs = Number(now - first) / 1e6;
      const latencyMs = Number((headersAt || first) - t0) / 1e6;
      const speedBps = received > 0 && sampleMs > 0 ? Math.round(received / (sampleMs / 1000)) : 0;
      done({
        ok: true,
        latencyMs: Math.round(latencyMs),
        speedBps,
        sampleBytes: received,
        status,
      });
    };
    let req;
    try {
      req = mod.request({
        hostname: host,
        port: secure ? 443 : 80,
        path: '/',
        method: 'GET',
        headers,
        agent: false,
      }, (res) => {
        headersAt = process.hrtime.bigint();
        statusCode = res.statusCode;
        // 响应头到了就算节点延迟可用；body 只采一小段速度，最多再等 1.5 秒
        if (sampleTimeoutMs > 0) {
          sampleTimer = setTimeout(() => {
            finishOk(statusCode);
            try { res.destroy(); } catch { /* ignore */ }
          }, sampleTimeoutMs);
          if (sampleTimer.unref) sampleTimer.unref();
        }
        res.on('data', (chunk) => {
          if (!firstByteAt) firstByteAt = process.hrtime.bigint();
          received += chunk.length;
          if (want && received >= want) {
            finishOk(statusCode);
            try { res.destroy(); } catch { /* ignore */ }
          }
        });
        res.on('end', () => finishOk(statusCode));
        res.on('error', (e) => {
          // 已经拿到响应头就按可用处理，body 中断不否定节点延迟
          if (headersAt) finishOk(statusCode);
          else done({ ok: false, error: e.message });
        });
      });
    } catch (e) {
      return done({ ok: false, error: e.message });
    }
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout ${timeoutMs}ms`)));
    req.on('error', (e) => {
      if (headersAt) finishOk(statusCode);
      else done({ ok: false, error: e.message });
    });
    req.end();
  });
}

/** 并发测一整批节点；失败的会再补一次（抖动很强，一次失败不代表节点废了） */
async function probeAll(servers, { timeoutMs = 5000, concurrency = 6, onProgress } = {}) {
  const results = [];
  let idx = 0;
  let finished = 0;
  const worker = async () => {
    while (idx < servers.length) {
      const s = servers[idx++];
      let r = await probeServer(s, { timeoutMs });
      // 抖动很常见：失败补一次，慢得离谱（>3s）也补一次取更小的
      if (!r.ok || r.latencyMs > 3000) {
        const r2 = await probeServer(s, { timeoutMs });
        if (r2.ok && (!r.ok || r2.latencyMs < r.latencyMs)) r = r2;
      }
      results.push({ server: s, ...r });
      finished++;
      if (onProgress) onProgress({ finished, total: servers.length, host: s.Host, ok: r.ok, latencyMs: r.latencyMs });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return results;
}

/** tier 折算成毫秒惩罚：同等延迟下就近/国内节点优先，但慢太多就不该排前面 */
const TIER_PENALTY_MS = 1200;

/**
 * 吞吐惩罚：64KB 样本只用来识别“延迟低但几乎不动”的节点。
 * 10Mbps 约 30ms，1Mbps 约 300ms，0.1Mbps 约 3000ms；最多 4 秒，避免样本抖动直接判死。
 */
function speedPenaltyMs(speedBps) {
  const bps = Number(speedBps) || 0;
  if (bps <= 0) return 0;
  return Math.min(4000, Math.round(300 * (131072 / bps)));
}

/** 按 tier + 延迟 + 吞吐排序，失败节点排最后 */
function rankResults(results, countryCode) {
  return results
    .map((r) => {
      const cls = classifyHost(r.server.Host || r.server.host);
      const tier = tierOf(r.server, countryCode);
      const speedBps = r.ok ? (Number(r.speedBps) || 0) : 0;
      const speedPenalty = r.ok && (Number(r.sampleBytes) || 0) >= MIN_SPEED_SAMPLE_BYTES
        ? speedPenaltyMs(speedBps)
        : 0;
      return {
        host: r.server.Host || r.server.host,
        vhost: r.server.vhost || '',
        type: r.server.type || '',
        https_support: r.server.https_support || '',
        ok: !!r.ok,
        latencyMs: r.ok ? r.latencyMs : null,
        speedBps: r.ok ? speedBps : null,
        sampleBytes: r.ok ? (Number(r.sampleBytes) || 0) : 0,
        error: r.ok ? null : (r.error || 'fail'),
        provider: cls.provider,
        cluster: cls.cluster,
        region: cls.region,
        domestic: cls.domestic,
        tier,
        score: r.ok ? tier * TIER_PENALTY_MS + r.latencyMs + speedPenalty : Number.MAX_SAFE_INTEGER,
      };
    })
    .sort((a, b) => a.score - b.score);
}

/** 把 Steam 接口返回的原始节点对象统一成 steam-user 用的形状（Host / vhost / https_support …） */
function normalizeServer(srv) {
  return {
    type: srv.type,
    sourceid: srv.source_id,
    cell: srv.cell_id,
    load: srv.load,
    preferred_server: srv.preferred_server,
    weightedload: srv.weighted_load,
    NumEntriesInClientList: srv.num_entries_in_client_list,
    Host: srv.host || srv.Host,
    vhost: srv.vhost,
    https_support: srv.https_support,
  };
}

async function fetchServers(client, { cellId } = {}) {
  const cell = Number.isFinite(cellId) ? cellId : (Number.isFinite(client.cellID) ? client.cellID : 0);
  let list = [];
  try {
    const res = await client._apiRequest('GET', 'IContentServerDirectoryService', 'GetServersForSteamPipe', 1, { cell_id: cell });
    const raw = (((res || {}).response || {}).servers) || [];
    const arr = Array.isArray(raw) ? raw : Object.keys(raw).map((k) => raw[k]);
    list = arr.map(normalizeServer).filter((s) => s.Host);
    if (list.length) return list;
  } catch { /* 退回公开方法 */ }
  const r = await client.getContentServers(APP_ID);
  return ((r && r.servers) || []).slice();
}

/** 直接（不走代理）请求一个 JSON 接口，用来判断客户端出口 IP 的国家 */
function getJsonDirect(urlStr, timeoutMs = 6000) {
  const u = new URL(urlStr);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'User-Agent': 'we-mpkg/2.0 (geo lookup)', Accept: 'application/json' },
      agent: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 判断客户端所在国家（决定优先测哪个地域的节点）。
 * 先用 IP 归属接口（直连，不走代理，反映真实出口），都失败就退回配置里的 STEAM_COUNTRY。
 */
async function detectGeo({ timeoutMs = 6000 } = {}) {
  // 手动指定优先：WE_MPKG_CDN_COUNTRY=CN / US / JP …（IP 接口不可用时也能定地域）
  const forced = String(process.env.WE_MPKG_CDN_COUNTRY || '').trim().toUpperCase();
  if (forced) return { countryCode: forced, source: 'env' };
  const probes = [
    {
      url: 'https://ipinfo.io/json',
      parse: (j) => ({ countryCode: j.country, country: j.country, city: j.city, region: j.region, isp: j.org, ip: j.ip }),
    },
    {
      url: 'http://ip-api.com/json/?fields=status,countryCode,country,regionName,city,isp,query&lang=zh-CN',
      parse: (j) => (j && j.status === 'success'
        ? { countryCode: j.countryCode, country: j.country, city: j.city, region: j.regionName, isp: j.isp, ip: j.query }
        : null),
    },
  ];
  for (const p of probes) {
    try {
      const j = await getJsonDirect(p.url, timeoutMs);
      const g = p.parse(j);
      if (g && g.countryCode) return { ...g, source: 'ip' };
    } catch { /* 换下一个 */ }
  }
  const fallback = String(config.COUNTRY || '').toUpperCase();
  return { countryCode: fallback || '', source: fallback ? 'config' : 'unknown' };
}

// ---------------- 排序结果的读写 ----------------

let memory = null; // { at, geo, servers, testedAt, network }
const runtimeFailed = new Map(); // host → 时间戳

/** 跨进程 CDN 健康记录：节点连续超时后，下次任务直接排到最后，不用再白撞 3 次 */
let healthMemory = { mtimeMs: -1, data: null };
let healthWriteTimer = null;

function blankHealth() {
  return { updatedAt: 0, hosts: {} };
}

function readHealth() {
  try {
    const st = fs.statSync(HEALTH_FILE);
    if (healthMemory.data && healthMemory.mtimeMs === st.mtimeMs) return healthMemory.data;
    const j = JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8'));
    const data = j && j.hosts && typeof j.hosts === 'object' ? j : blankHealth();
    healthMemory = { mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    if (!healthMemory.data) healthMemory = { mtimeMs: -1, data: blankHealth() };
    return healthMemory.data;
  }
}

function pruneHealth(data) {
  const cutoff = Date.now() - HEALTH_KEEP_MS;
  for (const [host, e] of Object.entries(data.hosts || {})) {
    const last = Math.max(Number(e && e.lastOkAt) || 0, Number(e && e.lastFailAt) || 0);
    if (!last || last < cutoff) delete data.hosts[host];
  }
}

function writeHealth() {
  healthWriteTimer = null;
  const data = healthMemory.data || blankHealth();
  pruneHealth(data);
  data.updatedAt = Date.now();
  try {
    ensureDirs();
    writeJsonAtomic(HEALTH_FILE, data);
    try { healthMemory.mtimeMs = fs.statSync(HEALTH_FILE).mtimeMs; } catch { /* ignore */ }
  } catch { /* 健康记录写不进去不影响下载 */ }
}

function scheduleHealthWrite() {
  if (healthWriteTimer) return;
  healthWriteTimer = setTimeout(writeHealth, 1000);
  if (healthWriteTimer.unref) healthWriteTimer.unref();
}

/** 下载成功后记一笔真实吞吐；失败记录只用于排序，不影响当前任务继续换点 */
function recordSuccess(host, { bytes, ms } = {}) {
  const h = String(host || '');
  const n = Number(bytes) || 0;
  const elapsed = Number(ms) || 0;
  if (!h || elapsed <= 0) return;
  const data = readHealth();
  const e = data.hosts[h] || {};
  e.okCount = (Number(e.okCount) || 0) + 1;
  e.lastOkAt = Date.now();
  if (n > 0) {
    const instBps = Math.round(n / (elapsed / 1000));
    e.lastBytes = n;
    e.lastMs = Math.round(elapsed);
    e.avgBps = e.avgBps ? Math.round(e.avgBps * 0.7 + instBps * 0.3) : instBps;
  }
  e.failStreak = 0;
  data.hosts[h] = e;
  runtimeFailed.delete(h);
  scheduleHealthWrite();
}

function recordFailure(host, reason) {
  const h = String(host || '');
  if (!h) return;
  const data = readHealth();
  const e = data.hosts[h] || {};
  e.failCount = (Number(e.failCount) || 0) + 1;
  e.failStreak = (Number(e.failStreak) || 0) + 1;
  e.lastFailAt = Date.now();
  e.lastError = String(reason || 'fail').replace(/\s+/g, ' ').slice(0, 120);
  data.hosts[h] = e;
  scheduleHealthWrite();
}

function isHealthBad(host) {
  const e = readHealth().hosts[String(host || '')];
  if (!e || !e.failStreak || !e.lastFailAt) return false;
  return Number(e.failStreak) >= 2 && Date.now() - Number(e.lastFailAt) < HEALTH_FAIL_COOLDOWN;
}

/** 真实下载长期明显偏慢（<1Mbps，至少 3 次成功样本）的节点，下次也先排后面 */
function isHealthSlow(host) {
  const e = readHealth().hosts[String(host || '')];
  if (!e || Number(e.okCount) < 3 || !Number(e.avgBps)) return false;
  if (Number(e.avgBps) >= 128 * 1024) return false;
  return Date.now() - Number(e.lastOkAt || 0) < HEALTH_KEEP_MS;
}

/** 给 /api/cdn/nodes 和诊断用的精简健康快照，不返回 error 正文 */
function healthSnapshot(hosts) {
  const data = readHealth();
  const out = {};
  for (const host of hosts || []) {
    const e = data.hosts[host];
    if (!e) continue;
    out[host] = {
      okCount: Number(e.okCount) || 0,
      failCount: Number(e.failCount) || 0,
      failStreak: Number(e.failStreak) || 0,
      avgBps: Number(e.avgBps) || 0,
      lastOkAt: Number(e.lastOkAt) || 0,
      lastFailAt: Number(e.lastFailAt) || 0,
    };
  }
  return out;
}

function isFresh(file, ttl) {
  if (!file || !file.testedAt) return false;
  return Date.now() - file.testedAt < ttl;
}

function readRankingFile() {
  try {
    const j = JSON.parse(fs.readFileSync(RANK_FILE, 'utf8'));
    if (!j || !Array.isArray(j.servers) || !j.testedAt) return null;
    return j;
  } catch {
    return null;
  }
}

function writeRankingFile(data) {
  try {
    ensureDirs();
    writeJsonAtomic(RANK_FILE, data);
  } catch { /* 写不进去也不影响本次运行 */ }
}

/** 运行时把某台节点判定为失败（5 分钟内排到最后） */
function markFailed(host, reason) {
  if (!host) return;
  runtimeFailed.set(String(host), Date.now());
  recordFailure(host, reason);
}

function isRuntimeFailed(host) {
  const t = runtimeFailed.get(String(host));
  if (!t) return false;
  if (Date.now() - t > FAIL_COOLDOWN) {
    runtimeFailed.delete(String(host));
    return false;
  }
  return true;
}

/** 清掉 Node 全局 agent 里闲置的 keep-alive 连接（Valve CDN 会静默丢弃，复用它就会挂 10 秒） */
function releaseIdleSockets() {
  for (const agent of [http.globalAgent, https.globalAgent]) {
    try {
      const free = agent.freeSockets || {};
      for (const key of Object.keys(free)) {
        for (const sock of free[key] || []) {
          try { sock.destroy(); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }
}

/**
 * steam-user 的 cdn.download() 在 10 秒超时后只 reject、不 abort 底层请求，
 * 那些悬挂的 socket 会一直占着连接（实测一条 17MB 的任务结束后残留 7~8 个），
 * 越积越多会让后面的请求更难拿到响应。这里给 CDN 的底层请求加一层 15 秒空闲兜底：
 * 比 steam-user 自己的 10 秒晚，不改变它的行为，只是把「它已经放弃的请求」真正关掉。
 */
const GUARD_IDLE_MS = 15000;
let guardInstalled = false;

function installCdnGuard() {
  if (guardInstalled) return;
  guardInstalled = true;
  for (const mod of [http, https]) {
    const orig = mod.request;
    const wrapped = function (...args) {
      const req = orig.apply(mod, args);
      let opts = args[0];
      if (typeof opts === 'string') {
        try { opts = new URL(opts); } catch { opts = {}; }
      }
      const host = String((opts && (opts.host || opts.hostname)) || '');
      const p = String((opts && opts.path) || '');
      if (!/steamcontent|akamaized|steamcdn/i.test(host) && !p.startsWith('/depot/')) return req;
      let timer = null;
      const bump = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          try { req.destroy(new Error(`CDN 请求 ${GUARD_IDLE_MS}ms 无数据（wempkg 兜底关闭）`)); } catch { /* ignore */ }
        }, GUARD_IDLE_MS);
        if (timer.unref) timer.unref();
      };
      req.on('socket', () => bump());
      // 不要把 bump 挂到 socket 的 data 上：keep-alive 会复用同一个 TLSSocket，
      // 每个请求叠一个监听器，下载/刷新多了就会累积到 11+，触发 MaxListenersExceededWarning。
      // 响应体的 data 已经会在下面按请求重置；socket 只负责开始计时。
      req.on('response', (res) => {
        bump();
        res.on('data', bump);
        res.on('end', () => { if (timer) clearTimeout(timer); });
      });
      req.on('close', () => { if (timer) clearTimeout(timer); });
      bump();
      return req;
    };
    wrapped.__wempkgGuard = true;
    mod.request = wrapped;
  }
}

installCdnGuard();

/**
 * 测速并排序。返回 { testedAt, geo, servers }。
 * @param {object} client 已登录的 steam-user 实例
 */
async function testRanking(client, { onLog = () => {}, onProgress = null, countryCode = null } = {}) {
  const detected = await detectGeo().catch(() => ({}));
  const geo = countryCode
    ? Object.assign({}, detected, { countryCode: String(countryCode).toUpperCase(), source: 'manual' })
    : detected;
  const servers = await fetchServers(client);
  if (!servers.length) throw new Error('拿不到 Steam 内容服务器列表');
  onLog(`节点测速：${servers.length} 台，客户端地区 ${geo.countryCode || '未知'}`);
  const probes = await probeAll(servers, { onProgress });
  const ranked = rankResults(probes, geo.countryCode);
  const okCount = ranked.filter((s) => s.ok).length;
  const network = networkInfo();
  onLog(`节点测速完成：${okCount}/${ranked.length} 可用，网络 ${network.label}，最快 ${ranked.find((s) => s.ok) ? `${ranked.find((s) => s.ok).host} ${ranked.find((s) => s.ok).latencyMs}ms` : '无'}`);
  const data = { testedAt: Date.now(), geo, network, servers: ranked };
  writeRankingFile(data);
  memory = { at: Date.now(), geo: data.geo, servers: data.servers, testedAt: data.testedAt, network };
  return data;
}

/**
 * 拿排序结果：内存 → 磁盘（24h 内且网络一致）→ 现测。
 * 网络指纹不一致时不能复用旧排序：UU/系统代理切换后，原来的“最快节点”可能已经不可达。
 */
async function getRanking(client, { force = false, onLog = () => {} } = {}) {
  if (force) return testRanking(client, { onLog });
  const current = networkInfo();
  if (memory && Date.now() - memory.at < MEM_TTL
      && memory.network && memory.network.key === current.key) {
    return memory;
  }
  const disk = readRankingFile();
  if (disk && isFresh(disk, DISK_TTL)) {
    if (disk.network && disk.network.key === current.key) {
      memory = { at: Date.now(), geo: disk.geo || {}, servers: disk.servers, testedAt: disk.testedAt, network: disk.network };
      return memory;
    }
    onLog(`网络状态已变化（${current.label}），重新测速 CDN 节点`);
  }
  return testRanking(client, { onLog });
}

/**
 * 给下载层用：返回「已登录 client 现取的真实 server 对象」，按排序结果重排。
 * 用现取对象而不是磁盘里的副本，是为了保留 steam-user 需要的字段（vhost/type/cell 等）。
 */
async function getOrderedServers(client, { onLog = () => {} } = {}) {
  const ranking = await getRanking(client, { onLog });
  const servers = await fetchServers(client);
  const order = new Map((ranking.servers || []).map((s, i) => [s.host, i]));
  const sorted = servers.slice().sort((a, b) => {
    const ia = order.has(a.Host) ? order.get(a.Host) : 9999;
    const ib = order.has(b.Host) ? order.get(b.Host) : 9999;
    if (ia !== ib) return ia - ib;
    return 0;
  });
  // 运行时判死 + 跨进程连续失败/长期偏慢的挪到最后，但仍留在候选里（全挂了还能兜底）
  const bad = new Set(servers
    .filter((s) => isHealthBad(s.Host) || isHealthSlow(s.Host))
    .map((s) => s.Host));
  const dead = sorted.filter((s) => isRuntimeFailed(s.Host) || bad.has(s.Host));
  const alive = sorted.filter((s) => !isRuntimeFailed(s.Host) && !bad.has(s.Host));
  return alive.concat(dead);
}

/** 下载用的节点选择器：严格按排序走，失败自动换下一台，全挂一轮后重置再来 */
class ServerPicker {
  constructor(servers) {
    this.servers = (servers || []).slice();
    this.failed = new Set();
    this.cursor = 0;
    this.rounds = 0;
  }

  alive() {
    return this.servers.filter((s) => !this.failed.has(s.Host));
  }

  /** 取下一台可用节点；全部判死后自动重置一轮 */
  next() {
    if (!this.servers.length) return null;
    const alive = this.alive();
    if (!alive.length) {
      this.failed.clear();
      this.rounds++;
      return this.servers[this.cursor++ % this.servers.length];
    }
    for (let i = 0; i < this.servers.length; i++) {
      const s = this.servers[(this.cursor++) % this.servers.length];
      if (!this.failed.has(s.Host)) return s;
    }
    return alive[0];
  }

  /** 本轮失败：标记该节点，后面的请求自然落到下一台 */
  fail(server, reason) {
    if (!server || !server.Host) return;
    this.failed.add(String(server.Host));
    markFailed(server.Host, reason);
  }

  reset() {
    this.failed.clear();
  }
}

module.exports = {
  APP_ID,
  classifyHost, tierOf, rankResults, testRanking, getOrderedServers,
  loadCached: readRankingFile, releaseIdleSockets,
  networkInfo, matchesCurrentNetwork, healthSnapshot,
  recordSuccess,
  ServerPicker,
};
