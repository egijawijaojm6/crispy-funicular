'use strict';

const MAX_BUFFERED_BYTES = 1024 * 1024; // 1MB 以上溜まった（受信が遅すぎる）接続は切る
// 一部のプロキシ・セキュリティソフトは最初の数KBを溜めてから流すため、接続直後に詰め物を送る
const PADDING = `:${' '.repeat(2048)}\n\n`;

/**
 * Server-Sent Events の接続を束ねて一斉送信する。
 */
class Hub {
  constructor({ maxClients = 5000, maxPerKey = 20, heartbeatMs = 20000 } = {}) {
    this.maxClients = maxClients;
    this.maxPerKey = maxPerKey;
    this.clients = new Set();
    this.perKey = new Map();
    this.heartbeat = setInterval(() => this._ping(), heartbeatMs);
    this.heartbeat.unref?.();
  }

  /**
   * 接続を登録する。上限超過なら null を返す（呼び出し側で 429/503 を返す）。
   * meta は任意の付加情報（クライアント種別・セッションなど）。
   */
  add(req, res, { key, meta = {} } = {}) {
    if (this.clients.size >= this.maxClients) return { error: 'server_busy' };
    const n = this.perKey.get(key) || 0;
    if (n >= this.maxPerKey) return { error: 'too_many_connections' };

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.socket?.setNoDelay?.(true);
    res.socket?.setKeepAlive?.(true, 30000);
    res.write(PADDING);
    res.write('retry: 3000\n\n');

    const client = { req, res, key, meta, closed: false };
    this.clients.add(client);
    this.perKey.set(key, n + 1);

    const cleanup = () => {
      if (client.closed) return;
      client.closed = true;
      this.clients.delete(client);
      const c = (this.perKey.get(key) || 1) - 1;
      if (c <= 0) this.perKey.delete(key);
      else this.perKey.set(key, c);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    client.cleanup = cleanup;
    return { client };
  }

  static format(event, data) {
    // JSON.stringify は改行を含まないので 1 行の data: で送れる
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  _write(client, chunk) {
    if (client.closed) return;
    if (client.res.writableLength > MAX_BUFFERED_BYTES) {
      client.res.destroy();
      client.cleanup();
      return;
    }
    try {
      client.res.write(chunk);
    } catch {
      client.cleanup();
    }
  }

  send(client, event, data) {
    this._write(client, Hub.format(event, data));
  }

  /** filter を渡すと一部の接続にだけ送る */
  broadcast(event, data, filter) {
    if (this.clients.size === 0) return;
    const chunk = Hub.format(event, data);
    for (const c of this.clients) {
      if (!filter || filter(c)) this._write(c, chunk);
    }
  }

  /** filter(data) で接続ごとに中身を変えて送る */
  broadcastEach(event, makeData) {
    for (const c of this.clients) {
      const d = makeData(c);
      if (d !== undefined) this._write(c, Hub.format(event, d));
    }
  }

  _ping() {
    const chunk = Hub.format('ping', { t: Date.now() });
    for (const c of this.clients) this._write(c, chunk);
  }

  count(filter) {
    if (!filter) return this.clients.size;
    let n = 0;
    for (const c of this.clients) if (filter(c)) n++;
    return n;
  }

  closeWhere(filter) {
    for (const c of [...this.clients]) {
      if (filter(c)) {
        c.res.end();
        c.cleanup();
      }
    }
  }

  close() {
    clearInterval(this.heartbeat);
    for (const c of [...this.clients]) {
      c.res.end();
      c.cleanup();
    }
  }
}

module.exports = { Hub };
