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

(async () => {
  try {
    const opts = Object.assign({}, workerData.opts, {
      onLog: (m) => post('log', { message: String(m) }),
      onProgress: (p) => post('progress', { progress: p }),
    });
    const result = await packer.packFromItemDir(workerData.itemDir, opts);
    post('done', { result });
    parentPort.close();
  } catch (e) {
    post('error', { error: { message: e && e.message ? e.message : String(e), code: e && e.code || '', stack: e && e.stack || '' } });
    parentPort.close();
  }
})();
