'use strict';
/**
 * 成品库文件选择与安卓暂存导入文件校验。
 */
const fs = require('fs');
const path = require('path');
const { config } = require('./config');

/** 成品库工具箱：只允许输出目录里的 .mpkg / .zip 文件名（拒绝任何路径分隔符） */
function outputFileByName(raw, { mpkgOnly = false } = {}) {
  const rawName = String(raw == null ? '' : raw);
  if (!rawName || rawName !== path.basename(rawName) || /[\\/\0]/.test(rawName) || rawName === '.' || rawName === '..') return null;
  const lower = rawName.toLowerCase();
  if (mpkgOnly ? !lower.endsWith('.mpkg') : (!lower.endsWith('.mpkg') && !lower.endsWith('.zip'))) return null;
  const full = path.resolve(config.OUTPUT_DIR, rawName);
  const outDir = path.resolve(config.OUTPUT_DIR);
  if (path.dirname(full) !== outDir) return null;
  try {
    if (!fs.statSync(full).isFile()) return null;
    // 与 nearShare 的输出文件解析保持一致：真实路径也必须在输出目录内，防止软链指向外部文件
    const realDir = fs.realpathSync(outDir);
    const realFile = fs.realpathSync(full);
    if (realFile !== realDir && !realFile.startsWith(realDir + path.sep)) return null;
  } catch { return null; }
  return { name: rawName, full };
}

/** 工具箱的提取/解包产物统一写到成品目录 toolbox/ 下，纳入存储清理；不混进成品库列表。 */
function toolboxOutputDir() {
  const dir = path.join(config.OUTPUT_DIR, 'toolbox');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 工具箱的重活（解包/修复/重打包/导入）按顺序执行，避免两个大复制同时把手机 I/O 打满 */

/** 系统文件选择器选中的文件先由安卓壳拷到 .cache/import，服务端只接受这个暂存目录里的文件 */
function resolveStagedInput(rawPath, allowedExts) {
  const raw = String(rawPath == null ? '' : rawPath).trim();
  if (!raw) return null;
  const stage = path.resolve(config.CACHE_DIR, 'import');
  let realStage, realFile;
  try { realStage = fs.realpathSync(stage); } catch { return null; }
  try {
    const norm = path.resolve(raw);
    realFile = fs.realpathSync(norm);
    // 允许暂存根目录或安卓壳为单次选择建的一层子目录（<stage>/<uuid>/<原文件名>）
    if (realFile !== realStage && !realFile.startsWith(realStage + path.sep)) return null;
    if (!fs.statSync(realFile).isFile()) return null;
    if (path.relative(realStage, realFile).split(path.sep).length > 2) return null;
  } catch { return null; }
  const lower = realFile.toLowerCase();
  if (allowedExts && !allowedExts.some((e) => lower.endsWith(e))) return null;
  return realFile;
}

/** 删除暂存文件，并顺手移除安卓壳建的空子目录（不动暂存根目录） */
async function removeStagedFile(staged) {
  try { await fs.promises.unlink(staged); } catch { /* ignore */ }
  let dir = path.dirname(staged);
  const stage = path.resolve(config.CACHE_DIR, 'import');
  while (dir !== stage && dir.startsWith(stage + path.sep)) {
    try { await fs.promises.rmdir(dir); } catch { break; }
    dir = path.dirname(dir);
  }
}

module.exports = { outputFileByName, toolboxOutputDir, resolveStagedInput, removeStagedFile };
