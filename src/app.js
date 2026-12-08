'use strict';

const http = require('node:http');
const path = require('node:path');
const { Store, ValidationError } = require('./store');
const { Hub } = require('./hub');
const { TokenBucket, Cooldown } = require('./ratelimit');
const { sanitizeLine, inspectContent, normalizeForMatch } = require('./moderation');
const { normalizeIp, isLoopback, isPrivateOrLoopback, hmac, randomId, dateKey, safeEqual, charLength } = require('./util');
const { HttpError, securityHeaders, sendJson, readJson, parseCookies, serializeCookie, appendSetCookie, loadAssets, serveAsset } = require('./http');

const PUBLIC_HISTORY = 100;
const ADMIN_HISTORY = 500;
const CID_COOKIE = 'ac_cid';
const SESSION_COOKIE = 'ac_admin';
// 以前ログインに成功したブラウザの目印（ログイン試行の全体の制限を受けないようにするため）
const DEVICE_COOKIE = 'ac_dev';
const DEVICE_COOKIE_MAX_AGE_SEC = 400 * 24 * 3600;
const MAX_NAME_LENGTH = 20;
const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;
const BAN_DURATIONS = { '10m': 10 * 60 * 1000, '1h': 60 * 60 * 1000, '24h': 24 * 60 * 60 * 1000, '7d': 7 * 24 * 60 * 60 * 1000, perm: null };
const MAX_BATCH_IDS = 500;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function firstHeader(req, name) {
  const v = req.headers[name];
  if (Array.isArray(v)) return v[0] || '';
  return typeof v === 'string' ? v.trim() : '';
}

function parseXff(value) {
  if (!value) return [];
  return String(Array.isArray(value) ? value.join(',') : value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitUrl(rawUrl) {
  const u = String(rawUrl || '/');
  const qi = u.indexOf('?');
  const pathname = qi < 0 ? u : u.slice(0, qi);
  const query = new URLSearchParams(qi < 0 ? '' : u.slice(qi + 1));
  return { pathname, query };
}

/**
 * アプリ本体を作る。listen() はしない（テストから使えるように）。
 * @param {object} config loadConfig() の戻り値
 * @param {object} [opts]
 * @param {Console} [opts.logger]
 * @param {(ctx) => object} [opts.createRelays] 外部チャット転送（Twitch/YouTube）を作る関数
 */
async function createApp(config, { logger = console, createRelays } = {}) {
  const store = new Store({ dataDir: config.dataDir, secret: config.secret, logger });
  await store.load();

  let adminPassword = config.adminPassword;
  const passwordGenerated = !adminPassword;
  if (adminPassword) store.clearGeneratedAdminPassword();
  else adminPassword = store.ensureGeneratedAdminPassword();
  // パスワードを変えたら既存のログインを無効にするための指紋
  const pwFingerprint = hmac(store.secret, 'admin-pw|' + adminPassword).slice(0, 22);
  store.pruneSessions(pwFingerprint);

  const assets = loadAssets(path.join(__dirname, '..', 'public'));
  const publicHub = new Hub({ maxClients: 10000, maxPerKey: 20 });
  const adminHub = new Hub({ maxClients: 200, maxPerKey: 20 });

  const limits = {
    global: new TokenBucket({ capacity: 60, refillPerSec: 15 }), // サーバー全体の投稿数
    burst: new TokenBucket({ capacity: 6, refillPerSec: 6 / 60 }), // 1人あたり 1分6件まで
    slow: new Cooldown(), // スローモード
    login: new TokenBucket({ capacity: 5, refillPerSec: 1 / 60 }), // ログイン失敗 1人あたり
    loginGlobal: new TokenBucket({ capacity: 30, refillPerSec: 1 / 5 }), // ログイン失敗 全体
    poll: new TokenBucket({ capacity: 40, refillPerSec: 2 }),
    stream: new TokenBucket({ capacity: 20, refillPerSec: 0.5 }),
  };
  const recentTexts = new Map(); // ipKey → [{ norm, at }]
  const pollers = new Map(); // ポーリング中のクライアント id → { kind, at }
  const warnings = new Map(); // key → message

  const bootId = randomId(6); // 起動ごとに変わる（再起動で連番が振り直されたことをクライアントが知るため）
  // 公開状態・管理状態のバージョン（ポーリングの差分判定用）。
  // 起動時刻（ミリ秒）から始めて、再起動前の古い v がたまたま新しい v と一致し「変化なし」と答えてしまうのを防ぐ
  // （増える頻度は平均すれば 1 ミリ秒に 1 回よりずっと少ないので、前回の起動の値が今回の開始値に届くことはない）
  const bootV = Date.now();
  let pubV = bootV;
  let adminV = bootV;
  let publicSnapshotCache = null;

  if (passwordGenerated) {
    warnings.set('generated_password', 'ADMIN_PASSWORD が未設定のため、自動生成したパスワードを使っています（data/state.json に保存）。公開サーバーでは ADMIN_PASSWORD を設定してください。');
  } else if (adminPassword.length < 10) {
    warnings.set('weak_password', 'ADMIN_PASSWORD が短すぎます。10文字以上の推測されにくいパスワードにしてください。');
  }

  // ---------- 接続元の判定 ----------

  function clientInfo(req) {
    if (req._clientInfo) return req._clientInfo;
    const remote = req.socket.remoteAddress || '';
    const tp = config.trustProxy;
    const cf = firstHeader(req, 'cf-connecting-ip');
    const xff = parseXff(req.headers['x-forwarded-for']);
    let ip = remote;
    let viaProxy = false;
    if (tp.mode === 'cloudflare') {
      if (cf) {
        ip = cf;
        viaProxy = true;
      }
    } else if (tp.mode === 'xff') {
      if (xff.length) {
        ip = xff[Math.max(0, xff.length - tp.hops)];
        viaProxy = true;
      }
    } else if (tp.mode === 'auto' && isLoopback(remote)) {
      // 同じPCで動く cloudflared などからの接続
      if (cf) {
        ip = cf;
        viaProxy = true;
      } else if (xff.length) {
        ip = xff[xff.length - 1];
        viaProxy = true;
      }
    }
    if (!viaProxy && (cf || xff.length) && isPrivateOrLoopback(remote) && !warnings.has('proxy')) {
      warnings.set(
        'proxy',
        'プロキシ経由のアクセスを検出しましたが、TRUST_PROXY の設定により視聴者のIPを判別できていません。この状態では全員が同一人物とみなされ、スローモードやBANが全員に効いてしまいます。README の「視聴者に公開する」と「TRUST_PROXY について」を見て TRUST_PROXY を設定してください。',
      );
      logger.warn('[warn] プロキシヘッダを検出しましたが信頼していません。TRUST_PROXY を確認してください。');
    }
    const proto = firstHeader(req, 'x-forwarded-proto').split(',')[0].trim().toLowerCase();
    const https = Boolean(req.socket.encrypted) || (viaProxy && proto === 'https');
    const ipNorm = normalizeIp(ip);
    // ip は診断表示のためにリクエスト中だけ持つ（保存はしない）
    const info = { ipKey: hmac(store.secret, 'ip|' + ipNorm).slice(0, 24), https, ip: ipNorm, viaProxy, remote };
    req._clientInfo = info;
    return info;
  }

  function cookieSecure(req) {
    return config.cookieSecure === 'auto' ? clientInfo(req).https : config.cookieSecure;
  }

  /** 視聴者の端末識別クッキー（ランダム値。IPが変わってもBANを維持するため） */
  function ensureCid(req, res) {
    if (req._cid) return req._cid;
    let cid = parseCookies(req)[CID_COOKIE];
    if (typeof cid !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(cid)) {
      cid = randomId(18);
      appendSetCookie(res, serializeCookie(CID_COOKIE, cid, { maxAge: 365 * 24 * 3600, sameSite: 'Lax', httpOnly: true, secure: cookieSecure(req) }));
    }
    req._cid = cid;
    return cid;
  }

  /** ブラウザからの他サイト経由リクエスト（CSRF）を拒否する */
  function checkSameOrigin(req) {
    const site = firstHeader(req, 'sec-fetch-site');
    if (site) {
      if (site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'cross_site', '他のサイトからの送信は受け付けていません');
      return;
    }
    const origin = firstHeader(req, 'origin');
    if (!origin || origin === 'null') {
      if (origin === 'null') throw new HttpError(403, 'cross_site', '他のサイトからの送信は受け付けていません');
      return;
    }
    let host;
    try {
      host = new URL(origin).host.toLowerCase();
    } catch {
      throw new HttpError(403, 'cross_site', '他のサイトからの送信は受け付けていません');
    }
    const allowed = new Set([firstHeader(req, 'host').toLowerCase(), ...parseXff(req.headers['x-forwarded-host']).map((h) => h.toLowerCase())]);
    for (const u of [store.settings.publicUrl, config.publicUrl]) {
      if (u) {
        try {
          allowed.add(new URL(u).host.toLowerCase());
        } catch {
          /* ignore */
        }
      }
    }
    if (!allowed.has(host)) throw new HttpError(403, 'cross_site', '他のサイトからの送信は受け付けていません');
  }

  // ---------- シリアライズ ----------

  function publicSettings() {
    const s = store.settings;
    return {
      title: s.title,
      description: s.description,
      rules: s.rules,
      open: s.open,
      mode: s.mode,
      slowMode: s.slowMode,
      maxLength: s.maxLength,
      allowNames: s.allowNames,
      defaultName: s.defaultName,
      publicFeed: s.publicFeed,
    };
  }

  function publicMessage(m) {
    const s = store.settings;
    const o = { id: m.id, seq: m.pubSeq, text: m.text, name: s.allowNames && m.name ? m.name : s.defaultName, at: m.publishedAt };
    if (s.showIdPublic) o.authorId = m.authorId;
    return o;
  }

  function activeBanKeys() {
    const now = Date.now();
    const ip = new Set();
    const cid = new Set();
    for (const b of store.bans) {
      if (b.until != null && b.until <= now) continue;
      if (b.ipKey) ip.add(b.ipKey);
      if (b.cidKey) cid.add(b.cidKey);
    }
    return { ip, cid };
  }

  function adminMessage(m, banKeys = activeBanKeys()) {
    return {
      id: m.id,
      seq: m.seq,
      pubSeq: m.pubSeq,
      text: m.text,
      name: m.name,
      status: m.status,
      flags: m.flags,
      authorId: m.authorId,
      createdAt: m.createdAt,
      publishedAt: m.publishedAt,
      banned: banKeys.ip.has(m.ipKey) || banKeys.cid.has(m.cidKey),
    };
  }

  function adminBan(b) {
    return { id: b.id, authorId: b.authorId, sample: b.sample, createdAt: b.createdAt, until: b.until };
  }

  function publicSnapshotJson() {
    if (publicSnapshotCache && publicSnapshotCache.v === pubV) return publicSnapshotCache.json;
    const spot = store.getSpotlight();
    const json = JSON.stringify({
      v: pubV,
      boot: bootId,
      settings: publicSettings(),
      messages: store.approvedMessages().slice(-PUBLIC_HISTORY).map(publicMessage),
      spotlight: spot ? publicMessage(spot) : null,
    });
    publicSnapshotCache = { v: pubV, json };
    return json;
  }

  function stats() {
    const now = Date.now();
    let pollViewers = 0;
    let pollOverlays = 0;
    for (const p of pollers.values()) {
      if (now - p.at > 15000) continue;
      if (p.kind === 'overlay') pollOverlays++;
      else pollViewers++;
    }
    return {
      viewers: publicHub.count((c) => c.meta.kind === 'viewer') + pollViewers,
      overlays: publicHub.count((c) => c.meta.kind === 'overlay') + pollOverlays,
      admins: adminHub.count(),
      warnings: [...warnings.values()],
    };
  }

  function adminSnapshot() {
    const banKeys = activeBanKeys();
    const messages = store.messages.slice(-ADMIN_HISTORY);
    const spot = store.getSpotlight();
    // 大きく表示中のメッセージが古くて履歴の範囲外でも、管理画面から解除できるように含める
    if (spot && !messages.includes(spot)) messages.unshift(spot);
    return {
      v: adminV,
      boot: bootId,
      settings: store.settings,
      messages: messages.map((m) => adminMessage(m, banKeys)),
      spotlightId: spot ? spot.id : null,
      bans: store.bans.map(adminBan),
      stats: stats(),
      envPublicUrl: config.publicUrl,
      relays: relays ? relays.status() : null,
    };
  }

  // ---------- 変更の通知 ----------

  function bumpPublic(event, data) {
    pubV++;
    publicHub.broadcast(event, { v: pubV, ...data });
  }

  function bumpAdmin(event, data) {
    adminV++;
    adminHub.broadcast(event, { v: adminV, ...data });
  }

  function broadcastPublicInit() {
    pubV++;
    const json = publicSnapshotJson();
    for (const c of publicHub.clients) publicHub._write(c, `event: init\ndata: ${json}\n\n`);
  }

  function broadcastAdminInit() {
    adminV++;
    adminHub.broadcast('init', adminSnapshot());
  }

  function publish(msg) {
    bumpPublic('message', { message: publicMessage(msg) });
    // 非表示 → 再表示で二重に転送しないための記録は、転送先ごと（BaseRelay）に持つ
    // （転送待ちの間に非表示にされて送らなかったものは、再表示したときに転送できるように）
    if (relays) {
      try {
        relays.onPublished(msg);
      } catch (err) {
        logger.error('[relay]', err);
      }
    }
  }

  /** 複数メッセージのステータスをまとめて変更し、まとめて通知する */
  function changeStatuses(ids, status) {
    const changed = [];
    const removedPublic = [];
    let spotlightCleared = false;
    for (const id of ids) {
      const r = store.setStatus(id, status);
      if (!r) continue;
      changed.push(r.msg);
      if (status === 'approved') publish(r.msg);
      else if (r.prev === 'approved') removedPublic.push(r.msg.id);
      if (r.spotlightCleared) spotlightCleared = true;
    }
    if (removedPublic.length) bumpPublic('remove', { ids: removedPublic });
    if (spotlightCleared) bumpPublic('spotlight', { message: null });
    if (changed.length) {
      const banKeys = activeBanKeys();
      bumpAdmin('update', { messages: changed.map((m) => adminMessage(m, banKeys)), spotlightId: store.spotlightId });
    }
    return changed.length;
  }

  // ---------- 外部チャット転送 ----------

  let relays = null;
  if (createRelays) {
    relays = createRelays({
      store,
      logger,
      config,
      onStatusChange: () => {
        if (relays) bumpAdmin('relays', { relays: relays.status() });
      },
    });
  }

  // ---------- ハンドラ ----------

  async function postMessage(req, res) {
    const body = await readJson(req, 8 * 1024);
    const s = store.settings;
    const now = Date.now();
    const ci = clientInfo(req);
    const cid = ensureCid(req, res);

    if (!s.open) throw new HttpError(403, 'closed', '現在、投稿の受付を停止しています');
    // ハニーポット（人間には見えない入力欄）。埋まっていたらボットとみなし、成功したふりをする
    if (typeof body.website === 'string' && body.website !== '') {
      return sendJson(res, 200, { ok: true, id: randomId(9), status: 'pending' });
    }
    if (typeof body.text !== 'string' || body.text.length > 4000) throw new HttpError(400, 'invalid_text', 'メッセージが不正です');
    const text = sanitizeLine(body.text);
    if (!text) throw new HttpError(400, 'empty', 'メッセージを入力してください');
    if (charLength(text) > s.maxLength) throw new HttpError(400, 'too_long', `${s.maxLength}文字以内で入力してください`, { max: s.maxLength });
    let name = '';
    if (s.allowNames && body.name != null) {
      if (typeof body.name !== 'string' || body.name.length > 200) throw new HttpError(400, 'invalid_name', '名前が不正です');
      name = sanitizeLine(body.name);
      if (charLength(name) > MAX_NAME_LENGTH) throw new HttpError(400, 'name_too_long', `名前は${MAX_NAME_LENGTH}文字以内にしてください`);
    }

    // 1人ごとの制限（スローモード・連投・重複）と BAN を先に確かめ、通ったものだけがサーバー全体の枠を使う。
    // 弾かれる投稿や BAN 中の人の投稿で全体の枠を使い切られ、ほかの視聴者が投稿できなくなるのを防ぐため。
    const slowRemaining = limits.slow.remainingMs(ci.ipKey, s.slowMode * 1000, now);
    if (slowRemaining > 0) {
      const sec = Math.ceil(slowRemaining / 1000);
      throw new HttpError(429, 'slow_mode', `あと${sec}秒待ってから送信してください`, { retryAfter: sec });
    }
    const b = limits.burst.check(ci.ipKey, 1, now);
    if (!b.ok) {
      const sec = Math.ceil(b.retryAfterMs / 1000);
      throw new HttpError(429, 'rate_limited', `送信が多すぎます。あと${sec}秒待ってください`, { retryAfter: sec });
    }
    const norm = normalizeForMatch(text) || text;
    const recent = (recentTexts.get(ci.ipKey) || []).filter((r) => now - r.at < DUPLICATE_WINDOW_MS);
    if (recent.some((r) => r.norm === norm)) throw new HttpError(409, 'duplicate', '同じ内容を続けて送信することはできません');

    const cidKey = hmac(store.secret, 'cid|' + cid).slice(0, 24);
    const ban = store.findBan(ci.ipKey, cidKey, now);
    if (!ban) {
      // 混雑で断るときは 1人ごとの記録を残さない（少し待てば同じ内容で送り直せるように）
      const g = limits.global.take('all', 1, now);
      if (!g.ok) throw new HttpError(503, 'busy', '混み合っています。少し待ってから送信してください', { retryAfter: Math.ceil(g.retryAfterMs / 1000) });
    }
    limits.burst.take(ci.ipKey, 1, now);
    recent.push({ norm, at: now });
    recentTexts.delete(ci.ipKey);
    recentTexts.set(ci.ipKey, recent.slice(-5));
    limits.slow.mark(ci.ipKey, now);

    const authorId = hmac(store.secret, `id|${dateKey(config.idTimeZone, now)}|${ci.ipKey}`).slice(0, 8);
    let flags = inspectContent([text, name], { ngMatcher: store.ngMatcher, blockUrls: s.blockUrls });
    let status;
    if (ban) {
      status = 'hidden';
      flags = ['BAN中の投稿', ...flags];
    } else if (flags.length) {
      status = s.ngAction === 'reject' ? 'hidden' : 'pending';
    } else {
      status = s.mode === 'manual' ? 'pending' : 'approved';
    }

    const hadSpotlight = store.spotlightId != null;
    const msg = store.addMessage({ text, name, status, flags, authorId, ipKey: ci.ipKey, cidKey, now });
    if (hadSpotlight && store.spotlightId == null) {
      // 大きく表示中のメッセージが古くなって消えた（保存件数の上限）。画面からも外す
      bumpPublic('spotlight', { message: null });
      bumpAdmin('spotlight', { spotlightId: null });
    }
    bumpAdmin('message', { message: adminMessage(msg) });
    if (msg.status === 'approved') publish(msg);

    // BAN中・NG拒否のときも「確認待ち」と返す（荒らしに判定基準を教えない）
    sendJson(res, 200, { ok: true, id: msg.id, status: msg.status === 'approved' ? 'approved' : 'pending' });
  }

  function publicStream(req, res, query) {
    const ci = clientInfo(req);
    const kind = query.get('client') === 'overlay' ? 'overlay' : 'viewer';
    const att = limits.stream.take(ci.ipKey);
    if (!att.ok) throw new HttpError(429, 'rate_limited', '接続が多すぎます', { retryAfter: Math.ceil(att.retryAfterMs / 1000) });
    const r = publicHub.add(req, res, { key: ci.ipKey, meta: { kind } });
    if (r.error) throw new HttpError(r.error === 'server_busy' ? 503 : 429, r.error, '接続数の上限に達しています');
    publicHub._write(r.client, `event: init\ndata: ${publicSnapshotJson()}\n\n`);
  }

  function trackPoller(query) {
    const id = query.get('c');
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(id)) return;
    if (pollers.size > 20000 && !pollers.has(id)) return;
    pollers.set(id, { kind: query.get('client') === 'overlay' ? 'overlay' : 'viewer', at: Date.now() });
  }

  function publicPoll(req, res, query) {
    const ci = clientInfo(req);
    const r = limits.poll.take(ci.ipKey);
    if (!r.ok) throw new HttpError(429, 'rate_limited', 'アクセスが多すぎます', { retryAfter: Math.ceil(r.retryAfterMs / 1000) });
    trackPoller(query);
    if (Number(query.get('v')) === pubV) return sendJson(res, 200, { v: pubV, unchanged: true });
    const json = publicSnapshotJson();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(json) });
    res.end(json);
  }

  // --- 管理 ---

  function sessionToken(req) {
    return parseCookies(req)[SESSION_COOKIE];
  }

  function isAdmin(req) {
    return store.validateSession(sessionToken(req), pwFingerprint);
  }

  /** プロキシ（トンネル）を通らず、このPCから直接来た接続か */
  function isDirectLocal(req) {
    return isLoopback(req.socket.remoteAddress) && !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'] && !req.headers.forwarded;
  }

  /** ADMIN_ACCESS=local のとき、トンネル経由（インターネット側）からの管理操作を拒否する */
  function checkAdminAccess(req) {
    if (config.adminAccess === 'local' && !isDirectLocal(req)) {
      throw new HttpError(403, 'admin_local_only', '管理画面はサーバーを動かしているPCからだけ使えます（ADMIN_ACCESS=local）');
    }
  }

  function requireAdmin(req) {
    checkAdminAccess(req);
    if (!isAdmin(req)) throw new HttpError(401, 'unauthorized', 'ログインしてください');
  }

  function deviceMac(nonce) {
    return hmac(store.secret, 'admin-device|' + nonce);
  }

  /** 以前この管理画面にログインできたブラウザか（ac_dev クッキーの署名を確かめる。偽物・壊れたものは「知らない端末」） */
  function isKnownAdminDevice(req) {
    const v = parseCookies(req)[DEVICE_COOKIE];
    if (typeof v !== 'string' || v.length > 200) return false;
    const i = v.indexOf('.');
    if (i < 0) return false;
    const nonce = v.slice(0, i);
    const mac = v.slice(i + 1);
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !mac) return false;
    return safeEqual(mac, deviceMac(nonce));
  }

  function setAdminDeviceCookie(req, res) {
    const nonce = randomId(18);
    appendSetCookie(
      res,
      serializeCookie(DEVICE_COOKIE, `${nonce}.${deviceMac(nonce)}`, {
        maxAge: DEVICE_COOKIE_MAX_AGE_SEC,
        sameSite: 'Strict',
        httpOnly: true,
        secure: cookieSecure(req),
        path: '/api/admin',
      }),
    );
  }

  async function adminLogin(req, res) {
    checkAdminAccess(req);
    const ci = clientInfo(req);
    const body = await readJson(req, 4 * 1024);
    // 接続元ごとの制限は全員に効かせる
    const l = limits.login.check(ci.ipKey);
    // 全体の失敗回数による制限（多数の IP からの総当たり対策）は、このPCから直接の接続と、
    // 以前ログインに成功したブラウザ（ac_dev クッキー）以外に効かせる。攻撃中でも配信者が締め出されないように
    const exempt = isDirectLocal(req) || isKnownAdminDevice(req);
    const g = exempt ? { ok: true, retryAfterMs: 0 } : limits.loginGlobal.check('all');
    if (!g.ok || !l.ok) {
      const sec = Math.ceil(Math.max(g.retryAfterMs, l.retryAfterMs) / 1000);
      throw new HttpError(429, 'rate_limited', `ログインの試行が多すぎます。${sec}秒ほど待ってください`, { retryAfter: sec });
    }
    const pw = typeof body.password === 'string' ? body.password : '';
    if (!pw || !safeEqual(pw, adminPassword)) {
      limits.login.take(ci.ipKey);
      limits.loginGlobal.take('all');
      await delay(400);
      throw new HttpError(401, 'bad_password', 'パスワードが違います');
    }
    const { token, maxAgeSec } = store.createSession(pwFingerprint);
    appendSetCookie(res, serializeCookie(SESSION_COOKIE, token, { maxAge: maxAgeSec, sameSite: 'Strict', httpOnly: true, secure: cookieSecure(req) }));
    // ログアウトしても消さない（次回のログインで全体の制限を受けないように）
    setAdminDeviceCookie(req, res);
    sendJson(res, 200, { ok: true });
  }

  async function adminLogout(req, res) {
    await readJson(req, 1024).catch(() => ({}));
    const token = sessionToken(req);
    if (token) {
      store.deleteSession(token);
      adminHub.closeWhere((c) => c.meta.token === token);
    }
    appendSetCookie(res, serializeCookie(SESSION_COOKIE, '', { maxAge: 0, sameSite: 'Strict', httpOnly: true, secure: cookieSecure(req) }));
    sendJson(res, 200, { ok: true });
  }

  function adminStream(req, res) {
    requireAdmin(req);
    const ci = clientInfo(req);
    const r = adminHub.add(req, res, { key: ci.ipKey, meta: { token: sessionToken(req) } });
    if (r.error) throw new HttpError(429, r.error, '接続数の上限に達しています');
    adminHub.send(r.client, 'init', adminSnapshot());
  }

  function adminPoll(req, res, query) {
    requireAdmin(req);
    if (Number(query.get('v')) === adminV) return sendJson(res, 200, { v: adminV, unchanged: true });
    sendJson(res, 200, adminSnapshot());
  }

  /** 接続元IPの判定が正しいか確かめるための情報（管理者本人の接続について） */
  function adminDiag(req, res) {
    requireAdmin(req);
    const ci = clientInfo(req);
    sendJson(res, 200, {
      ok: true,
      trustProxy: config.trustProxy,
      remoteAddress: ci.remote,
      cfConnectingIp: firstHeader(req, 'cf-connecting-ip') || null,
      xForwardedFor: parseXff(req.headers['x-forwarded-for']),
      xForwardedProto: firstHeader(req, 'x-forwarded-proto') || null,
      detectedIp: ci.ip,
      viaProxy: ci.viaProxy,
      https: ci.https,
      host: config.host,
      adminAccess: config.adminAccess,
    });
  }

  function idsFrom(body) {
    const ids = Array.isArray(body.ids) ? body.ids : body.id != null ? [body.id] : [];
    if (ids.length === 0 || ids.length > MAX_BATCH_IDS || !ids.every((x) => typeof x === 'string' && x.length <= 40)) {
      throw new HttpError(400, 'invalid_id', 'メッセージIDが不正です');
    }
    return ids;
  }

  async function adminAction(req, res) {
    requireAdmin(req);
    const body = await readJson(req, 64 * 1024);
    switch (body.type) {
      case 'approve': {
        const n = changeStatuses(idsFrom(body), 'approved');
        return sendJson(res, 200, { ok: true, changed: n });
      }
      case 'hide': {
        const n = changeStatuses(idsFrom(body), 'hidden');
        return sendJson(res, 200, { ok: true, changed: n });
      }
      case 'spotlight': {
        const [id] = idsFrom(body);
        const r = store.setSpotlight(id);
        if (!r.ok) throw new HttpError(409, 'not_approved', '表示中のメッセージだけを大きく表示できます');
        if (r.changed) {
          bumpPublic('spotlight', { message: publicMessage(r.msg) });
          bumpAdmin('spotlight', { spotlightId: id });
        }
        return sendJson(res, 200, { ok: true });
      }
      case 'unspotlight': {
        store.setSpotlight(null);
        // 変化がなくても配る（通知を取りこぼして表示が残っている画面も消えるように）
        bumpPublic('spotlight', { message: null });
        bumpAdmin('spotlight', { spotlightId: null });
        return sendJson(res, 200, { ok: true });
      }
      case 'ban': {
        const [id] = idsFrom(body);
        const msg = store.getMessage(id);
        if (!msg) throw new HttpError(404, 'not_found', 'メッセージが見つかりません（古いメッセージは消えています）');
        if (!Object.prototype.hasOwnProperty.call(BAN_DURATIONS, body.duration)) throw new HttpError(400, 'invalid_duration', 'BAN期間が不正です');
        const ban = store.addBan({ ipKey: msg.ipKey, cidKey: msg.cidKey, authorId: msg.authorId, sample: msg.text, durationMs: BAN_DURATIONS[body.duration] });
        if (body.purge !== false) {
          const ids = store
            .messagesByAuthorOf(msg)
            .filter((m) => m.status !== 'hidden')
            .map((m) => m.id);
          changeStatuses(ids, 'hidden');
        }
        broadcastAdminInit();
        return sendJson(res, 200, { ok: true, banId: ban.id });
      }
      case 'unban': {
        if (typeof body.banId !== 'string') throw new HttpError(400, 'invalid_id', 'BAN IDが不正です');
        if (!store.removeBan(body.banId)) throw new HttpError(404, 'not_found', 'BANが見つかりません');
        broadcastAdminInit();
        return sendJson(res, 200, { ok: true });
      }
      case 'clear': {
        store.clearMessages();
        broadcastPublicInit();
        broadcastAdminInit();
        return sendJson(res, 200, { ok: true });
      }
      default:
        throw new HttpError(400, 'unknown_action', '不明な操作です');
    }
  }

  const DISPLAY_KEYS = ['allowNames', 'defaultName', 'showIdPublic'];

  async function adminSettings(req, res) {
    requireAdmin(req);
    const body = await readJson(req, 256 * 1024);
    let clean;
    try {
      clean = store.updateSettings(body.settings ?? body);
    } catch (err) {
      if (err instanceof ValidationError) throw new HttpError(400, 'invalid_setting', err.message, { field: err.field });
      throw err;
    }
    if (DISPLAY_KEYS.some((k) => k in clean)) broadcastPublicInit();
    else bumpPublic('settings', { settings: publicSettings() });
    bumpAdmin('settings', { settings: store.settings });
    sendJson(res, 200, { ok: true, settings: store.settings });
  }

  // ---------- ルーティング ----------

  async function handle(req, res) {
    securityHeaders(res);
    const { pathname, query } = splitUrl(req.url);
    const method = req.method;

    if (method === 'GET' || method === 'HEAD') {
      if (pathname === '/healthz') return sendJson(res, 200, { ok: true });
      if (pathname === '/api/stream') return publicStream(req, res, query);
      if (pathname === '/api/poll') return publicPoll(req, res, query);
      if (pathname === '/api/admin/me') {
        checkAdminAccess(req);
        return sendJson(res, 200, { authenticated: isAdmin(req) });
      }
      if (pathname === '/api/admin/diag') return adminDiag(req, res);
      if (pathname === '/api/admin/stream') return adminStream(req, res);
      if (pathname === '/api/admin/poll') return adminPoll(req, res, query);
      if (relays && pathname.startsWith('/api/relay/')) {
        checkAdminAccess(req);
        const handled = await relays.handleGet(req, res, pathname, query, { isAdmin: isAdmin(req), clientInfo: clientInfo(req) });
        if (handled !== false) return undefined;
      }
      const asset = assets.get(pathname);
      if (asset && pathname === '/admin' && config.adminAccess === 'local' && !isDirectLocal(req)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('管理画面はサーバーを動かしているPCからだけ開けます（ADMIN_ACCESS=local）');
      }
      if (asset) {
        if (pathname === '/') ensureCid(req, res);
        return serveAsset(req, res, asset);
      }
      if (pathname === '/overlay/' || pathname === '/admin/') {
        res.writeHead(301, { Location: pathname.slice(0, -1) });
        return res.end();
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(301, { Location: '/static/icon.svg' });
        return res.end();
      }
      throw new HttpError(404, 'not_found', 'ページが見つかりません');
    }

    if (method === 'POST') {
      checkSameOrigin(req);
      if (pathname === '/api/post') return postMessage(req, res);
      if (pathname === '/api/admin/login') return adminLogin(req, res);
      if (pathname === '/api/admin/logout') return adminLogout(req, res);
      if (pathname === '/api/admin/action') return adminAction(req, res);
      if (pathname === '/api/admin/settings') return adminSettings(req, res);
      if (relays && pathname.startsWith('/api/relay/')) {
        requireAdmin(req);
        const body = await readJson(req, 16 * 1024);
        const result = await relays.handlePost(pathname, body);
        if (result !== false) return sendJson(res, 200, { ok: true, ...result, relays: relays.status() });
      }
      throw new HttpError(404, 'not_found', '見つかりません');
    }

    res.setHeader('Allow', 'GET, HEAD, POST');
    throw new HttpError(405, 'method_not_allowed', '許可されていないメソッドです');
  }

  function onError(res, err) {
    if (err instanceof HttpError) {
      const headers = {};
      if (err.extra && err.extra.retryAfter) headers['Retry-After'] = String(err.extra.retryAfter);
      if (err.status === 413) headers.Connection = 'close';
      return sendJson(res, err.status, { ok: false, error: err.code, message: err.message, ...(err.extra || {}) }, headers);
    }
    if (err && err.relayError) {
      return sendJson(res, 400, { ok: false, error: 'relay_error', message: err.message, relays: relays ? relays.status() : null });
    }
    logger.error('[error]', err);
    return sendJson(res, 500, { ok: false, error: 'internal', message: 'サーバーでエラーが発生しました' });
  }

  const server = http.createServer((req, res) => {
    Promise.resolve()
      .then(() => handle(req, res))
      .catch((err) => onError(res, err));
  });
  server.headersTimeout = 20000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 30000;

  // ---------- 定期処理 ----------

  let lastStatsJson = '';
  function maintain(now = Date.now()) {
    for (const b of Object.values(limits)) {
      if (b instanceof Cooldown) b.sweep(3600 * 1000, now);
      else b.sweep(now);
    }
    for (const [k, list] of recentTexts) {
      if (!list.some((r) => now - r.at < DUPLICATE_WINDOW_MS)) recentTexts.delete(k);
    }
    for (const [k, p] of pollers) if (now - p.at > 60000) pollers.delete(k);
    if (store.pruneBans(now) > 0) broadcastAdminInit();
    // ログアウト・期限切れのセッションの接続を切る
    adminHub.closeWhere((c) => !store.validateSession(c.meta.token, pwFingerprint, now));
    const st = stats();
    const json = JSON.stringify(st);
    if (json !== lastStatsJson) {
      lastStatsJson = json;
      // バージョンも進める（ポーリング中の管理画面にも接続数や警告の変化が届くように）
      bumpAdmin('stats', { stats: st });
    }
  }
  const maintenance = setInterval(() => maintain(), 5000);
  maintenance.unref?.();

  function listen(port = config.port, host = config.host) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve(server.address());
      });
    });
  }

  async function close() {
    clearInterval(maintenance);
    publicHub.close();
    adminHub.close();
    if (relays) await relays.close();
    const closed = new Promise((r) => server.close(() => r()));
    server.closeAllConnections?.();
    await closed;
    await store.close();
  }

  return {
    server,
    store,
    listen,
    close,
    adminPassword,
    passwordGenerated,
    relays,
    _internals: { publicHub, adminHub, limits, warnings, clientInfo, maintain },
  };
}

module.exports = { createApp, splitUrl, parseXff };
