'use strict';

// 起動スクリプト（server.js）の .env 読み込みのテスト。実際に別プロセスで起動して確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { request, tmpDir } = require('./helpers');

const ROOT = path.join(__dirname, '..');

/** server.js を一時フォルダにコピーし（src はリンク）、その横に .env を置く。リポジトリの .env には触れない */
function makeAppDir(envText) {
  const dir = tmpDir();
  fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(dir, 'server.js'));
  fs.symlinkSync(path.join(ROOT, 'src'), path.join(dir, 'src'), 'junction');
  fs.writeFileSync(path.join(dir, '.env'), envText);
  return dir;
}

function runServer(dir, nodeArgs = []) {
  // 開発者の環境変数（PORT や ADMIN_PASSWORD など）が混ざらないよう、最小限の環境で起動する
  const env = { PATH: process.env.PATH || '' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const child = spawn(process.execPath, [...nodeArgs, path.join(dir, 'server.js')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (d) => (out.stdout += d));
  child.stderr.setEncoding('utf8').on('data', (d) => (out.stderr += d));
  const exited = once(child, 'exit').then(([code]) => code);
  return { child, out, exited };
}

/** 標準出力に re が現れるのを待つ（先に終了したら失敗） */
async function waitForOutput(proc, re, ms = 10000) {
  const start = Date.now();
  let done = false;
  proc.exited.then(() => (done = true));
  while (Date.now() - start < ms) {
    const m = proc.out.stdout.match(re);
    if (m) return m;
    if (done) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server output did not match ${re}\nstdout: ${proc.out.stdout}\nstderr: ${proc.out.stderr}`);
}

test('server.js: .env があるのに読み込めない古い Node.js では、黙って無視せずにエラーで止まる', async () => {
  const dir = makeAppDir('PORT=0\nADMIN_ACCESS=local\n');
  const preload = path.join(dir, 'no-loadenvfile.js');
  fs.writeFileSync(preload, 'delete process.loadEnvFile;\n'); // Node.js 20.11 以前を再現
  const proc = runServer(dir, ['-r', preload]);
  const timer = setTimeout(() => proc.child.kill('SIGKILL'), 10000);
  const code = await proc.exited;
  clearTimeout(timer);
  assert.equal(code, 1);
  assert.match(proc.out.stderr, /Node\.js 20\.12 以降/);
  assert.ok(proc.out.stderr.includes(process.version), proc.out.stderr);
  assert.doesNotMatch(proc.out.stdout, /起動しました/);
});

test('server.js: .env の設定（ダブルクォートで囲んだ # や空白を含むパスワード、ADMIN_ACCESS=local）が読み込まれる', { skip: typeof process.loadEnvFile !== 'function' }, async () => {
  const password = 'Stream#2024 abc';
  const envText = ['PORT=0', 'HOST=127.0.0.1', `DATA_DIR='${path.join(tmpDir(), 'data')}'`, 'ADMIN_ACCESS=local', `ADMIN_PASSWORD="${password}"`, ''].join('\n');
  const proc = runServer(makeAppDir(envText));
  try {
    const m = await waitForOutput(proc, /http:\/\/localhost:(\d+)\/admin/);
    await waitForOutput(proc, /ADMIN_ACCESS=local/);
    const base = `http://127.0.0.1:${m[1]}`;
    const ok = await request(base, 'POST', '/api/admin/login', { json: { password } });
    assert.equal(ok.status, 200, ok.text);
    // # 以降がコメント扱いされて「Stream」に切り詰められていないこと
    const cut = await request(base, 'POST', '/api/admin/login', { json: { password: 'Stream' } });
    assert.equal(cut.status, 401, cut.text);
  } finally {
    proc.child.kill('SIGTERM');
    await proc.exited;
  }
});
