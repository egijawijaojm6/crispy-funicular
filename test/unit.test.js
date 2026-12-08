'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeIp, expandIpv6, charLength, dateKey, safeEqual } = require('../src/util');
const { sanitizeLine, sanitizeMultiline, normalizeForMatch, containsUrl, looksLikeLink, createNgMatcher, prepareNgWords, inspectContent } = require('../src/moderation');
const { TokenBucket, Cooldown } = require('../src/ratelimit');
const { validateSettingsPatch, ValidationError } = require('../src/store');
const { parseTrustProxy, parsePublicUrl } = require('../src/config');

test('normalizeIp: IPv4 / mapped / port / IPv6 /64', () => {
  assert.equal(normalizeIp('1.2.3.4'), '1.2.3.4');
  assert.equal(normalizeIp('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(normalizeIp('1.2.3.4:5678'), '1.2.3.4');
  assert.equal(normalizeIp('[2001:db8::1]:443'), '2001:0db8:0000:0000::/64');
  assert.equal(normalizeIp('2001:db8:aaaa:bbbb:1:2:3:4'), '2001:0db8:aaaa:bbbb::/64');
  // 同じ /64 内の別アドレスは同じキーになる
  assert.equal(normalizeIp('2001:db8:aaaa:bbbb::1'), normalizeIp('2001:db8:aaaa:bbbb:ffff::9'));
  assert.equal(normalizeIp('fe80::1%eth0'), 'fe80:0000:0000:0000::/64');
  assert.equal(normalizeIp(''), 'unknown');
  assert.equal(normalizeIp(undefined), 'unknown');
  assert.match(normalizeIp('not-an-ip'), /^invalid:/);
});

test('expandIpv6', () => {
  assert.deepEqual(expandIpv6('::1'), ['0000', '0000', '0000', '0000', '0000', '0000', '0000', '0001']);
  assert.deepEqual(expandIpv6('64:ff9b::1.2.3.4').slice(6), ['0102', '0304']);
  assert.equal(expandIpv6('1::2::3'), null);
});

test('charLength counts code points (emoji = 1)', () => {
  assert.equal(charLength('あいう'), 3);
  assert.equal(charLength('😀😀'), 2);
});

test('dateKey uses the given time zone', () => {
  // 2026-01-01T15:30Z は日本時間では 1/2
  const t = Date.UTC(2026, 0, 1, 15, 30);
  assert.equal(dateKey('Asia/Tokyo', t), '2026-01-02');
  assert.equal(dateKey('UTC', t), '2026-01-01');
  assert.equal(dateKey('Invalid/Zone', t), '2026-01-01');
});

test('safeEqual', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
});

test('sanitizeLine removes control, bidi, invisible chars and collapses whitespace', () => {
  assert.equal(sanitizeLine('  a\n\n b\t c  '), 'a b c');
  assert.equal(sanitizeLine('a\u202Eb\u2066c'), 'abc');
  assert.equal(sanitizeLine('a\u200Bb\uFEFFc\u3164'), 'abc');
  assert.equal(sanitizeLine('a\u0007b'), 'a b');
  assert.equal(sanitizeLine('全角\u3000スペース'), '全角 スペース');
  // 絵文字の ZWJ・異体字セレクタは残す
  assert.equal(sanitizeLine('👨\u200D👩\u200D👧'), '👨\u200D👩\u200D👧');
  assert.equal(sanitizeLine('❤\uFE0F'), '❤\uFE0F');
  // Zalgo は結合文字3つまで
  // （NFC で a+U+0301 が á に合成され、その後ろに結合文字が3つ残る）
  const zalgo = 'a' + '\u0301'.repeat(30);
  assert.equal(sanitizeLine(zalgo), '\u00E1\u0301\u0301\u0301');
  assert.equal(sanitizeLine('x\u0336\u0337\u0338\u0339\u033A'), 'x\u0336\u0337\u0338');
  // NFC（濁点の結合文字を合成）
  assert.equal(sanitizeLine('か\u3099'), 'が');
  assert.equal(sanitizeLine(null), '');
});

test('sanitizeMultiline keeps line breaks but collapses blank runs', () => {
  assert.equal(sanitizeMultiline('a\r\n\r\n\r\nb  \n\n'), 'a\n\nb');
  assert.equal(sanitizeMultiline('1\n2\n3', { maxLines: 2 }), '1\n2');
});

test('normalizeForMatch folds width, case, kana and strips symbols', () => {
  assert.equal(normalizeForMatch('シ ネ'), 'しね');
  assert.equal(normalizeForMatch('ｼﾈ'), 'しね');
  assert.equal(normalizeForMatch('し・ね！！'), 'しね');
  assert.equal(normalizeForMatch('ＡＢＣ'), 'abc');
  assert.equal(normalizeForMatch('死\u200Bね'), '死ね');
});

test('NG matcher catches variations and returns original word', () => {
  const m = createNgMatcher(prepareNgWords(['死ね', 'バカ', '', '  ', '！！']));
  assert.deepEqual(m('お前 死 ね よ'), ['死ね']);
  assert.deepEqual(m('ﾊﾞｶじゃないの'), ['バカ']);
  assert.deepEqual(m('ばーか'), []); // 長音で分かれると別語
  assert.deepEqual(m('こんにちは'), []);
});

test('prepareNgWords dedupes by normalized form', () => {
  assert.deepEqual(prepareNgWords(['バカ', 'ばか', 'ﾊﾞｶ', 'アホ']), ['バカ', 'アホ']);
});

// URL とみなすべきもの（表示前のモデレーションでも、外部チャットへの転送でも弾く）
const URL_POSITIVES = [
  'http://example.com',
  'ｈｔｔｐｓ：／／example.com',
  'h t t p s : / / x',
  'www.example.org',
  '見てwww.example.org',
  'discord.gg/abc',
  'example.com',
  'evil.com',
  'example．com',
  'ｅｘａｍｐｌｅ．ｃｏｍ',
  'example。com',
  'example.comです',
  'bit.ly/xyz',
  'twitch.tv/x',
  'youtube.com/watch',
  'example dot com',
  'example(dot)net',
  'example(dot)com',
  'example ドット com',
  'example [dot] nl',
  'example(dot)nl',
  'example どっと nl',
  'exampledotcom',
  // 英字の dot は片側だけ空白でも（主なドメインのみ）
  'example dotcom',
  'exampledot com',
  'example dot jp',
  'example  dot  io',
  'example dot xyz',
  'EXAMPLE DOT GG',
  // 2 文字の国別ドメインはすべて
  'example.nl',
  'steam-gifts.nl/claim',
  'login-twitch.eu',
  'bit.do',
  'free-steam.it',
  'mysite.ca',
  'evil.in',
  'evil.pl',
  // よく悪用される gTLD
  'free nitro: discord.gift/AbCdEf',
  'evil.zip',
  'phish.lol',
  'site.xxx',
  'event.tokyo',
  // IPv4
  '192.168.1.1',
  '192.168.1.1/a',
  '見て１９２．１６８．１．１',
  'ip 10.0.0.1:8080',
];

// 普通のチャット（URL ではない）
const URL_NEGATIVES = [
  'こんにちは！',
  'thank you. me too',
  'I love you. co-op is fun',
  'ver1.5 楽しみ',
  '3.14',
  'ok.',
  'mr. smith',
  'Mr.',
  'e.g.',
  'i.e.',
  'ver.2',
  'v1.2.3',
  'v1.2.3.4',
  '2024.12.07',
  'これはコメントです。またね',
  'see you to.morrow?', // to の後に英字が続くので TLD 扱いしない
  // 「www…」「ｗｗｗ．」（NFKC で www... / www. になる）は笑い
  'まじかwww…',
  'みんなwww…ありがとう',
  '今の動きうますぎｗｗｗ…',
  '草ｗｗｗ．',
  '草www.',
  'すごい...また明日',
  'anecdotes',
  'このゲームのドット絵いいね',
  // 英字の dot の後が主なドメイン以外の 2 文字の単語（以前は誤検知していた）
  'polka dot is cute',
  'put a dot on it',
  'a dot in the sky',
  'the dot is red',
  'red dot sight',
  'dot dot dot',
  'おつかれ。gg',
  '10.5km',
];

test('containsUrl: positives', () => {
  for (const s of URL_POSITIVES) assert.equal(containsUrl(s), true, s);
});

test('containsUrl: negatives (normal chat)', () => {
  for (const s of URL_NEGATIVES) assert.equal(containsUrl(s), false, s);
});

test('looksLikeLink is stricter than containsUrl (for relaying to external chats)', () => {
  for (const s of URL_POSITIVES) assert.equal(looksLikeLink(s), true, s);
  // 一覧にないドメインでも、リンクになりうる形（英数字 + ドット + 英字 2 文字以上）なら弾く
  for (const s of ['example.weirdtld', 'something.museum/x', 'see you to.morrow?', '日本語ドメイン.jp', 'abc。xyzabc', 'ＥＸＡＭＰＬＥ．ＮＥＷＴＬＤ']) {
    assert.equal(containsUrl(s), false, s);
    assert.equal(looksLikeLink(s), true, s);
  }
  for (const s of URL_NEGATIVES.filter((x) => x !== 'see you to.morrow?')) assert.equal(looksLikeLink(s), false, s);
});

// 見えない文字（幅のない文字・空白に見える文字）。sanitizeLine を通っても残るものを含む
const INVISIBLE_SAMPLES = [
  0x200d, // ZWJ（絵文字用に sanitizeLine が残す）
  0xfe0f, // 異体字セレクタ（同上）
  0xfe00,
  0xe0100, // 異体字セレクタ補助
  0x180f, // モンゴル文字の異体字セレクタ
  0x034f, // CGJ
  0x0600, // アラビア数字記号（書式制御）
  0x13430, // エジプト象形文字の書式制御
  0x1bca0, // 速記の書式制御
  0x0346, // 結合文字（前の文字と合成されないもの）
  0x20dd, // 囲み結合文字
  0x3164, // ハングルのフィラー
  0xffa0,
  0x115f,
  0x1160,
  0x2800, // 点字の空白
  0x1d159, // 音符の空白
  0x17b4, // クメール文字の見えない母音
  0x180e,
  0x2060,
  0x00ad,
  0xfeff,
];

test('URL detection is not fooled by invisible characters inside the domain', () => {
  const templates = [
    (c) => `discord${c}.gift/abc`,
    (c) => `discord.${c}gift/abc`,
    (c) => `steam-gifts${c}.nl/claim`,
    (c) => `example${c}dot${c}com`,
    (c) => `ex${c}ample${c}.${c}c${c}om`,
    (c) => `h${c}ttps://x`,
    (c) => `w${c}ww.example.org`,
  ];
  for (const cp of INVISIBLE_SAMPLES) {
    const c = String.fromCodePoint(cp);
    for (const tpl of templates) {
      const raw = tpl(c);
      // 生の文字列でも、表示用に無害化した後（実際に判定される文字列）でも。
      // 無害化で普通の空白になるもの（点字の空白など）は、見える空白なので対象外
      const clean = sanitizeLine(raw);
      for (const s of clean.includes(' ') ? [raw] : [raw, clean]) {
        const label = `U+${cp.toString(16)} ${JSON.stringify(s)}`;
        assert.equal(containsUrl(s), true, label);
        assert.equal(looksLikeLink(s), true, label);
      }
    }
  }
  // 見えない文字がドメインの終わりの区切りになっている場合もこれまでどおり
  assert.equal(containsUrl('example.com\u200Dabc'), true);
});

test('URL detection: no zero-width or blank character that survives sanitizeLine can hide a domain', () => {
  const INVISIBLE = /^[\p{Cf}\p{Mn}\p{Me}\p{Default_Ignorable_Code_Point}]$/u;
  const BLANK = new Set([0x115f, 0x1160, 0x2800, 0x303f, 0x3164, 0xffa0, 0x1d159]);
  const leaks = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    if (!INVISIBLE.test(c) && !BLANK.has(cp)) continue;
    for (const raw of [`discord${c}.gift/abc`, `discord.${c}gift/abc`]) {
      const s = sanitizeLine(raw);
      if (!s.includes(c)) continue; // sanitizeLine で消える・合成されるもの
      if (!containsUrl(s) || !looksLikeLink(s)) leaks.push(`U+${cp.toString(16)}`);
    }
  }
  assert.deepEqual(leaks, []);
});

test('URL detection: emoji sequences and Japanese text with invisible characters stay negative', () => {
  for (const s of [
    '👨\u200D👩\u200D👧 かわいい',
    '❤\uFE0F ありがとう。また明日',
    '草\u200Dwww.',
    'まじか\uFE0Fwww…',
    '葛\u{E0100}飾区に住んでます',
    'thank you.\u200D me too',
    'polka\u200D dot is cute',
    '🏳\uFE0F\u200D🌈 おつかれ。gg',
  ]) {
    const t = sanitizeLine(s);
    assert.equal(containsUrl(t), false, t);
    assert.equal(looksLikeLink(t), false, t);
  }
});

test('URL detection does not blow up on long input', () => {
  const start = Date.now();
  for (const s of ['a'.repeat(5000), 'a-'.repeat(2500), 'h '.repeat(2000), '1.'.repeat(2000), 'adot'.repeat(1000), 'a ドット '.repeat(500), 'a dot '.repeat(800), 'a\u200D'.repeat(2500), 'a\u200D.'.repeat(1600)]) {
    containsUrl(s);
    looksLikeLink(s);
  }
  assert.ok(Date.now() - start < 1000);
});

test('inspectContent', () => {
  const ngMatcher = createNgMatcher(['死ね']);
  assert.deepEqual(inspectContent(['しね'], { ngMatcher, blockUrls: true }), []);
  assert.deepEqual(inspectContent(['死ね example.com'], { ngMatcher, blockUrls: true }), ['NGワード: 死ね', 'URLを含む']);
  assert.deepEqual(inspectContent(['example.com'], { ngMatcher, blockUrls: false }), []);
  // 名前欄もチェックする
  assert.deepEqual(inspectContent(['hello', '死ね太郎'], { ngMatcher, blockUrls: true }), ['NGワード: 死ね']);
});

test('TokenBucket', () => {
  const b = new TokenBucket({ capacity: 2, refillPerSec: 1 });
  const t = 1_000_000;
  assert.equal(b.take('k', 1, t).ok, true);
  assert.equal(b.take('k', 1, t).ok, true);
  const r = b.take('k', 1, t);
  assert.equal(r.ok, false);
  assert.equal(r.retryAfterMs, 1000);
  assert.equal(b.take('other', 1, t).ok, true);
  assert.equal(b.take('k', 1, t + 1000).ok, true);
  // check は消費しない
  assert.equal(b.check('k', 1, t + 2000).ok, true);
  assert.equal(b.check('k', 1, t + 2000).ok, true);
  b.sweep(t + 100000);
  assert.equal(b.map.size, 0);
});

test('TokenBucket evicts when maxKeys is exceeded', () => {
  const b = new TokenBucket({ capacity: 1, refillPerSec: 0.001, maxKeys: 3 });
  for (const k of ['a', 'b', 'c', 'd']) b.take(k, 1, 0);
  assert.equal(b.map.size, 3);
});

test('Cooldown', () => {
  const c = new Cooldown();
  assert.equal(c.remainingMs('k', 10000, 0), 0);
  c.mark('k', 0);
  assert.equal(c.remainingMs('k', 10000, 4000), 6000);
  assert.equal(c.remainingMs('k', 10000, 10000), 0);
  assert.equal(c.remainingMs('k', 0, 1), 0);
  c.sweep(1000, 5000);
  assert.equal(c.map.size, 0);
});

test('validateSettingsPatch', () => {
  assert.deepEqual(validateSettingsPatch({ slowMode: 5, open: false, mode: 'manual' }), { slowMode: 5, open: false, mode: 'manual' });
  assert.deepEqual(validateSettingsPatch({ slowMode: '7' }), { slowMode: 7 });
  assert.deepEqual(validateSettingsPatch({ title: '  タイトル\u202E  ' }), { title: 'タイトル' });
  assert.deepEqual(validateSettingsPatch({ ngWords: 'a\nb\n\na' }), { ngWords: ['a', 'b'] });
  assert.deepEqual(validateSettingsPatch({ publicUrl: 'https://example.com/' }), { publicUrl: 'https://example.com' });
  assert.deepEqual(validateSettingsPatch({ publicUrl: '' }), { publicUrl: '' });
  const bad = [
    { slowMode: -1 },
    { slowMode: 1.5 },
    { maxLength: 9999 },
    { open: 'yes' },
    { mode: 'other' },
    { title: '' },
    { title: 'x'.repeat(61) },
    { unknownKey: 1 },
    { publicUrl: 'javascript:alert(1)' },
    { publicUrl: 'https://user:pass@example.com' },
    { ngWords: [1, 2] },
  ];
  for (const p of bad) assert.throws(() => validateSettingsPatch(p), ValidationError, JSON.stringify(p));
  assert.throws(() => validateSettingsPatch(null), ValidationError);
});

test('config parsers', () => {
  assert.deepEqual(parseTrustProxy(undefined), { mode: 'auto' });
  assert.deepEqual(parseTrustProxy('0'), { mode: 'none' });
  assert.deepEqual(parseTrustProxy('cloudflare'), { mode: 'cloudflare' });
  assert.deepEqual(parseTrustProxy('true'), { mode: 'xff', hops: 1 });
  assert.deepEqual(parseTrustProxy('2'), { mode: 'xff', hops: 2 });
  assert.throws(() => parseTrustProxy('abc'));
  assert.equal(parsePublicUrl('https://a.example.com/'), 'https://a.example.com');
  assert.equal(parsePublicUrl(''), '');
  assert.throws(() => parsePublicUrl('ftp://x'));
});
