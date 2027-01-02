'use strict';
/**
 * 视频转码工具：画质档位按「最长边」缩放到目标尺寸。
 *
 * 之前视频纹理只有固定 1920 上限，均衡/流畅会把图片缩小，却不会动视频；
 * video 类型里的原始 mp4 更是完全没经过转码。这里把两边统一到同一套
 * 目标尺寸规则，并优先使用 ffmpeg 的 MediaCodec 硬件 H.264 编码器。
 */
const fs = require('fs');
const ffmpegHelp = require('./ffmpeg');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const mediasandbox = require('./mediasandbox');

const VIDEO_EXT = new Set(['.mp4', '.webm', '.avi', '.wmv', '.mkv', '.mov', '.m4v']);

/**
 * 硬上限的缺省值：0 表示不额外限制，由画质档位自己决定。
 *
 * 原来固定 1920 是早期「手机只认 Full HD」的保守假设，副作用是 1440p/2K 屏
 * 也被一起压到 1080p，而且 high 档声明的 4096 永远被它盖掉。现在交给档位，
 * 这里只保留显式兜底（--video-max-width / WE_MPKG_VIDEO_MAX_WIDTH）。
 */
const DEFAULT_VIDEO_MAX_WIDTH = 0;

/**
 * 调 ffmpeg 时统一的输入侧参数（放在 -i 之前）。
 *
 * -nostdin：父进程从不给 ffmpeg 喂交互命令，别让它去碰 stdin。
 * -protocol_whitelist：只允许本地文件类协议。壁纸里的媒体是解出来的本地文件，
 * 没有理由让 ffmpeg 把输入当成 http/hls/concat/rtmp 再去拉一次网络；
 * crypto 与 data 是部分容器内部引用的协议，保留以免影响正常解码。
 */
const INPUT_GUARD = ['-nostdin', '-protocol_whitelist', 'file,crypto,data'];
/**
 * 按扩展名强制指定输入容器/解复用器。
 * 不可信媒体可能伪装成 mp4 实际是 HLS/concat 等带外部引用的格式；让 ffmpeg 自己探测
 * 会被触发去按清单打开任意本地路径。把解复用器锁死到文件类型，配合 protocol_whitelist
 * 就不会落到 concat/hls 这些能引用别的文件的解析器上。
 */
const INPUT_FORMATS = Object.freeze({
  '.mp4': 'mov', '.m4v': 'mov', '.mov': 'mov',
  '.webm': 'matroska', '.mkv': 'matroska',
  '.avi': 'avi', '.wmv': 'asf',
});
/**
 * 生成带输入封装锁定的 ffmpeg 输入侧参数（放在 -i 之前）。
 * @param {string} file
 */
function inputGuardFor(file) {
  const fmt = INPUT_FORMATS[path.extname(String(file || '')).toLowerCase()];
  return fmt ? [...INPUT_GUARD, '-f', fmt] : INPUT_GUARD.slice();
}
/**
 * 视频档位：按「目标最长边」定上限，码率跟着分辨率走。
 *
 * 和图片档位（tex.js 的 reduction 比例）解耦：图片按 1/2、1/4 缩是官方语义，
 * 视频更关心「最终播放在什么屏幕上」，所以直接给目标长边和对应码率。
 * 1080p 是 Android 兼容性定义里所有设备都保证能解码的底线，1440p/2160p
 * 只有部分机型能稳，默认档位由 recommendPresetForScreen() 按屏幕决定。
 */
/**
 * .pkg / .mpkg 头部用 i32 存 offset 与 length（WE 自己的读取器就是这么解），
 * 所以**数据区总量与单条目都封顶 2 GiB**。超出时打包器会直接报错，
 * 而且是在 2.9 GB 下载 + 纹理转换都跑完之后才报 —— 这才是真正难受的地方。
 * 视频超过预算就按「时长 → 码率」反算着压。上限常量只在 pkgformat.js 里定义一份。
 */
const { PKG_DATA_LIMIT } = require('./pkgformat');
// 不可信媒体隔离：转码输出不可能超过包数据区上限，超过即视为异常并清理
const MAX_TRANSCODE_BYTES = PKG_DATA_LIMIT;

const VIDEO_TARGETS = {
  high: { id: 'high', label: '2160p', maxLongEdge: 3840, kbps: 24000 },
  balanced: { id: 'balanced', label: '1440p', maxLongEdge: 2560, kbps: 14000 },
  smooth: { id: 'smooth', label: '1080p', maxLongEdge: 1920, kbps: 8000 },
  original: { id: 'original', label: '原尺寸', maxLongEdge: 0, kbps: 0 },
};

/** 档位可能是字符串（CLI/请求）或 tex.js 的 preset 对象，统一取 id。 */
function videoPresetId(preset) {
  if (typeof preset === 'string') return preset.toLowerCase();
  if (preset && typeof preset === 'object' && preset.id) return String(preset.id).toLowerCase();
  return 'high';
}

function videoTarget(preset) {
  return VIDEO_TARGETS[videoPresetId(preset)] || VIDEO_TARGETS.high;
}

/** 码率（kbps）按输出最长边取档：1080p→8M、1440p→14M、2160p→24M。 */
function bitrateForLongEdge(edge) {
  const n = Number(edge) || 0;
  if (n <= 1920) return VIDEO_TARGETS.smooth.kbps;
  if (n <= 2560) return VIDEO_TARGETS.balanced.kbps;
  return VIDEO_TARGETS.high.kbps;
}

/**
 * 按设备屏幕最长边推荐档位：1080p 屏→1080p、2K 屏→1440p、2K 以上→2160p。
 * 目标是不超过屏幕、也不低于屏幕，避免「4K 素材在 1080p 屏上白占体积」。
 * 拿不到屏幕信息（桌面端/旧外壳）时回落到 high，保持原行为。
 */
function recommendPresetForScreen(longEdge) {
  const long = Number(longEdge) || 0;
  if (long <= 0) return 'high';
  if (long <= 1920) return 'smooth';
  if (long <= 2560) return 'balanced';
  return 'high';
}

/**
 * 视频档位优先级：显式指定 > 按设备屏幕推荐 > high。
 * 和图片档位分开，避免「按屏幕推荐」把 1080p 手机的静态纹理也压到 1/4。
 */
function resolveVideoPreset(explicit, screenLongEdge) {
  if (typeof explicit === 'string') {
    const id = explicit.toLowerCase();
    if (VIDEO_TARGETS[id]) return id;
  }
  if (explicit && typeof explicit === 'object' && explicit.id) {
    const id = String(explicit.id).toLowerCase();
    if (VIDEO_TARGETS[id]) return id;
  }
  return recommendPresetForScreen(screenLongEdge);
}

function videoMaxWidth(opts = {}) {
  const raw = opts.videoMaxWidth !== undefined
    ? opts.videoMaxWidth
    : process.env.WE_MPKG_VIDEO_MAX_WIDTH;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_VIDEO_MAX_WIDTH;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_VIDEO_MAX_WIDTH;
}

/** 目标最长边：0 表示原样保留。上限由档位决定（1080p/1440p/2160p）。 */
function targetLongEdge(width, height, preset, opts = {}) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const long = Math.max(w, h);
  const t = videoTarget(preset);
  if (long <= 0 || t.maxLongEdge <= 0) return 0;
  let target = Math.min(long, t.maxLongEdge);
  const cap = videoMaxWidth(opts);
  if (cap > 0) target = Math.min(target, cap);
  target = Math.floor(target / 2) * 2;
  return target > 0 && target < long ? target : 0;
}

function isAndroidRuntime(ffmpeg) {
  return process.platform === 'android'
    || process.env.WEM_ANDROID === '1'
    || /libffmpeg\.so$/.test(String(ffmpeg || ''));
}

function nativeLibDirs() {
  const dirs = [];
  for (const d of [process.env.WEM_NATIVE_LIB_DIR, nativeLibDirFromMaps()]) {
    if (d && !dirs.includes(d)) dirs.push(d);
  }
  // Android 的 nativeLibraryDir 有时给的是 .../lib 根目录，真实库在同级 arm64 子目录。
  for (const d of [...dirs]) {
    for (const sub of ['arm64', 'arm64-v8a', 'aarch64']) {
      const p = path.join(d, sub);
      if (!dirs.includes(p)) dirs.push(p);
    }
  }
  return dirs;
}

function nativeLibDirFromMaps() {
  try {
    // Android 上 libnode.so / libwempkg-node.so 一定被映射进进程，
    // 从 /proc/self/maps 反推 nativeLibraryDir，避免只依赖 JNI 传进来的环境变量。
    const maps = fs.readFileSync('/proc/self/maps', 'utf8');
    const m = maps.match(/(\/[^\s]+)\/lib(?:node|wempkg-node)\.so/);
    return m ? path.dirname(m[1]) : null;
  } catch {
    return null;
  }
}

function ffmpegCandidates(opts = {}) {
  const nativeCandidates = nativeLibDirs().map((dir) => path.join(dir, 'libffmpeg.so'));
  return [
    opts.ffmpeg,
    process.env.WEM_FFMPEG,
    ...nativeCandidates,
    process.env.FFMPEG,
    // 只用新版（用户自带 / 官方 9.x 构建 / 安卓预编译 libffmpeg.so 的那份）。
    // 工坊里的媒体文件不可信：旧版 ffmpeg 会把多年积累的已知容器/解码器漏洞
    // 暴露给用户，所以这里不留任何旧版兜底——
    // 找不到就报错并给出下载地址（见 src/ffmpeg.js）。
  ];
}

function findFfmpeg(opts = {}) {
  for (const p of ffmpegCandidates(opts)) {
    if (!p) continue;
    try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch { /* ignore */ }
  }
  // 不要补 which / where / PATH 兜底：PATH 上的 ffmpeg 版本不可控，
  // 会绕过上面“只用新版”的策略。桌面开发请显式设 FFMPEG 或 WEM_FFMPEG。
  return null;
}

/** 从 ffmpeg 的 stderr 里读「Stream #0:0 ... 1920x1080」 */
function parseVideoDims(text) {
  const m = /Video:.*?(\d{2,5})x(\d{2,5})/.exec(String(text || ''));
  if (!m) return null;
  return { width: parseInt(m[1], 10), height: parseInt(m[2], 10) };
}

/** 从 `ffmpeg -i` 的 stderr 里取时长（秒）；取不到返回 0 */
function parseVideoDurationSec(text) {
  const m = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(String(text || ''));
  if (!m) return 0;
  const sec = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
  return Number.isFinite(sec) && sec > 0 ? sec : 0;
}

/**
 * 一次 ffmpeg 调用同时拿尺寸和时长。
 * 之前只解析尺寸、要另外再调一次，超长视频（几 GB）光探测就要多花几秒。
 */
function probeVideoMeta(ffmpeg, file, opts = {}) {
  let text = '';
  try {
    text = execFileSync(ffmpeg, [...inputGuardFor(file), '-hide_banner', '-i', file], {
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30000,
      env: mediasandbox.childEnv(), windowsHide: true,
    }) || '';
  } catch (e) {
    // ffmpeg -i 不带输出文件时固定以 1 退出，信息在 stderr 里
    text = String((e && (e.stderr || e.stdout)) || '');
    if (!parseVideoDims(text) && opts.onLog) {
      const first = String(text || (e && e.message) || '').split('\n').find((l) => l.trim()) || '无法执行 ffmpeg';
      opts.onLog(`  ffmpeg 探测视频失败: ${first.trim().slice(0, 240)}`);
    }
  }
  const dims = parseVideoDims(text);
  const durationSec = parseVideoDurationSec(text);
  const hasAudio = /Stream #\d+:\d+[^\n]*Audio:/i.test(text);
  if (!dims) return (durationSec || hasAudio) ? { width: 0, height: 0, durationSec, hasAudio } : null;
  return { width: dims.width, height: dims.height, durationSec, hasAudio };
}

/**
 * 按「总预算 + 时长」反算码率（kbps）。
 * 保底 1.5 Mbps：再低就没有可用画质了，这种情况下宁可让打包失败并说清楚原因，
 * 也不要产出一个糊成一片的壁纸。
 */
function bitrateForSizeBudget(durationSec, budgetBytes) {
  const sec = Number(durationSec) || 0;
  const bytes = Number(budgetBytes) || 0;
  if (!(sec > 0) || !(bytes > 0)) return 0;
  const kbps = Math.floor((bytes * 8) / 1000 / sec);
  return Math.max(1500, kbps);
}

function probeVideoDims(ffmpeg, file, opts = {}) {
  try {
    const out = execFileSync(ffmpeg, [...inputGuardFor(file), '-hide_banner', '-i', file], {
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30000,
      env: mediasandbox.childEnv(), windowsHide: true,
    });
    return parseVideoDims(out);
  } catch (e) {
    // ffmpeg -i 不带输出文件时固定以 1 退出，尺寸信息在 stderr 里
    const text = (e && (e.stderr || e.stdout)) || '';
    const dims = parseVideoDims(text);
    if (!dims && opts.onLog) {
      const first = String(text || e.message || '').split('\n').find((l) => l.trim()) || '无法执行 ffmpeg';
      opts.onLog(`  ffmpeg 探测视频失败: ${first.trim().slice(0, 240)}`);
    }
    return dims;
  }
}

function scaleFilter(width, height, target) {
  // 按最长边锁：横屏锁 width，竖屏锁 height，另一边自动偶数。
  return height > width
    ? `scale=-2:${target}:flags=lanczos`
    : `scale=${target}:-2:flags=lanczos`;
}

/** CRF 按输出分辨率微调：低分辨率档给更高质量，4K 档略收一点控制体积 */
function crfForLongEdge(edge) {
  const n = Number(edge) || 0;
  if (n <= 1920) return 21;
  if (n <= 2560) return 22;
  return 23;
}

function encoderArgs(ffmpeg, kbps, opts = {}) {
  const k = Math.max(1000, Math.round(Number(kbps) || VIDEO_TARGETS.smooth.kbps));
  if (isAndroidRuntime(ffmpeg)) {
    // Android 预编译 ffmpeg 走 MediaCodec 硬件 H.264 编码，不依赖 libx264/GPL。
    // 码率必须跟分辨率走：4K 喂 4Mbps 会比 1080p 糊得更厉害。
    return ['-c:v', 'h264_mediacodec', '-b:v', `${k}k`, '-pix_fmt', 'yuv420p'];
  }
  // 桌面端用 CRF 控质量，maxrate 只是防高频画面（雨帘/粒子）码率暴涨的上限
  const crf = crfForLongEdge(opts.target);
  return ['-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-preset', 'medium', '-crf', String(crf), '-maxrate', `${k}k`, '-bufsize', `${k * 4}k`];
}

function audioArgsFor(opts = {}) {
  // frameOnly 单帧兜底不需要音轨；其余情况只要有音轨且未明确要求剥离，就转成 AAC 保留
  if (opts.frameOnly || !opts.keepAudio || opts.hasAudio === false) return ['-an'];
  return ['-c:a', 'aac', '-b:a', '160k', '-ac', '2'];
}

function runTranscode(ffmpeg, src, dst, width, height, target, opts = {}) {
  const kbps = opts.kbps ? Math.min(opts.kbps, bitrateForLongEdge(target) || Infinity) : bitrateForLongEdge(target);
  execFileSync(ffmpeg, [
    ...inputGuardFor(src),
    '-y', '-loglevel', 'error',
    '-i', src,
    ...audioArgsFor(opts),
    '-vf', scaleFilter(width, height, target),
    ...encoderArgs(ffmpeg, kbps, { target }),
    // frameOnly：码流被截断/解不开时的兜底，只取一帧编成 H.264（图层还在，但不再动）
    ...(opts.frameOnly ? ['-frames:v', '1'] : []),
    '-movflags', '+faststart',
    '-fs', String(MAX_TRANSCODE_BYTES),
    dst,
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: (opts && opts.timeoutMs) || 10 * 60 * 1000,
    maxBuffer: 8 * 1024 * 1024,
    env: mediasandbox.childEnv(),
    windowsHide: true,
  });
  if (!fs.existsSync(dst)) throw new Error('转码产物为空');
  const outSize = fs.statSync(dst).size;
  if (outSize < 24) throw new Error('转码产物为空');
  if (outSize >= MAX_TRANSCODE_BYTES) {
    try { fs.rmSync(dst, { force: true }); } catch { /* ignore */ }
    throw new Error('转码产物超过大小上限');
  }
  const head = fs.readFileSync(dst).subarray(4, 8).toString('latin1');
  if (head !== 'ftyp') throw new Error('转码产物不是有效的 MP4');
  return probeVideoDims(ffmpeg, dst) || {
    width: height > width ? Math.max(2, Math.round(width * target / height / 2) * 2) : target,
    height: height > width ? target : Math.max(2, Math.round(height * target / width / 2) * 2),
  };
}

/**
 * 可写的临时根目录。
 *
 * 安卓上 os.tmpdir() 在 TMPDIR 没进 node 进程时会退回 /tmp，而 /tmp 在安卓是
 * 只读根目录（应用域写它一律 EACCES），视频转码当场失败。所以这里不相信单个
 * 来源：候选逐个 mkdir + 写权限验证，第一个能用就用。
 *
 * `.cache/pkg-tmp` 落在工程目录里（安卓是 filesDir，必然可写），且名字带 pkg-
 * 前缀，会被 cachegc 当临时目录回收。
 */
function tempRoot() {
  const candidates = [
    process.env.WEM_TMPDIR,
    process.env.TMPDIR,
    path.join(__dirname, '..', '.cache', 'pkg-tmp'),
    os.tmpdir(),
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch { /* 换下一个候选 */ }
  }
  return os.tmpdir();
}

/**
 * 把内存里的视频载荷缩到目标最长边，输出独立 MP4。
 * @returns {{mp4:Buffer,width:number,height:number}|null}
 */
function transcodeBuffer(buf, { width, height, target, ffmpeg, opts = {} }) {
  if (!buf || !target || target <= 0 || !ffmpeg) return null;
  const tmp = fs.mkdtempSync(path.join(tempRoot(), 'wempkg-video-'));
  try {
    const isWebm = buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    const src = path.join(tmp, 'in' + (isWebm ? '.webm' : '.mp4'));
    const dst = path.join(tmp, 'out.mp4');
    fs.writeFileSync(src, buf);
    // 部分机型的 MediaCodec 编码器不认 2K/4K 尺寸：先按目标编，失败再退 1080p。
    // 比直接交给上层退化成单帧（画面静止）体验好得多。桌面 libx264 不需要这层。
    const targets = isAndroidRuntime(ffmpeg) && target > 1920 ? [target, 1920] : [target];
    let lastErr = null;
    for (const t of targets) {
      try {
        const dims = runTranscode(ffmpeg, src, dst, width, height, t, opts);
        return { mp4: fs.readFileSync(dst), width: dims.width, height: dims.height };
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * 原子替换：POSIX 的 rename 直接覆盖，Windows 目标存在时会 EEXIST/EPERM，
 * 退化成先删目标再 rename。只在同一个输出目录里调用，避免跨盘失败。
 */
function replaceFileSync(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    fs.rmSync(to, { force: true });
    fs.renameSync(from, to);
  }
}

/**
 * 转码 video 类型 mpkg 的 project.json 指向的原始视频。
 * 输出沿用原文件名（非 mp4 容器改成同名 .mp4，并同步改 project.json）。
 */
function transcodeProjectVideo(projectDir, preset, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const warnings = [];
  let project;
  try {
    project = JSON.parse(fs.readFileSync(path.join(projectDir, 'project.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return { changed: false, warnings };
  }
  const rel = typeof project.file === 'string' ? project.file.replace(/\\/g, '/') : '';
  if (!rel || !VIDEO_EXT.has(path.extname(rel).toLowerCase())) return { changed: false, warnings };
  const src = path.resolve(projectDir, rel);
  if (!src.startsWith(path.resolve(projectDir) + path.sep) || !fs.existsSync(src)) {
    warnings.push(`video 类型项目引用的视频不存在: ${rel}`);
    return { changed: false, warnings };
  }

  const ffmpeg = opts.ffmpeg || findFfmpeg(opts);
  if (!ffmpeg) {
    // 桌面端没有内置 ffmpeg：明确告诉用户去哪下、放哪里，不做静默降级
    warnings.push(`video 类型视频需要降分辨率，但本机没找到 ffmpeg，原样保留: ${rel} —— ${ffmpegHelp.missingHelpShort()}`);
    if (opts.onLog) opts.onLog(`  ${ffmpegHelp.missingHelp()}`);
    return { changed: false, warnings };
  }
  const meta = probeVideoMeta(ffmpeg, src, opts);
  const dims = meta && meta.width ? { width: meta.width, height: meta.height } : null;
  if (!dims) {
    warnings.push(`无法读取视频尺寸，跳过转码: ${rel}`);
    return { changed: false, warnings };
  }
  let target = targetLongEdge(dims.width, dims.height, opts.videoPreset || preset, opts);

  // 体积预算：容器是 i32 offset，单条目/总量都封顶 2 GiB。
  // 素材本身已经比预算大时，就算分辨率不用降也必须重压一遍 —— 否则要等
  // 「下载 2.9 GB + 转完全部纹理」之后才在写容器那一步失败。
  const srcSize = (() => { try { return fs.statSync(src).size; } catch { return 0; } })();
  const budget = Number(opts.maxPkgBytes) > 0 ? Number(opts.maxPkgBytes) : PKG_DATA_LIMIT;
  // 触发线 0.85、目标 0.80：视频只是容器里的一条，得给纹理/preview 留出余量，
  // 否则压完刚好卡在 2 GiB 附近，写容器时又会因为总量超限失败一次。
  const overBudget = srcSize > budget * 0.85;
  const sizeKbps = overBudget
    ? bitrateForSizeBudget(meta && meta.durationSec, budget * 0.8)
    : 0;

  if (!target && !overBudget) {
    onLog(`  视频 ${rel} ${dims.width}x${dims.height}，当前画质档位无需降分辨率`
      + (meta.hasAudio ? '，自带音轨保持不变' : ''));
    return { changed: false, warnings, keptAudio: !!meta.hasAudio };
  }
  if (overBudget) {
    // 码率被预算压得很低时，分辨率也要跟着降：4K 塞 8 Mbps 的观感远不如 1080p，
    // 而且手机端 MediaCodec 编 4K 本来就更慢（超长视频会直接撞 10 分钟超时）。
    const capByBitrate = sizeKbps >= 16000 ? 2160 : (sizeKbps >= 9000 ? 1920 : 1280);
    if (!target || target > capByBitrate) {
      target = Math.min(Math.max(dims.width, dims.height), capByBitrate);
    }
    const dur = meta && meta.durationSec;
    const mb = (n) => (n / 1048576 >= 10 ? (n / 1048576).toFixed(0) : (n / 1048576).toFixed(1));
    onLog(`  视频 ${rel} ${mb(srcSize)} MB 超过容器预算（${(budget / 1073741824).toFixed(1)} GiB），`
      + `按${dur ? ` ${(dur / 60).toFixed(1)} 分钟` : '未知时长'}重压到 ${Math.round(sizeKbps)} kbps 以内`);
  }

  const ext = path.extname(rel).toLowerCase();
  const outRel = (ext === '.mp4' || ext === '.m4v') ? rel : rel.replace(/\.(webm|avi|wmv|mkv|mov)$/i, '.mp4');
  const out = path.resolve(projectDir, outRel);
  const tmp = out + '.tmp.mp4';
  try {
    // 与 transcodeBuffer 一致：安卓上高分辨率编码失败时退到 1080p 再试一次
    const retryTargets = isAndroidRuntime(ffmpeg) && target > 1920 ? [target, 1920] : [target];
    let res = null;
    let lastErr = null;
    for (const t of retryTargets) {
      try {
        // 视频类型默认保留自带音轨（手机端支持视频音轨；是否静音由用户在壁纸引擎里控制）：
        // 以前重编码固定 -an，导致同一个视频在「原尺寸」有声音、降分辨率后突然没声音。
        const keepAudio = meta.hasAudio && opts.stripVideoAudio !== true;
        res = runTranscode(ffmpeg, src, tmp, dims.width, dims.height, t, {
          ...opts,
          keepAudio,
          hasAudio: !!meta.hasAudio,
          // 超预算重压通常比常规转码慢得多（长视频 + 硬件编码），给 30 分钟
          ...(sizeKbps ? { kbps: sizeKbps, timeoutMs: 30 * 60 * 1000 } : {}),
        });
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!res) throw lastErr;
    if (outRel === rel) {
      // 不能用 copyFileSync(tmp, src) 直接覆盖源文件：拷贝中途失败/断电会把原视频
      // 截成半截，原来的好文件也没了。rename 在同一目录内是原子的。
      replaceFileSync(tmp, src);
    } else {
      // 先把新视频放到位，再原子替换 project.json，最后才删旧源文件。
      // 这样任何一步失败，旧 project.json 仍指向仍然存在的旧视频，不会出现「引用已删文件」。
      const projectFile = path.join(projectDir, 'project.json');
      const tmpProject = projectFile + '.tmp-' + process.pid;
      project.file = outRel;
      fs.writeFileSync(tmpProject, JSON.stringify(project, null, 2));
      replaceFileSync(tmp, out);
      replaceFileSync(tmpProject, projectFile);
      fs.rmSync(src, { force: true });
    }
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    const outSize = (() => { try { return fs.statSync(path.resolve(projectDir, outRel)).size; } catch { return 0; } })();
    const audioNote = meta.hasAudio
      ? (opts.stripVideoAudio === true ? '，音轨已按要求移除' : '，音轨保留（AAC）')
      : '';
    onLog(`  视频 ${rel} ${dims.width}x${dims.height} -> ${res.width}x${res.height}`
      + `${outSize && srcSize ? `，${(srcSize / 1048576).toFixed(0)} MB -> ${(outSize / 1048576).toFixed(0)} MB` : ''}`
      + `（${isAndroidRuntime(ffmpeg) ? 'MediaCodec' : 'libx264'}${audioNote}）`);
    if (outSize > budget) {
      // 已经压过了还超：直接说清楚是「这条素材太长」，不要让用户去猜
      warnings.push(`转码后仍有 ${(outSize / 1073741824).toFixed(2)} GB，超过容器上限：`
        + '这条视频太长，打包会失败。建议换更短的视频，或把画质档位调低后再试');
    }
    return { changed: true, warnings, from: dims, to: res, file: outRel, keptAudio: !!(meta.hasAudio && opts.stripVideoAudio !== true) };
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    const msg = String((e && e.message) || e).split('\n')[0];
    warnings.push(`视频转码失败，原样保留: ${rel}（${msg}）`);
    return { changed: false, warnings, keptAudio: !!meta.hasAudio };
  }
}

module.exports = {
  VIDEO_EXT,
  INPUT_GUARD,
  INPUT_FORMATS,
  inputGuardFor,
  VIDEO_TARGETS,
  PKG_DATA_LIMIT,
  MAX_TRANSCODE_BYTES,
  probeVideoMeta,
  parseVideoDurationSec,
  bitrateForSizeBudget,
  videoMaxWidth,
  videoPresetId,
  videoTarget,
  bitrateForLongEdge,
  crfForLongEdge,
  audioArgsFor,
  recommendPresetForScreen,
  resolveVideoPreset,
  targetLongEdge,
  findFfmpeg,
  ffmpegCandidates,
  tempRoot,
  transcodeBuffer,
  transcodeProjectVideo,
};
