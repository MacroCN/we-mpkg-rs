// @ts-check
'use strict';
/**
 * 进程级异常兜底。
 *
 * 为什么必须自己做：这个 Node 跑在安卓 App 同一个进程里（libnode），
 * 而且 libnode 的 `node::Start` 一个进程只能调一次 —— 挂掉就没法「重启 Node」，
 * 只能整个 App 退出重开。所以：
 *
 * - `unhandledRejection` 默认在 Node 18 会**直接终止进程**。一次没人 await 的
 *   网络错误就足以让整个服务消失、界面停在那儿。这里接管它：落盘 + 打日志 + 继续跑。
 * - `uncaughtException` 同理，但确实可能已经把状态搞坏了；策略是
 *   「先落盘、先活下来」，只有在短时间内反复出现（崩溃环）时才主动退出，
 *   让外层不至于卡在一个半死不活的状态里。
 *
 * 落盘写到 logs/crash.log（诊断包会自动带上），同一条错误做去重 + 限流，
 * 避免一个每秒报错的循环把日志刷爆、反而把真正的原因冲掉。
 */
const fs = require('fs');
const path = require('path');

const DEDUPE_MAX = 50;
const WRITE_BUDGET = 20;              // 每分钟最多写这么多次
const FATAL_WINDOW_MS = 60 * 1000;
const FATAL_LIMIT = 3;                // 一分钟内 3 次未捕获异常 → 认为在崩溃环里

let installed = false;
let state = null;
/** 装上的监听器引用：__reset 要在测试里摘干净，否则重复 install 会让每个错误被记两遍 */
let handlers = null;

function defaultState(opts) {
  return {
    logPath: opts.logPath || path.join(opts.logDir || path.join(process.cwd(), 'logs'), 'crash.log'),
    // 用 error 通道：关闭日志采集后 console.log 会被整条丢掉，而崩溃/异常必须留在 node.log 里
    logger: opts.logger || ((m) => console.error(m)),
    exit: opts.exit || ((code) => process.exit(code)),
    onFatal: opts.onFatal || null,
    rejections: 0,
    exceptions: 0,
    suppressed: 0,
    lastAt: 0,
    lastError: '',
    windowStart: 0,
    windowCount: 0,
    seen: new Map(),
    windowWrites: [],
  };
}

function describe(err) {
  if (!err) return { name: 'Error', message: '（空）', stack: '' };
  if (err instanceof Error) {
    return {
      name: err.name || 'Error',
      message: String(err.message || ''),
      code: err.code || '',
      stack: String(err.stack || '').split('\n').slice(0, 12).join('\n'),
    };
  }
  // 有人 reject 了一个字符串/对象：Node 默认也会当成致命错误
  return { name: typeof err, message: String(err && err.message ? err.message : err), stack: '' };
}

/** 去重键：拿类型 + 首行消息（栈里的行号会变，但同一处错误通常是同一句） */
function dedupeKey(d) {
  return `${d.name}:${d.message}`.slice(0, 200);
}

function writeRecord(st, kind, d, extra) {
  const now = Date.now();
  const key = dedupeKey(d);
  const seenAt = st.seen.get(key);
  if (seenAt && now - seenAt < 60 * 1000) {
    st.suppressed++;
    return false;
  }
  // 限流：日志写爆了比崩溃还难查
  st.windowWrites = st.windowWrites.filter((t) => now - t < 60 * 1000);
  if (st.windowWrites.length >= WRITE_BUDGET) {
    st.suppressed++;
    return false;
  }
  st.windowWrites.push(now);
  if (st.seen.size >= DEDUPE_MAX) {
    // 老的先丢：Map 迭代顺序是插入顺序
    const first = st.seen.keys().next();
    if (!first.done) st.seen.delete(first.value);
  }
  st.seen.set(key, now);

  const line = [
    `=== ${new Date(now).toISOString()}  ${kind}${extra ? `  (${extra})` : ''}`,
    `  ${d.name}: ${d.message}${d.code ? `  [${d.code}]` : ''}`,
    d.stack ? d.stack.split('\n').map((l) => `  ${l}`).join('\n') : '',
    '',
  ].filter(Boolean).join('\n');

  try {
    fs.mkdirSync(path.dirname(st.logPath), { recursive: true });
    fs.appendFileSync(st.logPath, line + '\n');
  } catch { /* 磁盘写不了也不能因为兜底逻辑再抛一次 */ }
  st.logger(`⚠ ${kind}：${d.name}: ${d.message}（已记录到 ${st.logPath}，服务继续运行）`);
  return true;
}

/**
 * 装上兜底。重复调用是幂等的（bin 与 server.start 都会调一次）。
 * @param {{logDir?:string, logPath?:string, logger?:Function, exit?:Function, onFatal?:Function}} [opts]
 */
function install(opts = {}) {
  if (installed) return api;
  installed = true;
  state = defaultState(opts);

  const onRejection = (reason) => {
    const st = state;
    if (!st) return;
    st.rejections++;
    st.lastAt = Date.now();
    st.lastError = describe(reason).message;
    writeRecord(st, '未处理的 Promise 拒绝', describe(reason), '已忽略并继续运行');
  };

  const onException = (err, origin) => {
    const st = state;
    if (!st) return;
    st.exceptions++;
    st.lastAt = Date.now();
    st.lastError = describe(err).message;

    const now = Date.now();
    if (!st.windowStart || now - st.windowStart > FATAL_WINDOW_MS) {
      st.windowStart = now;
      st.windowCount = 0;
    }
    st.windowCount++;
    const looping = st.windowCount >= FATAL_LIMIT;

    writeRecord(st, '未捕获异常', describe(err), `origin=${origin || 'uncaughtException'}${looping ? '，疑似崩溃环' : ''}`);

    if (looping) {
      // 一分钟内反复抛：状态已经不可信，继续跑只会让界面一直半死。
      // 主动退出，外层（用户/系统）重新拉起时是干净进程。
      st.logger('✖ 一分钟内多次未捕获异常，判定为崩溃环，退出进程（错误已落盘）');
      try { if (st.onFatal) st.onFatal(err); } catch { /* ignore */ }
      st.exit(70);
    }
  };

  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);
  handlers = { onRejection, onException };

  return api;
}

const api = {
  install,
  /** 当前计数（诊断/测试用） */
  stats() {
    if (!state) return { installed: false };
    return {
      installed: true,
      rejections: state.rejections,
      exceptions: state.exceptions,
      suppressed: state.suppressed,
      lastAt: state.lastAt,
      lastError: state.lastError,
      logPath: state.logPath,
    };
  },
  /** 只在测试里用：把开关复位，允许重新 install（监听器一并摘下，避免计数翻倍） */
  __reset() {
    if (handlers) {
      process.removeListener('unhandledRejection', handlers.onRejection);
      process.removeListener('uncaughtException', handlers.onException);
      handlers = null;
    }
    installed = false;
    state = null;
  },
};

module.exports = api;
