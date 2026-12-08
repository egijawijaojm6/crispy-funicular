import { connectLive, postJson, formatTime, h } from './live.js';
import { renderRelays } from './admin-relay.js';

const $ = (id) => document.getElementById(id);

const state = {
  v: 0,
  boot: null,
  settings: null,
  messages: new Map(),
  spotlightId: null,
  bans: [],
  stats: null,
  relays: null,
  envPublicUrl: '',
  filter: 'all',
  search: '',
  sound: localStorage.getItem('anon-admin-sound') || 'pending', // off | pending | all
  live: null,
  initialized: false,
};

// ---------- 共通 ----------

let toastTimer = null;
function toast(msg, { error = false, ms = 2600 } = {}) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('is-error', error);
  t.classList.add('is-show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('is-show'), ms);
}

async function act(body, okMsg) {
  try {
    const r = await postJson('/api/admin/action', body);
    if (okMsg) toast(okMsg);
    state.live?.refresh();
    return r;
  } catch (err) {
    handleError(err);
    return null;
  }
}

async function saveSettings(patch, okMsg = '保存しました') {
  try {
    const r = await postJson('/api/admin/settings', { settings: patch });
    // 編集途中のほかのフォームは上書きしない（送信したフォームは submit 側で入れ直す）
    applySettings(r.settings);
    if (okMsg) toast(okMsg);
    state.live?.refresh();
    return true;
  } catch (err) {
    handleError(err);
    return false;
  }
}

function handleError(err) {
  if (err.status === 401) {
    showLogin();
    return;
  }
  toast(err.message, { error: true, ms: 4500 });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('コピーしました');
  } catch {
    toast('コピーできませんでした。手動で選択してコピーしてください', { error: true });
  }
}

// ---------- 通知音 ----------

let audioCtx = null;
function beep() {
  try {
    audioCtx ||= new AudioContext();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'sine';
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.18, audioCtx.currentTime + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.25);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.26);
  } catch {
    /* ignore */
  }
}

/** 新しく届いたメッセージで通知音を鳴らすか（ベルの設定しだい） */
function wantsBeep(m) {
  return state.sound === 'all' || (state.sound === 'pending' && m.status === 'pending');
}

const SOUND_LABEL = { off: '🔕 通知音なし', pending: '🔔 承認待ちのみ', all: '🔔 すべて' };
function renderSoundBtn() {
  $('sound-btn').textContent = SOUND_LABEL[state.sound] || SOUND_LABEL.pending;
}
$('sound-btn').addEventListener('click', () => {
  const order = ['pending', 'all', 'off'];
  state.sound = order[(order.indexOf(state.sound) + 1) % order.length];
  localStorage.setItem('anon-admin-sound', state.sound);
  renderSoundBtn();
  if (state.sound !== 'off') beep();
});

// ---------- メッセージ描画 ----------

const STATUS_LABEL = { approved: '表示中', pending: '承認待ち', hidden: '非表示' };

function banMenu(m) {
  const opts = [
    ['10m', '10分'],
    ['1h', '1時間'],
    ['24h', '24時間'],
    ['7d', '7日'],
    ['perm', '無期限'],
  ];
  const details = h(
    'details',
    { class: 'ban-menu' },
    h('summary', { class: 'btn btn-sm btn-danger', role: 'button' }, 'BAN'),
    h(
      'div',
      { class: 'ban-menu-pop' },
      h('small', null, 'この人の投稿を止め、過去の投稿も非表示にします'),
      ...opts.map(([d, label]) =>
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-sm',
            onclick: async () => {
              details.open = false;
              const r = await act({ type: 'ban', id: m.id, duration: d }, `ID:${m.authorId} を ${label} BANしました`);
              if (r) renderBans();
            },
          },
          label,
        ),
      ),
    ),
  );
  return details;
}

function messageItem(m, { isNew = false } = {}) {
  const spot = state.spotlightId === m.id;
  const actions = [];
  if (m.status === 'pending') {
    actions.push(h('button', { type: 'button', class: 'btn btn-sm btn-ok', onclick: () => act({ type: 'approve', id: m.id }) }, '承認'));
    actions.push(h('button', { type: 'button', class: 'btn btn-sm', onclick: () => act({ type: 'hide', id: m.id }) }, '非表示'));
  } else if (m.status === 'approved') {
    if (spot) actions.push(h('button', { type: 'button', class: 'btn btn-sm', onclick: () => act({ type: 'unspotlight' }) }, '大きく表示をやめる'));
    else actions.push(h('button', { type: 'button', class: 'btn btn-sm btn-primary', onclick: () => act({ type: 'spotlight', id: m.id }) }, '画面に大きく表示'));
    actions.push(h('button', { type: 'button', class: 'btn btn-sm', onclick: () => act({ type: 'hide', id: m.id }) }, '非表示'));
  } else {
    actions.push(h('button', { type: 'button', class: 'btn btn-sm', onclick: () => act({ type: 'approve', id: m.id }) }, '表示する'));
  }
  if (!m.banned) actions.push(banMenu(m));

  return h(
    'li',
    { class: `am st-${m.status}${spot ? ' is-spotlight' : ''}${isNew ? ' is-new' : ''}`, dataset: { id: m.id } },
    h(
      'div',
      { class: 'am-head' },
      h(
        'button',
        {
          type: 'button',
          class: 'am-id',
          title: 'このIDの投稿だけを表示',
          onclick: () => {
            $('search').value = m.authorId;
            state.search = m.authorId;
            renderAll();
          },
        },
        `ID:${m.authorId}`,
      ),
      m.name ? h('span', { class: 'am-name' }, m.name) : null,
      h('time', { datetime: new Date(m.createdAt).toISOString() }, formatTime(m.createdAt)),
      state.filter === 'all' ? h('span', { class: 'tag is-status' }, STATUS_LABEL[m.status]) : null,
      ...m.flags.map((f) => h('span', { class: 'tag is-flag' }, f)),
      m.banned ? h('span', { class: 'tag is-ban' }, 'BAN中') : null,
    ),
    h('div', { class: 'am-text' }, m.text),
    h('div', { class: 'am-actions' }, ...actions),
  );
}

function matchesFilter(m) {
  if (state.filter !== 'all' && m.status !== state.filter) return false;
  if (state.search) {
    const q = state.search.toLowerCase();
    if (!m.text.toLowerCase().includes(q) && !m.authorId.toLowerCase().includes(q) && !(m.name || '').toLowerCase().includes(q)) return false;
  }
  return true;
}

function sortedMessages() {
  return [...state.messages.values()].sort((a, b) => a.seq - b.seq);
}

function renderPending() {
  const pending = sortedMessages().filter((m) => m.status === 'pending');
  $('pending-list').replaceChildren(...pending.map((m) => messageItem(m)));
  renderPendingCount(pending.length);
}

/** 承認待ちの件数（バッジ・ボタン・タブのタイトル） */
function renderPendingCount(n) {
  $('pending-empty').hidden = n > 0;
  const count = $('pending-count');
  count.textContent = String(n);
  count.classList.toggle('is-hot', n > 0);
  $('approve-all').disabled = n === 0;
  const title = state.settings ? state.settings.title : '匿名チャット';
  document.title = `${n ? `(${n}) ` : ''}管理画面 - ${title}`;
}

function renderList() {
  const list = sortedMessages().filter(matchesFilter).reverse();
  $('all-list').replaceChildren(...list.map((m) => messageItem(m)));
  $('all-empty').hidden = list.length > 0;
  $('all-empty').textContent = state.messages.size === 0 ? 'メッセージはまだありません' : '該当するメッセージはありません';
}

function renderSpotlight() {
  const m = state.spotlightId ? state.messages.get(state.spotlightId) : null;
  $('spotlight-box').hidden = !m;
  if (m) $('spotlight-text').textContent = m.text;
}

function renderAll() {
  renderPending();
  renderList();
  renderSpotlight();
}

/**
 * 一覧の中の、seq の順番どおりの位置に要素を入れる。
 * 「すべて」の一覧は新しい順、承認待ちは古い順に並んでいる
 */
function insertSorted(list, el, m, { newestFirst }) {
  for (const c of list.children) {
    const seq = state.messages.get(c.dataset.id)?.seq;
    if (seq !== undefined && (newestFirst ? seq < m.seq : seq > m.seq)) {
      list.insertBefore(el, c);
      return;
    }
  }
  list.append(el);
}

/** 1件の追加・更新を差分で反映（開いているBANメニューなどを壊さないため） */
function upsertMessage(m, { isNew = false } = {}) {
  state.messages.set(m.id, m);
  const sel = `[data-id="${CSS.escape(m.id)}"]`;
  // 一覧
  const existing = $('all-list').querySelector(sel);
  if (matchesFilter(m)) {
    const el = messageItem(m, { isNew });
    if (existing) existing.replaceWith(el);
    else insertSorted($('all-list'), el, m, { newestFirst: true });
  } else if (existing) {
    existing.remove();
  }
  $('all-empty').hidden = $('all-list').children.length > 0;
  // 承認待ち
  const pend = $('pending-list').querySelector(sel);
  if (m.status === 'pending') {
    const el = messageItem(m, { isNew });
    if (pend) pend.replaceWith(el);
    else insertSorted($('pending-list'), el, m, { newestFirst: false });
  } else if (pend) {
    pend.remove();
  }
  renderPendingCount($('pending-list').children.length);
}

/**
 * 全体の状態（ポーリングの応答・SSE の再接続）を、いまの表示との差分で反映する。
 * 全部を描き直すと開いている BAN メニューが閉じ、新着の通知音やハイライトも出ないため。
 */
function applyMessagesDiff(messages, spotlightId) {
  // 新着かどうかの基準：反映する前に手元にあったいちばん新しいメッセージ
  let newestSeq = -Infinity;
  for (const m of state.messages.values()) newestSeq = Math.max(newestSeq, m.seq);
  const next = new Map(messages.map((m) => [m.id, m]));
  // なくなったもの（消去・古いものの切り捨て）
  for (const id of [...state.messages.keys()]) {
    if (next.has(id)) continue;
    state.messages.delete(id);
    const sel = `[data-id="${CSS.escape(id)}"]`;
    $('all-list').querySelector(sel)?.remove();
    $('pending-list').querySelector(sel)?.remove();
  }
  const prevSpot = state.spotlightId;
  state.spotlightId = spotlightId;
  const spotChanged = (id) => prevSpot !== spotlightId && (id === prevSpot || id === spotlightId);
  const fresh = [];
  for (const m of [...next.values()].sort((a, b) => a.seq - b.seq)) {
    const old = state.messages.get(m.id);
    if (!old) {
      // 手元にない古いもの（例：手元では切り捨てたが、大きく表示中なのでサーバーが送り直してきたもの）は
      // 新着ではないので、ハイライトも通知音もなしで順番どおりの位置に入れる
      if (m.seq > newestSeq) fresh.push(m);
      else upsertMessage(m);
    } else if (spotChanged(m.id) || JSON.stringify(old) !== JSON.stringify(m)) {
      upsertMessage(m);
    }
  }
  // 手元のどれよりも新しいものだけを新着として扱う（SSE の 'message' と同じ）
  for (const m of fresh) upsertMessage(m, { isNew: true });
  if (fresh.some(wantsBeep)) beep();
  renderSpotlight();
  $('all-empty').hidden = $('all-list').children.length > 0;
  $('all-empty').textContent = state.messages.size === 0 ? 'メッセージはまだありません' : '該当するメッセージはありません';
  renderPendingCount($('pending-list').children.length);
}

function trimMessages() {
  const MAX = 600;
  const extra = state.messages.size - MAX;
  if (extra <= 0) return;
  // 大きく表示中のものは残す（サーバーも古くても送ってくるので、消すと次の全体更新で戻ってくるだけ）
  const oldest = sortedMessages()
    .filter((m) => m.id !== state.spotlightId)
    .slice(0, extra);
  for (const m of oldest) {
    state.messages.delete(m.id);
    document.querySelectorAll(`[data-id="${CSS.escape(m.id)}"]`).forEach((el) => el.remove());
  }
}

// ---------- BAN ----------

function renderBans() {
  const list = $('ban-list');
  const now = Date.now();
  list.replaceChildren(
    ...state.bans
      .slice()
      .reverse()
      .map((b) =>
        h(
          'li',
          { class: 'ban-item' },
          h(
            'div',
            { class: 'ban-item-main' },
            h('div', null, h('b', null, `ID:${b.authorId}`), ' ', h('span', { class: 'note' }, b.until ? `あと${formatRemaining(b.until - now)}` : '無期限')),
            h('div', { class: 'ban-item-sample', title: b.sample }, b.sample),
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-sm',
              onclick: () => act({ type: 'unban', banId: b.id }, 'BANを解除しました'),
            },
            '解除',
          ),
        ),
      ),
  );
  $('ban-empty').hidden = state.bans.length > 0;
  $('ban-count').textContent = String(state.bans.length);
}

function formatRemaining(ms) {
  const min = Math.max(1, Math.ceil(ms / 60000));
  if (min < 60) return `${min}分`;
  const hr = Math.ceil(min / 60);
  if (hr < 48) return `${hr}時間`;
  return `${Math.ceil(hr / 24)}日`;
}

// ---------- 設定 ----------

const dirtyForms = new Set();

function fillForm(form, settings) {
  for (const key of form.dataset.keys.split(',')) {
    const el = form.elements.namedItem(key);
    if (!el) continue;
    const v = settings[key];
    if (el.type === 'checkbox') el.checked = Boolean(v);
    else if (key === 'ngWords') el.value = (v || []).join('\n');
    else el.value = v ?? '';
  }
}

function readForm(form) {
  const patch = {};
  for (const key of form.dataset.keys.split(',')) {
    const el = form.elements.namedItem(key);
    if (!el) continue;
    if (el.type === 'checkbox') patch[key] = el.checked;
    else if (el.type === 'number') patch[key] = el.value === '' ? NaN : Number(el.value);
    else if (key === 'ngWords') patch[key] = el.value.split('\n');
    else patch[key] = el.value;
  }
  return patch;
}

function applySettings(s, { force = false } = {}) {
  state.settings = s;
  $('brand-title').textContent = s.title;
  $('open-toggle').checked = s.open;
  $('open-label').textContent = s.open ? '受付中' : '受付停止中';
  for (const b of document.querySelectorAll('.seg-btn')) {
    const active = b.dataset.mode === s.mode;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-checked', String(active));
  }
  for (const form of document.querySelectorAll('.settings-form')) {
    if (force || !dirtyForms.has(form.id)) {
      fillForm(form, s);
      dirtyForms.delete(form.id);
    }
  }
  renderShare();
}

for (const form of document.querySelectorAll('.settings-form')) {
  form.addEventListener('input', () => dirtyForms.add(form.id));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    const ok = await saveSettings(readForm(form));
    btn.disabled = false;
    if (ok) {
      dirtyForms.delete(form.id);
      fillForm(form, state.settings);
    }
  });
}

$('open-toggle').addEventListener('change', (e) => {
  saveSettings({ open: e.target.checked }, e.target.checked ? '投稿の受付を開始しました' : '投稿の受付を停止しました');
});

for (const b of document.querySelectorAll('.seg-btn')) {
  b.addEventListener('click', () => {
    if (state.settings && state.settings.mode === b.dataset.mode) return;
    saveSettings({ mode: b.dataset.mode }, b.dataset.mode === 'manual' ? '承認制にしました（承認したものだけ表示されます）' : '自動表示にしました');
  });
}

// ---------- 共有・OBS ----------

function viewerUrl() {
  const s = state.settings;
  return (s && s.publicUrl) || state.envPublicUrl || location.origin;
}

function isLocalOrigin(url) {
  try {
    const u = new URL(url);
    return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(u.hostname);
  } catch {
    return false;
  }
}

let pinEdited = false;
function renderShare() {
  const url = `${viewerUrl()}/`;
  $('viewer-url').value = url;
  const warn = $('viewer-url-warn');
  if (isLocalOrigin(url)) {
    warn.hidden = false;
    warn.textContent = 'このURLはあなたのPC内でしか開けません。トンネルやホスティングで公開したURLを「視聴者ページの表示 → 公開URL」に設定してください。';
  } else {
    warn.hidden = true;
  }
  if (!pinEdited) {
    $('pin-text').value = `【匿名でコメントできます】\n${url}\n※ ルールを守って使ってね（誹謗中傷・個人情報・宣伝は表示されません）`;
  }
  renderOverlayUrl();
}

$('pin-text').addEventListener('input', () => {
  pinEdited = true;
});

for (const btn of document.querySelectorAll('[data-copy]')) {
  btn.addEventListener('click', () => copyText($(btn.dataset.copy).value));
}

const OV_KEYS = ['ov-content', 'ov-theme', 'ov-size', 'ov-max', 'ov-timeout', 'ov-align', 'ov-pos', 'ov-sppos', 'ov-name'];

function loadOverlayPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem('anon-admin-overlay') || '{}');
    for (const k of OV_KEYS) {
      if (!(k in saved)) continue;
      const el = $(k);
      if (el.type === 'checkbox') el.checked = Boolean(saved[k]);
      else el.value = saved[k];
    }
  } catch {
    /* ignore */
  }
}

function saveOverlayPrefs() {
  const o = {};
  for (const k of OV_KEYS) {
    const el = $(k);
    o[k] = el.type === 'checkbox' ? el.checked : el.value;
  }
  localStorage.setItem('anon-admin-overlay', JSON.stringify(o));
}

function overlayParams() {
  const p = new URLSearchParams();
  const content = $('ov-content').value;
  if (content === 'feed') p.set('spotlight', '0');
  if (content === 'spotlight') p.set('feed', '0');
  const add = (key, id, def) => {
    const v = $(id).value;
    if (v !== '' && v !== def) p.set(key, v);
  };
  add('theme', 'ov-theme', 'bubble');
  add('size', 'ov-size', '28');
  add('max', 'ov-max', '6');
  add('timeout', 'ov-timeout', '60');
  add('align', 'ov-align', 'left');
  add('pos', 'ov-pos', 'bottom');
  add('sppos', 'ov-sppos', 'top');
  if (!$('ov-name').checked) p.set('name', '0');
  return p;
}

let previewTimer = null;
function renderOverlayUrl() {
  const p = overlayParams();
  const qs = p.toString();
  // OBS は同じPCで動かすことが多いので、管理画面を開いているURLを基準にする
  $('overlay-url').value = `${location.origin}/overlay${qs ? `?${qs}` : ''}`;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    p.set('demo', '1');
    const src = `/overlay?${p.toString()}`;
    const frame = $('ov-preview');
    if (frame.getAttribute('src') !== src) frame.setAttribute('src', src);
  }, 250);
}

for (const k of OV_KEYS) {
  $(k).addEventListener('input', () => {
    saveOverlayPrefs();
    renderOverlayUrl();
  });
}

const previewBox = document.querySelector('.preview');
new ResizeObserver(() => {
  const frame = $('ov-preview');
  frame.style.transform = `scale(${previewBox.clientWidth / 1920})`;
}).observe(previewBox);

// ---------- その他の操作 ----------

$('approve-all').addEventListener('click', () => {
  const ids = sortedMessages()
    .filter((m) => m.status === 'pending')
    .map((m) => m.id);
  if (ids.length) act({ type: 'approve', ids }, `${ids.length}件を承認しました`);
});

$('unspotlight').addEventListener('click', () => act({ type: 'unspotlight' }));

$('diag-btn').addEventListener('click', async () => {
  const out = $('diag-out');
  try {
    const r = await fetch('/api/admin/diag', { cache: 'no-store' });
    const d = await r.json();
    if (!r.ok) throw new Error(d.message || `HTTP ${r.status}`);
    const tp = d.trustProxy.mode === 'xff' ? `X-Forwarded-For の右から${d.trustProxy.hops}番目` : { auto: 'auto（このPC経由のときだけ信頼）', none: '信頼しない', cloudflare: 'CF-Connecting-IP' }[d.trustProxy.mode];
    out.textContent = [
      `あなたの接続元として判定されたIP: ${d.detectedIp}`,
      `プロキシ経由と判定: ${d.viaProxy ? 'はい' : 'いいえ'} / HTTPS: ${d.https ? 'はい' : 'いいえ'}`,
      `TRUST_PROXY: ${tp}`,
      `直接の接続元: ${d.remoteAddress}`,
      `CF-Connecting-IP: ${d.cfConnectingIp || '(なし)'}`,
      `X-Forwarded-For: ${d.xForwardedFor.length ? d.xForwardedFor.join(', ') : '(なし)'}`,
      '',
      '「判定されたIP」があなたの実際のIP（スマホ回線なら回線のIP）になっていれば正常です。',
      'サーバーやプロキシのIPになっている場合は README の TRUST_PROXY の説明を見て設定してください。',
    ].join('\n');
    out.hidden = false;
  } catch (err) {
    handleError(err);
  }
});

$('clear-all').addEventListener('click', () => {
  if (confirm('すべてのメッセージを消去します（配信画面・視聴者ページからも消えます）。よろしいですか？')) {
    act({ type: 'clear' }, 'すべて消去しました');
  }
});

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    state.filter = tab.dataset.filter;
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('is-active', t === tab);
    renderList();
  });
}

$('search').addEventListener('input', (e) => {
  state.search = e.target.value.trim();
  renderList();
});

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if ($('app-view').hidden) return;
  const first = sortedMessages().find((m) => m.status === 'pending');
  if (!first) return;
  const key = e.key.toLowerCase();
  if (key === 'a') {
    e.preventDefault();
    act({ type: 'approve', id: first.id });
  } else if (key === 'h') {
    e.preventDefault();
    act({ type: 'hide', id: first.id });
  }
});

// ---------- 状態・警告 ----------

function renderStats() {
  const st = state.stats;
  if (!st) return;
  $('stat-viewers').textContent = String(st.viewers);
  $('stat-overlays').textContent = String(st.overlays);
  $('warnings').replaceChildren(...(st.warnings || []).map((w) => h('div', { class: 'warn' }, w)));
}

function renderConn(s) {
  const pill = $('conn-pill');
  pill.className = 'pill';
  if (s === 'live') {
    pill.classList.add('is-ok');
    pill.textContent = 'リアルタイム';
  } else if (s === 'polling') {
    pill.classList.add('is-ok');
    pill.textContent = '接続中（定期更新）';
  } else if (s === 'offline') {
    pill.classList.add('is-danger');
    pill.textContent = '再接続中…';
  } else {
    pill.textContent = '接続中…';
  }
}

// ---------- 受信 ----------

// OAuth（Twitch / Google）から戻ってきたときの結果
const relayNotice = (() => {
  const q = new URLSearchParams(location.search);
  if (!q.has('relay')) return null;
  history.replaceState(null, '', '/admin');
  return { name: q.get('relay'), ok: q.get('result') === 'ok' };
})();

function showRelayNotice() {
  if (!relayNotice || relayNotice.shown) return;
  relayNotice.shown = true;
  const panel = $('relay-panel');
  panel.open = true;
  setTimeout(() => panel.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
  const st = state.relays && state.relays[relayNotice.name];
  const label = relayNotice.name === 'youtube' ? 'YouTube' : 'Twitch';
  if (relayNotice.ok) toast(`${label} のアカウントを接続しました。次に転送先を設定してください`, { ms: 5000 });
  else toast(`${label} の接続に失敗しました: ${(st && st.lastError && st.lastError.message) || '不明なエラー'}`, { error: true, ms: 7000 });
}

function onInit(d) {
  const firstTime = !state.initialized;
  // 同じサーバー起動のあいだは差分で反映する（ポーリングでは更新がいつもこの形で届く）。
  // 描き直すのは最初の1回と、サーバーが再起動して連番が振り直されたときだけ
  const sameBoot = !firstTime && d.boot === state.boot;
  state.initialized = true;
  state.v = d.v;
  state.boot = d.boot;
  state.envPublicUrl = d.envPublicUrl || '';
  state.bans = d.bans;
  state.stats = d.stats;
  state.relays = d.relays;
  applySettings(d.settings, { force: firstTime });
  if (sameBoot) {
    applyMessagesDiff(d.messages, d.spotlightId);
  } else {
    state.messages = new Map(d.messages.map((m) => [m.id, m]));
    state.spotlightId = d.spotlightId;
    renderAll();
  }
  renderBans();
  renderStats();
  renderRelayPanel();
  showRelayNotice();
}

function onEvent(name, d) {
  switch (name) {
    case 'message': {
      const m = d.message;
      upsertMessage(m, { isNew: true });
      trimMessages();
      if (wantsBeep(m)) beep();
      break;
    }
    case 'update': {
      for (const m of d.messages) upsertMessage(m);
      if (d.spotlightId !== undefined && d.spotlightId !== state.spotlightId) {
        state.spotlightId = d.spotlightId;
        renderList();
        renderSpotlight();
      }
      break;
    }
    case 'spotlight': {
      state.spotlightId = d.spotlightId;
      renderList();
      renderSpotlight();
      break;
    }
    case 'settings':
      applySettings(d.settings);
      renderPending();
      break;
    case 'stats':
      state.stats = d.stats;
      renderStats();
      break;
    case 'relays':
      state.relays = d.relays;
      renderRelayPanel();
      break;
    default:
      break;
  }
}

function renderRelayPanel() {
  renderRelays($('relay-body'), state.relays, {
    toast,
    handleError,
    onUpdate(relays) {
      state.relays = relays;
      renderRelayPanel();
    },
  });
}

// ---------- ログイン ----------

function showLogin() {
  state.live?.stop();
  state.live = null;
  $('app-view').hidden = true;
  $('login-view').hidden = false;
  $('login-password').focus();
}

function startApp() {
  $('login-view').hidden = true;
  $('app-view').hidden = false;
  renderSoundBtn();
  loadOverlayPrefs();
  renderOverlayUrl();
  state.live?.stop();
  state.live = connectLive({
    streamUrl: '/api/admin/stream',
    keepAliveMs: 4 * 60 * 1000,
    pollUrl: '/api/admin/poll',
    events: ['message', 'update', 'spotlight', 'settings', 'stats', 'relays'],
    onInit,
    onEvent,
    onStatus: renderConn,
    onHttpError(res) {
      if (res.status === 401) {
        showLogin();
        return true;
      }
      return false;
    },
    onClosed() {
      // ストリームが HTTP エラーで閉じた：ログイン切れか確認
      fetch('/api/admin/me', { cache: 'no-store' })
        .then((r) => r.json())
        .then((d) => {
          if (!d.authenticated) showLogin();
        })
        .catch(() => {});
      return true;
    },
  });
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('login-error');
  err.textContent = '';
  const btn = e.target.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    await postJson('/api/admin/login', { password: $('login-password').value });
    $('login-password').value = '';
    startApp();
  } catch (ex) {
    err.textContent = ex.message;
  } finally {
    btn.disabled = false;
  }
});

$('logout-btn').addEventListener('click', async () => {
  try {
    await postJson('/api/admin/logout', {});
  } catch {
    /* ignore */
  }
  showLogin();
});

// BANの残り時間表示を更新
setInterval(() => {
  if (!$('app-view').hidden) renderBans();
}, 60000);

(async () => {
  try {
    const r = await fetch('/api/admin/me', { cache: 'no-store' });
    const d = await r.json();
    if (d.authenticated) startApp();
    else showLogin();
  } catch {
    showLogin();
  }
})();
