'use strict';
/**
 * 打包工作线程。
 *
 * 打包是同步 ZIP/纹理/视频处理，跑在主 Node 线程里会把 3092 的 /api/settings、
 * /api/outputs 一起卡住（诊断包里的「成品库/设置 读取中…」就是这么来的）。
 * 这里只把 packFromItemDir 放进 worker_threads，主线程继续响应本机 API。
 */
const { parentPort, workerData } = require('worker_threads');
const packer = require('./pack');

function post(type, payload) {
  try { parentPort.postMessage(Object.assign({ type }, payload)); } catch { /* 主线程已退出 */ }
}

// 取消：主线程在 terminate 之前会先发一条 cancel，能收就尽快收；
// 收不到也没关系，主线程 500 ms 后会直接 terminate 这条线程。
let cancelled = false;
parentPort.on('message', (m) => { if (m && m.type === 'cancel') cancelled = true; });

(async () => {
  try {
    const opts = Object.assign({}, workerData.opts, {
      onLog: (m) => post('log', { message: String(m) }),
      onProgress: (p) => post('progress', { progress: p }),
      isCancelled: () => cancelled,
    });
    // mode='raw'：导出原始资源（ZIP / 离线网页包）也在线程里跑
    // —— 那里的 CRC 是逐字节 JS 循环、还有 spawnSync 解码预览图，留在主线程就是整段卡住
    const mode = workerData.mode || 'pack';
    const result = mode === 'raw'
      ? await require('./rawexport').exportRaw(workerData.itemDir, opts)
      : await packer.packFromItemDir(workerData.itemDir, opts);
    post('done', { result });
    parentPort.close();
  } catch (e) {
    post('error', { error: { message: e && e.message ? e.message : String(e), code: e && e.code || '', stack: e && e.stack || '' } });
    parentPort.close();
  }
})();
