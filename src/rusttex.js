/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * rust-tex CLI 桥（阶段 1：DXT 解码 + LZ4 块编解码）。
 *
 * 调用方式完全对齐 ffmpeg：execFileSync + 参数数组，输入输出走临时文件，
 * 结果从 stdout 的 JSON 读。Rust 是必需组件：找不到可执行文件直接报错，
 * 3.0.4 起所有 JS 参照实现（DXT / LZ4 / 逐帧转换管线）已删除，不再有回落。
 *
 * 探测顺序（第一个能跑通的胜出）：
 *   1. 环境变量 WE_RUST_TEX（显式指定）
 *   2. 仓库 bin/rust-tex（打包时随应用附带）
 *   3. rust/target/release/rust-tex（本地 cargo build 产物）
 *   4. .cache/toolchain/bin/rust-tex
 *   5. PATH 里的 rust-tex
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, execFile } = require('child_process');

const EXE = process.platform === 'win32' ? 'rust-tex.exe' : 'rust-tex';
const MIN_VERSION = 3;

let probe; // undefined = 未探测；null = 没有；string = 路径（addon 或 CLI）
/** 本次运行实际走 Rust 的次数（给「纹理加速引擎」状态显示用） */
const stats = { dxt: 0, lz4: 0, tex: 0, png: 0, jpeg: 0, pkg: 0 };
let binVersion = null;
let lastError = null;
let attempts = [];

// ---- N-API addon（librusttex.so）：首选路径 ----
// 直接 dlopen 调 Rust 函数，省掉每次 spawn + 临时文件；探测顺序与 librustdecode 一致
// （WEM_NATIVE_LIB_DIR → /proc/self/maps 反查 libnode 目录 → LD_LIBRARY_PATH）。
// 必须主线程先 dlopen：napi-rs 2.x 第一个注册的 env 若是 worker，worker 退出会段错误。
const IN_MAIN_THREAD = (() => {
  try { return require('worker_threads').isMainThread; } catch { return true; }
})();
const MAIN_READY_ENV = 'WEM_TEX_MAIN_READY';
let addonMod = null;
let addonPath = null;
let addonTried = false;
let addonLastError = null;

function addonFile() {
  if (process.platform === 'win32') return 'rusttex.dll';
  if (process.platform === 'darwin') return 'librusttex.dylib';
  return 'librusttex.so';
}

function addonCandidates() {
  const out = [];
  for (const dir of androidNativeDirs()) out.push(path.join(dir, 'librusttex.so'));
  out.push(path.join(__dirname, '..', 'rust', 'tex-cli', 'target', 'release', addonFile()));
  out.push(path.join(__dirname, '..', '.cache', 'toolchain', 'lib', addonFile()));
  return out;
}

function usableAddon(m) {
  return !!(m && typeof m.dxtDecode === 'function' && typeof m.texConvert === 'function'
    && typeof m.pkgList === 'function' && typeof m.lz4Compress === 'function');
}

/** 返回已加载的 addon 模块；不可用返回 null（结果缓存，主线程先加载并写 env 给 worker） */
function ensureAddon() {
  if (addonMod) return addonMod;
  if (addonTried) return null;
  if (!IN_MAIN_THREAD && process.env[MAIN_READY_ENV] !== '1') {
    addonLastError = new Error('主线程尚未加载 rusttex addon（worker 不抢先注册 N-API env）');
    return null;
  }
  addonTried = true;
  for (const p of addonCandidates()) {
    let exists = false;
    try { exists = fs.existsSync(p); } catch { /* ignore */ }
    if (!exists) continue;
    try {
      const m = { exports: {} };
      process.dlopen(m, p);
      if (usableAddon(m.exports)) {
        addonMod = m.exports;
        addonPath = p;
        if (IN_MAIN_THREAD) process.env[MAIN_READY_ENV] = '1';
        return addonMod;
      }
      addonLastError = new Error(`addon 导出不完整: ${p}`);
    } catch (e) {
      addonLastError = e;
    }
  }
  if (IN_MAIN_THREAD) process.env[MAIN_READY_ENV] = '0';
  return null;
}

/**
 * 安卓的原生库目录：优先用 JNI 传的 WEM_NATIVE_LIB_DIR，没有就从 /proc/self/maps 里
 * 反查 libnode.so 的加载路径（预编译的 libwempkg-node.so 可能没设置这个环境变量）。
 */
function androidNativeDirs() {
  const dirs = [];
  const add = (d) => { if (d && dirs.indexOf(d) === -1) dirs.push(d); };
  if (process.env.WEM_NATIVE_LIB_DIR) add(process.env.WEM_NATIVE_LIB_DIR);
  if (process.platform === 'android') {
    try {
      const maps = fs.readFileSync('/proc/self/maps', 'utf8');
      for (const line of maps.split('\n')) {
        const m = line.match(/(\/\S*\/lib\/[^/]+\/libnode\.so)/);
        if (m) add(path.dirname(m[1]));
      }
    } catch { /* ignore */ }
  }
  for (const d of String(process.env.LD_LIBRARY_PATH || '').split(':')) add(d);
  return dirs;
}

function candidates() {
  const out = [];
  // 安卓：nativeLibraryDir 里的 .so 是安装时解出来的可执行文件，先试这里
  for (const dir of androidNativeDirs()) {
    out.push(path.join(dir, 'librusttex.so'));
    out.push(path.join(dir, EXE));
  }
  const env = process.env.WE_RUST_TEX;
  if (env) out.push(env);
  out.push(path.join(__dirname, '..', 'bin', EXE));
  out.push(path.join(__dirname, '..', 'rust', 'tex-cli', 'target', 'release', EXE));
  out.push(path.join(__dirname, '..', '.cache', 'toolchain', 'bin', EXE));
  if (process.env.PATH) {
    const sep = process.platform === 'win32' ? ';' : ':';
    for (const dir of process.env.PATH.split(sep)) {
      if (dir) out.push(path.join(dir, EXE));
    }
  }
  // 安卓：应用数据目录禁止 exec（targetSdk 36），nativeLibraryDir 是唯一合法位置，
  // 这里保留 LD_LIBRARY_PATH 作为兜底。
  if (process.platform === 'android' || process.env.LD_LIBRARY_PATH) {
    for (const dir of String(process.env.LD_LIBRARY_PATH || '').split(':')) {
      if (!dir) continue;
      out.push(path.join(dir, 'librusttex.so'));
      out.push(path.join(dir, EXE));
    }
  }
  return out;
}

function usable(file) {
  const rec = { path: file, ok: false, error: null };
  attempts.push(rec);
  try {
    if (!fs.statSync(file).isFile()) return false;
    // 安卓解包出来的文件没有执行位，补一下（失败就算了，exec 时会报错）
    try { fs.chmodSync(file, 0o755); } catch { /* ignore */ }
    const out = execFileSync(file, ['version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const info = JSON.parse(out.trim().split('\n').pop());
    const ok = info && info.ok === true && Number(info.version.split('.')[0]) >= MIN_VERSION;
    if (ok) { binVersion = info.version; rec.ok = true; }
    else rec.error = '版本不符或输出异常';
    return ok;
  } catch (e) {
    rec.error = (e && e.message) || String(e);
    if (!lastError) lastError = `${file}: ${rec.error}`;
    return false;
  }
}

/** 返回可用的 rust-tex 路径（addon 优先，其次 CLI），没有就 null（结果缓存） */
function locate() {
  if (probe !== undefined) return probe;
  probe = null;
  attempts = [];
  const a = ensureAddon();
  if (a) {
    probe = addonPath;
    try { binVersion = a.addonVersion ? a.addonVersion() : '3.0.0'; } catch { binVersion = '3.0.0'; }
    return probe;
  }
  for (const file of candidates()) {
    if (usable(file)) { probe = file; break; }
  }
  return probe;
}

function available() {
  return locate() !== null;
}

/** 取可执行文件；没有就直接报错，不再静默回落 JS */
function requireEngine() {
  const bin = locate();
  if (!bin) {
    throw new Error('未找到可用的 rust-tex（Rust 纹理引擎是必需组件）：'
      + '请先 cargo build --release --manifest-path rust/tex-cli/Cargo.toml，'
      + '或用 WE_RUST_TEX 指定可执行文件路径' + (lastError ? `；上次探测: ${lastError}` : ''));
  }
  return bin;
}

/** 把 rust-tex 的失败包成明确错误（不再返回 null 让调用方悄悄退回 JS） */
function engineError(cmd, e) {
  const msg = (e && e.message) || String(e);
  return new Error(`rust-tex ${cmd} 失败: ${msg}`);
}

/** 引擎状态：给界面/日志显示「纹理加速引擎: Rust/JS」 */
function info() {
  const bin = locate();
  return {
    enabled: !!bin,
    engine: bin ? 'Rust' : 'JS',
    mode: bin ? (addonMod ? 'addon' : 'cli') : null,
    path: bin || null,
    version: bin ? binVersion : null,
    error: bin ? null : lastError,
    attempts: attempts.slice(0, 6),
    stats: { ...stats },
    minPixels: 4096,
  };
}

let tmpRoot = null;
function tmpDir() {
  if (tmpRoot) return tmpRoot;
  // 安卓规范：临时文件放应用私有 cacheDir（context.getCacheDir()）。
  // 环境变量可能因为旧 JNI 没设上，这里按「JNI 约定变量 → 从项目路径反推应用 cacheDir
  // → 项目 .cache → 系统临时目录」的顺序找，都失败就放弃（调用方会报错），绝不往 /tmp 写。
  const projectRoot = path.resolve(__dirname, '..');            // <files>/nodejs-project
  const filesDir = path.resolve(projectRoot, '..');             // <files>
  const appRoot = path.resolve(filesDir, '..');                 // /data/data/<pkg>
  const bases = [
    process.env.WEM_CACHE_DIR,
    process.env.TMPDIR, process.env.TEMP, process.env.TMP,
    path.join(appRoot, 'cache'),                                // 安卓标准的应用 cache 目录
    path.join(projectRoot, '.cache'),
    process.cwd() ? path.join(process.cwd(), '.cache') : null,
  ];
  // 桌面/测试环境才把系统临时目录作为最后兜底
  if (process.platform !== 'android') bases.push(os.tmpdir());
  for (const base of bases) {
    if (!base) continue;
    try {
      tmpRoot = fs.mkdtempSync(path.join(base, 'pkg-rusttex-'));
      return tmpRoot;
    } catch { /* 换下一个 */ }
  }
  return null;
}

function run(bin, args, timeout = 60000, maxBuffer = 16 * 1024 * 1024) {
  let out;
  try {
    out = execFileSync(bin, args, {
      encoding: 'utf8',
      timeout,
      // Windows 桌面端从 GUI 进程 spawn 控制台程序会闪一下黑窗，
      // 与 videoplay 里 ffmpeg 的处理保持一致
      windowsHide: true,
      maxBuffer,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    // 失败原因与 runAsync 共用一套归类：JSON error 优先，其次超时 / maxBuffer / 信号
    throw new Error(runFailureReason(e, (e && e.stdout) || '', (e && e.stderr) || '', timeout, maxBuffer));
  }
  const line = out.trim().split('\n').pop();
  const info = JSON.parse(line);
  if (!info.ok) throw new Error(info.error || 'rust-tex 失败');
  return info;
}

/**
 * 失败原因。优先用子进程自己吐的 JSON error（rust-tex 失败时会打到 stdout），
 * 没有 JSON 才按中断类型给中文原因。
 * 注意顺序：maxBuffer 超限时 Node 也会 kill 子进程（err.killed=true、signal=SIGTERM），
 * 所以必须先看 code，再判超时，否则「输出太长」会被误报成「执行超时」。
 */
function runFailureReason(err, stdout, stderr, timeout, maxBuffer) {
  const text = String(stdout || '').trim() || String(stderr || '').trim();
  const line = text.split('\n').filter(Boolean).pop() || '';
  try {
    const info = JSON.parse(line);
    if (info && info.error) return info.error;
  } catch { /* 不是 JSON，往下按中断类型判 */ }
  if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return `rust-tex 输出超过上限（${Math.round(maxBuffer / (1024 * 1024))} MB）`;
  }
  if (err && err.killed && err.signal === 'SIGTERM') {
    return `rust-tex 执行超时（${Math.round(timeout / 1000)} 秒）`;
  }
  if (err && err.signal) return `rust-tex 被信号 ${err.signal} 终止`;
  return (err && (err.message || String(err))) || 'rust-tex 执行失败';
}

/**
 * run 的异步版：给主线程里的调用方用（raw 导出解包几百 MB 的 scene.pkg 时，
 * execFileSync 会把事件循环整段占住，/api/settings、/api/outputs 全部排队超时）。
 * 失败原因统一走 runFailureReason，与 run 的 JSON 优先顺序一致。
 */
function runAsync(bin, args, timeout = 60000, maxBuffer = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      maxBuffer,
      stdio: ['ignore', 'pipe', 'pipe'],
    }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(runFailureReason(err, stdout, stderr, timeout, maxBuffer)));
        return;
      }
      const line = String(stdout || '').trim().split('\n').pop();
      try {
        const info = JSON.parse(line);
        if (!info.ok) reject(new Error(info.error || 'rust-tex 失败'));
        else resolve(info);
      } catch {
        // 子进程吐了非 JSON（日志、半截输出），别把 "Unexpected token" 丢给用户
        reject(new Error(`rust-tex 输出无法解析：${line || '(空输出)'}`.slice(0, 200)));
      }
    });
  });
}

function scratch(name) {
  const root = tmpDir();
  if (!root) return null;
  return path.join(root, `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}-${name}`);
}

/**
 * 容器（.pkg / .mpkg）读写。3.0.5 起容器也是 Rust 一条路径：
 * 目录表在 Rust 侧解析/生成，条目数据按需 seek，不整包读进内存。
 */
function pkgList(file) {
  const a = ensureAddon();
  if (a) {
    try {
      const info = a.pkgList(file);
      stats.pkg++;
      return { magic: info.magic, entryCount: info.entryCount, dataStart: info.dataStart, entries: info.entries };
    } catch (e) { throw engineError('pkg-list', e); }
  }
  const bin = requireEngine();
  // 大工程的 --entries 目录表可能有几十万条，1MB 的默认 stdout 上限会直接
  // 让 pkg-list / pkg-pack 以 "maxBuffer exceeded" 失败。这里按元数据留足空间。
  const info = run(bin, ['pkg-list', file], 120000, 128 * 1024 * 1024);
  stats.pkg++;
  return { magic: info.magic, entryCount: info.entryCount, dataStart: info.dataStart, entries: info.entries };
}

/** 目录 -> 容器文件（流式写；返回写入的条目表） */
function pkgPack(dir, outFile, opts = {}) {
  const a = ensureAddon();
  if (a) {
    try {
      const info = a.pkgPack(dir, outFile, opts.magic || 'PKGM0020');
      stats.pkg++;
      return { magic: info.magic, entries: info.list || [], size: fs.statSync(outFile).size, dataBytes: info.dataBytes };
    } catch (e) { throw engineError('pkg-pack', e); }
  }
  const bin = requireEngine();
  const args = ['pkg-pack', dir, outFile, '--magic', opts.magic || 'PKGM0020', '--entries'];
  const info = run(bin, args, opts.timeout || 300000, opts.maxBuffer || 128 * 1024 * 1024);
  stats.pkg++;
  return { magic: info.magic, entries: info.list || [], size: fs.statSync(outFile).size, dataBytes: info.dataBytes };
}

/** 容器文件 -> 目录（逐条落盘，路径做 .. 校验） */
function pkgExtract(file, outDir) {
  const a = ensureAddon();
  if (a) {
    try {
      const list = pkgList(file); // 与 CLI 路径一致：pkg 计数 +1
      const info = a.pkgExtract(file, outDir);
      stats.pkg++;
      return {
        magic: info.magic,
        entryCount: list.entryCount,
        outDir,
        files: list.entries.map((e) => ({ path: e.path, dest: path.join(outDir, e.path), size: e.length })),
      };
    } catch (e) { throw engineError('pkg-extract', e); }
  }
  const bin = requireEngine();
  const list = pkgList(file);
  const info = run(bin, ['pkg-extract', file, outDir], 300000, 16 * 1024 * 1024);
  stats.pkg++;
  return {
    magic: info.magic,
    entryCount: list.entryCount,
    outDir,
    files: list.entries.map((e) => ({ path: e.path, dest: path.join(outDir, e.path), size: e.length })),
  };
}

/**
 * pkgExtract 的异步版：只给 main 服务主线程里的 raw 导出用。
 * 同步版保持不动，因为它剩下的两个调用点都不在 main 的事件循环上：
 *   - pack.js:105 prepareProjectDir：由 packInWorker → packworker.js 调进来，在 worker 线程里；
 *   - pack.js:1090 packFromPath：只被 bin/wempkg.js 的 CLI 分支使用，是独立进程，
 *     阻塞的只是这个 CLI 自己的事件循环，不影响 /api/settings、/api/outputs。
 * 若将来把 packFromPath 接到 HTTP 接口（比如网页上传 .pkg 直接打包），
 * 1090 行就会变成新的主线程阻塞点，届时需要一并放进 worker。
 * 计数与同步版一致：pkg-list 与 pkg-extract 各 +1。
 */
async function pkgExtractAsync(file, outDir) {
  const a = ensureAddon();
  if (a) {
    try {
      // libuv 线程池里跑，不阻塞主线程事件循环
      const info = await a.pkgExtractAsync(file, outDir);
      stats.pkg += 2; // 与 CLI 路径的 pkg-list + pkg-extract 计数口径一致
      return {
        magic: info.magic,
        entryCount: info.entryCount,
        outDir,
        files: (info.entries || []).map((e) => ({ path: e.path, dest: path.join(outDir, e.path), size: e.length })),
      };
    } catch (e) { throw engineError('pkg-extract', e); }
  }
  const bin = requireEngine();
  const list = await runAsync(bin, ['pkg-list', file], 120000, 128 * 1024 * 1024);
  stats.pkg++;
  const info = await runAsync(bin, ['pkg-extract', file, outDir], 300000, 16 * 1024 * 1024);
  stats.pkg++;
  return {
    magic: info.magic,
    entryCount: list.entryCount,
    outDir,
    files: (list.entries || []).map((e) => ({ path: e.path, dest: path.join(outDir, e.path), size: e.length })),
  };
}

/** 读容器里的一条数据（按索引或路径），返回 Buffer */
function pkgRead(file, ref) {
  const a = ensureAddon();
  if (a) {
    try {
      const out = typeof ref === 'number' ? a.pkgReadIndex(file, ref) : a.pkgReadPath(file, String(ref));
      stats.pkg++;
      return Buffer.from(out);
    } catch (e) { throw engineError('读取容器条目', e); }
  }
  const bin = requireEngine();
  const outFile = scratch('pkg-read.bin');
  if (!outFile) throw new Error('临时目录创建失败（无法启动 rust-tex 容器读取）');
  const args = ['pkg-read', file, outFile];
  if (typeof ref === 'number') args.push('--index', String(ref));
  else args.push('--path', String(ref));
  try {
    run(bin, args, 120000);
    stats.pkg++;
    return fs.readFileSync(outFile);
  } catch (e) {
    throw engineError('读取容器条目', e);
  } finally {
    try { fs.unlinkSync(outFile); } catch { /* ignore */ }
  }
}

/** 整包转换：逐条 tex 走 Rust 转换，其余原样，输出新容器（magic 可换） */
function pkgConvert(inFile, outFile, opts = {}) {
  const a = ensureAddon();
  if (a) {
    try {
      const info = a.pkgConvert(inFile, outFile, opts.magic || 'PKGM0020',
        Number(opts.scale) || 1, !!(opts.framesTail), !!opts.keepOnTexError);
      stats.pkg++;
      return info;
    } catch (e) { throw engineError('pkg-convert', e); }
  }
  const bin = requireEngine();
  const args = ['pkg-convert', inFile, outFile, '--magic', opts.magic || 'PKGM0020'];
  if (opts.scale && opts.scale !== 1) args.push('--scale', String(opts.scale));
  if (opts.framesTail) args.push('--frames-tail');
  if (opts.keepOnTexError) args.push('--keep-on-tex-error');
  const info = run(bin, args, opts.timeout || 600000);
  stats.pkg++;
  return info;
}

/** DXT 块解码 -> RGBA8；失败返回 null（调用方转成明确错误） */
function dxtDecode(buf, fmtName, width, height) {
  const a = ensureAddon();
  if (a) {
    try {
      const out = a.dxtDecode(buf, fmtName, width, height);
      stats.dxt++;
      return Buffer.from(out);
    } catch (e) { throw engineError('调用', e); }
  }
  const bin = requireEngine();
  const inFile = scratch('dxt.bin');
  const outFile = scratch('dxt.rgba');
  if (!inFile || !outFile) return null;
  try {
    fs.writeFileSync(inFile, buf);
    run(bin, ['dxt-decode', inFile, outFile, '--format', fmtName, '--width', String(width), '--height', String(height)]);
    stats.dxt++;
    return fs.readFileSync(outFile);
  } catch (e) {
    throw engineError('调用', e);
  } finally {
    for (const f of [inFile, outFile]) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  }
}

function lz4Compress(buf) {
  const a = ensureAddon();
  if (a) {
    try {
      const out = a.lz4Compress(buf);
      stats.lz4++;
      return Buffer.from(out);
    } catch (e) { throw engineError('lz4-compress', e); }
  }
  const bin = requireEngine();
  // 流式：stdin 传原始数据、stdout 收压缩结果，省掉一次写盘 + 一次读盘
  const r = require('child_process').spawnSync(bin, ['lz4-compress', '-', '-'], {
    input: buf,
    timeout: 120000,
    maxBuffer: buf.length + (buf.length >> 8) + (1 << 20), // LZ4 最坏膨胀 ~0.4%
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (r.error || r.status !== 0) {
    const detail = r.error ? r.error.message : (r.stderr ? String(r.stderr).trim().slice(0, 200) : `退出码 ${r.status}`);
    throw engineError('lz4-compress', detail);
  }
  let meta = null;
  try { meta = JSON.parse(String(r.stderr || '').trim().split('\n').pop()); } catch { meta = null; }
  if (!meta || meta.ok !== true || meta.outBytes !== r.stdout.length) {
    throw engineError('lz4-compress', '输出长度与元信息不符');
  }
  stats.lz4++;
  return r.stdout;
}

function lz4Decompress(buf, expectedSize) {
  const a = ensureAddon();
  if (a) {
    try {
      const out = a.lz4Decompress(buf, expectedSize);
      stats.lz4++;
      return Buffer.from(out);
    } catch (e) { throw engineError('调用', e); }
  }
  const bin = requireEngine();
  const inFile = scratch('lz4-c.bin');
  const outFile = scratch('lz4-d.bin');
  if (!inFile || !outFile) return null;
  try {
    fs.writeFileSync(inFile, buf);
    run(bin, ['lz4-decompress', inFile, outFile, '--size', String(expectedSize)]);
    stats.lz4++;
    return fs.readFileSync(outFile);
  } catch (e) {
    throw engineError('调用', e);
  } finally {
    for (const f of [inFile, outFile]) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  }
}

/**
 * PNG 解码 -> RGBA8（直通纹理路径）。走 stdin/stdout 管道：
 * RGBA 动辄几十 MB，落盘再读回比管道更慢，也少一次闪存写入。
 * 尺寸由调用方从 IHDR 读出后传进来，只用来校验输出长度。
 */
function pngDecode(buf, width, height) {
  const need0 = width * height * 4;
  if (!(need0 > 0) || need0 > 512 * 1024 * 1024) return null;
  const a = ensureAddon();
  if (a) {
    try {
      const out = a.pngDecode(buf, width, height);
      if (out.length !== need0) throw engineError('png-decode', `输出长度 ${out.length} != 期望 ${need0}`);
      stats.png++;
      return Buffer.from(out);
    } catch (e) {
      if (e && e.message && e.message.startsWith('rust-tex')) throw e;
      throw engineError('png-decode', e);
    }
  }
  const bin = requireEngine();
  const need = width * height * 4;
  if (!(need > 0) || need > 512 * 1024 * 1024) return null;
  try {
    const r = require('child_process').spawnSync(bin, ['png-decode', '-', '-'], {
      input: buf,
      maxBuffer: need + 65536,
      timeout: 120000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (r.error || r.status !== 0 || !r.stdout) {
      const detail = r.error ? r.error.message : (r.stderr ? r.stderr.toString().trim() : `退出码 ${r.status}`);
      throw engineError('png-decode', detail);
    }
    if (r.stdout.length !== need) {
      throw engineError('png-decode', `输出长度 ${r.stdout.length} != 期望 ${need}`);
    }
    stats.png++;
    return r.stdout;
  } catch (e) {
    if (e && e.message && e.message.startsWith('rust-tex')) throw e;
    throw engineError('png-decode', e);
  }
}

/**
 * JPEG 解码 -> RGBA8（直通纹理路径 / 直接解码）。同样走 stdin/stdout：
 * 尺寸在 Rust 侧算，JSON 从 stderr 取（stdout 只放像素）。
 */
function jpegDecode(buf) {
  const a = ensureAddon();
  if (a) {
    try {
      const r = a.jpegDecode(buf);
      if (!(r && r.width > 0 && r.height > 0)) throw engineError('jpeg-decode', '缺少尺寸信息');
      const data = Buffer.from(r.data);
      if (data.length !== r.width * r.height * 4) {
        throw engineError('jpeg-decode', `输出长度 ${data.length} != 期望 ${r.width * r.height * 4}`);
      }
      stats.jpeg++;
      return { width: r.width, height: r.height, data };
    } catch (e) {
      if (e && e.message && e.message.startsWith('rust-tex')) throw e;
      throw engineError('jpeg-decode', e);
    }
  }
  const bin = requireEngine();
  try {
    const r = require('child_process').spawnSync(bin, ['jpeg-decode', '-', '-'], {
      input: buf,
      maxBuffer: 512 * 1024 * 1024 + 65536,
      timeout: 120000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (r.error || r.status !== 0 || !r.stdout) {
      const detail = r.error ? r.error.message : (r.stderr ? r.stderr.toString().trim() : `退出码 ${r.status}`);
      throw engineError('jpeg-decode', detail);
    }
    let meta = null;
    try {
      const lines = (r.stderr || '').toString().trim().split('\n');
      meta = JSON.parse(lines[lines.length - 1]);
    } catch { meta = null; }
    if (!meta || !(meta.width > 0) || !(meta.height > 0)) {
      throw engineError('jpeg-decode', '缺少尺寸信息');
    }
    if (r.stdout.length !== meta.width * meta.height * 4) {
      throw engineError('jpeg-decode', `输出长度 ${r.stdout.length} != 期望 ${meta.width * meta.height * 4}`);
    }
    stats.jpeg++;
    return { width: meta.width, height: meta.height, data: r.stdout };
  } catch (e) {
    if (e && e.message && e.message.startsWith('rust-tex')) throw e;
    throw engineError('jpeg-decode', e);
  }
}

/**
 * 整包 tex 转换（非直通图路径：parse -> 解码 -> 裁 -> 缩放 -> 写 TEXB0004 -> 自校验）。
 * scale 由调用方按整包统一倍率算好传进来，保持 JS 侧单一事实来源。
 */
function texConvert(buf, scale, framesTail) {
  const a = ensureAddon();
  if (a) {
    try {
      const r = a.texConvert(buf, Number(scale), !!framesTail);
      stats.tex++;
      return {
        bytes: Buffer.from(r.bytes),
        width: r.width,
        height: r.height,
        downsampled: r.downsampled === true,
        verified: r.verified === true,
      };
    } catch (e) { throw engineError('调用', e); }
  }
  const bin = requireEngine();
  const inFile = scratch('tex-in.tex');
  const outFile = scratch('tex-out.tex');
  if (!inFile || !outFile) return null;
  try {
    fs.writeFileSync(inFile, buf);
    const r = run(bin, ['tex-convert', inFile, outFile,
      '--scale', String(scale),
      '--frames-tail', framesTail ? '1' : '0'], 120000);
    stats.tex++;
    return {
      bytes: fs.readFileSync(outFile),
      width: r.width,
      height: r.height,
      downsampled: r.downsampled === true,
      verified: r.verified === true,
    };
  } catch (e) {
    throw engineError('调用', e);
  } finally {
    for (const f of [inFile, outFile]) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  }
}


/**
 * 一批纹理一次转换：job 文件用 NUL 分隔的四元组（scale / framesTail / 输入 / 输出），
 * 一个进程跑完整个包，省掉每张图一次 exec 的固定成本。
 * 返回与 jobs 等长的数组，每项 {ok, width, height, downsampled, error}。
 */
function texConvertBatch(jobs, opts = {}) {
  if (!jobs || !jobs.length) return [];
  const a = ensureAddon();
  if (a) {
    try {
      const scales = jobs.map((j) => Number(j.scale));
      const frames = jobs.map((j) => !!j.framesTail);
      const ins = jobs.map((j) => String(j.inPath));
      const outs = jobs.map((j) => String(j.outPath));
      const arr = a.texConvertBatch(scales, frames, ins, outs, opts.threads ? Number(opts.threads) : 0);
      stats.tex += jobs.length;
      return arr.map((rec) => (rec && rec.ok === true
        ? { ok: true, verified: rec.verified === true, width: rec.width, height: rec.height,
          downsampled: rec.downsampled === true, outBytes: rec.outBytes }
        : { ok: false, error: (rec && rec.error) || '无输出' }));
    } catch (e) { throw engineError('tex-batch', e); }
  }
  const bin = requireEngine();
  const jobFile = scratch('tex-batch.job');
  if (!jobFile) throw engineError('tex-batch', '无法创建临时目录');
  const chunks = [];
  for (const j of jobs) {
    chunks.push(Buffer.from(String(j.scale), 'utf8'), Buffer.alloc(1));
    chunks.push(Buffer.from(j.framesTail ? '1' : '0', 'utf8'), Buffer.alloc(1));
    chunks.push(Buffer.from(j.inPath, 'utf8'), Buffer.alloc(1));
    chunks.push(Buffer.from(j.outPath, 'utf8'), Buffer.alloc(1));
  }
  fs.writeFileSync(jobFile, Buffer.concat(chunks));
  try {
    const argv = ['tex-batch', jobFile];
    if (opts.threads) argv.push('--threads', String(opts.threads));
    const r = require('child_process').spawnSync(bin, argv, {
      encoding: 'utf8',
      timeout: 600000,
      maxBuffer: 16 << 20,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (r.error || r.status !== 0) {
      const detail = r.error ? r.error.message : (r.stderr ? String(r.stderr).trim() : `退出码 ${r.status}`);
      throw new Error(detail);
    }
    stats.tex += jobs.length;
    const lines = String(r.stdout || '').trim().split('\n').filter(Boolean);
    const out = [];
    for (let i = 0; i < jobs.length; i++) {
      let rec = null;
      try { rec = JSON.parse(lines[i]); } catch { rec = null; }
      if (!rec || rec.ok !== true) out.push({ ok: false, error: (rec && rec.error) || '无输出' });
      else out.push({ ok: true, verified: rec.verified === true, width: rec.width, height: rec.height, downsampled: rec.downsampled === true, outBytes: rec.outBytes });
    }
    return out;
  } catch (e) {
    throw engineError('tex-batch', e);
  } finally {
    try { fs.unlinkSync(jobFile); } catch { /* ignore */ }
  }
}

/** 进程退出前清掉临时目录（失败也无所谓，系统会回收） */
function cleanup() {
  if (!tmpRoot) return;
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  tmpRoot = null;
}
process.on('exit', cleanup);

// 主线程在模块加载时先登记 N-API env（worker 才能安全 dlopen）；找不到 addon 就走 CLI
try { ensureAddon(); } catch { /* ignore */ }

module.exports = {
  available,
  info,
  stats,
  dxtDecode,
  lz4Compress,
  lz4Decompress,
  texConvert,
  pkgList,
  pkgPack,
  pkgExtract,
  pkgExtractAsync,
  // 只给测试：runAsync 的失败原因归类（超时 / maxBuffer / 被信号 / JSON error）
  runFailureReason,
  pkgConvert,
  pkgRead,
  texConvertBatch,
  pngDecode,
  jpegDecode,
};
