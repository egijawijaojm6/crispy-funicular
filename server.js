#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

// .env があれば読み込む（すでに設定されている環境変数が優先）。Node.js 20.12 以降
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  if (typeof process.loadEnvFile !== 'function') {
    // 黙って読み飛ばすと ADMIN_ACCESS=local や ADMIN_PASSWORD が効かないまま公開されてしまうので止める
    console.error(`.env を読み込むには Node.js 20.12 以降（おすすめは 22 以降）が必要です（現在 ${process.version}）。`);
    console.error('https://nodejs.org/ から LTS 版をインストールし直してください。');
    process.exit(1);
  }
  try {
    process.loadEnvFile(envFile);
  } catch (err) {
    console.error(`.env の読み込みに失敗しました: ${err.message}`);
    process.exit(1);
  }
}

const { loadConfig } = require('./src/config');
const { createApp } = require('./src/app');
const { createRelays } = require('./src/relay');

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`設定エラー: ${err.message}`);
    process.exit(1);
  }

  const app = await createApp(config, { createRelays });
  try {
    await app.listen();
  } catch (err) {
    if (err.code === 'EADDRINUSE') console.error(`ポート ${config.port} は使用中です。PORT=3001 のように別のポートを指定してください。`);
    else console.error(err);
    process.exit(1);
  }

  const local = `http://localhost:${app.server.address().port}`;
  const lines = [
    '',
    '  匿名チャットサーバーを起動しました',
    '',
    `  視聴者用ページ : ${config.publicUrl || local}/`,
    `  OBS オーバーレイ: ${local}/overlay`,
    `  管理画面       : ${local}/admin`,
    '',
  ];
  if (config.host === '127.0.0.1' || config.host === 'localhost') {
    lines.push('  ※ このPCからだけ接続できる設定です（HOST=127.0.0.1）。視聴者への公開は');
    lines.push('    Cloudflare Tunnel などを使ってください（README「視聴者に公開する」）。');
    lines.push('');
  }
  if (config.adminAccess === 'local') {
    lines.push('  ※ ADMIN_ACCESS=local: 管理画面はこのPCからだけ開けます');
    lines.push('');
  }
  if (app.passwordGenerated) {
    lines.push(`  管理画面のパスワード（自動生成）: ${app.adminPassword}`);
    lines.push('  ※ 環境変数 ADMIN_PASSWORD で好きなパスワードに変更できます');
    lines.push('');
  }
  console.log(lines.join('\n'));

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} を受信したので終了します…`);
    const force = setTimeout(() => {
      try {
        app.store.saveSync();
      } catch {
        /* ignore */
      }
      process.exit(0);
    }, 3000);
    force.unref();
    app
      .close()
      .catch((err) => console.error(err))
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
