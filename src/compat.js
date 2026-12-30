/**
 * 打包前兼容性报告：在真正转换纹理之前，先告诉用户“这条壁纸手机会不会出问题、慢在哪”。
 *
 * 只读扫描项目目录（.tex / 视频 / 音频 / project.json），不做任何转换，几秒钟就能出结果。
 * 结论分三档：ok（可直接用）/ warn（能用但有取舍）/ bad（大概率黑屏，别白花时间）。
 */
const fs = require('fs');
const path = require('path');
const { resolveInside } = require('./fsutil');

const tex = require('./tex');

const VIDEO_EXT = new Set(['.mp4', '.webm', '.avi', '.wmv', '.mkv', '.mov', '.m4v']);
/** 桌面端可执行载荷：project.json 的 file 指向这些东西，本质是 application 类型 */
const DESKTOP_PAYLOAD_EXT = /\.(exe|dll|bat|cmd|msi|com)$/i;

/**
 * project.json 的 file 是否指向桌面端程序。
 * 工坊里有一类条目把自己写成 "scene"，实际 file 是 app_wallpaper.exe（原生程序 + 隐写帧），
 * 手机端没有运行环境，按场景去加载就是一块黑屏 —— 必须按 application 处理。
 * @returns {string} 命中的文件名，没命中返回空串
 */
function desktopPayloadOf(project) {
  const declared = project && typeof project.file === 'string' ? project.file.replace(/\\/g, '/') : '';
  return DESKTOP_PAYLOAD_EXT.test(declared) ? declared : '';
}

function walk(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

function readProject(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'project.json'), 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function fmtMB(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 估算转成 RGBA8 后占多少显存（只算主 mip，不含视频纹理） */
function rgbaBytes(texInfo, preset) {
  const w = texInfo.header.imageWidth || texInfo.header.textureWidth;
  const h = texInfo.header.imageHeight || texInfo.header.textureHeight;
  const reduction = preset && preset.reduction ? preset.reduction : 1;
  const cap = preset && preset.maxDimension ? preset.maxDimension : 0;
  let tw = Math.max(1, Math.floor(w / reduction));
  let th = Math.max(1, Math.floor(h / reduction));
  if (cap && (tw > cap || th > cap)) {
    const k = cap / Math.max(tw, th);
    tw = Math.max(1, Math.floor(tw * k));
    th = Math.max(1, Math.floor(th * k));
  }
  return tw * th * 4;
}

/**
 * @param {string} projectDir 已解包的项目目录（scene 类要先把 scene.pkg 解开）
 * @param {{type?:string, preset?:object|string, platform?:string}} opts
 * @returns {{level:'ok'|'warn'|'bad', type:string, platform:string, summary:string,
 *           warnings:string[], notes:string[], textures:object, audio:object, video:object}}
 */
/**
 * 读项目里的场景文件（project.json 的 file，默认 scene.json）。
 * 解不开就当没有：compat 只是给提示，不能因为场景文件读不了就挡住打包。
 */
function readScene(projectDir, project) {
  const declared = project && typeof project.file === 'string' && project.file.trim() ? project.file.trim() : 'scene.json';
  // 工坊/桌面工程的 project.json 常把 file 写成 scene.pkg，但打包前 scene.pkg 已被解成 scene.json；
  // 先按声明路径读，读不到再回退 scene.json，避免 HDR/阴影等兼容性提示丢失。
  const names = [declared];
  if (declared !== 'scene.json') names.push('scene.json');
  for (const name of names) {
    try {
      const scenePath = resolveInside(projectDir, name);
      if (!scenePath) continue;
      const scene = JSON.parse(fs.readFileSync(scenePath, 'utf8').replace(/^\uFEFF/, ''));
      if (scene && typeof scene === 'object') return scene;
    } catch { /* try next */ }
  }
  return null;
}

/**
 * 手机端画质差异（官方文档明写的，不是我们转坏了）：
 * 「Textures can be reduced during the transfer, HDR bloom and volumetric lighting do not exist there,
 *   and 2D scenes have no shadows.」——docs.wallpaperengine.io/scene/ai-reference.md §7
 *
 * 用户拿电脑上的画面和手机比，最容易得出「打包坏了」的结论，所以单独给一条说明。
 * 只做字符串级判断：这些键名是官方文档里列全的（hdr / castshadow / volumetric），误报代价也只是一句提示。
 * @param {object|null} scene
 * @returns {string[]}
 */
function mobileVisualNotes(scene) {
  if (!scene || typeof scene !== 'object') return [];
  let text = '';
  try { text = JSON.stringify(scene); } catch { return []; }
  const out = [];
  if (/"hdr"\s*:\s*true/i.test(text)) {
    out.push('用了 HDR bloom：手机端没有 HDR 泛光，画面会比电脑上暗、平一些');
  }
  if (/"castshadow"\s*:\s*true/i.test(text)) {
    out.push('开了实时阴影：手机端 2D 场景不画阴影（3D 场景按机型降级）');
  }
  if (/volumetric/i.test(text)) {
    out.push('用了体积光：手机端没有这个效果');
  }
  return out;
}

function inspect(projectDir, opts = {}) {
  const preset = typeof opts.preset === 'string' ? tex.presetOf(opts.preset) : (opts.preset || tex.presetOf('high'));
  const platform = opts.platform || process.platform;
  const project = readProject(projectDir);
  const declared = project && typeof project.type === 'string' ? project.type.toLowerCase() : '';
  const desktopPayload = desktopPayloadOf(project);
  // 声明成 scene/video 但 file 是 .exe 的条目，按 application 判：手机端跑不了，只会黑屏
  const type = desktopPayload ? 'application' : (opts.type || declared || 'unknown');
  const warnings = [];
  const notes = [];

  const files = walk(projectDir, []);
  let totalBytes = 0;
  const videoFiles = [];
  const audioFiles = [];
  const texFiles = [];
  const htmlFiles = [];
  for (const f of files) {
    let st;
    try { st = fs.statSync(f); } catch { continue; }
    totalBytes += st.size;
    const ext = path.extname(f).toLowerCase();
    if (VIDEO_EXT.has(ext)) videoFiles.push({ path: f, size: st.size });
    else if (/\.(mp3|ogg|wav|flac|m4a)$/.test(ext)) audioFiles.push({ path: f, size: st.size });
    else if (ext === '.tex') texFiles.push(f);
    else if (/\.html?$/i.test(ext)) htmlFiles.push(f);
  }

  let texCount = 0;
  let videoTex = 0;
  let decodeTex = 0;
  let brokenTex = 0;
  const brokenFiles = [];
  let maxW = 0;
  let maxH = 0;
  let estimateRgba = 0;
  for (const f of texFiles) {
    let t;
    try {
      t = tex.parseTex(fs.readFileSync(f));
    } catch {
      brokenTex++;
      brokenFiles.push(path.relative(projectDir, f));
      continue;
    }
    texCount++;
    const kind = tex.classify(t);
    maxW = Math.max(maxW, t.header.imageWidth || t.header.textureWidth);
    maxH = Math.max(maxH, t.header.imageHeight || t.header.textureHeight);
    if (kind === 'video') {
      videoTex++;
      continue;
    }
    if (kind !== 'mobile' && kind !== 'passthrough') decodeTex++;
    estimateRgba += rgbaBytes(t, preset);
  }

  if (brokenTex) {
    const names = brokenFiles.slice(0, 3).join('、') + (brokenFiles.length > 3 ? ' 等' : '');
    warnings.push(`${brokenTex} 个 .tex 解析失败，可能已经损坏或是特殊格式（${names}）`);
  }

  const videoUtil = require('./video');
  const hasFfmpeg = !!videoUtil.findFfmpeg();

  if (type === 'application') {
    warnings.push(desktopPayload
      ? `project.json 里的 ${desktopPayload} 是桌面端程序（application），手机版没有运行环境，装上就是黑屏`
      : 'application 类型依赖桌面端运行时，手机版 Wallpaper Engine 打不开');
  }
  if (type === 'web') {
    notes.push('网页类会补成离线网页包（PWA），由 App 内置 WebView 打开');
  }
  if (type === 'preset') notes.push('预设类没有实际内容，打包后通常不能单独使用');
  if (type === 'scene') {
    for (const n of mobileVisualNotes(readScene(projectDir, project))) notes.push(n);
  }

  if (videoTex > 0) {
    const target = videoUtil.targetLongEdge(maxW, maxH, preset);
    if (!hasFfmpeg && target > 0) {
      warnings.push(`含 ${videoTex} 个视频纹理，当前画质需要缩到 ${target}px，但本机没有 ffmpeg，只能原样保留`);
    } else if (target > 0) {
      notes.push(`视频纹理最大 ${maxW}×${maxH}，当前画质会缩到最长边 ${target}px`);
    } else {
      notes.push(`含 ${videoTex} 个视频纹理（${maxW}×${maxH}），当前画质可原样复用`);
    }
  }

  // video 类型的正片就是 mp4，本来就没有 .tex，别按 scene 的结构去要求它。
  // 只有 scene 才是「纹理包在 scene.pkg 里」的结构，缺 tex 才说明没解开或下载不全；
  // video 只在「既没视频也没纹理」时才提示，那才是真的不完整。
  if (!texFiles.length && (type === 'scene' || (type === 'video' && !videoFiles.length))) {
    warnings.push('没有找到任何 .tex 纹理：可能这个条目用了非常规结构，或下载不完整');
  }
  const rgbaMB = estimateRgba / 1024 / 1024;
  if (rgbaMB > 320) {
    warnings.push(`按当前画质预计显存约 ${rgbaMB.toFixed(0)} MB，低内存手机可能被杀进程；建议改「均衡」或「流畅」`);
  } else if (rgbaMB > 160) {
    notes.push(`预计显存约 ${rgbaMB.toFixed(0)} MB，6 GB 以下内存建议选「均衡」`);
  }

  if (audioFiles.length) {
    notes.push(`含 ${audioFiles.length} 个音频文件，默认会被剥离（可勾「保留音频」）`);
  }
  if (videoFiles.length && type !== 'video') {
    // application 条目里的 mp4 通常只是几秒预览，不能被当成「按视频播放」的正片
    notes.push(type === 'application'
      ? `含 ${videoFiles.length} 个视频文件，但只是预览片段，不是壁纸正片`
      : `含 ${videoFiles.length} 个视频文件，按视频播放处理`);
  }

  const level = (type === 'application' || (type === 'web' && warnings.length)) ? 'bad'
    : (warnings.length ? 'warn' : 'ok');

  const summary = level === 'bad'
    ? '不兼容：这条大概率在手机上黑屏'
    : (level === 'warn' ? '需注意：能打包，但有上面列出的取舍' : '兼容性良好，可直接打包');

  return {
    level,
    type,
    platform,
    summary,
    warnings,
    notes,
    preset: { id: preset.id, label: preset.label, reduction: preset.reduction, maxDimension: preset.maxDimension },
    textures: {
      files: texFiles.length, parsed: texCount, video: videoTex, needsDecode: decodeTex,
      broken: brokenTex, maxWidth: maxW, maxHeight: maxH, estimatedRgbaMB: Math.round(rgbaMB),
    },
    video: { files: videoFiles.length, bytes: videoFiles.reduce((n, v) => n + v.size, 0) },
    audio: { files: audioFiles.length, bytes: audioFiles.reduce((n, v) => n + v.size, 0) },
    html: { files: htmlFiles.length },
    totalBytes,
    totalText: fmtMB(totalBytes),
    tools: { ffmpeg: hasFfmpeg },
  };
}


/**
 * 下载前兼容性摘要：还没下载/解包时，只能根据工坊条目元数据（标签、体积）做初步预判。
 * 结果用于详情页在点「下载」前给出直观提示；下载完成后工具箱里的 inspect 才是完整预检。
 * @param {{tags?:string[], fileSize?:number, title?:string, description?:string}} item
 */
function summarizeItem(item) {
  const src = item && typeof item === 'object' ? item : {};
  const rawTags = Array.isArray(src.tags) ? src.tags : [];
  const tags = rawTags
    .map((t) => (typeof t === 'string' ? t : (t && typeof t.tag === 'string' ? t.tag : '')))
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  // 只对「类型」标签做精确匹配，避免内容标签里出现“程序/app”等字样被误判成应用类壁纸。
  const tagSet = new Set(tags);
  const typeHits = [];
  if (['application', 'app', '应用', '应用程序', '程序'].some((x) => tagSet.has(x))) typeHits.push('application');
  if (['web', '网页'].some((x) => tagSet.has(x))) typeHits.push('web');
  if (['video', '视频'].some((x) => tagSet.has(x))) typeHits.push('video');
  if (['scene', '场景'].some((x) => tagSet.has(x))) typeHits.push('scene');
  if (['preset', '预设'].some((x) => tagSet.has(x))) typeHits.push('preset');
  const ambiguous = typeHits.length > 1;
  const type = ambiguous ? 'unknown' : (typeHits[0] || 'unknown');

  const bytes = Number(src.fileSize);
  const sizeBytes = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0;
  const warnings = [];
  const notes = [];
  let level = 'ok';

  if (type === 'application') {
    level = 'bad';
    warnings.push('应用类壁纸依赖桌面端运行环境，手机端无法直接运行，通常只会黑屏');
  } else if (type === 'web') {
    level = 'warn';
    warnings.push('网页类壁纸在手机端只能导出原始资源，不能直接打包成可播放的 MPKG');
  } else if (type === 'preset') {
    level = 'warn';
    warnings.push('预设类通常没有独立的壁纸内容，不能单独使用');
  } else if (type === 'video') {
    notes.push('视频类兼容性通常较好，转换时会按所选视频画质档位处理');
  } else if (type === 'scene') {
    notes.push('场景类能否流畅运行取决于纹理分辨率与显存，下载后可在工具箱查看完整预检');
  } else {
    level = 'unknown';
    notes.push(ambiguous
      ? '标签同时包含多种类型（如场景与应用），下载后可在工具箱确认实际类型'
      : '未能从标签判断壁纸类型，下载后可在工具箱做完整预检');
  }

  if (sizeBytes >= 2 * 1024 * 1024 * 1024) {
    if (level === 'ok' || level === 'unknown') level = 'warn';
    warnings.push(`原始体积 ${fmtMB(sizeBytes)} 较大，建议连接 Wi‑Fi 下载并预留足够存储空间`);
  } else if (sizeBytes >= 500 * 1024 * 1024) {
    notes.push(`原始体积 ${fmtMB(sizeBytes)} 较大，建议连接 Wi‑Fi 下载`);
  }
  if (type === 'scene' && sizeBytes >= 500 * 1024 * 1024) {
    notes.push('大体积场景通常含高分辨率纹理，低内存手机建议选择「均衡」或「流畅」档位');
  }

  const summary = level === 'bad'
    ? '可能不兼容：下载后大概率无法正常显示'
    : (level === 'warn' ? '需注意：下载前先了解以下限制' : (level === 'unknown' ? '暂无法判断类型，下载后可做完整预检' : '通常可以正常转换'));

  return {
    level,
    type,
    sizeBytes,
    source: 'workshop-metadata',
    summary,
    warnings,
    notes,
  };
}

module.exports = { inspect, summarizeItem, desktopPayloadOf, mobileVisualNotes };
