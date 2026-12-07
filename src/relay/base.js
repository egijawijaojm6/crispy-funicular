'use strict';

const { containsUrl, sanitizeLine } = require('../moderation');

const MAX_QUEUE = 50;
const FETCH_TIMEOUT_MS = 15000;

class RelayError extends Error {
  /**
   * @param {string} message 管理画面に出すメッセージ（日本語）
   * @param {object} [opts]
   * @param {string} [opts.code]
   * @param {boolean} [opts.requeue]   後でもう一度送る
   * @param {number} [opts.retryAfterMs] この時間は送信を止める
   * @param {boolean} [opts.reauth]    アカウントの再接続が必要
   */
  constructor(message, { code, requeue = false, retryAfterMs = 0, reauth = false } = {}) {
    super(message);
    this.relayError = true;
    this.code = code || 'error';
    this.requeue = requeue;
    this.retryAfterMs = retryAfterMs;
    this.reauth = reauth;
  }
}

/** UTF-16 の長さで max 以内に切り詰める（サロゲートペアを壊さない） */
function truncateUnits(s, max) {
  if (s.length <= max) return s;
  let out = '';
  for (const ch of s) {
    if (out.length + ch.length > max - 1) break;
    out += ch;
  }
  return out + '…';
}

/**
 * 外部チャットへの転送の共通部分：送信キュー、間隔の制御、状態の保存。
 * サブクラスは send(text) / isReady() / envCredentials() などを実装する。
 */
class BaseRelay {
  constructor({ name, label, store, logger, fetchImpl, onStatusChange, env, minIntervalMs, maxLength, defaultPrefix = '[匿名]' }) {
    this.name = name;
    this.label = label;
    this.store = store;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.onStatusChange = onStatusChange || (() => {});
    this.env = env || {};
    this.minIntervalMs = minIntervalMs;
    this.maxLength = maxLength;
    this.defaultPrefix = defaultPrefix;
    this.queue = [];
    this.sending = false;
    this.timer = null;
    this.lastSentAt = 0;
    this.pausedUntil = 0;
    this.stats = { sent: 0, failed: 0, skipped: 0 };
    this.lastError = null;
    this.closed = false;
  }

  get data() {
    return this.store.getRelay(this.name);
  }

  save(patch) {
    this.store.setRelay(this.name, { ...this.data, ...patch });
  }

  saveAuth(patch) {
    this.save({ auth: { ...(this.data.auth || {}), ...patch } });
  }

  envCredentials() {
    return null;
  }

  credentials() {
    const env = this.envCredentials();
    if (env) return { ...env, fromEnv: true };
    const d = this.data;
    if (d.clientId && d.clientSecret) return { clientId: d.clientId, clientSecret: d.clientSecret, fromEnv: false };
    return null;
  }

  setCredentials({ clientId, clientSecret }) {
    if (this.envCredentials()) throw new RelayError('環境変数で設定されているため、画面からは変更できません');
    const id = typeof clientId === 'string' ? clientId.trim() : '';
    const secret = typeof clientSecret === 'string' ? clientSecret.trim() : '';
    if (!/^[\w.\-]{8,200}$/.test(id)) throw new RelayError('Client ID の形式が正しくありません');
    if (!/^[\w.\-]{8,200}$/.test(secret)) throw new RelayError('Client Secret の形式が正しくありません');
    // 別のアプリに切り替えたら、以前のアプリで取ったトークンは使えない
    const changed = id !== this.data.clientId;
    this.save({ clientId: id, clientSecret: secret, ...(changed ? { auth: null } : {}) });
  }

  prefix() {
    const p = this.data.prefix;
    return typeof p === 'string' ? p : this.defaultPrefix;
  }

  updateSettings({ enabled, prefix }) {
    const patch = {};
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') throw new RelayError('enabled の値が不正です');
      patch.enabled = enabled;
    }
    if (prefix !== undefined) {
      if (typeof prefix !== 'string') throw new RelayError('先頭の文字の値が不正です');
      const p = sanitizeLine(prefix);
      if ([...p].length > 20) throw new RelayError('先頭につける文字は20文字以内にしてください');
      if (!p) throw new RelayError('先頭につける文字を入れてください（転送されたメッセージだと分かるようにするため）');
      if (/^[/.]/.test(p)) throw new RelayError('先頭の文字を「/」や「.」で始めることはできません（チャットコマンドとして扱われるため）');
      patch.prefix = p;
    }
    this.save(patch);
    if (patch.enabled === false) this.queue = [];
    if (patch.enabled) this.kick();
  }

  formatMessage(text) {
    return truncateUnits(`${this.prefix()} ${text}`, this.maxLength);
  }

  isEnabled() {
    return Boolean(this.data.enabled);
  }

  isReady() {
    return false;
  }

  /** 公開されたメッセージを転送キューに積む */
  enqueue(msg) {
    if (this.closed || !this.isEnabled() || !this.isReady()) return;
    // URL は転送しない（各サービスで禁止・ブロックされやすく、宣伝の踏み台にもなるため）
    if (containsUrl(msg.text)) {
      this.stats.skipped++;
      return;
    }
    this.queue.push({ id: msg.id, text: this.formatMessage(msg.text), tries: 0 });
    while (this.queue.length > MAX_QUEUE) {
      this.queue.shift();
      this.stats.skipped++;
    }
    this.kick();
  }

  kick() {
    if (this.closed || this.timer || this.sending || this.queue.length === 0) return;
    const now = Date.now();
    const wait = Math.max(0, this.lastSentAt + this.minIntervalMs - now, this.pausedUntil - now);
    this.timer = setTimeout(() => {
      this.timer = null;
      this._processOne();
    }, wait);
    this.timer.unref?.();
  }

  async _processOne() {
    if (this.closed || this.queue.length === 0) return;
    if (!this.isEnabled() || !this.isReady()) {
      this.queue = [];
      return;
    }
    this.sending = true;
    const item = this.queue.shift();
    try {
      await this.send(item.text);
      this.stats.sent++;
      this.lastError = null;
    } catch (err) {
      this._handleError(err, item);
    } finally {
      this.lastSentAt = Date.now();
      this.sending = false;
      this.onStatusChange();
      this.kick();
    }
  }

  _handleError(err, item) {
    const relayErr = err && err.relayError ? err : new RelayError(`${this.label} への送信でエラーが発生しました: ${err && err.message}`, { code: 'network', requeue: true, retryAfterMs: 10000 });
    if (!err || !err.relayError) this.logger.warn(`[relay:${this.name}]`, err);
    this.lastError = { message: relayErr.message, code: relayErr.code, at: Date.now() };
    if (relayErr.retryAfterMs) this.pausedUntil = Date.now() + relayErr.retryAfterMs;
    if (relayErr.requeue && item && item.tries < 3) {
      item.tries++;
      this.queue.unshift(item);
    } else {
      this.stats.failed++;
    }
    if (relayErr.reauth) {
      this.saveAuth({ needsReauth: true });
      this.queue = [];
    }
  }

  async fetch(url, init = {}) {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch (err) {
      throw new RelayError(`${this.label} に接続できませんでした（${err.name === 'TimeoutError' ? 'タイムアウト' : err.message}）`, { code: 'network', requeue: true, retryAfterMs: 10000 });
    }
  }

  baseStatus() {
    const d = this.data;
    const cred = this.credentials();
    const auth = d.auth || null;
    return {
      name: this.name,
      label: this.label,
      credentials: cred ? (cred.fromEnv ? 'env' : 'saved') : 'none',
      clientId: cred ? cred.clientId : '',
      connected: Boolean(auth && auth.refreshToken),
      needsReauth: Boolean(auth && auth.needsReauth),
      account: auth ? auth.account || null : null,
      enabled: this.isEnabled(),
      ready: this.isReady(),
      prefix: this.prefix(),
      queue: this.queue.length,
      stats: { ...this.stats },
      lastError: this.lastError,
      pausedUntil: this.pausedUntil > Date.now() ? this.pausedUntil : 0,
      callbackPath: `/api/relay/${this.name}/callback`,
    };
  }

  async disconnect() {
    this.queue = [];
    this.save({ auth: null, enabled: false });
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = { BaseRelay, RelayError, truncateUnits, MAX_QUEUE };
