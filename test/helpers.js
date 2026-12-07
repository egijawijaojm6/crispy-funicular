'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

const silentLogger = { log() {}, info() {}, warn() {}, error() {} };

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'anon-chat-test-'));
}

async function startApp(overrides = {}, opts = {}) {
  const config = {
    port: 0,
    host: '127.0.0.1',
    adminPassword: 'correct-horse-battery',
    trustProxy: { mode: 'auto' },
    dataDir: tmpDir(),
    secret: '',
    cookieSecure: 'auto',
    publicUrl: '',
    idTimeZone: 'Asia/Tokyo',
    ...overrides,
  };
  const app = await createApp(config, { logger: silentLogger, ...opts });
  const addr = await app.listen(0, '127.0.0.1');
  return { app, config, base: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

/** 素の http でリクエストする（fetch では送れないヘッダもテストするため） */
function request(base, method, urlPath, { headers = {}, body, json } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    let payload = body;
    if (json !== undefined) {
      payload = JSON.stringify(json);
      if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/json';
    }
    if (payload != null) h['Content-Length'] = Buffer.byteLength(payload);
    const req = http.request(base + urlPath, { method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          /* not json */
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json: data });
      });
    });
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

/** SSE を開いてイベントを順に受け取る */
function openSse(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const events = [];
      let cursor = 0;
      let waiter = null;
      let buf = '';
      res.setEncoding('utf8');
      const check = () => {
        if (!waiter) return;
        for (let i = cursor; i < events.length; i++) {
          if (events[i].event === waiter.name) {
            cursor = i + 1;
            const w = waiter;
            waiter = null;
            clearTimeout(w.timer);
            w.resolve(events[i].data);
            return;
          }
        }
      };
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let event = 'message';
          let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (!data) continue;
          events.push({ event, data: JSON.parse(data) });
        }
        check();
      });
      const ended = new Promise((r) => res.on('close', r));
      resolve({
        res,
        ended,
        status: res.statusCode,
        headers: res.headers,
        events,
        next(name, timeoutMs = 3000) {
          return new Promise((res2, rej2) => {
            const timer = setTimeout(() => {
              waiter = null;
              rej2(new Error(`timeout waiting for SSE event "${name}"`));
            }, timeoutMs);
            waiter = { name, resolve: res2, timer };
            check();
          });
        },
        /** これ以降に name のイベントが来ないことを確認 */
        async none(name, waitMs = 300) {
          const start = events.length;
          await new Promise((r) => setTimeout(r, waitMs));
          return !events.slice(start).some((e) => e.event === name);
        },
        close() {
          req.destroy();
        },
      });
    });
    req.on('error', reject);
  });
}

function cookieFrom(res, name) {
  const list = res.headers['set-cookie'] || [];
  for (const c of list) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (pair.slice(0, i) === name) return pair.slice(i + 1);
  }
  return null;
}

async function login(base, password = 'correct-horse-battery') {
  const r = await request(base, 'POST', '/api/admin/login', { json: { password } });
  if (r.status !== 200) throw new Error(`login failed: ${r.status} ${r.text}`);
  return `ac_admin=${cookieFrom(r, 'ac_admin')}`;
}

/** X-Forwarded-For で別の視聴者になりすます（テストは 127.0.0.1 から来るので TRUST_PROXY=auto で信頼される） */
function asViewer(ip, cid) {
  const h = { 'X-Forwarded-For': ip };
  if (cid) h.Cookie = `ac_cid=${cid}`;
  return h;
}

module.exports = { startApp, request, openSse, cookieFrom, login, asViewer, tmpDir, silentLogger };
