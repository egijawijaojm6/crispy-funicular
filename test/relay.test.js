'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, request, login, asViewer } = require('./helpers');
const { createRelays } = require('../src/relay');
const { parseVideoId } = require('../src/relay/youtube');
const { parseTwitchLogin } = require('../src/relay/twitch');
const { truncateUnits } = require('../src/relay/base');

/** ルート表で応答する偽の fetch。routes は途中で書き換えて振る舞いを変えられる */
function mockFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const key = `${method} ${u.origin}${u.pathname}`;
    const call = { key, url: u, method, headers: init.headers || {}, body: init.body };
    calls.push(call);
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ error: `no mock for ${key}` }), { status: 599 });
    const r = await handler(call);
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status || 200, headers: r.headers || {} });
  };
  fn.calls = calls;
  fn.callsTo = (key) => calls.filter((c) => c.key === key);
  return fn;
}

async function waitFor(cond, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

async function setup(t, routes, env = {}, overrides = {}) {
  const fetchImpl = mockFetch(routes);
  const ctx = await startApp(overrides, { createRelays: (c) => createRelays({ ...c, fetchImpl, env }) });
  t.after(() => ctx.app.close());
  const cookie = await login(ctx.base);
  // テストを速くするため送信間隔をなくす
  for (const r of Object.values(ctx.app.relays._relays)) r.minIntervalMs = 0;
  const relayPost = (name, op, json, headers = { Cookie: cookie }) => request(ctx.base, 'POST', `/api/relay/${name}/${op}`, { headers, json });
  return { ...ctx, cookie, fetchImpl, relayPost };
}

/** 送信キューを止めておく（送信待ちの間に起きることをテストするため） */
function hold(relay) {
  relay.pausedUntil = Date.now() + 60000;
}

/** hold() や再送待ちの一時停止を解いてすぐ送らせる */
function release(relay) {
  relay.pausedUntil = 0;
  clearTimeout(relay.timer);
  relay.timer = null;
  relay.kick();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isRefresh = (c) => new URLSearchParams(c.body).get('grant_type') === 'refresh_token';

async function oauth(ctx, name) {
  const start = await request(ctx.base, 'GET', `/api/relay/${name}/start?base=${encodeURIComponent(ctx.base)}`, { headers: { Cookie: ctx.cookie } });
  assert.equal(start.status, 302, start.text);
  const loc = new URL(start.headers.location);
  const state = loc.searchParams.get('state');
  const cb = await request(ctx.base, 'GET', `/api/relay/${name}/callback?code=the-code&state=${state}`);
  return { loc, state, cb };
}

const TW = {
  token: 'POST https://id.twitch.tv/oauth2/token',
  validate: 'GET https://id.twitch.tv/oauth2/validate',
  revoke: 'POST https://id.twitch.tv/oauth2/revoke',
  users: 'GET https://api.twitch.tv/helix/users',
  chat: 'POST https://api.twitch.tv/helix/chat/messages',
};

function twitchRoutes() {
  let n = 0;
  return {
    [TW.token]: (c) => {
      const p = new URLSearchParams(c.body);
      n++;
      if (p.get('grant_type') === 'authorization_code') return { body: { access_token: `at${n}`, refresh_token: 'rt1', expires_in: 14000, scope: ['user:write:chat'], token_type: 'bearer' } };
      if (p.get('grant_type') === 'refresh_token') return { body: { access_token: `at${n}`, refresh_token: `rt${n}`, scope: ['user:write:chat'], token_type: 'bearer' } };
      return { status: 400, body: { message: 'bad' } };
    },
    [TW.validate]: () => ({ body: { client_id: 'clientid123', login: 'mybot', user_id: '999', scopes: ['user:write:chat'], expires_in: 14000 } }),
    [TW.revoke]: () => ({ status: 200 }),
    [TW.users]: (c) => (c.url.searchParams.get('login') === 'streamer_a' ? { body: { data: [{ id: '123', login: 'streamer_a', display_name: 'Streamer_A' }] } } : { body: { data: [] } }),
    [TW.chat]: () => ({ body: { data: [{ message_id: 'm1', is_sent: true, drop_reason: null }] } }),
  };
}

/** 接続済み・転送先設定済み・転送オンの Twitch */
async function twitchReady(t, routes = twitchRoutes()) {
  const ctx = await setup(t, routes);
  await ctx.relayPost('twitch', 'credentials', { clientId: 'clientid123', clientSecret: 'secretsecret123' });
  await oauth(ctx, 'twitch');
  assert.equal((await ctx.relayPost('twitch', 'target', { channel: 'streamer_a' })).status, 200);
  await ctx.relayPost('twitch', 'settings', { enabled: true });
  await request(ctx.base, 'POST', '/api/admin/settings', { headers: { Cookie: ctx.cookie }, json: { settings: { slowMode: 0 } } });
  const relay = ctx.app.relays._relays.twitch;
  clearTimeout(relay.firstValidate); // 起動 2 秒後のトークン検証がテストの途中で割り込まないように
  return { ...ctx, routes, relay };
}

test('Twitch: credentials → OAuth → target → relay approved messages', async (t) => {
  const routes = twitchRoutes();
  const ctx = await setup(t, routes);
  const { relayPost, fetchImpl, base, cookie } = ctx;

  // 管理者でなければ操作できない
  assert.equal((await relayPost('twitch', 'settings', { enabled: true }, {})).status, 401);
  const anonStart = await request(base, 'GET', `/api/relay/twitch/start?base=${encodeURIComponent(base)}`);
  assert.equal(anonStart.status, 302);
  assert.equal(anonStart.headers.location, '/admin');

  // 認証情報が未設定だと接続できない
  const noCred = await request(base, 'GET', `/api/relay/twitch/start?base=${encodeURIComponent(base)}`, { headers: { Cookie: cookie } });
  assert.equal(noCred.headers.location, '/admin?relay=twitch&result=error');

  assert.equal((await relayPost('twitch', 'credentials', { clientId: 'bad id', clientSecret: 'x' })).status, 400);
  assert.equal((await relayPost('twitch', 'credentials', { clientId: 'clientid123', clientSecret: 'secretsecret123' })).status, 200);

  const { loc, state, cb } = await oauth(ctx, 'twitch');
  assert.equal(loc.origin + loc.pathname, 'https://id.twitch.tv/oauth2/authorize');
  assert.equal(loc.searchParams.get('client_id'), 'clientid123');
  assert.equal(loc.searchParams.get('redirect_uri'), `${base}/api/relay/twitch/callback`);
  assert.equal(loc.searchParams.get('response_type'), 'code');
  assert.equal(loc.searchParams.get('scope'), 'user:write:chat');
  assert.equal(loc.searchParams.get('force_verify'), 'true');
  assert.ok(state.length >= 30);
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.location, '/admin?relay=twitch&result=ok');
  const tokenCall = fetchImpl.callsTo(TW.token)[0];
  const tp = new URLSearchParams(tokenCall.body);
  assert.equal(tp.get('grant_type'), 'authorization_code');
  assert.equal(tp.get('code'), 'the-code');
  assert.equal(tp.get('redirect_uri'), `${base}/api/relay/twitch/callback`);
  assert.equal(tp.get('client_secret'), 'secretsecret123');
  assert.equal(fetchImpl.callsTo(TW.validate)[0].headers.Authorization, 'OAuth at1');

  // state は使い回せない
  const replay = await request(base, 'GET', `/api/relay/twitch/callback?code=x&state=${state}`);
  assert.equal(replay.headers.location, '/admin?relay=twitch&result=error');

  // 転送先
  const bad = await relayPost('twitch', 'target', { channel: 'no such channel!' });
  assert.equal(bad.status, 400);
  const missing = await relayPost('twitch', 'target', { channel: 'nobody_here' });
  assert.equal(missing.status, 400);
  assert.match(missing.json.message, /見つかりません/);
  const target = await relayPost('twitch', 'target', { channel: 'https://www.twitch.tv/Streamer_A' });
  assert.equal(target.status, 200, target.text);
  assert.equal(target.json.relays.twitch.target.login, 'streamer_a');

  // 先頭文字の検証
  assert.equal((await relayPost('twitch', 'settings', { prefix: '/me' })).status, 400);
  assert.equal((await relayPost('twitch', 'settings', { prefix: '' })).status, 400);
  assert.equal((await relayPost('twitch', 'settings', { prefix: '【匿名】' })).status, 200);
  const en = await relayPost('twitch', 'settings', { enabled: true });
  assert.equal(en.json.relays.twitch.ready, true);
  assert.equal(en.json.relays.twitch.enabled, true);

  // 承認されたメッセージだけが転送される
  await request(base, 'POST', '/api/admin/settings', { headers: { Cookie: cookie }, json: { settings: { slowMode: 0, blockUrls: false, ngWords: ['NG'] } } });
  await request(base, 'POST', '/api/post', { headers: asViewer('10.20.0.1'), json: { text: 'こんにちは' } });
  await waitFor(() => fetchImpl.callsTo(TW.chat).length === 1);
  const chat = fetchImpl.callsTo(TW.chat)[0];
  assert.deepEqual(JSON.parse(chat.body), { broadcaster_id: '123', sender_id: '999', message: '【匿名】 こんにちは' });
  assert.equal(chat.headers.Authorization, 'Bearer at1');
  assert.equal(chat.headers['Client-Id'], 'clientid123');

  const held = await request(base, 'POST', '/api/post', { headers: asViewer('10.20.0.2'), json: { text: 'NGです' } });
  await request(base, 'POST', '/api/post', { headers: asViewer('10.20.0.3'), json: { text: 'example.com 見て' } });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fetchImpl.callsTo(TW.chat).length, 1, 'pending and URL messages are not relayed');
  await request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json: { type: 'approve', id: held.json.id } });
  await waitFor(() => fetchImpl.callsTo(TW.chat).length === 2);

  // 非表示 → 再表示しても二重には転送しない
  await request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json: { type: 'hide', id: held.json.id } });
  await request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json: { type: 'approve', id: held.json.id } });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fetchImpl.callsTo(TW.chat).length, 2, 're-approved message is not relayed twice');

  // Twitch が表示しなかった（AutoMod など）
  routes[TW.chat] = () => ({ body: { data: [{ message_id: '', is_sent: false, drop_reason: { code: 'automod_held', message: 'Your message is being checked by mods' } }] } });
  await request(base, 'POST', '/api/post', { headers: asViewer('10.20.0.4'), json: { text: 'dropped' } });
  await waitFor(() => ctx.app.relays._relays.twitch.stats.failed === 1);
  assert.equal(ctx.app.relays._relays.twitch.lastError.code, 'automod_held');

  // トークン切れ（401）→ リフレッシュして再送
  let first = true;
  routes[TW.chat] = (c) => {
    if (first) {
      first = false;
      return { status: 401, body: { message: 'invalid token' } };
    }
    return { body: { data: [{ message_id: 'm2', is_sent: true, drop_reason: null, auth: c.headers.Authorization }] } };
  };
  const before = fetchImpl.callsTo(TW.chat).length;
  await request(base, 'POST', '/api/post', { headers: asViewer('10.20.0.5'), json: { text: 'after refresh' } });
  await waitFor(() => fetchImpl.callsTo(TW.chat).length === before + 2);
  const refreshCall = fetchImpl.callsTo(TW.token).find((c) => new URLSearchParams(c.body).get('grant_type') === 'refresh_token');
  assert.equal(new URLSearchParams(refreshCall.body).get('refresh_token'), 'rt1');
  const retry = fetchImpl.callsTo(TW.chat).at(-1);
  assert.notEqual(retry.headers.Authorization, 'Bearer at1');
  assert.equal(ctx.app.store.getRelay('twitch').auth.refreshToken.startsWith('rt'), true);
  assert.notEqual(ctx.app.store.getRelay('twitch').auth.refreshToken, 'rt1', 'rotated refresh token is saved');

  // 429 は待ってから再送
  let limited = true;
  routes[TW.chat] = () => {
    if (limited) {
      limited = false;
      return { status: 429, headers: { 'Ratelimit-Reset': String(Math.floor(Date.now() / 1000)) } };
    }
    return { body: { data: [{ message_id: 'm3', is_sent: true, drop_reason: null }] } };
  };
  const before429 = fetchImpl.callsTo(TW.chat).length;
  await request(base, 'POST', '/api/post', { headers: asViewer('10.20.0.6'), json: { text: 'rate limited' } });
  await waitFor(() => fetchImpl.callsTo(TW.chat).length === before429 + 2, 4000);
  assert.equal(JSON.parse(fetchImpl.callsTo(TW.chat).at(-1).body).message, '【匿名】 rate limited');

  // 管理画面に秘密情報を出さない
  const poll = await request(base, 'GET', '/api/admin/poll', { headers: { Cookie: cookie } });
  const text = JSON.stringify(poll.json);
  for (const secret of ['secretsecret123', 'rt1', '"at1"', 'accessToken', 'refreshToken']) assert.equal(text.includes(secret), false, secret);
  assert.equal(poll.json.relays.twitch.account.login, 'mybot');
  // 公開側にも出ない
  const pub = await request(base, 'GET', '/api/poll');
  assert.equal(pub.json.relays, undefined);

  // テスト送信
  routes[TW.chat] = () => ({ body: { data: [{ message_id: 'm4', is_sent: true, drop_reason: null }] } });
  const testSend = await relayPost('twitch', 'test', {});
  assert.equal(testSend.status, 200, testSend.text);
  assert.match(JSON.parse(fetchImpl.callsTo(TW.chat).at(-1).body).message, /接続テスト/);

  // 切断
  const dc = await relayPost('twitch', 'disconnect', {});
  assert.equal(dc.json.relays.twitch.connected, false);
  assert.equal(dc.json.relays.twitch.enabled, false);
  assert.equal(fetchImpl.callsTo(TW.revoke).length, 1);
});

test('Twitch: refresh failure marks the connection as needing re-auth', async (t) => {
  const routes = twitchRoutes();
  const ctx = await setup(t, routes);
  await ctx.relayPost('twitch', 'credentials', { clientId: 'clientid123', clientSecret: 'secretsecret123' });
  await oauth(ctx, 'twitch');
  await ctx.relayPost('twitch', 'target', { channel: 'streamer_a' });
  await ctx.relayPost('twitch', 'settings', { enabled: true });
  routes[TW.chat] = () => ({ status: 401, body: { message: 'invalid' } });
  routes[TW.token] = () => ({ status: 400, body: { status: 400, message: 'Invalid refresh token' } });
  await request(ctx.base, 'POST', '/api/post', { headers: asViewer('10.21.0.1'), json: { text: 'hello' } });
  await waitFor(() => ctx.app.store.getRelay('twitch').auth.needsReauth === true);
  const st = ctx.app.relays.status().twitch;
  assert.equal(st.needsReauth, true);
  assert.equal(st.ready, false);
  assert.match(st.lastError.message, /もう一度/);
});

test('Twitch: credentials from environment variables cannot be overwritten', async (t) => {
  const ctx = await setup(t, twitchRoutes(), { TWITCH_CLIENT_ID: 'envclient123', TWITCH_CLIENT_SECRET: 'envsecret12345' });
  const st = ctx.app.relays.status().twitch;
  assert.equal(st.credentials, 'env');
  assert.equal(st.clientId, 'envclient123');
  assert.equal((await ctx.relayPost('twitch', 'credentials', { clientId: 'other12345', clientSecret: 'other12345' })).status, 400);
  const { loc } = await oauth(ctx, 'twitch');
  assert.equal(loc.searchParams.get('client_id'), 'envclient123');
});

test('Relay: anything that looks like a link is never relayed', async (t) => {
  const { base, cookie, fetchImpl, relay, relayPost } = await twitchReady(t);
  // 表示側の URL ブロックを切っても（＝画面には出ても）、転送では除外する
  await request(base, 'POST', '/api/admin/settings', { headers: { Cookie: cookie }, json: { settings: { blockUrls: false } } });
  const links = ['free nitro: discord.gift/AbCdEf', 'login here steam-gifts.nl/claim', 'foo.nl', 'node.js 使ってる', 'see abc.defg', '192.168.1.1/a'];
  for (const [i, text] of links.entries()) {
    const r = await request(base, 'POST', '/api/post', { headers: asViewer(`10.24.0.${i + 1}`), json: { text } });
    assert.equal(r.json.status, 'approved', text);
  }
  await request(base, 'POST', '/api/post', { headers: asViewer('10.24.0.99'), json: { text: 'ふつうのメッセージ 3.14' } });
  await waitFor(() => fetchImpl.callsTo(TW.chat).length === 1);
  await sleep(100);
  assert.deepEqual(
    fetchImpl.callsTo(TW.chat).map((c) => JSON.parse(c.body).message),
    ['[匿名] ふつうのメッセージ 3.14'],
  );
  assert.equal(relay.stats.skipped, links.length);

  // 文字数で切り詰めた結果がリンクの形（abc.defg…）になるものも送らない
  relay.maxLength = 18;
  relay.enqueue({ id: 'x', text: 'see abc.defg1 ok' });
  assert.equal(relay.queue.length, 0);
  assert.equal(relay.stats.skipped, links.length + 1);

  // 先頭の文字にリンクに見えるものは使えない
  const bad = await relayPost('twitch', 'settings', { prefix: 'anon.bot' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.message, /URL/);
});

test('Relay: messages hidden or cleared while waiting to be sent are not relayed', async (t) => {
  const { base, cookie, fetchImpl, relay, routes } = await twitchReady(t);
  const action = (json) => request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json });
  const post = async (ip, text) => (await request(base, 'POST', '/api/post', { headers: asViewer(ip), json: { text } })).json.id;
  const chatCalls = () => fetchImpl.callsTo(TW.chat);
  await request(base, 'POST', '/api/admin/settings', { headers: { Cookie: cookie }, json: { settings: { mode: 'manual' } } });

  // まとめて承認 → 送信待ちの間に 1 件を非表示（BAN で消した場合も同じ）
  hold(relay);
  const ids = [await post('10.25.0.1', 'msg1'), await post('10.25.0.2', 'msg2'), await post('10.25.0.3', 'msg3')];
  await action({ type: 'approve', ids });
  assert.equal(relay.queue.length, 3);
  await action({ type: 'hide', id: ids[1] });
  release(relay);
  await waitFor(() => chatCalls().length === 2);
  await sleep(100);
  assert.deepEqual(
    chatCalls().map((c) => JSON.parse(c.body).message),
    ['[匿名] msg1', '[匿名] msg3'],
  );
  assert.equal(relay.stats.skipped, 1);

  // 再送待ちの間に非表示
  routes[TW.chat] = () => ({ status: 500 });
  const id4 = await post('10.25.0.4', 'msg4');
  await action({ type: 'approve', id: id4 });
  await waitFor(() => relay.lastError && relay.lastError.code === 'http');
  assert.equal(relay.queue.length, 1, 'requeued for a retry');
  routes[TW.chat] = twitchRoutes()[TW.chat];
  await action({ type: 'hide', id: id4 });
  release(relay);
  await waitFor(() => relay.queue.length === 0);
  await sleep(100);
  assert.equal(chatCalls().length, 3, 'only the first (failed) attempt was made');
  assert.equal(relay.stats.skipped, 2);

  // 送信待ちの間に全削除
  hold(relay);
  const more = [await post('10.25.0.5', 'msg5'), await post('10.25.0.6', 'msg6')];
  await action({ type: 'approve', ids: more });
  assert.equal(relay.queue.length, 2);
  await action({ type: 'clear' });
  release(relay);
  await waitFor(() => relay.queue.length === 0);
  await sleep(100);
  assert.equal(chatCalls().length, 3);
  assert.equal(relay.stats.skipped, 4);
  assert.equal(relay.stats.sent, 2);
});

test('Relay: a message dropped from the queue because it was hidden is relayed once when re-approved', async (t) => {
  const { base, cookie, fetchImpl, relay } = await twitchReady(t);
  const action = (json) => request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json });
  const sent = () => fetchImpl.callsTo(TW.chat).map((c) => JSON.parse(c.body).message);
  await request(base, 'POST', '/api/admin/settings', { headers: { Cookie: cookie }, json: { settings: { mode: 'manual' } } });
  const id = (await request(base, 'POST', '/api/post', { headers: asViewer('10.26.0.1'), json: { text: 'again' } })).json.id;

  // 承認 → 送信待ち（一時停止中）に非表示 → キューから捨てられる
  hold(relay);
  await action({ type: 'approve', id });
  assert.equal(relay.queue.length, 1);
  await action({ type: 'hide', id });
  release(relay);
  await waitFor(() => relay.queue.length === 0 && relay.stats.skipped === 1);
  await sleep(50);
  assert.deepEqual(sent(), []);

  // もう一度承認すると、今度は転送される（1 回だけ）
  await action({ type: 'approve', id });
  await waitFor(() => sent().length === 1);
  // さらに非表示 → 再表示しても二重には送らない
  await action({ type: 'hide', id });
  await action({ type: 'approve', id });
  await sleep(150);
  assert.deepEqual(sent(), ['[匿名] again']);
  assert.equal(relay.stats.sent, 1);

  // 送信待ちの間に非表示 → 再表示（キューから捨てられる前）でも 1 回だけ
  const id2 = (await request(base, 'POST', '/api/post', { headers: asViewer('10.26.0.2'), json: { text: 'quick toggle' } })).json.id;
  hold(relay);
  await action({ type: 'approve', id: id2 });
  await action({ type: 'hide', id: id2 });
  await action({ type: 'approve', id: id2 });
  assert.equal(relay.queue.length, 1, 'not queued twice');
  release(relay);
  await waitFor(() => sent().length === 2);
  await sleep(150);
  assert.deepEqual(sent(), ['[匿名] again', '[匿名] quick toggle']);
});

test('Relay: the set of handled message ids is bounded', async (t) => {
  const { relay } = await twitchReady(t);
  const { MAX_HANDLED } = require('../src/relay/base');
  hold(relay);
  relay.enqueue({ id: 'first', text: 'hello' });
  for (let i = 0; i < MAX_HANDLED + 10; i++) relay._markHandled(`id-${i}`);
  assert.equal(relay.handled.size, MAX_HANDLED);
  assert.equal(relay.handled.has('first'), false, 'oldest ids are evicted first');
  assert.equal(relay.handled.has(`id-${MAX_HANDLED + 9}`), true);
  relay.queue = [];
});

test('Twitch: disconnecting during a token refresh keeps it disconnected', async (t) => {
  const routes = twitchRoutes();
  const { base, fetchImpl, relay, relayPost, app } = await twitchReady(t, routes);
  relay.saveAuth({ expiresAt: Date.now() + 60000 }); // 次の送信でトークンを更新させる
  let open;
  const gate = new Promise((r) => (open = r));
  const token = routes[TW.token];
  routes[TW.token] = async (c) => {
    if (isRefresh(c)) await gate; // トークンの更新に時間がかかっている
    return token(c);
  };
  await request(base, 'POST', '/api/post', { headers: asViewer('10.26.0.1'), json: { text: 'hello' } });
  await waitFor(() => fetchImpl.callsTo(TW.token).some(isRefresh));

  const dc = await relayPost('twitch', 'disconnect', {});
  assert.equal(dc.json.relays.twitch.connected, false);
  assert.equal(dc.json.relays.twitch.enabled, false);
  assert.equal(new URLSearchParams(fetchImpl.callsTo(TW.revoke)[0].body).get('token'), 'at1');

  open();
  // 更新で取れたトークンは保存せずに無効化する
  await waitFor(() => fetchImpl.callsTo(TW.revoke).length === 2);
  await sleep(100);
  const fresh = new URLSearchParams(fetchImpl.callsTo(TW.revoke)[1].body).get('token');
  assert.notEqual(fresh, 'at1');
  assert.equal(app.store.getRelay('twitch').auth, null);
  const st = app.relays.status().twitch;
  assert.equal(st.connected, false);
  assert.equal(st.needsReauth, false);
  assert.equal(st.account, null);
  assert.equal(st.lastError, null);
  assert.equal(fetchImpl.callsTo(TW.chat).length, 0, 'nothing is posted after the disconnect');
  assert.equal(relay.stats.sent, 0);
  assert.equal(relay.queue.length, 0);
});

test('Twitch: target accepts popout chat / moderator / embed / player URLs', async (t) => {
  const ctx = await setup(t, twitchRoutes());
  await ctx.relayPost('twitch', 'credentials', { clientId: 'clientid123', clientSecret: 'secretsecret123' });
  await oauth(ctx, 'twitch');
  for (const channel of [
    'https://www.twitch.tv/popout/streamer_a/chat?popout=',
    'https://www.twitch.tv/moderator/streamer_a',
    'twitch.tv/embed/streamer_a/chat?parent=example.com',
    'https://player.twitch.tv/?channel=Streamer_A&parent=example.com',
  ]) {
    const r = await ctx.relayPost('twitch', 'target', { channel });
    assert.equal(r.status, 200, `${channel}: ${r.text}`);
    assert.equal(r.json.relays.twitch.target.login, 'streamer_a');
  }
  assert.deepEqual(new Set(ctx.fetchImpl.callsTo(TW.users).map((c) => c.url.searchParams.get('login'))), new Set(['streamer_a']));
  const dir = await ctx.relayPost('twitch', 'target', { channel: 'https://www.twitch.tv/directory/category/just-chatting' });
  assert.equal(dir.status, 400);
  assert.match(dir.json.message, /読み取れません/);
});

test('parseTwitchLogin', () => {
  for (const s of [
    'streamer_a',
    '@Streamer_A',
    ' streamer_a ',
    'https://www.twitch.tv/Streamer_A',
    'https://twitch.tv/streamer_a/',
    'twitch.tv/streamer_a?sr=a',
    'https://m.twitch.tv/streamer_a',
    'https://www.twitch.tv/streamer_a/videos',
    'https://www.twitch.tv/popout/streamer_a/chat?popout=',
    'https://www.twitch.tv/moderator/streamer_a',
    'https://www.twitch.tv/embed/streamer_a/chat?parent=example.com',
    'https://player.twitch.tv/?channel=streamer_a&parent=example.com',
    'https://dashboard.twitch.tv/u/streamer_a/stream-manager',
  ]) {
    assert.equal(parseTwitchLogin(s), 'streamer_a', s);
  }
  for (const s of [
    '',
    'no such channel!',
    'twitch.tv',
    'https://www.twitch.tv/popout',
    'https://www.twitch.tv/directory/category/just-chatting',
    'https://www.twitch.tv/videos/123456789',
    'https://www.twitch.tv/settings/profile',
    'https://clips.twitch.tv/SomeClipSlug',
    'https://dashboard.twitch.tv/stream-manager',
    'https://example.com/twitch.tv/streamer_a',
    'twitch.tv.example.com/streamer_a',
    null,
  ]) {
    assert.equal(parseTwitchLogin(s), null, String(s));
  }
});

const YT = {
  token: 'POST https://oauth2.googleapis.com/token',
  revoke: 'POST https://oauth2.googleapis.com/revoke',
  channels: 'GET https://www.googleapis.com/youtube/v3/channels',
  videos: 'GET https://www.googleapis.com/youtube/v3/videos',
  broadcasts: 'GET https://www.googleapis.com/youtube/v3/liveBroadcasts',
  insert: 'POST https://www.googleapis.com/youtube/v3/liveChat/messages',
};

function youtubeRoutes() {
  return {
    [YT.token]: (c) => {
      const p = new URLSearchParams(c.body);
      if (p.get('grant_type') === 'authorization_code') {
        return { body: { access_token: 'ya29.first', refresh_token: '1//refresh', expires_in: 3599, scope: 'https://www.googleapis.com/auth/youtube.force-ssl', token_type: 'Bearer' } };
      }
      return { body: { access_token: 'ya29.second', expires_in: 3599, scope: 'https://www.googleapis.com/auth/youtube.force-ssl', token_type: 'Bearer' } };
    },
    [YT.revoke]: () => ({ status: 200 }),
    [YT.channels]: () => ({ body: { items: [{ id: 'UC123', snippet: { title: 'マイチャンネル' } }] } }),
    [YT.videos]: (c) =>
      c.url.searchParams.get('id') === 'abcdefghijk'
        ? { body: { items: [{ id: 'abcdefghijk', snippet: { title: '雑談配信' }, liveStreamingDetails: { activeLiveChatId: 'chat-1' } }] } }
        : c.url.searchParams.get('id') === 'endedvideo1'
          ? { body: { items: [{ id: 'endedvideo1', snippet: { title: 'old' }, liveStreamingDetails: {} }] } }
          : { body: { items: [] } },
    [YT.broadcasts]: () => ({ body: { items: [{ id: 'livevideo11', snippet: { title: '今の配信', liveChatId: 'chat-live' } }] } }),
    [YT.insert]: () => ({ body: { id: 'msg1' } }),
  };
}

test('YouTube: OAuth → target from URL → relay with quota accounting', async (t) => {
  const routes = youtubeRoutes();
  const ctx = await setup(t, routes, { YOUTUBE_DAILY_QUOTA: '45' });
  const { relayPost, fetchImpl, base, cookie } = ctx;
  await relayPost('youtube', 'credentials', { clientId: '1234-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret123' });
  const { loc, cb } = await oauth(ctx, 'youtube');
  assert.equal(loc.origin + loc.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(loc.searchParams.get('scope'), 'https://www.googleapis.com/auth/youtube.force-ssl');
  assert.equal(loc.searchParams.get('access_type'), 'offline');
  assert.match(loc.searchParams.get('prompt'), /consent/);
  assert.equal(loc.searchParams.get('redirect_uri'), `${base}/api/relay/youtube/callback`);
  assert.equal(cb.headers.location, '/admin?relay=youtube&result=ok');
  let st = ctx.app.relays.status().youtube;
  assert.equal(st.account.name, 'マイチャンネル');
  assert.equal(st.quota.used, 1);

  assert.equal((await relayPost('youtube', 'target', { video: 'not a url' })).status, 400);
  const ended = await relayPost('youtube', 'target', { video: 'endedvideo1' });
  assert.equal(ended.status, 400);
  assert.match(ended.json.message, /ライブ配信中ではない/);
  const ok = await relayPost('youtube', 'target', { video: 'https://www.youtube.com/live/abcdefghijk?si=xyz' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.relays.youtube.target.title, '雑談配信');
  const det = await relayPost('youtube', 'detect', {});
  assert.equal(det.json.relays.youtube.target.videoId, 'livevideo11');
  await relayPost('youtube', 'target', { video: 'https://youtu.be/abcdefghijk' });
  await relayPost('youtube', 'settings', { enabled: true });

  await request(base, 'POST', '/api/admin/settings', { headers: { Cookie: cookie }, json: { settings: { slowMode: 0, maxLength: 500 } } });
  await request(base, 'POST', '/api/post', { headers: asViewer('10.22.0.1'), json: { text: 'あ'.repeat(300) } });
  await waitFor(() => fetchImpl.callsTo(YT.insert).length === 1);
  const ins = fetchImpl.callsTo(YT.insert)[0];
  assert.equal(ins.url.searchParams.get('part'), 'snippet');
  const bodyJson = JSON.parse(ins.body);
  assert.equal(bodyJson.snippet.liveChatId, 'chat-1');
  assert.equal(bodyJson.snippet.type, 'textMessageEvent');
  assert.ok(bodyJson.snippet.textMessageDetails.messageText.length <= 200, 'truncated to 200');
  assert.ok(bodyJson.snippet.textMessageDetails.messageText.startsWith('[匿名] '));
  assert.equal(ins.headers.Authorization, 'Bearer ya29.first');
  st = ctx.app.relays.status().youtube;
  // channels(1) + videos:終了済み(1) + videos:live URL(1) + liveBroadcasts(1) + videos:youtu.be(1) + insert(20)。URLとして解釈できない入力はAPIを呼ばない
  assert.equal(st.quota.used, 1 + 1 + 1 + 1 + 1 + 20);
});

test('YouTube: chat ended / quota exhausted / rate limited', async (t) => {
  const routes = youtubeRoutes();
  const ctx = await setup(t, routes, { YOUTUBE_DAILY_QUOTA: '43' });
  const { relayPost, fetchImpl, base, cookie } = ctx;
  await relayPost('youtube', 'credentials', { clientId: '1234-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret123' });
  await oauth(ctx, 'youtube'); // 1 unit
  await relayPost('youtube', 'target', { video: 'abcdefghijk' }); // 1 unit
  await relayPost('youtube', 'settings', { enabled: true });
  await request(base, 'POST', '/api/admin/settings', { headers: { Cookie: cookie }, json: { settings: { slowMode: 0 } } });
  const relay = ctx.app.relays._relays.youtube;

  // レート制限 → 待って再送
  let limited = true;
  routes[YT.insert] = () => {
    if (limited) {
      limited = false;
      return { status: 403, body: { error: { code: 403, message: 'too many', errors: [{ reason: 'rateLimitExceeded' }] } } };
    }
    return { body: { id: 'ok' } };
  };
  await request(base, 'POST', '/api/post', { headers: asViewer('10.23.0.1'), json: { text: 'first' } });
  await waitFor(() => fetchImpl.callsTo(YT.insert).length === 1);
  assert.equal(relay.lastError.code, 'rateLimitExceeded');
  assert.ok(relay.pausedUntil > Date.now());
  relay.pausedUntil = 0; // テストのため待ち時間を飛ばす
  clearTimeout(relay.timer);
  relay.timer = null;
  relay.kick();
  await waitFor(() => fetchImpl.callsTo(YT.insert).length === 2);
  assert.equal(relay.quota().used, 2 + 40);

  // クォータ上限（43）に達した
  await request(base, 'POST', '/api/post', { headers: asViewer('10.23.0.2'), json: { text: 'second' } });
  await waitFor(() => relay.lastError && relay.lastError.code === 'quota');
  assert.equal(fetchImpl.callsTo(YT.insert).length, 2, 'no API call once the quota would be exceeded');

  // 配信終了
  relay.save({ quota: { date: relay.quota().date, used: 0 } });
  routes[YT.insert] = () => ({ status: 403, body: { error: { code: 403, message: 'ended', errors: [{ reason: 'liveChatEnded' }] } } });
  await request(base, 'POST', '/api/post', { headers: asViewer('10.23.0.3'), json: { text: 'third' } });
  await waitFor(() => relay.lastError && relay.lastError.code === 'liveChatEnded');
  const st = ctx.app.relays.status().youtube;
  assert.equal(st.target.ended, true);
  assert.equal(st.ready, false);
});

test('YouTube: invalid_grant on refresh requires re-auth', async (t) => {
  const routes = youtubeRoutes();
  const ctx = await setup(t, routes);
  await ctx.relayPost('youtube', 'credentials', { clientId: '1234-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret123' });
  await oauth(ctx, 'youtube');
  ctx.app.relays._relays.youtube.saveAuth({ expiresAt: 0 }); // 期限切れにする
  routes[YT.token] = () => ({ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } });
  const r = await ctx.relayPost('youtube', 'target', { video: 'abcdefghijk' });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /7 日/);
});

/** 接続済み・転送先設定済み・転送オンの YouTube（ここまでで 2 ユニット使う） */
async function youtubeReady(t, routes = youtubeRoutes()) {
  const ctx = await setup(t, routes);
  await ctx.relayPost('youtube', 'credentials', { clientId: '1234-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret123' });
  await oauth(ctx, 'youtube');
  assert.equal((await ctx.relayPost('youtube', 'target', { video: 'abcdefghijk' })).status, 200);
  await ctx.relayPost('youtube', 'settings', { enabled: true });
  await request(ctx.base, 'POST', '/api/admin/settings', { headers: { Cookie: ctx.cookie }, json: { settings: { slowMode: 0 } } });
  return { ...ctx, routes, relay: ctx.app.relays._relays.youtube };
}

test('YouTube: quota is charged only for requests Google answered', async (t) => {
  const routes = youtubeRoutes();
  const { base, fetchImpl, relay } = await youtubeReady(t, routes);
  assert.equal(relay.quota().used, 2);

  // 接続できなかった（Google に届いていない）リクエストは数えない
  routes[YT.insert] = () => {
    throw new TypeError('fetch failed');
  };
  await request(base, 'POST', '/api/post', { headers: asViewer('10.27.0.1'), json: { text: 'hello' } });
  await waitFor(() => relay.lastError && relay.lastError.code === 'network');
  assert.equal(fetchImpl.callsTo(YT.insert).length, 1);
  assert.equal(relay.quota().used, 2);
  assert.equal(relay.queue.length, 1, 'requeued for a retry');

  // 401 → トークンを更新して送り直す。数えるのは送り直した 1 回分だけ
  let first = true;
  routes[YT.insert] = () => {
    if (first) {
      first = false;
      return { status: 401, body: { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } } };
    }
    return { body: { id: 'ok' } };
  };
  release(relay);
  await waitFor(() => relay.stats.sent === 1);
  assert.equal(fetchImpl.callsTo(YT.insert).length, 3);
  assert.equal(fetchImpl.callsTo(YT.insert).at(-1).headers.Authorization, 'Bearer ya29.second');
  assert.equal(relay.quota().used, 2 + 20);
});

test('YouTube: disconnecting during a token refresh keeps it disconnected', async (t) => {
  const routes = youtubeRoutes();
  const { base, fetchImpl, relay, relayPost, app } = await youtubeReady(t, routes);
  relay.saveAuth({ expiresAt: Date.now() + 30000 }); // 次の送信でトークンを更新させる
  let open;
  const gate = new Promise((r) => (open = r));
  const token = routes[YT.token];
  routes[YT.token] = async (c) => {
    if (isRefresh(c)) await gate;
    return token(c);
  };
  await request(base, 'POST', '/api/post', { headers: asViewer('10.28.0.1'), json: { text: 'hello' } });
  await waitFor(() => fetchImpl.callsTo(YT.token).some(isRefresh));

  const dc = await relayPost('youtube', 'disconnect', {});
  assert.equal(dc.json.relays.youtube.connected, false);
  assert.equal(new URLSearchParams(fetchImpl.callsTo(YT.revoke)[0].body).get('token'), '1//refresh');

  open();
  await waitFor(() => fetchImpl.callsTo(YT.revoke).length === 2);
  await sleep(100);
  assert.equal(new URLSearchParams(fetchImpl.callsTo(YT.revoke)[1].body).get('token'), 'ya29.second');
  assert.equal(app.store.getRelay('youtube').auth, null);
  const st = app.relays.status().youtube;
  assert.equal(st.connected, false);
  assert.equal(st.ready, false);
  assert.equal(st.lastError, null);
  assert.equal(fetchImpl.callsTo(YT.insert).length, 0, 'nothing is posted after the disconnect');
  assert.equal(relay.quota().used, 2);
});

test('OAuth callback: denied and missing scope', async (t) => {
  const routes = youtubeRoutes();
  const ctx = await setup(t, routes);
  await ctx.relayPost('youtube', 'credentials', { clientId: '1234-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret123' });
  const start = await request(ctx.base, 'GET', `/api/relay/youtube/start?base=${encodeURIComponent(ctx.base)}`, { headers: { Cookie: ctx.cookie } });
  const state = new URL(start.headers.location).searchParams.get('state');
  const denied = await request(ctx.base, 'GET', `/api/relay/youtube/callback?error=access_denied&state=${state}`);
  assert.equal(denied.headers.location, '/admin?relay=youtube&result=error');
  assert.match(ctx.app.relays.status().youtube.lastError.message, /キャンセル/);

  routes[YT.token] = () => ({ body: { access_token: 'x', refresh_token: 'y', expires_in: 3599, scope: 'openid' } });
  const { cb } = await oauth(ctx, 'youtube');
  assert.equal(cb.headers.location, '/admin?relay=youtube&result=error');
  assert.match(ctx.app.relays.status().youtube.lastError.message, /許可されませんでした/);
  assert.equal(ctx.app.relays.status().youtube.connected, false);

  // 不正な base
  const badBase = await request(ctx.base, 'GET', '/api/relay/youtube/start?base=javascript:alert(1)', { headers: { Cookie: ctx.cookie } });
  assert.equal(badBase.headers.location, '/admin?relay=youtube&result=error');
});

test('parseVideoId', () => {
  const id = 'abcdefghijk';
  for (const s of [
    id,
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?v=${id}&t=10`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}?si=x`,
    `https://www.youtube.com/live/${id}?feature=share`,
    `www.youtube.com/live/${id}`,
    `https://studio.youtube.com/video/${id}/livestreaming`,
  ]) {
    assert.equal(parseVideoId(s), id, s);
  }
  for (const s of ['', 'abc', 'https://example.com/watch?v=abcdefghijk', 'https://www.youtube.com/@channel', null]) assert.equal(parseVideoId(s), null, String(s));
});

test('truncateUnits keeps surrogate pairs intact', () => {
  assert.equal(truncateUnits('abc', 5), 'abc');
  assert.equal(truncateUnits('abcdef', 5), 'abcd…');
  const s = '😀'.repeat(10); // 20 units
  const t = truncateUnits(s, 7);
  assert.ok(t.length <= 7);
  assert.equal(t, '😀😀😀…');
});

test('ADMIN_ACCESS=local blocks admin over the tunnel but not locally', async (t) => {
  const ctx = await startApp({ adminAccess: 'local' });
  t.after(() => ctx.app.close());
  const viaTunnel = { 'CF-Connecting-IP': '203.0.113.5' };
  assert.equal((await request(ctx.base, 'POST', '/api/admin/login', { headers: viaTunnel, json: { password: 'correct-horse-battery' } })).status, 403);
  assert.equal((await request(ctx.base, 'GET', '/admin', { headers: { 'X-Forwarded-For': '203.0.113.5' } })).status, 403);
  assert.equal((await request(ctx.base, 'GET', '/api/admin/me', { headers: viaTunnel })).status, 403);
  // 視聴者ページ・投稿はトンネル経由でも使える
  assert.equal((await request(ctx.base, 'GET', '/', { headers: viaTunnel })).status, 200);
  assert.equal((await request(ctx.base, 'POST', '/api/post', { headers: viaTunnel, json: { text: 'hi' } })).status, 200);
  // このPCから直接ならOK
  const cookie = await login(ctx.base);
  assert.equal((await request(ctx.base, 'GET', '/admin')).status, 200);
  // ログイン済みのクッキーがあってもトンネル経由はだめ
  assert.equal((await request(ctx.base, 'GET', '/api/admin/poll', { headers: { Cookie: cookie, ...viaTunnel } })).status, 403);
});

test('admin diag reports how the client IP was detected', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.app.close());
  const cookie = await login(ctx.base);
  const d = await request(ctx.base, 'GET', '/api/admin/diag', { headers: { Cookie: cookie, 'X-Forwarded-For': '198.51.100.7' } });
  assert.equal(d.status, 200);
  assert.equal(d.json.detectedIp, '198.51.100.7');
  assert.equal(d.json.viaProxy, true);
  assert.deepEqual(d.json.xForwardedFor, ['198.51.100.7']);
  assert.equal((await request(ctx.base, 'GET', '/api/admin/diag')).status, 401);
});
