'use strict';
/**
 * 运行期开销取证：线程级 CPU + 事件循环卡顿。
 *
 * 用来回答「下载大文件时为什么界面要等、为什么只有一个核在烧」：
 *   1) 按线程统计 CPU（/proc/self/task/<tid>/stat + comm）：node-main 烧的，
 *      还是 Compose/渲染线程烧的；
 *   2) 事件循环卡顿：node-main 被同步活儿占住的真实时长，也就是 /api 无法响应的时长。
 *
 * 只有整个进程在窗口内忙到一定程度才落一行，空闲时完全不占日志。
 * 采样本身是读几个 /proc 小文件，开销可以忽略。
 */

const fs = require('fs');
const diag = require('./diag');

const USER_HZ = 100;          // Android/Linux 默认
const SAMPLE_MS = 10000;      // 采样窗口
const BUSY_PCT = 40;          // 窗口内累计 ≥40% 单核才记一行
const TOP_N = 6;
const LAG_TICK_MS = 500;
const LAG_WARN_MS = 1500;
const LAG_LOG_LIMIT = 40;

let timer = null;
let retryTimer = null;   // 诊断模式是运行期开关：先关着也要能「开了就自动开始采样」
let prev = new Map();
let lastAt = 0;
let lagTimer = null;
let lagExpect = 0;
let lagLogged = 0;
let lagCpu0 = null;   // 上一窗口的进程 CPU，用来区分「自己卡住」和「被系统冻结」

/**
 * 同包的其它进程（装更新后旧进程没退干净时会出现两份 node 同时下载）。
 * 只读 /proc/<pid>/cmdline，命中包名就算。返回 pid 列表。
 */
function siblings() {
  const pkg = `${process.env.WE_MPKG_PKG || 'com.wempkg.rs.app'}`;
  const out = [];
  let pids;
  try {
    pids = fs.readdirSync('/proc');
  } catch {
    return out;
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      // cmdline 用 NUL 分隔；顺带把进程名带上：安卓同包经常有 `:push` / `:sandbox` 这类伴生进程，
      // 光说「另有 1 个进程」会让人以为是没退干净的旧 node。
      const argv = cmd.split('\0').filter(Boolean);
      const name = (argv[0] || '').trim();
      if (cmd.includes(pkg) && !cmd.includes('wempkg.js')) out.push({ pid: Number(pid), name: name || '?' });
    } catch { /* 进程已退出或没权限 */ }
  }
  return out;
}

/**
 * 进程启动时就存在的非主线程（V8 平台线程：并发标记/清扫、后台编译，一般 4~6 条）。
 *
 * 以前它们和 worker_threads 一样被叫作 worker，日志里就出现「worker 38% · 18% · 17% · 17% · 17%」，
 * 看着像我们的解码线程在满载，实际可能全是 GC —— 归因错了就会去改错地方。
 * 首次采样时把当时已有的 tid 记下来，之后新建的才算「我们的线程」。
 */
/**
 * 本线程（加载本模块的线程 = Node 主线程）的 tid。
 *
 * 安卓的 nodejs-mobile 把 Node 跑在一条 JNI 线程上，它的 comm 是 node-main，
 * 和 V8 平台线程一模一样，光看名字分不清「主线程 40%」还是「平台线程在并发标记」。
 * /proc/thread-self 指向调用线程自己，读一下就精确认出来（桌面 Node 上 tid === pid，同样成立）。
 */
const SELF_TID = (() => {
  try {
    const l = fs.readlinkSync('/proc/thread-self');
    return String(l).replace(/\/+$/, '').split('/').pop() || null;
  } catch { return null; }
})();

let baselineTids = null;
let inventoryLogged = false;
/** GC 计数：V8 平台线程烧的 CPU 主要就是这件事，直接量出来省得猜 */
const gcStats = { minor: 0, step: 0, major: 0, ms: 0 };

try {
  const { PerformanceObserver } = require('perf_hooks');
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      const kind = (e.detail && e.detail.kind) !== undefined ? e.detail.kind : e.kind;
      // 4 是「增量标记的一步」，不是一整个全量 GC；分开计数才知道 V8 是
      // 「偶尔做一次全量」还是「一直在标记」。混在一起会误判成 60 次全量。
      if (kind === 1) gcStats.minor += 1;          // Scavenge（新生代）
      else if (kind === 4) gcStats.step += 1;      // 增量标记步
      else if (kind === 2) gcStats.major += 1;     // Mark-Compact（全量）
      gcStats.ms += Number(e.duration) || 0;
    }
  });
  obs.observe({ entryTypes: ['gc'] });
  if (obs.unref) obs.unref();
} catch { /* 老运行时不支持 GC 观测，跳过 */ }

/** 解码线程 tid（decodepool 报上来的）；拿不到就当空集 */
function decodeTidSet() {
  try { return new Set(require('./decodepool').decodeTids().map(String)); } catch { return EMPTY_TIDS; }
}
const EMPTY_TIDS = new Set();

function readThreads() {
  const out = new Map();
  let tids;
  try {
    tids = fs.readdirSync('/proc/self/task');
  } catch {
    return out;
  }
  for (const tid of tids) {
    try {
      const st = fs.readFileSync(`/proc/self/task/${tid}/stat`, 'utf8');
      const open = st.indexOf('(');
      const close = st.lastIndexOf(')');
      if (open < 0 || close < 0) continue;
      const name = st.slice(open + 1, close);
      const rest = st.slice(close + 2).split(' ');
      // 第 14/15 个字段是 utime/stime；切掉 pid+comm 后下标从 state 起算
      const ticks = (Number(rest[11]) || 0) + (Number(rest[12]) || 0);
      // 主线程的 tid 就是进程 pid；worker 线程沿用主线程的 comm（都叫 node-main），
      // 直接打名字会出现 4 行一模一样的「node-main 58% · 34% · 27%」，
      // 看不出哪一行才是真主线程（用户和我们都容易被误导）。
      const isMain = String(tid) === String(process.pid);
      // 非主线程里，node 的线程 comm 在桌面是 node、安卓是 node-main，
      // 统一叫 worker，别让它冒充主线程。
      // 更细一层：解码线程会把 tid 报上来（/proc/thread-self），能对上就叫 decode。
      // 剩下的 worker 基本都是 libuv 线程池（磁盘写入、DNS、zlib 这类），
      // 「到底谁在烧核」一眼可辨：decode 高 = 解压成本，其余 worker 高 = 磁盘/系统调用。
      // 先看是不是我们的解码线程，再按名字与「启动时是否已存在」分类：
      //   decode  = 解码线程（decodepool 报的 tid）
      //   v8      = 进程启动时就有的 node 线程（V8 平台线程：并发 GC / 后台编译）
      //   worker  = 之后新建的其它 node 线程
      // 线程名各运行时不一样：桌面 Node 是 node，安卓 nodejs-mobile 是 node-main，
      // CI 的 Node 20 叫 WorkerThread —— 三种都要认，否则解码线程会顶着原名混在日志里。
      const nodeThread = /^(node(-main)?|WorkerThread)$/.test(name);
      let label;
      if (SELF_TID && String(tid) === SELF_TID) label = 'main';
      else if (isMain) label = name;
      else if (decodeTidSet().has(String(tid))) label = 'decode';
      else if (nodeThread) label = baselineTids && baselineTids.has(String(tid)) ? 'v8' : 'worker';
      else label = name;
      out.set(String(tid), { name: label, isMain, ticks });
    } catch { /* 线程刚好退出 */ }
  }
  return out;
}

/**
 * 取一次窗口样本（不落日志，给测试用）。
 * @returns {{total:number, rows:Array<{tid:string,name:string,pct:number}>}}
 */
function sample() {
  const now = Date.now();
  const cur = readThreads();
  if (!cur.size) return { total: 0, rows: [] };
  const dt = lastAt ? Math.max(0.2, (now - lastAt) / 1000) : SAMPLE_MS / 1000;
  const rows = [];
  for (const [tid, t] of cur) {
    const p = prev.get(tid);
    // 新线程在上一窗还不存在：它自己就是「这段时间一直在烧」，用生命周期累计值当增量，
    // 否则刚起来的线程要等下一窗才看得见 —— 短命线程干脆永远不出现
    const delta = p ? t.ticks - p.ticks : t.ticks;
    if (delta <= 0) continue;
    rows.push({ tid, name: t.name, isMain: !!t.isMain, pct: Math.round((delta / USER_HZ) / dt * 100) });
  }
  prev = cur;
  lastAt = now;
  rows.sort((a, b) => b.pct - a.pct);
  return { total: rows.reduce((s, r) => s + r.pct, 0), rows };
}

function tick() {
  const s = sample();
  if (s.total < BUSY_PCT) return;
  // 带 tid：同名线程（v8 / worker）光看名字分不清是同一个还是不同的几条，
  // 有了 tid 才能追「这条线程是不是一直占着，还是每窗换一条」
  const top = s.rows.slice(0, TOP_N)
    .filter((r) => r.pct > 0)
    .map((r) => `${r.name}#${r.tid} ${r.pct}%`)
    .join(' · ');
  // 第一窗顺带打一次「全部线程」：名字 + tid + 相对进程启动的创建时刻。
  // 之前只列 node 名字的线程，结果「v8#×4 各 16%」到底是并发标记还是解码线程，
  // 光看日志判断不了 —— 有了创建时刻，进程启动时就有的才可能是 V8 平台线程。
  if (!inventoryLogged && s.rows.length) {
    try {
      const self = fs.readFileSync('/proc/self/stat', 'utf8');
      const selfStart = Number(self.slice(self.lastIndexOf(')') + 2).split(' ')[19]) || 0;
      const all = [];
      for (const tid of fs.readdirSync('/proc/self/task')) {
        try {
          const st = fs.readFileSync(`/proc/self/task/${tid}/stat`, 'utf8');
          const name = st.slice(st.indexOf('(') + 1, st.lastIndexOf(')'));
          const rest = st.slice(st.lastIndexOf(')') + 2).split(' ');
          const start = Number(rest[19]) || 0;
          all.push(`${name}#${tid}@${((start - selfStart) / 100).toFixed(1)}s`);
        } catch { /* ignore */ }
      }
      if (all.length) console.log(`  全部线程：${all.join(' · ')}`);
    } catch { /* ignore */ }
  }
  if (!inventoryLogged && s.rows.length) {
    const list = [...prev.entries()]
      .filter(([, t]) => t.name === 'main' || /node(-main)?|WorkerThread/i.test(t.name))
      .map(([tid, t]) => `${t.name}#${tid}${decodeTidSet().has(String(tid)) ? '(解码)' : ''}`);
    if (list.length) console.log(`  线程清单：${list.join(' · ')}`);
    inventoryLogged = true;
  }
  const sib = siblings();
  const extra = sib.length
    ? `，同包另有 ${sib.length} 个进程（${sib.slice(0, 3).map((p) => `${p.name} pid ${p.pid}`).join('、')}${sib.length > 3 ? '…' : ''}）`
    : '';
  if (top) {
    // GC 与内存一起报：V8 平台线程的 CPU 基本都花在 GC 上（频繁分配 1 MB 分块时尤其明显），
    // 光看线程名分不清是「我们的活」还是「回收垃圾」，把次数和耗时直接摆出来
    let gc = '';
    if (gcStats.minor || gcStats.major || gcStats.step || gcStats.ms >= 1) {
      gc = `；GC 新生代 ${gcStats.minor} 次 / 标记步 ${gcStats.step} / 全量 ${gcStats.major} 次，共 ${(gcStats.ms / 1000).toFixed(1)} s`;
      gcStats.minor = 0; gcStats.step = 0; gcStats.major = 0; gcStats.ms = 0;
    }
    let mem = '';
    try {
      const m = process.memoryUsage();
      mem = `；堆 ${(m.heapUsed / 1048576).toFixed(0)} MB / 外部 ${(m.external / 1048576).toFixed(0)} MB`;
      // 新空间大小决定了「多久扫一次新生代」：4 条 v8 平台线程吃满基本就是并行 scavenge。
      // 只有把它和分配量摆在一起，才能判断该不该调 --max-semi-space-size。
      const v8 = require('v8');
      const sp = (v8.getHeapSpaceStatistics() || []).find((x) => x.space_name === 'new_space');
      if (sp) {
        mem += ` / 新空间 ${(sp.space_size / 1048576).toFixed(1)} MB（已用 ${(sp.space_used_size / 1048576).toFixed(1)}）`;
      }
      // 堆上限与 malloced：上限小的话「堆用到一半」就会一直标记，光看 used 看不出来
      const hs = v8.getHeapStatistics();
      mem += ` / 上限 ${(hs.heap_size_limit / 1048576).toFixed(0)} MB`;
      let wh = '';
      try {
        const dp = require('./decodepool');
        const wp = dp.workerHeap();
        const wgc = dp.takeWorkerGc ? dp.takeWorkerGc() : null;
        if (wp) wh = ` / 解码线程堆 ${wp} MB`;
        if (wgc && (wgc.scav || wgc.step)) wh += `（GC 新生代 ${wgc.scav} / 标记步 ${wgc.step}）`;
      } catch { /* ignore */ }
      mem += wh;
    } catch { /* ignore */ }
    console.log(`  CPU 线程：${top}（合计 ${s.total}%${extra}${gc}${mem}）`);
  }
}

/**
 * 事件循环卡顿：能直接量出「/api 这段时间没法响应」。
 *
 * 关键点：光看墙钟会被「进程被系统冻结」骗到。安卓把后台应用挂起（App Freezer /
 * 省电策略 / 息屏）时定时器同样不跑，醒来时这里会报一个几十万毫秒的「卡顿」，
 * 而进程这一窗口其实一毫秒 CPU 都没用 —— 那不是主线程被同步活儿占住，
 * 是这个进程根本没在跑（播放器那头当然会断流）。所以这里同时算进程 CPU 增量：
 *   CPU ≈ 墙钟  → 真卡：主线程被同步活儿占住
 *   CPU ≈ 0    → 被冻结：日志要明确写出来，别让人再去查代码
 */
function lagTick() {
  const now = Date.now();
  const lag = now - lagExpect;
  lagExpect = now + LAG_TICK_MS;
  let cpuMs = 0;
  try {
    if (lagCpu0) { const d = process.cpuUsage(lagCpu0); cpuMs = (d.user + d.system) / 1000; }
  } catch { /* 拿不到就算了 */ }
  try { lagCpu0 = process.cpuUsage(); } catch { lagCpu0 = null; }
  if (lag <= LAG_WARN_MS) return;
  if (lagLogged >= LAG_LOG_LIMIT) return;
  lagLogged++;
  const tail = lagLogged === LAG_LOG_LIMIT ? '（后续同类不再记录）' : '';
  console.log(formatLag(lag, cpuMs) + tail);
}

/**
 * 卡顿归因文案（纯函数，便于测试）：
 *   CPU ≈ 墙钟  → 真卡：主线程被同步活儿占住
 *   CPU ≈ 0    → 被冻结：进程根本没在跑（安卓后台上挂起）
 * 20% 是宽松线：真卡时主线程基本满，冻结时接近 0，中间地带很少见。
 */
function formatLag(lag, cpuMs) {
  if (cpuMs >= lag * 0.2) {
    return `  ⚠ 事件循环卡顿 ${lag} ms（本机 API 在这段时间里无法响应；`
      + `窗口内进程 CPU ${Math.round(cpuMs)} ms，是主线程同步活儿占住的）`;
  }
  return `  ⚠ 进程被系统冻结 ${lag} ms（窗口内进程 CPU 只有 ${Math.round(cpuMs)} ms：`
    + '应用在后台被挂起/息屏省电，不是主线程卡死；播放与下载在这段时间里本该是停的）';
}

/**
 * 启动采样（重复调用无副作用）；只在 serve 里调。
 *
 * 默认只在「诊断模式 / 开发·beta 构建」下采集：这里读的是 /proc 下的线程 stat，
 * 10 秒一轮 + 500 ms 一次的卡顿探针，正式版没必要一直跑。需要强制开时传 force。
 * @returns {boolean} 是否真的开始采样
 */
function start(opts = {}) {
  if (!opts.force && !diag.verbose()) { scheduleRetry(); return false; }
  // 第一次只建立基准，第二个窗口开始才有增量
  prev = readThreads();
  // V8 的平台线程在进程启动时就建好了：这一刻的 tid 快照就是「不是我们的线程」的基线
  if (!baselineTids) baselineTids = new Set(prev.keys());
  lastAt = Date.now();
  // 装更新后旧进程还活着时，会出现两份 node 各下各的：先在这里明确报出来
  const sib = siblings();
  if (sib.length) {
    console.log(`  ⚠ 同包另有 ${sib.length} 个进程在运行（${sib.map((p) => `${p.name} pid ${p.pid}`).join('、')}）：`
      + '可能是系统的伴生进程（:push / :sandbox 之类，正常），'
      + '也可能是装更新后没退干净的旧实例（两份一起下就会翻倍发热）——看名字分辨');
  }
  if (!timer) {
    timer = setInterval(tick, SAMPLE_MS);
    if (timer.unref) timer.unref();
  }
  if (!lagTimer) {
    lagExpect = Date.now() + LAG_TICK_MS;
    try { lagCpu0 = process.cpuUsage(); } catch { lagCpu0 = null; }
    lagTimer = setInterval(lagTick, LAG_TICK_MS);
    if (lagTimer.unref) lagTimer.unref();
  }
  return true;
}

/** 关着的时候不采样，但每 30 秒看一眼开关：用户在设置里打开诊断模式不用重启应用 */
function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setInterval(() => {
    if (!diag.verbose()) return;
    clearInterval(retryTimer);
    retryTimer = null;
    start();
  }, 30000);
  if (retryTimer.unref) retryTimer.unref();
}

function stop() {
  if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
  if (timer) { clearInterval(timer); timer = null; }
  if (lagTimer) { clearInterval(lagTimer); lagTimer = null; }
  prev = new Map();
  lastAt = 0;
  lagLogged = 0;
  inventoryLogged = false;
}

/** 取一次原始快照（诊断/测试用，字段与日志同源） */
function snapshot() {
  const s = sample();
  return { total: s.total, rows: s.rows.slice(0, 10), threads: s.rows.length };
}

/**
 * 「Node 自己烧了多少 CPU」的累计毫秒（单调递增，取两次差值即区间用量）。
 *
 * 为什么不能用 process.cpuUsage()：那读的是 /proc/self/stat，是**整个进程**所有线程之和。
 * nodejs-mobile 里 Node 只是这个进程的一部分，同进程还跑着 Android 主线程和 RenderThread
 * —— 界面上一个转圈动画或一次玻璃模糊重绘，都会被算进「下载用了多少 CPU」。
 * 诊断包实测就撞到过：一个 65 MB 的任务报「收包 34.3 s（532 ms/MB）」，
 * 而同一窗口线程明细里 Node 各线程加起来只有 20%~25%，其余全是渲染线程的账。
 * 按线程清单只累加 Node 侧线程（v8 平台线程 / worker / decode / 桌面版主线程），
 * 才能回答「这段活到底是不是 Node 干的」。
 */
function nodeCpuMs() {
  const cur = readThreads();
  let ticks = 0;
  for (const [, t] of cur) {
    // 桌面 Node 的主线程 tid === pid、comm 是 node，它也算 Node 的账；
    // 安卓进程主线程是 Android UI（comm 是包名），不算。
    if (t.name === 'main' || t.name === 'v8' || t.name === 'worker' || t.name === 'decode' || /^V8 /.test(t.name)) ticks += t.ticks;
    else if (t.isMain && /^node(-main)?$/.test(t.name)) ticks += t.ticks;
  }
  return (ticks / USER_HZ) * 1000;
}

/** 线程归类：任务结束时的「账单」按这几栏拆，一眼看出是主线程、解码线程还是 GC 在烧 */
function classify(t) {
  if (t.name === 'main') return 'main';
  if (t.name === 'decode') return 'decode';
  if (t.name === 'v8' || /^V8 /.test(t.name)) return 'platform';
  if (t.name === 'worker') return 'worker';
  if (t.isMain && /^node(-main)?$/.test(t.name)) return 'main';
  return 'other';
}

/**
 * 打一个 CPU 记账起点；之后用 cpuSince() 取这段时间各栏烧了多少。
 *
 * 为什么要有这个：之前的「分阶段 CPU」是逐块记的，4 路并发取块时同一段时间被记了 4 次，
 * 诊断包里就出现「64 MB 的窗口里收包花了 9.3 s CPU，而同窗口墙钟只有 1.7 s」的怪数
 * （占空比 540%）。改成在窗口/任务边界上打一次点、结束时取一次差，同一个线程只算一遍。
 */
function cpuMark() {
  const m = new Map();
  for (const [tid, t] of readThreads()) m.set(tid, { ticks: t.ticks, cls: classify(t) });
  return m;
}

/**
 * @param {Map<string,{ticks:number,cls:string}>} mark
 * @returns {{totalMs:number,nodeMs:number,main:number,decode:number,platform:number,worker:number,other:number}}
 */
function cpuSince(mark) {
  const out = { totalMs: 0, nodeMs: 0, main: 0, decode: 0, platform: 0, worker: 0, other: 0 };
  if (!mark) return out;
  for (const [tid, t] of readThreads()) {
    const p = mark.get(tid);
    // 新线程（上一刻还不存在）用生命周期累计值当增量，短命线程也能看见
    const d = p ? t.ticks - p.ticks : t.ticks;
    if (d <= 0) continue;
    const ms = (d / USER_HZ) * 1000;
    const cls = p ? p.cls : classify(t);
    out[cls] = (out[cls] || 0) + ms;
    out.totalMs += ms;
  }
  out.nodeMs = out.main + out.decode + out.platform + out.worker;
  return out;
}

/**
 * 子进程累计 CPU（毫秒）：ffmpeg 是单独的进程，打包段真正烧的 CPU 全在这里，
 * 不计入本进程的 nodeMs —— 这就是打包"看着 25 s、Node 账只有 3 s"的原因。
 * 按 PPid == 本进程扫描 /proc，抓到就直接读 utime+stime（与线程统计同一档精度）。
 * @returns {{ms:number, list:Array<{pid:number,name:string,ms:number}>}}
 */
function childProcCpu() {
  const list = [];
  let tids;
  try {
    tids = fs.readdirSync('/proc');
  } catch {
    return { ms: 0, list };
  }
  const self = String(process.pid);
  for (const d of tids) {
    if (!/^\d+$/.test(d)) continue;
    let st;
    try {
      st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
    } catch {
      continue; // 刚退出/没权限，跳过
    }
    const close = st.lastIndexOf(')');
    if (close < 0) continue;
    const name = st.slice(st.indexOf('(') + 1, close);
    const rest = st.slice(close + 2).split(' ');
    // state 是第 0 个，ppid 是第 1 个，utime/stime 是第 11/12 个。
    // 不能只看 PPid：真机上 ffmpeg 这个进程并不挂在我们名下（诊断包里它的 PPid 不是本进程），
    // 按名字兜一层，否则「打包段的子进程 CPU」永远是 0。
    const byPpid = rest[1] === self;
    const byName = /ffmpeg|rusttex/i.test(name);
    if (!byPpid && !byName) continue;
    const ms = ((Number(rest[11]) || 0) + (Number(rest[12]) || 0)) / USER_HZ * 1000;
    list.push({ pid: Number(d), name, ms });
  }
  return { ms: list.reduce((a, x) => a + x.ms, 0), list };
}

/**
 * 已回收子进程的累计 CPU（毫秒）：/proc/self/stat 的 cutime + cstime。
 *
 * 为什么不用 childProcCpu()：那个要遍历 /proc 找 pid，而 rust-tex 是 execFileSync 启动的 ——
 * 同步阻塞期间事件循环停转，250 ms 的采样回调根本不会跑；等它跑起来，子进程已经被回收，
 * /proc 里也扫不到了。于是「打包 4 秒里子进程烧了多少」这一栏永远空着（3.2.30/3.2.31
 * 的诊断包里都没有），归因只能靠猜。
 *
 * cutime/cstime 是内核替父进程记的账，子进程 wait 之后立刻累加，跟采样时机无关。
 * 实测：同步跑一个烧 1.92 s CPU 的子进程，前后差值 1.92 s，误差 <1%。
 * 代价是一次 readFileSync('/proc/self/stat')，几十微秒。
 *
 * 返回 null 表示平台拿不到（Windows），调用方按「没数据」处理，不要当 0。
 */
function childCpuTotalMs() {
  if (process.platform !== 'linux' && process.platform !== 'android') return null;
  try {
    const st = fs.readFileSync('/proc/self/stat', 'utf8');
    const close = st.lastIndexOf(')');
    if (close < 0) return null;
    // 去掉 "pid (comm) "，剩下的从 state 开始：0:state 1:ppid … 11:utime 12:stime 13:cutime 14:cstime
    const f = st.slice(close + 2).split(' ');
    const ticks = (Number(f[13]) || 0) + (Number(f[14]) || 0);
    return (ticks / USER_HZ) * 1000;
  } catch {
    return null;
  }
}

module.exports = {
  formatLag, start, stop, sample, snapshot, siblings, nodeCpuMs,
  cpuMark, cpuSince, classify, childProcCpu, childCpuTotalMs };

