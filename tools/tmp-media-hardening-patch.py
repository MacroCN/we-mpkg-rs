#!/usr/bin/env python3
from pathlib import Path

p = Path('src/decodepool.js')
s = p.read_text()
old = "const CHUNK_TIMEOUT_MS = 60000;\n"
new = """const CHUNK_TIMEOUT_MS = 60000;

/**
 * 不可信媒体隔离：每条解码 worker 的 V8 资源上限。
 * 工坊媒体/压缩块来自不可信内容，给 worker 的堆和栈设硬上限，
 * 超限时只让这一条线程退出（由现有 dropWorker/主线程回退兜底），不拖垮整个 Node 进程；
 * execArgv 置空，避免继承主进程的调试/实验参数。
 */
const WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 128,
  maxYoungGenerationSizeMb: 16,
  stackSizeMb: 4,
});
"""
assert old in s
s = s.replace(old, new, 1)
old = "    const w = new Worker(WORKER_FILE);\n"
new = "    const w = new Worker(WORKER_FILE, { resourceLimits: WORKER_RESOURCE_LIMITS, execArgv: [] });\n"
assert old in s
s = s.replace(old, new, 1)
old = "  available, decodeVzip, decodeChunk, fetchChunk, snapshot, shutdown, workerHeap, takeWorkerGc, WORKER_FILE, onPoolDown,\n"
new = "  available, decodeVzip, decodeChunk, fetchChunk, snapshot, shutdown, workerHeap, takeWorkerGc, WORKER_FILE, WORKER_RESOURCE_LIMITS, onPoolDown,\n"
assert old in s
s = s.replace(old, new, 1)
p.write_text(s)

p = Path('src/video.js')
s = p.read_text()
old = "const { PKG_DATA_LIMIT } = require('./pkgformat');\n"
new = "const { PKG_DATA_LIMIT } = require('./pkgformat');\n// 不可信媒体隔离：转码输出不可能超过包数据区上限，超过即视为异常并清理\nconst MAX_TRANSCODE_BYTES = PKG_DATA_LIMIT;\n"
assert old in s
s = s.replace(old, new, 1)
old = """    ...(opts.frameOnly ? ['-frames:v', '1'] : []),
    '-movflags', '+faststart',
    dst,
"""
new = """    ...(opts.frameOnly ? ['-frames:v', '1'] : []),
    '-movflags', '+faststart',
    '-fs', String(MAX_TRANSCODE_BYTES),
    dst,
"""
assert old in s
s = s.replace(old, new, 1)
old = """  if (!fs.existsSync(dst) || fs.statSync(dst).size < 24) throw new Error('转码产物为空');
  const head = fs.readFileSync(dst).subarray(4, 8).toString('latin1');
"""
new = """  if (!fs.existsSync(dst)) throw new Error('转码产物为空');
  const outSize = fs.statSync(dst).size;
  if (outSize < 24) throw new Error('转码产物为空');
  if (outSize >= MAX_TRANSCODE_BYTES) {
    try { fs.rmSync(dst, { force: true }); } catch { /* ignore */ }
    throw new Error('转码产物超过大小上限');
  }
  const head = fs.readFileSync(dst).subarray(4, 8).toString('latin1');
"""
assert old in s
s = s.replace(old, new, 1)
old = "  PKG_DATA_LIMIT,\n"
new = "  PKG_DATA_LIMIT,\n  MAX_TRANSCODE_BYTES,\n"
assert old in s
s = s.replace(old, new, 1)
p.write_text(s)

p = Path('test/boundary-tests.js')
s = p.read_text()
old = "  console.log(`\\n边界结果: ${passed} 通过 / ${failed} 失败`);\n"
new = """  console.log('\\n[边界 4] 不可信媒体隔离守卫');

  await test('解码 worker 限制 V8 堆/栈且不继承调试参数；ffmpeg 输出有大小上限', () => {
    const pool = require('../src/decodepool');
    const limits = pool.WORKER_RESOURCE_LIMITS;
    assert.ok(limits && limits.maxOldGenerationSizeMb > 0 && limits.maxOldGenerationSizeMb <= 256, '解码线程堆上限应在合理范围');
    assert.ok(limits.maxYoungGenerationSizeMb > 0 && limits.maxYoungGenerationSizeMb <= 64, '新生代上限应在合理范围');
    assert.ok(limits.stackSizeMb > 0 && limits.stackSizeMb <= 8, '栈上限应在合理范围');
    assert.ok(Object.isFrozen(limits), '资源上限应冻结');
    const poolSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'decodepool.js'), 'utf8');
    assert.match(poolSrc, /new Worker\\(WORKER_FILE,\\s*\\{[^}]*resourceLimits:/, 'worker 必须传入 resourceLimits');
    assert.match(poolSrc, /execArgv:\\s*\\[\\]/, 'worker 不应继承主进程 CLI 参数');
    const vid = require('../src/video');
    assert.strictEqual(vid.MAX_TRANSCODE_BYTES, vid.PKG_DATA_LIMIT, '转码输出上限应与包数据区上限一致');
    const vidSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'video.js'), 'utf8');
    assert.match(vidSrc, /'-fs',\\s*String\\(MAX_TRANSCODE_BYTES\\)/, 'ffmpeg 转码必须限制输出大小');
  });

  console.log(`\\n边界结果: ${passed} 通过 / ${failed} 失败`);
"""
assert old in s
s = s.replace(old, new, 1)
p.write_text(s)
print('patched')
