'use strict';

const { looksLikeLink, sanitizeLine } = require('../moderation');

const MAX_QUEUE = 50;
// 転送済み（送信・送信失敗・リンクのため除外を含む）として覚えておくメッセージ ID の数。
// 保存するメッセージ数（1000 件）より十分多くしておく
const MAX_HANDLED = 5000;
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
    // 一度キューに積んだ（または除外した）メッセージの ID。非表示 → 再表示で二重に転送しないため。挿入順に古いものから捨てる
    this.handled = new Set();
    // 接続・切断・アプリの変更のたびに増やす。古い接続のトークン更新や送信の結果で今の状態を上書きしないため
    this.authGen = 0;
  }

  get data() {
    return this.store.getRelay(this.name);
  }

  save(patch) {
    this.store.setRelay(this.name, { ...this.data, ...patch });
  }

  /** 今の接続のトークン情報を更新する。切断済みなら何もしない（接続中に戻さないため） */
  saveAuth(patch) {
    const cur = this.data.auth;
    if (!cur) return;
    this.save({ auth: { ...cur, ...patch } });
  }

  /** 接続を新しいものに置き換える（null で切断） */
  replaceAuth(auth, patch = {}) {
    this.authGen++;
    this.save({ ...patch, auth });
  }

  /**
   * トークン更新の待ち時間に切断・再接続されていないか確認する。
   * されていたら取ったトークンは保存せず（切断済みなら無効化して）エラーにする。
   * @param {number} gen 処理を始めたときの authGen
   * @param {{accessToken?: string, refreshToken?: string}} [fresh] 新しく取ったトークン
   */
  async ensureSameConnection(gen, fresh) {
    if (this.authGen === gen && this.data.auth) return;
    if (fresh && !this.data.auth) await this.revokeAuth(fresh);
    throw new RelayError(`${this.label} アカウントの接続は解除されています`, { code: 'disconnected' });
  }

  /** トークンを無効化する（サブクラスで実装。失敗しても例外にしない） */
  async revokeAuth() {}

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
    if (changed) this.replaceAuth(null, { clientId: id, clientSecret: secret });
    else this.save({ clientId: id, clientSecret: secret });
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
      if (looksLikeLink(p)) throw new RelayError('先頭の文字に URL やドメイン名のような文字は使えません');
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

  _markHandled(id) {
    this.handled.add(id);
    while (this.handled.size > MAX_HANDLED) this.handled.delete(this.handled.values().next().value);
  }

  /** 公開されたメッセージを転送キューに積む。一度扱ったメッセージは、非表示 → 再表示されても積まない */
  enqueue(msg) {
    if (this.closed || !this.isEnabled() || !this.isReady()) return;
    if (this.handled.has(msg.id)) return;
    this._markHandled(msg.id);
    // URL は転送しない（各サービスで禁止・ブロックされやすく、宣伝やフィッシングの踏み台にもなるため）。
    // 表示用の判定より厳しく、リンクにされそうなもの（未知のドメイン名など）はすべて除外する。
    // 切り詰めでリンクの形になることもあるので、実際に送る文字列も確かめる
    const text = this.formatMessage(msg.text);
    if (looksLikeLink(msg.text) || looksLikeLink(text)) {
      this.stats.skipped++;
      return;
    }
    this.queue.push({ id: msg.id, text, tries: 0 });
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

  /** 送信待ちの間に非表示・BAN・全削除されたメッセージは送らない（再送待ちのものも含む） */
  _stillPublished(item) {
    const msg = this.store.getMessage(item.id);
    return Boolean(msg && msg.status === 'approved');
  }

  async _processOne() {
    if (this.closed || this.queue.length === 0) return;
    if (!this.isEnabled() || !this.isReady()) {
      this.queue = [];
      return;
    }
    let item;
    while ((item = this.queue.shift()) && !this._stillPublished(item)) {
      // 送らずに捨てたので、あとで再表示（承認）されたらもう一度積めるようにする
      this.handled.delete(item.id);
      this.stats.skipped++;
    }
    if (!item) {
      this.onStatusChange();
      return;
    }
    this.sending = true;
    const gen = this.authGen;
    try {
      await this.send(item.text);
      this.stats.sent++;
      this.lastError = null;
    } catch (err) {
      // 送信中に切断・再接続された：再送も「再接続が必要」の記録もしない
      if (this.authGen !== gen) this.stats.skipped++;
      else this._handleError(err, item);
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

  /**
   * 接続を解除する。先に状態を「未接続」にしてからトークンを無効化する
   * （無効化を待つ間に送信やトークン更新が終わっても、接続中に戻ったり投稿されたりしないように）
   */
  async disconnect() {
    const auth = this.data.auth;
    this.queue = [];
    this.replaceAuth(null, { enabled: false });
    if (auth) await this.revokeAuth(auth);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = { BaseRelay, RelayError, truncateUnits, MAX_QUEUE, MAX_HANDLED };
