'use strict';

/**
 * トークンバケット。capacity 個まで溜まり、refillPerSec 個/秒で回復する。
 * キーごとに独立。メモリ肥大を防ぐため満タンに戻ったエントリは sweep() で削除する。
 */
class TokenBucket {
  constructor({ capacity, refillPerSec, maxKeys = 100000 }) {
    if (!(capacity > 0) || !(refillPerSec > 0)) throw new Error('invalid bucket config');
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.maxKeys = maxKeys;
    this.map = new Map();
  }

  _state(key, now) {
    let st = this.map.get(key);
    if (!st) {
      if (this.map.size >= this.maxKeys) this.sweep(now);
      if (this.map.size >= this.maxKeys) {
        // それでも溢れる場合は最も古いエントリを捨てる（Map は挿入順）
        const oldest = this.map.keys().next().value;
        this.map.delete(oldest);
      }
      st = { tokens: this.capacity, last: now };
      this.map.set(key, st);
      return st;
    }
    const elapsed = Math.max(0, now - st.last) / 1000;
    st.tokens = Math.min(this.capacity, st.tokens + elapsed * this.refillPerSec);
    st.last = now;
    return st;
  }

  /** 消費せずに確認する */
  check(key, cost = 1, now = Date.now()) {
    const st = this._state(key, now);
    if (st.tokens >= cost) return { ok: true, retryAfterMs: 0 };
    return { ok: false, retryAfterMs: Math.ceil(((cost - st.tokens) / this.refillPerSec) * 1000) };
  }

  take(key, cost = 1, now = Date.now()) {
    const st = this._state(key, now);
    if (st.tokens >= cost) {
      st.tokens -= cost;
      return { ok: true, retryAfterMs: 0 };
    }
    return { ok: false, retryAfterMs: Math.ceil(((cost - st.tokens) / this.refillPerSec) * 1000) };
  }

  sweep(now = Date.now()) {
    for (const [key, st] of this.map) {
      const elapsed = Math.max(0, now - st.last) / 1000;
      if (st.tokens + elapsed * this.refillPerSec >= this.capacity) this.map.delete(key);
    }
  }
}

/** 最後の実行時刻からの間隔を強制する（スローモード） */
class Cooldown {
  constructor({ maxKeys = 100000 } = {}) {
    this.map = new Map();
    this.maxKeys = maxKeys;
  }

  remainingMs(key, intervalMs, now = Date.now()) {
    if (!(intervalMs > 0)) return 0;
    const last = this.map.get(key);
    if (last == null) return 0;
    return Math.max(0, last + intervalMs - now);
  }

  mark(key, now = Date.now()) {
    if (this.map.size >= this.maxKeys && !this.map.has(key)) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    this.map.delete(key);
    this.map.set(key, now);
  }

  sweep(maxAgeMs, now = Date.now()) {
    for (const [key, last] of this.map) {
      if (now - last > maxAgeMs) this.map.delete(key);
    }
  }
}

module.exports = { TokenBucket, Cooldown };
