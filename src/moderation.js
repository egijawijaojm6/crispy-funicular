'use strict';

const { charLength } = require('./util');

// 制御文字（\t \n \r は空白として後段で畳む）
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
// 文字の向きを変える制御文字（表示崩し・なりすまし対策）
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
// 見えない文字。絵文字の結合に使う ZWJ (U+200D) と異体字セレクタは残す
const INVISIBLE_RE = /[\u00AD\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B\u200C\u2060-\u2064\u206A-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFC]|[\u{E0000}-\u{E007F}]|[\u{1D173}-\u{1D17A}]/gu;
// 空白類（全角スペース・点字空白も含む）
const SPACE_RE = /[\s\u2800\u3000]+/g;
// 結合文字の連続（いわゆる Zalgo）を 3 個までに制限
const COMBINING_RUN_RE = /(\p{M}{3})\p{M}+/gu;

/** 1 行テキストの無害化：表示崩しの原因になる文字を除き、空白を 1 つに畳む */
function sanitizeLine(input) {
  let s = String(input ?? '');
  s = s.normalize('NFC');
  s = s.replace(CONTROL_RE, ' ').replace(BIDI_RE, '').replace(INVISIBLE_RE, '');
  s = s.replace(COMBINING_RUN_RE, '$1');
  s = s.replace(SPACE_RE, ' ').trim();
  return s;
}

/** 複数行テキスト（ルール文など）の無害化。各行を sanitizeLine し、空行の連続を詰める */
function sanitizeMultiline(input, { maxLines = 30 } = {}) {
  const lines = String(input ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => sanitizeLine(l));
  const out = [];
  for (const l of lines) {
    if (l === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(l);
    if (out.length >= maxLines) break;
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

const KATAKANA_RE = /[ァ-ヶ]/g;
const STRIP_FOR_MATCH_RE = /[\s\p{P}\p{S}\p{M}\p{C}]/gu;

/**
 * NGワード照合用の正規化。
 * 全角/半角・大文字/小文字・カタカナ/ひらがなを同一視し、空白・記号・見えない文字を除く。
 * 例: 「シ ネ」「ｼﾈ」「し・ね」→「しね」
 */
function normalizeForMatch(input) {
  let s = String(input ?? '').normalize('NFKC').toLowerCase();
  s = s.replace(KATAKANA_RE, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
  s = s.replace(STRIP_FOR_MATCH_RE, '');
  return s;
}

// 2 文字のトップレベルドメイン（国別ドメイン .nl .eu .do など）はすべて URL とみなす。
// それ以外は、よく使われるもの・詐欺やスパムによく使われるものを並べる（3 文字以上だけ）。
const GENERIC_TLDS = [
  // 定番
  'com', 'net', 'org', 'edu', 'gov', 'mil', 'int', 'info', 'biz', 'name', 'pro', 'mobi', 'tel', 'asia', 'jobs', 'travel', 'xxx',
  // 新しい gTLD
  'xyz', 'top', 'site', 'online', 'link', 'click', 'app', 'dev', 'page', 'club', 'shop', 'store', 'live', 'fun', 'vip', 'icu',
  'buzz', 'art', 'moe', 'gift', 'lol', 'zip', 'mov', 'chat', 'stream', 'win', 'bid', 'loan', 'work', 'cam', 'rest', 'bar', 'cyou',
  'sbs', 'cfd', 'quest', 'one', 'blog', 'design', 'news', 'world', 'today', 'life', 'space', 'tech', 'website', 'email', 'group',
  'network', 'digital', 'media', 'games', 'game', 'wiki', 'fyi', 'bio', 'ink', 'run', 'social', 'video', 'photo', 'pics', 'plus',
  'best', 'cool', 'zone', 'city', 'land', 'team', 'center', 'cloud', 'host', 'press', 'inc', 'ltd', 'llc', 'ventures', 'solutions',
  'support', 'services', 'agency', 'company', 'systems', 'tools', 'codes', 'party', 'review', 'trade', 'date', 'download', 'science',
  'men', 'monster', 'beauty', 'hair', 'mom', 'lat', 'bond', 'help', 'cash', 'money', 'casino', 'bet', 'porn', 'sex', 'adult', 'tube',
  'music', 'red', 'pink', 'gold', 'global', 'ninja', 'rocks', 'tips', 'guru', 'kim', 'country', 'gdn', 'ooo', 'wtf', 'fit', 'surf',
  // 日本の地域ドメイン
  'tokyo', 'nagoya', 'osaka', 'yokohama', 'kyoto', 'okinawa', 'ryukyu',
];
// 英字の dot で書いた表記（exampledotcom・example dot com など）は、英単語や英文（anecdotes・polka dot is cute など）と
// 区別するため、2 文字のものは有名な国別ドメインだけ見る
const POPULAR_CCTLDS = ['jp', 'io', 'ly', 'gg', 'tv', 'me', 'co', 'ru', 'cn', 'be', 'to', 'cc', 'us', 'uk', 'de', 'fr', 'kr', 'tk', 'ml', 'ga', 'cf', 'gq', 'pw', 'ws', 'su', 'ai', 'gl', 'gd'];
const TLD_ANY = `(?:[a-z]{2}|${GENERIC_TLDS.join('|')})(?![a-z0-9])`;
const TLD_KNOWN = `(?:${[...GENERIC_TLDS, ...POPULAR_CCTLDS].join('|')})(?![a-z0-9])`;
const LABEL = String.raw`[a-z0-9][a-z0-9-]{0,62}`;
// NFKC 後の文字列に対して判定する（全角の ｈｔｔｐ や ．も半角化される）。
// 「you. me too」のような普通の文を誤検知しないよう、区切りの前後に空白を許すのは dot / ドット 表記のときだけ。
// 「まじかwww…」「草ｗｗｗ．」（NFKC で www... / www. になる）を URL としないよう、www. の後には英数字を必須にする。
// 英字の dot（「example dot com」「example dotcom」「exampledot com」「exampledotcom」）は、
// 「polka dot is cute」「anecdotes」のような普通の英文と区別するため、主なドメイン（TLD_KNOWN）だけを見る。
// 本物の区切り（. 。 ．）と (dot) [dot] ドット どっと は、2 文字の国別ドメインもすべて見る（TLD_ANY）。
const URL_RE = new RegExp(
  String.raw`h\s*t\s*t\s*p\s*s?\s*:\s*\/\s*\/` +
    String.raw`|(?<![a-z0-9])www\.[a-z0-9]` +
    `|${LABEL}[.。]${TLD_ANY}` +
    `|${LABEL}` + String.raw`\s*(?:\(dot\)|\[dot\]|ドット|どっと)\s*` + TLD_ANY +
    `|${LABEL}` + String.raw`\s*dot\s*` + TLD_KNOWN +
    // IPv4 アドレス（192.168.1.1/a など）。v1.2.3.4 や 1.2.3.4.5 のようなバージョン番号は除く
    String.raw`|(?<![a-z0-9.])\d{1,3}(?:\.\d{1,3}){3}(?!\.?\d)`,
);
// 外部チャットへの転送用のより厳しい判定：「英数字 + ドット + 英字 2〜63 文字」をすべてリンク候補とみなす。
// 日本語の直後でも半角ドットなら対象（日本語ドメイン.jp）。「。」は英数字の直後だけ（「おつかれ。gg」を弾かないため）。
const LINKISH_RE = /(?:[\p{L}\p{N}-]\.|[a-z0-9-]。)[a-z]{2,63}(?![a-z0-9])/u;

// URL の判定では取り除く「見えない文字」。sanitizeLine は絵文字のために ZWJ (U+200D) や異体字セレクタを残すので、
// 「discord<ZWJ>.gift」のようにドメイン名の途中に挟まれると、画面では discord.gift に見えるのに判定をすり抜けてしまう。
// - 書式制御文字 (Cf)、結合文字 (M。異体字セレクタ・CGJ・クメール文字の見えない母音などを含む)、
//   表示されない文字 (Default_Ignorable)、未割り当て・私用・サロゲート・非文字
// - 空白に見える文字（ハングルのフィラー、点字の空白、音符の空白など）
// 普通の空白（\s）は残す（「example dot com」の判定や、「thank you. me too」を URL としないために必要）
const URL_INVISIBLE_RE =
  /[\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}\p{Cn}\p{Co}\p{Cs}\p{Noncharacter_Code_Point}\u115F\u1160\u2800\u303F\u3164\uFFA0\u{1D159}]/gu;

/**
 * URL 判定用に正規化した文字列（1〜2 個）。NFKC（全角 → 半角）と小文字化に加え、見えない文字を取り除いたものも返す。
 * 取り除く前の形も残すのは「example.com<ZWJ>abc」のように、見えない文字がドメインの終わりの区切りになっている場合も
 * これまでどおり URL とみなすため（取り除くと example.comabc になり判定が変わる）。
 */
function urlForms(text) {
  const base = String(text ?? '').normalize('NFKC').toLowerCase();
  const stripped = base.replace(URL_INVISIBLE_RE, '');
  return stripped === base ? [base] : [base, stripped];
}

/** 表示前のモデレーション用：URL らしいものを含むか */
function containsUrl(text) {
  return urlForms(text).some((s) => URL_RE.test(s));
}

/**
 * 外部チャット（Twitch / YouTube）へ転送してよいかの判定用。containsUrl より厳しく、
 * どこかのサービスがリンクにしそうなもの（未知のドメイン名を含む）はすべて true にする。
 */
function looksLikeLink(text) {
  return urlForms(text).some((s) => URL_RE.test(s) || LINKISH_RE.test(s));
}

/** NGワード設定の正規化（重複・空・記号だけの語を除く） */
function prepareNgWords(words) {
  const seen = new Set();
  const out = [];
  for (const w of words) {
    const clean = sanitizeLine(w).slice(0, 50);
    const norm = normalizeForMatch(clean);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(clean);
  }
  return out;
}

/**
 * NGワード照合器を作る。設定が変わるたびに作り直す。
 * 戻り値: (text) => マッチした NG ワード（元の表記）の配列
 */
function createNgMatcher(words) {
  const list = words.map((w) => ({ word: w, norm: normalizeForMatch(w) })).filter((x) => x.norm);
  return (text) => {
    if (list.length === 0) return [];
    const norm = normalizeForMatch(text);
    const hits = [];
    for (const { word, norm: n } of list) {
      if (norm.includes(n)) hits.push(word);
    }
    return hits;
  };
}

/**
 * 投稿内容のチェック。
 * 戻り値の flags は管理画面に表示する理由。
 */
function inspectContent(texts, { ngMatcher, blockUrls }) {
  const flags = [];
  const joined = texts.filter(Boolean).join(' ');
  const hits = ngMatcher ? ngMatcher(joined) : [];
  for (const h of hits.slice(0, 5)) flags.push(`NGワード: ${h}`);
  if (blockUrls && containsUrl(joined)) flags.push('URLを含む');
  return flags;
}

module.exports = {
  sanitizeLine,
  sanitizeMultiline,
  normalizeForMatch,
  containsUrl,
  looksLikeLink,
  prepareNgWords,
  createNgMatcher,
  inspectContent,
  charLength,
};
