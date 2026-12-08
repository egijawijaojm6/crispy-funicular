import { postJson, h, formatTime } from './live.js';

const views = new Map();

const HELP = {
  twitch: {
    console: 'https://dev.twitch.tv/console/apps',
    consoleLabel: 'Twitch 開発者コンソール',
    steps: [
      '開発者コンソールで「アプリケーションを登録」し、OAuth のリダイレクトURLに下のURLを登録します（カテゴリは Chat Bot、クライアントの種類は「機密保持」）。',
      '表示された Client ID と、「新しい秘密」で作った Client Secret を入力して保存します。',
    ],
    connectLabel: 'ボット用アカウントで接続',
    connectNote: 'Twitch のログイン画面では、配信者本人ではなくボット用に作ったアカウントでログインしてください（本人のアカウントだと配信者の名前で投稿されます）。ボットをチャンネルのモデレーターかVIPにすると、フォロワー限定などの設定に引っかからず安定します。',
  },
  youtube: {
    console: 'https://console.cloud.google.com/apis/credentials',
    consoleLabel: 'Google Cloud Console',
    steps: [
      'Google Cloud でプロジェクトを作り「YouTube Data API v3」を有効にします。OAuth 同意画面を作成し、公開ステータスを「本番環境」にします（「テスト」のままだと7日で接続が切れます）。',
      '認証情報で OAuth クライアント ID（種類: ウェブ アプリケーション）を作成し、承認済みのリダイレクトURIに下のURLを登録して、Client ID と Client Secret を入力します。',
    ],
    connectLabel: 'Google アカウントで接続',
    connectNote: '配信しているチャンネル、またはチャンネルのモデレーターにしたボット用チャンネルのアカウントで接続します。「このアプリは Google で確認されていません」と出たら「詳細」→「（アプリ名）に移動」で進めます。1日あたりの投稿は約500件までです（APIの上限）。',
  },
};

function statusOf(s) {
  if (s.credentials === 'none') return ['未設定', ''];
  if (!s.connected) return ['アカウント未接続', 'is-warn'];
  if (s.needsReauth) return ['再接続が必要', 'is-danger'];
  if (!s.target || (s.target && s.target.ended)) return ['転送先が未設定', 'is-warn'];
  if (s.enabled && s.ready) return ['転送中', 'is-ok'];
  return ['停止中', ''];
}

function buildCard(name, ctx) {
  const help = HELP[name];
  const refs = {};
  const call = async (op, body, okMsg) => {
    try {
      const r = await postJson(`/api/relay/${name}/${op}`, body);
      if (r.relays) ctx.onUpdate(r.relays);
      if (okMsg) ctx.toast(okMsg);
      return r;
    } catch (err) {
      if (err.data && err.data.relays) ctx.onUpdate(err.data.relays);
      ctx.handleError(err);
      return null;
    }
  };

  refs.pill = h('span', { class: 'pill' }, '');
  refs.credNote = h('p', { class: 'note' });
  refs.clientId = h('input', { class: 'input input-sm', type: 'text', placeholder: 'Client ID', autocomplete: 'off', spellcheck: 'false' });
  refs.clientSecret = h('input', { class: 'input input-sm', type: 'password', placeholder: 'Client Secret', autocomplete: 'new-password' });
  refs.credForm = h(
    'form',
    {
      class: 'panel-body',
      onsubmit: async (e) => {
        e.preventDefault();
        const r = await call('credentials', { clientId: refs.clientId.value, clientSecret: refs.clientSecret.value }, '保存しました');
        if (r) refs.clientSecret.value = '';
      },
    },
    refs.clientId,
    refs.clientSecret,
    h('button', { class: 'btn btn-sm', type: 'submit' }, '保存'),
  );
  refs.credForm.style.padding = '0';
  const redirectUrl = `${location.origin}/api/relay/${name}/callback`;
  const redirectInput = h('input', { class: 'input input-sm', type: 'text', readonly: true, value: redirectUrl });

  refs.account = h('p', { class: 'note' });
  refs.connect = h('a', { class: 'btn btn-sm btn-primary', href: `/api/relay/${name}/start?base=${encodeURIComponent(location.origin)}` }, help.connectLabel);
  refs.disconnect = h(
    'button',
    {
      type: 'button',
      class: 'btn btn-sm',
      onclick: () => {
        if (confirm('アカウントの接続を解除しますか？')) call('disconnect', {}, '接続を解除しました');
      },
    },
    '接続を解除',
  );

  refs.targetText = h('p', { class: 'note' });
  let targetRow;
  if (name === 'twitch') {
    refs.targetInput = h('input', { class: 'input input-sm', type: 'text', placeholder: '配信するチャンネル名かURL（例: your_channel）' });
    targetRow = h(
      'form',
      {
        class: 'copy-row',
        onsubmit: (e) => {
          e.preventDefault();
          call('target', { channel: refs.targetInput.value }, '転送先を設定しました');
        },
      },
      refs.targetInput,
      h('button', { class: 'btn btn-sm', type: 'submit' }, '設定'),
    );
  } else {
    refs.targetInput = h('input', { class: 'input input-sm', type: 'text', placeholder: '配信のURL（例: https://www.youtube.com/live/...）' });
    targetRow = h(
      'div',
      { class: 'btn-row' },
      h(
        'form',
        {
          class: 'copy-row',
          onsubmit: (e) => {
            e.preventDefault();
            call('target', { video: refs.targetInput.value }, '転送先を設定しました');
          },
        },
        refs.targetInput,
        h('button', { class: 'btn btn-sm', type: 'submit' }, '設定'),
      ),
      h('button', { type: 'button', class: 'btn btn-sm', onclick: () => call('detect', {}, '配信中のライブを見つけました') }, '自分の配信中ライブを自動検出'),
    );
    targetRow.style.flexDirection = 'column';
    targetRow.style.alignItems = 'stretch';
  }

  refs.prefix = h('input', { class: 'input input-sm', type: 'text', maxlength: '20' });
  refs.enabled = h('input', { type: 'checkbox' });
  refs.enabled.addEventListener('change', () => call('settings', { enabled: refs.enabled.checked }, refs.enabled.checked ? '転送を開始しました' : '転送を止めました'));
  refs.stats = h('p', { class: 'note' });
  refs.quota = h('p', { class: 'note' });
  refs.error = h('p', { class: 'note is-error' });

  const card = h(
    'div',
    { class: 'relay-card' },
    h('h4', null, name === 'twitch' ? 'Twitch' : 'YouTube Live', refs.pill),
    h('div', { class: 'field' }, h('span', null, '1. アプリの登録'), ...help.steps.map((s) => h('small', null, s))),
    h('a', { href: help.console, target: '_blank', rel: 'noopener noreferrer', class: 'note' }, `${help.consoleLabel} を開く ↗`),
    h('label', { class: 'field' }, h('span', null, 'リダイレクトURL（コンソールに登録）'), h('div', { class: 'copy-row' }, redirectInput, h('button', { type: 'button', class: 'btn btn-sm', onclick: () => copy(redirectUrl, ctx) }, 'コピー'))),
    refs.credNote,
    refs.credForm,
    h('div', { class: 'field' }, h('span', null, '2. アカウントを接続'), h('small', null, help.connectNote)),
    refs.account,
    h('div', { class: 'btn-row' }, refs.connect, refs.disconnect),
    h('div', { class: 'field' }, h('span', null, '3. 転送先')),
    targetRow,
    refs.targetText,
    h('div', { class: 'field' }, h('span', null, '4. 転送')),
    h(
      'form',
      {
        class: 'copy-row',
        onsubmit: (e) => {
          e.preventDefault();
          call('settings', { prefix: refs.prefix.value }, '保存しました');
        },
      },
      h('label', { class: 'field', style: null }, h('span', null, '先頭につける文字'), refs.prefix),
      h('button', { class: 'btn btn-sm', type: 'submit' }, '保存'),
    ),
    h('label', { class: 'switch' }, refs.enabled, h('span', { class: 'switch-track' }, h('span', { class: 'switch-thumb' })), h('span', null, '承認されたメッセージをチャット欄に転送する')),
    h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn btn-sm', onclick: () => call('test', {}, 'テストメッセージを送りました') }, 'テスト送信')),
    refs.stats,
    name === 'youtube' ? refs.quota : null,
    refs.error,
  );

  let lastPrefix = null;
  function update(s) {
    const [label, cls] = statusOf(s);
    refs.pill.className = `pill ${cls}`;
    refs.pill.textContent = label;

    const env = s.credentials === 'env';
    refs.credForm.hidden = env;
    refs.credNote.textContent = env
      ? `環境変数で設定済み（Client ID: ${s.clientId}）`
      : s.credentials === 'saved'
        ? `設定済み（Client ID: ${s.clientId}）。変更する場合は入力し直してください`
        : 'Client ID と Client Secret を入力してください';
    if (!env && document.activeElement !== refs.clientId && !refs.clientId.value) refs.clientId.value = s.clientId || '';

    if (s.connected) {
      const acc = s.account ? s.account.login || s.account.name || s.account.id : '（名前を取得できませんでした）';
      refs.account.textContent = s.needsReauth ? `接続が切れています（${acc}）。もう一度接続してください` : `接続中: ${acc}`;
    } else {
      refs.account.textContent = '未接続';
    }
    refs.connect.textContent = s.connected ? '別のアカウントで接続し直す' : HELP[name].connectLabel;
    refs.connect.classList.toggle('btn-primary', !s.connected || s.needsReauth);
    refs.disconnect.hidden = !s.connected;
    refs.connect.toggleAttribute('aria-disabled', s.credentials === 'none');
    if (s.credentials === 'none') refs.connect.removeAttribute('href');
    else refs.connect.setAttribute('href', `/api/relay/${name}/start?base=${encodeURIComponent(location.origin)}`);

    if (name === 'twitch') {
      refs.targetText.textContent = s.target ? `転送先: ${s.target.displayName}（twitch.tv/${s.target.login}）` : '転送先のチャンネルが未設定です';
    } else {
      refs.targetText.textContent = s.target
        ? s.target.ended
          ? `前回の配信（${s.target.title || s.target.videoId}）は終了しています。今回の配信を設定してください`
          : `転送先: ${s.target.title || s.target.videoId}`
        : '転送先の配信が未設定です（配信を開始してから設定します）';
    }

    if (s.prefix !== lastPrefix && document.activeElement !== refs.prefix) {
      refs.prefix.value = s.prefix;
      lastPrefix = s.prefix;
    }
    refs.enabled.checked = s.enabled;

    const parts = [`送信 ${s.stats.sent}件`, `失敗 ${s.stats.failed}件`, `URL・非表示などで除外 ${s.stats.skipped}件`];
    if (s.queue) parts.push(`送信待ち ${s.queue}件`);
    if (s.pausedUntil) parts.push(`${formatTime(s.pausedUntil)} まで一時停止中`);
    refs.stats.textContent = parts.join(' / ');
    if (s.quota) {
      const left = Math.max(0, Math.floor((s.quota.limit - s.quota.used) / s.quota.perMessage));
      refs.quota.textContent = `今日のAPI使用量: ${s.quota.used} / ${s.quota.limit} ユニット（あと約${left}件）`;
    }
    refs.error.textContent = s.lastError ? `最後のエラー（${formatTime(s.lastError.at)}）: ${s.lastError.message}` : '';
    refs.error.hidden = !s.lastError;
  }

  return { root: card, update };
}

async function copy(text, ctx) {
  try {
    await navigator.clipboard.writeText(text);
    ctx.toast('コピーしました');
  } catch {
    ctx.toast('コピーできませんでした', { error: true });
  }
}

export function renderRelays(container, relays, ctx) {
  if (!relays) {
    views.clear();
    delete container.dataset.built;
    container.replaceChildren(h('p', { class: 'note' }, 'このサーバーでは転送機能が無効です。'));
    return;
  }
  if (!container.dataset.built) {
    views.clear();
    const twitch = buildCard('twitch', ctx);
    const youtube = buildCard('youtube', ctx);
    views.set('twitch', twitch);
    views.set('youtube', youtube);
    container.replaceChildren(
      h(
        'p',
        { class: 'note' },
        '画面に表示された（承認済みの）メッセージを、ボット用アカウントで配信のチャット欄にも投稿します。URLを含むメッセージは転送しません。使わない場合は設定不要です。',
      ),
      twitch.root,
      youtube.root,
    );
    container.dataset.built = '1';
  }
  for (const [name, view] of views) if (relays[name]) view.update(relays[name]);
}
