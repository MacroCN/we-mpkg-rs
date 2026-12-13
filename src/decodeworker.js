/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 解码线程：只做「密文分块 → 明文」，不碰网络、不碰磁盘、不碰 Steam 会话。
 *
 * 为什么整条链都放进来（解密 → 解压 → sha1）：
 * 这三段都是纯 CPU（设备实测 AES 3.8 / LZMA 69 / sha1 1.2 ms/MB），
 * 留在 Node 主线程就是「一个大核被钉满、界面卡、手机烫」。
 * 放在线程里，主线程只剩收包和落盘，两条线程还能分散到不同核。
 *
 * 覆盖的容器：VZip（LZMA，主力）与 VZstd（zstd，占现在内容分块的大头）。
 * 只剩 ZIP 分块仍回主线程解 —— 它本来就只要 1 ms/MB 量级，且 steam-user 的
 * 实现绑在自己的模块上，搬进来要连带整包依赖，不值。
 *
 * 依赖刻意保持很轻：steam-crypto（16 ms）+ ./vzip（20 ms 级），
 * 不引入 steam-user 那一大坨。
 */

const { parentPort } = require('worker_threads');
const fs = require('fs');
const crypto = require('crypto');
const SteamCrypto = require('@doctormckay/steam-crypto');
const vzip = require('./vzip');
const vzstd = require('./vzstd');

const hr = () => Number(process.hrtime.bigint()) / 1e6;

/**
 * 回传结果是整个进程里最热的拷贝：每块 1 MB，36 MB/s 的下载速度下就是每秒几十 MB
 * 的临时内存，主线程的 GC 全被这些垃圾喂饱了（诊断包里 V8 平台线程占 Node CPU 的 46%）。
 * 独占的 ArrayBuffer 直接转移（零拷贝）；小 buffer（来自 Node 的 8 KB 池）不能转移，
 * 退回普通拷贝 —— 不能因为省一次拷贝把整条解码链弄挂。
 */
/** 线程自己的输出缓冲池：不再把解出来的明文送回主线程，就不用每块新分配 1 MB */
// 线程自己那个 isolate 的 GC 计数：V8 平台线程是跨 isolate 共享的，
// 主线程的 perf_hooks 看不到 worker 的回收，只能让它自己数、自己报。
let wgc = { scav: 0, step: 0, ms: 0 };
try {
  const { PerformanceObserver } = require('perf_hooks');
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      const k = (e.detail && e.detail.kind) !== undefined ? e.detail.kind : e.kind;
      if (k === 1) wgc.scav += 1;
      else if (k === 4) wgc.step += 1;
      wgc.ms += Number(e.duration) || 0;
    }
  }).observe({ entryTypes: ['gc'] });
} catch { /* ignore */ }

const outPool = new Map();
function takeOut(size) {
  const arr = outPool.get(size);
  if (arr && arr.length) return arr.pop();
  return null;
}
function giveOut(buf) {
  if (!buf || !buf.length) return;
  const arr = outPool.get(buf.length) || [];
  if (arr.length >= 4) return;
  arr.push(buf);
  outPool.set(buf.length, arr);
}

/** 定位写：写到 offset 处，写不满就继续写（和主线程那条路一样的语义） */
function writeAll(fd, buf, offset) {
  return new Promise((resolve, reject) => {
    let done = 0;
    const next = () => {
      fs.write(fd, buf, done, buf.length - done, offset + done, (err, n) => {
        if (err) return reject(err);
        if (!n) return reject(new Error('分块写入 0 字节'));
        done += n;
        if (done < buf.length) return next();
        resolve(done);
      });
    };
    next();
  });
}

function postTransfer(msg, bufs) {
  const list = [];
  for (const b of bufs) {
    if (!b || !b.buffer) continue;
    if (b.buffer.detached) continue;
    // 只有「视图恰好覆盖整个 ArrayBuffer」才能转移，否则会带走别的数据
    if (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength && !list.includes(b.buffer)) list.push(b.buffer);
  }
  if (!list.length) { parentPort.postMessage(msg); return; }
  try { parentPort.postMessage(msg, list); }
  catch { parentPort.postMessage(msg); }
}

/** 预热：把 wasm 模块在第一条任务之前就载好，避免第一块多花几十毫秒 */
vzip.lzmaWasm();
vzstd.warm();

/**
 * 任务串行化：一个 worker 同时只该有一块在处理（池子也是这么派发的），
 * 但 handler 里 now 有 await（VZstd 要等 wasm 初始化），这一瞬间如果又来一条消息，
 * 直接并发处理会打乱「按 slot 记账」的前提，所以用一条 promise 链排队。
 */
let chain = Promise.resolve();

parentPort.on('message', (msg) => {
  chain = chain.then(() => handle(msg)).catch(() => { /* 上报已在 handle 里做过 */ });
});

/**
 * 本线程的 tid（Linux 的 /proc/thread-self 指向「当前线程」，不是进程）。
 * 报给主线程后，CPU 线程日志才能把「解码」和 libuv 的磁盘 I/O 池分开：
 * 两者 comm 都继承主线程的 node-main，光看名字永远分不清谁在烧核。
 */
function selfTid() {
  try { return Number(fs.readFileSync('/proc/thread-self/stat', 'utf8').split(' ')[0]) || 0; } catch { return 0; }
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'warm') {
    vzip.lzmaWasm();
    vzstd.warm();
    parentPort.postMessage({ type: 'ready', tid: selfTid() });
    return;
  }
  const { id } = msg;
  // 主线程可能把「上一块用完的缓冲」送进来复用：这样每块就不用再新分配 1 MB，
  // 外部内存不再持续增长，V8 的标记线程也就不会一直在跑（诊断包里它占 Node CPU 的 42%）。
  // 长度对不上就不用（宁可多分配，也不能把数据写串）。
  const reuse = msg.out && msg.out.byteLength ? Buffer.from(msg.out.buffer, 0, msg.out.byteLength) : null;
  let reused = false;
  const pick = (size) => {
    if (size > 0) {
      const own = takeOut(size);
      if (own) { reused = true; return own; }
    }
    if (reuse && size > 0 && reuse.length === size && !reused) { reused = true; return reuse; }
    return null; // 没有合适的复用缓冲就交给解码器自己分配
  };
  try {
    // 结构化克隆已经把字节复制进来了，这里再做一次 Buffer.from 就是第三次拷贝。
    // 直接包一层零拷贝视图（克隆出来的都是独占 ArrayBuffer，偏移 0）。
    const src = msg.buf;
    const enc = Buffer.isBuffer(src) ? src
      : Buffer.from(src.buffer, src.byteOffset || 0, src.byteLength);
    const key = Buffer.from(msg.key || []);
    // 密文这块的缓冲区还回主线程（还池复用）。注意两点：
    //  - 只有 out 和 enc 是两块内存时才还：ZIP 分支是把 enc 自己当结果交回去的，还了就是串数据；
    //  - 解码器复用的是 msg.out 那块，跟 enc 无关。
    let reuseIn = null;
    const t0 = hr();
    const plain = key.length ? SteamCrypto.symmetricDecrypt(enc, key) : enc;
    const t1 = hr();

    // VZip / VZstd 都在线程里解到明文；ZIP 这类其它容器把明文交回主线程
    let out = null;
    let kind = '';
    if (plain.length >= 4 && plain.toString('latin1', 0, 3) === 'VZa') {
      kind = 'vzip';
      const parsed = vzip.parseVzip(plain);
      // 直接解到复用缓冲里（省一次 1 MB 分配 + 一次拷贝）
      out = vzip.decodeLzma(parsed.alone, parsed.size, pick(parsed.size));
      if (out.length !== parsed.size) {
        throw Object.assign(new Error(`VZip: 解压长度不符（期望 ${parsed.size}，实际 ${out.length}）`), { badChunk: true });
      }
    } else if (vzstd.isVzstd(plain)) {
      kind = 'vzstd';
      // 解压长度写在容器尾部（crc4 + size4 + pad4 + 'zsv'3，size 在倒数第 11 字节起）
      const hint = plain.length >= 15 ? plain.readUInt32LE(plain.length - 11) : 0;
      out = await vzstd.unzipVzstd(plain, pick(hint));
    }
    const t2 = hr();

    // 只有解到「最终明文」的容器才有可校验的 sha；ZIP 分支拿到的还是压缩字节，
    // 这里算出来的值和 manifest 的 sha 不是一个东西 —— 留空，由主线程解完再算
    // （否则每一块 ZIP 都会被误判成坏块）。
    const sha1 = out && msg.sha ? crypto.createHash('sha1').update(out).digest('hex') : '';
    const t3 = hr();

    if (out && enc && enc.buffer !== out.buffer) reuseIn = enc;
    // 写盘也在线程里做：明文一旦回到主线程，主线程那边每块就多一次 1 MB 的外部内存分配，
    // V8 会按「外部内存压力」每块触发一次 scavenge（诊断包里 GC 正是「一块一次」）。
    const wr = msg.write && typeof msg.write.fd === 'number' ? msg.write : null;
    let wrote = 0;
    if (wr) {
      if (!out) throw Object.assign(new Error('这块没有解到明文，无法在线程里写盘'), { badChunk: true });
      if (Number.isFinite(Number(wr.size)) && out.length !== Number(wr.size)) {
        throw Object.assign(new Error(`分块长度不一致：期望 ${wr.size}，实际 ${out.length}`), { badChunk: true });
      }
      // 先校验后落盘：坏块绝不能写进文件
      if (msg.sha && sha1 !== msg.sha) {
        throw Object.assign(new Error(`分块 hash 不一致：${String(msg.sha).slice(0, 10)}…（得到 ${String(sha1).slice(0, 10)}…）`), { badChunk: true });
      }
      wrote = await writeAll(wr.fd, out, Number(wr.offset) || 0);
    }
    if (wrote) {
      giveOut(out);   // 明文留在本线程复用，不回传
      const ret = {
        type: 'done',
        id,
        nowrite: true,
        wrote,
        len: out.length,
        kind,
        isVzip: kind === 'vzip',
        sha1,
        pooled: reused,
        wheap: Math.round(process.memoryUsage().heapUsed / 1048576),
        ms: { aes: t1 - t0, unzip: t2 - t1, sha: t3 - t2, total: t3 - t0 },
        recycle: reuseIn,
        wgc: { ...wgc },
      };
      wgc = { scav: 0, step: 0, ms: 0 };
      // 密文缓冲照旧还回主线程（不然收包池又空了）；明文留在本线程，不传
      if (reuseIn) parentPort.postMessage(ret, [reuseIn.buffer]);
      else parentPort.postMessage(ret);
      return;
    }
    postTransfer({
      type: 'done',
      id,
      out,
      // 收包缓冲还回去：主线程靠它回池复用，不回就是每块新分配 1 MB
      recycle: reuseIn,
      plain: out ? null : plain,
      kind,
      isVzip: kind === 'vzip',
      sha1,
      pooled: reused,
      // 解码线程自己那个 isolate 的堆：worker 的 GC 也跑在同一组 V8 平台线程上，
      // 主线程的 perf_hooks 看不到它，只能让它自己报。
      wheap: Math.round(process.memoryUsage().heapUsed / 1048576),
      ms: { aes: t1 - t0, unzip: t2 - t1, sha: t3 - t2, total: t3 - t0 },
    }, [out, out ? null : plain, reuseIn]);
  } catch (e) {
    parentPort.postMessage({
      type: 'fail',
      id,
      message: (e && e.message) || String(e),
      // VZip 长度不符=数据本身坏（主线程重解也一样），直接判坏块让上层重试这一块；
      // VZstd 不在这里判：万一我们的容器解析和某个 CDN 变体对不上，主线程还能退回
      // steam-user 的 unzip 再试一次，过早判死会把一个本来能下的文件整份判失败。
      badChunk: !!(e && e.badChunk),
    });
  }
}
