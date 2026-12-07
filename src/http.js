'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self' data:",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

function securityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
}

function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

/**
 * JSON ボディを読む。
 * - Content-Type: application/json 以外は拒否（他サイトからのフォーム送信 = CSRF を防ぐ）
 * - サイズ上限を超えたら 413
 */
function readJson(req, limitBytes) {
  const ct = String(req.headers['content-type'] || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (ct !== 'application/json') return Promise.reject(new HttpError(415, 'unsupported_media_type', 'Content-Type は application/json にしてください'));
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limitBytes) return Promise.reject(new HttpError(413, 'too_large', 'データが大きすぎます'));
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    const onData = (c) => {
      if (done) return;
      size += c.length;
      if (size > limitBytes) {
        done = true;
        req.removeListener('data', onData);
        req.resume();
        reject(new HttpError(413, 'too_large', 'データが大きすぎます'));
        return;
      }
      chunks.push(c);
    };
    req.on('data', onData);
    req.on('end', () => {
      if (done) return;
      done = true;
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(new HttpError(400, 'bad_json', 'JSON の形式が不正です'));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new HttpError(400, 'bad_json', 'JSON オブジェクトを送ってください'));
        return;
      }
      resolve(parsed);
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function parseCookies(req) {
  const out = Object.create(null);
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k || k in out) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function serializeCookie(name, value, { maxAge, httpOnly = true, sameSite = 'Lax', secure = false, path: p = '/' } = {}) {
  let s = `${name}=${encodeURIComponent(value)}; Path=${p}; SameSite=${sameSite}`;
  if (maxAge != null) s += `; Max-Age=${Math.floor(maxAge)}`;
  if (httpOnly) s += '; HttpOnly';
  if (secure) s += '; Secure';
  return s;
}

function appendSetCookie(res, cookie) {
  const prev = res.getHeader('Set-Cookie');
  if (!prev) res.setHeader('Set-Cookie', [cookie]);
  else res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : [prev]), cookie]);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * public/ 配下を起動時にメモリへ読み込む（パストラバーサルの余地をなくすため、URL→ファイルは固定表で引く）。
 */
function loadAssets(publicDir) {
  const assets = new Map();
  const add = (urlPath, file) => {
    const body = fs.readFileSync(file);
    const ext = path.extname(file).toLowerCase();
    const etag = '"' + crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20) + '"';
    assets.set(urlPath, { body, type: MIME[ext] || 'application/octet-stream', etag });
  };
  add('/', path.join(publicDir, 'index.html'));
  add('/overlay', path.join(publicDir, 'overlay.html'));
  add('/admin', path.join(publicDir, 'admin.html'));
  const staticDir = path.join(publicDir, 'static');
  for (const name of fs.readdirSync(staticDir)) {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) continue;
    const file = path.join(staticDir, name);
    if (!fs.statSync(file).isFile()) continue;
    add(`/static/${name}`, file);
  }
  return assets;
}

function serveAsset(req, res, asset) {
  const headers = {
    'Content-Type': asset.type,
    ETag: asset.etag,
    'Cache-Control': 'no-cache',
  };
  if (req.headers['if-none-match'] === asset.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  headers['Content-Length'] = asset.body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : asset.body);
}

module.exports = {
  HttpError,
  securityHeaders,
  sendJson,
  readJson,
  parseCookies,
  serializeCookie,
  appendSetCookie,
  loadAssets,
  serveAsset,
};
