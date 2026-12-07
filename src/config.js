'use strict';

const path = require('node:path');

/**
 * TRUST_PROXY の解釈
 *   auto (既定)  : 接続元がループバック (127.0.0.1 / ::1) のときだけ CF-Connecting-IP / X-Forwarded-For を信頼。
 *                  同じPCで cloudflared を動かす構成ならそのまま動く。
 *   0 / false     : プロキシヘッダを一切信頼しない（直接公開するとき）。
 *   cloudflare    : 常に CF-Connecting-IP を信頼（Cloudflare 経由でしか到達できない構成のときだけ）。
 *   1..10 / true  : X-Forwarded-For の右から N 番目をクライアントIPとみなす（Render などのリバースプロキシ配下）。
 */
function parseTrustProxy(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === '' || v === 'auto') return { mode: 'auto' };
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return { mode: 'none' };
  if (v === 'cloudflare' || v === 'cf') return { mode: 'cloudflare' };
  if (v === 'true' || v === 'yes' || v === 'on') return { mode: 'xff', hops: 1 };
  const n = Number(v);
  if (Number.isInteger(n) && n >= 1 && n <= 10) return { mode: 'xff', hops: n };
  throw new Error(`TRUST_PROXY の値が不正です: "${value}"（auto / 0 / cloudflare / 1〜10 のいずれか）`);
}

function parsePort(value) {
  if (value == null || value === '') return 3000;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`PORT の値が不正です: "${value}"`);
  return n;
}

function parseCookieSecure(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return 'auto';
}

function parsePublicUrl(value) {
  const v = String(value ?? '').trim().replace(/\/+$/, '');
  if (!v) return '';
  let u;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`PUBLIC_URL の値が不正です: "${value}"`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('PUBLIC_URL は http(s):// で始めてください');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

/**
 * 待ち受けるアドレス。
 * 自分のPCで動かす場合は 127.0.0.1（このPCからだけ接続可。外部公開はトンネル経由）にしておくのが安全。
 * クラウド（Render など）やコンテナでは 0.0.0.0 でないと外から届かないので、よく使われる環境変数で判定する。
 */
function defaultHost(env) {
  const cloud = ['RENDER', 'FLY_APP_NAME', 'RAILWAY_ENVIRONMENT', 'K_SERVICE', 'DYNO', 'KOYEB_APP_NAME', 'CODESANDBOX_HOST'];
  return cloud.some((k) => env[k]) ? '0.0.0.0' : '127.0.0.1';
}

function parseAdminAccess(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === '' || v === 'any' || v === 'all') return 'any';
  if (v === 'local') return 'local';
  throw new Error(`ADMIN_ACCESS の値が不正です: "${value}"（any / local）`);
}

function loadConfig(env = process.env) {
  return {
    port: parsePort(env.PORT),
    host: env.HOST || defaultHost(env),
    adminAccess: parseAdminAccess(env.ADMIN_ACCESS),
    adminPassword: env.ADMIN_PASSWORD || '',
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    dataDir: path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data')),
    secret: env.SECRET || '',
    cookieSecure: parseCookieSecure(env.COOKIE_SECURE),
    publicUrl: parsePublicUrl(env.PUBLIC_URL),
    idTimeZone: env.ID_TIMEZONE || 'Asia/Tokyo',
  };
}

module.exports = { loadConfig, parseTrustProxy, parsePublicUrl, parseAdminAccess, defaultHost };
