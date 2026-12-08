import { connectLive } from './live.js';

// ---------- URL パラメータ ----------
// feed=0           フィード（流れるメッセージ）を表示しない
// spotlight=0      「大きく表示」を表示しない
// max=6            同時に表示する件数 (1〜50)
// timeout=60       表示してから消えるまでの秒数 (0 = 消さない)
// size=28          文字サイズ(px)
// theme=bubble     bubble（黒い吹き出し）/ outline（縁取り文字）/ light（白い吹き出し）
// align=left       left / right / center
// pos=bottom       フィードの位置 bottom / top
// sppos=top        大きく表示の位置 top / center / bottom
// name=0           名前・IDを表示しない
// demo=1           サンプルを流す（OBS での位置合わせ用）
// debug=1          接続状態を右上に表示

const params = new URLSearchParams(location.search);

function int(name, min, max, def) {
  const v = Number(params.get(name));
  return params.has(name) && Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : def;
}

function oneOf(name, values, def) {
  const v = params.get(name);
  return values.includes(v) ? v : def;
}

const opt = {
  feed: params.get('feed') !== '0',
  spotlight: params.get('spotlight') !== '0',
  max: int('max', 1, 50, 6),
  timeout: int('timeout', 0, 86400, 60),
  size: int('size', 10, 160, 28),
  theme: oneOf('theme', ['bubble', 'outline', 'light'], 'bubble'),
  align: oneOf('align', ['left', 'right', 'center'], 'left'),
  pos: oneOf('pos', ['bottom', 'top'], 'bottom'),
  sppos: oneOf('sppos', ['top', 'center', 'bottom'], 'top'),
  name: params.get('name') !== '0',
  demo: params.get('demo') === '1',
  debug: params.get('debug') === '1',
};

const body = document.body;
body.classList.add(`theme-${opt.theme}`, `align-${opt.align}`, `pos-${opt.pos}`, `sp-${opt.sppos}`);
document.documentElement.style.setProperty('--size', `${opt.size}px`);

const feedEl = document.getElementById('feed');
const spotEl = document.getElementById('spotlight');
const spotCard = spotEl.querySelector('.ov-spot-card');
const spotLabel = spotEl.querySelector('.ov-spot-label');
const spotText = spotEl.querySelector('.ov-spot-text');
const debugEl = document.getElementById('debug');
feedEl.hidden = !opt.feed;
spotEl.hidden = !opt.spotlight;

// ---------- フィード ----------

const shown = new Map(); // id → { el, seq, timer }
let maxSeq = 0;
let boot = null;
let initialized = false;

function nameLabel(m) {
  if (!opt.name) return null;
  const el = document.createElement('span');
  el.className = 'ov-name';
  el.textContent = m.name || '';
  if (m.authorId) {
    const id = document.createElement('span');
    id.className = 'ov-id';
    id.textContent = `ID:${m.authorId}`;
    el.append(id);
  }
  return el;
}

function itemEl(m) {
  const li = document.createElement('li');
  li.className = 'ov-item';
  const label = nameLabel(m);
  if (label) li.append(label);
  const text = document.createElement('span');
  text.className = 'ov-text';
  text.textContent = m.text;
  li.append(text);
  return li;
}

function removeItem(id) {
  const entry = shown.get(id);
  if (!entry) return;
  shown.delete(id);
  clearTimeout(entry.timer);
  entry.el.classList.add('is-leaving');
  setTimeout(() => entry.el.remove(), 420);
}

function addItem(m, remainingMs) {
  if (!opt.feed || shown.has(m.id)) return;
  const el = itemEl(m);
  if (opt.pos === 'top') feedEl.prepend(el);
  else feedEl.append(el);
  const entry = { el, seq: m.seq, timer: null };
  shown.set(m.id, entry);
  if (opt.timeout > 0) {
    const ms = remainingMs ?? opt.timeout * 1000;
    entry.timer = setTimeout(() => removeItem(m.id), Math.max(1000, ms));
  }
  // 上限を超えたら古いものから消す
  if (shown.size > opt.max) {
    const sorted = [...shown.entries()].sort((a, b) => a[1].seq - b[1].seq);
    for (const [id] of sorted.slice(0, shown.size - opt.max)) removeItem(id);
  }
}

function clearFeed() {
  for (const id of [...shown.keys()]) removeItem(id);
}

// ---------- 大きく表示 ----------

// 切り替え時、前のカードが消えきってから次を出すまでの待ち時間。
// overlay.css の .ov-spot-card の transition（0.35s）より少し長くしておく
const SPOT_SWITCH_MS = 380;

let spotId = null;
let spotMsg = null; // 表示中（または切り替え待ち）のメッセージ
let spotTimer = null;

function fillSpot(m) {
  spotLabel.textContent = opt.name ? `${m.name || ''}${m.authorId ? `  ID:${m.authorId}` : ''}` : '';
  spotLabel.hidden = !opt.name;
  spotText.textContent = m.text;
  const len = [...m.text].length;
  spotCard.classList.toggle('is-long', len > 60 && len <= 140);
  spotCard.classList.toggle('is-very-long', len > 140);
}

function applySpotlight(m) {
  if (!opt.spotlight) return;
  const id = m ? m.id : null;
  if (id === spotId) {
    // 同じメッセージの再通知（init の再送など）。切り替えの途中なら待ちを取り消さず、出す内容だけ新しくする
    if (m) {
      spotMsg = m;
      if (!spotTimer) {
        fillSpot(m);
        spotEl.classList.add('is-show');
      }
    }
    return;
  }
  clearTimeout(spotTimer);
  spotTimer = null;
  const wasShown = spotEl.classList.contains('is-show');
  spotId = id;
  spotMsg = m;
  if (!m) {
    spotEl.classList.remove('is-show');
    return;
  }
  if (wasShown) {
    // 切り替え：いったん消してから表示
    spotEl.classList.remove('is-show');
    spotTimer = setTimeout(() => {
      spotTimer = null;
      fillSpot(spotMsg);
      spotEl.classList.add('is-show');
    }, SPOT_SWITCH_MS);
  } else {
    fillSpot(m);
    spotEl.classList.add('is-show');
  }
}

// ---------- 受信 ----------

function onInit(d) {
  if (d.boot !== boot) {
    // サーバーが再起動した（連番が振り直される）
    if (boot !== null) clearFeed();
    boot = d.boot;
    maxSeq = 0;
    initialized = false;
  }
  applySpotlight(d.spotlight);
  const ids = new Set(d.messages.map((m) => m.id));
  for (const id of [...shown.keys()]) if (!ids.has(id)) removeItem(id);

  const now = Date.now();
  let fresh = d.messages.filter((m) => m.seq > maxSeq && !shown.has(m.id));
  if (!initialized && opt.timeout > 0) {
    // 開いた直後は「まだ表示期間内のもの」だけ出す
    fresh = fresh.filter((m) => now - m.at < opt.timeout * 1000);
  }
  for (const m of fresh.slice(-opt.max)) {
    const remaining = !initialized && opt.timeout > 0 ? opt.timeout * 1000 - Math.max(0, now - m.at) : undefined;
    addItem(m, remaining);
  }
  for (const m of d.messages) maxSeq = Math.max(maxSeq, m.seq);
  initialized = true;
}

function onEvent(name, d) {
  if (name === 'message') {
    if (d.message.seq <= maxSeq) return;
    maxSeq = d.message.seq;
    addItem(d.message);
  } else if (name === 'remove') {
    for (const id of d.ids) removeItem(id);
  } else if (name === 'spotlight') {
    applySpotlight(d.message);
  }
}

function startDemo() {
  const samples = [
    ['匿名さん', 'こんばんは！今日も配信ありがとう'],
    ['匿名さん', 'さっきの場面めっちゃ笑った'],
    ['匿名さん', '初見です。雰囲気が好きでずっと見てます'],
    ['匿名さん', 'BGM何使ってるんですか？'],
    ['匿名さん', 'がんばれー！'],
    ['匿名さん', 'そこ右の道が近道だよ'],
    ['匿名さん', '明日も配信ある？'],
  ];
  let i = 0;
  const tick = () => {
    const [name, text] = samples[i % samples.length];
    i++;
    maxSeq = i;
    addItem({ id: `demo-${i}`, seq: i, name, text, at: Date.now() });
  };
  for (let k = 0; k < Math.min(3, opt.max); k++) tick();
  setInterval(tick, 2200);
  applySpotlight({ id: 'demo-spot', name: '匿名さん', text: '最近ちょっと悩んでいることがあって…配信で相談に乗ってもらえませんか？' });
}

if (opt.debug) debugEl.hidden = false;

if (opt.demo) {
  startDemo();
} else {
  connectLive({
    streamUrl: '/api/stream?client=overlay',
    pollUrl: '/api/poll?client=overlay',
    pollIntervalMs: 2000,
    keepAliveMs: 4 * 60 * 1000,
    events: ['message', 'remove', 'spotlight'],
    onInit,
    onEvent,
    onStatus(s) {
      if (opt.debug) debugEl.textContent = s;
    },
  });
}
