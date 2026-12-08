'use strict';

const { BaseRelay, RelayError } = require('./base');

const AUTH_BASE = 'https://id.twitch.tv/oauth2';
const HELIX = 'https://api.twitch.tv/helix';
const SCOPE = 'user:write:chat';
const VALIDATE_INTERVAL_MS = 60 * 60 * 1000; // Twitch の規約で 1 時間ごとの検証が必要

// twitch.tv/<これ>/<チャンネル名> の形の URL（ポップアウトチャット・モデレーター画面・埋め込みなど）
const CHANNEL_AFTER = new Set(['popout', 'moderator', 'embed', 'u', 'subs']);
// チャンネルを表さない URL（twitch.tv/directory/... など）。次の部分もチャンネル名ではない
const NOT_CHANNEL = new Set(['videos', 'directory', 'settings', 'p', 'search', 'wallet', 'drops', 'inventory', 'friends', 'following', 'downloads', 'turbo', 'prime', 'store', 'jobs', 'login', 'signup', 'messages', 'subscriptions', 'collections']);
const TWITCH_URL_RE = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)*twitch\.tv(?:[/?#:]|$)/i;
const LOGIN_RE = /^[a-z0-9_]{3,25}$/;

/**
 * チャンネル名・「@チャンネル名」・チャンネルの URL からログイン名を取り出す。読み取れなければ null。
 * URL は twitch.tv/<名前>、twitch.tv/popout/<名前>/chat、twitch.tv/moderator/<名前>、
 * twitch.tv/embed/<名前>/chat、dashboard.twitch.tv/u/<名前>/...、player.twitch.tv/?channel=<名前> などに対応
 */
function parseTwitchLogin(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  let login;
  if (TWITCH_URL_RE.test(s)) {
    let u;
    try {
      u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    } catch {
      return null;
    }
    const host = u.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    const segs = u.pathname.split('/').filter(Boolean);
    const first = (segs[0] || '').toLowerCase();
    if (host === 'player.twitch.tv') login = u.searchParams.get('channel');
    else if (host === 'dashboard.twitch.tv') login = first === 'u' ? segs[1] : null;
    else if (host === 'twitch.tv') {
      if (NOT_CHANNEL.has(first)) return null;
      login = CHANNEL_AFTER.has(first) ? segs[1] : segs[0];
    } else return null; // clips.twitch.tv などはチャンネルの URL ではない
  } else {
    login = s.replace(/^@/, '');
  }
  login = String(login || '').toLowerCase();
  return LOGIN_RE.test(login) ? login : null;
}

/**
 * Twitch のチャットへ「ボット用アカウント」として投稿する。
 * - ボット用アカウントでアプリを認可（user:write:chat）し、そのユーザートークンで Send Chat Message を呼ぶ
 * - トークンは起動時と 1 時間ごとに /validate で検証する
 * - 通常のアカウントは 30 秒に 20 件まで。余裕を見て 1.6 秒に 1 件
 */
class TwitchRelay extends BaseRelay {
  constructor(opts) {
    super({ ...opts, name: 'twitch', label: 'Twitch', minIntervalMs: 1600, maxLength: 500 });
    this.validateTimer = setInterval(() => this.periodicValidate().catch(() => {}), VALIDATE_INTERVAL_MS);
    this.validateTimer.unref?.();
    this.firstValidate = setTimeout(() => this.periodicValidate().catch(() => {}), 2000);
    this.firstValidate.unref?.();
  }

  envCredentials() {
    const id = this.env.TWITCH_CLIENT_ID;
    const secret = this.env.TWITCH_CLIENT_SECRET;
    return id && secret ? { clientId: id, clientSecret: secret } : null;
  }

  isReady() {
    const d = this.data;
    return Boolean(this.credentials() && d.auth && d.auth.refreshToken && !d.auth.needsReauth && d.auth.account && d.target && d.target.broadcasterId);
  }

  status() {
    const t = this.data.target;
    return { ...this.baseStatus(), target: t ? { login: t.login, displayName: t.displayName } : null };
  }

  authorizeUrl(redirectUri, state) {
    const cred = this.credentials();
    if (!cred) throw new RelayError('先に Client ID と Client Secret を設定してください');
    const p = new URLSearchParams({
      client_id: cred.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPE,
      state,
      force_verify: 'true', // ボット用アカウントでログインし直せるように毎回確認画面を出す
    });
    return `${AUTH_BASE}/authorize?${p}`;
  }

  async tokenRequest(params) {
    const cred = this.credentials();
    if (!cred) throw new RelayError('Client ID と Client Secret が設定されていません');
    const body = new URLSearchParams({ client_id: cred.clientId, client_secret: cred.clientSecret, ...params });
    const res = await this.fetch(`${AUTH_BASE}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* ignore */
    }
    if (!res.ok || !json || !json.access_token) {
      const msg = (json && (json.message || json.error)) || `HTTP ${res.status}`;
      const reauth = params.grant_type === 'refresh_token' && (res.status === 400 || res.status === 401);
      throw new RelayError(reauth ? `Twitch の接続が切れました。もう一度アカウントを接続してください（${msg}）` : `Twitch のトークン取得に失敗しました: ${msg}`, {
        code: reauth ? 'reauth' : 'token',
        reauth,
      });
    }
    return json;
  }

  /** /validate を呼ぶ。無効なトークンなら null */
  async validate(accessToken) {
    const res = await this.fetch(`${AUTH_BASE}/validate`, { headers: { Authorization: `OAuth ${accessToken}` } });
    if (res.status === 401) return null;
    if (!res.ok) throw new RelayError(`Twitch のトークン検証に失敗しました (HTTP ${res.status})`, { code: 'validate' });
    return res.json();
  }

  async exchangeCode(code, redirectUri) {
    if (typeof code !== 'string' || !code) throw new RelayError('認可コードがありません');
    const tok = await this.tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
    const v = await this.validate(tok.access_token);
    if (!v || !v.user_id) throw new RelayError('Twitch のトークンを確認できませんでした');
    const scopes = Array.isArray(v.scopes) ? v.scopes : [];
    if (!scopes.includes(SCOPE)) throw new RelayError(`必要な権限（${SCOPE}）が許可されませんでした`);
    this.replaceAuth({
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: Date.now() + (Number(v.expires_in) || 0) * 1000,
      account: { id: String(v.user_id), login: v.login },
      needsReauth: false,
      validatedAt: Date.now(),
    });
    this.lastError = null;
  }

  async refresh() {
    const auth = this.data.auth;
    if (!auth || !auth.refreshToken) throw new RelayError('Twitch アカウントが接続されていません', { code: 'reauth', reauth: true });
    const gen = this.authGen;
    const tok = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: auth.refreshToken });
    // リフレッシュトークンは変わることがあるので必ず保存し直す
    const v = await this.validate(tok.access_token);
    // 待っている間に「接続を解除」されていたら保存しない
    await this.ensureSameConnection(gen, { accessToken: tok.access_token, refreshToken: tok.refresh_token });
    if (!v) throw new RelayError('Twitch の接続が切れました。もう一度アカウントを接続してください', { code: 'reauth', reauth: true });
    this.saveAuth({
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token || auth.refreshToken,
      expiresAt: Date.now() + (Number(v.expires_in) || 0) * 1000,
      needsReauth: false,
      validatedAt: Date.now(),
    });
    return tok.access_token;
  }

  async accessToken() {
    const auth = this.data.auth;
    if (!auth || !auth.refreshToken) throw new RelayError('Twitch アカウントが接続されていません', { code: 'reauth', reauth: true });
    if (auth.needsReauth) throw new RelayError('Twitch アカウントを接続し直してください', { code: 'reauth', reauth: true });
    if (!auth.accessToken || !auth.expiresAt || auth.expiresAt - Date.now() < 5 * 60 * 1000) return this.refresh();
    return auth.accessToken;
  }

  async periodicValidate() {
    const auth = this.data.auth;
    if (this.closed || !auth || !auth.accessToken || auth.needsReauth || !this.credentials()) return;
    const gen = this.authGen;
    try {
      const v = await this.validate(auth.accessToken);
      // 検証の間に切断・再接続やトークンの更新があったら、古いトークンの結果は使わない
      if (this.authGen !== gen || !this.data.auth || this.data.auth.accessToken !== auth.accessToken) return;
      if (v) this.saveAuth({ expiresAt: Date.now() + (Number(v.expires_in) || 0) * 1000, validatedAt: Date.now() });
      else await this.refresh();
    } catch (err) {
      if (err.reauth && this.authGen === gen) {
        this.saveAuth({ needsReauth: true });
        this.lastError = { message: err.message, code: err.code, at: Date.now() };
        this.onStatusChange();
      }
    }
  }

  async helix(method, path, body, retried = false) {
    const cred = this.credentials();
    const token = await this.accessToken();
    const res = await this.fetch(`${HELIX}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Client-Id': cred.clientId, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && !retried) {
      await this.refresh();
      return this.helix(method, path, body, true);
    }
    return res;
  }

  /** 転送先チャンネルを設定（チャンネル名 or URL） */
  async setTarget({ channel }) {
    if (typeof channel !== 'string') throw new RelayError('チャンネル名を入力してください');
    const login = parseTwitchLogin(channel);
    if (!login) {
      if (TWITCH_URL_RE.test(channel.trim())) throw new RelayError('この URL からはチャンネル名を読み取れませんでした。チャンネル名（例: your_channel）を入力してください');
      throw new RelayError('チャンネル名の形式が正しくありません（英数字と _ の 3〜25 文字）');
    }
    if (!this.data.auth || !this.data.auth.refreshToken) throw new RelayError('先にボット用アカウントを接続してください');
    const res = await this.helix('GET', `/users?login=${encodeURIComponent(login)}`);
    if (!res.ok) throw new RelayError(`チャンネルを確認できませんでした (HTTP ${res.status})`);
    const json = await res.json();
    const u = json && Array.isArray(json.data) ? json.data[0] : null;
    if (!u) throw new RelayError(`チャンネル「${login}」が見つかりません`);
    this.save({ target: { broadcasterId: String(u.id), login: u.login, displayName: u.display_name || u.login } });
    this.lastError = null;
    return { target: { login: u.login, displayName: u.display_name || u.login } };
  }

  async send(text) {
    const d = this.data;
    const res = await this.helix('POST', '/chat/messages', {
      broadcaster_id: d.target.broadcasterId,
      sender_id: d.auth.account.id,
      message: text,
    });
    if (res.status === 200) {
      const json = await res.json().catch(() => null);
      const r = json && Array.isArray(json.data) ? json.data[0] : null;
      if (r && r.is_sent) return;
      const reason = r && r.drop_reason ? r.drop_reason.message || r.drop_reason.code : '理由不明';
      throw new RelayError(`Twitch がメッセージを表示しませんでした: ${reason}（ボットをモデレーターかVIPにすると改善することがあります）`, {
        code: (r && r.drop_reason && r.drop_reason.code) || 'dropped',
      });
    }
    if (res.status === 429) {
      const reset = Number(res.headers.get('ratelimit-reset'));
      const wait = Number.isFinite(reset) && reset > 0 ? Math.max(1000, reset * 1000 - Date.now()) : 30000;
      throw new RelayError('Twitch の送信回数の上限に達したため、少し待ってから再送します', { code: 'rate_limited', requeue: true, retryAfterMs: Math.min(wait, 120000) });
    }
    if (res.status === 401) throw new RelayError('Twitch の認証に失敗しました。アカウントを接続し直してください', { code: 'reauth', reauth: true });
    if (res.status === 403) {
      throw new RelayError('ボットにこのチャンネルで発言する権限がありません（BAN・フォロワー限定・サブスク限定などを確認してください）', { code: 'forbidden' });
    }
    if (res.status === 400 || res.status === 422) throw new RelayError(`Twitch がメッセージを受け付けませんでした (HTTP ${res.status})`, { code: 'invalid' });
    throw new RelayError(`Twitch への送信に失敗しました (HTTP ${res.status})`, { code: 'http', requeue: res.status >= 500, retryAfterMs: res.status >= 500 ? 10000 : 0 });
  }

  /** トークンを無効化（失敗しても切断は続行） */
  async revokeAuth(auth) {
    const cred = this.credentials();
    if (!auth || !auth.accessToken || !cred) return;
    try {
      await this.fetch(`${AUTH_BASE}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: cred.clientId, token: auth.accessToken }).toString(),
      });
    } catch {
      /* ignore */
    }
  }

  close() {
    super.close();
    clearInterval(this.validateTimer);
    clearTimeout(this.firstValidate);
  }
}

module.exports = { TwitchRelay, parseTwitchLogin };
