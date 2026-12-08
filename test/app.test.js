'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, request, openSse, cookieFrom, login, asViewer, tmpDir } = require('./helpers');
const { MAX_MESSAGES } = require('../src/store');
const { hmac } = require('../src/util');

async function withApp(t, overrides, opts) {
  const ctx = await startApp(overrides, opts);
  t.after(() => ctx.app.close());
  return ctx;
}

async function setSettings(base, cookie, settings) {
  const r = await request(base, 'POST', '/api/admin/settings', { headers: { Cookie: cookie }, json: { settings } });
  assert.equal(r.status, 200, r.text);
  return r.json.settings;
}

test('static pages are served with security headers; unknown paths 404', async (t) => {
  const { base } = await withApp(t);
  for (const p of ['/', '/overlay', '/admin', '/static/live.js', '/static/base.css']) {
    const r = await request(base, 'GET', p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers['content-security-policy'], /default-src 'self'/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
  }
  const root = await request(base, 'GET', '/');
  assert.ok(cookieFrom(root, 'ac_cid'), 'viewer page sets the anonymous device cookie');
  for (const p of ['/static/../server.js', '/../package.json', '/static/', '/nope', '/data/state.json']) {
    const r = await request(base, 'GET', p);
    assert.equal(r.status, 404, p);
  }
  const etag = root.headers.etag;
  const cached = await request(base, 'GET', '/', { headers: { 'If-None-Match': etag } });
  assert.equal(cached.status, 304);
  const del = await request(base, 'DELETE', '/');
  assert.equal(del.status, 405);
});

test('post → approved message reaches SSE and poll; IDs and IPs are not public', async (t) => {
  const { base } = await withApp(t);
  const sse = await openSse(`${base}/api/stream`);
  t.after(() => sse.close());
  assert.equal(sse.status, 200);
  assert.match(sse.headers['content-type'], /text\/event-stream/);
  const init = await sse.next('init');
  assert.deepEqual(init.messages, []);
  assert.equal(init.settings.title, '匿名チャット');
  assert.equal(init.settings.ngWords, undefined, 'NG words must not be public');

  const r = await request(base, 'POST', '/api/post', { headers: asViewer('10.0.0.1'), json: { text: '  こんにちは\n\n世界  ' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'approved');

  const ev = await sse.next('message');
  assert.equal(ev.message.text, 'こんにちは 世界');
  assert.equal(ev.message.name, '匿名さん');
  assert.equal(ev.message.authorId, undefined);
  assert.equal(ev.message.ipKey, undefined);
  assert.equal(ev.message.cidKey, undefined);

  const poll = await request(base, 'GET', '/api/poll?v=0');
  assert.equal(poll.json.messages.length, 1);
  const again = await request(base, 'GET', `/api/poll?v=${poll.json.v}`);
  assert.deepEqual(again.json, { v: poll.json.v, unchanged: true });
});

test('input validation', async (t) => {
  const { base } = await withApp(t);
  const post = (json, ip = '10.0.0.2') => request(base, 'POST', '/api/post', { headers: asViewer(ip), json });
  assert.equal((await post({ text: '' })).json.error, 'empty');
  assert.equal((await post({ text: '   \u200B ' })).json.error, 'empty');
  assert.equal((await post({})).json.error, 'invalid_text');
  assert.equal((await post({ text: 123 })).json.error, 'invalid_text');
  const long = await post({ text: 'あ'.repeat(151) });
  assert.equal(long.status, 400);
  assert.equal(long.json.error, 'too_long');
  assert.equal((await post({ text: 'あ'.repeat(150) }, '10.0.0.3')).json.status, 'approved');
  const bad = await request(base, 'POST', '/api/post', { headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(bad.json.error, 'bad_json');
  const arr = await request(base, 'POST', '/api/post', { json: [1] });
  assert.equal(arr.json.error, 'bad_json');
  const huge = await request(base, 'POST', '/api/post', { json: { text: 'x'.repeat(20000) } });
  assert.equal(huge.status, 413);
});

test('CSRF protections on POST', async (t) => {
  const { base } = await withApp(t);
  const plain = await request(base, 'POST', '/api/post', { headers: { 'Content-Type': 'text/plain' }, body: '{"text":"x"}' });
  assert.equal(plain.status, 415);
  const form = await request(base, 'POST', '/api/post', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'text=x' });
  assert.equal(form.status, 415);
  const cross = await request(base, 'POST', '/api/post', { headers: { 'Sec-Fetch-Site': 'cross-site' }, json: { text: 'x' } });
  assert.equal(cross.status, 403);
  const sameSite = await request(base, 'POST', '/api/post', { headers: { 'Sec-Fetch-Site': 'same-site' }, json: { text: 'x' } });
  assert.equal(sameSite.status, 403);
  const badOrigin = await request(base, 'POST', '/api/post', { headers: { Origin: 'https://evil.example' }, json: { text: 'x' } });
  assert.equal(badOrigin.status, 403);
  const nullOrigin = await request(base, 'POST', '/api/post', { headers: { Origin: 'null' }, json: { text: 'x' } });
  assert.equal(nullOrigin.status, 403);
  const host = new URL(base).host;
  const okOrigin = await request(base, 'POST', '/api/post', { headers: { Origin: `http://${host}`, ...asViewer('10.9.9.9') }, json: { text: 'same origin' } });
  assert.equal(okOrigin.status, 200, okOrigin.text);
  const sameOrigin = await request(base, 'POST', '/api/post', { headers: { 'Sec-Fetch-Site': 'same-origin', ...asViewer('10.9.9.8') }, json: { text: 'sfs ok' } });
  assert.equal(sameOrigin.status, 200);
});

test('slow mode, burst limit and duplicate detection are per viewer', async (t) => {
  const { base } = await withApp(t);
  const cookie = await login(base);
  const post = (text, ip) => request(base, 'POST', '/api/post', { headers: asViewer(ip), json: { text } });

  assert.equal((await post('one', '10.1.0.1')).status, 200);
  const slow = await post('two', '10.1.0.1');
  assert.equal(slow.status, 429);
  assert.equal(slow.json.error, 'slow_mode');
  assert.ok(slow.json.retryAfter >= 9 && slow.json.retryAfter <= 10);
  assert.equal(slow.headers['retry-after'], String(slow.json.retryAfter));
  // 別の人は影響を受けない
  assert.equal((await post('two', '10.1.0.2')).status, 200);

  await setSettings(base, cookie, { slowMode: 0 });
  assert.equal((await post('dup', '10.1.0.3')).status, 200);
  const dup = await post(' DUP ', '10.1.0.3');
  assert.equal(dup.status, 409, 'same text (normalized) is rejected');
  assert.equal((await post('dup', '10.1.0.4')).status, 200, 'other viewer may say the same');

  // 1分に6件まで
  const statuses = [];
  for (let i = 0; i < 8; i++) statuses.push((await post(`msg ${i}`, '10.1.0.5')).status);
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 429, 429]);
});

test('rejected and banned posts do not use up the server-wide post limit', async (t) => {
  const { app, base } = await withApp(t);
  const cookie = await login(base);
  const post = (text, ip, cid) => request(base, 'POST', '/api/post', { headers: asViewer(ip, cid), json: { text } });
  const global = app._internals.limits.global;

  // 1人が大量に送っても、スローモードで弾かれた分は全体の枠を使わず、ほかの人は投稿できる
  assert.equal((await post('first', '10.13.0.1')).status, 200);
  const flood = await Promise.all(Array.from({ length: 80 }, (_, i) => post(`flood ${i}`, '10.13.0.1')));
  assert.deepEqual([...new Set(flood.map((r) => r.status))], [429]);
  assert.equal((await post('こんにちは', '10.13.0.2')).status, 200);

  const troll = await post('荒らし', '10.13.0.3', 'trollcookie1234567890');
  const ban = await request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json: { type: 'ban', id: troll.json.id, duration: '24h' } });
  assert.equal(ban.status, 200);
  await setSettings(base, cookie, { slowMode: 0 });

  // 全体の枠を使い切った状態
  while (global.take('all').ok);
  const busy = await post('混んでる？', '10.13.0.4');
  assert.equal(busy.status, 503);
  assert.equal(busy.json.error, 'busy');
  // 1人ごとの判定（重複など）が先に効く
  assert.equal((await post('first', '10.13.0.1')).status, 409);
  // BAN 中の人は全体の枠を使わず、いつもどおり「確認待ち」と返す
  const banned = await post('まだいるよ', '10.13.0.3', 'trollcookie1234567890');
  assert.equal(banned.status, 200);
  assert.equal(banned.json.status, 'pending');
  assert.equal(app.store.getMessage(banned.json.id).status, 'hidden');

  // 混雑で断られた投稿は記録されないので、空いたら同じ内容で送り直せる
  global.map.delete('all');
  const retry = await post('混んでる？', '10.13.0.4');
  assert.equal(retry.status, 200, retry.text);
});

test('NG words, URLs and manual mode put messages in the queue; admin approves', async (t) => {
  const { base } = await withApp(t);
  const cookie = await login(base);
  await setSettings(base, cookie, { slowMode: 0, ngWords: ['バカ'] });
  const pub = await openSse(`${base}/api/stream`);
  const adm = await openSse(`${base}/api/admin/stream`, { Cookie: cookie });
  t.after(() => {
    pub.close();
    adm.close();
  });
  await pub.next('init');
  const ainit = await adm.next('init');
  assert.deepEqual(ainit.messages, []);

  const ng = await request(base, 'POST', '/api/post', { headers: asViewer('10.2.0.1'), json: { text: 'お前 ﾊﾞ・ｶ だな' } });
  assert.equal(ng.json.status, 'pending');
  const ngAdmin = await adm.next('message');
  assert.equal(ngAdmin.message.status, 'pending');
  assert.deepEqual(ngAdmin.message.flags, ['NGワード: バカ']);
  assert.match(ngAdmin.message.authorId, /^[A-Za-z0-9_-]{8}$/);

  const url = await request(base, 'POST', '/api/post', { headers: asViewer('10.2.0.2'), json: { text: 'みてね discord.gg/abc' } });
  assert.equal(url.json.status, 'pending');
  assert.deepEqual((await adm.next('message')).message.flags, ['URLを含む']);
  assert.ok(await pub.none('message'), 'flagged messages are not public');

  // 承認すると公開される
  const appr = await request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json: { type: 'approve', id: ng.json.id } });
  assert.equal(appr.status, 200);
  assert.equal(appr.json.changed, 1);
  const shown = await pub.next('message');
  assert.equal(shown.message.id, ng.json.id);
  const upd = await adm.next('update');
  assert.equal(upd.messages[0].status, 'approved');

  // 承認制
  await setSettings(base, cookie, { mode: 'manual' });
  const settingsEv = await pub.next('settings');
  assert.equal(settingsEv.settings.mode, 'manual');
  const man = await request(base, 'POST', '/api/post', { headers: asViewer('10.2.0.3'), json: { text: 'ふつうの投稿' } });
  assert.equal(man.json.status, 'pending');
  assert.equal((await adm.next('message')).message.status, 'pending');
  assert.ok(await pub.none('message'));

  // reject 設定
  await setSettings(base, cookie, { mode: 'auto', ngAction: 'reject' });
  const rej = await request(base, 'POST', '/api/post', { headers: asViewer('10.2.0.4'), json: { text: 'バカ' } });
  assert.equal(rej.json.status, 'pending', 'viewer is not told it was rejected');
  const rejAdmin = await adm.next('message');
  assert.equal(rejAdmin.message.status, 'hidden');

  // URL ブロック解除
  await setSettings(base, cookie, { blockUrls: false });
  const url2 = await request(base, 'POST', '/api/post', { headers: asViewer('10.2.0.5'), json: { text: 'example.com' } });
  assert.equal(url2.json.status, 'approved');
});

test('closed and honeypot', async (t) => {
  const { app, base } = await withApp(t);
  const cookie = await login(base);
  const hp = await request(base, 'POST', '/api/post', { headers: asViewer('10.3.0.1'), json: { text: 'spam', website: 'http://spam' } });
  assert.equal(hp.status, 200);
  assert.equal(hp.json.status, 'pending');
  assert.equal(app.store.messages.length, 0, 'honeypot submissions are dropped');
  await setSettings(base, cookie, { open: false });
  const closed = await request(base, 'POST', '/api/post', { headers: asViewer('10.3.0.2'), json: { text: 'hi' } });
  assert.equal(closed.status, 403);
  assert.equal(closed.json.error, 'closed');
});

test('names are only accepted when allowed and are filtered', async (t) => {
  const { base } = await withApp(t);
  const cookie = await login(base);
  const pub = await openSse(`${base}/api/stream`);
  t.after(() => pub.close());
  await pub.next('init');
  await request(base, 'POST', '/api/post', { headers: asViewer('10.4.0.1'), json: { text: 'a', name: 'なりすまし' } });
  assert.equal((await pub.next('message')).message.name, '匿名さん');
  await setSettings(base, cookie, { allowNames: true, slowMode: 0, defaultName: '名無し' });
  await pub.next('init'); // 表示に関わる設定は init で配り直す
  await request(base, 'POST', '/api/post', { headers: asViewer('10.4.0.1'), json: { text: 'b', name: ' たろう ' } });
  assert.equal((await pub.next('message')).message.name, 'たろう');
  await request(base, 'POST', '/api/post', { headers: asViewer('10.4.0.1'), json: { text: 'c', name: '' } });
  assert.equal((await pub.next('message')).message.name, '名無し');
  const long = await request(base, 'POST', '/api/post', { headers: asViewer('10.4.0.1'), json: { text: 'd', name: 'x'.repeat(21) } });
  assert.equal(long.json.error, 'name_too_long');
  const ngName = await request(base, 'POST', '/api/post', { headers: asViewer('10.4.0.2'), json: { text: 'hello', name: '死ね' } });
  assert.equal(ngName.json.status, 'pending');
});

test('admin auth: unauthenticated access is rejected, login/logout works, brute force is limited', async (t) => {
  const { base } = await withApp(t);
  assert.equal((await request(base, 'GET', '/api/admin/me')).json.authenticated, false);
  assert.equal((await request(base, 'GET', '/api/admin/stream')).status, 401);
  assert.equal((await request(base, 'GET', '/api/admin/poll')).status, 401);
  assert.equal((await request(base, 'POST', '/api/admin/action', { json: { type: 'clear' } })).status, 401);
  assert.equal((await request(base, 'POST', '/api/admin/settings', { json: { settings: { open: false } } })).status, 401);
  assert.equal((await request(base, 'POST', '/api/admin/action', { headers: { Cookie: 'ac_admin=forged-token-xxxxxxxxxxxxxxxxxxxx' }, json: { type: 'clear' } })).status, 401);

  const ok = await request(base, 'POST', '/api/admin/login', { json: { password: 'correct-horse-battery' } });
  assert.equal(ok.status, 200);
  const setCookie = ok.headers['set-cookie'].find((c) => c.startsWith('ac_admin='));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.doesNotMatch(setCookie, /Secure/, 'plain http → no Secure flag');
  const cookie = `ac_admin=${cookieFrom(ok, 'ac_admin')}`;
  assert.equal((await request(base, 'GET', '/api/admin/me', { headers: { Cookie: cookie } })).json.authenticated, true);

  const adm = await openSse(`${base}/api/admin/stream`, { Cookie: cookie });
  await adm.next('init');
  const out = await request(base, 'POST', '/api/admin/logout', { headers: { Cookie: cookie }, json: {} });
  assert.equal(out.status, 200);
  assert.equal((await request(base, 'GET', '/api/admin/me', { headers: { Cookie: cookie } })).json.authenticated, false);
  await adm.ended; // ログアウトで admin ストリームも切れる

  const statuses = [];
  for (let i = 0; i < 7; i++) {
    statuses.push((await request(base, 'POST', '/api/admin/login', { headers: asViewer('10.5.0.1'), json: { password: `wrong-${i}` } })).status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429, 429]);
  // 正しいパスワードでも、ロック中はまず待たせる
  assert.equal((await request(base, 'POST', '/api/admin/login', { headers: asViewer('10.5.0.1'), json: { password: 'correct-horse-battery' } })).status, 429);
  // 別のIPからは入れる
  assert.equal((await request(base, 'POST', '/api/admin/login', { headers: asViewer('10.5.0.2'), json: { password: 'correct-horse-battery' } })).status, 200);
});

test('admin login: the global limit stops distributed guessing but not this PC or known admin browsers', async (t) => {
  const { app, base } = await withApp(t);
  const tryLogin = (password, headers = {}) => request(base, 'POST', '/api/admin/login', { headers, json: { password } });
  const withCookie = (headers, cookie) => ({ ...headers, Cookie: cookie });

  // 配信者が以前トンネル経由でログインに成功している → 「知っている端末」のクッキーが付く
  const first = await tryLogin('correct-horse-battery', asViewer('10.12.0.50'));
  assert.equal(first.status, 200);
  const devSetCookie = first.headers['set-cookie'].find((c) => c.startsWith('ac_dev='));
  assert.ok(devSetCookie, 'ac_dev cookie is set on a successful login');
  assert.match(devSetCookie, /; Path=\/api\/admin(;|$)/);
  assert.match(devSetCookie, /; SameSite=Strict/);
  assert.match(devSetCookie, /; HttpOnly/);
  assert.match(devSetCookie, /; Max-Age=34560000/);
  assert.doesNotMatch(devSetCookie, /Secure/, 'plain http → no Secure flag');
  const dev = `ac_dev=${cookieFrom(first, 'ac_dev')}`;
  assert.match(dev, /^ac_dev=[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]+$/);
  // ログアウトしても ac_dev は消さない
  const out = await request(base, 'POST', '/api/admin/logout', { headers: { Cookie: `ac_admin=${cookieFrom(first, 'ac_admin')}` }, json: {} });
  assert.equal((out.headers['set-cookie'] || []).some((c) => c.startsWith('ac_dev=')), false);

  // 攻撃者が複数のIPから失敗を重ね、全体の枠を使い切る
  const attempts = [];
  for (let i = 1; i <= 6; i++) for (let j = 0; j < 5; j++) attempts.push(tryLogin(`wrong-${i}-${j}`, asViewer(`10.12.0.${i}`)));
  await Promise.all(attempts);
  assert.equal(app._internals.limits.loginGlobal.check('all').ok, false, 'global login bucket is drained');

  // 知らない接続は、一度も失敗していなくても正しいパスワードでも待たされる
  const fresh = await tryLogin('correct-horse-battery', asViewer('10.12.0.100'));
  assert.equal(fresh.status, 429);
  assert.ok(Number(fresh.headers['retry-after']) > 0);
  // 偽の・壊れた・別の秘密鍵で作った ac_dev は「知らない端末」として扱う
  const nonce = 'A'.repeat(24);
  const otherSecretMac = hmac('another-secret', 'admin-device|' + nonce);
  const realMac = dev.slice(dev.indexOf('.') + 1);
  for (const forged of [`ac_dev=${nonce}.forged`, `ac_dev=${nonce}.${otherSecretMac}`, `ac_dev=${nonce}.${realMac}`, `ac_dev=${nonce}`, 'ac_dev=.', 'ac_dev=']) {
    assert.equal((await tryLogin('correct-horse-battery', withCookie(asViewer('10.12.0.101'), forged))).status, 429, forged);
  }
  // 以前ログインに成功したブラウザは、別のIPからでも入れる
  const known = await tryLogin('correct-horse-battery', withCookie(asViewer('10.12.0.102'), dev));
  assert.equal(known.status, 200);
  assert.ok(cookieFrom(known, 'ac_dev'), 'a fresh ac_dev is issued on every successful login');
  assert.notEqual(`ac_dev=${cookieFrom(known, 'ac_dev')}`, dev);
  // このPCから直接の接続も全体の制限を受けない
  assert.equal((await tryLogin('correct-horse-battery')).status, 200);

  // 接続元ごとの制限は、知っている端末にもこのPCにも効く
  for (let i = 0; i < 5; i++) assert.equal((await tryLogin(`typo-${i}`, withCookie(asViewer('10.12.0.103'), dev))).status, 401);
  assert.equal((await tryLogin('correct-horse-battery', withCookie(asViewer('10.12.0.103'), dev))).status, 429);
  for (let i = 0; i < 5; i++) assert.equal((await tryLogin(`typo-${i}`)).status, 401);
  assert.equal((await tryLogin('correct-horse-battery')).status, 429);
});

test('admin login: distributed guessing from many IPv6 /64s is capped by the global limit', async (t) => {
  const { app, base } = await withApp(t);
  const tryLogin = (password, headers = {}) => request(base, 'POST', '/api/admin/login', { headers, json: { password } });
  // 200 個の別々の /64 から 1 回ずつ（接続元ごとの制限にはかからない）
  const results = await Promise.all(Array.from({ length: 200 }, (_, i) => tryLogin(`guess-${i}`, asViewer(`2001:db8:${i.toString(16)}:1::1`))));
  const count = (s) => results.filter((r) => r.status === s).length;
  assert.equal(count(401) + count(429), 200);
  assert.ok(count(401) <= 32, `only about the global capacity is actually checked (401: ${count(401)})`);
  assert.ok(count(429) >= 160, `the rest is rejected (429: ${count(429)})`);
  // その後の新しい /64 からも、しばらくは試せない
  assert.equal((await tryLogin('guess-x', asViewer('2001:db8:ffff:1::1'))).status, 429);
  assert.equal(app._internals.limits.loginGlobal.check('all').ok, false);
});

test('admin device cookie is Secure behind an HTTPS proxy', async (t) => {
  const { base } = await withApp(t);
  const r = await request(base, 'POST', '/api/admin/login', {
    headers: { 'X-Forwarded-For': '203.0.113.9', 'X-Forwarded-Proto': 'https' },
    json: { password: 'correct-horse-battery' },
  });
  assert.equal(r.status, 200);
  assert.match(r.headers['set-cookie'].find((c) => c.startsWith('ac_dev=')), /; Secure/);
});

test('Secure cookie behind an HTTPS proxy', async (t) => {
  const { base } = await withApp(t);
  const r = await request(base, 'POST', '/api/admin/login', {
    headers: { 'X-Forwarded-For': '203.0.113.9', 'X-Forwarded-Proto': 'https' },
    json: { password: 'correct-horse-battery' },
  });
  assert.equal(r.status, 200);
  assert.match(r.headers['set-cookie'].find((c) => c.startsWith('ac_admin=')), /; Secure/);
});

test('hide, spotlight and clear propagate to public clients', async (t) => {
  const { base } = await withApp(t);
  const cookie = await login(base);
  const pub = await openSse(`${base}/api/stream?client=overlay`);
  t.after(() => pub.close());
  await pub.next('init');
  const a = await request(base, 'POST', '/api/post', { headers: asViewer('10.6.0.1'), json: { text: 'first' } });
  const b = await request(base, 'POST', '/api/post', { headers: asViewer('10.6.0.2'), json: { text: 'second' } });
  await pub.next('message');
  await pub.next('message');
  const action = (json) => request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json });

  assert.equal((await action({ type: 'spotlight', id: a.json.id })).status, 200);
  assert.equal((await pub.next('spotlight')).message.text, 'first');
  const snap = await request(base, 'GET', '/api/poll');
  assert.equal(snap.json.spotlight.id, a.json.id);

  // 非表示にするとスポットライトも外れる
  await action({ type: 'hide', id: a.json.id });
  assert.deepEqual((await pub.next('remove')).ids, [a.json.id]);
  assert.equal((await pub.next('spotlight')).message, null);

  // 非表示メッセージはスポットライトにできない
  assert.equal((await action({ type: 'spotlight', id: a.json.id })).status, 409);
  assert.equal((await action({ type: 'spotlight', id: 'nope' })).status, 409);
  assert.equal((await action({ type: 'approve', id: 'nope' })).json.changed, 0);
  assert.equal((await action({ type: 'approve', ids: [] })).status, 400);
  assert.equal((await action({ type: 'bogus' })).status, 400);

  await action({ type: 'clear' });
  const cleared = await pub.next('init');
  assert.deepEqual(cleared.messages, []);
  assert.equal(cleared.spotlight, null);
  assert.ok(b.json.id);
});

test('spotlight is cleared everywhere when its message falls out of history', async (t) => {
  const { app, base } = await withApp(t);
  const cookie = await login(base);
  const action = (json) => request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json });
  const fill = (n) => {
    for (let i = 0; i < n; i++) app.store.addMessage({ text: `fill ${i}`, status: 'hidden', flags: [], authorId: 'x', ipKey: 'k', cidKey: 'c' });
  };
  const a = await request(base, 'POST', '/api/post', { headers: asViewer('10.14.0.1'), json: { text: '大きく表示する質問' } });
  assert.equal((await action({ type: 'spotlight', id: a.json.id })).status, 200);

  // 管理画面の履歴（直近500件）より古くなっても、表示中のメッセージは管理画面に届く（解除できるように）
  fill(600);
  const apoll = await request(base, 'GET', '/api/admin/poll', { headers: { Cookie: cookie } });
  assert.equal(apoll.json.spotlightId, a.json.id);
  assert.equal(apoll.json.messages[0].id, a.json.id);
  assert.equal(apoll.json.messages.length, 501);

  // 承認制にしておくと、押し出す投稿は公開されない（公開スナップショットのキャッシュが残りやすい）
  await setSettings(base, cookie, { mode: 'manual' });
  const before = await request(base, 'GET', '/api/poll');
  assert.equal(before.json.spotlight.id, a.json.id);
  const pub = await openSse(`${base}/api/stream?client=overlay`);
  const adm = await openSse(`${base}/api/admin/stream`, { Cookie: cookie });
  t.after(() => {
    pub.close();
    adm.close();
  });
  assert.equal((await pub.next('init')).spotlight.id, a.json.id);
  await adm.next('init');

  fill(MAX_MESSAGES - app.store.messages.length);
  const pushOut = await request(base, 'POST', '/api/post', { headers: asViewer('10.14.0.2'), json: { text: '押し出す投稿' } });
  assert.equal(pushOut.json.status, 'pending');
  assert.equal(app.store.getMessage(a.json.id), null, 'the spotlighted message was trimmed');
  assert.equal((await pub.next('spotlight')).message, null);
  assert.equal((await adm.next('spotlight')).spotlightId, null);
  const after = await request(base, 'GET', `/api/poll?v=${before.json.v}`);
  assert.notEqual(after.json.unchanged, true);
  assert.equal(after.json.spotlight, null);

  // 「表示をやめる」は、変化がなくても配り直す（取りこぼした画面を直せるように）
  assert.equal((await action({ type: 'unspotlight' })).status, 200);
  assert.equal((await pub.next('spotlight')).message, null);
  assert.equal((await adm.next('spotlight')).spotlightId, null);
});

test('ban: by IP and by device cookie, shadowed response, purge and unban', async (t) => {
  const { app, base } = await withApp(t);
  const cookie = await login(base);
  await setSettings(base, cookie, { slowMode: 0 });
  const pub = await openSse(`${base}/api/stream`);
  t.after(() => pub.close());
  await pub.next('init');
  const troll = asViewer('10.7.0.1', 'trollcookie1234567890');
  const m1 = await request(base, 'POST', '/api/post', { headers: troll, json: { text: '荒らし1' } });
  const m2 = await request(base, 'POST', '/api/post', { headers: troll, json: { text: '荒らし2' } });
  const other = await request(base, 'POST', '/api/post', { headers: asViewer('10.7.0.2'), json: { text: '普通の人' } });
  for (let i = 0; i < 3; i++) await pub.next('message');

  const ban = await request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json: { type: 'ban', id: m1.json.id, duration: '24h' } });
  assert.equal(ban.status, 200, ban.text);
  const removed = await pub.next('remove');
  assert.deepEqual(removed.ids.sort(), [m1.json.id, m2.json.id].sort(), 'past messages of the banned author are hidden');
  assert.equal(app.store.getMessage(other.json.id).status, 'approved');

  // 同じIP（別クッキー）→ ブロック
  const sameIp = await request(base, 'POST', '/api/post', { headers: asViewer('10.7.0.1', 'newcookie12345678901'), json: { text: 'まだいるよ' } });
  assert.equal(sameIp.status, 200);
  assert.equal(sameIp.json.status, 'pending');
  assert.equal(app.store.getMessage(sameIp.json.id).status, 'hidden');
  assert.deepEqual(app.store.getMessage(sameIp.json.id).flags, ['BAN中の投稿']);
  // 別IP（同じクッキー）→ ブロック
  const sameCookie = await request(base, 'POST', '/api/post', { headers: asViewer('10.7.9.9', 'trollcookie1234567890'), json: { text: 'IP変えた' } });
  assert.equal(app.store.getMessage(sameCookie.json.id).status, 'hidden');
  assert.ok(await pub.none('message'));

  const poll = await request(base, 'GET', '/api/admin/poll', { headers: { Cookie: cookie } });
  assert.equal(poll.json.bans.length, 1);
  assert.equal(poll.json.bans[0].ipKey, undefined, 'internal keys are never sent');
  assert.ok(poll.json.messages.find((m) => m.id === m1.json.id).banned);

  const bad = await request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json: { type: 'ban', id: m1.json.id, duration: 'forever' } });
  assert.equal(bad.status, 400);

  const unban = await request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json: { type: 'unban', banId: poll.json.bans[0].id } });
  assert.equal(unban.status, 200);
  const back = await request(base, 'POST', '/api/post', { headers: troll, json: { text: '反省しました' } });
  assert.equal(back.json.status, 'approved');
});

test('timed ban expires', async (t) => {
  const { app } = await withApp(t);
  const ban = app.store.addBan({ ipKey: 'k1', cidKey: 'c1', durationMs: 1000, now: 1000 });
  assert.equal(app.store.findBan('k1', null, 1500).id, ban.id);
  assert.equal(app.store.findBan(null, 'c1', 1500).id, ban.id);
  assert.equal(app.store.findBan('k1', null, 2500), null);
  // findBan は期限切れを無視するだけ。削除は定期処理（pruneBans）が行い、管理画面に知らせる
  assert.equal(app.store.bans.length, 1);
  assert.equal(app.store.pruneBans(2500), 1);
  assert.equal(app.store.bans.length, 0, 'expired bans are pruned');
});

test('expired bans are removed by the maintenance task and admins are notified', async (t) => {
  const { app, base } = await withApp(t);
  const cookie = await login(base);
  await setSettings(base, cookie, { slowMode: 0 });
  const m = await request(base, 'POST', '/api/post', { headers: asViewer('10.16.0.1'), json: { text: 'hello' } });
  const ban = await request(base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json: { type: 'ban', id: m.json.id, duration: '10m' } });
  assert.equal(ban.status, 200);
  const adm = await openSse(`${base}/api/admin/stream`, { Cookie: cookie });
  t.after(() => adm.close());
  assert.equal((await adm.next('init')).bans.length, 1);

  app.store.bans[0].until = Date.now() - 1; // 期限切れにする
  // 投稿時の判定では期限切れの BAN は効かないが、ここでは消さない
  const again = await request(base, 'POST', '/api/post', { headers: asViewer('10.16.0.1'), json: { text: 'back' } });
  assert.equal(again.json.status, 'approved');
  assert.equal(app.store.bans.length, 1);

  app._internals.maintain();
  const init = await adm.next('init');
  assert.deepEqual(init.bans, []);
  assert.equal(app.store.bans.length, 0);
});

test('settings validation errors are reported per field', async (t) => {
  const { base } = await withApp(t);
  const cookie = await login(base);
  const r = await request(base, 'POST', '/api/admin/settings', { headers: { Cookie: cookie }, json: { settings: { slowMode: 99999 } } });
  assert.equal(r.status, 400);
  assert.equal(r.json.field, 'slowMode');
  const unknown = await request(base, 'POST', '/api/admin/settings', { headers: { Cookie: cookie }, json: { settings: { __proto__: 1, evil: true } } });
  assert.equal(unknown.status, 400);
});

test('settings, bans and sessions persist across restarts; password change logs everyone out', async () => {
  const dataDir = tmpDir();
  let ctx = await startApp({ dataDir });
  const cookie = await login(ctx.base);
  await setSettings(ctx.base, cookie, { title: '保存テスト', slowMode: 3, ngWords: ['abc'] });
  const m = await request(ctx.base, 'POST', '/api/post', { headers: asViewer('10.8.0.1'), json: { text: 'hello' } });
  await request(ctx.base, 'POST', '/api/admin/action', { headers: { Cookie: cookie }, json: { type: 'ban', id: m.json.id, duration: 'perm' } });
  await ctx.app.close();

  const file = path.join(dataDir, 'state.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.settings.title, '保存テスト');
  assert.equal(saved.bans.length, 1);
  assert.ok(saved.secret.length >= 32);
  assert.equal(JSON.stringify(saved).includes('10.8.0.1'), false, 'raw IPs are never stored');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  ctx = await startApp({ dataDir });
  assert.equal(ctx.app.store.settings.title, '保存テスト');
  assert.deepEqual(ctx.app.store.settings.ngWords, ['abc']);
  assert.equal((await request(ctx.base, 'GET', '/api/admin/me', { headers: { Cookie: cookie } })).json.authenticated, true, 'session survives restart');
  const again = await request(ctx.base, 'POST', '/api/post', { headers: asViewer('10.8.0.1'), json: { text: 'back again' } });
  assert.equal(ctx.app.store.getMessage(again.json.id).status, 'hidden', 'ban survives restart');
  await ctx.app.close();

  ctx = await startApp({ dataDir, adminPassword: 'a-brand-new-password' });
  assert.equal((await request(ctx.base, 'GET', '/api/admin/me', { headers: { Cookie: cookie } })).json.authenticated, false);
  await ctx.app.close();
});

test('poll versions from before a restart are never mistaken for the current state', async () => {
  const dataDir = tmpDir();
  let ctx = await startApp({ dataDir });
  const cookie = await login(ctx.base);
  await request(ctx.base, 'POST', '/api/post', { headers: asViewer('10.15.0.1'), json: { text: '再起動前のメッセージ' } });
  const oldPub = await request(ctx.base, 'GET', '/api/poll');
  const oldAdmin = await request(ctx.base, 'GET', '/api/admin/poll', { headers: { Cookie: cookie } });
  await ctx.app.close();

  ctx = await startApp({ dataDir });
  try {
    await request(ctx.base, 'POST', '/api/post', { headers: asViewer('10.15.0.1'), json: { text: '再起動後の新しいメッセージ' } });
    const pub = await request(ctx.base, 'GET', `/api/poll?v=${oldPub.json.v}`);
    assert.notEqual(pub.json.unchanged, true);
    assert.deepEqual(
      pub.json.messages.map((m) => m.text),
      ['再起動後の新しいメッセージ'],
    );
    const adm = await request(ctx.base, 'GET', `/api/admin/poll?v=${oldAdmin.json.v}`, { headers: { Cookie: cookie } });
    assert.notEqual(adm.json.unchanged, true);
    assert.equal(adm.json.messages.length, 1);
    // 同じ起動の中では v を渡せば「変化なし」になる
    const same = await request(ctx.base, 'GET', `/api/poll?v=${pub.json.v}`);
    assert.deepEqual(same.json, { v: pub.json.v, unchanged: true });
  } finally {
    await ctx.app.close();
  }
});

test('broken state.json is moved aside instead of crashing', async () => {
  const dataDir = tmpDir();
  fs.writeFileSync(path.join(dataDir, 'state.json'), '{ not json');
  const ctx = await startApp({ dataDir });
  assert.equal(ctx.app.store.settings.title, '匿名チャット');
  assert.ok(fs.readdirSync(dataDir).some((f) => f.startsWith('state.json.broken-')));
  await ctx.app.close();
});

test('generated admin password is stable across restarts when ADMIN_PASSWORD is unset', async () => {
  const dataDir = tmpDir();
  let ctx = await startApp({ dataDir, adminPassword: '' });
  const pw = ctx.app.adminPassword;
  assert.equal(ctx.app.passwordGenerated, true);
  assert.equal(pw.length, 16);
  await ctx.app.close();
  ctx = await startApp({ dataDir, adminPassword: '' });
  assert.equal(ctx.app.adminPassword, pw);
  const admin = await login(ctx.base, pw);
  const poll = await request(ctx.base, 'GET', '/api/admin/poll', { headers: { Cookie: admin } });
  assert.ok(poll.json.stats.warnings.some((w) => w.includes('ADMIN_PASSWORD')));
  await ctx.app.close();
});

test('client IP detection honours TRUST_PROXY', async (t) => {
  const fakeReq = (remote, headers = {}) => ({ socket: { remoteAddress: remote }, headers });
  const keyOf = (app, req) => app._internals.clientInfo(req).ipKey;

  const auto = (await withApp(t)).app;
  // ループバックからの XFF は信頼（同じPCの cloudflared など）
  assert.equal(keyOf(auto, fakeReq('127.0.0.1', { 'x-forwarded-for': '1.1.1.1' })), keyOf(auto, fakeReq('1.1.1.1')));
  // CF-Connecting-IP を優先
  assert.equal(keyOf(auto, fakeReq('::1', { 'cf-connecting-ip': '2.2.2.2', 'x-forwarded-for': '9.9.9.9' })), keyOf(auto, fakeReq('2.2.2.2')));
  // 外部から来た XFF は無視（なりすまし防止）
  assert.equal(keyOf(auto, fakeReq('8.8.8.8', { 'x-forwarded-for': '1.1.1.1' })), keyOf(auto, fakeReq('8.8.8.8')));

  const xff = (await withApp(t, { trustProxy: { mode: 'xff', hops: 1 } })).app;
  // 右端（直前のプロキシが付けたもの）を使う。左側は利用者が偽装できる
  assert.equal(keyOf(xff, fakeReq('10.0.0.5', { 'x-forwarded-for': 'spoofed, 3.3.3.3' })), keyOf(xff, fakeReq('3.3.3.3')));
  const xff2 = (await withApp(t, { trustProxy: { mode: 'xff', hops: 2 } })).app;
  assert.equal(keyOf(xff2, fakeReq('10.0.0.5', { 'x-forwarded-for': 'spoofed, 4.4.4.4, 10.0.0.9' })), keyOf(xff2, fakeReq('4.4.4.4')));

  const none = await withApp(t, { trustProxy: { mode: 'none' } });
  assert.equal(keyOf(none.app, fakeReq('127.0.0.1', { 'x-forwarded-for': '1.1.1.1' })), keyOf(none.app, fakeReq('127.0.0.1')));
  // プロキシ経由なのに信頼していない → 管理画面に警告
  assert.ok([...none.app._internals.warnings.keys()].includes('proxy'));

  const cf = (await withApp(t, { trustProxy: { mode: 'cloudflare' } })).app;
  assert.equal(keyOf(cf, fakeReq('172.16.0.1', { 'cf-connecting-ip': '5.5.5.5' })), keyOf(cf, fakeReq('5.5.5.5')));
});

test('daily author ID is stable for the same viewer and differs between viewers', async (t) => {
  const { app, base } = await withApp(t);
  const cookie = await login(base);
  await setSettings(base, cookie, { slowMode: 0 });
  const a1 = await request(base, 'POST', '/api/post', { headers: asViewer('10.9.0.1'), json: { text: 'a1' } });
  const a2 = await request(base, 'POST', '/api/post', { headers: asViewer('10.9.0.1'), json: { text: 'a2' } });
  const b1 = await request(base, 'POST', '/api/post', { headers: asViewer('10.9.0.2'), json: { text: 'b1' } });
  const id = (r) => app.store.getMessage(r.json.id).authorId;
  assert.equal(id(a1), id(a2));
  assert.notEqual(id(a1), id(b1));
  // 公開設定にするとIDが配られる
  await setSettings(base, cookie, { showIdPublic: true });
  const snap = await request(base, 'GET', '/api/poll');
  assert.equal(snap.json.messages[0].authorId, id(a1));
});

test('SSE connection limits per viewer', async (t) => {
  const { base } = await withApp(t);
  const conns = [];
  t.after(() => conns.forEach((c) => c.close()));
  for (let i = 0; i < 20; i++) conns.push(await openSse(`${base}/api/stream`, asViewer('10.10.0.1')));
  assert.ok(conns.every((c) => c.status === 200));
  const over = await request(base, 'GET', '/api/stream', { headers: asViewer('10.10.0.1') });
  assert.equal(over.status, 429);
  const other = await openSse(`${base}/api/stream`, asViewer('10.10.0.2'));
  conns.push(other);
  assert.equal(other.status, 200);
});

test('stats count viewers, overlays and pollers', async (t) => {
  const { base } = await withApp(t);
  const cookie = await login(base);
  const v = await openSse(`${base}/api/stream?client=viewer`);
  const o = await openSse(`${base}/api/stream?client=overlay`);
  t.after(() => {
    v.close();
    o.close();
  });
  await request(base, 'GET', '/api/poll?client=viewer&c=abcdefgh1234');
  const poll = await request(base, 'GET', '/api/admin/poll', { headers: { Cookie: cookie } });
  assert.equal(poll.json.stats.viewers, 2);
  assert.equal(poll.json.stats.overlays, 1);
});

test('stats changes reach polling admins too', async (t) => {
  const { app, base } = await withApp(t);
  const cookie = await login(base);
  const adminPoll = (v) => request(base, 'GET', `/api/admin/poll${v == null ? '' : `?v=${v}`}`, { headers: { Cookie: cookie } });
  const adm = await openSse(`${base}/api/admin/stream`, { Cookie: cookie });
  t.after(() => adm.close());
  await adm.next('init');
  app._internals.maintain();
  await adm.next('stats');
  const first = await adminPoll();
  assert.equal(first.json.stats.overlays, 0);
  assert.equal((await adminPoll(first.json.v)).json.unchanged, true);

  const o = await openSse(`${base}/api/stream?client=overlay`);
  t.after(() => o.close());
  await o.next('init');
  app._internals.maintain();
  const ev = await adm.next('stats');
  assert.equal(ev.stats.overlays, 1);
  assert.equal(typeof ev.v, 'number');
  const next = await adminPoll(first.json.v);
  assert.notEqual(next.json.unchanged, true);
  assert.equal(next.json.v, ev.v);
  assert.equal(next.json.stats.overlays, 1);
});
