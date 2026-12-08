// リアルタイム接続。まず Server-Sent Events を使い、届かない環境（Cloudflare のクイックトンネル、
// 一部のプロキシやセキュリティソフト）では自動的にポーリングへ切り替える。

const SSE_INIT_TIMEOUT_MS = 8000; // 接続してからこの時間内に初期データが来なければ SSE を諦める
const SSE_STALL_MS = 50000; // サーバーは 20 秒ごとに ping を送る。これ以上無音なら張り直す

function randomClientId() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => (b % 36).toString(36)).join('');
}

/**
 * @param {object} opts
 * @param {string} opts.streamUrl   SSE の URL
 * @param {string} opts.pollUrl     ポーリングの URL（?v= を付けて呼ぶ）
 * @param {string[]} opts.events    受け取るイベント名（init 以外）
 * @param {(data: any) => void} opts.onInit    全体の状態（接続直後・ポーリングで変化があったとき）
 * @param {(name: string, data: any) => void} opts.onEvent   差分イベント
 * @param {(status: 'connecting'|'live'|'polling'|'offline') => void} [opts.onStatus]
 * @param {(res: Response) => boolean} [opts.onHttpError]  ポーリングで 2xx 以外が返ったとき。true を返すと停止
 * @param {number} [opts.pollIntervalMs]
 */
export function connectLive(opts) {
  const pollInterval = opts.pollIntervalMs || 3000;
  const clientId = randomClientId();
  let es = null;
  let mode = 'sse';
  let version = null;
  let everGotInit = false;
  let sseFailures = 0;
  let lastData = 0;
  let initTimer = null;
  let pollTimer = null;
  let pollInFlight = false; // ポーリングのリクエストが返ってくるのを待っている
  let pollAgain = false; // 待っている間に refresh() された：返ってきたらすぐもう一度取りに行く
  let watchdog = null;
  let stopped = false;
  let status = '';

  const setStatus = (s) => {
    if (s === status) return;
    status = s;
    opts.onStatus?.(s);
  };

  const parse = (e) => {
    try {
      return JSON.parse(e.data);
    } catch {
      return null;
    }
  };

  function closeSse() {
    clearTimeout(initTimer);
    if (es) {
      es.close();
      es = null;
    }
  }

  function startSse() {
    closeSse();
    if (stopped) return;
    setStatus('connecting');
    let gotInit = false;
    es = new EventSource(opts.streamUrl);
    lastData = Date.now();
    initTimer = setTimeout(() => {
      if (!gotInit) switchToPolling();
    }, SSE_INIT_TIMEOUT_MS);

    es.addEventListener('init', (e) => {
      const d = parse(e);
      if (!d) return;
      gotInit = true;
      everGotInit = true;
      sseFailures = 0;
      clearTimeout(initTimer);
      lastData = Date.now();
      version = d.v;
      setStatus('live');
      opts.onInit(d);
    });
    for (const name of opts.events) {
      es.addEventListener(name, (e) => {
        const d = parse(e);
        if (!d) return;
        lastData = Date.now();
        if (typeof d.v === 'number') version = d.v;
        opts.onEvent(name, d);
      });
    }
    es.addEventListener('ping', () => {
      lastData = Date.now();
    });
    es.onerror = () => {
      if (stopped || mode !== 'sse') return;
      if (!gotInit) {
        sseFailures++;
        if (sseFailures >= 3 && !everGotInit) {
          switchToPolling();
          return;
        }
      }
      setStatus('offline');
      // HTTP エラー（401 など）で閉じられたときはブラウザが再接続しないので自分で張り直す
      if (es && es.readyState === EventSource.CLOSED) {
        closeSse();
        if (opts.onClosed && opts.onClosed() === false) return;
        setTimeout(() => mode === 'sse' && !stopped && startSse(), 3000 + Math.random() * 2000);
      }
    };
  }

  function switchToPolling() {
    if (mode === 'poll' || stopped) return;
    mode = 'poll';
    closeSse();
    setStatus('polling');
    poll();
  }

  async function poll() {
    if (stopped) return;
    // ポーリングは常に1本だけ。取得中に呼ばれたら新しいループを始めず、終わったあとの1回にまとめる
    if (pollInFlight) {
      pollAgain = true;
      return;
    }
    pollInFlight = true;
    clearTimeout(pollTimer);
    let delay = pollInterval;
    let halt = false;
    try {
      const sep = opts.pollUrl.includes('?') ? '&' : '?';
      const res = await fetch(`${opts.pollUrl}${sep}v=${version ?? ''}&c=${clientId}`, { cache: 'no-store', credentials: 'same-origin' });
      if (res.ok) {
        const d = await res.json();
        setStatus('polling');
        if (!d.unchanged) {
          version = d.v;
          opts.onInit(d);
        }
      } else if (opts.onHttpError && opts.onHttpError(res) === true) {
        halt = true;
      } else {
        setStatus('offline');
        const ra = Number(res.headers.get('Retry-After'));
        delay = Math.max(pollInterval, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 5000);
      }
    } catch {
      setStatus('offline');
      delay = Math.max(pollInterval, 5000);
    }
    pollInFlight = false;
    if (halt || stopped) return;
    if (pollAgain) {
      pollAgain = false;
      delay = 0;
    } else if (document.hidden) {
      delay = Math.max(delay, 10000);
    }
    pollTimer = setTimeout(poll, delay);
  }

  // 無料ホスティング（Render など）は「受信リクエストがない時間」が続くと休止する。
  // SSE は1本の長いリクエストなので、オーバーレイ・管理画面からは定期的に軽いリクエストを送って起こしておく
  const keepAliveTimer = opts.keepAliveMs
    ? setInterval(() => {
        if (mode === 'sse') fetch('/healthz', { cache: 'no-store' }).catch(() => {});
      }, opts.keepAliveMs)
    : null;

  watchdog = setInterval(() => {
    if (mode === 'sse' && es && status === 'live' && Date.now() - lastData > SSE_STALL_MS) startSse();
  }, 5000);

  if (typeof EventSource === 'undefined') switchToPolling();
  else startSse();

  return {
    get mode() {
      return mode;
    },
    /** 操作直後などに最新状態をすぐ取りに行く（ポーリング時のみ意味がある） */
    refresh() {
      if (mode === 'poll') poll();
    },
    reconnect() {
      if (mode === 'sse') startSse();
      else this.refresh();
    },
    stop() {
      stopped = true;
      closeSse();
      clearTimeout(pollTimer);
      clearInterval(watchdog);
      clearInterval(keepAliveTimer);
    },
  };
}

/** JSON を POST する。エラー時は message を持つ Error を投げる */
export async function postJson(url, body) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    const err = new Error('通信に失敗しました。接続を確認してください');
    err.code = 'network';
    throw err;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok || !data || data.ok === false) {
    const err = new Error((data && data.message) || `エラーが発生しました (${res.status})`);
    err.status = res.status;
    err.code = data && data.error;
    err.data = data;
    throw err;
  }
  return data;
}

export function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 小さな DOM ヘルパー。文字列は必ず textContent で入れる（XSS 対策） */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
