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
const net = require('./net');
const { withFamily } = require('./netpref');
const { config, ensureDirs, effectiveProxy, systemNetInfo } = require('./config');
const { writeJsonAtomicAsync, createJsonWriter } = require('./atomic-file');

const APP_ID = config.APP_ID || '431960';
const RANK_FILE = path.join(config.CACHE_DIR, 'cdn-ranking.json');
const HEALTH_FILE = path.join(config.CACHE_DIR, 'cdn-health.json');
// 「最后写入者胜」的异步写入器：健康度与排序都是高频小文件，串行化后不会互相覆盖
const healthWriter = createJsonWriter(HEALTH_FILE);
const rankWriter = createJsonWriter(RANK_FILE);
const DISK_TTL = 24 * 3600 * 1000; // 排序结果 24 小时内可直接用（网络变化走各自槽）
const MEM_TTL = 10 * 60 * 1000;    // 进程内 10 分钟内不重复测
const RANK_PROBE_VERSION = 4;      // 探测规则升级（双通道测速 + 分流策略）后，旧缓存必须重测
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
      // 只有 2xx 才算可用：Steam 中国 CDN 常对 Wallpaper Engine 返回 403，
      // 部分节点返回 302 重定向而 steam-user 的 downloadChunk 不会跟随；
      // 以前“收到响应头就算 ok”会把这些节点排到前面，下载时才连续 403/302。
      if (!(status >= 200 && status < 300)) {
        done({ ok: false, error: `HTTP ${status}`, status });
        return;
      }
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
      req = mod.request(withFamily({
        hostname: host,
        port: secure ? 443 : 80,
        path: '/',
        method: 'GET',
        headers,
        // 这里必须是“真直连”：不能用全局 Agent，否则排序里标了 proxy 的主机会把探测也带进代理
        agent: new mod.Agent({ keepAlive: false }),
      }), (res) => {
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

/** 当前设置里真正配置了 HTTP 代理时才测“代理”列；VPN 直连没有可单独拨的代理地址 */
function configuredProxy() {
  try { return net.parseProxy(effectiveProxy()); } catch { return null; }
}

/**
 * 通过当前代理探测一次节点（只取 1 字节，延迟口径与直连的首字节接近）。
 * 这里既用于设置页展示，也作为代理兜底能力的依据；资源下载仍以直连为主。
 */
function probeServerViaProxy(server, { timeoutMs = 5000 } = {}) {
  const host = server.Host || server.host;
  if (!host) return Promise.resolve({ ok: false, configured: true, error: 'no host' });
  const proxy = configuredProxy();
  if (!proxy) {
    return Promise.resolve({ ok: false, configured: false, error: '未配置代理' });
  }
  const secure = server.https_support === 'mandatory';
  const port = Number(server.port) || (secure ? 443 : 80);
  const url = `${secure ? 'https' : 'http'}://${host}${server.port ? ':' + port : ''}/`;
  const t0 = Date.now();
  return net.request(url, {
    proxy,
    method: 'GET',
    retries: 0,
    timeout: timeoutMs,
    totalTimeout: timeoutMs + 1500,
    maxBytes: 1,
    // 这里就是要验证代理本身：安卓上代理失败也别让 net.request 自动回退直连，否则代理列会假绿
    _directRetry: true,
    headers: {
      Host: server.vhost || host,
      Range: 'bytes=0-0',
      'User-Agent': 'Valve/Steam HTTP Client 1.0',
    },
  }).then((r) => {
    const ms = Date.now() - t0;
    let finalHost = host;
    try { finalHost = new URL(r.url || url).hostname; } catch { /* ignore */ }
    if (r.status < 200 || r.status >= 300) {
      return { ok: false, configured: true, error: `HTTP ${r.status}`, status: r.status };
    }
    if (String(finalHost).toLowerCase() !== String(host).toLowerCase()) {
      return { ok: false, configured: true, error: `重定向到 ${finalHost}`, status: r.status };
    }
    return { ok: true, configured: true, latencyMs: ms, status: r.status, sampleBytes: r.body ? r.body.length : 0 };
  }).catch((e) => ({ ok: false, configured: true, error: e.message }));
}

/** 并发测一整批节点；直连失败会再补一次（抖动很强），有代理时并行补一列代理延迟。 */
async function probeAll(servers, { timeoutMs = 5000, concurrency = 6, onProgress, withProxy = false } = {}) {
  const results = [];
  let idx = 0;
  let finished = 0;
  const proxyReady = withProxy && !!configuredProxy();
  const worker = async () => {
    while (idx < servers.length) {
      const s = servers[idx++];
      const proxyProbe = withProxy
        ? (proxyReady ? probeServerViaProxy(s, { timeoutMs }) : Promise.resolve({ ok: false, configured: false, error: '未配置代理' }))
        : Promise.resolve(null);
      let r = await probeServer(s, { timeoutMs });
      // 抖动很常见：直连失败补一次，慢得离谱（>3s）也补一次取更小的
      if (!r.ok || r.latencyMs > 3000) {
        const r2 = await probeServer(s, { timeoutMs });
        if (r2.ok && (!r.ok || r2.latencyMs < r.latencyMs)) r = r2;
      }
      const proxy = await proxyProbe;
      results.push({ server: s, ...r, direct: r, proxy });
      finished++;
      if (onProgress) {
        onProgress({
          finished, total: servers.length, host: s.Host,
          ok: r.ok, latencyMs: r.latencyMs,
          directOk: r.ok, proxyOk: !!(proxy && proxy.ok),
        });
      }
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

/** 把一次探测裁剪成前端能直接用的字段，避免把内部重试细节写进排序文件 */
function probeView(p, fallback) {
  const src = p || fallback || {};
  const ok = !!src.ok;
  return {
    ok,
    latencyMs: ok ? (Number(src.latencyMs) || 0) : null,
    speedBps: ok ? (Number(src.speedBps) || 0) : null,
    sampleBytes: ok ? (Number(src.sampleBytes) || 0) : 0,
    status: Number(src.status) || 0,
    error: ok ? null : (src.error || 'fail'),
    ...(src.configured !== undefined ? { configured: !!src.configured } : {}),
  };
}

/** 按 tier + 最优通道延迟 + 吞吐排序，失败节点排最后；直连/代理两列都保留给设置页 */
function rankResults(results, countryCode) {
  return results
    .map((r) => {
      const cls = classifyHost(r.server.Host || r.server.host);
      const tier = tierOf(r.server, countryCode);
      const direct = probeView(r.direct, r);
      const proxy = probeView(r.proxy, { ok: false, configured: false, error: '未配置代理' });
      const directOk = direct.ok;
      const proxyOk = proxy.ok;
      const ok = directOk || proxyOk;
      const latencyMs = directOk ? direct.latencyMs : (proxyOk ? proxy.latencyMs : null);
      const speedBps = directOk ? direct.speedBps : null;
      const speedPenalty = directOk && (Number(direct.sampleBytes) || 0) >= MIN_SPEED_SAMPLE_BYTES
        ? speedPenaltyMs(speedBps)
        : 0;
      return {
        host: r.server.Host || r.server.host,
        vhost: r.server.vhost || '',
        type: r.server.type || '',
        https_support: r.server.https_support || '',
        ok,
        latencyMs,
        speedBps,
        sampleBytes: directOk ? (Number(direct.sampleBytes) || 0) : 0,
        error: ok ? null : (direct.error || proxy.error || 'fail'),
        direct,
        proxy,
        provider: cls.provider,
        cluster: cls.cluster,
        region: cls.region,
        domestic: cls.domestic,
        tier,
        score: ok ? tier * TIER_PENALTY_MS + latencyMs + speedPenalty : Number.MAX_SAFE_INTEGER,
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
    usetokenauth: srv.usetokenauth,
    allowed_app_ids: srv.allowed_app_ids,
  };
}

/** 与 steam-user 的 getContentServers 保持同一套过滤：类型 + 允许的 appid + Steam 中国 CDN */
function serverAllowedForApp(srv) {
  if (!srv || !srv.Host) return false;
  const host = String(srv.Host).toLowerCase();
  // 这些是蒸汽平台（Steam 中国）的 CDN：根路径可能回 200，但 Wallpaper Engine 的
  // depot 分块会回 403/302。它们的 allowed_app_ids 不一定在接口里返回，所以按域名兜底排除。
  if (/(^|\.)(clngaa\.com|eccdnx\.com|pphimalayanrt\.com)$/.test(host)) return false;
  const type = String(srv.type || '');
  if (type && type !== 'CDN' && type !== 'SteamCache') return false;
  const ids = srv.allowed_app_ids;
  if (Array.isArray(ids) && ids.length) {
    return ids.map((v) => String(v)).includes(String(APP_ID));
  }
  return true;
}

async function fetchServers(client, { cellId } = {}) {
  const cell = Number.isFinite(cellId) ? cellId : (Number.isFinite(client.cellID) ? client.cellID : 0);
  let list = [];
  try {
    const res = await client._apiRequest('GET', 'IContentServerDirectoryService', 'GetServersForSteamPipe', 1, { cell_id: cell });
    const raw = (((res || {}).response || {}).servers) || [];
    const arr = Array.isArray(raw) ? raw : Object.keys(raw).map((k) => raw[k]);
    list = arr.map(normalizeServer).filter(serverAllowedForApp);
    if (list.length) return list;
  } catch { /* 退回公开方法 */ }
  const r = await client.getContentServers(APP_ID);
  return ((r && r.servers) || []).filter(serverAllowedForApp).slice();
}

/** 直接（不走代理）请求一个 JSON 接口，用来判断客户端出口 IP 的国家 */
function getJsonDirect(urlStr, timeoutMs = 6000) {
  const u = new URL(urlStr);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(withFamily({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'User-Agent': 'we-mpkg/2.0 (geo lookup)', Accept: 'application/json' },
      agent: new mod.Agent({ keepAlive: false }),
    }), (res) => {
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
 * 只返回 countryCode + source，外加 ISP/IP 给测速日志标明出口；城市、地区这些
 * 客户端从来不读的字段不再往回带（旧 country 字段两路探针还是 "CN" / "China" 两种语义）。
 */
async function detectGeo({ timeoutMs = 6000 } = {}) {
  // 手动指定优先：WE_MPKG_CDN_COUNTRY=CN / US / JP …（IP 接口不可用时也能定地域）
  const forced = String(process.env.WE_MPKG_CDN_COUNTRY || '').trim().toUpperCase();
  if (forced) return { countryCode: forced, source: 'env' };
  const probes = [
    {
      url: 'https://ipinfo.io/json',
      parse: (j) => ({ countryCode: j.country, isp: j.org, ip: j.ip }),
    },
    {
      // 原来这里用 ip-api.com：免费版只给明文 HTTP，查一次就把出口 IP、ISP 裸奔过中间节点。
      // 换 ipwho.is（https、免密钥），字段语义与 ipinfo 基本一致。
      url: 'https://ipwho.is/',
      parse: (j) => (j && j.success !== false && j.country_code
        ? {
          countryCode: j.country_code,
          isp: (j.connection && j.connection.isp) || '',
          ip: j.ip,
        }
        : null),
    },
  ];
  for (const p of probes) {
    try {
      const j = await getJsonDirect(p.url, timeoutMs);
      const g = p.parse(j);
      if (g && g.countryCode) return { countryCode: g.countryCode, source: 'ip', isp: g.isp || '', ip: g.ip || '' };
    } catch { /* 换下一个 */ }
  }
  const fallback = String(config.COUNTRY || '').toUpperCase();
  return { countryCode: fallback || '', source: fallback ? 'config' : 'unknown' };
}

// ---------------- 排序结果的读写 ----------------

let memory = null; // { at, geo, servers, testedAt, network }
const runtimeFailed = new Map(); // `${networkKey}:${host}` → 时间戳

function runtimeFailedKey(host) {
  return `${networkInfo().key}:${String(host || '')}`;
}

/** 跨进程 CDN 健康记录：按网络分开，避免 UU 下的超时把直连节点也拉黑 */
let healthMemory = { mtimeMs: -1, data: null };
let healthWriteTimer = null;

function blankHealthNetwork() {
  return { updatedAt: 0, hosts: {} };
}

function blankHealthStore() {
  return { version: 2, networks: {} };
}

function normalizeHealthStore(j) {
  if (j && j.version === 2 && j.networks && typeof j.networks === 'object') {
    return { version: 2, networks: j.networks };
  }
  // 兼容 beta.2 的全网共用格式：老数据归到当前网络，下一次换网后自然分开。
  if (j && j.hosts && typeof j.hosts === 'object') {
    return {
      version: 2,
      networks: { [networkInfo().key]: { updatedAt: Number(j.updatedAt) || 0, hosts: j.hosts } },
    };
  }
  return blankHealthStore();
}

function readHealthStore() {
  try {
    const st = fs.statSync(HEALTH_FILE);
    if (healthMemory.data && healthMemory.mtimeMs === st.mtimeMs) return healthMemory.data;
    const data = normalizeHealthStore(JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8')));
    healthMemory = { mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    if (!healthMemory.data) healthMemory = { mtimeMs: -1, data: blankHealthStore() };
    return healthMemory.data;
  }
}

/** 当前网络槽；不同 VPN/直连互不影响 */
function currentHealth() {
  const store = readHealthStore();
  const key = networkInfo().key;
  if (!store.networks[key]) store.networks[key] = blankHealthNetwork();
  return { store, key, data: store.networks[key] };
}

function pruneHealthNetwork(data) {
  const cutoff = Date.now() - HEALTH_KEEP_MS;
  for (const [host, e] of Object.entries(data.hosts || {})) {
    const last = Math.max(Number(e && e.lastOkAt) || 0, Number(e && e.lastFailAt) || 0);
    if (!last || last < cutoff) delete data.hosts[host];
  }
}

function pruneHealthStore(store) {
  for (const data of Object.values(store.networks || {})) pruneHealthNetwork(data);
  const entries = Object.entries(store.networks || {})
    .filter(([, data]) => data && Object.keys(data.hosts || {}).length)
    .sort((a, b) => Number(b[1].updatedAt) - Number(a[1].updatedAt))
    .slice(0, 6);
  store.networks = Object.fromEntries(entries);
}

function writeHealth() {
  healthWriteTimer = null;
  const store = healthMemory.data || blankHealthStore();
  pruneHealthStore(store);
  store.version = 2;
  store.updatedAt = Date.now();
  try {
    ensureDirs();
    // 异步写：健康度每条下载都可能刷一次，同步写会打断正在跑的分块
    Promise.resolve(healthWriter.write(store)).then(() => {
      try { healthMemory.mtimeMs = fs.statSync(HEALTH_FILE).mtimeMs; } catch { /* ignore */ }
    }).catch(() => { /* 健康记录写不进去不影响下载 */ });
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
  // 测试桩/本地服务的伪主机（a、b、fake）不写真实缓存，避免污染用户网络槽
  if (!h || !h.includes('.') || elapsed <= 0) return;
  const { store, key, data } = currentHealth();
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
  data.updatedAt = Date.now();
  store.networks[key] = data;
  runtimeFailed.delete(`${key}:${h}`);
  scheduleHealthWrite();
}

function recordFailure(host, reason) {
  const h = String(host || '');
  if (!h || !h.includes('.')) return;
  const { store, key, data } = currentHealth();
  const e = data.hosts[h] || {};
  e.failCount = (Number(e.failCount) || 0) + 1;
  e.failStreak = (Number(e.failStreak) || 0) + 1;
  e.lastFailAt = Date.now();
  e.lastError = String(reason || 'fail').replace(/\s+/g, ' ').slice(0, 120);
  data.hosts[h] = e;
  data.updatedAt = Date.now();
  store.networks[key] = data;
  scheduleHealthWrite();
}

function isHealthBad(host) {
  const e = currentHealth().data.hosts[String(host || '')];
  if (!e || !e.failStreak || !e.lastFailAt) return false;
  return Number(e.failStreak) >= 2 && Date.now() - Number(e.lastFailAt) < HEALTH_FAIL_COOLDOWN;
}

/** 真实下载长期明显偏慢（<1Mbps，至少 3 次成功样本）的节点，下次也先排后面 */
function isHealthSlow(host) {
  const e = currentHealth().data.hosts[String(host || '')];
  if (!e || Number(e.okCount) < 3 || !Number(e.avgBps)) return false;
  if (Number(e.avgBps) >= 128 * 1024) return false;
  return Date.now() - Number(e.lastOkAt || 0) < HEALTH_KEEP_MS;
}

/** 给 /api/cdn/nodes 和诊断用的精简健康快照，不返回 error 正文 */
function healthSnapshot(hosts) {
  const data = currentHealth().data;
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

/** 排序缓存按网络指纹分槽：UU 下和直连下各保留一份，切网时不用重测 */
function emptyRankingStore() {
  return { version: 2, networks: {} };
}

function normalizeRankingStore(j) {
  if (j && j.version === 2 && j.networks && typeof j.networks === 'object') {
    return { version: 2, networks: j.networks };
  }
  // 兼容 beta.2 的单网络格式；更早没有 network 字段的旧缓存直接丢弃。
  if (j && Array.isArray(j.servers) && j.testedAt && j.network && j.network.key) {
    return { version: 2, networks: { [j.network.key]: j } };
  }
  return emptyRankingStore();
}

function readRankingStore() {
  try {
    return normalizeRankingStore(JSON.parse(fs.readFileSync(RANK_FILE, 'utf8')));
  } catch {
    return emptyRankingStore();
  }
}

/** loadCached 给启动/API 用：只返回当前网络的排序 */
function readRankingFile() {
  const entry = readRankingStore().networks[networkInfo().key];
  return entry && Number(entry.probeVersion) >= RANK_PROBE_VERSION && Array.isArray(entry.servers) && entry.testedAt ? entry : null;
}

function pruneRankingStore(store) {
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  const entries = Object.entries(store.networks || {});
  const kept = entries
    .filter(([, e]) => e && Number(e.testedAt) > cutoff)
    .sort((a, b) => Number(b[1].testedAt) - Number(a[1].testedAt))
    .slice(0, 6);
  store.networks = Object.fromEntries(kept);
}

function writeRankingFile(data) {
  if (!data || !data.network || !data.network.key) return;
  try {
    ensureDirs();
    const store = readRankingStore();
    store.networks[data.network.key] = data;
    pruneRankingStore(store);
    Promise.resolve(rankWriter.write(store)).catch(() => { /* 写不进去也不影响本次运行 */ });
  } catch { /* 写不进去也不影响本次运行 */ }
}

/** 运行时把某台节点判定为失败（5 分钟内排到最后）；同样按网络隔离 */
function markFailed(host, reason) {
  if (!host) return;
  runtimeFailed.set(runtimeFailedKey(host), Date.now());
  recordFailure(host, reason);
}

function isRuntimeFailed(host) {
  const key = runtimeFailedKey(host);
  const t = runtimeFailed.get(key);
  if (!t) return false;
  if (Date.now() - t > FAIL_COOLDOWN) {
    runtimeFailed.delete(key);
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
/** 日志里只留出口 IP 的前缀：诊断包会被用户发出去，末段没有排查价值却够定位到个人 */
function maskIp(ip) {
  const v = String(ip || '').trim();
  if (!v) return '';
  if (v.includes(':')) {
    const parts = v.split(':').filter(Boolean);
    return parts.length > 2 ? `${parts.slice(0, 2).join(':')}::x` : 'x';
  }
  const p = v.split('.');
  return p.length === 4 ? `${p[0]}.${p[1]}.${p[2]}.x` : 'x';
}

async function testRanking(client, { onLog = () => {}, onProgress = null, countryCode = null } = {}) {
  const detected = await detectGeo().catch(() => ({}));
  const resolved = countryCode ? String(countryCode).toUpperCase() : '';
  // geo 只带排序真正用到的国家码 + 来源，客户端拿到的 JSON 里不再有一堆没人读的字段；
  // ISP / 出口 IP 只写进日志，排查「测速走了哪条出口」时还查得到。
  const geo = { countryCode: resolved || detected.countryCode || '', source: countryCode ? 'manual' : (detected.source || 'unknown') };
  const servers = await fetchServers(client);
  if (!servers.length) throw new Error('拿不到 Steam 内容服务器列表');
  const where = [geo.countryCode || '未知', detected.isp, maskIp(detected.ip)].filter(Boolean).join(' / ');
  onLog(`节点测速：${servers.length} 台，客户端地区 ${where}`);
  const probes = await probeAll(servers, { onProgress, withProxy: true });
  const ranked = rankResults(probes, geo.countryCode);
  const okCount = ranked.filter((s) => s.ok).length;
  const directOk = ranked.filter((s) => s.direct && s.direct.ok).length;
  const proxyOk = ranked.filter((s) => s.proxy && s.proxy.ok).length;
  const network = networkInfo();
  onLog(`节点测速完成：${okCount}/${ranked.length} 可用（直连 ${directOk}，代理 ${proxyOk}），网络 ${network.label}，最快 ${ranked.find((s) => s.ok) ? `${ranked.find((s) => s.ok).host} ${ranked.find((s) => s.ok).latencyMs}ms` : '无'}`);
  const data = { testedAt: Date.now(), probeVersion: RANK_PROBE_VERSION, geo, network, servers: ranked };
  writeRankingFile(data);
  memory = { at: Date.now(), geo: data.geo, servers: data.servers, testedAt: data.testedAt, network };
  return data;
}

/**
 * 拿排序结果：内存 → 当前网络的磁盘槽（24h 内）→ 现测。
 * 每个网络各存一份，UU/代理切换时优先复用直连槽，避免刚好在切网时重新测速。
 */
async function getRanking(client, { force = false, onLog = () => {} } = {}) {
  if (force) return testRanking(client, { onLog });
  const current = networkInfo();
  if (memory && Date.now() - memory.at < MEM_TTL
      && memory.network && memory.network.key === current.key) {
    return memory;
  }
  const disk = readRankingStore().networks[current.key];
  if (disk && Number(disk.probeVersion) >= RANK_PROBE_VERSION && Array.isArray(disk.servers) && isFresh(disk, DISK_TTL)) {
    memory = { at: Date.now(), geo: disk.geo || {}, servers: disk.servers, testedAt: disk.testedAt, network: disk.network || current };
    return memory;
  }
  onLog(`没有当前网络（${current.label}）的可用测速缓存，重新测速 CDN 节点`);
  return testRanking(client, { onLog });
}

/** 按一份排序结果重排「当前真实 server 对象」，运行时/跨进程失败节点挪到最后 */
function orderServers(servers, ranking) {
  const order = new Map(((ranking && ranking.servers) || []).map((s, i) => [s.host, i]));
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

/**
 * 给下载层用：返回「已登录 client 现取的真实 server 对象」，按排序结果重排。
 * 用现取对象而不是磁盘里的副本，是为了保留 steam-user 需要的字段（vhost/type/cell 等）。
 */
async function getOrderedServers(client, { onLog = () => {} } = {}) {
  const ranking = await getRanking(client, { onLog });
  const servers = await fetchServers(client);
  return orderServers(servers, ranking);
}

/**
 * 网络切换时用：只读当前网络的磁盘排序，不测速；仍需要向 client 取一次真实 server 对象。
 * 没有缓存时返回空数组，由调用方沿用原顺序。
 */
async function getCachedOrderedServers(client) {
  const entry = readRankingStore().networks[networkInfo().key];
  if (!entry || Number(entry.probeVersion) < RANK_PROBE_VERSION || !isFresh(entry, DISK_TTL)) return [];
  const servers = await fetchServers(client);
  return orderServers(servers, entry);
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

  /** 换网络后按新排序重排；已经失败的节点也清掉，给新线路一次机会 */
  reorder(servers) {
    if (!Array.isArray(servers) || !servers.length) return;
    this.servers = servers.slice();
    this.failed.clear();
    this.cursor = 0;
  }

  reset() {
    this.failed.clear();
  }
}

module.exports = {
  APP_ID,
  classifyHost, tierOf, rankResults, testRanking, getOrderedServers,
  getCachedOrderedServers,
  loadCached: readRankingFile, releaseIdleSockets,
  networkInfo, matchesCurrentNetwork, healthSnapshot, maskIp,
  recordSuccess,
  isRuntimeFailed,
  ServerPicker,
};
