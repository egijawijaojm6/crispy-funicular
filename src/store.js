'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { sanitizeLine, sanitizeMultiline, prepareNgWords, createNgMatcher } = require('./moderation');
const { randomId, sha256 } = require('./util');

const STATE_VERSION = 1;
const MAX_MESSAGES = 1000;
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 50;
const MAX_BANS = 5000;

const DEFAULT_SETTINGS = Object.freeze({
  title: '匿名チャット',
  description: '配信へのコメントを匿名で送れます。',
  rules: '・誹謗中傷、個人情報、宣伝、スパムは禁止です\n・ルールに反する投稿は表示されず、投稿できなくなることがあります',
  open: true,
  mode: 'auto', // auto: 自動表示 / manual: 承認制
  slowMode: 10, // 同じ人が連続投稿できる間隔（秒）
  maxLength: 150,
  allowNames: false,
  defaultName: '匿名さん',
  publicFeed: true, // 視聴者ページにタイムラインを表示するか
  showIdPublic: false, // 日替わりIDを公開表示するか
  ngWords: Object.freeze(['死ね', '氏ね', '殺す']),
  ngAction: 'hold', // hold: 承認待ちへ / reject: 表示しない
  blockUrls: true,
  publicUrl: '',
});

const SETTING_RULES = {
  title: { type: 'line', max: 60, required: true },
  description: { type: 'multiline', max: 500, maxLines: 10 },
  rules: { type: 'multiline', max: 2000, maxLines: 30 },
  open: { type: 'bool' },
  mode: { type: 'enum', values: ['auto', 'manual'] },
  slowMode: { type: 'int', min: 0, max: 3600 },
  maxLength: { type: 'int', min: 10, max: 500 },
  allowNames: { type: 'bool' },
  defaultName: { type: 'line', max: 20, required: true },
  publicFeed: { type: 'bool' },
  showIdPublic: { type: 'bool' },
  ngWords: { type: 'words', maxItems: 1000 },
  ngAction: { type: 'enum', values: ['hold', 'reject'] },
  blockUrls: { type: 'bool' },
  publicUrl: { type: 'url' },
};

class ValidationError extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

/** 設定のパッチを検証・正規化する。未知のキーはエラー。 */
function validateSettingsPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new ValidationError(null, '設定の形式が不正です');
  const out = {};
  for (const [key, raw] of Object.entries(patch)) {
    const rule = SETTING_RULES[key];
    if (!rule) throw new ValidationError(key, `不明な設定項目です: ${key}`);
    switch (rule.type) {
      case 'bool':
        if (typeof raw !== 'boolean') throw new ValidationError(key, `${key} は true / false で指定してください`);
        out[key] = raw;
        break;
      case 'int': {
        const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
        if (!Number.isInteger(n) || n < rule.min || n > rule.max) throw new ValidationError(key, `${key} は ${rule.min}〜${rule.max} の整数で指定してください`);
        out[key] = n;
        break;
      }
      case 'enum':
        if (!rule.values.includes(raw)) throw new ValidationError(key, `${key} の値が不正です`);
        out[key] = raw;
        break;
      case 'line': {
        if (typeof raw !== 'string') throw new ValidationError(key, `${key} は文字列で指定してください`);
        const v = sanitizeLine(raw);
        if ([...v].length > rule.max) throw new ValidationError(key, `${key} は ${rule.max} 文字以内にしてください`);
        if (rule.required && !v) throw new ValidationError(key, `${key} を入力してください`);
        out[key] = v;
        break;
      }
      case 'multiline': {
        if (typeof raw !== 'string') throw new ValidationError(key, `${key} は文字列で指定してください`);
        const v = sanitizeMultiline(raw, { maxLines: rule.maxLines });
        if ([...v].length > rule.max) throw new ValidationError(key, `${key} は ${rule.max} 文字以内にしてください`);
        out[key] = v;
        break;
      }
      case 'words': {
        let list = raw;
        if (typeof list === 'string') list = list.split(/\r?\n/);
        if (!Array.isArray(list) || !list.every((w) => typeof w === 'string')) throw new ValidationError(key, 'NGワードは文字列の配列か改行区切りで指定してください');
        const words = prepareNgWords(list);
        if (words.length > rule.maxItems) throw new ValidationError(key, `NGワードは ${rule.maxItems} 個までです`);
        out[key] = words;
        break;
      }
      case 'url': {
        if (typeof raw !== 'string') throw new ValidationError(key, `${key} は文字列で指定してください`);
        const v = raw.trim().replace(/\/+$/, '');
        if (!v) {
          out[key] = '';
          break;
        }
        let u;
        try {
          u = new URL(v);
        } catch {
          throw new ValidationError(key, '公開URLの形式が不正です（https:// から入力してください）');
        }
        if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || v.length > 300) {
          throw new ValidationError(key, '公開URLの形式が不正です（https:// から入力してください）');
        }
        out[key] = u.origin + u.pathname.replace(/\/+$/, '');
        break;
      }
      default:
        throw new ValidationError(key, 'internal');
    }
  }
  return out;
}

function sanitizeStoredSettings(raw) {
  const merged = { ...DEFAULT_SETTINGS, ngWords: [...DEFAULT_SETTINGS.ngWords] };
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(SETTING_RULES)) {
      if (!(key in raw)) continue;
      try {
        Object.assign(merged, validateSettingsPatch({ [key]: raw[key] }));
      } catch {
        // 壊れた値は既定値のまま
      }
    }
  }
  return merged;
}

/**
 * アプリの状態。
 * - settings / bans / sessions / secret / relay は data/state.json に保存（再起動しても残る）
 * - メッセージはメモリのみ（再起動で消える）
 */
class Store {
  constructor({ dataDir, secret = '', logger = console } = {}) {
    this.dataDir = dataDir;
    this.file = dataDir ? path.join(dataDir, 'state.json') : null;
    this.envSecret = secret;
    this.logger = logger;
    this.secret = '';
    this.settings = sanitizeStoredSettings(null);
    this.ngMatcher = createNgMatcher(this.settings.ngWords);
    this.bans = [];
    this.sessions = [];
    this.generatedAdminPassword = '';
    this.relay = {};
    this.messages = [];
    this.byId = new Map();
    this.seq = 0;
    this.pubSeq = 0;
    this.spotlightId = null;
    this._saveTimer = null;
    this._saving = Promise.resolve();
    this._dirty = false;
  }

  async load() {
    let data = null;
    if (this.file) {
      try {
        data = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      } catch (err) {
        if (err.code !== 'ENOENT') {
          // 壊れたファイルは退避して作り直す
          const backup = `${this.file}.broken-${Date.now()}`;
          try {
            await fsp.rename(this.file, backup);
            this.logger.warn(`[store] state.json を読めなかったため ${path.basename(backup)} に退避しました: ${err.message}`);
          } catch {
            /* ignore */
          }
        }
      }
    }
    data = data && typeof data === 'object' ? data : {};
    this.secret = this.envSecret || (typeof data.secret === 'string' && data.secret.length >= 32 ? data.secret : crypto.randomBytes(32).toString('base64url'));
    this.settings = sanitizeStoredSettings(data.settings);
    this.ngMatcher = createNgMatcher(this.settings.ngWords);
    const now = Date.now();
    this.bans = Array.isArray(data.bans)
      ? data.bans
          .filter((b) => b && typeof b.id === 'string' && (typeof b.ipKey === 'string' || typeof b.cidKey === 'string'))
          .filter((b) => b.until == null || b.until > now)
          .slice(-MAX_BANS)
      : [];
    this.sessions = Array.isArray(data.sessions) ? data.sessions.filter((s) => s && typeof s.hash === 'string' && s.expires > now).slice(-MAX_SESSIONS) : [];
    this.generatedAdminPassword = typeof data.generatedAdminPassword === 'string' ? data.generatedAdminPassword : '';
    this.relay = data.relay && typeof data.relay === 'object' ? data.relay : {};
    if (!data.secret || this.envSecret) this._markDirty();
  }

  ensureGeneratedAdminPassword() {
    if (!this.generatedAdminPassword) {
      // 紛らわしい文字 (0/O, 1/l/I) を除いた 16 文字
      const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const bytes = crypto.randomBytes(16);
      this.generatedAdminPassword = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
      this._markDirty();
    }
    return this.generatedAdminPassword;
  }

  clearGeneratedAdminPassword() {
    if (this.generatedAdminPassword) {
      this.generatedAdminPassword = '';
      this._markDirty();
    }
  }

  // ---------- settings ----------

  updateSettings(patch) {
    const clean = validateSettingsPatch(patch);
    Object.assign(this.settings, clean);
    if ('ngWords' in clean) this.ngMatcher = createNgMatcher(this.settings.ngWords);
    this._markDirty();
    return clean;
  }

  // ---------- messages ----------

  addMessage({ text, name, status, flags, authorId, ipKey, cidKey, now = Date.now() }) {
    const msg = {
      id: randomId(9),
      seq: ++this.seq,
      pubSeq: 0,
      text,
      name: name || '',
      status,
      flags: flags || [],
      authorId,
      ipKey,
      cidKey,
      createdAt: now,
      publishedAt: 0,
      updatedAt: now,
    };
    if (status === 'approved') {
      msg.pubSeq = ++this.pubSeq;
      msg.publishedAt = now;
    }
    this.messages.push(msg);
    this.byId.set(msg.id, msg);
    this._trim();
    return msg;
  }

  _trim() {
    while (this.messages.length > MAX_MESSAGES) {
      const old = this.messages.shift();
      this.byId.delete(old.id);
      if (this.spotlightId === old.id) this.spotlightId = null;
    }
  }

  getMessage(id) {
    return typeof id === 'string' ? this.byId.get(id) || null : null;
  }

  /** ステータス変更。変化がなければ null。 */
  setStatus(id, status, now = Date.now()) {
    const msg = this.getMessage(id);
    if (!msg || msg.status === status) return null;
    const prev = msg.status;
    msg.status = status;
    msg.updatedAt = now;
    if (status === 'approved') {
      msg.pubSeq = ++this.pubSeq;
      msg.publishedAt = now;
    }
    let spotlightCleared = false;
    if (status !== 'approved' && this.spotlightId === id) {
      this.spotlightId = null;
      spotlightCleared = true;
    }
    return { msg, prev, spotlightCleared };
  }

  approvedMessages() {
    return this.messages.filter((m) => m.status === 'approved').sort((a, b) => a.pubSeq - b.pubSeq);
  }

  setSpotlight(id) {
    if (id == null) {
      const changed = this.spotlightId !== null;
      this.spotlightId = null;
      return { ok: true, changed };
    }
    const msg = this.getMessage(id);
    if (!msg || msg.status !== 'approved') return { ok: false };
    const changed = this.spotlightId !== id;
    this.spotlightId = id;
    return { ok: true, changed, msg };
  }

  getSpotlight() {
    const m = this.spotlightId ? this.getMessage(this.spotlightId) : null;
    return m && m.status === 'approved' ? m : null;
  }

  clearMessages() {
    this.messages = [];
    this.byId.clear();
    this.spotlightId = null;
  }

  /** 同じ投稿者（IPキー or クッキーキーが一致）のメッセージ */
  messagesByAuthorOf(msg) {
    return this.messages.filter((m) => (msg.ipKey && m.ipKey === msg.ipKey) || (msg.cidKey && m.cidKey === msg.cidKey));
  }

  // ---------- bans ----------

  addBan({ ipKey, cidKey, authorId, sample, durationMs, now = Date.now() }) {
    const ban = {
      id: randomId(6),
      ipKey: ipKey || null,
      cidKey: cidKey || null,
      authorId: authorId || '',
      sample: (sample || '').slice(0, 80),
      createdAt: now,
      until: durationMs ? now + durationMs : null,
    };
    this.bans.push(ban);
    if (this.bans.length > MAX_BANS) this.bans.splice(0, this.bans.length - MAX_BANS);
    this._markDirty();
    return ban;
  }

  removeBan(id) {
    const i = this.bans.findIndex((b) => b.id === id);
    if (i < 0) return false;
    this.bans.splice(i, 1);
    this._markDirty();
    return true;
  }

  findBan(ipKey, cidKey, now = Date.now()) {
    let expired = false;
    let found = null;
    for (const b of this.bans) {
      if (b.until != null && b.until <= now) {
        expired = true;
        continue;
      }
      if ((ipKey && b.ipKey === ipKey) || (cidKey && b.cidKey === cidKey)) {
        found = b;
        break;
      }
    }
    if (expired) this.pruneBans(now);
    return found;
  }

  pruneBans(now = Date.now()) {
    const before = this.bans.length;
    this.bans = this.bans.filter((b) => b.until == null || b.until > now);
    if (this.bans.length !== before) this._markDirty();
    return before - this.bans.length;
  }

  // ---------- admin sessions ----------

  createSession(pwFingerprint, now = Date.now()) {
    const token = randomId(32);
    this.sessions.push({ hash: sha256(token), pw: pwFingerprint, expires: now + SESSION_TTL_MS, createdAt: now });
    if (this.sessions.length > MAX_SESSIONS) this.sessions.splice(0, this.sessions.length - MAX_SESSIONS);
    this._markDirty();
    return { token, maxAgeSec: Math.floor(SESSION_TTL_MS / 1000) };
  }

  validateSession(token, pwFingerprint, now = Date.now()) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return false;
    const h = sha256(token);
    const s = this.sessions.find((x) => x.hash === h);
    return Boolean(s && s.expires > now && s.pw === pwFingerprint);
  }

  deleteSession(token) {
    if (typeof token !== 'string') return;
    const h = sha256(token);
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((x) => x.hash !== h);
    if (this.sessions.length !== before) this._markDirty();
  }

  pruneSessions(pwFingerprint, now = Date.now()) {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => s.expires > now && s.pw === pwFingerprint);
    if (this.sessions.length !== before) this._markDirty();
  }

  // ---------- relay (外部チャット連携の設定・トークン) ----------

  getRelay(name) {
    const r = this.relay[name];
    return r && typeof r === 'object' ? r : {};
  }

  setRelay(name, value) {
    this.relay[name] = value;
    this._markDirty();
  }

  // ---------- persistence ----------

  _markDirty() {
    this._dirty = true;
    if (!this.file || this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.save().catch((err) => this.logger.error('[store] 保存に失敗しました:', err.message));
    }, 300);
    this._saveTimer.unref?.();
  }

  _serialize() {
    return JSON.stringify(
      {
        version: STATE_VERSION,
        secret: this.envSecret ? undefined : this.secret,
        settings: this.settings,
        bans: this.bans,
        sessions: this.sessions,
        generatedAdminPassword: this.generatedAdminPassword || undefined,
        relay: this.relay,
      },
      null,
      2,
    );
  }

  /** 書き込みは直列化し、一時ファイル → rename で原子的に置き換える */
  save() {
    if (!this.file) return Promise.resolve();
    this._saving = this._saving
      .catch(() => {})
      .then(async () => {
        if (!this._dirty) return;
        this._dirty = false;
        const json = this._serialize();
        try {
          await fsp.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
          const tmp = `${this.file}.${process.pid}.tmp`;
          await fsp.writeFile(tmp, json, { mode: 0o600 });
          await fsp.rename(tmp, this.file);
        } catch (err) {
          this._dirty = true; // 次回また試す
          throw err;
        }
      });
    return this._saving;
  }

  /** 終了時の同期保存 */
  saveSync() {
    if (!this.file || !this._dirty) return;
    this._dirty = false;
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, this._serialize(), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  async close() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    await this.save();
  }
}

module.exports = { Store, DEFAULT_SETTINGS, validateSettingsPatch, ValidationError, MAX_MESSAGES };
