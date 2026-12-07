'use strict';

const { TwitchRelay } = require('./twitch');
const { YouTubeRelay } = require('./youtube');
const { RelayError } = require('./base');
const { randomId } = require('../util');

const STATE_TTL_MS = 10 * 60 * 1000;

function parseOrigin(value) {
  if (typeof value !== 'string' || value.length > 300) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

/**
 * Twitch / YouTube のチャット転送をまとめて管理する。
 * app.js から呼ばれるインターフェース:
 *   status() / onPublished(msg) / handleGet(...) / handlePost(...) / close()
 */
function createRelays({ store, logger, onStatusChange, fetchImpl = globalThis.fetch, env = process.env }) {
  let statusTimer = null;
  // 送信のたびに管理画面へ通知すると多すぎるので少しまとめる
  const notify = () => {
    if (statusTimer) return;
    statusTimer = setTimeout(() => {
      statusTimer = null;
      onStatusChange();
    }, 300);
    statusTimer.unref?.();
  };
  const opts = { store, logger, fetchImpl, env, onStatusChange: notify };
  const relays = { twitch: new TwitchRelay(opts), youtube: new YouTubeRelay(opts) };
  const pendingStates = new Map(); // state → { name, redirectUri, at }

  function prunePending(now = Date.now()) {
    for (const [k, v] of pendingStates) if (now - v.at > STATE_TTL_MS) pendingStates.delete(k);
  }

  async function handleGet(req, res, pathname, query, { isAdmin }) {
    const m = pathname.match(/^\/api\/relay\/(twitch|youtube)\/(start|callback)$/);
    if (!m) return false;
    const [, name, step] = m;
    const relay = relays[name];

    if (step === 'start') {
      if (!isAdmin) {
        redirect(res, '/admin');
        return true;
      }
      const base = parseOrigin(query.get('base'));
      if (!base) {
        relay.lastError = { message: '接続元のURLが不正です', code: 'bad_base', at: Date.now() };
        redirect(res, `/admin?relay=${name}&result=error`);
        return true;
      }
      let url;
      const state = randomId(24);
      const redirectUri = `${base}/api/relay/${name}/callback`;
      try {
        url = relay.authorizeUrl(redirectUri, state);
      } catch (err) {
        relay.lastError = { message: err.message, code: err.code, at: Date.now() };
        redirect(res, `/admin?relay=${name}&result=error`);
        return true;
      }
      prunePending();
      if (pendingStates.size > 50) pendingStates.delete(pendingStates.keys().next().value);
      pendingStates.set(state, { name, redirectUri, at: Date.now() });
      redirect(res, url);
      return true;
    }

    // callback: Twitch / Google から戻ってくる。state で正当性を確認する
    const state = query.get('state') || '';
    const pending = pendingStates.get(state);
    pendingStates.delete(state);
    const back = (result) => redirect(res, `/admin?relay=${name}&result=${result}`);
    if (!pending || pending.name !== name || Date.now() - pending.at > STATE_TTL_MS) {
      relay.lastError = { message: '接続の有効期限が切れたか、不正なリクエストです。管理画面からもう一度接続してください', code: 'bad_state', at: Date.now() };
      back('error');
      return true;
    }
    if (query.get('error')) {
      relay.lastError = { message: query.get('error') === 'access_denied' ? '接続がキャンセルされました' : `認可エラー: ${String(query.get('error')).slice(0, 100)}`, code: 'denied', at: Date.now() };
      back('error');
      return true;
    }
    try {
      await relay.exchangeCode(query.get('code'), pending.redirectUri);
      back('ok');
    } catch (err) {
      relay.lastError = { message: err.relayError ? err.message : `接続に失敗しました: ${err.message}`, code: err.code || 'error', at: Date.now() };
      if (!err.relayError) logger.error(`[relay:${name}]`, err);
      back('error');
    }
    onStatusChange();
    return true;
  }

  async function handlePost(pathname, body) {
    const m = pathname.match(/^\/api\/relay\/(twitch|youtube)\/(credentials|settings|target|detect|test|disconnect)$/);
    if (!m) return false;
    const [, name, op] = m;
    const relay = relays[name];
    let result = {};
    switch (op) {
      case 'credentials':
        relay.setCredentials(body);
        break;
      case 'settings':
        relay.updateSettings(body);
        break;
      case 'target':
        result = await relay.setTarget(body);
        break;
      case 'detect':
        if (!relay.detectTarget) throw new RelayError('この操作はできません');
        result = await relay.detectTarget();
        break;
      case 'test': {
        if (!relay.isReady()) throw new RelayError('アカウントの接続と転送先の設定を先に済ませてください');
        await relay.send(relay.formatMessage('接続テストです（匿名チャットの転送が届いています）'));
        relay.stats.sent++;
        relay.lastError = null;
        break;
      }
      case 'disconnect':
        await relay.disconnect();
        break;
      default:
        return false;
    }
    onStatusChange();
    return result;
  }

  return {
    status() {
      return { twitch: relays.twitch.status(), youtube: relays.youtube.status() };
    },
    onPublished(msg) {
      for (const r of Object.values(relays)) r.enqueue(msg);
    },
    handleGet,
    handlePost,
    async close() {
      clearTimeout(statusTimer);
      for (const r of Object.values(relays)) r.close();
    },
    _relays: relays,
    _pendingStates: pendingStates,
  };
}

module.exports = { createRelays, RelayError };
