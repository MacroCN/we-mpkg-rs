'use strict';
/**
 * 打包流水线：创意工坊条目目录 -> .mpkg
 *
 * 步骤：
 *   1. 读 project.json 判断壁纸类型（video / scene / web / application / preset）
 *   2. scene 类：把 scene.pkg 解包成散装资源（手机版不读嵌套 pkg）
 *   3. 音频剥离（默认）→ 生成转换计划 + 断点
 *   4. 纹理按路由转换（DXT/直通图/原始像素 → RGBA8 + LZ4，超预算保留原文件），
 *      .frag/.vert 做 GLSL→GLSL ES 兼容改写（详见 src/tex.js、src/shadercompat.js）
 *   5. 可选：如额外提供同一壁纸的手机版 mpkg（--reference），用其中的 .tex/.frag/.vert 覆盖
 *   6. 以 PKGM0020（视频类可选 PKGM0014）重新封装
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pkgformat = require('./pkgformat');
const rusttex = require('./rusttex');
const tex = require('./tex');
const videoUtil = require('./video');
const shadercompat = require('./shadercompat');
const convertplan = require('./convertplan');
const { writeJsonAtomic } = require('./atomic-file');
const { config, ensureDirs, tempDir } = require('./config');
const activeMarker = require('./active-marker');
const { relPath, resolveInside, walkFiles, truncateUtf8 } = require('./fsutil');
const fsutil = require('./fsutil');
const memguard = require('./memguard');

const VIDEO_EXT = new Set(['.mp4', '.webm', '.avi', '.wmv', '.mkv', '.mov', '.m4v']);
const SCENE_PKG = 'scene.pkg';
const REFERENCE_OVERRIDE_EXT = new Set(['.tex', '.frag', '.vert']);

/** 取消检查：长流程在阶段边界抛错，由 worker 正常回传取消状态，避免主线程硬杀线程留下半截临时文件 */
function checkCancelled(opts) {
  if (opts && typeof opts.isCancelled === 'function' && opts.isCancelled()) {
    const e = new Error('任务已取消');
    e.cancelled = true;
    e.code = 'CANCELLED';
    throw e;
  }
}

function safeFileName(s) {
  const cleaned = String(s || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
    .trim();
  // 给重名后缀 " (2)" 与 ".mpkg" 留出余量，整体不超过 180 字节
  return truncateUtf8(cleaned, 180).trim() || 'wallpaper';
}

function listFiles(dir) {
  const out = [];
  // 读不了子目录要直接抛：解包/拷贝阶段静默少文件，包里就缺资源了
  walkFiles(dir, (abs) => out.push(abs));
  // 固定顺序：不同文件系统 readdir 顺序不一致，排序后保证同一条目在任意平台产出完全相同的字节
  out.sort((a, b) => {
    const ra = relPath(dir, a);
    const rb = relPath(dir, b);
    return ra < rb ? -1 : (ra > rb ? 1 : 0);
  });
  return out;
}

function readProjectJson(dir) {
  const p = path.join(dir, 'project.json');
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    return { __parseError: e.message };
  }
}

/** 判断壁纸类型 */
function detectType(itemDir, project) {
  const p = project || readProjectJson(itemDir);
  const declared = p && typeof p.type === 'string' ? p.type.toLowerCase() : '';
  // file 指向 .exe/.dll 的条目：不管 project.json 自称 scene 还是别的，都是桌面端程序
  const desktopPayload = require('./compat').desktopPayloadOf(p);
  if (desktopPayload) return 'application';
  if (declared) return declared;
  if (fs.existsSync(path.join(itemDir, SCENE_PKG))) return 'scene';
  const files = listFiles(itemDir);
  if (files.some((f) => VIDEO_EXT.has(path.extname(f).toLowerCase()))) return 'video';
  if (files.some((f) => /\.html?$/i.test(f))) return 'web';
  return 'unknown';
}

/**
 * 把下载目录整理成"手机版项目目录"
 * @returns {{projectDir:string, type:string, project:object|null, warnings:string[]}}
 */
function prepareProjectDir(itemDir, opts = {}) {
  const onLog = opts.onLog || (() => {});
  ensureDirs();
  const workDir = opts.workDir || tempDir('pack');
  const projectDir = path.join(workDir, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  const warnings = [];

  const project = readProjectJson(itemDir);
  if (project && project.__parseError) {
    warnings.push(`project.json 解析失败: ${project.__parseError}`);
  }
  if (!project) warnings.push('下载目录里没有 project.json，打包结果可能无法被手机版识别');

  const type = detectType(itemDir, project);
  const scenePkg = path.join(itemDir, SCENE_PKG);

  if (fs.existsSync(scenePkg)) {
    onLog(`解包 ${SCENE_PKG} ...`);
    const res = rusttex.pkgExtract(scenePkg, projectDir);
    onLog(`  解包出 ${res.files.length} 个文件（${res.magic}）`);
    // 下载目录里的其它散装文件（project.json / preview.jpg 等）也补进去
    copyLooseFiles(itemDir, projectDir, new Set([SCENE_PKG.toLowerCase()]));
  } else {
    copyLooseFiles(itemDir, projectDir);
  }

  // 保证 project.json 存在
  if (!fs.existsSync(path.join(projectDir, 'project.json')) && project) {
    writeJsonAtomic(path.join(projectDir, 'project.json'), project);
  }

  return { projectDir, type, project, warnings, workDir };
}

function copyLooseFiles(srcDir, dstDir, skipNames = new Set()) {
  for (const abs of listFiles(srcDir)) {
    const rel = path.relative(srcDir, abs);
    const base = path.basename(abs).toLowerCase();
    if (skipNames.has(base)) continue;
    if (/\.pkg$/i.test(abs)) continue; // 嵌套 pkg 不带进 mpkg
    const dest = path.join(dstDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(abs, dest);
  }
}

/**
 * 用参考 mpkg 覆盖手机端专用资源。
 *
 * 2.0 起改用流式读取（openPkg）：参考包可能有一两个 GB，整包读进内存
 * 在安卓上会直接把进程拖死。这里只按条目读需要的那几段。
 *
 * @returns {{stats:{tex:number,frag:number,meta:number}, warnings:string[]}}
 */
function applyReference(projectDir, referencePath, onLog = () => {}) {
  // 3.0.5 起容器只由 Rust 读：目录表一次拿到，条目按需读，几 GB 的参考包也不整包进内存
  const ref = rusttex.pkgList(referencePath);
  ref.readEntry = (i) => rusttex.pkgRead(referencePath, i);
  ref.close = () => {};
  const stats = { tex: 0, frag: 0, meta: 0 };
  const warnings = [];
  try {
    if (!/^PKGM/.test(ref.magic)) {
      warnings.push(`参考文件的 magic 是 ${ref.magic}，不是手机版 MPKG，替换结果可能不符预期`);
    }
    for (let i = 0; i < ref.entries.length; i++) {
      const entry = ref.entries[i];
      const rel = pkgformat.normalizeEntryPath(entry.path);
      let dest;
      try {
        dest = pkgformat.safeJoin(projectDir, rel);
      } catch (e) {
        warnings.push(`跳过不安全的参考包条目 ${rel}: ${e.message}`);
        onLog(`  ⚠ 跳过不安全的参考包条目: ${rel}`);
        continue;
      }
      const ext = path.extname(rel).toLowerCase();
      const exists = fs.existsSync(dest);
      if (!exists && (rel === 'project.json' || rel === 'preview.gif')) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, ref.readEntry(i));
        stats.meta++;
        onLog(`  [补入] ${rel}（来自参考 mpkg）`);
        continue;
      }
      if (!exists) continue;
      if (REFERENCE_OVERRIDE_EXT.has(ext)) {
        const curSize = fs.statSync(dest).size;
        if (curSize !== entry.length) {
          fs.writeFileSync(dest, ref.readEntry(i));
          if (ext === '.tex') stats.tex++;
          else stats.frag++;
          onLog(`  [替换] ${rel} (${curSize} -> ${entry.length} 字节)`);
        }
      }
    }
  } finally {
    ref.close();
  }
  if (!stats.tex && !stats.frag) {
    warnings.push('参考 mpkg 没有替换到任何纹理/着色器（用了参考包说明原纹理本来就不适合手机，建议检查这份参考包是否对应该壁纸）');
  }
  return { stats, warnings };
}

/** 检查 project.json 与文件是否自洽，给出可读警告 */
function validateProject(projectDir, project, type) {
  const warnings = [];
  if (!project || project.__parseError) return warnings;
  const declared = typeof project.file === 'string' ? project.file.replace(/\\/g, '/') : '';
  if (declared) {
    const p = resolveInside(projectDir, declared);
    if (!p) warnings.push(`project.json 引用的路径越出工程目录: ${declared}`);
    else if (!fs.existsSync(p)) warnings.push(`project.json 引用的文件不存在: ${declared}`);
  }
  if (type === 'video') {
    const vids = listFiles(projectDir).filter((f) => VIDEO_EXT.has(path.extname(f).toLowerCase()));
    if (!vids.length) warnings.push('声明为 video 类型，但目录里没有找到视频文件');
  }
  if (type === 'web') return warnings; // web 类走离线网页包，不再给"可能无法加载"的含糊警告
  if (type === 'application') warnings.push('application 类型壁纸依赖桌面端运行时，手机端基本不可用');
  return warnings;
}

function readMaybe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

/**
 * 手机端图层兼容修复（音频频谱层 / 叠加层 / 互动效果）。
 *
 * 三类问题的共同点：图层本身没坏，坏的是「它挂的 effect 在移动端编译不过」。
 * shadercompat 已经把已知的编译杀手都改写掉了（动态数组下标、预处理分号、
 * 频谱数组整拷贝、指针 uniform 重声明……），所以这里的策略从「看到音频层就删」
 * 改成「先保留，只有修不好时才退化」：
 *
 *   1. 音频频谱层：shader 修好 → 保留（配合 stripAudio 的自动保留音频，频谱才有数据）；
 *      改写后仍残留动态数组下标 → 才移除，避免又变回白块。--drop-audio-layers 可强制移除。
 *   2. 叠加层：一律不再当作垃圾删掉；被移除的层如果还挂着子对象（parent 指向它），
 *      把子对象重挂到祖父层，避免文字层/贴图层因为父层消失而整体不见或错位。
 *   3. 叠加/互动属性：alpha 统一成数字（字符串会让移动端按默认值渲染，叠加层整块变实心），
 *      并校验 parent 是否存在（孤儿父级直接断开，否则整层不画）。
 */
function readScene(projectDir) {
  const raw = readMaybe(path.join(projectDir, 'scene.json'));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/** 收集某条 effect 依赖里的若非着色器文本 */
function effectShaderTexts(projectDir, effectFile, cache) {
  const effectPath = resolveInside(projectDir, effectFile);
  if (!effectPath) return [];
  const effectRaw = readMaybe(effectPath);
  if (!effectRaw) return [];
  let effect;
  try { effect = JSON.parse(effectRaw); } catch { return []; }
  const deps = Array.isArray(effect.dependencies) ? effect.dependencies : [];
  const out = [];
  for (const dep of deps) {
    if (typeof dep !== 'string' || !/\.(frag|vert)$/i.test(dep)) continue;
    const depPath = resolveInside(projectDir, dep);
    if (!depPath) continue;
    if (!cache.has(depPath)) cache.set(depPath, readMaybe(depPath) || '');
    const text = cache.get(depPath);
    if (text) out.push({ rel: dep, text });
  }
  return out;
}

/** 场景里是否用到了音频频谱（决定默认是否保留音频） */
function sceneUsesAudioSpectrum(projectDir) {
  const scene = readScene(projectDir);
  if (!scene || !Array.isArray(scene.objects)) return false;
  const cache = new Map();
  for (const obj of scene.objects) {
    const effects = Array.isArray(obj.effects) ? obj.effects : [];
    for (const e of effects) {
      if (!e || typeof e.file !== 'string') continue;
      const texts = effectShaderTexts(projectDir, e.file, cache);
      if (texts.some((t) => /g_AudioSpectrum\d+(?:Left|Right)/.test(t.text))) return true;
    }
  }
  return false;
}

/**
 * 是否有音频交互（音频频谱 / 音频响应）。
 *
 * 判断分三层，任一层命中就保留音频：
 *   1. 场景里各对象的 effect 依赖的着色器用到 g_AudioSpectrum*（最典型）
 *   2. 项目里任意着色器文本出现 g_AudioSpectrum*（有些层通过 material / 子层间接引用，
 *      依赖解析可能漏掉）
 *   3. scene / effect / project 的 JSON 或脚本里出现 audio / spectrum / FFT 之类的字样
 *      （音频绑定写在属性里、或者用别的名字声明音频响应）
 *
 * 宁可多留一段音频，也不要把音频响应层打成一条死线。真要强制去掉用 --drop-audio。
 */
function sceneHasAudioReactive(projectDir, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const hit = (why) => {
    onLog(`  音频交互: ${why}`);
    return true;
  };

  if (sceneUsesAudioSpectrum(projectDir)) return hit('effect 依赖的着色器含 g_AudioSpectrum');

  // 文本类文件里出现音频响应字样；材质/贴图/音频目录不扫（里面是二进制或无关内容）
  const AUDIO_HINT_RE = /g_AudioSpectrum|audio\s*spectrum|audio\s*resp|audioresp|audiolistener|audioprocess|fftsize|attendee_audio/i;
  const SHADER_EXT = new Set(['.frag', '.vert', '.vsfrag', '.vs', '.fs', '.glsl', '.js', '.txt', '.lua']);
  const DATA_EXT = new Set(['.json', '.scene', '.materials']);
  const SKIP_DIRS = new Set(['materials', 'textures', 'models', 'sound', 'audio', 'videos']);
  const MAX_TEXT = 2 * 1024 * 1024; // 只看小文本文件，跳过贴图/视频

  const scan = (d, depth) => {
    if (depth > 8) return false;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return false; }
    for (const ent of ents) {
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name.toLowerCase())) continue;
        const sub = scan(abs, depth + 1);
        if (sub) return sub;
        continue;
      }
      // project.json 只描述通用设置，正文能力由调用方按 general.supportsaudioprocessing 单独读，
      // 混进来会让「标志」和「文本扫描」两路永远同真同假，分歧日志就失去意义。
      if (depth === 0 && ent.name.toLowerCase() === 'project.json') continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!SHADER_EXT.has(ext) && !DATA_EXT.has(ext)) continue;
      try {
        if (fs.statSync(abs).size > MAX_TEXT) continue;
        const text = fs.readFileSync(abs, 'utf8');
        if (/g_AudioSpectrum\d+(?:Left|Right)/.test(text)) {
          return hit(`${relPath(projectDir, abs)} 含 g_AudioSpectrum`);
        }
        if (AUDIO_HINT_RE.test(text)) {
          return hit(`${relPath(projectDir, abs)} 提到音频响应`);
        }
        // JSON 里直接写 "audio" / "spectrum" 这类键（不同壁纸命名不统一，按字面兜底）
        if ((ext === '.json' || ext === '.scene') && /"?(audio|spectrum|fft)[a-z]*"?\s*:/.test(text)) {
          return hit(`${relPath(projectDir, abs)} 声明了音频相关属性`);
        }
      } catch { /* 读不到就跳过 */ }
    }
    return false;
  };
  return scan(projectDir, 0);
}

function repairSceneCompat(projectDir, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const scene = readScene(projectDir);
  if (!scene || !Array.isArray(scene.objects)) {
    return { removed: [], kept: [], warnings: [], repaired: [] };
  }

  const warnings = [];
  const repaired = [];
  const removed = [];
  const kept = [];
  const shaderCache = new Map();

  const isAudioReactive = (effectFile) => effectShaderTexts(projectDir, effectFile, shaderCache)
    .some((t) => /g_AudioSpectrum\d+(?:Left|Right)/.test(t.text));

  // ---- 1. 音频频谱层：优先保留（shader 已修可编译），修不好才退化 ----
  const objects = [];
  for (const obj of scene.objects) {
    const image = String(obj.image || '').replace(/\\/g, '/').toLowerCase();
    const effects = Array.isArray(obj.effects) ? obj.effects : [];
    const isSolid = image === 'models/util/solidlayer.json';
    const audioEffects = effects.filter((e) => e && typeof e.file === 'string' && isAudioReactive(e.file));
    if (!audioEffects.length) { objects.push(obj); continue; }

    // 改写后这些 effect 的 shader 是否仍然过不了移动端
    const unportable = audioEffects.some((e) => effectShaderTexts(projectDir, e.file, shaderCache)
      .some((t) => shadercompat.hasResidualDynamicArrayIndex(t.text)));

    if (isSolid && (opts.dropAudioLayers || unportable)) {
      removed.push({ id: obj.id, name: obj.name || '', reason: opts.dropAudioLayers ? '手动指定移除' : 'shader 仍不可移植' });
      const label = obj.name || `id ${obj.id}`;
      onLog(`  [场景] 移除音频频谱层「${label}」（${opts.dropAudioLayers ? '手动指定' : 'shader 改写后仍含移动端不接受的下标写法'}）`);
      continue;
    }
    kept.push({ id: obj.id, name: obj.name || '' });
    if (isSolid) onLog(`  [场景] 保留音频频谱层「${obj.name || obj.id}」（shader 已改写为移动端可编译写法）`);
    objects.push(obj);
  }

  // ---- 2. 移除时给子对象重挂父级，避免整层消失/错位 ----
  if (removed.length) {
    const goneIds = new Set(removed.map((r) => Number(r.id)));
    // 被移除对象本身已经不在 objects 里了，祖父层要从原始场景表里找
    const origById = new Map(scene.objects.map((o) => [Number(o.id), o]));
    for (const obj of objects) {
      if (obj.parent == null || !goneIds.has(Number(obj.parent))) continue;
      const victim = origById.get(Number(obj.parent));
      const grand = victim && victim.parent != null ? victim.parent : null;
      if (grand != null && !goneIds.has(Number(grand))) obj.parent = grand;
      else delete obj.parent;
      repaired.push({ id: obj.id, name: obj.name || '', action: 'parent-remap' });
      onLog(`  [场景] 子层「${obj.name || obj.id}」父级已移除，重挂到 ${grand != null ? grand : '根层'}`);
    }
    warnings.push(`已移除手机端不可兼容的音频频谱层${removed.map((r) => `「${r.name || `id ${r.id}`}」`).join('')}（该层 shader 在移动端编译失败会留下白色实心块）`);
  }

  // ---- 3. 叠加属性归一 + 孤儿父级检查 ----
  const ids = new Set(objects.map((o) => Number(o.id)));
  let changed = false;
  for (const obj of objects) {
    // alpha 是字符串时，移动端解析会走默认值 → 叠加层整块变实心
    if (typeof obj.alpha === 'string') {
      const n = Number(obj.alpha);
      if (Number.isFinite(n)) {
        obj.alpha = n;
        changed = true;
        repaired.push({ id: obj.id, name: obj.name || '', action: 'alpha-numeric' });
        onLog(`  [场景] 叠加层「${obj.name || obj.id}」alpha 已由字符串归一为数字 ${n}`);
      }
    }
    if (obj.parent != null && !ids.has(Number(obj.parent))) {
      delete obj.parent;
      changed = true;
      repaired.push({ id: obj.id, name: obj.name || '', action: 'orphan-parent-dropped' });
      onLog(`  [场景] 叠加层「${obj.name || obj.id}」的父层 ${obj.parent} 不存在，已断开到根层`);
    }
  }

  scene.objects = objects;
  if (removed.length || changed) {
    fs.writeFileSync(path.join(projectDir, 'scene.json'), JSON.stringify(scene, null, '\t'), 'utf8');
  }
  return { removed, kept, warnings, repaired };
}


/**
 * 手机端适配：纹理转换 + 着色器兼容改写
 * @param {{onLog?:Function, preset?:object|string, maxRgbaBytes?:number, checkpoint?:object}} opts
 * @returns {{warnings:string[], tex:object, shader:object, outcomes:Array}}
 */
/**
 * 定稿前的着色器复检：逐个文件比对「磁盘上的」与「按同一套规则改写后的」文本，
 * 不一致就写回。前面的解包/纹理阶段偶尔会把原始 shader 覆盖回来（实测 waterripple），
 * patchDir 已经跑过也没用，所以这里做一次幂等兜底。
 */
function verifyShaders(projectDir) {
  const stats = { fixed: 0, literals: 0, structural: 0 };
  // 复检是「尽力而为」：某个子目录读不到不该让整包失败，跳过继续
  walkFiles(projectDir, (abs, rel) => {
    if (!shadercompat.isShaderPath(path.basename(abs))) return;
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { return; }
    const r = shadercompat.rewriteAll(src, { relPath: rel });
    if (r.text === src) return;
    fs.writeFileSync(abs, r.text);
    stats.fixed++;
    stats.literals += r.literalsChanged;
    stats.structural += r.structural;
  }, { swallowErrors: true });
  return stats;
}

/**
 * 找出所有 autosize 模型，以及「模型 -> 纹理」的对应关系。
 * 降采样后需要按纹理缩放倍率反向补偿图层的 scale，避免整层缩小、和其他图层错位。
 */
function collectAutosizeInfo(projectDir) {
  const models = new Map();
  const modelsDir = path.join(projectDir, 'models');
  if (!fs.existsSync(modelsDir)) return { models };

  const collectMaterial = (rel) => {
    if (!rel || typeof rel !== 'string') return [];
    const matPath = resolveInside(projectDir, rel);
    if (!matPath) return [];
    let mat;
    try { mat = JSON.parse(fs.readFileSync(matPath, 'utf8')); } catch { return []; }
    const found = [];
    for (const pass of Array.isArray(mat.passes) ? mat.passes : []) {
      for (const t of Array.isArray(pass.textures) ? pass.textures : []) {
        // 一份 pass 里可能是 "texture" 或 "mask effects/xxx" 这种多项写法
        for (const token of String(t).split(/\s+/)) {
          if (!token) continue;
          const base = path.basename(token).replace(/\.tex$/i, '');
          if (!base) continue;
          found.push(`${base}.tex`);
        }
      }
    }
    return found;
  };

  walkFiles(modelsDir, (abs, rel) => {
    if (!abs.endsWith('.json')) return;
    let model;
    try { model = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { return; }
    if (!model || !model.autosize) return;
    const texs = model.material ? collectMaterial(model.material) : [];
    texs.puppet = !!model.puppet; // 骨骼/木偶模型的几何来自 mdl，不能按纹理尺寸补偿
    models.set(rel, texs);
  });
  return { models };
}

/** 收集 materials 下每张 .tex 现在的实际像素尺寸（缩放之后），供 autosize 补偿用。 */
function collectTexDims(projectDir) {
  const dims = new Map();
  // materials 可能不存在（纯视频/网页壁纸），读不到目录就跳过
  walkFiles(path.join(projectDir, 'materials'), (abs) => {
    if (!abs.toLowerCase().endsWith('.tex')) return;
    try {
      const t = tex.parseTex(fs.readFileSync(abs));
      const w = t.images?.[0]?.mips?.[0]?.width || t.header?.imageWidth || 0;
      const h = t.images?.[0]?.mips?.[0]?.height || t.header?.imageHeight || 0;
      if (w > 0 && h > 0) dims.set(path.basename(abs), { w, h });
    } catch { /* 解析不了就不参与 */ }
  }, { swallowErrors: true });
  return dims;
}

/**
 * autosize 图层的几何按「纹理像素尺寸」走：纹理缩了，图层就跟着缩。
 * 这里直接用「场景里的设计尺寸 / 纹理现在的实际尺寸」把 scale 补回去，
 * 不依赖转换 outcome（续转、rust 批处理、二次换档都不会再漏）。
 * puppet 模型（几何来自 mdl）不参与，否则手会被放大两次。
 */
function compensateAutosizeScale(projectDir, info, outcomes = [], uniformScale = 1) {
  if (!info.models.size) return 0;
  const texDims = collectTexDims(projectDir);
  const globalFactor = uniformScale > 0 && uniformScale < 1 ? 1 / uniformScale : 1;
  const factors = new Map();
  for (const o of outcomes) {
    if (!o.downsampled || !o.sourceWidth || !o.width) continue;
    const f = o.sourceWidth / o.width;
    if (f > 1.0001) factors.set(`${path.basename(o.path, '.tex')}.tex`, f);
  }
  if (!texDims.size && !factors.size && globalFactor <= 1.0001) return 0;

  const scenePath = path.join(projectDir, 'scene.json');
  let scene;
  try { scene = JSON.parse(fs.readFileSync(scenePath, 'utf8')); } catch { return 0; }
  let adjusted = 0;
  const visit = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (typeof obj.image === 'string') {
      const key = obj.image.split('\\').join('/').replace(/^\.\//, '');
      const texs = info.models.get(key);
      if (texs && texs.length && !texs.puppet) {
        const size = typeof obj.size === 'string' ? obj.size.trim().split(/\s+/).map(Number) : [];
        const sizeW = size.length >= 2 && Number.isFinite(size[0]) && size[0] > 0 ? size[0] : 0;
        let factor = 1;
        if (sizeW) {
          for (const t of texs) {
            const d = texDims.get(t);
            if (d) factor = Math.max(factor, sizeW / d.w);
          }
        }
        if (factor <= 1.0001) {
          for (const t of texs) factor = Math.max(factor, factors.get(t) || 1);
          if (factor <= 1.0001 && !texs.some((t) => factors.has(t))) factor = globalFactor;
        }
        if (factor > 1.0001) {
          if (typeof obj.scale === 'string') {
            const nums = obj.scale.trim().split(/\s+/).map(Number);
            if (nums.length >= 3 && nums.every(Number.isFinite)) {
              obj.scale = nums.map((n, i) => (i < 3 ? (n * factor).toFixed(5) : n)).join(' ');
              adjusted++;
            }
          } else if (obj.scale === undefined) {
            obj.scale = `${factor.toFixed(5)} ${factor.toFixed(5)} ${factor.toFixed(5)}`;
            adjusted++;
          }
        }
      }
    }
    for (const arr of ['objects', 'subobjects']) {
      if (Array.isArray(obj[arr])) for (const child of obj[arr]) visit(child);
    }
  };
  visit(scene);
  if (adjusted) fs.writeFileSync(scenePath, JSON.stringify(scene, null, '\t'), 'utf8');
  return adjusted;
}

/**
 * 把场景里「对象形式」的 visible 固化成布尔值。
 * PC 引擎能按 {user, value} 在运行时求值；手机端对对象形式支持不好，常把整个对象当成真，
 * 结果本应隐藏的主题/图层全部叠加显示（例如双主题模式下两套图层同时出现）。
 * 这里按当前属性值求值一次，保证导入后的画面和作者当前预设一致。
 * 带 script 的动态 visible 保持原样。
 *
 * 由「用户属性」控制、且该属性确实写在 project.json 里的图层默认**保留原样**，
 * 交给壁纸引擎在运行时切换（双主题壁纸的另一套主题就靠它调出来）；
 * 其余求不出值的图层仍然固化，避免两套图层无意义地叠在一起。
 * 想要旧行为（全部固化）设 WEM_PRESERVE_VISIBLE=0 或传 preservePropertyLayers:false。
 */
function flattenSceneVisibility(projectDir, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const scenePath = path.join(projectDir, 'scene.json');
  let scene;
  try { scene = JSON.parse(fs.readFileSync(scenePath, 'utf8')); } catch { return 0; }
  let props = {};
  try {
    const project = JSON.parse(fs.readFileSync(path.join(projectDir, 'project.json'), 'utf8'));
    props = (project.general && project.general.properties) || {};
  } catch { /* 没有 project.json 就只按 value 处理 */ }

  const preservePropLayers = opts.preservePropertyLayers !== undefined
    ? !!opts.preservePropertyLayers
    : process.env.WEM_PRESERVE_VISIBLE !== '0';
  const propValue = (name) => {
    const p = props[name];
    return p && Object.prototype.hasOwnProperty.call(p, 'value') ? p.value : undefined;
  };
  const condMatches = (cond, val) => {
    const c = String(cond).trim();
    if (String(val) === c) return true;
    const m = c.match(/(?:.*\.value)?\s*(==|!=|=)\s*(.+)$/);
    if (m) {
      const rhs = m[2].trim().replace(/^['"]|['"]$/g, '');
      return m[1] === '!=' ? String(val) !== rhs : String(val) === rhs;
    }
    return false;
  };
  const resolve = (v) => {
    if (typeof v === 'boolean') return v;
    if (!v || typeof v !== 'object' || v.script) return undefined;
    if (typeof v.value !== 'boolean') return undefined;
    const user = v.user;
    if (typeof user === 'string') {
      const pv = propValue(user);
      if (pv === undefined) return v.value;
      return v.value && pv !== false && pv !== 'false';
    }
    if (user && typeof user === 'object' && !user.script) {
      const pv = propValue(user.name);
      if (pv === undefined || !user.condition) return v.value;
      return v.value && condMatches(user.condition, pv);
    }
    return v.value;
  };

  // 属性真的存在时才算「能交给引擎切换」，否则保留它也没人改得动
  const propGated = (v) => {
    if (!v || typeof v !== 'object' || v.script) return false;
    if (typeof v.user === 'string') return propValue(v.user) !== undefined;
    if (v.user && typeof v.user === 'object' && !v.user.script && v.user.name) {
      return propValue(v.user.name) !== undefined;
    }
    return false;
  };

  let changed = 0;
  let hidden = 0;
  let kept = 0;
  const visit = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (Object.prototype.hasOwnProperty.call(obj, 'visible')) {
      if (preservePropLayers && propGated(obj.visible)) {
        kept++;
      } else {
      const b = resolve(obj.visible);
      if (typeof b === 'boolean') {
        if (!b && obj.visible !== false) hidden++;
        if (b !== obj.visible) { obj.visible = b; changed++; }
      }
      }
    }
    for (const arr of ['objects', 'subobjects']) {
      if (Array.isArray(obj[arr])) for (const child of obj[arr]) visit(child);
    }
  };
  visit(scene);
  if (changed) fs.writeFileSync(scenePath, JSON.stringify(scene, null, '\t'), 'utf8');
  // 无条件打印：即使一个可见性都没改，也要让用户看到属性控制图层是怎么处理的
  onLog(`  图层可见性：固化 ${changed} 个（其中隐藏 ${hidden} 个）；保留 ${kept} 个属性控制的图层，交 WE 运行时切换` + (changed ? '' : '（本次无需改写 scene.json）'));
  return changed;
}

/** Rust 纹理引擎是必需组件，缺引擎直接失败（不再有纯 JS 路径），返回转换前的引擎快照 */
function ensureRustEngine() {
  const engine = rusttex.info();
  if (!engine.enabled) {
    throw new Error('Rust 纹理引擎不可用，无法打包：'
      + '请先 cargo build --release --manifest-path rust/tex-cli/Cargo.toml，'
      + '或用 WE_RUST_TEX 指定 rust-tex 路径'
      + (engine.error ? `（${engine.error.split('\n')[0]}）` : ''));
  }
  return engine;
}

/**
 * 纹理阶段：报档位 → 量尺/收 autosize → convertTexDir。
 * 进度回调由调用方给（它还要在闭包里累加计数），这里不自己数。
 */
function convertTextures(projectDir, opts, { onLog, onProgress, textureTotal, onResource }) {
  const preset = typeof opts.preset === 'string' ? tex.presetOf(opts.preset) : (opts.preset || tex.presetOf('high'));
  onLog(`  画质档位: ${preset.label}（图片 reduction=${preset.reduction}；视频 ${videoUtil.videoTarget(preset).label} 上限 ${videoUtil.videoTarget(preset).maxLongEdge || '不限'}px）`);

  onProgress({ phase: 'convert', done: 0, total: textureTotal, detail: '纹理转换' });
  const autosizeInfo = collectAutosizeInfo(projectDir);
  if (autosizeInfo.models.size) {
    onLog(`  autosize 图层 ${autosizeInfo.models.size} 个：降采样后会按比例补偿图层 scale`);
  }
  const texRes = tex.convertTexDir(projectDir, {
    onLog,
    preset,
    maxRgbaBytes: opts.maxRgbaBytes,
    videoMaxWidth: opts.videoMaxWidth,
    videoPreset: opts.videoPreset,
    preserveAudio: opts.preserveAudio === true,
    lowMemory: opts.lowMemory === true,
    textureBatchMax: opts.textureBatchMax,
    checkpoint: opts.checkpoint,
    onResource,
    isCancelled: opts.isCancelled,
  });
  return { preset, autosizeInfo, texRes };
}

/** 着色器改写：先批量 patch，定稿前再复检一遍兜底 */
function rewriteShaders(projectDir, opts, onLog, warnings) {
  const shaderStats = shadercompat.patchDir(projectDir, { onLog, checkpoint: opts.checkpoint });
  if (shaderStats.rewritten) {
    onLog(`  着色器兼容改写: ${shaderStats.rewritten} 个文件 / ${shaderStats.literals} 处补 .0 / ${shaderStats.structural} 处结构性修正`);
  }
  if (shaderStats.failed) warnings.push(`${shaderStats.failed} 个着色器改写失败，已保留原文件`);

  // 收尾再补一遍：前面解包/纹理阶段可能把原始 shader 又写回来（实测 waterripple 这类
  // 内置效果会被 reset），所以在定稿前按同一套规则重跑并校验，保证打进包里的就是改写后的文本
  const shaderVerify = verifyShaders(projectDir);
  if (shaderVerify.fixed) {
    onLog(`  着色器复检: 补回 ${shaderVerify.fixed} 个文件的改写`);
    shaderStats.rewritten += shaderVerify.fixed;
    shaderStats.literals += shaderVerify.literals;
    shaderStats.structural += shaderVerify.structural;
  }
  return shaderStats;
}

function adaptForMobile(projectDir, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const onProgress = opts.onProgress || (() => {});
  const warnings = [];
  const textureTotal = Math.max(0, Number(opts.textureTotal) || 0);
  let textureDone = 0;
  const checkCancel = () => {
    if (typeof opts.isCancelled === 'function' && opts.isCancelled()) {
      const e = new Error('任务已取消');
      e.cancelled = true;
      e.code = 'CANCELLED';
      throw e;
    }
  };
  checkCancel();

  const engine0 = ensureRustEngine();
  onLog(`  纹理加速引擎: Rust（${engine0.path}${engine0.version ? ' v' + engine0.version : ''}）`);
  const stats0 = { ...engine0.stats };

  const { autosizeInfo, texRes } = convertTextures(projectDir, opts, {
    onLog,
    onProgress,
    textureTotal,
    onResource: () => {
      textureDone++;
      onProgress({ phase: 'convert', done: textureDone, total: textureTotal, detail: '纹理转换' });
    },
  });
  warnings.push(...texRes.warnings);
  checkCancel();

  onProgress({ phase: 'shader', detail: '着色器兼容改写' });
  const shaderStats = rewriteShaders(projectDir, opts, onLog, warnings);
  checkCancel();

  const dropped = repairSceneCompat(projectDir, { onLog, dropAudioLayers: opts.dropAudioLayers });
  warnings.push(...dropped.warnings);
  checkCancel();

  flattenSceneVisibility(projectDir, { onLog, preservePropertyLayers: opts.preservePropertyLayers });
  checkCancel();
  const autoAdjusted = compensateAutosizeScale(projectDir, autosizeInfo, texRes.outcomes, texRes.scale);
  if (autoAdjusted) onLog(`  已补偿 ${autoAdjusted} 个 autosize 图层的缩放，保持原始布局`);

  const engine1 = rusttex.info();
  const used = {
    dxt: engine1.stats.dxt - stats0.dxt,
    lz4: engine1.stats.lz4 - stats0.lz4,
    tex: engine1.stats.tex - stats0.tex,
    png: engine1.stats.png - stats0.png,
    fallback: engine1.stats.fallback - stats0.fallback,
  };
  if (used.dxt || used.lz4 || used.tex || used.png) {
    const parts = [`dxt ${used.dxt}`, `lz4 ${used.lz4}`, `tex ${used.tex}`, `png ${used.png}`];
    onLog(`  纹理加速统计: ${parts.join(' / ')}（${engine1.enabled ? 'Rust' : 'JS'}）`);
  }

  return { warnings, tex: texRes.stats, shader: shaderStats, outcomes: texRes.outcomes, droppedLayers: dropped.removed, sceneRepairs: dropped.repaired };
}

/** 音频文件扩展名（可与 .tex/.frag/.vert 之外的所有资源共存） */
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.opus']);

/**
 * 剥离壁纸自带的音频文件（默认开启，`preserveAudio` 关掉）。
 *
 * 移动端 Wallpaper Engine 播放音频只有两种来源：视频自带音轨，或者场景里的
 * 音频响应。老壁纸附带的整段 BGM 只会白占体积，官方导出手机版同样不带这些文件。
 * 只删音频目录下的音频文件，不碰其它资源。
 *
 * @returns {{removed:number, bytes:number, files:string[]}}
 */
function stripAudio(projectDir, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const result = { removed: 0, bytes: 0, files: [], keptForAudioReactive: false };
  if (opts.preserveAudio) return result;
  // 壁纸里有音频交互（频谱/音频响应）时保留音频：删掉监听器就收不到数据，相关层会整层空掉。
  // 其余情况（只有一段 BGM）照旧剥离，官方导出手机版也不带。
  //
  // 判据两路取并集：
  //   1) project.json 的 general.supportsaudioprocessing —— 官方文档写明「编辑器每次保存按场景实际用途写入」，
  //      比我们扫文本权威，但只能证明「场景用了音频处理」，不区分频谱层是否被删；
  //   2) 扫 schader/JSON 文本找 g_AudioSpectrum 之类 —— 能定位到具体层，但 SceneScript 里读音频就漏了。
  // 先并集 + 记分歧，跑一版看数据再决定要不要把启发式降级成兜底。
  const project = readProjectJson(projectDir);
  const flagAudio = !!(project && project.general && project.general.supportsaudioprocessing === true);
  const heurAudio = sceneHasAudioReactive(projectDir, { onLog });
  if (flagAudio !== heurAudio) {
    onLog(`  音频交互判定: project.json 标志=${flagAudio ? '有' : '无'}，文本扫描=${heurAudio ? '有' : '无'}（取并集，留作后续收敛依据）`);
  }
  const audioReactive = opts.autoKeepAudioReactive !== false && (flagAudio || heurAudio);
  if (audioReactive) {
    result.keptForAudioReactive = true;
    onLog(`  音频保留：${flagAudio ? 'project.json 标记了音频处理' : '检测到音频交互'}（频谱/音频响应），删掉音频后相关效果收不到数据`);
    return result;
  }
  walkFiles(projectDir, (abs, rel) => {
    if (!AUDIO_EXT.has(path.extname(abs).toLowerCase())) return;
    const size = fs.statSync(abs).size;
    fs.rmSync(abs, { force: true });
    result.removed++;
    result.bytes += size;
    result.files.push(rel);
  });
  if (result.removed) {
    onLog(`  音频剥离: ${result.removed} 个文件 / ${(result.bytes / 1048576).toFixed(2)} MB`);
  }
  return result;
}

/**
 * 目录 -> mpkg 文件
 */
function tempOutputPath(outFile) {
  return `${outFile}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

/** 先写临时文件，完成后替换目标；POSIX rename 是原子的，Windows 旧文件需要先移除 */
function replaceFile(tmp, outFile) {
  try {
    fs.renameSync(tmp, outFile);
  } catch (e) {
    if (process.platform !== 'win32' || (e.code !== 'EEXIST' && e.code !== 'EPERM')) throw e;
    // Windows 的 rename 不能覆盖已有文件；临时文件已经完整，先移走旧文件再换上。
    // 这是 Windows 兼容路径，Android/桌面 POSIX 不会走到。
    fs.rmSync(outFile, { force: true });
    fs.renameSync(tmp, outFile);
  }
}

function writeMpkg(projectDir, outFile, opts = {}) {
  const magic = opts.magic || pkgformat.MAGIC_MOBILE;
  const outDir = path.dirname(outFile);
  fs.mkdirSync(outDir, { recursive: true });
  // 空间预检：手机存储写满时，从 Rust 那边抛上来的只是 ENOSPC / No space left，
  // 用户看不出「要清多少」。打包一份壁纸至少要有几百 MB 余量（临时文件 + 输出）。
  const free = fsutil.freeBytes(outDir);
  const FLOOR = 300 * 1024 * 1024;
  if (free !== null && free < FLOOR) {
    const e = new Error(`存储空间不足：输出目录所在分区只剩 ${fsutil.humanBytes(free)}，打包至少需要 ${fsutil.humanBytes(FLOOR)} 余量`);
    e.code = 'ENOSPC';
    e.friendly = true;
    throw e;
  }
  const tmp = tempOutputPath(outFile);
  try {
    // 3.0.5 起容器写入也走 Rust：目录排序、头部生成、数据流式追加都在引擎里，
    // JS 侧不再整包 Buffer 拼装（几 GB 的包也不炸内存）
    let res;
    try {
      res = rusttex.pkgPack(projectDir, tmp, { magic });
    } catch (e) {
      // 写盘途中才写满（预检还有余量或拿不到 statfs）：把底层原文换成能行动的话
      const hint = fsutil.diskErrorHint(e);
      if (hint) {
        const err = new Error(hint);
        err.code = (e && e.code) || 'ENOSPC';
        err.friendly = true;
        err.cause = e;
        throw err;
      }
      throw e;
    }
    // 只有临时文件完整写完才替换成品，打包失败/超时不会留下半截 .mpkg，
    // 也不会把同名旧成品截断。
    replaceFile(tmp, outFile);
    return { outFile, size: res.size, entries: res.entries, magic };
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

/** 把已有 mpkg 复制到输出目录；同样先写临时文件，避免源/目标同路径或复制中断 */
function copyMpkgFile(inputPath, outFile) {
  if (path.resolve(inputPath) === path.resolve(outFile)) {
    return { outFile, size: fs.statSync(inputPath).size };
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = tempOutputPath(outFile);
  try {
    fs.copyFileSync(inputPath, tmp);
    replaceFile(tmp, outFile);
    return { outFile, size: fs.statSync(outFile).size };
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * web 类壁纸的手机端适配：安卓 WE 只有 scene/video 引擎（无 Web/Chromium），
 * 网页类导入后必然黑屏。这里用桌面浏览器无头渲染成 mp4，再按 video 类型重新打包。
 * @returns {Promise<{projectDir:string, info:object|null, warnings:string[]}>}
 */

/** 目录总字节数（转换前空间预检用；读不到的文件按 0 计） */
function dirBytes(dir) {
  let total = 0;
  for (const f of listFiles(dir)) {
    try { total += fs.statSync(f).size; } catch { /* ignore */ }
  }
  return total;
}

/**
 * 转换前空间检查：把「纹理转完/视频重压到一半才 ENOSPC」提前到流程开头。
 * 输出目录沿用 writeMpkg 的 300 MB 底线；工作目录按源体积估算视频转码临时文件。
 */
function preflightStorage(mobileDir, outDir, workDir, onLog) {
  if (!outDir) return;
  try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* 后续写盘会报更具体的错 */ }
  const sourceBytes = dirBytes(mobileDir);
  const needOut = Math.max(300 * 1024 * 1024, Math.min(Math.round(sourceBytes * 0.5), 1200 * 1024 * 1024));
  const freeOut = fsutil.freeBytes(outDir);
  if (freeOut !== null && freeOut < needOut) {
    const e = new Error(`存储空间不足：转换前检查输出目录只剩 ${fsutil.humanBytes(freeOut)}，至少需要 ${fsutil.humanBytes(needOut)} 余量`);
    e.code = 'ENOSPC';
    e.friendly = true;
    throw e;
  }
  const needWork = Math.max(96 * 1024 * 1024, Math.min(sourceBytes, 1500 * 1024 * 1024));
  const freeWork = workDir ? fsutil.freeBytes(workDir) : null;
  if (freeWork !== null && freeWork < needWork) {
    const e = new Error(`存储空间不足：转换临时目录只剩 ${fsutil.humanBytes(freeWork)}，处理这份资源约需 ${fsutil.humanBytes(needWork)} 余量`);
    e.code = 'ENOSPC';
    e.friendly = true;
    throw e;
  }
  if (freeOut !== null) onLog(`  空间预检: 输出分区剩余 ${fsutil.humanBytes(freeOut)}（预计至少需 ${fsutil.humanBytes(needOut)} 余量）`);
}

/** 低内存保护：收紧单张纹理解码预算并让批量转换降到 8 张/批 */
function applyLowMemoryGuard(opts, onLog) {
  const mem = memguard.lowMemoryInfo();
  if (mem.low) {
    const cap = 96 * 1024 * 1024;
    const requested = Number(opts.maxRgbaBytes) > 0 ? Number(opts.maxRgbaBytes) : cap;
    const maxRgbaBytes = Math.min(requested, cap);
    onLog(`  低内存保护: ${mem.reason}，单张纹理解码上限 ${(maxRgbaBytes / 1048576).toFixed(0)} MB，批量降到 8 张/批`);
    return { ...opts, maxRgbaBytes, lowMemory: true, textureBatchMax: 8 };
  }
  let mode = 'performance';
  try { mode = require('./config').config.POWER_MODE || 'performance'; } catch { /* ignore */ }
  const batch = mode === 'saver' ? 8 : mode === 'balanced' ? 16 : 32;
  if (mode !== 'performance') onLog(`  性能模式: ${mode === 'saver' ? '省电' : '平衡'}档，纹理批量降到 ${batch} 张/批`);
  return { ...opts, textureBatchMax: batch };
}

/** 写盘后的成品预检：失败删除产物，避免把坏包交给壁纸引擎 */
async function verifyPackedMpkg(outFile, onLog, onProgress) {
  onProgress({ phase: 'verify', detail: '成品预检' });
  const precheck = await require('./mpkgtool').inspectMpkg(outFile);
  for (const issue of (precheck.issues || [])) onLog(`  ${issue.level === 'error' ? '✘' : '⚠'} ${issue.message}`);
  if (!precheck.ok) {
    const first = (precheck.issues || []).find((x) => x.level === 'error');
    try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
    const e = new Error(`打包自检未通过：${first ? first.message : '容器校验失败'}`);
    e.code = 'PRECHECK_FAILED';
    throw e;
  }
  onLog(`  成品预检: 通过（${precheck.entryCount} 个条目 · ${precheck.magic}${precheck.width ? ` · ${precheck.width}x${precheck.height}` : ''}）`);
  return precheck;
}

/**
 * 完整流程：创意工坊条目目录 -> mpkg
 * @param {string} itemDir
 * @param {{title?:string, id?:string, outDir?:string, reference?:string, onLog?:Function,
 *          keepWorkDir?:boolean, resume?:boolean, preset?:string|object, preserveAudio?:boolean,
 *          videoMagic?:string, maxRgbaBytes?:number,
 *          webSeconds?:number, webFps?:number, webWidth?:number, webHeight?:number}} opts
 */
async function packFromItemDir(itemDir, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const onProgress = opts.onProgress || (() => {});
  const id = String(opts.id || path.basename(itemDir));
  const title = opts.title || `wallpaper_${id}`;
  const preset = typeof opts.preset === 'string' ? tex.presetOf(opts.preset) : (opts.preset || tex.presetOf('high'));
  checkCancelled(opts);

  onProgress({ phase: 'prepare', detail: '解包与检查' });
  const appVersion = (() => { try { return require('../package.json').version; } catch { return '?'; } })();
  onLog(`\n=== 打包 ${title} (${id}) · we-mpkg ${appVersion} ===`);
  // 续转需要一个稳定的工作目录：临时目录一删，断点就没了
  const workDir = opts.workDir || (opts.resume ? stableWorkDir(id) : tempDir('pack'));
  const isTempWork = !opts.workDir && !opts.resume;
  const workMark = activeMarker.start(workDir);
  if (opts.resume) {
    const stampFile = path.join(workDir, 'source-stamp.json');
    const stamp = sourceStamp(itemDir);
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(stampFile, 'utf8')).stamp || null; } catch { /* 首次续转 */ }
    if (!prev || prev !== stamp) {
      // 源条目换过（或旧版本没记录指纹）：清掉旧解包目录，避免陈旧资源混进新包
      onLog('  续转目录的源快照已变化，重新解包');
      try { fs.rmSync(path.join(workDir, 'project'), { recursive: true, force: true }); } catch { /* ignore */ }
    }
    try {
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(stampFile, JSON.stringify({ stamp, at: Date.now() }));
    } catch { /* 指纹写不了不影响主流程 */ }
  }
  let prepared;
  try {
  prepared = prepareProjectDir(itemDir, { workDir, onLog });
  for (const w of prepared.warnings) onLog(`  ⚠ ${w}`);
  onLog(`壁纸类型: ${prepared.type}`);
  checkCancelled(opts);

  const warnings = [...prepared.warnings, ...validateProject(prepared.projectDir, prepared.project, prepared.type)];
  // 转换前先确认输出目录和临时目录都有空间；别等纹理转完才在写容器时撞 ENOSPC
  preflightStorage(prepared.projectDir, opts.outDir || config.OUTPUT_DIR, prepared.workDir, onLog);

  // 打包前兼容性报告：先告诉用户会不会黑屏、显存大概多少，再去动纹理
  let compat = null;
  try {
    compat = require('./compat').inspect(prepared.projectDir, { type: prepared.type, preset });
    onLog(`兼容性 ${compat.level.toUpperCase()}: ${compat.summary}`);
    for (const w of compat.warnings) onLog(`  ⚠ ${w}`);
    for (const n of compat.notes) onLog(`  · ${n}`);
    onProgress({ phase: 'inspect', compat });
  } catch (e) {
    onLog(`  ⚠ 兼容性预检失败: ${e.message}`);
  }

  // web 类型没有可用的手机端渲染引擎，官方客户端也不认网页资源：不再"转视频"糊过去，
  // 直接拒绝打包 mpkg，引导用户改用「下载原始资源」
  if (prepared.type === 'web') {
    const e = new Error('Web 类型壁纸不支持打包 MPKG：请在详情页勾选「下载原始资源」，导出网页原始文件');
    e.code = 'WEB_NO_MPKG';
    throw e;
  }

  // application（project.json 指向 .exe/.dll 的原生程序）同理：手机端没有运行环境，
  // 打出来的包装上就是黑屏，不如直接说清楚，让用户去导出原始文件
  if (prepared.type === 'application') {
    const payload = require('./compat').desktopPayloadOf(prepared.project);
    const e = new Error(
      `Application 类型壁纸是桌面端程序${payload ? `（${payload}）` : ''}，手机端没有运行环境，装上只会黑屏。` +
      '请在详情页勾选「下载原始资源」，把原始文件导出到电脑上使用'
    );
    e.code = 'APP_NO_MPKG';
    throw e;
  }
  const mobileDir = prepared.projectDir;

  // 音频：默认剥离（官方导出手机版也不带），--keep-audio 可保留
  const audio = stripAudio(mobileDir, { preserveAudio: opts.preserveAudio, autoKeepAudioReactive: opts.autoKeepAudioReactive, onLog });
  checkCancelled(opts);

  // video 类型没有 .tex 可转，project.json 指向的原始 mp4 也要按画质档位降分辨率
  if (prepared.type === 'video') {
    const vr = videoUtil.transcodeProjectVideo(mobileDir, preset, { ...opts, onLog });
    warnings.push(...vr.warnings);
    checkCancelled(opts);
  }

  // 转换计划 + 断点：先把清单写下来，中断后再跑能接上
  const planFile = path.join(prepared.workDir, 'convert-plan.json');
  const checkpointFile = path.join(prepared.workDir, 'convert-checkpoint.json');
  const plan = convertplan.buildPlan({
    dir: mobileDir,
    preset,
    preserveAudio: !!opts.preserveAudio,
    maxFileBytes: opts.maxFileBytes,
  });
  convertplan.writePlan(planFile, plan);
  const checkpoint = new convertplan.Checkpoint(checkpointFile);
  checkpoint.bind(`${preset.id}|v3|audio=${opts.preserveAudio ? 1 : 0}`);
  if (checkpoint.loadedFromDisk && checkpoint.resolvedCount) {
    onLog(`  发现上次的转换断点：已有 ${checkpoint.resolvedCount} 个资源完成，继续转换`);
  }

  onLog('纹理/着色器适配（手机端）...');
  checkCancelled(opts);
  const textureTotal = plan.resources.filter((r) => r.kind === 'texture').length;
  const guardedOpts = applyLowMemoryGuard(opts, onLog);
  const adapted = adaptForMobile(mobileDir, {
    onLog,
    preset,
    maxRgbaBytes: guardedOpts.maxRgbaBytes,
    lowMemory: guardedOpts.lowMemory,
    textureBatchMax: guardedOpts.textureBatchMax,
    preserveAudio: !!opts.preserveAudio,
    videoMaxWidth: opts.videoMaxWidth,
    videoPreset: opts.videoPreset,
    checkpoint,
    textureTotal,
    onProgress,
    dropAudioLayers: !!opts.dropAudioLayers,
    isCancelled: opts.isCancelled,
  });
  warnings.push(...adapted.warnings);
  checkCancelled(opts);
  if (!checkpoint.flush()) warnings.push('转换断点写入失败，本次结果不能续转（不影响打包）');

  if (opts.reference) {
    checkCancelled(opts);
    onProgress({ phase: 'reference', detail: '替换参考包资源' });
    onLog(`应用参考 mpkg: ${path.basename(opts.reference)}`);
    const r = applyReference(mobileDir, opts.reference, onLog);
    warnings.push(...r.warnings);
  }

  const outDir = opts.outDir || config.OUTPUT_DIR;
  let outFile;
  if (opts.outName) {
    const base = path.basename(String(opts.outName)).replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim();
    const name = base ? (base.toLowerCase().endsWith('.mpkg') ? base : `${base}.mpkg`) : '';
    outFile = name ? path.join(outDir, name) : path.join(outDir, `${safeFileName(title)}_${id}.mpkg`);
  } else {
    outFile = path.join(outDir, `${safeFileName(title)}_${id}.mpkg`);
  }
  const magic = pickMagic(prepared.type, opts.videoMagic);
  // 写容器前先量一遍真实体积：头部 offset 是 i32，数据区与单条目都封顶 2 GiB。
  // 在这里拦住能省掉「写到 2 GiB 才失败」的那几分钟，而且能直接点名是哪个文件太大。
  // 纹理已经按档位压过，所以这里量到的是最终体积，不会误报。
  {
    let total = 0;
    let biggest = null;
    for (const f of listFiles(mobileDir)) {
      let sz = 0;
      try { sz = fs.statSync(f).size; } catch { continue; }
      total += sz;
      if (!biggest || sz > biggest.size) biggest = { file: relPath(mobileDir, f), size: sz };
    }
    const tooLarge = pkgformat.pkgSizeError(total, biggest);
    if (tooLarge) throw tooLarge;
  }
  checkCancelled(opts);
  onProgress({ phase: 'write', detail: '写入 mpkg' });
  const built = writeMpkg(mobileDir, outFile, { magic });
  onLog(`✔ 输出: ${outFile} (${(built.size / 1024 / 1024).toFixed(2)} MB, ${built.entries.length} 个文件, ${magic})`);
  const precheck = await verifyPackedMpkg(outFile, onLog, onProgress);
  onProgress({ phase: 'done', percent: 100, detail: '完成' });

  const keepWorkDir = !!(opts.keepWorkDir || opts.resume);
  if (!keepWorkDir && prepared.workDir) {
    try { fs.rmSync(prepared.workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return {
    outFile,
    size: built.size,
    entryCount: built.entries.length,
    type: prepared.type,
    magic,
    precheck,
    preset: { id: preset.id, label: preset.label, reduction: preset.reduction, maxDimension: preset.maxDimension },
    warnings,
    entries: built.entries,
    tex: adapted.tex,
    shader: adapted.shader,
    audio,
    web: null,
    compat,
    plan: summarizePlan(plan),
    planFile: keepWorkDir ? planFile : null,
    checkpointFile: keepWorkDir ? checkpointFile : null,
    workDir: keepWorkDir ? prepared.workDir : null,
    outcomes: adapted.outcomes,
  };
  } catch (e) {
    if (isTempWork) {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw e;
  } finally {
    workMark.stop();
  }
}

/** 续转用的稳定工作目录（按条目 id 区分，失败后可原地重跑） */
function stableWorkDir(id) {
  const dir = path.join(config.CACHE_DIR, 'pack-plan', safeFileName(id));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 源目录指纹：路径 + 大小 + mtime，源条目更新后不能复用旧的解包目录 */
function sourceStamp(dir) {
  const h = crypto.createHash('sha1');
  for (const f of listFiles(dir)) {
    try {
      const st = fs.statSync(f);
      h.update(relPath(dir, f));
      h.update(`${st.size}:${st.mtimeMs}\n`);
    } catch { /* 读取中消失就算了 */ }
  }
  return h.digest('hex');
}

/** 计划文件的精简摘要（不把整份资源清单塞进任务结果） */
function summarizePlan(plan) {
  if (!plan) return null;
  return {
    version: plan.version, policy: plan.policy, preset: plan.preset,
    resourceCount: plan.resourceCount, totalBytes: plan.totalBytes,
  };
}

/** 按壁纸类型选容器魔数：视频类允许单独指定（PKGM0014 / PKGM0020） */
function pickMagic(type, videoMagic) {
  if (type === 'video' && String(videoMagic || '').toLowerCase() === '0014') return pkgformat.MAGIC_MOBILE_VIDEO;
  return pkgformat.MAGIC_MOBILE;
}

/**
 * 本地文件打包：支持 .pkg / 目录 / 已有 .mpkg（仅换 magic）
 */
async function packFromPath(inputPath, opts = {}) {
  const onLog = opts.onLog || (() => {});
  const stat = fs.statSync(inputPath);
  if (stat.isDirectory()) {
    return packFromItemDir(inputPath, opts);
  }
  const ext = path.extname(inputPath).toLowerCase();
  if (ext !== '.pkg' && ext !== '.mpkg') {
    throw new Error(`不支持的输入类型: ${ext}（请给目录、.pkg 或 .mpkg）`);
  }
  if (ext === '.mpkg' && !opts.reference) {
    // 已经是手机版容器，只是换个名字输出
    const outDir = opts.outDir || config.OUTPUT_DIR;
    const name = safeFileName(opts.title || path.basename(inputPath, ext));
    const outFile = path.join(outDir, `${name}.mpkg`);
    if (path.resolve(inputPath) === path.resolve(outFile)) {
      onLog(`✔ 源文件就是输出: ${outFile}`);
      return { outFile, size: stat.size, entryCount: 0, type: 'mpkg', warnings: [] };
    }
    const copied = copyMpkgFile(inputPath, outFile);
    onLog(`✔ 直接复制: ${outFile}`);
    return { outFile, size: copied.size, entryCount: 0, type: 'mpkg', warnings: [] };
  }
  // .pkg：解包后按目录流程处理
  const workDir = tempDir('pkg');
  const workMark = activeMarker.start(workDir);
  try {
    return await packFromExtractedPkg(inputPath, ext, workDir, opts);
  } finally {
    workMark.stop();
  }
}

async function packFromExtractedPkg(inputPath, ext, workDir, opts) {
  const onLog = opts.onLog || (() => {});
  checkCancelled(opts);
  const projectDir = path.join(workDir, 'project');
  const res = rusttex.pkgExtract(inputPath, projectDir);
  onLog(`解包 ${path.basename(inputPath)}: ${res.files.length} 个文件 (${res.magic})`);
  const warnings = [];
  const preset = typeof opts.preset === 'string' ? tex.presetOf(opts.preset) : (opts.preset || tex.presetOf('high'));
  const audio = stripAudio(projectDir, { preserveAudio: opts.preserveAudio, autoKeepAudioReactive: opts.autoKeepAudioReactive, onLog });
  const planFile = path.join(workDir, 'convert-plan.json');
  const checkpointFile = path.join(workDir, 'convert-checkpoint.json');
  const plan = convertplan.buildPlan({
    dir: projectDir, preset, preserveAudio: !!opts.preserveAudio, maxFileBytes: opts.maxFileBytes,
  });
  convertplan.writePlan(planFile, plan);
  const checkpoint = new convertplan.Checkpoint(checkpointFile);
  checkpoint.bind(`${preset.id}|v3|audio=${opts.preserveAudio ? 1 : 0}`);
  preflightStorage(projectDir, opts.outDir || config.OUTPUT_DIR, workDir, onLog);
  onLog('纹理/着色器适配（手机端）...');
  const guardedOpts = applyLowMemoryGuard(opts, onLog);
  const adapted = adaptForMobile(projectDir, {
    onLog, preset, maxRgbaBytes: guardedOpts.maxRgbaBytes, lowMemory: guardedOpts.lowMemory,
    textureBatchMax: guardedOpts.textureBatchMax,
    preserveAudio: !!opts.preserveAudio, videoMaxWidth: opts.videoMaxWidth, videoPreset: opts.videoPreset,
    checkpoint, preservePropertyLayers: opts.preservePropertyLayers,
    isCancelled: opts.isCancelled,
  });
  warnings.push(...adapted.warnings);
  checkpoint.flush();
  if (opts.reference) {
    checkCancelled(opts);
    const r = applyReference(projectDir, opts.reference, onLog);
    warnings.push(...r.warnings);
  }
  const outDir = opts.outDir || config.OUTPUT_DIR;
  const title = opts.title || path.basename(inputPath, ext);
  const outFile = path.join(outDir, `${safeFileName(title)}.mpkg`);
  checkCancelled(opts);
  const built = writeMpkg(projectDir, outFile, { magic: pkgformat.MAGIC_MOBILE });
  onLog(`✔ 输出: ${outFile} (${(built.size / 1024 / 1024).toFixed(2)} MB, ${built.entries.length} 个文件)`);
  const precheck = await verifyPackedMpkg(outFile, onLog, () => {});
  const keepWorkDir = !!opts.keepWorkDir;
  if (!keepWorkDir) {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return {
    outFile, size: built.size, entryCount: built.entries.length, type: 'pkg',
    precheck, warnings, entries: built.entries, audio,
    preset: { id: preset.id, label: preset.label, reduction: preset.reduction, maxDimension: preset.maxDimension },
    tex: adapted.tex, shader: adapted.shader, outcomes: adapted.outcomes,
    plan: summarizePlan(plan),
    planFile: keepWorkDir ? planFile : null,
    checkpointFile: keepWorkDir ? checkpointFile : null,
    workDir: keepWorkDir ? workDir : null,
  };
}

/** 分析目录或容器，供 CLI/界面展示（容器用流式读取，不整包进内存） */
function analyze(inputPath) {
  const out = { input: inputPath };
  if (fs.statSync(inputPath).isDirectory()) {
    out.kind = 'dir';
    out.project = readProjectJson(inputPath);
    out.files = listFiles(inputPath).map((f) => ({
      path: relPath(inputPath, f),
      size: fs.statSync(f).size,
    }));
    out.type = detectType(inputPath, out.project);
    return out;
  }
  const pkg = rusttex.pkgList(inputPath);
  try {
    out.kind = 'container';
    out.magic = pkg.magic;
    out.entryCount = pkg.entryCount;
    out.files = pkg.entries.map((e) => ({ path: e.path, size: e.length }));
    const idx = pkg.entries.findIndex((e) => pkgformat.normalizeEntryPath(e.path) === 'project.json');
    if (idx >= 0) {
      try {
        out.project = JSON.parse(rusttex.pkgRead(inputPath, idx).toString('utf8').replace(/^\uFEFF/, ''));
      } catch { /* ignore */ }
    }
  } finally {
    // Rust 版本没有常开句柄，不需要 close
  }
  return out;
}

module.exports = {
  packFromItemDir, packFromPath, analyze, prepareProjectDir, applyReference, safeFileName,
  detectType, listFiles, flattenSceneVisibility,
  stripAudio, pickMagic, repairSceneCompat, sceneUsesAudioSpectrum, sceneHasAudioReactive,
  collectAutosizeInfo, compensateAutosizeScale,
};

