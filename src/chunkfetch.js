// @ts-check
'use strict';
/**
 * 分块取数：替换 steam-user 的 `client.downloadChunk`。
 *
 * 为什么不用它自带的：`CDNClient.downloadChunk` 走内部 `download()`，那里
 *   1) `res.setEncoding('binary')` 把每个 TCP 包先转成 latin1 字符串，再 `Buffer.from` 转回 Buffer；
 *   2) 每个数据包都 `Buffer.concat([dataBuffer, chunk])` 一次 —— 1 MB 的分块按 64 KB 收就是 16 次
 *      全量拷贝，越接近收尾越贵（O(n²)）。
 * 本机 16 MB 内容实测：这套收包方式烧 6757 ms CPU，直接往预分配 Buffer 里拷只要 146 ms（46 倍）。
 * 真机上的表现就是「下一个大文件 = 一个大核满载、界面切页等半天」。
 *
 * 这里自己发请求：预分配 Buffer 直接拷、`Accept-Encoding: identity`、没有任何逐包回调。
 * 解密 / 解压 / sha1 默认整条链都在解码线程里（见 src/decodepool.js），主线程只收包与落盘；
 * 线程起不来才退回本线程解，此时主线程占用仍比原实现低一个数量级。
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');
const CdnCompression = require('steam-user/components/cdn_compression');
const { warnOnce } = require('./warn');
const vzip = require('./vzip');
const vzstd = require('./vzstd');
const { withFamily } = require('./netpref');
const netagent = require('./netagent');
// TLS 套件偏好放在 ciphers.js：主线程收包与解码线程收包必须用同一份
const ciphers = require('./ciphers');
const { decryptChunk } = require('./steamdecrypt');
const CIPHER_PREF = ciphers.CIPHER_PREF;
const diag = require('./diag');
const os = require('os');
const clock = require('./clock');
const freeze = require('./freeze');
// 窗口级 CPU 账单：按线程分栏统计，且只在窗口边界打点（逐块打点会被并发重复计数）
const { cpuMark, cpuSince } = require('./threadstat');

/**
 * 连接复用：每个分块都新建 TLS 连接的话，每次握手（ECDHE + 证书校验）在手机上
 * 要几十毫秒 CPU —— 1 MB 一块就是几十 ms/MB，正好是诊断包里「每 MB 还有八十多毫秒」
 * 里最大的一块。Node 18 的默认 agent 不开 keep-alive，所以必须显式给。
 *
 * 另外 keep-alive 还顺带省掉每次握手的 RTT：香港节点单程 40 ms 上下，
 * 每块一个握手就是「每 MB 多等 80 ms」，下载速度也被它拖住。
 */
const keepAliveHttp = new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 8, maxFreeSockets: 8 });
const keepAliveHttps = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 8, maxFreeSockets: 8 });
// 空闲太久的连接对端可能已经关了，先用掉最近的（LIFO），别去碰躺了半分钟的老连接
for (const a of [keepAliveHttp, keepAliveHttps]) /** @type {any} */ (a).scheduling = 'lifo';

const IDLE_TIMEOUT_MS = 10 * 1000;
const KEY_TTL_MS = 10 * 60 * 1000;

// ---- depot 密钥 ----
// steam-user 自己也会缓存（磁盘文件，14 天），但每次调用都要异步读一次盘 + 解析；
// 下载一个大文件要按块调上千次，这里在内存里再存一层。
const keyCache = new Map();

async function depotKey(client, appID, depotID) {
  const id = `${appID}:${depotID}`;
  const hit = keyCache.get(id);
  if (hit && Date.now() - hit.at < KEY_TTL_MS) return hit.key;
  const r = await client.getDepotDecryptionKey(appID, depotID);
  if (!r || !r.key) throw new Error('拿不到 depot 解密密钥');
  keyCache.set(id, { key: r.key, at: Date.now() });
  return r.key;
}

function clearKeyCache() {
  keyCache.clear();
}

// ---- 解压 ----
// VZstd 与 VZip 各自的实现分在 ./vzstd 与 ./vzip：两个模块都只依赖自己需要的 wasm，
// 解码线程可以单独 require，不用连带把 steam-user 的下载栈拉起来。
async function unzip(data, opts) {
  if (vzstd.isVzstd(data)) {
    try {
      const out = await vzstd.unzipVzstd(data);
      fmtStats.vzstd++;
      return out;
    } catch (e) {
      // 复用的解码器/容器解析出问题就退回 steam-user 的实现，别让一块数据卡死整个下载
      if (/解压长度异常/.test(e.message)) throw e;
    }
  }
  if (data.length >= 4 && data.toString('latin1', 0, 3) === 'VZa') {
    try {
      // 线程池优先（不占主线程、能分摊到别的核）；池子坏了会自己退回同步解。
      // 整条链已经在池子里解过的情况（noPool）就不再绕回去。
      const out = opts && opts.noPool ? vzip.unzipVzip(data) : await vzip.unzipVzipAsync(data);
      fmtStats.vzip++;
      return out;
    } catch (e) {
      if (/解压长度异常|长度不符/.test(e.message)) throw e;
    }
  }
  // 兜底：ZIP 分块，以及上面两条自建路径解析不了的情况
  const out = await CdnCompression.unzip(data);
  fmtStats.other++;
  return Buffer.isBuffer(out) ? out : Buffer.from(out);
}

/**
 * 把底层断连错误统一成 steam-user 的文案：上层的「连接失效原地重连」判定
 * 认的是 'socket hang up' / ECONNRESET 这些词，认错就会把一个好节点判死。
 */
function normalizeNetError(e) {
  const code = String((e && e.code) || '');
  const msg = String((e && e.message) || e || '');
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED' || msg === 'aborted') {
    const err = new Error('socket hang up');
    err.code = 'ECONNRESET';
    return err;
  }
  return e;
}

// ---- 收包缓冲池 ----
/**
 * 收包缓冲复用：真机上每块 1 MB，下载 12 MB/s 就是每秒 12 次 1 MB 分配。
 *
 * 为什么要复用：V8 把 Buffer 记在「外部内存」上，外部内存每涨一截就可能触发一次标记，
 * 而标记是**并发**跑的 —— 诊断包里那 4 条 v8 平台线程整齐地各占 8~10%，
 * 就是并发标记的特征；GC 停顿本身只有 0.1 s/10 s，看着「GC 不忙」，CPU 却实实在在被吃掉。
 * 复用缓冲把分配速率降下来，标记频率跟着降。
 *
 * 只回收「我们自己分配、且已经被拷走」的缓冲：postMessage 是同步拷贝，
 * 所以线程收到数据后原缓冲立即可以再用；解码若原样返回同一个缓冲则不回收（会串数据）。
 */
// 池子要覆盖「在途 + 余量」：同时在途 4 块收包 + 4 块解码结果（都在等写盘）＝ 8 MB 常驻，
// 再留 8 MB 给周转，才能命中。
//
// 这个数改过两次，两次都是被数据打回来的：
//   - 24 MB：外部内存常年 55 MB，V8 按外部内存增量判 GC，全量 GC 51 次 / 10 s；
//   - 8 MB：外部内存降到 27 MB，但四路并发下池子被抽干，收包缓冲池命中 0/68、解码池 0/70，
//     等于每块都新分配 1 MB —— 平台线程又回到 1.2~1.6 s / 64 MB（64 MB 就是 68 次 1 MB 分配）。
// 16 MB 是这两条曲线之间的点：够 4 路周转，外部内存也只有 30 MB 出头。
const recvPool = { list: [], bytes: 0, cap: 16 * 1024 * 1024, hits: 0, misses: 0, saved: 0 };
const RECV_POOL_MAX = 8 * 1024 * 1024;   // 单块上限：再大就别留着占内存
// 单个分块响应体的硬上限：正常 Steam 分块约 1 MB，64 MB 足够容纳异常大块，
// 同时挡住畸形/恶意 Content-Length 或无限流导致的内存暴涨。
const MAX_CHUNK_BYTES = 64 * 1024 * 1024;

const RECV_ALIGN = 64 * 1024;            // 容量按 64 KB 对齐，块长略有出入也能复用同一块
const RECV_SLACK = 512 * 1024;           // 用不完的余量：大块降级给小块用，别浪费

function takeRecvBuf(size) {
  const n = Number(size) || 0;
  if (!Number.isFinite(n) || n > MAX_CHUNK_BYTES) {
    throw new RangeError(`分块接收缓冲过大：${size}`);
  }
  if (n > 0) {
    const want = Math.ceil(n / RECV_ALIGN) * RECV_ALIGN;
    // 先找同容量的；找不到就找「比它大、但别大太多」的最小一块，切个视图出去。
    // 早先是严格等长匹配，结果压过 Steam 的分块长度根本对不同（CDN 每块压缩率不同，
    // content-length 每条都不一样），命中率长期 0/68 —— 池子等于没有。
    let best = -1;
    for (let i = 0; i < recvPool.list.length; i += 1) {
      const b = recvPool.list[i];
      if (b.length === want) { best = i; break; }
      if (b.length >= n && b.length <= want + RECV_SLACK
        && (best < 0 || b.length < recvPool.list[best].length)) best = i;
    }
    if (best >= 0) {
      const b = recvPool.list[best];
      recvPool.list.splice(best, 1);
      recvPool.bytes -= b.length;
      recvPool.hits += 1;
      recvPool.saved += n;
      return b.length === n ? b : b.subarray(0, n);
    }
    recvPool.misses += 1;
    return Buffer.allocUnsafe(want).subarray(0, n);
  }
  recvPool.misses += 1;
  return Buffer.allocUnsafe(0);
}

function giveRecvBuf(buf) {
  if (!buf || !buf.length) return;
  let full = buf;
  // 借出去时切过视图的，还回来要还原成整块（池子按整块记长度，下次才好命中）
  if (buf.byteOffset > 0 || buf.byteLength !== buf.buffer.byteLength) {
    try { full = Buffer.from(buf.buffer, 0, buf.buffer.byteLength); } catch { return; }
  }
  if (!full.length || full.length > RECV_POOL_MAX) return;
  if (recvPool.bytes + full.length > recvPool.cap) return;
  recvPool.list.push(full);
  recvPool.bytes += full.length;
}

// ---- 解压输出缓冲池 ----
/**
 * 解码结果的 1 MB 缓冲也复用起来。
 *
 * 之前每块都是新分配：主线程持有 → 写盘 → 释放，30 MB/s 就是每秒三十次 1 MB 的
 * 「外部内存」增长与释放。V8 看外部内存涨得快就频繁触发全量 GC，
 * 诊断包里 4 条平台线程各占 7~11%、合计吃掉 Node CPU 的四成多，根子就在这里。
 * 现在按块长分桶复用，缓冲被送到解码线程写完再还回来，整个过程不再新分配。
 */
const decPool = { list: new Map(), bytes: 0, cap: 16 * 1024 * 1024, hits: 0, misses: 0 };
let decSizeHint = 0;      // 上一块解出来的长度，作为下一块的块长提示（Steam 分块几乎等长）
/** 已经借出去的缓冲：只有这些才允许还池，避免把调用方自己 new 的 Buffer 收进来 */
const pooledBufs = new WeakSet();

function takeDecBuf() {
  if (decSizeHint > 0) {
    const arr = decPool.list.get(decSizeHint);
    if (arr && arr.length) {
      decPool.hits += 1;
      const buf = arr.pop();
      decPool.bytes -= buf.length;   // 借出去就不算在池子里，否则账面会一直涨
      return buf;
    }
  }
  decPool.misses += 1;
  return null;
}

function giveDecBuf(buf) {
  if (!buf || !buf.length) return;
  const n = buf.length;
  if (decPool.bytes + n > decPool.cap) return;
  const arr = decPool.list.get(n) || [];
  arr.push(buf);
  decPool.list.set(n, arr);
  decPool.bytes += n;
}

/** 写盘完成后调用：把借出去的解码缓冲还池（没借过就什么都不做） */
function releaseDecoded(buf) {
  if (!buf || !pooledBufs.has(buf)) return;
  pooledBufs.delete(buf);
  giveDecBuf(buf);
}

// 主线程收包明细：拷进预分配缓冲花多少、线程收发花多少。
// 主线程剩的那几十毫秒一直没人认领，只能按「拷贝 / 收发 / 解密 / 解压」逐项量出来。
const mstats = require('./mstats');
const aesbench = require('./aesbench');
const recvStats = { events: 0 };

// ---- 收包 ----
/**
 * 取一个分块的密文。只做网络 I/O，不做解密解压。
 * 错误信息尽量与 steam-user 保持一致（'Request timed out' / 'HTTP xxx' / 'socket hang up'），
 * 这样上层的「连接失效原地重连」判定不用改。
 */
/**
 * 直连取证：每个节点只报一次「实际连到了哪个 IP」。
 *
 * 光看代码只能证明「我们调的是 https.request(server.Host)」，证明不了运行时真的没被中转
 * （代理回落、DNS 劫持、系统级 VPN 都会改变实际对端）。这里直接读 socket 的两端地址：
 *   - 远端地址是本机/局域网 → 说明这一块是被本机代理或局域网中转接走的；
 *   - 远端是公网 IP 且就是 CDN 域名解析出来的地址 → 真直连。
 * IP 按既有约定打码（只留网段），不把完整地址写进诊断包。
 */
const DIRECT_PROBE_MAX = 8;
const directProbed = new Set();

function maskAddr(ip) {
  const v = String(ip || '');
  if (!v) return '?';
  if (v.includes(':')) {
    const parts = v.split(':').filter(Boolean);
    return parts.slice(0, 2).join(':') + '::…';
  }
  const p = v.split('.');
  return p.length === 4 ? `${p[0]}.${p[1]}.x.x` : v;
}

/**
 * 本地地址落在哪块网卡上。
 * 判「应用层直连」只看对端就够了，但手机挂加速器时对端是公网 CDN、出口却是 tun0：
 * 这时「直连」只在应用层成立，链路其实被系统级 VPN 接走了。把网卡名一起打出来，省得误判。
 */
function localIface(addr, ifaces) {
  const a = String(addr || '');
  if (!a) return '';
  try {
    const map = ifaces || os.networkInterfaces();
    for (const [name, list] of Object.entries(map || {})) {
      for (const it of list || []) {
        if (it && it.address === a) return name;
      }
    }
  } catch { /* 拿不到就算了 */ }
  return '';
}

/** 隧道网卡：tun/ppp/ipsec 这类就是 VPN 或加速器 */
function isTunnelIface(name) {
  return /^(tun|tap|ppp|ipsec|wg|utun|clat|vpn)/i.test(String(name || ''));
}

/** 拼一行直连取证文案（纯函数，便于测试） */
function directLine(host, vhost, socket, tlsPort, ifName) {
  if (!host || !socket) return '';
  const remote = socket.remoteAddress || '';
  const local = socket.localAddress || '';
  const viaLocal = netagent.isLocalHost(remote);
  const proxyOn = !!netagent.currentProxy();
  const iface = ifName === undefined ? localIface(local) : String(ifName || '');
  const tunnel = isTunnelIface(iface);
  let verdict;
  if (viaLocal) {
    verdict = '对端是本机/局域网地址 → 这一块经本机代理中转，不是直连！';
  } else if (tunnel) {
    verdict = `对端是公网 CDN，但出口是 ${iface}（VPN/加速器隧道）→ 应用层直连，链路仍被系统接管`;
  } else {
    verdict = '对端是公网地址 → 直连 CDN，未经本机代理';
  }
  // 协商结果比什么都重要：如果这台设备上 OpenSSL 判定没有 AES 硬件指令，
  // 它会优先选 ChaCha20-Poly1305 —— 那我们测 AES 基准就测错了对象。
  let tls = '';
  try {
    const c = typeof socket.getCipher === 'function' ? socket.getCipher() : null;
    const p = typeof socket.getProtocol === 'function' ? socket.getProtocol() : '';
    if (c && c.name) tls = `｜TLS ${p || c.version || '?'} / ${c.name}`;
  } catch { /* 拿不到就不打 */ }
  return `  CDN 直连：${host}${vhost && vhost !== host ? `（vhost ${vhost}）` : ''}`
    + ` → ${maskAddr(remote)}:${socket.remotePort || tlsPort}${tls}`
    + `（本机出口 ${maskAddr(local)}${iface ? `（${iface}）` : ''}；`
    + verdict
    + `；应用代理${proxyOn ? '已配置（该块仍直连成功）' : '未配置'}）`;
}

function noteDirect(host, vhost, socket, tlsPort) {
  const key = String(host || '');
  if (!key || directProbed.has(key)) return;
  // 关着的时候连「已报过」都不记：用户在下载中途开诊断模式，还能补上这一条
  if (!diag.verbose() || directProbed.size >= DIRECT_PROBE_MAX) return;
  directProbed.add(key);
  const line = directLine(host, vhost, socket, tlsPort);
  try { if (line) console.log(line); } catch { /* 日志失败不影响下载 */ }
}

function fetchEncrypted({ depotID, sha, server, token = '', idleTimeoutMs = IDLE_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const secure = server.https_support === 'mandatory';
    const host = server.Host;
    const vhost = server.vhost || host;
    // 真实 Steam 节点没有 Port 字段；留这个口子只为离线测试能指到本地端口
    const port = Number(server.Port) || (secure ? 443 : 80);
    const mod = secure ? https : http;
    const path = `/depot/${depotID}/chunk/${sha}${token || ''}`;
    let settled = false;
    let timer = null;
    let out = null; // 收包缓冲：一旦分配，统一由 done 在失败路径归还、成功路径转交调用方
    const done = (err, buf) => {
      if (settled) return;
      settled = true;
      if (timer) { clearInterval(timer); timer = null; }
      if (err) {
        if (out) { giveRecvBuf(out); out = null; }
        reject(err);
      } else {
        out = null;
        resolve(buf);
      }
    };
    let req = null;
    // 每块 1 MB、TLS 记录 16 KB，data 事件能到 60~70 次；每次都 clearTimeout+setTimeout
    // 等于一块要重排几十次定时器。改成「上次活动时间 + 一个秒级巡检」：
    // 定时器只按 1 s 重复触发，绝大多数触发只看一眼时间戳就返回。
    let lastAct = Date.now();
    const arm = () => {
      lastAct = Date.now();
      if (timer || settled) return;
      timer = setInterval(() => {
        if (settled) { clearInterval(timer); timer = null; return; }
        if (Date.now() - lastAct < idleTimeoutMs) return;
        clearInterval(timer); timer = null;
        done(new Error('Request timed out'));
        try { if (req) req.destroy(); } catch { /* ignore */ }
      }, 1000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    };
    try {
      // family 见 netpref.js：安卓 VPN/加速器里 IPv6 常被黑洞，
      // 表现为 TLS 握手阶段被断开（不是 CDN 的问题）。
      req = mod.request(withFamily({
        hostname: host,
        port,
        path,
        method: 'GET',
        agent: secure ? keepAliveHttps : keepAliveHttp,
        // 读水位见 readRecvHwm()：每次读都会按这个大小分配缓冲，抬大反而更贵
        highWaterMark: readRecvHwm(),
        // 优先 ChaCha20-Poly1305：这台设备上 OpenSSL 的 AES 没走硬件指令（见 CIPHER_PREF 注释）
        ciphers: CIPHER_PREF,
        headers: {
          Host: vhost,
          Accept: 'text/html,*/*;q=0.9',
          // 必须 identity：gzip 会让服务端再压一遍，白白多一次 CPU
          'Accept-Encoding': 'identity',
          'Accept-Charset': 'ISO-8859-1,utf-8,*;q=0.7',
          'User-Agent': 'Valve/Steam HTTP Client 1.0',
        },
      }), (res) => {
        if (res.statusCode !== 200) {
          res.on('error', () => { /* 已按状态码失败，忽略后续断流错误 */ });
          done(new Error('HTTP ' + res.statusCode));
          res.resume();
          return;
        }
        res.on('error', (e) => done(normalizeNetError(e)));
        noteDirect(host, vhost, res.socket, port);
        const gz = String(res.headers['content-encoding'] || '').toLowerCase() === 'gzip';
        const gunzip = gz ? zlib.createGunzip() : null;
        const stream = gunzip ? res.pipe(gunzip) : res;
        let len = 0;
        if (!gz) {
          const rawLen = String(res.headers['content-length'] || '').trim();
          if (rawLen) {
            if (!/^\d+$/.test(rawLen)) {
              done(new Error('分块 Content-Length 非法：' + rawLen));
              try { res.destroy(); } catch { /* ignore */ }
              return;
            }
            len = Number(rawLen);
            if (!Number.isSafeInteger(len) || len > MAX_CHUNK_BYTES) {
              done(new Error(`分块响应过大（Content-Length=${rawLen}，上限 ${MAX_CHUNK_BYTES}）`));
              // 直接断开，别让畸形响应继续占着连接吐数据
              try { res.destroy(); } catch { /* ignore */ }
              return;
            }
          }
        }
        // 绝大多数节点都给 content-length：小块直接预分配，边收边拷，不再有任何拼接；
        // 超过缓冲池上限的大块不预分配，走 parts 累积（仍受 MAX_CHUNK_BYTES 约束）。
        out = len > 0 && len <= RECV_POOL_MAX ? takeRecvBuf(len) : null;
        let off = 0;
        let parts = null;
        arm();
        stream.on('data', (c) => {
          arm();
          try {
            const tIn = mstats.mark();
            let buf = c;
            if (typeof c === 'string') buf = Buffer.from(c, 'binary'); // 正常不会走到：没有 setEncoding
            if (off + buf.length > MAX_CHUNK_BYTES) {
              done(new Error(`分块响应过大（超过 ${MAX_CHUNK_BYTES} 字节）`));
              try { if (gz) { gunzip.destroy(); res.destroy(); } else res.destroy(); } catch { /* ignore */ }
              return;
            }
            if (out && off + buf.length <= out.length) {
              buf.copy(out, off);
              off += buf.length;
              if (tIn) { mstats.add('recvCopy', tIn); recvStats.events += 1; }
              return;
            }
            if (out) {
              // content-length 与实测不符（少数节点会这么干）：扩一次，别直接失败
              const next = Buffer.allocUnsafe(off + buf.length);
              out.copy(next, 0, 0, off);
              buf.copy(next, off);
              giveRecvBuf(out);
              out = next;
              off += buf.length;
              return;
            }
            if (!parts) parts = [];
            parts.push(buf);
            off += buf.length;
          } catch (e) {
            done(e);
            try { if (gz) { gunzip.destroy(); res.destroy(); } else res.destroy(); } catch { /* ignore */ }
          }
        });
        stream.on('error', (e) => {
          done(normalizeNetError(e));
          if (gz) { try { res.destroy(); } catch { /* ignore */ } }
        });
        // gzip 链路下 res 先结束是正常的，但只要底层响应未完整收完（对端断流/被销毁）就必须失败，
        // 否则 gunzip 可能永远等不到结束，调用方挂死。
        res.on('close', () => {
          if (!res.complete) {
            done(new Error('socket hang up'));
            if (gz) { try { gunzip.destroy(); } catch { /* ignore */ } }
          }
        });
        stream.on('end', () => {
          if (out) {
            if (off !== out.length) {
              done(new Error(`分块长度不符：期望 ${out.length}，实收 ${off}`));
              return;
            }
            done(null, out);
            return;
          }
          done(null, Buffer.concat(parts || [], off));
        });
      });
    } catch (e) {
      done(e);
      return;
    }
    req.on('error', (e) => done(normalizeNetError(e)));
    req.end();
    arm();
  });
}

// ---- 取回并解好一块 ----
const hr = () => Number(process.hrtime.bigint()) / 1e6;

/**
 * 默认解码：AES 解密 → 解压 → sha1 校验（与 steam-user 的 downloadChunk 等效）。
 * `timing` 由调用方传入，用来把三段各自的耗时分开记账（哪个阶段贵一眼能看出来）。
 */
async function defaultDecode(enc, key, sha, timing, reuseBuf, transferIn, writeTo) {
  const t = timing || {};
  const wantSha = /^[0-9a-f]{40}$/.test(sha) ? sha : '';

  // 首选：整条链（解密 → 解压 → sha1）交给解码线程，主线程只剩收包与落盘。
  // 这一步决定了「一个大核会不会被钉满」—— 见 src/decodepool.js 顶部说明。
  const pool = require('./decodepool');
  if (pool.available()) {
    try {
      // transferIn：只有「这块密文归调用方独占」时才转移（正常取块就是这种情况），
      // 否则结构化克隆那 1 MB 会把新生代扫个不停。
      // 线程写盘这条路不用主线程的解码池（明文根本不过主线程），借出去的那块还回去
      const outBuf = writeTo ? null : (reuseBuf || null);
      if (writeTo && reuseBuf) releaseDecoded(reuseBuf);
      const r = await pool.decodeChunk(enc, key, wantSha, outBuf, !!transferIn, writeTo || null);
      if (r.written) {
        // 线程解完直接写盘了：主线程这边一块明文都没经手（也就没有那 1 MB 的外部内存分配）
        if (r.recycle) giveRecvBuf(r.recycle);
        const ms = r.ms || {};
        t.offMain = (t.offMain || 0) + (Number(ms.total) || 0);
        t.ipc = (t.ipc || 0) + (Number(r.mainMs) || 0);
        // 解码线程的分项（解密/解压/sha1）一并累计：只记 total 时，哪一段贵只能靠猜
        t.wAes = (t.wAes || 0) + (Number(ms.aes) || 0);
        t.wUnzip = (t.wUnzip || 0) + (Number(ms.unzip) || 0);
        t.wSha = (t.wSha || 0) + (Number(ms.sha) || 0);
        t.threadWrite = (t.threadWrite || 0) + 1;
        if (r.kind === 'vzstd') fmtStats.vzstd++;
        else if (r.kind === 'vzip') fmtStats.vzip++;
        decSizeHint = r.len;
        return { written: r.written, len: r.len };
      }
      // 线程把密文那块的副本还回来了：立刻回池。以前只在 fetchAndDecodeInner 里
      // 还 enc 本身，走线程时那块早就不是原来那块了，池子永远是空的（命中 0/68）。
      if (r.recycle && r.recycle !== r.out && r.recycle !== r.plain) giveRecvBuf(r.recycle);
      // 这些 CPU 不在主线程，但发热照样算在账上（限速按 offMain 扣）
      const ms = r.ms || {};
      t.offMain = (t.offMain || 0) + (Number(ms.total) || 0);
      // 主线程上确实做过的事：结构化克隆的收发拷贝（几百微秒级）
      t.ipc = (t.ipc || 0) + (Number(r.mainMs) || 0);
      t.wAes = (t.wAes || 0) + (Number(ms.aes) || 0);
      t.wUnzip = (t.wUnzip || 0) + (Number(ms.unzip) || 0);
      t.wSha = (t.wSha || 0) + (Number(ms.sha) || 0);
      if (r.out) {
        // VZip / VZstd：线程里已解到最终明文并算过 sha1，这里只比对。
        // 格式计数必须在主线程这里加：线程里解完的块不会再走 unzip()，
        // 那边加不到，日志就会显示「VZstd 0 / VZip 0 / 其它 0」，看着像全没生效。
        if (r.kind === 'vzstd') fmtStats.vzstd++;
        else if (r.kind === 'vzip') fmtStats.vzip++;
        if (wantSha && r.sha1 !== wantSha) {
          const e = new Error(`分块 hash 不一致：${wantSha.slice(0, 10)}…（得到 ${String(r.sha1).slice(0, 10)}…）`);
          e.badChunk = true;
          throw e;
        }
        // 记下块长（下一块照这个长度要复用缓冲），并登记「这块是借来的」，
        // 写盘完成后由 releaseDecoded() 还池
        decSizeHint = r.out.length;
        // 不管这块是不是复用来的，都把「我们自己的解码输出」登记为可回收：
        // 只登记复用来的话，池子第一次是空的、第一块永远不进池，之后永远是空的（命中率 0）。
        pooledBufs.add(r.out);
        return r.out;
      }
      // 只剩 ZIP 这类容器：解密在线程里做完了，主线程解容器（本来只要 1 ms/MB 量级），
      // 解完再按 plaintext 算 sha1 —— 线程里拿到的是压缩数据，那边算的校验和没法用。
      const t2 = hr();
      const out2 = await unzip(r.plain, { noPool: true });
      t.zstd = (t.zstd || 0) + (hr() - t2);
      if (wantSha) {
        const got = crypto.createHash('sha1').update(out2).digest('hex');
        if (got !== wantSha) {
          const e = new Error(`分块 hash 不一致：${wantSha.slice(0, 10)}…（得到 ${got.slice(0, 10)}…）`);
          e.badChunk = true;
          throw e;
        }
      }
      decSizeHint = out2.length;
      pooledBufs.add(out2);
      return out2;
    } catch (e) {
      if (e && e.badChunk) throw e;            // 数据本身不对，换回主线程也一样
      // 已经转移进线程的块，主线程这边是 detached 的，解不了也还不了池 —— 直接放弃这块，
      // 上层会重试（重试会重新收一块）。不然下面会把一个空缓冲当密文解，报出莫名其妙的数据错。
      if (enc && enc.buffer && enc.buffer.detached) throw e;
      warnOnce('decode.pool', '解码线程处理失败，本块改在主线程解', e);
    }
  }

  const t0 = hr();
  // 解密走 ./steamdecrypt（不是 steam-crypto）：后者会让 OpenSSL 的报错从流内部冒成
  // 未捕获异常 —— 一条坏密文就能把整个 Node 进程带走。这里失败就是普通的 badChunk。
  const plain = decryptChunk(enc, key);
  const t1 = hr();
  // 走到这里说明线程没接（或刚失败）：别再把块丢回线程池绕一圈
  const out = await unzip(plain, { noPool: true });
  const t2 = hr();
  if (wantSha) {
    const got = crypto.createHash('sha1').update(out).digest('hex');
    if (got !== wantSha) {
      const e = new Error(`分块 hash 不一致：${wantSha.slice(0, 10)}…（得到 ${got.slice(0, 10)}…）`);
      e.badChunk = true;
      throw e;
    }
  }
  t.aes = (t.aes || 0) + (t1 - t0);
  t.zstd = (t.zstd || 0) + (t2 - t1);
  t.sha = (t.sha || 0) + (hr() - t2);
  // 主线程解的这条路上 enc 还在自己手里，解完就还池（结果不是它本身才还）
  if (out !== enc && out.buffer !== enc.buffer) giveRecvBuf(enc);
  return out;
}

// 测试用注入点：真机上就是下面这两个默认实现
let fetchImpl = fetchEncrypted;
let decodeImpl = defaultDecode;

// ---- 整块交给解码线程（它自己收包） ----
// 只要密文是从主线程 postMessage 过去的，每块就有 1 MB 在两条线程之间搬一次：
// 两头各新分配一块外部内存 → V8 按「外部内存压力」每块扫一次新生代，
// 平台线程因此长期有活干（beta.24/25 实测 1.1~1.5 s / 64 MB，占 Node CPU 四成）。
// 让线程自己连 CDN 收包，这条搬运就整个消失：主线程只剩「发一个请求描述、收一个凭据」。
// 收包/解密/解压/sha1/落盘全在一条线程里完成，一条 TLS 连接也只用一条线程的核。
let fetchInWorker = null;      // null = 还没读过设置
let fetchWorkerFailStreak = 0; // 连续失败次数：到阈值就整场回退主线程收包
let fetchWorkerOff = false;
let fetchWorkerNotContainer = 0; // 线程解不了的容器块数（ZIP 之类，走主线程原路径）
const wfetchStats = { chunks: 0, bytes: 0, evts: 0, copyMs: 0, writeMs: 0, firstMs: 0, spanMs: 0, rust: 0, node: 0 };
const FETCH_WORKER_MAX_FAILS = 3;

let recvHwm = null;
/**
 * 收包读水位（字节）。默认 64 KB —— 这个值不是越大越好：
 * Node 的 TCP/TLS 读路径**每读一次就按水位大小分配一块缓冲**，而 TLS 记录只有约 18 KB，
 * 一次读回来基本就是一条记录。水位抬到 1 MB 时，每 18 KB 数据都要走一次 1 MB 的分配，
 * 64 MB 下载就是 3600 多次大块分配（页错误 + 内存抖动），实测反而更贵（beta.29 抬到 1 MB 后
 * 账从 68.6 涨到 76.7 ms/MB）。所以默认回到 64 KB，允许 settings.json 里调。
 */
function readRecvHwm() {
  if (recvHwm !== null) return recvHwm;
  try {
    const { config } = require('./config');
    const fs = require('fs');
    const path = require('path');
    const j = JSON.parse(fs.readFileSync(path.join(config.CACHE_DIR, 'settings.json'), 'utf8')) || {};
    const v = Number(j.recvHighWater);
    recvHwm = Number.isFinite(v) && v >= 16 * 1024 && v <= 1024 * 1024 ? Math.floor(v) : 64 * 1024;
  } catch { recvHwm = 64 * 1024; }
  return recvHwm;
}

/** settings.json 里的 fetchInWorker !== false 才算开（故障时可一键关掉） */
function readFetchInWorkerSetting() {
  if (fetchInWorker !== null) return fetchInWorker;
  try {
    const { config } = require('./config');
    const fs = require('fs');
    const path = require('path');
    const j = JSON.parse(fs.readFileSync(path.join(config.CACHE_DIR, 'settings.json'), 'utf8')) || {};
    fetchInWorker = j.fetchInWorker !== false;
  } catch { fetchInWorker = true; }
  return fetchInWorker;
}

async function pickServer(client, appID) {
  const r = await client.getContentServers(appID);
  const list = (r && r.servers) || [];
  if (!list.length) return null;
  return list[Math.floor(Math.random() * list.length)];
}



// ---- 全局在途块上限 ----
// 每个下载任务是 4 路并发，下载中心最多同时跑 3 个任务 —— 也就是最多 12 条 TLS 连接
// 在同一个 CPU 上解密。beta.14 诊断包里就出现过两个任务重叠：主线程 46%、4 条 v8 线程
// 各 11%、10 s 内 57 次全量 GC，267 MB 烧了 13.5 s Node CPU。
// 手机不是服务器：并发超过 4 路之后，多出来的只是多份缓冲和更密的 GC，吞吐并不会涨
// （CDN 单连接本来就能跑 30 MB/s 以上）。所以把「同时取几块」按全局封顶，
// 单任务照旧吃满 4 路，多任务时自动平分。
let maxInflight = 4;
let inflight = 0;
/** @type {Array<() => void>} */
const inflightWaiters = [];

function setMaxInflight(n) {
  const v = Math.floor(Number(n));
  if (Number.isFinite(v) && v >= 1) maxInflight = Math.min(8, v);
  return maxInflight;
}

async function acquireSlot() {
  if (inflight < maxInflight) { inflight += 1; return; }
  await new Promise((resolve) => { inflightWaiters.push(() => resolve(undefined)); });
  // 许可由 releaseSlot 直接移交：inflight 已经算上这一路，不能再自增，
  // 否则交接窗口里新来的 acquireSlot 会重复占用空位，实际并发超过 maxInflight。
}

function releaseSlot() {
  const next = inflightWaiters.shift();
  if (next) { next(); return; }
  inflight = Math.max(0, inflight - 1);
}

/**
 * 取一个分块并解密/解压/校验。
 * @returns {Promise<Buffer>} 解压后的内容（长度 = manifest 里的块长度）
 */
async function fetchAndDecode(client, { appID, depotID, sha, server, timeoutMs = IDLE_TIMEOUT_MS, writeTo }) {
  await acquireSlot();
  try {
    return await fetchAndDecodeInner(client, { appID, depotID, sha, server, timeoutMs, writeTo });
  } finally {
    releaseSlot();
  }
}

async function fetchAndDecodeInner(client, { appID, depotID, sha, server, timeoutMs = IDLE_TIMEOUT_MS, writeTo }) {
  const srv = server || await pickServer(client, appID);
  if (!srv) throw new Error('没有可用的内容服务器');
  const vhost = srv.vhost || srv.Host;
  const key = await depotKey(client, appID, depotID);
  let token = '';
  if (srv.usetokenauth == 1) {
    const r = await client.getCDNAuthToken(appID, depotID, vhost);
    token = (r && r.token) || '';
  }
  // ---- 首选：整块交给解码线程，它自己连 CDN 收包 ----
  // 只有这样，「每块 1 MB 跨线程搬运 → 两头各一次外部内存分配 → 每块一次 scavenge」
  // 这条链才会被整个掐断；主线程在这条路上只剩发一个描述、收一个凭据。
  if (writeTo && !fetchWorkerOff && readFetchInWorkerSetting()) {
    try {
      const pool = require('./decodepool');
      if (pool.available() && typeof pool.fetchChunk === 'function') {
        const secure = srv.https_support === 'mandatory';
        const host = srv.Host;
        const vhost = srv.vhost || host;
        const port = Number(srv.Port) || (secure ? 443 : 80);
        const req = { hostname: host, port, secure, path: `/depot/${depotID}/chunk/${sha}${token || ''}`, vhost, hwm: readRecvHwm() };
        // 诊断模式下第一块顺便起一条一次性线程量「单请求整块 TLS 收包」的 CPU（只跑一次、不占池子槽位）
        if (!benchAsked && !netBenchAsked && diag.verbose()) {
          netBenchAsked = true;
          try { Promise.resolve(pool.benchNet(req, timeoutMs)).catch(() => {}); } catch { /* 基准失败不影响下载 */ }
        }
        const r = await pool.fetchChunk({
          req,
          // 诊断窗口的第一块顺便让解码线程跑一次 AEAD 基准（用来分辨「慢在实现」还是「慢在频率」）
          bench: !benchAsked && diag.verbose(),
          key,
          sha,
          write: { fd: writeTo.fd, offset: Number(writeTo.offset) || 0, size: Number(writeTo.size) || 0 },
          idleTimeoutMs: timeoutMs,
        });
        fetchWorkerFailStreak = 0;
        wfetchStats.chunks += 1;
        wfetchStats.bytes += r.len || 0;
        wfetchStats.evts += (r.net && r.net.evts) || 0;
        wfetchStats.copyMs += (r.net && r.net.copyMs) || 0;
        wfetchStats.writeMs += (r.net && r.net.writeMs) || 0;
        wfetchStats.firstMs += (r.net && r.net.firstMs) || 0;
        wfetchStats.spanMs += (r.net && r.net.spanMs) || 0;
        if (r.net && r.net.engine === 'rust') wfetchStats.rust += 1;
        else wfetchStats.node += 1;
        if (r.net && r.net.bench) { wfetchStats.wbench = r.net.bench; benchAsked = true; }
        // 直连取证：socket 事实由线程带回来，这里按同一套规则拼那一行
        const f = r.net && r.net.socket;
        if (f) {
          noteDirect(host, vhost, /** @type {any} */ ({
            remoteAddress: f.remoteAddress,
            localAddress: f.localAddress,
            remotePort: f.remotePort,
            getCipher: () => ({ name: f.cipher }),
            getProtocol: () => f.protocol,
          }), port);
        }
        const ms = r.ms || {};
        // 线程里解完的块不走 unzip()，容器分布只能在这里记；不记的话「VZstd / VZip / 其它」永远是 0
        if (r.kind === 'vzstd') fmtStats.vzstd++;
        else if (r.kind === 'vzip') fmtStats.vzip++;
        // 主线程占用≈0：整条链都不在这里，只有一次 postMessage 的收发。
        // 线程侧的 aes/unzip/sha1 分项一起记账：只留 total 时 15.6 ms/MB 里的构成说不清
        noteDecode(r.len, 0, {
          offMain: Number(ms.total) || 0,
          ipc: 0,
          wAes: Number(ms.aes) || 0,
          wUnzip: Number(ms.unzip) || 0,
          wSha: Number(ms.sha) || 0,
        });
        // 限速只扣这台机器真正烧掉的 CPU：解密/解压/sha1（ms.total）+ 收包拷贝（copyMs，线程里实测）。
        //
        // 这里原本是 `ms.total + ms.net*0.15 + cost*0.02`，两个折算项都拿「含等 CDN 的墙钟」当 CPU：
        //   - ms.net 是一整块的收包墙钟（首包 86~206 ms 起），乘 0.15 只是猜拷贝成本；
        //     而真正的拷贝时间线程里已经量过（r.net.copyMs，实测 0.4 ms/MB）。
        //   - cost 是主线程 await 线程返回的往返墙钟，里面同样全是等待。
        // 链路一抖、单块卡住 10~30 s，0.15 就变成 1.5~4.5 s 的假 CPU 账，再按预算睡回去 ——
        // 诊断包里「解码占用 349 ms/s（35% 单核）却让出 19.6 s」就是这么来的：
        // 等待不烧 CPU，却要按 CPU 还债，链路越慢罚得越狠，吞吐被锁在 3.4~6.7 MB/s。
        await paceDecode(decodeCpuCost(ms));
        return { written: r.written, len: r.len };
      }
    } catch (e) {
      // 数据本身不对（长度/hash 不符）：换回主线程解也一样，直接让上层换节点重试
      if (e && e.badChunk) throw e;
      // 线程只认 VZip / VZstd：老 depot 的 ZIP 分块（或任何它解不了的容器）走主线程原路径，
      // 这不算「线程出问题」，既不记失败次数，也不必刷告警
      if (e && e.notContainer) {
        fetchWorkerNotContainer += 1;
        // 落到下面的主线程路径（它会按原来的方式解容器、落盘）
      } else {
        fetchWorkerFailStreak += 1;
        if (fetchWorkerFailStreak >= FETCH_WORKER_MAX_FAILS && !fetchWorkerOff) {
          fetchWorkerOff = true;
          console.log(`  ⚠ 线程取块连续失败 ${fetchWorkerFailStreak} 次，本次运行改由主线程收包（${(e && e.message) || e}）`);
        } else {
          warnOnce('fetch.worker', '线程取块失败，本块改在主线程收', e);
        }
      }
      // 落到下面的主线程路径：同一块重收一次，上层不会看到这次失败
    }
  }

  const enc = await fetchImpl({
    depotID, sha, server: srv, token, idleTimeoutMs: timeoutMs,
  });
  // 统计「主线程被解码占住多久」：解密/解压/校验是跑在调用方线程上的，
  // 这段时间里本机 API 一个请求都处理不了 —— 界面切页要等就是这个原因。
  const t0 = hr();
  const timing = {};
  const hint = takeDecBuf();
  // 第 6 个参数：enc 归本函数独占（取块路径），可以零拷贝转移进解码线程
  const out = await decodeImpl(enc, key, sha, timing, hint, true, writeTo || null);
  const cost = hr() - t0;
  // 密文缓冲的回收在 defaultDecode 里做（线程解/主线程解两条路各自还各自的），
  // 这里再还一次就会把同一块 Buffer 放进池子两次，可能被同时借给两个人。
  // 「主线程占用」只该算主线程真正被占住的时间：线程池解的那几十毫秒是等待，不是占用。
  const segMs = (timing.aes || 0) + (timing.zstd || 0) + (timing.sha || 0) + (timing.ipc || 0);
  const mainMs = (timing.offMain || 0) > 0 ? segMs : cost;
  noteDecode(out.written ? out.len : out.length, mainMs, timing);
  // 限速按「真正烧掉的 CPU」扣：线程里花的（offMain）+ 主线程上花的（解密/解压/sha1）。
  // 不能把主线程的「等线程」墙钟也加上，那样会把吞吐砍半。
  const cpu = (timing.aes || 0) + (timing.zstd || 0) + (timing.sha || 0) + (timing.offMain || 0);
  // 只按真 CPU 扣。cpu 为 0（某条路径没量出任何计时字段）时**不扣**，而不是拿墙钟兜底：
  // cost 里绝大部分是等网络，把它当 CPU 会直接把吞吐砍掉（下载期实测 3.4 MB/s 就是这么来的）。
  await paceDecode(cpu);
  return out;
}

// 解码开销统计：每 64 MB 往日志里落一行，诊断包里能直接对比改前改后
// （用 64 MB 而不是 512 MB：真机上一个 3 GB 的条目卡住时，要能马上看到数）
const decStats = { bytes: 0, ms: 0, chunks: 0, aesMs: 0, zstdMs: 0, shaMs: 0, ipcMs: 0, offMs: 0,
  // 解码线程口径的 aes / 解压 / sha1 分项（与 offMs 同一窗口，进「解码线程：…」那一行）
  wAesMs: 0, wUnzipMs: 0, wShaMs: 0, wallStartAt: 0, cpuMark: null, cpuBill: null };
// 分块压缩格式分布：VZstd（wasm zstd）与 VZip（LZMA）的耗时差一个数量级，必须分开记
const fmtStats = { vzstd: 0, vzip: 0, other: 0 };
// VZip 里到底是谁解的：wasm / 内置 JS / 解码线程（vzip.js 与 decodepool.js 各自记账）
const lzmaStats = vzip.lzmaStats;
// VZstd 里到底是谁解的（native / wasm）：主线程这一份直接读；解码线程各自那份经 decodepool 汇总
const zstdStats = vzstd.zstdStats;
const DEC_LOG_BYTES = 64 * 1024 * 1024;
// 小于这个量不折算 MB/s、ms/MB、单核占比：1 MB 收尾补打窗口会算出 747 ms/MB、200% 单核之类的噪声
const SMALL_SAMPLE_MB = 4;
// 自检至少要观察这么久墙钟：网络快时 64 MB 窗口可能只有两三秒，突发并发很容易
// 让短窗口超过一半，样本太短时只记录不自动放宽。
const PACE_SELF_CHECK_MIN_WALL_SEC = 3;

/*
 * 解码预算（每秒最多花多少毫秒 CPU 在解密+解压+校验上）。
 *
 * LZMA 解压是纯 CPU 硬成本：wasm 版在设备上 69 ms/MB ≈ 每核 14 MB/s，
 * 已经贴着 C 实现的水平了（x86 上用 liblzma 实测 49 ms/MB，比 wasm 还慢），
 * 再换解码器也榨不出几倍。所以「网络很快时手机发烫」这件事，只能靠别把
 * 解码预算打满来解 —— 让下载等一等，而不是让一个大核一直 100%。
 *
 * 0 = 不限速（要最快速度就设 0）。初始值 300 ms/s ≈ 4 MB/s（主线程解）；
 * install() 在解码线程可用时会改成 900 ms/s（两条线程分摊），别只看这里的 300。
 */
let decodeBudgetMs = 300;
let paceOn = false; // 只有真正接管下载时才开始限速，测试与打包路径不受影响
/** 省电模式下把有效解码预算压到不超过 300 ms/s（不覆盖用户显式配置的数值） */
function effectiveBudget() {
  if (decodeBudgetMs <= 0) return decodeBudgetMs;
  try {
    if (require('./config').config.POWER_MODE === 'saver') return Math.min(decodeBudgetMs, 300);
  } catch { /* ignore */ }
  return decodeBudgetMs;
}
/**
 * 预算账本（令牌桶，按 CPU 记账）。
 *
 * 上一版是「漏桶 + 已烧掉的墙钟抵扣」：每块只还
 *   overdue = cost*1000/budget - cost
 * 这条式子默认「cost 毫秒 CPU 是在这段时间里独占烧掉的」。串行成立，并行就崩：
 * 3 条解码线程同时各烧 20 ms、墙钟只走了 20 ms，三块都认为「这 20 ms 已经过去了」，
 * 各自只欠三分之二份预算。真机实测（3.2.29-beta.2 诊断包）：预算 600 ms/s，
 * 进程总 CPU 长期 180~210%（worker 48% + 21% + 21% + 21% + decode 21%），发热照旧 ——
 * 每路都守规矩，合起来是三倍。
 *
 * 令牌桶没有这个假设：预算 300 ms/s 就是每秒只发 300 ms 令牌，谁烧谁扣，扣成负的按缺口睡回去。
 * 并发多少路，总量都是同一个上限。桶容量取 1 秒预算：短暂空闲能提速，但攒不过一秒。
 */
const paceStats = {
  allowanceAt: 0, used: 0, waitedMs: 0, waits: 0, charged: 0, rescued: 0,
  // 并发睡眠并集用：waitedMs 记“至少有一路被限速拖住”的墙钟，不是各路 sleep 相加
  activeWaits: 0, waitStartAt: -1,
};
const bucket = { tokens: 300, at: 0 };

/** 设解码预算（毫秒 CPU / 秒，0 = 不限速） */
function setDecodeBudget(ms) {
  const n = Number(ms);
  decodeBudgetMs = Number.isFinite(n) && n >= 0 ? n : decodeBudgetMs;
  paceStats.allowanceAt = 0;
  paceStats.used = 0;
  bucket.tokens = decodeBudgetMs;   // 桶容量 = 1 秒预算
  bucket.at = clock.nowMs();
  return decodeBudgetMs;
}

function paceSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 并发等待并集：给“开始/结束一次限速睡眠”打点。
 *
 * 多路取块会同时触发 paceDecode，各自 sleep 的时长相加会超过实际墙钟（4 路各睡
 * 250 ms，账面就是 1 s，而现实只过了 250 ms）。这里只在从 0 路变 1 路时开始计时，
 * 最后一路醒来时才把这段墙钟计入 waitedMs，重叠的等待只算一次。
 */
function paceWaitStart(nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : clock.nowMs();
  if (paceStats.activeWaits === 0) paceStats.waitStartAt = now;
  paceStats.activeWaits += 1;
  paceStats.waits += 1;
}

/** 结束一次限速睡眠；最后一路结束后才把「至少一路在等」的墙钟并入 waitedMs */
function paceWaitEnd(nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : clock.nowMs();
  if (paceStats.activeWaits > 0) paceStats.activeWaits -= 1;
  if (paceStats.activeWaits === 0 && paceStats.waitStartAt >= 0) {
    paceStats.waitedMs += Math.max(0, now - paceStats.waitStartAt);
    paceStats.waitStartAt = -1;
  }
}

/** 当前窗口截至 nowMs 的等待并集（包含仍在进行中的睡眠） */
function paceWaitedMsAt(nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : clock.nowMs();
  const active = paceStats.activeWaits > 0 && paceStats.waitStartAt >= 0
    ? Math.max(0, now - paceStats.waitStartAt)
    : 0;
  return paceStats.waitedMs + active;
}

/** 窗口结算：清零本窗口统计；仍在进行的等待从边界时刻重新归属到新窗口 */
function resetPaceWindow(nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : clock.nowMs();
  paceStats.waitedMs = 0;
  paceStats.waits = 0;
  paceStats.charged = 0;
  paceStats.rescued = 0;
  paceStats.waitStartAt = paceStats.activeWaits > 0 ? now : -1;
}

/** 当前还欠多少毫秒 CPU 的账（只用于日志与测试） */
function pendingDebtMs() {
  const budget = effectiveBudget();
  if (budget <= 0) return 0;
  const now = clock.nowMs();
  const raw = bucket.tokens + ((now - bucket.at) * budget) / 1000;
  return raw < 0 ? -raw : 0;
}

/**
 * 纯记账：扣掉这块数据的 CPU，返回「按预算本该等多久」（不做睡眠）。
 *
 * 拆出来是为了让并发能被测到：三块数据在同一时刻 `now` 各记账一次，
 * 谁该等多久一目了然，不用起真线程也能验证总占空比。
 *
 * @param {number} costMs 这块真正烧掉的 CPU 毫秒
 * @param {number} [nowMs] 结算时刻（默认单调时钟现在）
 * @returns {number} 需要让出的毫秒数（0 = 立刻放行）
 */
function bookCpu(costMs, nowMs) {
  const budget = effectiveBudget();
  if (!paceOn || budget <= 0) return 0;
  const cost = Math.max(0, Number(costMs) || 0);
  paceStats.charged += cost;
  const now = Number.isFinite(nowMs) ? Number(nowMs) : clock.nowMs();
  const cap = budget;
  // 时间戳缺失或倒退（测试用虚拟时刻；线上是单调时钟，不会倒退）就重设，别把账算成负的
  if (!bucket.at || now < bucket.at) bucket.at = now;
  // 先把「上次结算到现在」攒的令牌补上（封顶 1 秒预算，避免空闲很久后一口气烧爆）
  bucket.tokens = Math.min(cap, bucket.tokens + ((now - bucket.at) * budget) / 1000);
  bucket.at = now;
  bucket.tokens -= cost;
  paceStats.used = bucket.tokens < 0 ? -bucket.tokens : 0;
  if (bucket.tokens >= 0) {
    paceStats.allowanceAt = now;
    return 0;
  }
  const wait = (-bucket.tokens * 1000) / budget;
  paceStats.allowanceAt = now + wait;
  return Math.min(1000, Math.ceil(wait));
}

/**
 * 按预算让出时间片：把超支的 CPU 用「睡回去」的方式还上。
 *
 * 单次最多睡 1 s：更长的欠账留给下一块继续还，避免一块数据被卡住太久。
 */
async function paceDecode(costMs) {
  if (!paceOn || effectiveBudget() <= 0) return;
  let sleep = bookCpu(costMs, clock.nowMs());
  let guard = 0;
  while (sleep > 0 && guard++ < 5) {
    paceWaitStart(clock.nowMs());
    try {
      await paceSleep(sleep);
    } finally {
      paceWaitEnd(clock.nowMs());
    }
    sleep = bookCpu(0, clock.nowMs());   // 睡醒再看还有没有欠账（并发时别人也扣过）
  }
  paceStats.used = pendingDebtMs();
}

/**
 * 一块数据该记多少 CPU（限速扣费口径）。
 *
 * 只算这台机器真烧掉的部分：解码 CPU（ms.total = 解密+解压+sha1）+ 收包拷贝（r.net.copyMs，线程里实测）。
 * 收包墙钟（ms.net.ms，含等 CDN）**不参与** —— 等待不烧 CPU，按它扣费会让链路越慢罚得越狠。
 */
function decodeCpuCost(ms) {
  const m = ms || {};
  const total = Number(m.total) || 0;
  const copy = (m.net && Number(m.net.copyMs)) || 0;
  return total + copy;
}

/**
 * 限速自检：一个统计窗口里「至少一路被限速拖住」的墙钟超过窗口一半，说明账算歪了或者预算太紧。
 *
 * 限速的用途是削峰（别让一个大核一直满转、手机发烫），不是给下载踩刹车：
 * 以前诊断包里出现过「解码占用 349 ms/s（35% 单核）、却让出 19.6 s / 9.5 s 窗口」——
 * 旧统计把并发任务的 sleep 相加，这个数本身并不能证明记账偏差；现在等待按墙钟并集
 * 统计，只有真实被拖住的时间超过半个窗口、且窗口本身足够长时才考虑放宽。
 *
 * 处理方式：用户显式配了 decodeBudgetMs 就只告警、绝不擅自改配置；
 * 窗口不足最低墙钟时只观察不动作；没配且窗口足够长时按 1.5 倍放宽
 * （封顶 1800 ms/s），保证即使记账再出偏差也不会把吞吐锁死。
 * @returns {string} 附在「解码限速」日志后面的说明（空串表示没有异常）
 */
function paceSelfCheck(wallSec, nowMs) {
  if (!paceOn || decodeBudgetMs <= 0 || !(wallSec > 0)) return '';
  const now = Number.isFinite(nowMs) ? nowMs : clock.nowMs();
  const waived = paceWaitedMsAt(now) / 1000;
  if (waived <= wallSec / 2) return '';
  const pct = Math.round((waived / wallSec) * 100);
  if (readBudgetFromSettings() !== null) {
    return `｜让出占墙钟 ${pct}%（decodeBudgetMs 是你在 settings.json 里定的，未自动放宽）`;
  }
  if (wallSec < PACE_SELF_CHECK_MIN_WALL_SEC) {
    return `｜让出占墙钟 ${pct}%（窗口 ${wallSec.toFixed(1)} s 不足 ${PACE_SELF_CHECK_MIN_WALL_SEC} s，先观察不自动放宽）`;
  }
  const before = decodeBudgetMs;
  const next = Math.min(1800, Math.max(900, Math.round(before * 1.5)));
  if (next <= before) {
    return `｜让出占墙钟 ${pct}%（已到自动放宽上限 ${before} ms/s；还嫌慢就把 settings.json 的 decodeBudgetMs 设 0）`;
  }
  decodeBudgetMs = next;
  bucket.tokens = next;               // 桶容量跟着预算走，否则放宽了也要等一秒才生效
  bucket.at = clock.nowMs();
  paceStats.rescued += 1;
  return `｜让出占墙钟 ${pct}%，判定记账偏差，预算自动放宽 ${before}→${next} ms/s`;
}

/** 解码线程累计解了多少块（日志窗口内用增量） */
let poolOkSeen = 0;
function poolOk() {
  try {
    const n = require('./decodepool').snapshot().ok;
    const d = n - poolOkSeen;
    poolOkSeen = n;
    return d;
  } catch { return 0; }
}

/** 解码线程的 VZip 各路解码次数（native / wasm / JS），同样是窗口内增量 */
let poolLzSeen = { native: 0, wasm: 0, js: 0 };
function poolLz() {
  try {
    /** @type {any} */
    const l = require('./decodepool').snapshot().lzma;
    const cur = { native: Number(l && l.native) || 0, wasm: Number(l && l.wasm) || 0, js: Number(l && l.js) || 0 };
    const d = { native: cur.native - poolLzSeen.native, wasm: cur.wasm - poolLzSeen.wasm, js: cur.js - poolLzSeen.js };
    poolLzSeen = cur;
    return { native: Math.max(0, d.native), wasm: Math.max(0, d.wasm), js: Math.max(0, d.js) };
  } catch { return { native: 0, wasm: 0, js: 0 }; }
}

/** 解码线程的 VZstd 各路解码次数（native / wasm），同样是窗口内增量 */
let poolZsSeen = { native: 0, wasm: 0 };
function poolZs() {
  try {
    /** @type {any} */
    const z = require('./decodepool').snapshot().zstd;
    const cur = { native: Number(z && z.native) || 0, wasm: Number(z && z.wasm) || 0 };
    const d = { native: cur.native - poolZsSeen.native, wasm: cur.wasm - poolZsSeen.wasm };
    poolZsSeen = cur;
    return { native: Math.max(0, d.native), wasm: Math.max(0, d.wasm) };
  } catch { return { native: 0, wasm: 0 }; }
}

/** 解码线程的分块解密 / sha1 走的是 native 还是 JS 回退（窗口内增量） */
let poolCsSeen = { decryptNative: 0, decryptJs: 0, shaNative: 0, shaJs: 0 };
function poolCs() {
  try {
    /** @type {any} */
    const c = require('./decodepool').snapshot().crypto;
    const cur = {
      decryptNative: Number(c && c.decryptNative) || 0,
      decryptJs: Number(c && c.decryptJs) || 0,
      shaNative: Number(c && c.shaNative) || 0,
      shaJs: Number(c && c.shaJs) || 0,
    };
    const d = {
      decryptNative: cur.decryptNative - poolCsSeen.decryptNative,
      decryptJs: cur.decryptJs - poolCsSeen.decryptJs,
      shaNative: cur.shaNative - poolCsSeen.shaNative,
      shaJs: cur.shaJs - poolCsSeen.shaJs,
    };
    poolCsSeen = cur;
    return {
      decryptNative: Math.max(0, d.decryptNative), decryptJs: Math.max(0, d.decryptJs),
      shaNative: Math.max(0, d.shaNative), shaJs: Math.max(0, d.shaJs),
    };
  } catch { return { decryptNative: 0, decryptJs: 0, shaNative: 0, shaJs: 0 }; }
}

/**
 * 主线程开销分项：主线程账只有总额时，优化全靠猜；这里把收包拷贝/线程收发/
 * 落盘/断点保存/进度推送拆成 ms/MB。没有采样的项不打印（避免一屏全 0.0）。
 * @param {number} mb 本窗口的 MB 数
 */
function mainThreadNote(mb, mainMs = 0) {
  const m = mstats.snapshot();
  /** @type {Array<[string, number]>} */
  const rows = [
    ['收包拷贝', m.recvCopy], ['线程收发', m.ipc], ['落盘', m.write],
    ['断点保存', m.save], ['进度', m.progress], ['推送', m.sse],
  ];
  const parts = rows.filter(([, v]) => v > 0).map(([k, v]) => `${k} ${(v / mb).toFixed(1)}`);
  if (!parts.length) return '';
  // 六项之和与「主线程账单」的差，就是埋点覆盖不到的那部分：TLS 解密、HTTP 解析、
  // 流对象分发这类都在 Node 内部完成，只能靠差额倒推，否则永远以为「还有别的大头」。
  const known = rows.reduce((a, [, v]) => a + (v > 0 ? v : 0), 0);
  const rest = mainMs > 0 ? mainMs / mb - known / mb : 0;
  const tail = rest > 0.5 ? ` / 其它（TLS/解析等）${rest.toFixed(1)}` : '';
  return `\n  主线程分项（ms/MB）：${parts.join(' / ')}${tail}`;
}

let poolThreadSeen = [];
let aesPrinted = false;
let benchAsked = false;
let aesPrintedThread = false;
let netBenchAsked = false;
let netBenchPrinted = false;

function noteDecode(bytes, ms, stages = {}) {
  if (!decStats.wallStartAt) {
    decStats.wallStartAt = clock.nowMs();
    // 只在窗口开始时打一次点：逐块打点会让并发取块把同一段时间重复记账
    try { decStats.cpuMark = diag.verbose() ? cpuMark() : null; } catch { decStats.cpuMark = null; }
  }
  decStats.bytes += bytes || 0;
  decStats.ms += ms || 0;
  decStats.chunks += 1;
  decStats.aesMs += stages.aes || 0;
  decStats.zstdMs += stages.zstd || 0;
  decStats.shaMs += stages.sha || 0;
  decStats.ipcMs += stages.ipc || 0;
  decStats.offMs += stages.offMain || 0;
  decStats.wAesMs += stages.wAes || 0;
  decStats.wUnzipMs += stages.wUnzip || 0;
  decStats.wShaMs += stages.wSha || 0;
  if (decStats.bytes < DEC_LOG_BYTES) return;
  emitDecodeWindow(clock.nowMs(), '');
}

function emitDecodeWindow(winEndAt, tag = '') {
  // 统计照常累加（/api 与测试要用），但拼字符串+打印只在诊断模式/开发构建下做：
  // 正式版每 64 MB 刷一屏日志毫无意义，纯粹是给日志和 CPU 添负担
  if (!diag.verbose()) { resetDecStats(winEndAt); return; }
  const mb = decStats.bytes / 1048576;
  const per = (v) => (v / mb).toFixed(1);
  // 解码线程侧 VZip 计数（native/wasm/JS）与已解块数：worker 取块路径不经过主线程的
  // fmtStats.vzip，以前拿它当门控，纯线程取块时「VZip 解码」整行都不打 ——
  // beta.2 诊断日志就是因此看不出 native 到底生效没有。每个窗口无条件取一次增量再决定打不打。
  const wlLz = poolLz();
  const wlZs = poolZs();
  const wlCs = poolCs();
  const wlOk = poolOk();
  const wlLzChunks = wlLz.native + wlLz.wasm + wlLz.js;
  const wlZsChunks = wlZs.native + wlZs.wasm;
  const vzipActive = fmtStats.vzip > 0 || wlLzChunks > 0
    || (lzmaStats.nativeChunks + lzmaStats.wasmChunks + lzmaStats.jsChunks) > 0;
  const zstdActive = fmtStats.vzstd > 0 || wlZsChunks > 0
    || (zstdStats.nativeChunks + zstdStats.wasmChunks) > 0;
  // 第一屏先报一次本机 AES-GCM 基准：分项里「其它（TLS/解析等）」到底能不能降，
  // 取决于解密本身是 1 ms/MB 还是 10 ms/MB（见 aesbench.js 里的推导）
  if (!aesPrinted) {
    aesPrinted = true;
    try { console.log(aesbench.report()); } catch (e) {
      // 不能静默：真机上这一行没打出来时，必须能知道是「基准失败」还是「没跑到」
      console.log(`  本机 AEAD 解密基准失败：${e && e.message ? e.message : String(e)}`);
    }
  }
  // 解码线程侧的同一种基准：和主线程那行并排看，才知道那 30 ms/MB 是「实现」还是「频率」
  if (!aesPrintedThread && wfetchStats.wbench) {
    aesPrintedThread = true;
    const b = wfetchStats.wbench;
    if (b.msPerMb > 0) {
      console.log(`  解码线程 AEAD 解密：${b.fastest || '?'} ${Number(b.msPerMb).toFixed(2)} ms/MB`
        + `（同一份基准在主线程见上一行；差距大 = 小核/低频，不是实现问题）`);
    } else if (b.error) {
      console.log(`  解码线程 AEAD 解密基准失败：${b.error}`);
    }
  }
  // 单请求整块 TLS 收包 CPU：独立线程里同一 URL 连取两遍（第二遍复用连接），
  // 把「解码线程每 MB 的 CPU」里 TLS 收包那部分从解码/解压/sha1 之外单独拆出来
  if (!netBenchPrinted) {
    let nb = null;
    try { nb = require('./decodepool').getNetBench(); } catch { nb = null; }
    if (nb) {
      netBenchPrinted = true;
      const fmt = (v) => (Number(v) >= 0 ? Number(v).toFixed(1) : '?');
      if (nb.error) {
        console.log(`  单请求收包基准失败：${nb.error}`);
      } else if (nb.reuse && nb.reuse.bytes > 0) {
        const mb = nb.reuse.bytes / 1048576;
        const w = nb.warm || {};
        const per = (v, m) => (Number(v) >= 0 ? `${(Number(v) / m).toFixed(1)} ms/MB` : '?');
        console.log(`  单请求收包（TLS${nb.engine === 'rust' ? '，Rust/rustls+ring' : '，Node'}）：${mb.toFixed(2)} MB，复用连接 CPU ${per(nb.reuse.cpuMs, mb)}`
          + `（墙钟 ${Number(nb.reuse.wallMs).toFixed(0)} ms，首包 ${Number(nb.reuse.firstMs).toFixed(0)} ms，`
          + `事件 ${nb.reuse.evts} 次，拷入 ${Number(nb.reuse.copyMs).toFixed(1)} ms）`
          + `；含建连首遍 ${per(w.cpuMs, mb)}（墙钟 ${Number(w.wallMs || 0).toFixed(0)} ms）`
          + (nb.cipher ? `；${nb.cipher}${nb.protocol ? '/' + nb.protocol : ''}` : '')
          + (fmt(nb.reuse.cpuMs) === '?' ? '；线程 CPU 读不到（/proc 不可用）' : ''));
      }
    }
  }
  try { decStats.cpuBill = decStats.cpuMark ? cpuSince(decStats.cpuMark) : null; } catch { decStats.cpuBill = null; }
  // 这一屏覆盖了多长的有效墙钟：扣除系统冻结（后台挂起/Doze 等），否则 64 MB 窗口会被撑成几百秒、
  // 吞吐被算成 0.1 MB/s；小样本则不折算速率，避免把收尾窗口的秒级抖动放大成噪声。
  let rawWallMs = 0;
  let frozenMs = 0;
  if (decStats.wallStartAt) {
    rawWallMs = Math.max(0, winEndAt - decStats.wallStartAt);
    try {
      const fz = Number(freeze.frozenBetween(decStats.wallStartAt, winEndAt)) || 0;
      frozenMs = Math.max(0, Math.min(rawWallMs, fz));
    } catch { frozenMs = 0; }
  }
  const wallMs = Math.max(1, rawWallMs - frozenMs);
  const wallSec = decStats.wallStartAt ? wallMs / 1000 : 0;
  const smallSample = mb < SMALL_SAMPLE_MB;
  const mbps = wallSec ? (mb / wallSec).toFixed(1) : '?';
  const cpuPerSec = wallSec ? decStats.offMs / wallSec : 0;
  console.log(`  分块解码${tag ? `（窗口结束触发：${tag}；进程级统计，可能含并发任务）` : ''}：${decStats.chunks} 块 / ${mb.toFixed(0)} MB`
    + `（VZstd ${fmtStats.vzstd} / VZip ${fmtStats.vzip} / 其它 ${fmtStats.other}），`
    + `主线程占用 ${(decStats.ms / 1000).toFixed(1)} s`
    + (smallSample
      ? '（样本过小，略过 ms/MB 折算）'
      : `（${(decStats.ms / mb).toFixed(1)} ms/MB：`
        + `解密 ${per(decStats.aesMs)} / 解压 ${per(decStats.zstdMs)} / sha1 ${per(decStats.shaMs)}`
        + `）`
        + mainThreadNote(mb, decStats.cpuBill ? decStats.cpuBill.main : 0))
    + (!smallSample && decStats.offMs > 0
      ? `\n  解码线程：${(decStats.offMs / 1000).toFixed(1)} s（${per(decStats.offMs)} ms/MB，不在主线程`
        + `；解密 ${per(decStats.wAesMs)} / 解压 ${per(decStats.wUnzipMs)} / sha1 ${per(decStats.wShaMs)}）`
      : (smallSample && decStats.offMs > 0
        ? `\n  解码线程：${(decStats.offMs / 1000).toFixed(1)} s（样本过小，略过 ms/MB 分项）`
        : ''))
    // 线程自己收包这条路：明文从头到尾没进过主线程（也就没有那 1 MB 的跨线程搬运）
    + (wfetchStats.chunks && !smallSample
      ? `\n  线程取块：${wfetchStats.chunks} 块 / ${(wfetchStats.bytes / 1048576).toFixed(0)} MB`
        + `（TLS 收包 Rust ${wfetchStats.rust} 块 / Node ${wfetchStats.node} 块；收包+解密+解压+校验+落盘全在解码线程；主线程只发描述、收凭据；`
        + `收包事件 ${(wfetchStats.evts / (wfetchStats.bytes / 1048576)).toFixed(1)} 次/MB，拷进缓冲 ${(wfetchStats.copyMs / (wfetchStats.bytes / 1048576)).toFixed(1)} ms/MB，落盘 ${(wfetchStats.writeMs / (wfetchStats.bytes / 1048576)).toFixed(1)} ms/MB，首包均 ${(wfetchStats.firstMs / Math.max(1, wfetchStats.chunks)).toFixed(0)} ms，读水位 ${Math.round(readRecvHwm() / 1024)} KB）`
        + (fetchWorkerNotContainer ? `；${fetchWorkerNotContainer} 块不是 VZip/VZstd，走主线程` : '')
      : '')
    + (vzipActive
      ? `\n  VZip 解码：解码线程 ${wlLzChunks} 块（native ${wlLz.native} / wasm ${wlLz.wasm} / JS ${wlLz.js}）`
        + ` / 主线程 native ${lzmaStats.nativeChunks} 块 / wasm ${lzmaStats.wasmChunks} 块 / JS ${lzmaStats.jsChunks} 块`
      : '')
    + (zstdActive
      ? `\n  VZstd 解码：解码线程 ${wlZsChunks} 块（native ${wlZs.native} / wasm ${wlZs.wasm}）`
        + ` / 主线程 native ${zstdStats.nativeChunks} 块 / wasm ${zstdStats.wasmChunks} 块`
      : '')
    + ((wlCs.decryptNative + wlCs.decryptJs + wlCs.shaNative + wlCs.shaJs) > 0
      ? `\n  分块解密：解码线程 native ${wlCs.decryptNative} 块 / JS ${wlCs.decryptJs} 块`
        + `；sha1 native ${wlCs.shaNative} 块 / JS ${wlCs.shaJs} 块`
      : '')
    + ((vzipActive || zstdActive || fmtStats.other > 0 || wlOk > 0)
      ? (() => {
        try {
          const s2 = require('./decodepool').snapshot();
          if (!s2.workers) return '';
          const cur = (s2.perThread || []).map((v) => Number(v) || 0);
          const delta = cur.map((v, i) => Math.max(0, v - (Number(poolThreadSeen[i]) || 0)));
          poolThreadSeen = cur;
          return `\n  线程分布：${s2.workers} 条（本窗 ${delta.join(' / ')} 块；累计 ${cur.join(' / ')} 块，本窗近似均分才说明真的在并行）`;
        } catch { return ''; }
      })()
      : '')
    + (wallSec && !smallSample
      ? `\n  吞吐：${mb.toFixed(0)} MB / ${wallSec.toFixed(1)} s = ${mbps} MB/s；`
        + `解码占用 ${cpuPerSec.toFixed(0)} ms/s（约 ${((cpuPerSec / 1000) * 100).toFixed(0)}% 单核）`
        + (frozenMs >= 100 ? `（已扣除系统冻结 ${(frozenMs / 1000).toFixed(1)} s）` : '')
        + (decStats.cpuBill
          ? (() => {
            const b = decStats.cpuBill;
            const per = (v) => (v / mb).toFixed(1);
            const share = wallSec ? ((b.nodeMs / 1000) / wallSec * 100).toFixed(0) : '?';
            return `\n  Node CPU 账单：${(b.nodeMs / 1000).toFixed(1)} s（${per(b.nodeMs)} ms/MB，约 ${share}% 单核）`
              + ` ＝ 主线程 ${(b.main / 1000).toFixed(1)} ／ 解码 ${(b.decode / 1000).toFixed(1)}`
              + ` ／ V8 平台 ${(b.platform / 1000).toFixed(1)} ／ worker ${(b.worker / 1000).toFixed(1)}`;
          })()
          : '')
      : (smallSample ? `\n  小样本（${mb.toFixed(1)} MB < ${SMALL_SAMPLE_MB} MB）：略过吞吐与 Node CPU 账单折算` : ''))
    + (decPool.hits + decPool.misses
      ? `\n  解码缓冲池：命中 ${decPool.hits}/${decPool.hits + decPool.misses}`
        + `（池内 ${(decPool.bytes / 1048576).toFixed(0)} MB；命中高说明每块不再新分配 1 MB）`
      : '')
    + (recvPool.hits + recvPool.misses
      ? `\n  收包缓冲池：命中 ${recvPool.hits}/${recvPool.hits + recvPool.misses}`
        + `（省 ${(recvPool.saved / 1048576).toFixed(0)} MB 分配）`
      : '')
    + (paceOn && decodeBudgetMs > 0
      // 三个数并排打出来：扣了多少 CPU、让出多久、窗口多长。
      // 只要「让出」跟「扣费」不是一个量级，就说明记账又歪了 —— 不用再靠推理。
      ? `\n  解码限速：预算 ${decodeBudgetMs} ms/s，扣费 ${(paceStats.charged / 1000).toFixed(1)} s CPU / 让出 ${(paceWaitedMsAt(winEndAt) / 1000).toFixed(1)} s（${paceStats.waits} 次）/ 墙钟 ${wallSec.toFixed(1)} s`
        + paceSelfCheck(wallSec, winEndAt)
      : ''));
  resetDecStats(winEndAt);
}


function flushDecodeStats(reason = '') {
  if (decStats.bytes <= 0) return false;
  emitDecodeWindow(clock.nowMs(), reason || '任务结束补打');
  return true;
}

/** 清零一屏统计（打印与否都要清，否则下一次会立刻再打一遍）；新窗口墙钟/CPU 打点推迟到下一块真正开始解码时 */
function resetDecStats(atMs) {
  const now = Number.isFinite(atMs) ? atMs : clock.nowMs();
  decStats.bytes = 0;
  decStats.ms = 0;
  decStats.chunks = 0;
  decStats.aesMs = 0;
  decStats.zstdMs = 0;
  decStats.shaMs = 0;
  decStats.ipcMs = 0;
  decStats.offMs = 0;
  decStats.wAesMs = 0;
  decStats.wUnzipMs = 0;
  decStats.wShaMs = 0;
  recvStats.events = 0;
  mstats.reset();
  // 墙钟和 CPU 打点都从下一块真正开始解码时起算（见 noteDecode），不能从结算时刻起算：
  // 两次取块之间可能空置几十秒，拿结算时刻当起点会把空闲墙钟和整进程 CPU 都算进下一窗。
  decStats.wallStartAt = 0;
  decStats.cpuMark = null;
  decStats.cpuBill = null;
  recvPool.hits = 0;
  recvPool.misses = 0;
  wfetchStats.chunks = 0;
  wfetchStats.bytes = 0;
  wfetchStats.evts = 0;
  wfetchStats.copyMs = 0;
  wfetchStats.writeMs = 0;
  wfetchStats.firstMs = 0;
  wfetchStats.spanMs = 0;
  wfetchStats.rust = 0;
  wfetchStats.node = 0;
  fetchWorkerNotContainer = 0;
  recvPool.saved = 0;
  fmtStats.vzstd = 0;
  fmtStats.vzip = 0;
  fmtStats.other = 0;
  lzmaStats.nativeChunks = 0;
  lzmaStats.wasmChunks = 0;
  lzmaStats.jsChunks = 0;
  zstdStats.nativeChunks = 0;
  zstdStats.wasmChunks = 0;
  resetPaceWindow(now);
  try { poolThreadSeen = (require('./decodepool').snapshot().perThread || []).map(Number); } catch { /* 无解码池时忽略 */ }
  decPool.hits = 0;
  decPool.misses = 0;
}

/** 解码统计快照（测试与诊断用） */
function decodeStats() {
  return {
    ...decStats,
    fmt: { ...fmtStats },
    lzma: { ...lzmaStats },
    zstd: { ...zstdStats },
    pace: { budgetMs: decodeBudgetMs, on: paceOn, ...paceStats },
  };
}

/** 这类错误说明「是我们自己拼的请求/解析有问题」，值得退回 steam-user 的实现再试一次 */
function shouldFallback(e) {
  const msg = String((e && e.message) || e || '');
  if (e && e.badChunk) return false; // 数据本身不对，换实现也一样
  if (/^HTTP (400|401|403|404|405|410)$/.test(msg)) return true;
  return /Zstd|ByteBuffer|头部不符|尾部不符|解压长度/.test(msg);
}

/**
 * 把 steam-user 的 downloadChunk 换成上面的实现。
 * 语义保持一致：有回调走回调（err, data），没回调返回 Promise<{chunk}>。
 *
 * 兜底：我们自己拼的 URL / 解容器如果出了意料之外的问题（4xx、Zstd 解析报错），
 * 自动退回原来的实现跑一次并打一条日志 —— 宁可慢一点，也不要把下载彻底打断。
 */
/**
 * 线程池重建后（用户改了 decodeThreads）重算默认预算。
 * 用户显式配了 decodeBudgetMs 就不动；没配时按「有没有池」给新默认值，
 * 否则改完线程数还是按旧池的 900 / 300 在跑。
 */
function resetDefaultBudget() {
  if (readBudgetFromSettings() !== null) return decodeBudgetMs;
  let poolUp = false;
  try { poolUp = require('./decodepool').available(); } catch { /* 起不来就按主线程算 */ }
  decodeBudgetMs = poolUp ? 900 : 300;
  paceStats.used = 0;
  paceStats.allowanceAt = 0;
  return decodeBudgetMs;
}

/** settings.json 里的 decodeBudgetMs（毫秒 CPU/秒；0 = 不限速；null = 没配） */
function readBudgetFromSettings() {
  try {
    const { config } = require('./config');
    const fs = require('fs');
    const path = require('path');
    const file = path.join(config.CACHE_DIR, 'settings.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    if (j.decodeBudgetMs === undefined || j.decodeBudgetMs === null) return null;
    const n = Number(j.decodeBudgetMs);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch { return null; }
}

/** 是否有显式预算配置（settings.json 或 WE_MPKG_DECODE_BUDGET）在管着预算；
 * 有的话降级时就不自动改，尊重用户定死的值。env 无效（非数字/负数/空串）不算配置。 */
function explicitBudgetConfigured() {
  if (readBudgetFromSettings() !== null) return true;
  const env = process.env.WE_MPKG_DECODE_BUDGET;
  if (env === undefined || env === '') return false;
  const n = Number(env);
  return Number.isFinite(n) && n >= 0;
}

function install(client) {
  if (!client || client.__fastChunk) return client;
  if (typeof client.downloadChunk !== 'function') {
    console.log('  ⚠ 分块取数：未接管（client 上没有 downloadChunk，仍走 steam-user 的实现）');
    return client;
  }
  const orig = client.downloadChunk.bind(client);
  client.downloadChunk = function downloadChunk(appID, depotID, chunkSha, server, callback, writeTo) {
    if (typeof server === 'function') { callback = server; server = null; }
    const sha = String(chunkSha || '').toLowerCase();
    const run = fetchAndDecode(this, { appID, depotID, sha, server, writeTo })
      .catch(async (e) => {
        if (!shouldFallback(e)) throw e;
        if (!fallbackLogged) {
          fallbackLogged = true;
          console.log(`  ⚠ 自建取块失败（${e.message}），已退回 steam-user 的实现；请把这条日志连同诊断包一起反馈`);
        }
        return callOriginal(orig, appID, depotID, sha, server);
      });
    if (typeof callback === 'function') {
      run.then((data) => callback(null, data), (e) => callback(e));
      return undefined;
    }
    return run.then((chunk) => ({ chunk }));
  };
  client.__fastChunk = true;
  // 限速只在真机接管下载时打开：预算来自 settings.json（解码器转成毫秒 CPU/秒），
  // 环境变量 WE_MPKG_DECODE_BUDGET 可覆盖，0 = 不限速。
  // 先起解码线程：能起就说明解压可以摊到别的核上，预算就能放宽（单核压力反而更小）
  let poolUp = false;
  try { poolUp = require('./decodepool').available(); } catch { /* 起不来就主线程解 */ }
  const fromSettings = readBudgetFromSettings();
  if (fromSettings !== null) decodeBudgetMs = fromSettings;
  else if (!poolUp) decodeBudgetMs = 300;   // 主线程解：保守一点
  // 有解码线程时给 900 ms/s：按实测 52 ms/MB（VZstd）折算约 17 MB/s，
  // 刚好盖住链路能力（单条 Range 实测 12.7 MB/s，最快时段 25 MB/s）。
  // 以前是 600，但那时扣的是「解码 + 收包墙钟折价」，实际用来解压的只有一半；
  // 改成只扣真 CPU 后，600 只能到 11.5 MB/s，正好卡在链路边上。
  else decodeBudgetMs = 900;                // 两条解码线程，分摊到两个核
  const fromEnv = process.env.WE_MPKG_DECODE_BUDGET;
  if (fromEnv !== undefined && fromEnv !== '') setDecodeBudget(fromEnv);
  paceOn = true;
  // 解码线程整体降级到主线程时，把预算从 900 收回到 300：主线程解不该按两条线程的
  // 额度烧，否则「线程起不来/连续崩」之后 UI 卡顿和发热会一起回来。
  try {
    require('./decodepool').onPoolDown(() => {
      if (explicitBudgetConfigured()) return; // 用户显式配过（settings 或 env）就不动
      const before = decodeBudgetMs;
      resetDefaultBudget();
      if (before !== decodeBudgetMs) {
        console.log(`  解码限速：解码线程整体降级到主线程，预算 ${before} → ${decodeBudgetMs} ms/s`);
      }
    });
  } catch { /* 降级通知注册不上也不影响下载 */ }
  // 「预算换算成多少 MB/s」按实测每 MB 的 CPU 成本算：解压成本变了这句提示才不会说谎
  const perMb = decStats.bytes > 0 ? decStats.offMs / (decStats.bytes / 1048576) : 52; // 没测过就按真机 VZstd 的 52 ms/MB 估
  console.log('  分块取数：已接管（自建收包，预分配 Buffer + 复用 zstd 解码器）'
    + (decodeBudgetMs > 0
      ? `；解码限速 ${decodeBudgetMs} ms/s（按约 ${perMb.toFixed(0)} ms/MB 折算上限约 ${(decodeBudgetMs / Math.max(1, perMb)).toFixed(1)} MB/s，${poolUp ? '由解码线程并行解' : '主线程解'}，settings.json 里 decodeBudgetMs: 0 可关掉）`
      : '；解码不限速'));
  return client;
}

/** 兼容 steam-user 的两种调用风格：传回调（返回 promise 也认）/ 只返回 promise */
function callOriginal(orig, appID, depotID, sha, server) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (d) => { if (!settled) { settled = true; resolve(d); } };
    const bad = (e) => { if (!settled) { settled = true; reject(e); } };
    let r;
    try {
      r = orig(appID, depotID, sha, server, (e, d) => (e ? bad(e) : ok(d)));
    } catch (e) {
      bad(e);
      return;
    }
    if (r && typeof r.then === 'function') {
      r.then((x) => ok(x && x.chunk ? x.chunk : x), bad);
    }
  });
}

let fallbackLogged = false;

module.exports = {
  install, fetchAndDecode, fetchEncrypted, depotKey, clearKeyCache, decodeStats, flushDecodeStats,
  // 测试注入：整条解码链（解密 → 解压 → sha1），等价于 client.downloadChunk 的解码部分
  __decodeForTest: (enc, key, sha, timing, reuseBuf) => defaultDecode(enc, key, sha, timing, reuseBuf),
  // 解容器（VZstd / VZip）单独导出，测试可以直接喂真实容器字节
  unzip, unzipZstd: vzstd.unzipVzstd, unzipVzip: vzip.unzipVzip,
  setDecodeBudget, resetDefaultBudget,
  // 测试注入（生产代码不调用）
  __setFetchImpl: (fn) => { fetchImpl = fn || fetchEncrypted; },
  __recvPool: () => ({ ...recvPool, list: recvPool.list.length }),
  // 解码输出缓冲池：写盘完成后还池，任务结束能看出命中率
  releaseDecoded,
  decPoolStats: () => ({ hits: decPool.hits, misses: decPool.misses, bytes: decPool.bytes, buckets: decPool.list.size }),
  __takeDecBuf: () => takeDecBuf(),
  __resetDecPool: () => { decPool.list.clear(); decPool.bytes = 0; decPool.hits = 0; decPool.misses = 0; decSizeHint = 0; },
  __takeRecvBuf: (n) => takeRecvBuf(n),
  __giveRecvBuf: (b) => giveRecvBuf(b),
  __dropRecvPool: () => { recvPool.list.length = 0; recvPool.bytes = 0; },
  __bookCpu: (cost, now) => bookCpu(cost, now),
  __decodeCpuCost: decodeCpuCost,
  __paceSelfCheck: paceSelfCheck,
  __paceStats: paceStats,
  __paceWaitProbe: { start: paceWaitStart, end: paceWaitEnd, reset: resetPaceWindow, snapshot: paceWaitedMsAt },
  __paceState: () => ({ budgetMs: decodeBudgetMs, tokens: bucket.tokens, at: bucket.at }),
  __setDecodeImpl: (fn) => { decodeImpl = fn || defaultDecode; },
  __setLzmaWasm: (on) => { vzip.setLzmaWasm(on); },
  __setPaceOn: (on) => { paceOn = !!on; },
  __cipherPref: () => CIPHER_PREF,
  /** 线程取块的窗口统计（测试用） */
  __wfetch: () => ({ ...wfetchStats, notContainer: fetchWorkerNotContainer, off: fetchWorkerOff }),
  __inflight: () => ({ now: inflight, max: maxInflight }),
  __setMaxInflight: setMaxInflight,
  __paceDecode: paceDecode,
  // 测试用：直连取证文案（判断实际对端是本机代理还是公网 CDN）
  __directLine: directLine,
  __localIface: localIface,
  __isTunnelIface: isTunnelIface,
  __resetDirectProbe: () => directProbed.clear(),
  __mainThreadNote: (mb, mainMs) => mainThreadNote(mb, mainMs),
  __noteDecode: (bytes, ms, stages) => noteDecode(bytes, ms, stages || {}),
  __resetAesPrinted: () => { aesPrinted = false; aesPrintedThread = false; benchAsked = false; netBenchAsked = false; netBenchPrinted = false; },
};
