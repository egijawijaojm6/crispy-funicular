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

const TLDS = [
  'com', 'net', 'org', 'jp', 'io', 'xyz', 'ly', 'gg', 'tv', 'me', 'co', 'info', 'ru', 'cn', 'top', 'site', 'online',
  'link', 'app', 'dev', 'be', 'to', 'cc', 'us', 'uk', 'de', 'fr', 'kr', 'tk', 'ml', 'ga', 'cf', 'gq', 'biz', 'club',
  'shop', 'live', 'fun', 'vip', 'pw', 'ws', 'su', 'store', 'icu', 'buzz', 'click', 'page', 'art', 'moe', 'ai', 'gl', 'gd',
];
// NFKC 後の文字列に対して判定する（全角の ｈｔｔｐ や ．も半角化される）。
// 「you. me too」のような普通の文を誤検知しないよう、区切りの前後に空白を許すのは dot / ドット 表記のときだけ。
const TLD_ALT = `(?:${TLDS.join('|')})(?![a-z0-9])`;
const URL_RE = new RegExp(
  String.raw`h\s*t\s*t\s*p\s*s?\s*:\s*\/\s*\/` +
    String.raw`|www\.` +
    String.raw`|[a-z0-9][a-z0-9-]{0,62}[.。]` + TLD_ALT +
    String.raw`|[a-z0-9][a-z0-9-]{0,62}\s*(?:\(dot\)|\[dot\]|dot|ドット|どっと)\s*` + TLD_ALT,
  'i',
);

function containsUrl(text) {
  const s = String(text ?? '').normalize('NFKC').toLowerCase();
  return URL_RE.test(s);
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
  prepareNgWords,
  createNgMatcher,
  inspectContent,
  charLength,
};
