// @ts-check
'use strict';
/**
 * 极小的缓存：TTL + 过期后先回旧的再后台刷新 + 同 key 单飞 + LRU 上限。
 *
 * 场景都是「一次要跨境抓网页，用户可能连点刷新」：
 *   - 新鲜期内直接复用，省掉整次抓取；
 *   - 过了 TTL 但还在 stale 窗口内，先把旧结果发出去（界面不转圈），
 *     后台刷新，下一次请求就能拿到新的；
 *   - 同一个 key 并发来十个请求，只发一次真实抓取，其余等同一个 Promise。
 *
 * 刻意不做持久化：这些数据有时效性，落盘反而容易给出过时结果。
 */
class Memo {
  /**
   * @param {{ttlMs?:number, staleMs?:number, max?:number, now?:Function, cacheable?:Function}} [opts]
   *   staleMs 是「过期后还能拿旧值顶多久」，0 表示过期即失效（不做 stale 回退）
   *   cacheable 可选：返回 false 的结果（如空结果/风控壳）不写缓存，下次请求会重新抓
   */
  constructor(opts = {}) {
    this.ttlMs = Math.max(0, Number(opts.ttlMs) || 0);
    this.staleMs = Math.max(0, Number(opts.staleMs) || 0);
    this.max = Math.max(1, Number(opts.max) || 20);
    this.now = opts.now || (() => Date.now());
    this.cacheable = typeof opts.cacheable === 'function' ? opts.cacheable : null;
    this.entries = new Map();   // key -> { at, value }
    this.inflight = new Map();  // key -> Promise
    this.generation = 0;        // clear() 后递增，拦住清空前发出的在途结果回填
    this.stats = { hits: 0, stales: 0, misses: 0, flights: 0, evicts: 0 };
  }

  /** 只看缓存，不触发任何加载 */
  peek(key) {
    const e = this.entries.get(key);
    if (!e) return null;
    const age = this.now() - e.at;
    if (age < this.ttlMs) return { value: e.value, age, state: 'hit' };
    if (this.staleMs && age < this.ttlMs + this.staleMs) return { value: e.value, age, state: 'stale' };
    this.entries.delete(key);
    return null;
  }

  set(key, value) {
    this.entries.delete(key); // 重新插入到末尾，维持 LRU 顺序
    this.entries.set(key, { at: this.now(), value });
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
      this.stats.evicts++;
    }
    return value;
  }

  /** 删掉一个 key：调用方发现「这次拿到的结果不值得留」时用（失败壳/兜底数据） */
  delete(key) {
    return this.entries.delete(key);
  }

  clear() {
    this.generation++;
    this.entries.clear();
    this.inflight.clear();
  }

  size() { return this.entries.size; }

  /**
   * 取缓存；miss 或需要刷新时调用 load()。
   * @param {string} key
   * @param {Function} load 返回 Promise
   * @returns {Promise<{value:any, state:'hit'|'stale'|'miss', error?:Error}>}
   *   state='stale' 表示返回的是旧值、刷新已在后台跑（刷新失败不会 reject）
   */
  async run(key, load) {
    const hit = this.peek(key);
    if (hit && hit.state === 'hit') {
      this.stats.hits++;
      return { value: hit.value, state: 'hit' };
    }
    if (hit && hit.state === 'stale') {
      this.stats.stales++;
      this._background(key, load);
      return { value: hit.value, state: 'stale' };
    }

    this.stats.misses++;
    const pending = this.inflight.get(key);
    if (pending) {
      const value = await pending;
      return { value, state: 'miss' };
    }
    const value = await this._background(key, load);
    return { value, state: 'miss' };
  }

  /**
   * 单飞加载：同一 key 只有一条真实请求。
   * 失败不写缓存，也把 Promise 从 inflight 里摘掉，下一次还能重试。
   */
  _background(key, load) {
    const pending = this.inflight.get(key);
    if (pending) return pending;
    this.stats.flights++;
    const gen = this.generation;
    const p = Promise.resolve()
      .then(load)
      .then((value) => {
        // 不合格的结果（空列表 + 告警壳）不能覆盖缓存里的旧好数据，也不能被 TTL 留住
        if (this.generation === gen && (!this.cacheable || this.cacheable(value))) this.set(key, value);
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    // 后台刷新没人 await：挂一个空 catch，免得失败变成 unhandledRejection
    p.catch(() => {});
    return p;
  }
}

module.exports = { Memo };
