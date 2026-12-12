// @ts-check
'use strict';
/**
 * 后台重活的串行闸门。
 *
 * 起因：手机端「烫手」的那次，主线程（node main）跑到 80%，但取块本身是异步 IO，
 * 真正长时间占 CPU 的是几件后台自己会醒来的事——整份缓存补齐、逐块 sha1 校验、
 * 容器自检、每 5 分钟一轮的 sweep。它们各自按自己的计时器跑，谁也不知道别人在跑：
 * 6 个会话可以同时开 6 份校验，每份都要把整个文件 sha1 一遍，叠在播放取块上。
 *
 * 这里给「后台重活」一个全局闸门：默认一次只放行一件，其余排队。播放请求不受影响
 * （前台取块不走这里）。宁可把后台补齐拖长一点，也不要多核一起烧。
 *
 * 防呆：如果持闸的活超过 holdMs 还没交回（某个 readAt 卡死之类），
 * 记一条告警并强制放行下一个——后台任务互相拖死比慢更糟。
 */

class Gate {
  /**
   * @param {{concurrency?:number, holdMs?:number, onWarn?:(m:string)=>void, now?:()=>number}} [opts]
   */
  constructor(opts = {}) {
    this.concurrency = Math.max(1, Number(opts.concurrency) || 1);
    this.holdMs = Number(opts.holdMs) || 60 * 1000;
    this.onWarn = opts.onWarn || (() => {});
    this.now = opts.now || Date.now;
    /** @type {Array<{fn:Function, resolve:Function, reject:Function, label:string, queuedAt:number}>} */
    this.queue = [];
    /** @type {Array<{label:string, startedAt:number}>} */
    this.active = [];
    this.peak = 0;
    this.done = 0;
    this.timedOut = 0;
  }

  /** 当前是否已满（满了就别再往里塞，调用方有时想干脆跳过） */
  get busy() {
    return this.active.length >= this.concurrency;
  }

  /**
   * 排队执行。返回 fn 的结果；fn 抛错就照原样抛。
   * @template T
   * @param {string} label 用于 stats 与告警的可读名字
   * @param {() => Promise<T>|T} fn
   * @returns {Promise<T>}
   */
  run(label, fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject, label: String(label || 'task'), queuedAt: this.now() });
      this.pump();
    });
  }

  pump() {
    while (this.active.length < this.concurrency && this.queue.length) {
      const job = /** @type {any} */ (this.queue.shift());
      const slot = { label: job.label, startedAt: this.now() };
      this.active.push(slot);
      this.peak = Math.max(this.peak, this.active.length);
      Promise.resolve()
        .then(() => job.fn())
        .then(
          (v) => { this.release(slot); job.resolve(v); },
          (e) => { this.release(slot); job.reject(e); },
        );
    }
  }

  /** @param {{label:string}} slot */
  release(slot) {
    const i = this.active.indexOf(/** @type {any} */ (slot));
    // 已经被 checkStuck 强制放行过的槽位不能重复计数：这里幂等返回
    if (i < 0) return;
    this.active.splice(i, 1);
    this.done += 1;
    this.pump();
  }

  /**
   * 超时巡视：由调用方定期调（或测试直接调）。
   * 返回被强制放行的条目数。
   */
  checkStuck() {
    const now = this.now();
    let freed = 0;
    for (const slot of this.active.slice()) {
      if (now - slot.startedAt < this.holdMs) continue;
      this.timedOut += 1;
      freed += 1;
      this.onWarn(`后台任务「${slot.label}」已占用 ${Math.round((now - slot.startedAt) / 1000)} 秒，强制放行下一个`);
      this.release(slot);
    }
    return freed;
  }

  stats() {
    return {
      running: this.active.length,
      queued: this.queue.length,
      peak: this.peak,
      done: this.done,
      timedOut: this.timedOut,
      current: this.active.map((a) => a.label),
    };
  }
}

module.exports = { Gate };
