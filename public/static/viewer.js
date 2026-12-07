import { connectLive, postJson, formatTime, h } from './live.js';

const MAX_FEED = 150;
const $ = (id) => document.getElementById(id);

const els = {
  title: $('title'),
  status: $('status-pill'),
  desc: $('description'),
  rulesBox: $('rules-box'),
  rules: $('rules'),
  feedWrap: $('feed-wrap'),
  feed: $('feed'),
  empty: $('feed-empty'),
  jump: $('jump'),
  form: $('composer'),
  closed: $('closed-banner'),
  modeBanner: $('mode-banner'),
  name: $('name'),
  text: $('text'),
  send: $('send'),
  hint: $('hint'),
  counter: $('counter'),
  website: $('website'),
  toast: $('toast'),
};

const state = {
  settings: null,
  messages: new Map(), // id → message（seq 昇順で保持）
  spotlightId: null,
  mine: loadMine(),
  cooldownUntil: 0,
  sending: false,
  connection: 'connecting',
};

function loadMine() {
  try {
    return new Set(JSON.parse(sessionStorage.getItem('anon-mine') || '[]'));
  } catch {
    return new Set();
  }
}

function saveMine() {
  try {
    sessionStorage.setItem('anon-mine', JSON.stringify([...state.mine].slice(-50)));
  } catch {
    /* ignore */
  }
}

// ---------- 表示 ----------

let toastTimer = null;
function toast(msg, { error = false, ms = 3200 } = {}) {
  els.toast.textContent = msg;
  els.toast.classList.toggle('is-error', error);
  els.toast.classList.add('is-show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('is-show'), ms);
}

function charLength(s) {
  return [...s].length;
}

function normalizeInput(s) {
  return s.replace(/\s+/g, ' ').trim();
}

function applySettings(s) {
  state.settings = s;
  document.title = s.title;
  els.title.textContent = s.title;
  els.desc.textContent = s.description || '';
  els.rules.textContent = s.rules || '';
  els.rulesBox.hidden = !s.rules;
  els.name.hidden = !s.allowNames;
  els.name.placeholder = `名前（省略すると「${s.defaultName}」）`;
  els.closed.hidden = s.open;
  els.modeBanner.hidden = !(s.open && s.mode === 'manual');
  document.body.classList.toggle('no-feed', !s.publicFeed);
  if (!s.publicFeed && !document.querySelector('.v-feed-off')) {
    els.feedWrap.append(h('p', { class: 'v-feed-off' }, 'ここから送ったメッセージは配信者に届きます。配信画面で紹介されるかも？'));
  }
  if (s.publicFeed) document.querySelector('.v-feed-off')?.remove();
  updateComposer();
  renderStatus();
}

function renderStatus() {
  const s = state.settings;
  const pill = els.status;
  pill.className = 'pill';
  if (state.connection === 'offline') {
    pill.classList.add('is-warn');
    pill.textContent = '再接続中…';
  } else if (state.connection === 'connecting' && !s) {
    pill.textContent = '接続中…';
  } else if (s && !s.open) {
    pill.classList.add('is-danger');
    pill.textContent = '受付停止中';
  } else if (s) {
    pill.classList.add('is-ok');
    pill.textContent = s.mode === 'manual' ? '受付中（承認制）' : '受付中';
  }
}

function messageEl(m) {
  const mine = state.mine.has(m.id);
  const spot = state.spotlightId === m.id;
  return h(
    'li',
    { class: `v-msg${mine ? ' is-mine' : ''}${spot ? ' is-spotlight' : ''}`, dataset: { id: m.id } },
    h(
      'div',
      { class: 'v-msg-head' },
      h('span', { class: 'v-msg-name' }, m.name),
      m.authorId ? h('span', { class: 'v-msg-id' }, `ID:${m.authorId}`) : null,
      h('time', { datetime: new Date(m.at).toISOString() }, formatTime(m.at)),
      mine ? h('span', { class: 'v-badge' }, 'あなた') : null,
      spot ? h('span', { class: 'v-badge is-spotlight' }, '配信で紹介中') : null,
    ),
    h('div', { class: 'v-msg-text' }, m.text),
  );
}

function isNearBottom() {
  const w = els.feedWrap;
  return w.scrollHeight - w.scrollTop - w.clientHeight < 80;
}

function scrollToBottom() {
  els.feedWrap.scrollTop = els.feedWrap.scrollHeight;
  els.jump.hidden = true;
}

function renderAll() {
  const stick = isNearBottom();
  const items = [...state.messages.values()].sort((a, b) => a.seq - b.seq);
  els.feed.replaceChildren(...items.map(messageEl));
  els.empty.hidden = items.length > 0;
  if (stick) scrollToBottom();
}

function addMessage(m) {
  if (state.messages.has(m.id)) return;
  const stick = isNearBottom();
  state.messages.set(m.id, m);
  // 通常は末尾に追加。順序が前後した場合だけ全体を描き直す
  const last = els.feed.lastElementChild;
  const lastSeq = last ? state.messages.get(last.dataset.id)?.seq ?? 0 : 0;
  if (m.seq < lastSeq) {
    renderAll();
  } else {
    els.feed.append(messageEl(m));
  }
  while (state.messages.size > MAX_FEED) {
    const oldest = [...state.messages.values()].sort((a, b) => a.seq - b.seq)[0];
    state.messages.delete(oldest.id);
    els.feed.querySelector(`[data-id="${CSS.escape(oldest.id)}"]`)?.remove();
  }
  els.empty.hidden = true;
  if (stick || state.mine.has(m.id)) scrollToBottom();
  else els.jump.hidden = false;
}

function removeMessages(ids) {
  for (const id of ids) {
    state.messages.delete(id);
    els.feed.querySelector(`[data-id="${CSS.escape(id)}"]`)?.remove();
  }
  els.empty.hidden = state.messages.size > 0;
}

function setSpotlight(message) {
  const prev = state.spotlightId;
  state.spotlightId = message ? message.id : null;
  for (const id of [prev, state.spotlightId]) {
    if (!id) continue;
    const m = state.messages.get(id);
    const el = els.feed.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (m && el) el.replaceWith(messageEl(m));
  }
}

// ---------- 接続 ----------

connectLive({
  streamUrl: '/api/stream?client=viewer',
  pollUrl: '/api/poll?client=viewer',
  events: ['message', 'remove', 'spotlight', 'settings'],
  onInit(d) {
    applySettings(d.settings);
    state.messages = new Map(d.messages.map((m) => [m.id, m]));
    state.spotlightId = d.spotlight ? d.spotlight.id : null;
    renderAll();
  },
  onEvent(name, d) {
    if (name === 'message') addMessage(d.message);
    else if (name === 'remove') removeMessages(d.ids);
    else if (name === 'spotlight') setSpotlight(d.message);
    else if (name === 'settings') applySettings(d.settings);
  },
  onStatus(s) {
    state.connection = s;
    renderStatus();
  },
});

els.feedWrap.addEventListener('scroll', () => {
  if (isNearBottom()) els.jump.hidden = true;
});
els.jump.addEventListener('click', scrollToBottom);

// ---------- 投稿 ----------

let cooldownTimer = null;

function updateComposer() {
  const s = state.settings;
  const max = s ? s.maxLength : 150;
  const len = charLength(normalizeInput(els.text.value));
  els.counter.textContent = `${len} / ${max}`;
  els.counter.classList.toggle('is-over', len > max);
  const remaining = Math.ceil((state.cooldownUntil - Date.now()) / 1000);
  const closed = s && !s.open;
  els.text.disabled = Boolean(closed);
  els.name.disabled = Boolean(closed);
  if (remaining > 0) {
    els.send.textContent = `${remaining}秒`;
    els.send.disabled = true;
  } else {
    els.send.textContent = state.sending ? '送信中…' : '送信';
    els.send.disabled = state.sending || Boolean(closed) || len === 0 || len > max;
  }
}

function startCooldown(seconds) {
  if (!(seconds > 0)) return;
  state.cooldownUntil = Date.now() + seconds * 1000;
  clearInterval(cooldownTimer);
  cooldownTimer = setInterval(() => {
    updateComposer();
    if (Date.now() >= state.cooldownUntil) clearInterval(cooldownTimer);
  }, 250);
  updateComposer();
}

function autoResize() {
  els.text.style.height = 'auto';
  els.text.style.height = `${Math.min(els.text.scrollHeight + 2, 160)}px`;
}

async function submit() {
  const s = state.settings;
  if (!s || state.sending || Date.now() < state.cooldownUntil) return;
  const text = normalizeInput(els.text.value);
  if (!text) return;
  if (charLength(text) > s.maxLength) {
    toast(`${s.maxLength}文字以内で入力してください`, { error: true });
    return;
  }
  state.sending = true;
  updateComposer();
  try {
    const body = { text, website: els.website.value };
    if (s.allowNames) body.name = els.name.value;
    const res = await postJson('/api/post', body);
    els.text.value = '';
    autoResize();
    if (res.id) {
      state.mine.add(res.id);
      saveMine();
      // リアルタイム配信のほうが POST の応答より先に届くことがあるので、表示済みなら描き直す
      const m = state.messages.get(res.id);
      const el = m && els.feed.querySelector(`[data-id="${CSS.escape(res.id)}"]`);
      if (el) {
        el.replaceWith(messageEl(m));
        scrollToBottom();
      }
    }
    if (res.status === 'approved') toast('送信しました');
    else toast('送信しました。配信者が確認してから表示されます', { ms: 4500 });
    startCooldown(s.slowMode);
  } catch (err) {
    toast(err.message, { error: true, ms: 4500 });
    if (err.data && err.data.retryAfter) startCooldown(err.data.retryAfter);
  } finally {
    state.sending = false;
    updateComposer();
  }
}

els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  submit();
});

els.text.addEventListener('keydown', (e) => {
  // 日本語入力の変換確定の Enter では送信しない
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    submit();
  }
});

els.text.addEventListener('input', () => {
  autoResize();
  updateComposer();
});

els.hint.textContent = 'Enter で送信';
updateComposer();
