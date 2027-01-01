'use strict';
const mediasandbox = require('./mediasandbox');
/**
 * 视频壁纸「预览壁纸」：不打包、不进下载中心，直接抽 manifest 里的 mp4 边下边播。
 *
 * 为什么不是「先下完再播」：WE 的视频壁纸动辄几百 MB，等下载 + 打包完成再播体验很差。
 * Steam 内容 CDN 是按 chunk（通常 1 MB）给数据的，chunk 自带 offset 与 sha，
 * 所以可以只拉播放器真正要的那几块：
 *   - moov 在文件头 → 从 0 顺序往下拉，播到哪下到哪；
 *   - moov 在文件尾 → 播放器会先要尾部几 KB，只补那几个 chunk，再回跳；
 *   - 用户拖动进度条 → 只补新位置对应的 chunk。
 *
 * 缓存策略（弱网优先，2.5.3 起）：
 *   1. 播放要的块走前台（FG_LANES 路并行），并且往后预读 READAHEAD_CHUNKS 块，
 *      拖动后一次预取 SEEK_AHEAD_CHUNKS 块 —— 把「一块一个 RTT」的串行等待摊平。
 *   2. 播完（流安静 8 秒）之后才把剩下的块排进后台队列（BG_LANES 路，限速 4MB/s），
 *      慢慢补成完整文件；播放期间不做全量预取 —— 几 GB 的高码率视频一边播一边全量下载，
 *      会把解密 + sha1 + 回填全压到同一核上（真机实测「进程 CPU ≈ 墙钟」）。
 *   3. 没下完的会话在没进展时才回收：sweep 看到这一轮一个块都没补上就记一轮，
 *      连续 STALL_ROUNDS 轮（约 15 分钟）仍无进展就关会话（条目被删、权限丢失、
 *      depot 密钥永久不可用这类「永远补不完」的情况不再无限重排）。
 *      断网后恢复能续传的会话每轮都会有新块，计数自动清零，不受影响。
 *
 * 落盘在 <输出目录>/play/<itemId>/：
 *   video.mp4   稀疏文件，按 chunk 的 offset 直接写
 *   meta.json   manifest 摘要 + 已完成的 chunk offset，进程重启后能续
 *
 * 连接复用：Steam 不允许同一个 refresh token 同时开两条 CM 会话（第二条取 manifest 会 403），
 * 所以这里不自己 connect，一律借用下载中心进程里的共享 client（packjob.getSharedClient）。
 */

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const { config } = require('./config');
const { warnOnce } = require('./warn');
const mp4check = require('./mp4check');
const netpref = require('./netpref');
const clock = require('./clock');
const freeze = require('./freeze');
const errors = require('./errors');
const { Gate } = require('./bggate');

const VIDEO_EXT = new Set(['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi', '.wmv']);
const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv',
};

// 单个分块的字节上限（manifest 是不完全可信的远程数据：块大小写错/写大时
// 后面 readAt 会照它 allocUnsafe，必须在这里夹住，否则一个畸形 manifest 就能让进程 OOM）
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const CHUNK_CONCURRENCY = 8;   // 同时下载的分块上限。单块要等一个完整 RTT，弱网下串行等于 RTT×块数
const FG_LANES = 6;            // 「播放现在就要」的块最多同时开几路，剩下的才给后台缓存
const BG_LANES = 3;            // 后台全量缓存自己的上限，前台一有请求立刻让位
const CHUNK_RETRY = 4;         // 单块失败换节点的次数（弱网丢包多，多给两次）
const CHUNK_TIMEOUT_MS = 12 * 1000; // 单块超过这么久没回就当节点卡住，换一个重试
const READAHEAD_CHUNKS = 10;   // 播到某块时往后预取多少块（≈10MB，够一次解码窗口）
const SEEK_AHEAD_CHUNKS = 32;  // 拖动进度条后一次预取多少块，大文件少回跳
// 后台全量缓存的闸门与限速。
// 之前会话一就绪就把整份排进后台，遇上 4K60 / 85Mbps 这种（实测 2.94GB）文件，
// 播一次等于把整份下载 + 解密 + sha1 + 回填全压在同一核上：真机上「进程 CPU ≈ 墙钟」，
// 而解码器其实在硬解、帧率满 60。所以播放期间只保留 streamRange 的定长预读，
// 等这条流安静 BG_IDLE_MS 之后才继续整份补齐，并且限速 BG_RATE_BPS。
const BG_IDLE_MS = 8 * 1000;        // 播放请求静默这么久才恢复后台补齐
const BG_RATE_BPS = 4 * 1024 * 1024; // 后台补齐的吞吐上限（4MB/s，够把没播的部分慢慢补完）
const BG_BURST_BYTES = BG_RATE_BPS * 2; // 突发额度：最多攒 2 秒的量，别一开闸就整批冲出去
const RETRY_BASE_MS = 600;          // 单块失败后的退避基数（翻倍递增）
const RETRY_MAX_MS = 5 * 1000;
const NET_FAIL_WINDOW_MS = 20 * 1000; // 这个窗口内连续失败…
const NET_FAIL_LIMIT = 6;             // …攒够这么多次就认定网络断了
const NET_COOL_MS = 10 * 1000;        // 熔断冷却：这段时间取块直接快速失败，别原地重连烧 CPU
// 同时存在的播放会话上限：每个会话自带一条分块队列（最多 8 路并发）与一份分块表，
// 同机进程拿到口令后反复开新条目就能把带宽和文件句柄吃掉。到顶时只回收「没在播」的旧会话。
const MAX_PLAY_SESSIONS = 6;
const EVICT_IDLE_MS = 15 * 1000;      // 至少安静这么久才算可回收，别动刚打开正要播的
const IDLE_CLOSE_MS = 20 * 60 * 1000; // 会话闲置这么久就关文件句柄（磁盘状态留着；没下完的不算闲置）
const STALL_ROUNDS = 3;         // 连续几轮 sweep 一块都没补上就判定「永久补不完」，约 15 分钟
const SWEEP_MS = 5 * 60 * 1000;
const OPEN_TIMEOUT_MS = 100 * 1000;   // 开播放会话总超时：覆盖「取详情 30s + 重连 30s + 再取 30s」+ 余量
const DETAIL_TIMEOUT_MS = 30 * 1000;  // 单次取壁纸详情超时：Steam 正常 <30s，超了说明 CM 连接半死（socket 还在但不回包）
const META_REVALIDATE_MS = 10 * 60 * 1000; // 完整缓存的 manifest 校验间隔；作者更新后不能一直播旧视频
const META_REVALIDATE_TIMEOUT_MS = 6 * 1000; // 完整缓存已经能离线播，校验失败不能把开播卡住
// moov 在文件尾（非 faststart）的 mp4，播放器必须先去尾部读索引才肯开播。
// 这一小段只要读到脏数据，解析出来的 sampleCount 就会是天文数字，
// Media3 会照它去 new long[]/new byte[]，直接把堆打爆（真机上就是 ERROR_CODE_IO_UNSPECIFIED
// 包着 OutOfMemoryError，随后静音切音频 → 黑屏有声）。文件不大时干脆本地重排成 faststart，
// 索引挪到文件头，播放器只读开头那几块就能正常解析，彻底绕开尾部这条路径。
const FASTSTART_MAX = 160 * 1024 * 1024; // 超过这个体积就不重排（几十秒的整文件读写不划算）
// 副本的重排版本标记：beta.7 起重排时用 -use_editlist 0 丢掉编辑列表，
// 旧副本没有这个标记，一律作废重建。
const COPY_MARK = '.v2';

const sessions = new Map();

/** 会话是否仍是 map 里那一个（测试里的独立对象没有注册，视为当前） */
function sessionIsCurrent(s) {
  const cur = sessions.get(String(s.id));
  return !cur || cur === s;
}

// Steam CDN 的 keep-alive 连接空闲几秒就会被对端关掉，复用旧 socket 会得到
// "socket hang up"。这类错误不代表节点坏了：清掉闲置连接、原地重试即可。
// 下载中心（steamjs.depotDownload）就是这么处理的，播放这边之前没做，
// 结果第一次取块必踩空、还把好节点一个个判死 —— 真机上就是「永远正在拉流」。
let lastChunkAt = 0;
const staleSocketError = (err) => /socket hang up|ECONNRESET|EPIPE|ECONNABORTED|Request timed out/i
  .test(String((err && err.message) || err || ''));
const dropIdleIfStale = () => {
  if (Date.now() - lastChunkAt > 2500) {
    try { require('./cdn').releaseIdleSockets(); } catch { /* ignore */ }
  }
};

/** 给 promise 套超时，超时抛带 timeout 标记的错误（底层连接照旧跑，之后再点重试能复用） */
function withTimeout(p, ms, msg) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(msg || 'timeout');
      err.timeout = true;
      reject(err);
    }, ms);
    p.then((v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); });
  });
}

/**
 * 播放缓存放在输出目录旁边：<输出目录>/play/<条目 id>。
 * 和 mpkg 成品同一块地方，用户在文件管理器里能直接看到、整个删掉；
 * 换输出目录时缓存也跟着走（OUTPUT_DIR 是运行时读的，不是启动时算死的）。
 */
function playDir(id) {
  const root = path.join(config.OUTPUT_DIR, 'play');
  // 播放缓存里有 video.mp4 / video-play.mp4 / audio.m4a，而 play 又在公共下载目录下；
  // 放一个 .nomedia 让系统媒体库跳过整个子树，避免缓存视频出现在相册/视频列表里。
  try {
    fs.mkdirSync(root, { recursive: true });
    const marker = path.join(root, '.nomedia');
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, '');
  } catch { /* 标记写不进去不影响播放，只影响媒体库隐藏 */ }
  return path.join(root, String(id));
}

/** 2.5.0/2.5.1 的缓存在 .cache/play，首次访问时挪过去；跨盘 rename 失败就放弃（重新拉） */
function adoptLegacy(s, dir) {
  const legacy = path.join(config.CACHE_DIR, 'play', String(s.id));
  if (fs.existsSync(dir) || !fs.existsSync(legacy)) return;
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.renameSync(legacy, dir);
  } catch {
    try { fs.cpSync(legacy, dir, { recursive: true }); } catch { /* 忽略：当作没缓存 */ }
  }
}

function metaPath(dir) {
  return path.join(dir, 'meta.json');
}

function isVideoName(name) {
  return VIDEO_EXT.has(path.extname(String(name || '').toLowerCase()));
}

function isDirEntry(f) {
  return (parseInt(f && f.flags, 10) || 0) & 64;
}

/** protobuf 的数字字段可能是 number / 数字字符串 / Long，统一转成 number */
function num(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return parseInt(v, 10) || 0;
  if (typeof v === 'object') {
    if (typeof v.toNumber === 'function') return v.toNumber();
    if ('low' in v) return (v.low >>> 0) + (v.high || 0) * 4294967296;
  }
  return parseInt(String(v), 10) || 0;
}

/** 分块 sha 统一成 40 位小写 hex（protobuf 里 bytes 出来可能是 Buffer 或 base64） */
function shaHex(v) {
  if (Buffer.isBuffer(v)) return v.length === 20 ? v.toString('hex') : '';
  const s = String(v == null ? '' : v);
  if (/^[0-9a-f]{40}$/i.test(s)) return s.toLowerCase();
  if (s.length >= 20 && /^[A-Za-z0-9+/=]+$/.test(s)) {
    const b = Buffer.from(s, 'base64');
    if (b.length === 20) return b.toString('hex');
  }
  return '';
}

/**
 * 把 manifest 里的文件分块规整成 {offset, size, sha}。
 *
 * 注意字段名：Steam 的 ContentManifestPayload.ChunkData 里没有 `size`，
 * 块长度叫 `cb_original` / `cb_compressed`（protobufjs 出来后可能是 cbOriginal，
 * 也可能保留下划线）。少了这层兼容就会把分块全部当成 0 字节滤掉。
 * 有些 manifest 干脆不写逐块长度，这时用相邻 offset 的差推算，最后一块补到文件末尾。
 */
function normalizeChunks(file) {
  const list = (file && file.chunks ? file.chunks : [])
    .map((c) => ({
      offset: num(c.offset),
      size: num(c.cbOriginal != null ? c.cbOriginal
        : c.cb_original != null ? c.cb_original
          : c.cbCompressed != null ? c.cbCompressed
            : c.cb_compressed != null ? c.cb_compressed : c.size),
      sha: shaHex(c.sha),
    }))
    .filter((c) => c.sha)
    .sort((a, b) => a.offset - b.offset);
  const total = num(file && file.size)
    || (list.length ? list[list.length - 1].offset + list[list.length - 1].size : 0);
  for (let i = 0; i < list.length; i++) {
    if (!list[i].size) {
      const next = i + 1 < list.length ? list[i + 1].offset : total;
      list[i].size = Math.max(0, next - list[i].offset);
    }
  }
  return list
    .map((c) => {
      // 夹到「文件内剩余字节」与单块上限之间：块大小来自远程 manifest，
      // 不夹的话 readAt / Buffer.alloc 会按攻击者给的值要内存
      const limit = total > c.offset ? total - c.offset : 0;
      return { ...c, size: Math.min(c.size, limit, MAX_CHUNK_BYTES) };
    })
    .filter((c) => c.size > 0 && c.sha);
}

/** manifest 里挑一个视频文件；多个时取体积最大的（WE 偶尔会带预览短片） */
function pickVideoFile(files) {
  const vids = (files || []).filter((f) => f && !isDirEntry(f) && isVideoName(f.filename));
  if (!vids.length) return null;
  return vids.slice().sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0))[0];
}

/** 重排后的播放副本（moov 挪到文件头）；存在就优先播它 */
function faststartPath(id) {
  return path.join(playDir(id), 'video-play.mp4');
}

/** 作废重排副本：原始文件换了、或者判定重排失败时调用 */
function invalidateFaststart(id) {
  const fast = faststartPath(id);
  try { fs.rmSync(fast, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(fast + COPY_MARK, { force: true }); } catch { /* ignore */ }
}

/**
 * 原始缓存出现坏块/换了内容时，faststart 副本也失去可信度。
 * 除了删文件，还要把会话里的“已验证/播放源”状态一起清掉；
 * 否则 Windows 上删文件失败、或正在播旧副本时，下一轮仍会信任它。
 */
function dropFaststartState(s) {
  invalidateFaststart(s.id);
  s.copyChecked = 'bad';
  s.serveMode = 'raw';
  s.faststartChecked = false;
  s.noFaststartNeeded = false;
  s.faststartFail = null;
}

function statFile(p) {
  try {
    const st = fs.statSync(p);
    if (st.isFile() && st.size > 0) return st;
  } catch { /* 没有 */ }
  return null;
}

/** 用 mp4check 自检一个磁盘文件（副本可能是从坏缓存重排出来的，不能盲信） */
async function inspectPath(p) {
  const st = statFile(p);
  if (!st) return null;
  const fh = await fsp.open(p, 'r');
  try {
    return await require('./mp4check').inspectFile(async (pos, len) => {
      const n = Math.max(0, Math.min(len, st.size - pos));
      if (!n) return Buffer.alloc(0);
      const b = Buffer.alloc(n);
      const r = await fh.read(b, 0, n, pos);
      return b.subarray(0, r.bytesRead);
    }, st.size);
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * 副本头部有没有编辑列表（elst）。faststart 副本的 moov 在文件头，
 * 扫前 4MB 足够覆盖；有 elst 就让 Media3 有概率在 parseEdts 里读爆。
 */
async function copyHasNoEdts(p) {
  const st = statFile(p);
  if (!st) return false;
  const n = Math.min(st.size, 4 * 1024 * 1024);
  const fh = await fsp.open(p, 'r');
  try {
    const b = Buffer.alloc(n);
    const r = await fh.read(b, 0, n, 0);
    return !b.subarray(0, r.bytesRead).includes('elst');
  } catch {
    return false;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * 这份 faststart 副本能不能直接播：会话里只判一次。
 * 副本是从「当时的缓存」重排出来的，缓存后来修过块、或者重排时源文件还没写全，
 * 副本就可能是一份同样坏的索引 —— 盲信它会永久复现同一处 OOM。
 */
async function copyUsable(s, fast) {
  if (!statFile(fast)) return false;
  // beta.6 及以前重排出来的副本还带着原文件的编辑列表（elst），
  // 真机上播放器就是在 parseEdts 里按条目数分配 2GB 炸掉的。
  // 老副本先扫一眼头部有没有 elst：没有就补标记继续用，有就作废重建。
  if (!statFile(fast + COPY_MARK)) {
    const clean = await copyHasNoEdts(fast);
    if (!clean) {
      try { fs.rmSync(fast, { force: true }); } catch { /* ignore */ }
      s.copyChecked = '';
      if (s.log) s.log('faststart：旧副本带编辑列表（elst），作废重建');
      return false;
    }
    try { fs.writeFileSync(fast + COPY_MARK, ''); } catch { /* ignore */ }
  }
  if (s.copyChecked === 'ok') return true;
  if (s.copyChecked === 'bad') return false;
  const ins = await inspectPath(fast).catch(() => null);
  if (ins && ins.ok && !ins.skipped) {
    s.copyChecked = 'ok';
    return true;
  }
  try { fs.rmSync(fast, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(fast + COPY_MARK, { force: true }); } catch { /* ignore */ }
  s.copyChecked = 'bad';
  s.noFaststartNeeded = false;
  if (s.log) s.log(`faststart 副本自检未通过（${(ins && ins.reason) || '读不出来'}），已删除，改回原始 mp4`);
  return false;
}

/**
 * 从文件头往前扫顶层 box，看 moov 是不是在 mdat 之前。
 * 返回 true=faststart，false=moov 在 mdat 之后（或没扫到），null=读不出来。
 */
function moovBeforeMdat(head) {
  let pos = 0;
  for (let i = 0; i < 8; i++) {
    if (pos + 8 > head.length) return null;
    const size = head.readUInt32BE(pos);
    const type = head.toString('latin1', pos + 4, pos + 8);
    if (type === 'moov') return true;
    if (type === 'mdat') return false;
    if (size === 0 || size < 8) return null;
    pos += size;
  }
  return null;
}

function readMeta(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(metaPath(dir), 'utf8'));
    if (j && Array.isArray(j.chunks) && j.chunks.length && Number(j.size) > 0) return j;
  } catch { /* 没有或坏了 */ }
  return null;
}

function writeMetaNow(s) {
  const dir = playDir(s.id);
  const data = {
    itemId: s.id,
    manifestId: s.manifestId,
    fileRel: s.fileRel,
    fileName: s.fileName,
    size: s.size,
    title: s.title || '',
    preview: s.preview || '',
    chunks: s.chunks,
    done: Array.from(s.done),
    repairCount: s.repairCount || 0,
    manifestCheckedAt: s.manifestCheckedAt || 0,
    // 整份 sha 验过的标记（`size:manifestId`）：有它就不必每次开播都把 110 MB 重算一遍
    verifyStamp: s.verifyStamp || '',
    updatedAt: Date.now(),
  };
  const tmp = metaPath(dir) + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, metaPath(dir));
  } catch (e) {
    // 播放本身还能继续，但进程重启后无法续传；每类失败只报一次，避免分块循环刷屏
    warnOnce('videoplay.meta.write', '播放缓存元数据写入失败，断点信息可能丢失', e);
  }
}

function saveSoon(s) {
  if (!s || s.aborted) return;
  if (s.saveTimer) return;
  s.saveTimer = setTimeout(() => {
    s.saveTimer = null;
    writeMetaNow(s);
  }, 500);
}

/** 按区间找分块下标（chunks 已按 offset 升序） */
function chunkIndexAt(chunks, pos) {
  let lo = 0;
  let hi = chunks.length - 1;
  let ans = chunks.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (chunks[mid].offset + chunks[mid].size > pos) { ans = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return ans;
}

/** 客户端是否要求强制原始 mp4（raw=1）；用于绕开已有 faststart 副本 */
function isForceRaw(url) {
  return /(?:^|[?&])raw=1(?:&|$)/.test(String(url || ''));
}

/**
 * 单条 Range 头：实现在 src/range.js（与成品下载共用同一套语义）。
 * 注意「没带 Range」和「Range 写错」必须分开：前者要整份 200，后者才 416。
 * src/range.js 两者都回 null，所以这里以 header 是否存在来区分。
 */
function parseRange(header, size) {
  if (!header) return null;
  return require('./range').parseRange(header, size) || 'bad';
}

function mimeOf(fileRel) {
  return MIME[path.extname(String(fileRel || '').toLowerCase())] || 'video/mp4';
}

/** 退避用：第 n 次失败后等多久（600ms 起翻倍，封顶 5s） */
function retryDelay(n) {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, Math.max(0, n - 1)));
}

/**
 * 取块成败的计数：短时间连续失败说明整条链路（加速器/节点）已经不通，
 * 这时再让 8 路并发一块块去撞超时只会白烧 CPU，先熔断 NET_COOL_MS。
 */
function noteChunkOk(s) {
  s.failWin = null;
}

function noteChunkFail(s) {
  const now = Date.now();
  if (!s.failWin || now - s.failWin.t > NET_FAIL_WINDOW_MS) s.failWin = { t: now, n: 0 };
  s.failWin.n += 1;
  if (s.failWin.n < NET_FAIL_LIMIT) return;
  if (now < (s.netCoolUntil || 0)) return;
  s.failWin.n = 0;
  s.netCoolUntil = now + NET_COOL_MS;
  if (s.log) s.log(`网络连续失败 ${NET_FAIL_LIMIT} 次，暂停取块 ${Math.round(NET_COOL_MS / 1000)} 秒`);
}

/**
 * 分块的 sha1（manifest 里给的就是 sha1，40 位 hex）。
 *
 * 刻意留在主线程，不下沉到解码线程池 —— 实测（x86 参考值，真机约 2 倍）：
 *   主线程 sha1 1 MB = 0.6 ms；线程池一次往返（结构化克隆 + IPC）= 2.2 ms。
 * sha1 和拷贝都是线性成本，比例不随块大小改变，所以搬过去是净亏：
 * 省下 0.6 ms 的 CPU，却要多花 1 ms 的主线程等待。LZMA 解压（69 ms/MB）才值得下沉。
 * 想再省这块 CPU，唯一有效的办法是「少校验」（已经做过：只在校验磁盘缓存时算）。
 */
function sha1Of(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function needLoginError() {
  const e = new Error('还没有登录 Steam：预览壁纸要先用你的账号取内容，请先在设置里登录（或导入 Steam 凭据）');
  e.needLogin = true;
  return e;
}

async function fetchManifest(client, manifestId, servers, s) {
  const steamjs = require('./steamjs');
  // 下载流程早就按 manifestId 缓存这份内容清单了（不可变，里面就有播放要的
  // filename / size / chunks）。播放这边原来完全没用它：刚下完的条目再点播放，
  // 还要为同一份 manifest 走一次网络 —— 真机上就是「点播放先卡 1 秒多」。
  const cached = steamjs.readManifestCache ? steamjs.readManifestCache(manifestId) : null;
  if (cached && Array.isArray(cached.files) && cached.files.length) {
    if (s && s.log) s.log('prepare：manifest 命中磁盘缓存（跳过网络请求）');
    return cached;
  }
  let lastErr = null;
  for (const server of servers) {
    try {
      const m = await steamjs.getManifestFrom(client, manifestId, server);
      // 播放先到也能顺手替下载把缓存写好；写失败不影响播放（缓存是纯附加物）
      if (steamjs.writeManifestCache && m && Array.isArray(m.files)) {
        try { steamjs.writeManifestCache(manifestId, m); } catch { /* ignore */ }
      }
      return m;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`取内容 manifest 失败（账号是否拥有 Wallpaper Engine 431960？）: ${lastErr ? lastErr.message : '无可用节点'}`);
}

function sessionAbortedError() {
  const e = new Error('播放会话已取消（准备超时或被新会话替换）');
  e.code = 'PLAY_SESSION_ABORTED';
  return e;
}

function assertSessionAlive(s) {
  if (s && s.aborted) throw sessionAbortedError();
}

/** 用 manifest 里的文件信息初始化会话 */
async function setupFromFile(s, file, manifestId, servers, client) {
  const dir = playDir(s.id);
  assertSessionAlive(s);
  fs.mkdirSync(dir, { recursive: true });
  const rel = String(file.filename || '').replace(/\\/g, '/');
  const chunks = normalizeChunks(file);
  if (!chunks.length) throw new Error('manifest 里这个视频没有可下载的分块');

  // 换了 manifest（条目被作者更新）就把旧缓存清掉重来
  if (s.fh) { try { await s.fh.close(); } catch { /* ignore */ } s.fh = null; }
  assertSessionAlive(s);
  if (s.filePath) { try { fs.rmSync(s.filePath, { force: true }); } catch { /* ignore */ } }
  // 重排副本必须跟原始缓存一起作废：它只按容器结构自检，原始文件换了它照样「可用」，
  // 结果就是条目更新后一直播上一版视频。
  invalidateFaststart(s.id);
  // 音频兜底是旧视频抽出来的，换了 manifest 也必须一起作废，否则会播上一版声音。
  cancelAudioJob(s.id);
  try { fs.rmSync(path.join(dir, 'audio.m4a'), { force: true }); } catch { /* ignore */ }

  s.fileRel = rel;
  s.fileName = 'video' + (path.extname(rel).toLowerCase() || '.mp4');
  s.filePath = path.join(dir, s.fileName);
  s.size = num(file.size) || chunks.reduce((n, c) => n + c.size, 0);
  s.chunks = chunks;
  s.manifestId = String(manifestId);
  s.manifestCheckedAt = Date.now();
  s.done = new Set();
  s.verified = new Set();
  // 换了文件/新 manifest：上一次的「整份已验」结论作废
  s.verifyStamp = '';
  s.bytesDone = 0;
  s.complete = false;
  // 换了文件，上一份的容器结论作废
  s.containerBad = false;
  s.containerReason = '';
  s.inspectResult = null;
  s.inspectStamp = '';
  s.noFaststartNeeded = false;
  s.copyChecked = '';
  s.serveMode = '';
  // 新文件重新判定重排可行性：上一版「做不成」的结论不能带过来
  s.faststartFail = null;
  s.faststartChecked = false;
  s.client = client;
  s.servers = servers;
  s.picker = new (require('./cdn').ServerPicker)(servers);

  s.fh = await fsp.open(s.filePath, 'w+');
  // open 是异步的：等它返回时 prepare 可能已经超时/被新会话替换。
  // 这时必须自己关掉这个 fd，否则每次超时都会泄漏一个文件句柄。
  if (s.aborted) {
    try { await s.fh.close(); } catch { /* ignore */ }
    s.fh = null;
    throw sessionAbortedError();
  }
  await s.fh.truncate(s.size);
  assertSessionAlive(s);
  writeMetaNow(s);
}

/** 读磁盘上的 meta 续上会话；文件对不上就返回 false 交给重新准备 */
async function hydrateFromMeta(s, meta) {
  const dir = playDir(s.id);
  const filePath = path.join(dir, meta.fileName || 'video.mp4');
  let st = null;
  try { st = fs.statSync(filePath); } catch { /* ignore */ }
  const valid = st && st.isFile() && st.size === Number(meta.size);
  s.fileRel = meta.fileRel;
  s.fileName = meta.fileName;
  s.filePath = filePath;
  s.size = Number(meta.size);
  s.chunks = meta.chunks.map((c) => ({ offset: parseInt(c.offset, 10), size: parseInt(c.size, 10), sha: String(c.sha) }));
  s.manifestId = meta.manifestId || '';
  s.manifestCheckedAt = Number(meta.manifestCheckedAt) || 0;
  s.title = meta.title || s.title;
  s.preview = meta.preview || s.preview;
  s.repairCount = Number(meta.repairCount) || 0;
  s.verifyStamp = meta.verifyStamp || '';
  s.done = new Set((meta.done || []).map(String));
  // 磁盘上这些块的成色未知（可能是杀进程/断电留下的），播放时再逐个校验
  s.verified = new Set();
  s.bytesDone = s.chunks.filter((c) => s.done.has(String(c.offset))).reduce((n, c) => n + c.size, 0);
  s.complete = s.done.size >= s.chunks.length;
  if (!valid) { s.done = new Set(); s.bytesDone = 0; s.complete = false; }
  if (s.done.size) {
    try {
      s.fh = await fsp.open(filePath, valid ? 'r+' : 'w+');
      if (!valid) await s.fh.truncate(s.size);
    } catch { s.fh = null; s.done = new Set(); s.bytesDone = 0; s.complete = false; }
  }
  return valid;
}

/** 完整缓存是否到了该重新核对 manifest 的时间 */
function manifestCheckDue(s) {
  const at = Number(s.manifestCheckedAt) || 0;
  return !at || Date.now() - at >= META_REVALIDATE_MS;
}

/**
 * 后台核对完整缓存的 manifest。
 *
 * 为什么不在 prepare 里 await：这一整轮是「连 CM → 取详情」的网络往返，真机 1~2 s，
 * 而本地文件其实随时能播。先后台跑，开播完全不等它；并发多次请求也只会有一个在跑。
 */
function scheduleRevalidate(s) {
  if (s.revalidating) return;
  // 立刻打时间戳：并发的 openSession 不该各自再发起一次核对
  s.manifestCheckedAt = Date.now();
  const gen = s.generation;
  s.revalidating = revalidateCompleteCache(s)
    .catch((e) => {
      if (s.log) s.log(`完整缓存：后台核对失败，继续用本地缓存（${(e && e.message) || e}）`);
      return false;
    })
    .finally(() => {
      s.revalidating = null;
      if (s.generation === gen) s.manifestCheckedAt = Date.now();
    });
}

/**
 * 完整缓存也要偶尔回源核对 hcontent_file：作者更新条目后 manifestId 会变，
 * 但旧逻辑在 prepare() 里看到 s.complete 就直接返回，用户会一直播上一版视频。
 *
 * 这里只用短超时取详情。离线/Steam 不可用时保留旧缓存继续播，不能因为核对失败把
 * 本来能离线播放的文件变成打不开；只有确认 manifest 变了才清缓存重下。
 */
async function revalidateCompleteCache(s) {
  const steamjs = require('./steamjs');
  const token = steamjs.readToken();
  if (!token || !token.refreshToken) {
    s.manifestCheckedAt = Date.now();
    if (s.log) s.log('完整缓存：未登录，跳过 manifest 核对，继续播本地缓存');
    return false;
  }
  const packjob = require('./packjob');
  let client;
  try {
    client = await withTimeout(
      packjob.getSharedClient(() => {}),
      META_REVALIDATE_TIMEOUT_MS,
      '连接 Steam 超时',
    );
  } catch (e) {
    s.manifestCheckedAt = Date.now();
    if (s.log) s.log(`完整缓存：连接 Steam 失败，先播本地缓存（${e.message}）`);
    return false;
  }
  let d = detailsMemoGet(s.id);
  if (!d) {
    let details;
    try {
      details = await withTimeout(
        steamjs.getPublishedFileDetails(client, [s.id]),
        META_REVALIDATE_TIMEOUT_MS,
        '核对壁纸 manifest 超时',
      );
    } catch (e) {
      s.manifestCheckedAt = Date.now();
      if (s.log) s.log(`完整缓存：核对 manifest 失败，先播本地缓存（${e.message}）`);
      return false;
    }
    d = details && details[0];
    if (d) detailsMemoPut(s.id, d);
  }
  const manifestId = d ? String(d.hcontent_file || '') : '';
  if (!manifestId) {
    s.manifestCheckedAt = Date.now();
    if (s.log) s.log('完整缓存：详情里没有 manifest，先播本地缓存');
    return false;
  }
  s.title = s.title || d.title || '';
  s.preview = s.preview || d.preview_url || '';
  s.manifestCheckedAt = Date.now();
  if (manifestId === String(s.manifestId)) {
    writeMetaNow(s);
    return false;
  }

  // 有流在跑时绝不能换文件：setupFromFile 会用 'w+' 打开同一个文件并截断，
  // 正在播的那条流马上就读到半截数据。先记下来，等这条流结束后再刷新。
  if ((s.streams || 0) > 0 || (s.activeFg || 0) + (s.activeBg || 0) > 0) {
    s.refreshPending = manifestId;
    if (s.log) s.log('完整缓存：manifest 已更新，但正在播放，等这条流结束后再刷新');
    return false;
  }

  if (s.log) s.log(`完整缓存：manifest 已更新（${s.manifestId} → ${manifestId}），清掉旧缓存重新下载`);
  const cdn = require('./cdn');
  let servers;
  let manifest;
  try {
    servers = await cdn.getOrderedServers(client, { onLog: () => {} });
    if (!servers.length) throw new Error('拿不到 Steam 内容服务器列表');
    await prewarmKey(client, s);
    manifest = await fetchManifest(client, manifestId, servers, s);
  } catch (e) {
    // 新 manifest 还没取到，旧缓存还在盘上：宁可先播旧内容，也别把能播的缓存变成打不开。
    s.manifestCheckedAt = Date.now();
    if (s.log) s.log(`完整缓存：新 manifest 拉取失败，先播本地缓存（${e.message}）`);
    return false;
  }
  const file = pickVideoFile(manifest && manifest.files);
  if (!file) {
    s.manifestCheckedAt = Date.now();
    if (s.log) s.log('完整缓存：新 manifest 里没有视频文件，先播本地缓存');
    return false;
  }
  await setupFromFile(s, file, manifestId, servers, client);
  return true;
}

/** manifest 快照：二次打开播放页时省掉「取节点 + 取 manifest」这两个大延迟 */
const MANIFEST_MEMO_TTL_MS = 10 * 60 * 1000;
const MANIFEST_MEMO_MAX = 8;
const manifestMemo = new Map(); // id -> { manifestId, file, servers, at }

function memoGet(id, manifestId) {
  const m = manifestMemo.get(String(id));
  if (!m) return null;
  const stale = Date.now() - m.at > MANIFEST_MEMO_TTL_MS
    || String(m.manifestId) !== String(manifestId)
    // 换了网络（Wi-Fi ↔ 5G ↔ 加速器开关）就必须重新测速：节点排序是「按网络」的，
    // 拿上一条网络的节点列表去连，轻则慢、重则全部超时
    || String(m.net || '') !== String(netKey());
  if (stale) {
    manifestMemo.delete(String(id));
    return null;
  }
  return m;
}

function memoPut(id, manifestId, file, servers) {
  const key = String(id);
  manifestMemo.delete(key);
  manifestMemo.set(key, { manifestId: String(manifestId), file, servers, net: netKey(), at: Date.now() });
  while (manifestMemo.size > MANIFEST_MEMO_MAX) manifestMemo.delete(manifestMemo.keys().next().value);
}

/**
 * 条目详情的短时缓存（只给播放用）。
 *
 * prepare 第一步要先问 Steam 要 published file details（hcontent_file 在里面），
 * 真机上这一步 0.6~1.2 s，正好就是「点播放之后黑着屏等一秒」的那段时间。
 * 同一首壁纸几分钟内反复点开完全没必要每次重问；过期就重新取，作者更新最多晚 5 分钟。
 * 浏览页的 /api/item 不走这里，那边的「新」比「快」重要。
 */
const DETAILS_MEMO_TTL_MS = 5 * 60 * 1000;
const detailsMemo = new Map(); // id -> { at, d }

function detailsMemoGet(id) {
  const key = String(id);
  const m = detailsMemo.get(key);
  if (!m) return null;
  if (Date.now() - m.at > DETAILS_MEMO_TTL_MS) { detailsMemo.delete(key); return null; }
  return m.d;
}

function detailsMemoPut(id, d) {
  if (!d) return;
  const key = String(id);
  detailsMemo.delete(key);
  detailsMemo.set(key, { at: Date.now(), d });
  while (detailsMemo.size > 64) detailsMemo.delete(detailsMemo.keys().next().value);
}

/** 当前网络的键（cdn 模块按它隔离测速结果）；拿不到就当空串 */
function netKey() {
  try { return String(require('./cdn').networkInfo().key || ''); } catch { return ''; }
}

async function prepare(s) {
  const dir = playDir(s.id);
  adoptLegacy(s, dir);
  fs.mkdirSync(dir, { recursive: true });
  const meta = readMeta(dir);
  if (meta) {
    await hydrateFromMeta(s, meta);
    if (s.complete) {
      if (!manifestCheckDue(s)) return; // 刚核对过，完全不需要联网
      // 缓存已经齐了、能离线播：核对 manifest 是一次纯网络往返（真机 1~2 s），
      // 不能让它卡在「点播放之后黑屏那一段」。先放画面，核对在后台跑；
      // 真发现作者更新了，也只是把缓存标记成待刷新，等没有流在跑时再换。
      scheduleRevalidate(s);
      return;
    }
  }

  const steamjs = require('./steamjs');
  const packjob = require('./packjob');
  const cdn = require('./cdn');
  const token = steamjs.readToken();
  if (!token || !token.refreshToken) throw needLoginError();

  const log = () => {};
  // 详情先查短时缓存：同一首壁纸几分钟内反复点开，不该每次都等一次 CM 往返（真机 0.6~1.2 s）
  let details = null;
  let client = await packjob.getSharedClient(log);
  const cachedDetails = detailsMemoGet(s.id);
  if (cachedDetails) {
    details = [cachedDetails];
    if (s.log) s.log('prepare：条目详情命中 5 分钟缓存（跳过 CM 请求）');
  }
  if (!details) {
    // 用共享连接取详情。这里设一个宽松的 30s 超时：Steam 正常响应远快于这个，
    // 但手机上切网（Wi-Fi↔5G↔VPN）容易让 CM 连接「半死」——socket 还在、请求却一直不回包，
    // 之前无超时就会卡死在「正在连接 Steam」。超时就主动断开重连、再试一次。
    try {
      details = await withTimeout(steamjs.getPublishedFileDetails(client, [s.id]), DETAIL_TIMEOUT_MS, '取壁纸详情超时');
    } catch (e) {
      if (!e || !e.timeout) throw e;
      try { packjob.resetSharedClient(client); } catch { /* ignore */ }
      client = await packjob.getSharedClient(log);
      details = await withTimeout(steamjs.getPublishedFileDetails(client, [s.id]), DETAIL_TIMEOUT_MS, '取壁纸详情超时');
    }
  }
  const d = details && details[0];
  if (!d) throw new Error('条目不存在、不可见，或详情接口异常');
  if (!cachedDetails) detailsMemoPut(s.id, d);
  s.title = s.title || d.title || '';
  s.preview = s.preview || d.preview_url || '';

  const manifestId = String(d.hcontent_file || '');
  if (!manifestId) throw new Error('条目没有内容 manifest（可能不是标准工坊物品）');

  // meta 里的 manifest 没变就直接用本地分块表，省掉一次 manifest 请求；
  // 但还没下完时要补上下载所需的内容节点（否则续下的分块没地方取）
  if (s.log) s.log(`prepare：${s.chunks && s.chunks.length && s.manifestId === manifestId ? '复用本地分块表' : '重新取 manifest'}`);
  if (s.chunks && s.chunks.length && s.manifestId === manifestId) {
    if (!s.complete) {
      const servers = await cdn.getOrderedServers(client, { onLog: log });
      if (!servers.length) throw new Error('拿不到 Steam 内容服务器列表');
      await prewarmKey(client, s);
      s.client = client;
      s.servers = servers;
      s.picker = new cdn.ServerPicker(servers);
    }
    return;
  }

  // 二次打开（关掉播放页、播放器自己崩了重开）没必要再走一遍
  // 「取服务器 → 取 manifest」：真机上这两步在网络不好时要 7~20 秒，
  // 播放器等不到首字节就会直接判「播放失败」——重启能好，但体验很差。
  // 这里留一份 10 分钟内的 manifest 快照（同一 manifestId 才用），只省请求，不改任何校验。
  let memo = memoGet(s.id, manifestId);
  // 快照里的节点可能是上一轮已经判死的（5 分钟冷却）——不能让它们排在最前面再失败一次
  if (memo) {
    const cdnMod = require('./cdn');
    const alive = memo.servers.filter((x) => x && x.Host && !cdnMod.isRuntimeFailed(x.Host));
    if (!alive.length) memo = null;
    else memo.servers = alive;
  }
  let servers;
  let file;
  if (memo) {
    servers = memo.servers;
    file = memo.file;
    if (s.log) s.log('prepare：复用 10 分钟内的 manifest 快照（跳过 manifest 请求与节点排序）');
  } else {
    servers = await cdn.getOrderedServers(client, { onLog: log });
    if (!servers.length) throw new Error('拿不到 Steam 内容服务器列表');
    const manifest = await fetchManifest(client, manifestId, servers, s);
    file = pickVideoFile(manifest && manifest.files);
    if (!file) throw new Error('这个条目里没有视频文件，不是视频壁纸');
  }
  if (!servers.length) throw new Error('拿不到 Steam 内容服务器列表');
  await prewarmKey(client, s);
  await setupFromFile(s, file, manifestId, servers, client);
  memoPut(s.id, manifestId, file, servers);
}

/**
 * 预热 depot 解密密钥。
 * steam-user 的 downloadChunk 每次都要 key + CDN token，第一次是同步发 CM 请求；
 * 播放一开就是 8 路并发取块，等于 8 个请求同时打上去，很容易被 CM 回一个 Fail，
 * 之前真机上「分块重试：xxx 失败（Fail）」成片出现就是这么来的。
 * 这里在会话就绪前串行拿到一次，后面各块直接吃缓存。
 */
async function prewarmKey(client, s) {
  const steamjs = require('./steamjs');
  const tryOnce = () => client.getDepotDecryptionKey(steamjs.APP_ID, steamjs.DEPOT_ID);
  try {
    await tryOnce();
    if (s && s.log) s.log('depot 解密密钥就绪');
    return true;
  } catch (e) {
    if (s && s.log) s.log(`depot 密钥预热失败（${e.message}${e.eresult !== undefined ? ' EResult=' + e.eresult : ''}）`);
    // 会话「半死」时 CM 会直接回 Fail：断开重连一次再试（只做一次，避免反复踢登录）
    if (s && !s.keyReset) {
      s.keyReset = true;
      if (s.log) s.log('密钥失败，重连 Steam 后再试一次');
      await resetClientForPlayback(s, client);
      if (!s || s.aborted) return false;
      try {
        const c2 = s.client;
        await c2.getDepotDecryptionKey(steamjs.APP_ID, steamjs.DEPOT_ID);
        if (s.log) s.log('重连后 depot 解密密钥就绪');
        return true;
      } catch (e2) {
        if (s.log) s.log(`重连后仍失败（${e2.message}${e2.eresult !== undefined ? ' EResult=' + e2.eresult : ''}）`);
        if (s.diag) s.diag.push(`重连后密钥仍失败 ${e2.message}${e2.eresult !== undefined ? ' EResult=' + e2.eresult : ''}`);
      }
    }
    return false;
  }
}

/** 打开（或复用）某个条目的播放会话 */
/**
 * 会话满了就腾一个位：优先回收已关页面（paused）、其次最久没出流量的会话。
 * 正在出流量的（streams > 0）一律不碰 —— 宁可超限，也不能打断用户正在看的那条。
 * 返回被回收的会话 id，没得回收返回 null。
 */
async function evictForCapacity() {
  if (sessions.size < MAX_PLAY_SESSIONS) return null;
  const now = Date.now();
  let victim = null;
  let best = -1;
  for (const s of sessions.values()) {
    if (s.state === 'opening' || (s.streams || 0) > 0) continue;
    const quiet = now - Math.max(s.lastStreamAt || 0, s.lastTouch || 0);
    if (quiet < EVICT_IDLE_MS) continue;
    const score = (s.paused ? 1e12 : 0) + quiet;
    if (score > best) { best = score; victim = s; }
  }
  if (!victim) return null;
  const key = String(victim.id);
  sessions.delete(key);
  await closeSession(victim);
  return victim.id;
}

async function openSession(id) {
  const key = String(id);
  const cur = sessions.get(key);
  if (cur && cur.state === 'ready') {
    cur.lastTouch = Date.now();
    // 上次关掉播放页时暂停过补块，重新进来接着补
    if (cur.paused) { cur.paused = false; enqueueFullCache(cur); }
    return cur;
  }
  if (cur && cur.opening) return cur.opening;
  // 满了先腾位（只回收没在播的会话）；真腾不出来就放行，限额不是硬拒绝
  if (!cur && sessions.size >= MAX_PLAY_SESSIONS) await evictForCapacity();

  const s = cur || {
    id: key, state: 'opening', title: '', preview: '', size: 0,
    chunks: [], done: new Set(), verified: new Set(), inflight: new Map(), pend: new Map(), bytesDone: 0,
    activeFg: 0, activeBg: 0, pumping: false,
    stallRounds: 0, progressMark: 0, lastProgressAt: Date.now(),
    complete: false, fh: null, lastTouch: Date.now(),
  };
  // 老会话（同进程复用）也补齐调度字段
  if (!s.pend) s.pend = new Map();
  if (!s.inflight) s.inflight = new Map();
  if (!s.verified) s.verified = new Set();
  if (!s.activeFg) s.activeFg = 0;
  if (!s.activeBg) s.activeBg = 0;
  if (!s.stallRounds) s.stallRounds = 0;
  if (s.progressMark == null) s.progressMark = s.done ? s.done.size : 0;
  s.lastProgressAt = s.lastProgressAt || Date.now();
  if (!s.logLines) s.logLines = [];
  if (!s.diag) s.diag = [];
  // 新一轮打开：上一轮的 prepare 如果还在后台跑，它看到 aborted 就会自行退出，
  // 不能把旧会话的 fh / faststart 结论写回这个会话。
  s.aborted = false;
  s.generation = (s.generation || 0) + 1;
  if (!s.log) s.log = (line) => {
    // 环形缓冲：只留最近 12 条，给播放页显示用
    s.logLines.push(`${new Date().toTimeString().slice(0, 8)} ${line}`);
    if (s.logLines.length > 20) s.logLines.shift();
    // 同时写进 node.log：诊断包里只有这份日志，页面日志会随页面关掉就没了
    try { console.log(`[play ${s.id}] ${line}`); } catch { /* ignore */ }
  };
  s.state = 'opening';
  s.lastTouch = Date.now();
  sessions.set(key, s);
  const opening = withTimeout(prepare(s), OPEN_TIMEOUT_MS,
    '连接 Steam 超时（网络或加速器问题），点重试再试一次')
    .then(() => {
      s.state = 'ready';
      s.opening = null;
      // 一就绪就开始后台全量缓存：不占前台带宽，但播完这遍文件就齐了
      enqueueFullCache(s);
      // 已经「整份缓存」的老文件也要过一遍 sha：坏块剔掉重新下，别让花屏留在盘上。
      // 但只验一次：验完把 `size:manifestId` 记进 meta，下次开同一个文件不再重算 ——
      // 否则每点一次播放就把 110 MB sha1 重新过一遍（真机实测 3.7 s CPU），
      // 手机还没开始播就先热了。
      if (s.complete) {
        // 先做容器自检：样本表不自洽的缓存不能当可播源，顺手触发一次修块
        inspectCache(s).catch(() => {});
        // 校验是后台活，出错绝不能冒到播放链路上（beta.44 就是这里炸了个 ReferenceError，
        // 变成一条「未处理的 Promise 拒绝」，顺带把记账也跳过了）
        if (shouldVerifyComplete(s)) bgVerify(s).catch(() => {});
      }
      return s;
    })
    .catch((e) => {
      // 超时后 prepare 可能还在跑：标记 aborted，setupFromFile 会在打开/写入前自行退出；
      // 同时只有当前 map 里还是这个会话时才删除，别把用户刚重试创建的新会话删掉。
      s.aborted = true;
      s.state = 'error';
      if (s.opening === opening) s.opening = null;
      if (sessions.get(key) === s) sessions.delete(key);
      if (s.fh) { try { s.fh.close(); } catch { /* ignore */ } s.fh = null; }
      throw e;
    });
  s.opening = opening;
  return opening;
}

function getSession(id) {
  return sessions.get(String(id)) || null;
}

/**
 * 分块调度器：前台 / 后台两条道，共用一个并发闸。
 *
 * 为什么不是「await 一块、再 await 下一块」：
 *   一块 1MB，弱网下拿到一块要等一整个 RTT（几十到几百毫秒），串行下载的总耗时是 RTT×块数。
 *   几百 MB 的高分辨率视频就是上千次 RTT —— 这才是「大视频一卡一卡」的真正原因。
 *   所以：播放要的块高优并行、后面几块提前排上（READAHEAD + SEEK_AHEAD），
 *   空闲带宽拿去把整个文件缓存下来（prio 0）。看完一次就是完整本地文件，第二次本地直读。
 */
function makeJob(chunk, prio) {
  return { chunk, prio, waiters: [] };
}

function waitJob(job) {
  return new Promise((resolve, reject) => job.waiters.push({ resolve, reject }));
}

function settleJob(job, err) {
  const ws = job.waiters || [];
  job.waiters = [];
  for (const w of ws) { if (err) w.reject(err); else w.resolve(); }
}

/**
 * 同优先级里取「离最近一次请求位置最近」的那块。
 *
 * 为什么不是只按 offset 从小到大：播放器打开文件时常先要一小段头部，确认容器后再掉头去要
 * 文件尾的 moov（moov 在文件尾的 mp4 全都这样）。上一轮 Range 留下的头部预读块还挂在
 * prio 1 队列里，如果只按 offset 取，这 6 条前台通道会继续啃头部，新请求的尾部块排到最后
 * —— 实测就是「首字节 6000 ms」（217 KB 的尾巴等了 6 秒）。
 * 后台补缓存（prio 0）仍按 offset 顺序取：那里没有人在等，顺序读盘最省。
 */
function takeJob(s, prio) {
  let best = null;
  const from = s.fgFrom;
  for (const job of s.pend.values()) {
    if (job.prio !== prio) continue;
    if (!best) { best = job; continue; }
    if (prio === 0 || from == null) {
      if (job.chunk.offset < best.chunk.offset) best = job;
      continue;
    }
    const d = Math.abs(job.chunk.offset - from);
    const bd = Math.abs(best.chunk.offset - from);
    if (d < bd || (d === bd && job.chunk.offset < best.chunk.offset)) best = job;
  }
  if (best) s.pend.delete(String(best.chunk.offset));
  return best;
}

function pump(s) {
  if (!s.pend || s.pumping || s.paused || s.aborted) return;
  s.pumping = true;
  try {
    while (s.pend.size) {
      if (s.activeFg + s.activeBg >= CHUNK_CONCURRENCY) break;
      let job = s.activeFg < FG_LANES ? takeJob(s, 1) : null;
      if (!job && s.activeBg < BG_LANES) {
        job = takeJob(s, 0);
        // 后台补缓存限速：预算不够就先放回队列，等额度攒够再开（避免大文件把带宽和 CPU 一起拉满）
        if (job) {
          const wait = bgBudget(s, job.chunk.size);
          if (wait > 0) {
            s.pend.set(String(job.chunk.offset), job);
            schedulePump(s, wait);
            break;
          }
        }
      }
      if (!job) break;
      runJob(s, job);
    }
  } finally {
    s.pumping = false;
  }
}

/** 令牌桶：返回还需要等多少毫秒（额度够用时扣掉并返回 0） */
function bgBudget(s, bytes) {
  const now = Date.now();
  if (!s.bgBucket) s.bgBucket = { t: now, bytes: BG_BURST_BYTES };
  const b = s.bgBucket;
  b.bytes = Math.min(BG_BURST_BYTES, b.bytes + ((now - b.t) / 1000) * BG_RATE_BPS);
  b.t = now;
  const need = bytes || 0;
  if (b.bytes >= need) { b.bytes -= need; return 0; }
  return Math.ceil(((need - b.bytes) / BG_RATE_BPS) * 1000);
}

function schedulePump(s, ms) {
  if (s.pumpTimer || s.paused) return;
  s.pumpTimer = setTimeout(() => {
    s.pumpTimer = null;
    pump(s);
  }, Math.max(20, ms));
  if (s.pumpTimer.unref) s.pumpTimer.unref();
}

function runJob(s, job, fetcher = downloadChunk) {
  const fg = job.prio === 1;
  if (fg) s.activeFg += 1; else s.activeBg += 1;
  const key = String(job.chunk.offset);
  const chunk = job.chunk;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (fg) s.activeFg -= 1; else s.activeBg -= 1;
    pump(s);
  };

  if (s.done.has(key)) { settleJob(job, null); release(); return; }

  s.inflight.set(key, job);
  fetcher(s, chunk)
    .then(async (data) => {
      if (!sessionAlive(s)) throw playbackAbortedError();
      if (!data || !data.length) throw new Error('内容分块为空');
      if (!sessionAlive(s)) throw playbackAbortedError();
      let fh = s.fh;
      if (!fh) {
        fh = await fsp.open(s.filePath, 'r+');
        // 等 open 期间会话可能已关闭：先检查，再决定是否发布到 s.fh
        if (!sessionAlive(s)) {
          try { await fh.close(); } catch { /* ignore */ }
          throw playbackAbortedError();
        }
        if (s.fh) {
          // readAt 并发打开了同一文件：保留它，关掉这次多开的句柄
          try { await fh.close(); } catch { /* ignore */ }
          fh = s.fh;
        } else {
          s.fh = fh;
        }
      }
      if (!sessionAlive(s)) throw playbackAbortedError();
      await fh.write(data, 0, data.length, chunk.offset);
      // 写盘期间 closeSession 可能已设置 aborted 并关闭句柄：绝不能再改 done/bytes/complete，
      // 也不能触发容器自检，否则已关闭会话会被重新写元数据或继续派生任务。
      if (!sessionAlive(s)) throw playbackAbortedError();
      s.done.add(key);
      s.verified.add(key);   // downloadChunk 已校验过 sha，从磁盘再读时不用重复算
      s.bytesDone += chunk.size;
      if (s.done.size >= s.chunks.length) {
        s.complete = true;
        // 刚补齐：做容器自检。重排不在这里做 —— 边播边重排会把播放源换掉、字节偏移对不上，
        // 播放器只能反复缓冲；等这批流播完（关播放页）或客户端明确来要时再排。
        s.faststartChecked = false;
        inspectCache(s).catch(() => {});
        // 队列里剩下的（理论上已全被 done 覆盖）也要放行，别让等着的请求永远挂住
        for (const j of s.pend.values()) settleJob(j, null);
        s.pend.clear();
      }
      saveSoon(s);
      noteChunkOk(s);
      settleJob(job, null);
    })
    .catch((e) => {
      const aborted = !!(s.aborted || (e && e.code === 'PLAYBACK_ABORTED')) || !sessionAlive(s);
      const err = aborted ? playbackAbortedError() : e;
      if (!aborted) {
        // 记下原因：sweep 判定「永久补不完」时要把它写进播放页日志，别只留一句「未知」
        s.lastError = e && e.message ? e.message : String(e);
        noteChunkFail(s);
      }
      // 关闭/作废也必须 settle，否则 waitJob / streamRange 会永远挂着
      settleJob(job, err);
    })
    .finally(() => {
      s.inflight.delete(key);
      release();
    });
}

/** 要一块数据：已在飞就等它，已在队列就提优先级，都没有就排上 */
function requestChunk(s, chunk, prio) {
  const key = String(chunk.offset);
  if (s.done.has(key)) return Promise.resolve();
  const flying = s.inflight && s.inflight.get(key);
  if (flying) return waitJob(flying);
  const queued = s.pend.get(key);
  if (queued) {
    if (prio > queued.prio) { queued.prio = prio; pump(s); }
    return waitJob(queued);
  }
  const job = makeJob(chunk, prio);
  s.pend.set(key, job);
  pump(s);
  return waitJob(job);
}

function ensureChunk(s, chunk, prio) {
  return requestChunk(s, chunk, prio == null ? 1 : prio);
}

/** 只排队不等待：把 [from, from+n) 的分块提前排上，下标自动截断 */
function prefetch(s, from, n, prio) {
  if (!s.pend || s.complete) return;
  const upto = Math.min(s.chunks.length, from + n);
  for (let i = Math.max(0, from); i < upto; i++) {
    const c = s.chunks[i];
    if (!c) continue;
    const key = String(c.offset);
    if (s.done.has(key) || (s.inflight && s.inflight.has(key))) continue;
    const q = s.pend.get(key);
    if (q) { if (prio > q.prio) q.prio = prio; continue; }
    s.pend.set(key, makeJob(c, prio));
  }
  pump(s);
}

/**
 * 会话是否还活着。
 * 流结束后的补齐是用定时器排的，等它到点时用户可能已经关掉播放页、会话被 sweep 收掉，
 * 这时再去排块会重新 open 一个已关闭的文件句柄、把没人要的块继续下下来。
 */
function sessionAlive(s) {
  return !!s && !s.aborted && sessions.get(s.id) === s;
}

function playbackAbortedError() {
  const e = new Error('播放会话已关闭');
  e.code = 'PLAYBACK_ABORTED';
  return e;
}

/** 安静一会儿之后再补整份缓存：播放流一结束就有机会接着补，不用等 5 分钟的 sweep */
function scheduleBgCatchup(s, delay) {
  if (s.paused || s.bgTimer || !sessionAlive(s)) return;
  s.bgTimer = setTimeout(() => {
    s.bgTimer = null;
    enqueueFullCache(s);
  }, Math.max(50, delay == null ? BG_IDLE_MS : delay));
  if (s.bgTimer.unref) s.bgTimer.unref();
}

/**
 * 把整个文件剩下的块排进后台队列：播一遍就攒成完整缓存，下次不用联网。
 *
 * 只在播放流安静下来之后才排（BG_IDLE_MS）。播放期间的按需块由 streamRange 的
 * READAHEAD / SEEK_AHEAD 覆盖，再并上一路全量会把大文件（几 GB 的高码率视频）
 * 的下载 + 解密 + sha1 全压到同一核，CPU 打满、发热、还抢播放器的带宽。
 */
function enqueueFullCache(s) {
  if (s.paused || !sessionAlive(s)) return;
  if (!s.pend || !s.chunks.length || s.complete || !s.client || !s.servers) return;
  // 有流在跑就别排：等它结束（serveMedia 的 finally 会重新叫一次）
  if (s.streams > 0) return;
  const quiet = Date.now() - (s.lastStreamAt || 0);
  if (quiet < BG_IDLE_MS) {
    scheduleBgCatchup(s, BG_IDLE_MS - quiet);
    return;
  }
  for (const c of s.chunks) {
    const key = String(c.offset);
    if (s.done.has(key) || s.pend.has(key) || (s.inflight && s.inflight.has(key))) continue;
    s.pend.set(key, makeJob(c, 0));
  }
  pump(s);
}

/**
 * 第一次取块彻底失败时做一次自查，把结论写进播放页日志。
 * steam-user 的 downloadChunk 在失败时只会给一句 eresult 名字（比如 "Fail"），
 * 看不出是解密密钥、CDN token 还是节点字段的问题，这里逐项探一遍。
 */
async function diagnose(s) {
  if (s.diagDone) return;
  s.diagDone = true;
  try {
    const steamjs = require('./steamjs');
    const logged = !!(s.client && s.client.steamID);
    if (s.log) s.log(`诊断：客户端${logged ? '已登录' : '未登录'}，候选节点 ${s.servers ? s.servers.length : 0} 个`);
    if (s.servers && s.servers[0] && s.log) {
      const srv = s.servers[0];
      s.log(`节点字段 ${Object.keys(srv).join(',')} · host=${srv.Host} tokenauth=${srv.usetokenauth}`);
    }
    if (s.chunks && s.chunks[0] && s.log) {
      const c = s.chunks[0];
      s.log(`首块 sha(${typeof c.sha})=${String(c.sha).slice(0, 10)} size=${c.size}`);
    }
    try {
      await s.client.getDepotDecryptionKey(steamjs.APP_ID, steamjs.DEPOT_ID);
      if (s.log) s.log('诊断：depot 解密密钥可用');
      s.diag.push('depot 密钥可用');
    } catch (e) {
      if (s.log) s.log(`诊断：depot 密钥失败（${e.message}${e.eresult !== undefined ? ' EResult=' + e.eresult : ''}）`);
      s.diag.push(`depot 密钥失败 ${e.message}${e.eresult !== undefined ? ' EResult=' + e.eresult : ''}`);
      // 再看一眼 Steam 到底回了什么：直发一次 ClientGetDepotDecryptionKey 把响应体读出来
      try {
        const SteamUser = require('steam-user');
        const EMsg = SteamUser.EMsg || require('steam-user/enums/EMsg.js');
        const body = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ timeout: true }), 10000);
          s.client._send(EMsg.ClientGetDepotDecryptionKey, { depot_id: steamjs.DEPOT_ID, app_id: steamjs.APP_ID }, (b) => {
            clearTimeout(timer);
            resolve(b || { empty: true });
          });
        });
        {
          const keys = Object.keys(body || {}).slice(0, 8).join(',');
          const line = `CM 原始响应 eresult=${body && body.eresult} 字段=${keys}${body && body.timeout ? '（超时无响应）' : ''}`;
          if (s.log) s.log('诊断：' + line);
          s.diag.push(line);
        }
      } catch (e2) {
        if (s.log) s.log('诊断：直发请求异常 ' + (e2 && e2.message));
      }
    }
  } catch (e) {
    if (s.log) s.log('诊断异常：' + (e && e.message));
  }
}

function chunkOnce(s, chunk) {
  const steamjs = require('./steamjs');
  const cdn = require('./cdn');
  return new Promise((resolve, reject) => {
    // 熔断：刚判定「网络拉不通」就别再一块一块地原地重连，
    // 直接快速失败，让播放器过几秒再来 —— 比连开几十条超时重连省 CPU 得多。
    const cool = (s.netCoolUntil || 0) - Date.now();
    if (cool > 0) {
      const e = new Error(`当前网络拉不到分块（连续失败，${Math.ceil(cool / 1000)} 秒后重试）`);
      // 标记：这不是「连接半死」，别让 downloadChunk 再去整条重连一次（那要等 30 秒）
      e.code = 'NET_COOL';
      reject(e);
      return;
    }
    let tries = 0;
    let sameNode = 0;
    let timer = null;
    let lastErr = null;
    const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
    // 重试用同一条 timer 槽：delay>0 时先等退避，再真正发请求
    const attempt = (delay) => {
      if (delay > 0) {
        clear();
        timer = setTimeout(() => { timer = null; attempt(0); }, delay);
        if (timer.unref) timer.unref();
        return;
      }
      const server = s.picker && s.picker.next();
      if (!server) { clear(); return reject(lastErr || new Error('没有可用的内容服务器')); }
      dropIdleIfStale();
      const t0 = Date.now();
      let settled = false;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clear();
        // 弱网下长时间没回音 = 这个节点走不通，换一个接着来
        if (s.picker) s.picker.fail(server, `timeout ${CHUNK_TIMEOUT_MS}ms`);
        tries += 1;
        if (tries < CHUNK_RETRY) return attempt(retryDelay(tries));
        reject(new Error('内容分块下载超时（当前网络太慢）'));
      }, CHUNK_TIMEOUT_MS);
      s.client.downloadChunk(steamjs.APP_ID, steamjs.DEPOT_ID, chunk.sha, server, (err, data) => {
        if (settled) return;
        settled = true;
        clear();
        lastChunkAt = Date.now();
        // sha1 已经在 chunkfetch 的解码步骤校验过（同一份数据、同一个 sha），这里不再重复算：
        // 边播边下时每 MB 一次全量 sha1 是白烧 CPU，而它本来就把主线程占住了。
        if (!err && data && data.length) {
          cdn.recordSuccess(server.Host, { bytes: data.length, ms: Date.now() - t0 });
          resolve(data);
          return;
        }
        // 连接被对端回收：节点没问题，清掉闲置连接再来一次，别把它判死。
        // 同一块最多原地重连 2 次，并且要退避一下 —— 之前是立刻重试 3 次，
        // 8 路并发 × 多块同时命中死连接时就是一场重连风暴（诊断包里几十条
        // 「cache*-tyo3 连接已失效（Request timed out）」就是这么刷出来的）。
        if (err && staleSocketError(err) && sameNode < 2) {
          sameNode += 1;
          if (s.log) s.log(`分块重连：${server.Host || '?'} 连接已失效（${err.message}），重建连接重试`);
          return attempt(RETRY_BASE_MS * sameNode);
        }
        lastErr = err || new Error('内容分块校验失败（CDN 返回的数据不完整）');
        // TLS 握手阶段被断开（加速器/VPN 没接管该域名、MTU 过大）看着像节点坏，
        // 其实是本地链路问题：照样换节点重试，但别把话说成「CDN 挂了」。
        const tlsDrop = netpref.isTlsHandshakeDrop(err);
        if (s.log) s.log(`分块重试：${server.Host || '?'} 失败（${lastErr.message}）${tlsDrop ? '，TLS 握手被中断' : ''}，换下一台节点`);
        // 数据对不上 sha 也算这台节点这一轮不行
        if (s.picker) s.picker.fail(server, lastErr.message);
        tries += 1;
        if (tries < CHUNK_RETRY) return attempt(retryDelay(tries));
        if (s.log) s.log(`分块彻底失败：${lastErr && lastErr.message}${lastErr && lastErr.eresult !== undefined ? ' EResult=' + lastErr.eresult : ''}`);
        diagnose(s).catch(() => {});
        // 直接给玩家看人话：原始报错是给日志的
        const shown = new Error(errors.humanizeMessage(lastErr));
        shown.code = lastErr.code || (tlsDrop ? 'TLS_DROP' : undefined);
        reject(shown);
      });
    };
    attempt(0);
  });
}

/**
 * 重连一次再取块。
 * steam-user 拉 depot 密钥走的是 CM 长连接；手机切网/挂加速器时这条连接会「半死」
 * —— Web API（取详情、manifest）还通，CM 请求却被回一个 Fail(EResult=2)，
 * 于是分块全挂、界面永远在拉流。这里在整块彻底失败后强制重连一次，再取一遍。
 */
async function resetClientForPlayback(s, fromClient) {
  if (!s || s.aborted) return;
  try {
    const packjob = require('./packjob');
    const cdn = require('./cdn');
    // 只清理本次会话用的那条连接：别的任务刚建好的新共享连接不能被旧会话踢掉。
    // 首次 prepare 时 prewarmKey 跑在 s.client 赋值之前，必须由调用方传入本次用的 client。
    const oldClient = fromClient || s.client || null;
    if (oldClient) packjob.resetSharedClient(oldClient);
    const client = await packjob.getSharedClient(() => {});
    if (s.aborted) return;
    s.client = client;
    await prewarmKey(client, s);
    if (s.aborted) return;
    const servers = await cdn.getOrderedServers(client, {});
    if (s.aborted) return;
    if (servers.length) {
      s.servers = servers;
      s.picker = new cdn.ServerPicker(servers);
    }
    if (s.log) s.log(`已重连 Steam 并重新排序节点（${servers.length} 个）`);
  } catch (e) {
    if (s.log) s.log(`重连 Steam 失败：${e && e.message}`);
  }
}

function downloadChunk(s, chunk) {
  return chunkOnce(s, chunk).catch(async (e) => {
    // 已关闭的会话不再重连/改共享连接，直接让等待方结束
    if (s && s.aborted) throw playbackAbortedError();
    // 熔断期内的快速失败不是连接问题：直接抛，别为它重连整条 Steam（30 秒白等）
    if (e && e.code === 'NET_COOL') throw e;
    // CM 连接「半死」只会回 eresult（"Fail"），这里给一次重连补救的机会
    if (s.clientReset) {
      if (s.resetPending) { try { await s.resetPending; } catch { /* ignore */ } }
      if (s.aborted) throw playbackAbortedError();
      throw e;
    }
    s.clientReset = true;
    if (s.log) s.log(`分块获取失败（${e && e.message}），重连 Steam 后重试`);
    s.resetPending = resetClientForPlayback(s);
    await s.resetPending;
    if (s.aborted) throw playbackAbortedError();
    return chunkOnce(s, chunk);
  });
}

async function readAt(s, pos, len) {
  if (!s || s.aborted) throw playbackAbortedError();
  // 用 r+ 打开：同一句柄后面还要按 chunk 写入，别开成只读
  if (!s.fh) {
    const fh = await fsp.open(s.filePath, 'r+');
    if (s.aborted) {
      try { await fh.close(); } catch { /* ignore */ }
      throw playbackAbortedError();
    }
    if (s.fh) {
      try { await fh.close(); } catch { /* ignore */ }
    } else {
      s.fh = fh;
    }
  }
  if (s.aborted) throw playbackAbortedError();
  const buf = Buffer.allocUnsafe(len);
  const r = await s.fh.read(buf, 0, len, pos);
  if (s.aborted) throw playbackAbortedError();
  return buf.subarray(0, r.bytesRead);
}

/** 等响应流把缓冲吐出去（write 返回 false 时用，避免内存被没发走的分块撑爆） */
function drain(res) {
  return new Promise((resolve) => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.once('drain', done);
    res.once('close', done);
  });
}

/** 把 [start,end] 按分块边下边写出去 */
async function streamRange(s, res, start, end, isClosed, onFirstByte) {
  const tStart = clock.nowMs();
  let pausedMs = 0;
  const waitDrain = async (r) => {
    const w0 = clock.nowMs();
    await drain(r);
    const w1 = clock.nowMs();
    const raw = Math.max(0, w1 - w0);
    let fz = 0;
    try { fz = Math.max(0, Math.min(raw, Number(freeze.frozenBetween(w0, w1)) || 0)); } catch { fz = 0; }
    pausedMs += raw - fz; // 客户端背压等待（常见于用户暂停播放）不计入有效拉流耗时
  };
  const activeMs = () => {
    const endAt = clock.nowMs();
    const raw = Math.max(0, endAt - tStart);
    let fz = 0;
    try { fz = Math.max(0, Math.min(raw, Number(freeze.frozenBetween(tStart, endAt)) || 0)); } catch { fz = 0; }
    return Math.max(0, Math.round(raw - fz - Math.min(raw - fz, pausedMs)));
  };
  let pos = start;
  let written = 0;
  let first = true;
  const expect = end - start + 1;
  let idx = chunkIndexAt(s.chunks, start);
  // 这条流还活着：后台整份缓存要让路（见 enqueueFullCache 的安静判定）
  s.lastStreamAt = Date.now();
  // 记下这次要的位置：取块调度按「离它最近」优先，避免上一轮留下的预读块把新请求饿死
  s.fgFrom = s.chunks[idx] ? s.chunks[idx].offset : start;
  // 开门就把一批块排上：第一块还在路上时，后面几块已经在并行下载
  prefetch(s, idx, SEEK_AHEAD_CHUNKS, 1);
  while (pos <= end && !isClosed()) {
    s.lastStreamAt = Date.now();
    const c = s.chunks[idx];
    if (!c) break;
    const key = String(c.offset);
    // 空隙：分块表没覆盖到 pos（offset 断档）。以前会直接把下一块的数据写到 pos 上，
    // 整条流的字节就此错位 —— 播放器读到的 moov 是错的，解析出天文 sampleCount 直接 OOM。
    // 现在宁可补零保持偏移不变，并把这件事记进日志，也不许静默错位。
    if (pos < c.offset) {
      const gap = Math.min(end + 1, c.offset) - pos;
      if (gap > 0) {
        // 空隙可能很大（分块表断档），按 1MB 一片补零，别一次 alloc 整段
        const pad = Buffer.alloc(Math.min(gap, 1024 * 1024));
        let left = gap;
        while (left > 0) {
          const n = Math.min(left, pad.length);
          if (!res.write(n === pad.length ? pad : pad.subarray(0, n))) await waitDrain(res);
          left -= n;
        }
        if (first) { first = false; if (onFirstByte) onFirstByte(); }
        written += gap;
        pos = c.offset;
        const msg = `拉流补偿：分块覆盖有 ${gap} 字节空隙（${pos - gap}-${pos - 1}），按零填充保持偏移`;
        s.lastError = msg;
        if (s.log) s.log(msg);
        if (s.diag) s.diag.push(msg);
        prefetch(s, idx, READAHEAD_CHUNKS, 1);
      }
    }
    if (!s.done.has(key)) await ensureChunk(s, c, 1);
    prefetch(s, idx + 1, READAHEAD_CHUNKS, 1);
    s.fgFrom = c.offset; // 读到哪里，前台的「最近请求位置」就跟到哪里
    const chunkBuf = await readChunkVerified(s, c);
    if (isClosed()) return { written, ms: activeMs(), aborted: true };
    // 在整块里切出这一小段：播放器常按 64KB 一个 Range 来要，但读盘按整块更划算
    const from = Math.max(pos, c.offset) - c.offset;
    const to = Math.min(end, c.offset + c.size - 1) - c.offset;
    if (to >= from) {
      const slice = chunkBuf.subarray(from, to + 1);
      if (!res.write(slice)) await waitDrain(res);
      if (first) { first = false; if (onFirstByte) onFirstByte(); }
      written += slice.length;
      pos = c.offset + to + 1;
    }
    idx += 1;
  }
  if (written !== expect && !isClosed()) {
    const msg = `拉流字节数不符：应发 ${expect}，实发 ${written}（分块 ${s.chunks.length} 个，size=${s.size}）`;
    s.lastError = msg;
    if (s.log) s.log(msg);
    if (s.diag) s.diag.push(msg);
  }
  return { written, ms: activeMs(), aborted: false };
}

/**
 * 读一整块并校验 sha。
 *
 * 磁盘上已有的块（上次没下完 / 来自 2.5.0 的老缓存）不一定可信：
 * 进程被杀、断电、CDN 给过脏数据都可能留下坏块。这里读一次、算一次 sha，
 * 对不上就把这块从 done 里剔掉重新下 —— 代价是每块多一次 sha1（1MB 约几毫秒），
 * 换来的是「宁可慢一点，也不把人卡在花屏上」。
 */
async function readChunkVerified(s, c) {
  const key = String(c.offset);
  let buf = await readAt(s, c.offset, c.size);
  if (s.verified.has(key)) return buf;
  if (buf.length === c.size && sha1Of(buf) === c.sha) {
    s.verified.add(key);
    return buf;
  }
  // 坏块：抹掉重新拉。两个流同时校验到同一坏块时，只有真正删掉 done 的那一个扣统计，
  // 否则 bytesDone 会被重复扣减，重下补齐后进度一直偏小。
  if (s.done.delete(key)) s.bytesDone = Math.max(0, s.bytesDone - c.size);
  s.complete = false;
  // 坏块说明现有缓存已经不可信，旧的 faststart 副本不能再用。
  dropFaststartState(s);
  saveSoon(s);
  await ensureChunk(s, c, 1);
  buf = await readAt(s, c.offset, c.size);
  if (buf.length === c.size && sha1Of(buf) === c.sha) {
    s.verified.add(key);
    return buf;
  }
  throw new Error('内容分块反复校验失败，当前网络给回的数据不可信');
}

/** 响应一个媒体请求（支持 Range / HEAD，边下边播的核心入口） */
async function serveMedia(id, req, res) {
  const t0 = Date.now();
  const s = await openSession(id);
  s.lastTouch = Date.now();
  // 客户端明确要求先播原始流（raw=1）：本会话即使已有 faststart 副本也先用原始 mp4。
  // 只有原始流真的播不了，客户端才会再请求 /api/play/faststart 重排后换源。
  const forceRaw = isForceRaw(req.url);
  if (forceRaw) {
    if (s.serveMode !== 'raw' && s.log) s.log('播放源：原始 mp4 分块流（客户端要求 raw=1，不用重排副本）');
    s.serveMode = 'raw';
  }
  // 有 faststart 副本就直接读本地整份文件：字节完全可控，不再依赖「按分块拼流」
  const fast = faststartPath(id);
  // 播放源在一个会话里只认一次，中途不再改主意：
  // 副本的索引在文件头、mdat 整体后移，跟原始 mp4 的字节位置不一样；播放器手里还按
  // 上一份文件算偏移，一旦在播到一半时换源，它读到的就是别的 box，甚至把 mdat 里的
  // 随机字节当成 stsz 的样本数（真机上就是 8×0x10000003 ≈ 2GB 的分配直接 OOM）。
  if (!s.serveMode) {
    s.serveMode = (await copyUsable(s, fast)) ? 'faststart' : 'raw';
    if (s.log) {
      s.log(`播放源：${s.serveMode === 'faststart' ? 'faststart 副本（索引在文件头）' : '原始 mp4 分块流'}`);
    }
  }
  if (s.serveMode === 'faststart') {
    if (statFile(fast)) return serveFileRange(req, res, fast, mimeOf(s.fileRel), s);
    // 副本中途被清掉了：本会话退回原始流，不再来回切
    s.serveMode = 'raw';
    s.copyChecked = '';
  }
  // 没有重排副本、但缓存已齐：先自检容器，样本表与文件长度对不上就拒发
  if (s.complete) {
    const ins = await inspectCache(s).catch(() => null);
    if (ins && !ins.ok) return refuseContainer(s, res);
  }
  // 原始流优先：播放页打开时不在后台抢 CPU/磁盘做重排；
  // 等客户端真的报错来 /api/play/faststart 时再重排。
  const total = s.size;
  const range = parseRange(req.headers.range, total);
  if (range === 'bad') {
    // 416 必须是可定位的：把原始 Range 和当前 size 记下来，避免只看到播放器一脸问号。
    if (s.log) s.log(`Range 被拒：${String(req.headers.range || '(无)')} size=${total}`);
    res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Accept-Ranges': 'bytes' });
    return res.end();
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : total - 1;
  // 头几条 Range 记进日志：出问题时能看出播放器到底在要哪一段、我们给了哪一段
  if (s.log && (s.reqLog || 0) < 6) {
    s.reqLog = (s.reqLog || 0) + 1;
    s.log(`Range ${start}-${end}${range ? '' : '（整份）'}`);
  }
  // 「等很久才开始播」要靠这条日志定位：首个字节迟迟不发，是等分块还是等自检一目了然
  let firstLogged = false;
  const noteFirstByte = () => {
    if (firstLogged) return;
    firstLogged = true;
    const ms = Date.now() - t0;
    if (ms < 1000) return;
    const msg = `起播慢：Range ${start}-${end} 首字节 ${ms}ms（缓存${s.complete ? '已齐' : ` ${Math.round((s.bytesDone / (s.size || 1)) * 100)}%`}）`;
    // 只记日志，不写 lastError：慢不等于错，别让页面把它当失败原因显示
    if (s.log) s.log(msg);
    if (s.diag) s.diag.push(msg);
  };
  const headers = {
    'Content-Type': mimeOf(s.fileRel),
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=600',
  };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();

  // 只能认 res 的 close / req 的 aborted。
  // 注意：GET 没有请求体，Node 14+ 在消息解析完就会给 req 发 'close'，
  // 之前用它当「客户端断开」，结果流刚开始就被当成已关闭，一个字节都不往外写
  // —— 现象就是未缓存视频永远停在“正在拉流”，而已缓存的（走 createReadStream）正常。
  let closed = false;
  res.on('close', () => { closed = true; });
  req.on('aborted', () => { closed = true; });

  // 诊断：这条 Range 期间进程吃了多少 CPU（解密、sha1、回填都在 Node 主线程上）。
  // 播放时 CPU 高但解码器是硬解，锅就在这条链路上，而不是没走 GPU。
  // 每个会话只记前 4 条，避免刷屏。
  const cpu0 = process.cpuUsage();
  // 计数在请求开始时就定下来：noteDone 跑在 finish/close 上，那时 finally 可能已经把
  // s.streams 减回去了，现读会把「两条并发」误判成「一条」
  s.streams = (s.streams || 0) + 1;
  const concurrent = s.streams > 1;
  let doneLogged = false;
  const noteDone = () => {
    if (doneLogged) return;
    doneLogged = true;
    if (!s.log || (s.diagReq || 0) >= 4) return;
    s.diagReq = (s.diagReq || 0) + 1;
    const d = process.cpuUsage(cpu0);
    // 进程 CPU 是整进程口径：同时还有别的 Range 在跑时两条会互相叠加（读数偏大），
    // 标出来，免得把并发重叠当成单条流的开销。
    const shared = concurrent ? '（含并发流，读数偏大）' : '';
    s.log(`Range ${start}-${end} 完成 ${Date.now() - t0}ms，进程 CPU ${Math.round((d.user + d.system) / 1000)}ms${shared}`);
  };
  res.on('finish', noteDone);
  res.on('close', noteDone);

  try {
    if (s.complete) {
      const rs = fs.createReadStream(s.filePath, { start, end });
      rs.once('data', noteFirstByte);
      pipeFileToResponse(rs, res);
      return;
    }
    const stats = await streamRange(s, res, start, end, () => closed, noteFirstByte);
    if (!closed) res.end();
    // 这条流到底喂得多快：播放器断开/读完时,一次算清楚「发了多少 MB、用了多久、平均多少 MB/s」，
    // 起播是不是被喂流卡住,看这一行就够,不用再靠 FPS 反推。
    if (stats && stats.written > 0 && s.log) {
      const sec = Math.max(1, stats.ms) / 1000;
      const mbs = (stats.written / 1048576 / sec).toFixed(2);
      const pct = Math.round((s.bytesDone / (s.size || 1)) * 100);
      s.log(
        `拉流汇总 ${start}-${end}：发 ${(stats.written / 1048576).toFixed(1)} MB / ${stats.ms} ms`
          + `（平均 ${mbs} MB/s${stats.aborted ? '，客户端提前断开' : ''}，缓存 ${pct}%）`,
      );
    }
  } catch (e) {
    s.lastError = e && e.message ? e.message : String(e);
    // 熔断期间播放器会每隔一两秒重试一次，同样的原因只记一遍，别把 node.log 刷满
    const nowMs = Date.now();
    const last = s.failLog;
    const dup = last && last.msg === s.lastError && nowMs - last.at < 5000;
    if (!dup) {
      s.failLog = { msg: s.lastError, at: nowMs };
      if (s.log) s.log(`拉流失败：${s.lastError}`);
      if (s.diag) s.diag.push(`拉流失败：${s.lastError}`);
    }
    // 分块失败时只能断开：浏览器会按原 Range 重试，换个节点接着来
    if (!closed) {
      try { res.destroy(); } catch { /* ignore */ }
    }
  } finally {
    finishMediaStream(s);
  }
}

/**
 * 一条播放流结束（播完、拖走或客户端断开）后的统一收尾。
 * 原始分块流（serveMedia）与本地整文件流（serveFileRange 的 faststart/音频）共用，
 * 保证 streams 计数、待刷新 manifest 和后台补齐的触发口径一致。
 */
function finishMediaStream(s) {
  if (!s) return;
  s.streams = Math.max(0, (s.streams || 1) - 1);
  s.lastStreamAt = Date.now();
  // 后台核对发现作者更新了、但当时正在播：现在流结束了再换，绝不截断正在读的文件
  if (s.refreshPending && s.streams === 0 && (s.activeFg || 0) + (s.activeBg || 0) === 0) {
    const want = s.refreshPending;
    s.refreshPending = null;
    if (s.log) s.log(`完整缓存：播放已结束，按新 manifest（${want}）刷新缓存`);
    s.revalidating = null;
    scheduleRevalidate(s);
  }
  // 这条流结束（播完、拖走、或客户端断开）：安静 8 秒后接着把整份补齐
  if (!s.complete) scheduleBgCatchup(s);
}

/** 后台重活的全局闸门：校验、自检这类「整文件过一遍 CPU」的事一次只跑一件 */
const bgGate = new Gate({
  concurrency: 1,
  // ffmpeg 重排自带 120 s 超时；闸门持有上限要比它长，否则正常在跑的重排会被判成「卡住」
  holdMs: 180 * 1000,
  onWarn: (m) => console.warn(`[videoplay] ${m}`),
});

/**
 * 后台重活统一入口：容器自检、faststart 重排这类「整文件过一遍」的事都必须走这里。
 *
 * 为什么「忙就让路」而不是排队：这些活有的是播放请求顺带触发的（客户端 2 秒轮询一次），
 * 排队会让请求一直挂着，几轮下来堆一串等待者；让路之后下一次轮询/补块自然重试，
 * 延迟可控、也不会把会话堆在内存里。
 *
 * @param {string} label
 * @param {() => Promise<any>} fn
 * @returns {Promise<{skipped:boolean, value?:any}>}
 */
async function bgHeavy(label, fn) {
  if (bgGate.busy) return { skipped: true };
  return { skipped: false, value: await bgGate.run(label, fn) };
}
const bgGateTick = setInterval(() => bgGate.checkStuck(), 30 * 1000);
if (bgGateTick.unref) bgGateTick.unref();

/** 整份 sha 校验的标记：换了 manifest / 重下了块就要重新验，否则一次就够 */
function verifyStampOf(s) {
  return `${s.size}:${s.manifestId || ''}`;
}

/** 完整缓存是否需要再来一遍整份 sha：只有「这份文件还没整份验过」时才需要 */
function shouldVerifyComplete(s) {
  return s.verifyStamp !== verifyStampOf(s);
}

/** 后台把整份缓存过的文件逐块校验一遍；发现坏块就剔掉重新下 */
async function bgVerify(s) {
  if (s.verifying) return;
  s.verifying = true;
  let sawBad = false;
  let aborted = false;
  const t0 = Date.now();
  let bytes = 0;
  try {
    // 走全局闸门：6 个会话同时开 6 份校验，等于把整个文件 sha1 六遍叠在播放上，
    // 手机端就是「后台很忙但界面在等」的那种烫。排队后总时长略长，峰值降到一份。
    await bgGate.run(`verify:${s.id}`, async () => {
      for (const c of s.chunks.slice()) {
        if (!sessions.has(s.id) || s.aborted) { aborted = true; return; } // 会话被关了就别继续读盘
        // 每块之后让出一次事件循环：sha1 是同步的，连着一整份跑会堵住播放请求的分发
        await new Promise((r) => setImmediate(r));
        const key = String(c.offset);
        if (s.verified.has(key) || !s.done.has(key)) continue;
        let buf;
        try { buf = await readAt(s, c.offset, c.size); } catch { aborted = true; return; }
        if (buf.length === c.size && sha1Of(buf) === c.sha) { s.verified.add(key); bytes += c.size; continue; }
        sawBad = true;
        // 坏块：撤销 done，重新排队；这时 complete 也要退回去，UI 才显示「后台缓存中」
        s.done.delete(key);
        s.bytesDone = Math.max(0, s.bytesDone - c.size);
        s.complete = false;
        // 旧 faststart 副本是从坏缓存重排出来的，必须一起作废，不能下一次继续下发。
        dropFaststartState(s);
        saveSoon(s);
        requestChunk(s, c, 0).catch(() => {});
      }
    });
  } catch { /* 闸门异常不该影响播放：没验完就不记账，下次再验 */ } finally {
    s.verifying = false;
  }
  // 整份验完、没有坏块：把标记写进 meta，之后开同一个文件不再重算 sha
  if (!aborted && !sawBad && s.complete) {
    s.verifyStamp = verifyStampOf(s);
    writeMetaNow(s);
  } else if (sawBad) {
    s.verifyStamp = '';
    writeMetaNow(s);
  }
  // 这条账要能看见：整份 sha 是在主线程上逐块算的，110 MB 大约 1~1.5 s CPU，
  // 只该出现一次（有 verifyStamp 之后不再跑）。日志里反复出现就说明标记没写住。
  if (bytes > 0 && s.log) {
    s.log(`整份校验：${(bytes / 1048576).toFixed(1)} MB / ${Date.now() - t0} ms`
      + `${sawBad ? '（发现坏块，已重新排队）' : '（已记账，下次不再重算）'}`);
  }
}

// ---------- 容器自检：样本表与文件长度不自洽，就不把这份文件当可播源 ----------
// moov 在文件尾的 mp4，播放器要先读尾部索引；服务端一旦把错位字节喂出去，
// Media3 会按伪造的 sampleCount 去 new long[count] → 2GB 分配 → OOM（有声无画）。
// 所以整份缓存完成后先读一遍 moov：结构与长度对不上就不下发，并且限次重下坏块。

/**
 * 对一个「已缓存完整」的会话做容器自检。
 * 结果按 size+manifestId 缓存；不作为就不阻塞调用方（内部 catch）。
 */
async function inspectCache(s) {
  if (!s || !s.complete || !(s.size > 0)) return null;
  const stamp = `${s.size}:${s.manifestId || ''}`;
  if (s.inspectResult && s.inspectStamp === stamp) return s.inspectResult;
  if (s.inspecting) return s.inspecting;
  // 多个会话同时「整文件解析 moov」会叠在一起烧 CPU，统一过闸门；忙就先返回 null，
  // 调用方本来就把 null 当「还没查完」，下一次补块/轮询会再来。
  if (bgGate.busy) return null;
  s.inspecting = (async () => {
    let r;
    try {
      const res = await bgHeavy(`inspect:${s.id}`, () => mp4check.inspectFile((pos, len) => readAt(s, pos, len), s.size));
      r = res.skipped ? null : res.value;
      if (!r) return null; // 闸门被别人占着：下次再来，别把「没查」写成结论
    } catch (e) {
      // 读不出来时不阻断播放：这条路径播放本身也会失败，交给播放器报错
      r = { ok: true, skipped: true, faststart: false, reason: `容器自检读取失败（已放行）：${e && e.message ? e.message : e}`, tracks: [] };
    }
    s.inspectResult = r;
    s.inspectStamp = stamp;
    if (!r.ok) {
      s.containerBad = true;
      s.containerReason = r.reason || '容器结构异常';
      if (s.log) s.log(`容器自检失败：${s.containerReason}`);
      if (s.diag) s.diag.push(`容器自检失败：${s.containerReason}`);
      repairContainer(s).catch(() => {});
    } else {
      s.containerBad = false;
      s.containerReason = '';
      if (r.skipped) {
        const why = r.reason || '未知原因';
        if (s.log) s.log(`容器自检跳过（已放行）：${why}`);
        if (s.diag) s.diag.push(`容器自检跳过：${why}`);
      } else if (s.log) {
        s.log(`容器自检通过：${r.tracks.length} 条轨，moov ${r.faststart ? '在文件头' : '在文件尾'}`);
      }
    }
    return r;
  })().finally(() => { s.inspecting = null; });
  return s.inspecting;
}

/**
 * 自检失败后的修复：逐块重算 sha，坏的剔掉重下，齐了再复检一次。
 * 每个文件最多两次（跨进程记在 meta 里），避免每次播放都把整部片子重下。
 */
async function repairContainer(s) {
  if (!s || s.repairing) return;
  if ((s.repairCount || 0) >= 2) {
    if (s.log) s.log('容器自检连续失败，已停止自动重下（源文件本身可能损坏）');
    return;
  }
  s.repairing = true;
  s.repairCount = (s.repairCount || 0) + 1;
  // 容器自检失败意味着缓存内容不可信；旧的 faststart 副本不能继续被 serveMedia 优先选中。
  dropFaststartState(s);
  saveSoon(s);
  try {
    if (s.log) s.log(`容器自检未通过，逐块核验并补下坏块（第 ${s.repairCount} 次）`);
    s.verified.clear();
    for (const c of s.chunks.slice()) {
      if (!sessions.has(s.id)) return;
      try { await readChunkVerified(s, c); } catch { return; }
    }
    // 复检：清掉缓存结果，强制重新解析一遍
    s.inspectResult = null;
    s.inspectStamp = '';
    const r = await inspectCache(s);
    if (r && !r.ok && s.diag) s.diag.push(`容器自检复检仍失败：${r.reason || '未知'}`);
  } finally {
    s.repairing = false;
  }
}

/** 容器结构不可信时拒绝下发：给播放端一个能看懂的错误，而不是一坨错位字节 */
function refuseContainer(s, res) {
  const msg = s.containerReason || '样本表与文件长度不一致';
  const body = JSON.stringify({ ok: false, error: `视频容器结构异常：${msg}` });
  if (s && s.log) s.log(`拒绝下发：${msg}`);
  try {
    res.writeHead(502, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch { /* 连接已断 */ }
}

// ---------- faststart 重排：moov 在文件尾的视频，先在本地把索引挪到文件头 ----------
// 背景：moov 在尾部的 mp4，播放器开播前必须先读文件最后那几十 KB。
// 尾部这段只要拿到的字节不对（节点回脏数据、范围算错、分块覆盖有空隙），
// 解析出来的 sampleCount 就会是天文数字，Media3 照它去分配 → OutOfMemoryError，
// 界面表现就是「有声音、没画面」。小文件直接在本地重排一遍，播放器只读文件头就够，
// 这条路径彻底不存在。
const faststartJobs = new Map();

// 重排不可行的几种终态：客户端要立刻知道「等下去也不会有副本」，
// 不能一直回 preparing 让它空等到 30s/120s 超时再退纯音频。
const FASTSTART_FAIL_TEXT = {
  'too-large': '视频超过 160MB，本机不做索引重排',
  'ffmpeg-missing': '内置 ffmpeg 不可用，无法重排索引',
  'remux-failed': '索引重排失败',
  'container-bad': '容器结构异常，重排没有意义',
};

function markFaststartFail(s, code, force) {
  // force 是客户端明确要求「再试一次」：允许覆盖一次非 force 的失败结论；
  // 但 force 自己失败后不再覆盖，免得 2 秒一轮的轮询把重排无限重跑。
  if (s.faststartFail && s.faststartFail.force) return;
  s.faststartFail = { code, text: FASTSTART_FAIL_TEXT[code] || '索引重排失败', force: !!force };
}

function kickFaststart(s) {
  if (!s || s.faststartChecked) return;
  s.faststartChecked = true;
  prepareFaststart(s).catch(() => {});
}

/** 同一条目还能不能再试重排：失败结论只允许被客户端的一次 force 覆盖 */
function canRetryFaststart(s, force) {
  return !s.faststartFail || (!!force && !s.faststartFail.force);
}

/** 副本状态 → 给客户端的三态：可播 / 继续等 / 别再等 */
function faststartStatus(s, usable) {
  if (usable) return { usable: true, failed: false, preparing: false, reason: '' };
  const fail = s.faststartFail || null;
  return {
    usable: false,
    failed: !!fail,
    preparing: !fail && !s.noFaststartNeeded && s.size > 0 && s.size <= FASTSTART_MAX,
    reason: fail ? fail.text : '',
  };
}

async function prepareFaststart(s, force) {
  const key = String(s.id);
  // 会话已经被关闭/替换时，旧的后台任务不能再生成副本（否则会把新会话的文件或
  // 新 manifest 的副本覆盖成上一版）。
  if (s.aborted || !sessionIsCurrent(s)) return false;
  // 已经判定做不成（ffmpeg 缺失、重排失败、文件过大）：同一份内容不再反复试
  if (!canRetryFaststart(s, force)) return false;
  if (faststartJobs.has(key)) return false;
  const copy = faststartPath(s.id);
  // 已有副本先判能不能用：能用就直接沿用。客户端 force 时会每 2 秒轮询一次，
  // 以前每次都把上一轮刚重排好的副本删掉重建，导致永远轮不到「可用」那一刻。
  if (statFile(copy)) {
    const usable = await copyUsable(s, copy);
    if (usable) {
      if (force && s.log) s.log('faststart：已有可用副本，直接沿用');
      return true;
    }
    try { fs.rmSync(copy, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(copy + COPY_MARK, { force: true }); } catch { /* ignore */ }
    s.copyChecked = '';
  }
  // force：播放器已经按原文件解析失败（比如索引里的样本数明显不对），
  // 不管 moov 在不在文件头，都让 ffmpeg 重写一份干净的索引。
  if (force) {
    s.serveMode = '';
    // 强制重排期间要让客户端继续轮询，别被之前的「moov 在文件头」结论劝退
    s.noFaststartNeeded = false;
  }
  // 体积是 manifest 一开始就确定的终态：不能等整份文件下载完才告诉客户端做不了。
  if (s.size > FASTSTART_MAX) {
    markFaststartFail(s, 'too-large', force);
    if (s.log) s.log(`faststart：文件 ${Math.round(s.size / 1024 / 1024)}MB 超过 ${Math.round(FASTSTART_MAX / 1024 / 1024)}MB，不重排`);
    return false;
  }
  if (!s.complete || !(s.size > 0)) return false;
  const ins = await inspectCache(s).catch(() => null);
  if (s.aborted || !sessionIsCurrent(s)) return false;
  if (ins && !ins.ok) {
    markFaststartFail(s, 'container-bad', force);
    if (s.log) s.log(`faststart：容器自检未通过（${ins.reason}），不重排`);
    return false;
  }
  faststartJobs.set(key, true);
  try {
    const head = ins ? null : await readAt(s, 0, Math.min(4096, s.size)).catch(() => null);
    const fast = ins ? !!ins.faststart : (head ? moovBeforeMdat(head) : null);
    if (fast === true && !force) {
      s.noFaststartNeeded = true;
      if (s.log) s.log('faststart：moov 已在文件头，不需要重排');
      return false;
    }
    if (s.log) s.log(force
      ? `faststart：按播放失败强制重排（moov ${fast ? '在文件头' : '在文件尾'}），让 ffmpeg 重写索引`
      : `faststart：moov 在 mdat 之后（判定=${fast}），开始本地重排`);
    // 重排会拉起 ffmpeg 子进程：多会话同时重排 + 下载任务解码就是「多核一起烧」。
    // 闸门忙就先不动手（客户端 2 秒轮询会再来），不要排队等。
    const heavy = await bgHeavy(`faststart:${s.id}`, () => runFaststartRemux(s, copy));
    if (heavy.skipped) {
      if (s.log) s.log('faststart：后台重活正在跑，稍后重试');
      return false;
    }
    const r = heavy.value;
    if (s.aborted || !sessionIsCurrent(s)) return false;
    if (r.ok) {
      s.copyChecked = '';
      s.faststartFail = null;
      // 打上版本标记：没有它的副本会被 copyUsable 判成旧版并删除
      try { fs.writeFileSync(copy + COPY_MARK, ''); } catch { /* ignore */ }
      if (s.diag) s.diag.push('播放源：已重排为 faststart 副本');
      if (s.log) s.log('faststart 重排完成，后续播放走本地副本');
    } else {
      markFaststartFail(s, r.reason || 'remux-failed', force);
      if (s.log) s.log(`faststart 重排失败（${r.reason || 'remux-failed'}），继续用原始 mp4 边下边播`);
    }
    return r.ok;
  } finally {
    faststartJobs.delete(key);
  }
}

/** 只用本地文件重排，不联网：-c copy 不重编码，几 MB 的壁纸几百毫秒 */
function runFaststartRemux(s, out) {
  return new Promise((resolve) => {
    const tmp = `${out}.${Date.now()}.tmp`;
    let cp = null;
    try {
      const videoMod = require('./video');
      const ffmpeg = videoMod.findFfmpeg();
      if (!ffmpeg) return resolve({ ok: false, reason: 'ffmpeg-missing' });
      const guard = typeof videoMod.inputGuardFor === 'function' ? videoMod.inputGuardFor(s.filePath) : (videoMod.INPUT_GUARD || []);
      cp = require('child_process').spawn(ffmpeg, [
        ...guard,
        '-y', '-loglevel', 'error',
        '-i', s.filePath,
        '-map', '0:v:0', '-map', '0:a?',
        '-c', 'copy',
        // 丢掉原文件的编辑列表：这几个条目就是死在 elst 的条目数上，
        // 副本里没有 edts，播放器走到 parseEdts 也没东西可读。
        '-use_editlist', '0',
        '-movflags', '+faststart',
        '-f', 'mp4', tmp,
      ], { windowsHide: true, timeout: 120 * 1000, env: mediasandbox.childEnv(), shell: false });
    } catch { return resolve({ ok: false, reason: 'remux-failed' }); }
    const fail = () => {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      resolve({ ok: false, reason: 'remux-failed' });
    };
    cp.on('error', fail);
    cp.on('close', (code) => {
      if (code !== 0) return fail();
      // 生成期间会话被关掉/换掉了：临时文件不能 rename 成正式副本，否则新会话会播到旧索引。
      if (s.aborted || !sessionIsCurrent(s)) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        return resolve({ ok: false, reason: 'stale-session' });
      }
      try {
        if (!fs.statSync(tmp).size) return fail();
        fs.renameSync(tmp, out);
        // 紧跟 rename 写标记，别留出「副本已出现但还没有标记」的窗口，
        // 否则并发的 copyUsable 会把刚重排好的副本当成旧版删掉
        try { fs.writeFileSync(out + COPY_MARK, ''); } catch { /* ignore */ }
        resolve({ ok: true });
      } catch { fail(); }
    });
  });
}

/**
 * GET /api/play/faststart?id=…
 * 播放器报错后客户端来问「能不能重排一份索引在头的副本」：
 * 未缓存完整就先催后台补块（preparing），齐了立刻开始重排。
 */
async function ensureFaststart(id, force) {
  const s = await openSession(id);
  s.lastTouch = Date.now();
  enqueueFullCache(s);
  const has = !!statFile(faststartPath(id));
  // 体积终态先判：大文件即使还没缓存完，也没必要让客户端等 30/120 秒再失败。
  if (s.size > FASTSTART_MAX) markFaststartFail(s, 'too-large', force);
  if (s.faststartFail && (!force || s.faststartFail.force)) {
    const st = faststartStatus(s, false);
    return {
      ok: false, failed: true, preparing: false, serve: 'raw',
      reason: st.reason, code: (s.faststartFail && s.faststartFail.code) || '', size: s.size,
    };
  }
  if (!s.complete) {
    return {
      ok: false, preparing: true, reason: 'cache-incomplete',
      size: s.size, bytes: Math.min(s.bytesDone, s.size),
    };
  }
  // 重排之前先自检：源容器本身不自洽，重排只会产出一份同样坏的副本
  const ins = await inspectCache(s).catch(() => null);
  if (ins && !ins.ok) {
    return {
      ok: false, serve: 'raw', containerBad: true,
      reason: ins.reason || '容器结构异常', size: s.size,
    };
  }
  if (!has || force) prepareFaststart(s, force).catch(() => {});
  // 副本必须自检通过才认（重排可能产出同样坏的索引），不通过就删掉继续走原始流
  const usable = await copyUsable(s, faststartPath(id));
  // 客户端收到 serve=faststart 会重新 prepare 一份新媒体项，等于从头开播，
  // 这时候放开「一会话一源」的锁是安全的；还在播的旧加载已经死了。
  if (usable) s.serveMode = 'faststart';
  const st = faststartStatus(s, usable);
  if (st.failed) {
    // 终态：明确告诉客户端别再等了，直接按原因处理（退纯音频或报错）
    return {
      ok: false, failed: true, preparing: false, serve: 'raw',
      reason: st.reason, code: (s.faststartFail && s.faststartFail.code) || '', size: s.size,
    };
  }
  return {
    ok: true,
    preparing: st.preparing,
    serve: usable ? 'faststart' : 'raw',
    // force 重排时不再用「moov 在文件头」劝客户端放弃：这个结论来自结构自检，
    // 跟「播放器解析失败」并不矛盾（索引可能语义上就是坏的）。
    noFaststart: force ? false : !!s.noFaststartNeeded,
    size: s.size,
  };
}

/** 给页面用的状态摘要 */
function metaOf(s) {
  const hasFast = !!statFile(faststartPath(s.id));
  return {
    ok: true,
    id: s.id,
    title: s.title || '',
    preview: s.preview || '',
    size: s.size,
    bytes: Math.min(s.bytesDone, s.size),
    complete: !!s.complete,
    caching: !s.complete && !!(s.pend && s.pend.size),
    // 最近一次「边下边播」失败的原因：让播放端能给出真实原因，而不是干转圈
    lastError: s.lastError || '',
    log: (s.logLines || []).slice(-12),
    diag: (s.diag || []).slice(-3),
    file: s.fileRel || '',
    // 播放源：faststart 副本（本地整份、索引在头）优先；没有才继续边下边播原始 mp4
    serve: s.serveMode || (hasFast ? 'faststart' : 'raw'),
    faststart: hasFast,
    noFaststart: !!s.noFaststartNeeded,
    // 容器自检结果：null=还没查完（或还没缓存齐），false 时页面直接显示原因
    containerOk: s.inspectResult ? !!s.inspectResult.ok : null,
    containerBad: !!s.containerBad,
    containerReason: s.containerReason || '',
  };
}

async function closeSession(s) {
  // 让仍在后台跑的 prepare/faststart/音频任务看到终止标记，别再操作已关闭会话的文件。
  s.aborted = true;
  // 立刻叫醒所有等块的请求：排队中的任务不会再有 pump 来消费，在飞任务也可能卡在网络；
  // 不 settle 的话 streamRange 会一直挂住。
  const abortErr = playbackAbortedError();
  if (s.pend) {
    for (const j of s.pend.values()) settleJob(j, abortErr);
    s.pend.clear();
  }
  if (s.inflight) {
    for (const j of s.inflight.values()) settleJob(j, abortErr);
  }
  cancelAudioJob(s.id);
  if (s.fh) { try { await s.fh.close(); } catch { /* ignore */ } s.fh = null; }
  if (s.bgTimer) { clearTimeout(s.bgTimer); s.bgTimer = null; }
  if (s.pumpTimer) { clearTimeout(s.pumpTimer); s.pumpTimer = null; }
  if (s.saveTimer) { clearTimeout(s.saveTimer); s.saveTimer = null; writeMetaNow(s); }
}

async function sweep() {
  const now = Date.now();
  for (const [key, s] of sessions) {
    if (s.state === 'opening') continue;
    // 还没缓存完就先不收：让后台缓存一路跑到底（用户明确要「尽量全量缓存」）。
    // 但「永久补不完」的条目（作者删条目、账号失去权限、depot 密钥永久不可用、CDN 一直回错数据）
    // 不能无限重排：每轮看 done 有没有增长，连续 STALL_ROUNDS 轮零进展就关会话。
    // 判据用「有没有新块」，不用「有没有报错」：断网恢复能续传的会话下一轮就会有新块，计数自动清零。
    if (!s.complete && s.client && s.servers && !s.paused) {
      const doneNow = s.done.size;
      if (doneNow > (s.progressMark || 0)) {
        s.progressMark = doneNow;
        s.stallRounds = 0;
        s.lastProgressAt = now;
      } else {
        s.stallRounds = (s.stallRounds || 0) + 1;
      }
      if (s.stallRounds >= STALL_ROUNDS) {
        if (s.log) {
          s.log(`连续 ${s.stallRounds} 轮没有新块，停止后台补块（${s.bytesDone}/${s.size}，最后错误：${s.lastError || '未知'}）`);
        }
        sessions.delete(key);
        await closeSession(s);
        continue;
      }
      enqueueFullCache(s);
      continue;
    }
    // 被关掉的播放页（paused）不再补块：静置 1 分钟后直接收掉会话
    if (s.paused) {
      if (now - (s.lastTouch || 0) > 60 * 1000) {
        sessions.delete(key);
        await closeSession(s);
      }
      continue;
    }
    if (now - (s.lastTouch || 0) < IDLE_CLOSE_MS) continue;
    sessions.delete(key);
    await closeSession(s);
  }
}

const sweeper = setInterval(sweep, SWEEP_MS);
if (sweeper.unref) sweeper.unref();

// ---------- 音频兜底：视频里的音轨平台解不了时，用内置 ffmpeg 抽成 AAC ----------
// 原生播放器（Media3）硬解失败会先回退软解；软解也解不了音轨时（少数 vorbis/opus/ac3 之类），
// 客户端来要这一份「只含音轨」的 m4a，画面照常播、声音从这条流走。
const audioJobs = new Map(); // id -> { cp, tmp, out }
const AUDIO_WAIT_MS = 3000; // 抽音轨很快，首次请求先等一小会儿，减少客户端拿到 202 再重试

/** 取消某条目的抽音轨任务；换 manifest/关会话时旧任务不能再覆盖新会话的 audio.m4a */
function cancelAudioJob(id) {
  const job = audioJobs.get(String(id));
  if (!job) return;
  audioJobs.delete(String(id));
  try { if (job.cp) job.cp.kill('SIGKILL'); } catch { /* ignore */ }
  try { fs.rmSync(job.tmp, { force: true }); } catch { /* ignore */ }
}


/** 单文件按 Range 输出（音频兜底专用，内容已经在本地） */
function pipeFileToResponse(stream, res) {
  const stop = () => { try { stream.destroy(); } catch { /* ignore */ } };
  res.once('close', stop);
  res.once('error', stop);
  stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
  stream.pipe(res);
}

function serveFileRange(req, res, file, contentType, session) {
  let st = null;
  try { st = fs.statSync(file); } catch { /* ignore */ }
  if (!st || !st.isFile() || st.size <= 0) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not Found');
  }
  const total = st.size;
  const range = parseRange(req.headers.range, total);
  if (range === 'bad') {
    console.warn(`[play] Range 被拒：${String(req.headers.range || '(无)')} size=${total}`);
    res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Accept-Ranges': 'bytes' });
    return res.end();
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : total - 1;
  const headers = {
    'Content-Type': contentType,
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=600',
  };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();
  let released = false;
  const releaseStream = () => {
    if (released || !session) return;
    released = true;
    finishMediaStream(session);
  };
  if (session) {
    session.streams = (session.streams || 0) + 1;
    session.lastStreamAt = Date.now();
    res.once('finish', releaseStream);
    res.once('close', releaseStream);
  }
  const stream = fs.createReadStream(file, { start, end });
  pipeFileToResponse(stream, res);
}

function startAudioJob(id, filePath, out, generation) {
  const key = String(id);
  if (audioJobs.has(key)) return true;
  const tag = { id: key, gen: generation, cp: null, tmp: '', out };
  const done = () => {
    // 只有当前任务才能删 map；被 cancelAudioJob 取消后，旧 close 回调不能删掉新任务。
    if (audioJobs.get(key) === tag) audioJobs.delete(key);
  };
  audioJobs.set(key, tag);
  try {
    // 上次异常退出可能留下零字节 audio.m4a；Windows 上 rename 覆盖它会失败，
    // 不清理就会每次都「抽完了但文件一直不可用」。
    try {
      const st = fs.statSync(out);
      if (st.isFile() && st.size === 0) fs.rmSync(out, { force: true });
    } catch { /* 没有旧文件 */ }
    const videoMod = require('./video');
    const ffmpeg = videoMod.findFfmpeg();
    if (!ffmpeg) { done(); return false; }
    const tmp = `${out}.${process.pid}.${Date.now()}.tmp`;
    tag.tmp = tmp;
    const guard = typeof videoMod.inputGuardFor === 'function' ? videoMod.inputGuardFor(filePath) : (videoMod.INPUT_GUARD || []);
    const cp = require('child_process').spawn(ffmpeg, [
      // 与转码共用一套输入侧加固：不读 stdin、只认本地文件类协议、按扩展名锁定解复用器
      ...guard,
      '-y', '-loglevel', 'error',
      '-i', filePath,
      '-vn', '-map', '0:a:0',
      '-c:a', 'aac', '-b:a', '192k',
      '-f', 'mp4', tmp,
    ], { windowsHide: true, timeout: 60 * 1000, env: mediasandbox.childEnv(), shell: false });
    tag.cp = cp;
    const stale = () => {
      // 会话换了 generation 或已经被关闭：旧任务绝不能 rename 成新的 audio.m4a。
      const s = sessions.get(key);
      if (s && generation != null && s.generation !== generation) return true;
      return s ? s.aborted === true : false;
    };
    cp.on('error', () => {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      done();
    });
    cp.on('close', (code) => {
      try {
        if (audioJobs.get(key) !== tag || stale()) {
          try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
          return;
        }
        if (code === 0) {
          try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
          fs.renameSync(tmp, out);
        } else {
          fs.rmSync(tmp, { force: true });
        }
      } catch { /* ignore */ }
      done();
    });
    return true;
  } catch {
    done();
    return false;
  }
}

/**
 * GET /api/play/audio?id=…
 * - 已经抽过：按 Range 直接给 m4a
 * - 视频还没缓存完整 / 正在抽：202 + { preparing: true }，客户端过几秒再来
 */
async function serveAudioFallback(id, req, res) {
  const s = await openSession(id);
  s.lastTouch = Date.now();
  const out = path.join(playDir(id), 'audio.m4a');
  let ready = false;
  try {
    const st = fs.statSync(out);
    ready = st.isFile() && st.size > 0;
  } catch { ready = false; }
  if (ready) return serveFileRange(req, res, out, 'audio/mp4', s);
  const preparing = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (!s.complete) {
    res.writeHead(202, preparing);
    return res.end(JSON.stringify({ preparing: true, reason: 'cache-incomplete' }));
  }
  const started = audioJobs.has(id) || startAudioJob(id, s.filePath, out, s.generation);
  if (!started) {
    res.writeHead(503, preparing);
    return res.end(JSON.stringify({ error: 'ffmpeg-missing' }));
  }
  // 刚起任务时音频往往只差几百毫秒；先等一小会儿，能直接返回文件就别让客户端吃 202。
  const deadline = Date.now() + AUDIO_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (statFile(out)) return serveFileRange(req, res, out, 'audio/mp4', s);
  }
  res.writeHead(202, preparing);
  res.end(JSON.stringify({ preparing: true }));
}

/**
 * 停掉某个条目的后台补块：用户关掉播放页就别再偷偷下流量了。
 * 已经在飞的分块会自然结束，之后不再排新的；再打开播放时会自动 resume。
 */
function pauseSession(id) {
  const key = String(id);
  const s = sessions.get(key);
  if (!s) return false;
  s.paused = true;
  if (s.pend) s.pend.clear();
  // 播放暂停/关页时把解码窗口结掉，避免空闲墙钟被算进下一窗口的吞吐与限速自检
  try { require('./chunkfetch').flushDecodeStats('播放暂停'); } catch { /* 诊断失败不影响播放 */ }
  // 定时器也要停：暂停期间不该再被定时唤醒去排队
  if (s.bgTimer) { clearTimeout(s.bgTimer); s.bgTimer = null; }
  if (s.pumpTimer) { clearTimeout(s.pumpTimer); s.pumpTimer = null; }
  // 页面关了，这次「固定播放源」的会话结束：下次打开重新按当时的文件情况选源
  s.serveMode = '';
  s.reqLog = 0;
  return true;
}

/** 重新开始补块（打开播放页时调用） */
function resumeSession(id) {
  const key = String(id);
  const s = sessions.get(key);
  if (!s) return false;
  s.paused = false;
  enqueueFullCache(s);
  return true;
}

/** 播放缓存的统计：列一下 <输出目录>/play 下每个条目占多大、缓存到多少 */
function cacheList() {
  const root = path.dirname(playDir('0'));
  let names = [];
  try { names = fs.readdirSync(root); } catch { return { root, total: 0, items: [] }; }
  const items = [];
  let total = 0;
  for (const name of names) {
    const dir = path.join(root, name);
    let st;
    try { st = fs.statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    let bytes = 0;
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { /* ignore */ }
    for (const f of ['video.mp4', 'audio.m4a', 'video-play.mp4', 'meta.json']) {
      try { bytes += fs.statSync(path.join(dir, f)).size; } catch { /* ignore */ }
    }
    // 稀疏文件的 st.size 是逻辑长度（预分配过），真实占用要看「下完的分块」加总
    const chunks = Array.isArray(meta.chunks) ? meta.chunks : [];
    const done = new Set((meta.done || []).map((o) => String(o)));
    let doneBytes = 0;
    for (const c of chunks) if (done.has(String(c.offset))) doneBytes += Number(c.size) || 0;
    const totalBytes = Number(meta.size) || 0;
    items.push({
      id: name,
      title: meta.title || '',
      size: totalBytes,
      bytes: doneBytes,
      complete: chunks.length > 0 && doneBytes >= totalBytes,
      updatedAt: Number(meta.updatedAt) || st.mtimeMs || 0,
    });
    total += Math.max(bytes, doneBytes);
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return { root, total, items };
}

/** 删掉某个条目的播放缓存（在用的先把会话关掉、句柄释放再删） */
async function clearCache(id) {
  if (id !== undefined && id !== null) {
    const key = String(id);
    const s = sessions.get(key);
    if (s) { try { await closeSession(s); } catch { /* ignore */ } sessions.delete(key); }
    fs.rmSync(playDir(key), { recursive: true, force: true });
    return true;
  }
  for (const [key, s] of Array.from(sessions)) {
    try { await closeSession(s); } catch { /* ignore */ }
    sessions.delete(key);
  }
  fs.rmSync(path.dirname(playDir('0')), { recursive: true, force: true });
  return true;
}

/** 账号退出/切换时关闭全部播放会话（保留磁盘缓存，只释放句柄与在途任务） */
async function closeAllSessions() {
  const list = Array.from(sessions.entries());
  for (const [key, s] of list) {
    sessions.delete(key);
    try { await closeSession(s); } catch { /* ignore */ }
  }
  return list.length;
}

/** 有没有正在往外发字节的播放流（启动预热之类的后台活要给它让路） */
function activeStreams() {
  let n = 0;
  for (const s of sessions.values()) n += Math.max(0, s.streams || 0);
  return n;
}

module.exports = {
  openSession, getSession, serveMedia, metaOf, closeSession, closeAllSessions, isForceRaw,
  pickVideoFile, parseRange, playDir, normalizeChunks,
  serveAudioFallback, cacheList, clearCache, pauseSession, resumeSession,
  ensureFaststart, faststartPath,
  // 给测试用的内部件：副本作废、终态判定
  setupFromFile, invalidateFaststart, dropFaststartState, markFaststartFail, canRetryFaststart, faststartStatus,
  prepareFaststart, manifestCheckDue,
  // 播放取流的策略件（测试用）：后台补齐闸门、令牌桶、退避、熔断
  enqueueFullCache, bgBudget, retryDelay, noteChunkFail, noteChunkOk, downloadChunk,
  __bgHeavy: bgHeavy, __bgGate: bgGate,
  evictForCapacity, MAX_PLAY_SESSIONS, activeStreams,
  // 测试专用：把假会话挂进 sessions，才能验证「会话还活着才排块」这条闸
  _registerTestSession(s) {
    sessions.set(String(s.id), s);
    return () => { if (sessions.get(String(s.id)) === s) sessions.delete(String(s.id)); };
  },
  CHUNK_RETRY, RETRY_BASE_MS, RETRY_MAX_MS, BG_IDLE_MS, BG_RATE_BPS, NET_COOL_MS,
  // 测试用：取块调度（「离最近请求位置最近」的排序）
  _takeJob: takeJob, _makeJob: makeJob, __runJob: runJob,
  _resetClientForPlayback: resetClientForPlayback,
  // 测试用：「整份 sha 验过没有」的判定（有标记就别每次开播重算 110 MB）
  _shouldVerifyComplete: shouldVerifyComplete, _verifyStampOf: verifyStampOf,
  // 测试用：真跑一遍整份校验（这条后台路径以前只被人眼看过，beta.44 就在里面漏了一个未声明变量）
  _bgVerify: bgVerify, _sessions: sessions,
  // 测试用：manifest 快照（二次打开省掉「取节点 + 取 manifest」那两个大延迟）
  _memoGet: memoGet, _memoPut: memoPut,
  _clearMemo() { manifestMemo.clear(); },
  MANIFEST_MEMO_TTL_MS, MANIFEST_MEMO_MAX,
  // 测试用：本地整文件 Range 的计数与读流释放
  _serveFileRangeForTest: serveFileRange,
};
