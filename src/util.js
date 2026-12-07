'use strict';

const crypto = require('node:crypto');
const net = require('node:net');

/** IPv6 アドレスを 8 グループ (各4桁) に展開する。不正なら null。 */
function expandIpv6(ip) {
  let s = ip.toLowerCase();
  // 末尾の埋め込み IPv4 (例: ::ffff:1.2.3.4, 64:ff9b::1.2.3.4) を 16 進 2 グループに変換
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (net.isIPv4(tail)) {
    const p = tail.split('.').map(Number);
    s = s.slice(0, lastColon + 1) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const parts = s.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  let groups;
  if (parts.length === 2) {
    const right = parts[1] ? parts[1].split(':') : [];
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null;
    groups = [...left, ...Array(fill).fill('0'), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8) return null;
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, '0'));
}

/**
 * レート制限・BAN 用に IP を正規化する。
 * - IPv4-mapped IPv6 (::ffff:1.2.3.4) は IPv4 に戻す
 * - IPv6 は /64 単位にまとめる（1 回線に /64 が割り当てられるのが一般的で、下位を変えるだけの回避を防ぐ）
 */
function normalizeIp(raw) {
  if (raw == null) return 'unknown';
  let ip = String(raw).trim();
  if (!ip) return 'unknown';
  if (ip.startsWith('[')) {
    const end = ip.indexOf(']');
    if (end > 0) ip = ip.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
    ip = ip.slice(0, ip.lastIndexOf(':'));
  }
  const pct = ip.indexOf('%');
  if (pct >= 0) ip = ip.slice(0, pct);
  const lower = ip.toLowerCase();
  if (lower.startsWith('::ffff:') && net.isIPv4(lower.slice(7))) return lower.slice(7);
  if (net.isIPv4(ip)) return ip;
  if (net.isIPv6(ip)) {
    const g = expandIpv6(ip);
    if (g) {
      // ::ffff:0:0/96 は上で処理済み。それ以外は /64 に丸める
      return g.slice(0, 4).join(':') + '::/64';
    }
  }
  return 'invalid:' + ip.slice(0, 64);
}

function isLoopback(addr) {
  if (!addr) return false;
  const a = String(addr).toLowerCase();
  return a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.');
}

function isPrivateOrLoopback(addr) {
  if (!addr) return false;
  let a = String(addr).toLowerCase();
  if (a.startsWith('::ffff:')) a = a.slice(7);
  if (isLoopback(a)) return true;
  if (net.isIPv4(a)) {
    const [x, y] = a.split('.').map(Number);
    return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254);
  }
  return a.startsWith('fc') || a.startsWith('fd') || a.startsWith('fe80');
}

function hmac(secret, data) {
  return crypto.createHmac('sha256', secret).update(String(data)).digest('base64url');
}

function sha256(data) {
  return crypto.createHash('sha256').update(String(data)).digest('base64url');
}

function randomId(bytes = 9) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** 長さに依存しない定数時間比較（入力をハッシュしてから比較する） */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** 指定タイムゾーンでの日付キー (YYYY-MM-DD)。表示用IDを日替わりにするために使う。 */
function dateKey(timeZone, now = Date.now()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return new Date(now).toISOString().slice(0, 10);
  }
}

/** 文字数（サロゲートペアを 1 文字と数える） */
function charLength(s) {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

module.exports = {
  expandIpv6,
  normalizeIp,
  isLoopback,
  isPrivateOrLoopback,
  hmac,
  sha256,
  randomId,
  safeEqual,
  dateKey,
  charLength,
};
