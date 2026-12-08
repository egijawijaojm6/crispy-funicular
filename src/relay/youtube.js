'use strict';

const { BaseRelay, RelayError } = require('./base');
const { dateKey } = require('../util');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API = 'https://www.googleapis.com/youtube/v3';
const SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
// YouTube Data API のクォータ（1日あたり・太平洋時間の0時にリセット）
const COST = { insert: 20, list: 1 };
const QUOTA_TZ = 'America/Los_Angeles';

/** 動画URL・ライブURL・動画ID から動画IDを取り出す */
function parseVideoId(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1];
  else if (host === 'youtube.com') {
    if (u.searchParams.get('v')) id = u.searchParams.get('v');
    else {
      const m = u.pathname.match(/^\/(?:live|embed|shorts|v)\/([A-Za-z0-9_-]{11})/);
      if (m) id = m[1];
    }
  } else if (host === 'studio.youtube.com') {
    const m = u.pathname.match(/^\/video\/([A-Za-z0-9_-]{11})/);
    if (m) id = m[1];
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

/**
 * YouTube Live のチャットへ投稿する。
 * - Google アカウント（配信者本人のチャンネル、またはモデレーターにしたボット用チャンネル）で認可
 * - 1回の投稿で 20 ユニット消費。既定のクォータは 1 日 10,000（= 約500件）
 * - チャットは 200 文字まで・URL 不可
 */
class YouTubeRelay extends BaseRelay {
  constructor(opts) {
    super({ ...opts, name: 'youtube', label: 'YouTube', minIntervalMs: 3000, maxLength: 200 });
    const q = Number(this.env.YOUTUBE_DAILY_QUOTA);
    this.dailyQuota = Number.isInteger(q) && q > 0 ? q : 10000;
  }

  envCredentials() {
    const id = this.env.GOOGLE_CLIENT_ID;
    const secret = this.env.GOOGLE_CLIENT_SECRET;
    return id && secret ? { clientId: id, clientSecret: secret } : null;
  }

  isReady() {
    const d = this.data;
    return Boolean(this.credentials() && d.auth && d.auth.refreshToken && !d.auth.needsReauth && d.target && d.target.liveChatId && !d.target.ended);
  }

  quota() {
    const today = dateKey(QUOTA_TZ);
    const q = this.data.quota;
    return q && q.date === today ? { date: today, used: q.used } : { date: today, used: 0 };
  }

  useQuota(units) {
    const q = this.quota();
    this.save({ quota: { date: q.date, used: q.used + units } });
  }

  status() {
    const t = this.data.target;
    return {
      ...this.baseStatus(),
      target: t ? { videoId: t.videoId, title: t.title, ended: Boolean(t.ended) } : null,
      quota: { ...this.quota(), limit: this.dailyQuota, perMessage: COST.insert },
    };
  }

  authorizeUrl(redirectUri, state) {
    const cred = this.credentials();
    if (!cred) throw new RelayError('先に Client ID と Client Secret を設定してください');
    const p = new URLSearchParams({
      client_id: cred.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPE,
      access_type: 'offline', // リフレッシュトークンをもらう
      prompt: 'consent select_account', // 毎回リフレッシュトークンを出させ、アカウントも選べるように
      include_granted_scopes: 'true',
      state,
    });
    return `${AUTH_URL}?${p}`;
  }

  async tokenRequest(params) {
    const cred = this.credentials();
    if (!cred) throw new RelayError('Client ID と Client Secret が設定されていません');
    const res = await this.fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cred.clientId, client_secret: cred.clientSecret, ...params }).toString(),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* ignore */
    }
    if (!res.ok || !json || !json.access_token) {
      const err = (json && (json.error_description || json.error)) || `HTTP ${res.status}`;
      const reauth = params.grant_type === 'refresh_token' && json && json.error === 'invalid_grant';
      throw new RelayError(
        reauth
          ? 'YouTube の接続が切れました。もう一度アカウントを接続してください（Google Cloud の OAuth 同意画面が「テスト」のままだと 7 日で切れます）'
          : `Google のトークン取得に失敗しました: ${err}`,
        { code: reauth ? 'reauth' : 'token', reauth },
      );
    }
    return json;
  }

  async exchangeCode(code, redirectUri) {
    if (typeof code !== 'string' || !code) throw new RelayError('認可コードがありません');
    const tok = await this.tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
    const scopes = String(tok.scope || '').split(/\s+/);
    if (!scopes.includes(SCOPE)) throw new RelayError('YouTube の管理権限が許可されませんでした。確認画面ですべての項目にチェックを入れてください');
    if (!tok.refresh_token) throw new RelayError('リフレッシュトークンを取得できませんでした。もう一度接続してください');
    this.replaceAuth({
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: Date.now() + (Number(tok.expires_in) || 3600) * 1000,
      refreshExpiresAt: tok.refresh_token_expires_in ? Date.now() + Number(tok.refresh_token_expires_in) * 1000 : null,
      account: null,
      needsReauth: false,
    });
    // 接続したチャンネル名を取得（表示用）
    try {
      const res = await this.api('GET', '/channels', { part: 'snippet', mine: 'true' }, null, COST.list);
      if (res.ok) {
        const json = await res.json();
        const ch = json.items && json.items[0];
        if (ch) this.saveAuth({ account: { id: ch.id, name: ch.snippet && ch.snippet.title } });
      }
    } catch {
      /* 表示用なので失敗しても続行 */
    }
    this.lastError = null;
  }

  async refresh() {
    const auth = this.data.auth;
    if (!auth || !auth.refreshToken) throw new RelayError('YouTube アカウントが接続されていません', { code: 'reauth', reauth: true });
    const gen = this.authGen;
    const tok = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: auth.refreshToken });
    // 待っている間に「接続を解除」されていたら保存しない
    await this.ensureSameConnection(gen, { accessToken: tok.access_token, refreshToken: tok.refresh_token });
    this.saveAuth({
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token || auth.refreshToken,
      expiresAt: Date.now() + (Number(tok.expires_in) || 3600) * 1000,
      needsReauth: false,
    });
    return tok.access_token;
  }

  async accessToken() {
    const auth = this.data.auth;
    if (!auth || !auth.refreshToken) throw new RelayError('YouTube アカウントが接続されていません', { code: 'reauth', reauth: true });
    if (auth.needsReauth) throw new RelayError('YouTube アカウントを接続し直してください', { code: 'reauth', reauth: true });
    if (!auth.accessToken || !auth.expiresAt || auth.expiresAt - Date.now() < 60 * 1000) return this.refresh();
    return auth.accessToken;
  }

  async api(method, path, query, body, cost, retried = false) {
    const token = await this.accessToken();
    const qs = new URLSearchParams(query).toString();
    const res = await this.fetch(`${API}${path}?${qs}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    // トークン切れ（401）は更新して送り直し、送り直した分だけ数える
    if (res.status === 401 && !retried) {
      await this.refresh();
      return this.api(method, path, query, body, cost, true);
    }
    // クォータは Google から応答があったリクエストだけ数える（エラー応答でも消費される。接続できなかったものは数えない）
    this.useQuota(cost);
    return res;
  }

  static async errorReason(res) {
    try {
      const json = await res.json();
      const e = json && json.error;
      const reason = e && Array.isArray(e.errors) && e.errors[0] ? e.errors[0].reason : '';
      return { reason: reason || '', message: (e && e.message) || '' };
    } catch {
      return { reason: '', message: '' };
    }
  }

  /** 動画URL/IDから、そのライブのチャットIDを取得して転送先に設定 */
  async setTarget({ video }) {
    const videoId = parseVideoId(video);
    if (!videoId) throw new RelayError('配信のURLか動画IDを入力してください（例: https://www.youtube.com/live/xxxxxxxxxxx）');
    if (!this.data.auth || !this.data.auth.refreshToken) throw new RelayError('先に Google アカウントを接続してください');
    const res = await this.api('GET', '/videos', { part: 'liveStreamingDetails,snippet', id: videoId }, null, COST.list);
    if (!res.ok) {
      const { reason, message } = await YouTubeRelay.errorReason(res);
      throw new RelayError(`動画情報を取得できませんでした (${reason || res.status}${message ? `: ${message}` : ''})`);
    }
    const json = await res.json();
    const item = json.items && json.items[0];
    if (!item) throw new RelayError('動画が見つかりません（限定公開・非公開の場合は配信したアカウントで接続してください）');
    const chatId = item.liveStreamingDetails && item.liveStreamingDetails.activeLiveChatId;
    if (!chatId) throw new RelayError('この動画は今ライブ配信中ではないか、チャットがオフになっています（配信の開始後にもう一度設定してください）');
    const target = { videoId, liveChatId: chatId, title: (item.snippet && item.snippet.title) || '', ended: false };
    this.save({ target });
    this.lastError = null;
    return { target: { videoId, title: target.title } };
  }

  /** 接続したアカウント自身の配信中のライブを探す */
  async detectTarget() {
    if (!this.data.auth || !this.data.auth.refreshToken) throw new RelayError('先に Google アカウントを接続してください');
    const res = await this.api('GET', '/liveBroadcasts', { part: 'snippet', broadcastStatus: 'active', broadcastType: 'all', maxResults: '5' }, null, COST.list);
    if (!res.ok) {
      const { reason, message } = await YouTubeRelay.errorReason(res);
      throw new RelayError(`配信を検索できませんでした (${reason || res.status}${message ? `: ${message}` : ''})`);
    }
    const json = await res.json();
    const item = (json.items || []).find((i) => i.snippet && i.snippet.liveChatId);
    if (!item) throw new RelayError('接続したアカウントで配信中のライブが見つかりません（ボット用アカウントの場合は配信URLを入力してください）');
    const target = { videoId: item.id, liveChatId: item.snippet.liveChatId, title: item.snippet.title || '', ended: false };
    this.save({ target });
    this.lastError = null;
    return { target: { videoId: target.videoId, title: target.title } };
  }

  async send(text) {
    const q = this.quota();
    if (q.used + COST.insert > this.dailyQuota) {
      throw new RelayError(`YouTube API の 1 日の上限（${this.dailyQuota} ユニット）に達しました。日本時間の 16〜17 時ごろにリセットされます`, { code: 'quota' });
    }
    const target = this.data.target;
    const res = await this.api(
      'POST',
      '/liveChat/messages',
      { part: 'snippet' },
      { snippet: { liveChatId: target.liveChatId, type: 'textMessageEvent', textMessageDetails: { messageText: text } } },
      COST.insert,
    );
    if (res.ok) return;
    const { reason, message } = await YouTubeRelay.errorReason(res);
    switch (reason) {
      case 'liveChatEnded':
      case 'liveChatNotFound':
        this.save({ target: { ...target, ended: true } });
        throw new RelayError('ライブ配信のチャットが終了しました。次の配信では転送先を設定し直してください', { code: reason });
      case 'liveChatDisabled':
        throw new RelayError('この配信はチャットがオフになっています', { code: reason });
      case 'forbidden':
        throw new RelayError('このアカウントにはチャットに書き込む権限がありません（BAN・メンバー限定チャットなどを確認してください）', { code: reason });
      case 'messageTextInvalid':
        throw new RelayError('YouTube がメッセージの内容を受け付けませんでした', { code: reason });
      case 'rateLimitExceeded':
      case 'userRateLimitExceeded':
        throw new RelayError('YouTube の送信間隔の制限に達したため、少し待って再送します', { code: reason, requeue: true, retryAfterMs: 15000 });
      case 'quotaExceeded':
        this.save({ quota: { date: q.date, used: this.dailyQuota } });
        throw new RelayError('YouTube API の 1 日の上限に達しました', { code: reason });
      default:
        if (res.status === 401) throw new RelayError('YouTube の認証に失敗しました。アカウントを接続し直してください', { code: 'reauth', reauth: true });
        throw new RelayError(`YouTube への送信に失敗しました (${reason || `HTTP ${res.status}`}${message ? `: ${message}` : ''})`, {
          code: reason || 'http',
          requeue: res.status >= 500,
          retryAfterMs: res.status >= 500 ? 10000 : 0,
        });
    }
  }

  /** トークンを無効化（失敗しても切断は続行） */
  async revokeAuth(auth) {
    const token = auth && (auth.refreshToken || auth.accessToken);
    if (!token) return;
    try {
      await this.fetch(REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
      });
    } catch {
      /* ignore */
    }
  }
}

module.exports = { YouTubeRelay, parseVideoId };
