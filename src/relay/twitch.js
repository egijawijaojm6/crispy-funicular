'use strict';

const { BaseRelay, RelayError } = require('./base');

const AUTH_BASE = 'https://id.twitch.tv/oauth2';
const HELIX = 'https://api.twitch.tv/helix';
const SCOPE = 'user:write:chat';
const VALIDATE_INTERVAL_MS = 60 * 60 * 1000; // Twitch の規約で 1 時間ごとの検証が必要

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
    this.save({
      auth: {
        accessToken: tok.access_token,
        refreshToken: tok.refresh_token,
        expiresAt: Date.now() + (Number(v.expires_in) || 0) * 1000,
        account: { id: String(v.user_id), login: v.login },
        needsReauth: false,
        validatedAt: Date.now(),
      },
    });
    this.lastError = null;
  }

  async refresh() {
    const auth = this.data.auth;
    if (!auth || !auth.refreshToken) throw new RelayError('Twitch アカウントが接続されていません', { code: 'reauth', reauth: true });
    const tok = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: auth.refreshToken });
    // リフレッシュトークンは変わることがあるので必ず保存し直す
    const v = await this.validate(tok.access_token);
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
    try {
      const v = await this.validate(auth.accessToken);
      if (v) this.saveAuth({ expiresAt: Date.now() + (Number(v.expires_in) || 0) * 1000, validatedAt: Date.now() });
      else await this.refresh();
    } catch (err) {
      if (err.reauth) {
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
    let login = channel.trim();
    const m = login.match(/twitch\.tv\/([A-Za-z0-9_]+)/i);
    if (m) login = m[1];
    login = login.replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{3,25}$/.test(login)) throw new RelayError('チャンネル名の形式が正しくありません（英数字と _ の 3〜25 文字）');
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

  async disconnect() {
    const auth = this.data.auth;
    const cred = this.credentials();
    if (auth && auth.accessToken && cred) {
      // トークンを無効化（失敗しても切断は続行）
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
    await super.disconnect();
  }

  close() {
    super.close();
    clearInterval(this.validateTimer);
    clearTimeout(this.firstValidate);
  }
}

module.exports = { TwitchRelay };
