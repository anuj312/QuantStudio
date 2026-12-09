'use strict';

/**
 * Minimal Kite Connect WebSocket (KiteTicker) client: read-only market data.
 *
 * Binary frame layout (https://kite.trade/docs/connect/v3/websocket/):
 *   [0-2]  int16  number of packets
 *   then per packet: int16 length + packet bytes
 * Packet (all big-endian, prices in paise; currency segment ÷ 1e7, BCD ÷ 1e4):
 *   0 token · 4 ltp · 8 last qty · 12 avg price · 16 volume · 20 total buy qty · 24 total sell qty
 *   28 open · 32 high · 36 low · 40 close                                  (quote mode ends at 44)
 *   44 last trade time · 48 OI · 52 OI day high · 56 OI day low · 60 exchange timestamp
 *   64-184 depth: 10 × (qty int32, price int32, orders int16, 2 pad) — 5 bids then 5 offers (full = 184)
 * Index packets (segment 9) are 28 (quote) / 32 (full) bytes with a different layout.
 * A 1-byte message is a heartbeat. Text messages are JSON (errors, broker messages, order updates).
 */

const { EventEmitter } = require('node:events');

const WS_URL = 'wss://ws.kite.trade';
const SEGMENT_CDS = 3;
const SEGMENT_BCD = 6;
const SEGMENT_INDICES = 9;

function divisorFor(token) {
  const segment = token & 0xff;
  if (segment === SEGMENT_CDS) return 1e7;
  if (segment === SEGMENT_BCD) return 1e4;
  return 100;
}

function parsePacket(buf) {
  if (!buf || buf.length < 8) return null;
  const token = buf.readUInt32BE(0);
  const segment = token & 0xff;
  const div = divisorFor(token);
  const price = off => buf.readUInt32BE(off) / div;

  if (buf.length === 8) {
    return { token, mode: 'ltp', tradable: segment !== SEGMENT_INDICES, ltp: price(4) };
  }

  if (segment === SEGMENT_INDICES && (buf.length === 28 || buf.length === 32)) {
    const close = price(20);
    const ltp = price(4);
    const tick = {
      token,
      mode: buf.length === 28 ? 'quote' : 'full',
      tradable: false,
      ltp,
      ohlc: { high: price(8), low: price(12), open: price(16), close },
      change: close ? ((ltp - close) * 100) / close : 0,
    };
    if (buf.length === 32) tick.exchangeTimestamp = buf.readUInt32BE(28) * 1000;
    return tick;
  }

  if (buf.length !== 44 && buf.length !== 184) return null;

  const ltp = price(4);
  const close = price(40);
  const tick = {
    token,
    mode: buf.length === 44 ? 'quote' : 'full',
    tradable: true,
    ltp,
    lastQty: buf.readUInt32BE(8),
    avgPrice: price(12),
    volume: buf.readUInt32BE(16),
    tbq: buf.readUInt32BE(20),
    tsq: buf.readUInt32BE(24),
    ohlc: { open: price(28), high: price(32), low: price(36), close },
    change: close ? ((ltp - close) * 100) / close : 0,
  };

  if (buf.length === 184) {
    const ltt = buf.readUInt32BE(44);
    const ets = buf.readUInt32BE(60);
    tick.lastTradeTime = ltt ? ltt * 1000 : null;
    tick.oi = buf.readUInt32BE(48);
    tick.oiDayHigh = buf.readUInt32BE(52);
    tick.oiDayLow = buf.readUInt32BE(56);
    tick.exchangeTimestamp = ets ? ets * 1000 : null;
    const buy = [];
    const sell = [];
    for (let i = 0; i < 10; i++) {
      const off = 64 + i * 12;
      const level = {
        quantity: buf.readUInt32BE(off),
        price: buf.readUInt32BE(off + 4) / div,
        orders: buf.readUInt16BE(off + 8),
      };
      (i < 5 ? buy : sell).push(level);
    }
    tick.depth = { buy, sell };
  }
  return tick;
}

/** Splits one binary frame into ticks. Heartbeats (1 byte) and short frames yield []. */
function parseBinaryFrame(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < 4) return [];
  const count = buf.readUInt16BE(0);
  const ticks = [];
  let off = 2;
  for (let i = 0; i < count; i++) {
    if (off + 2 > buf.length) break;
    const len = buf.readUInt16BE(off);
    off += 2;
    if (off + len > buf.length) break;
    const tick = parsePacket(buf.subarray(off, off + len));
    if (tick) ticks.push(tick);
    off += len;
  }
  return ticks;
}

class KiteTicker extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.apiKey
   * @param {string} opts.accessToken
   * @param {Function} [opts.WebSocketImpl] defaults to the `ws` package
   * @param {number} [opts.maxReconnectDelayMs]
   * @param {number} [opts.maxReconnectAttempts]
   */
  constructor({ apiKey, accessToken, WebSocketImpl, maxReconnectDelayMs = 60000, maxReconnectAttempts = 300 } = {}) {
    super();
    this.apiKey = apiKey;
    this.accessToken = accessToken;
    this.WebSocketImpl = WebSocketImpl || require('ws');
    this.maxReconnectDelayMs = maxReconnectDelayMs;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.ws = null;
    this.connected = false;
    this.wanted = new Map(); // token -> mode
    this.attempts = 0;
    this.reconnectTimer = null;
    this.stopped = false;
    this.lastMessageAt = 0;
  }

  connect() {
    this.stopped = false;
    clearTimeout(this.reconnectTimer);
    const url = `${WS_URL}?api_key=${encodeURIComponent(this.apiKey)}&access_token=${encodeURIComponent(this.accessToken)}`;
    const ws = new this.WebSocketImpl(url);
    this.ws = ws;
    if (ws.binaryType !== undefined) ws.binaryType = 'nodebuffer';

    ws.on('open', () => {
      this.connected = true;
      this.attempts = 0;
      this._sendSubscriptions();
      this.emit('connect');
    });

    ws.on('message', (data, isBinary) => {
      this.lastMessageAt = Date.now();
      const binary = isBinary !== undefined ? isBinary : typeof data !== 'string';
      if (!binary) {
        let msg = null;
        try {
          msg = JSON.parse(String(data));
        } catch {
          return;
        }
        if (msg?.type === 'error') this.emit('error', new Error(String(msg.data || 'Kite ticker error')));
        else this.emit('message', msg);
        return;
      }
      const ticks = parseBinaryFrame(data);
      if (ticks.length) this.emit('ticks', ticks);
    });

    // Handshake rejected (bad/expired token answers HTTP 403): retrying cannot help
    ws.on('unexpected-response', (_req, res) => {
      const code = res?.statusCode;
      const err = new Error(`Kite ticker handshake rejected (HTTP ${code})`);
      err.status = code;
      if (code === 403 || code === 401) {
        this.stopped = true;
        err.tokenError = true;
      }
      this.emit('error', err);
      try {
        ws.terminate?.();
      } catch {
        // ignore
      }
    });

    ws.on('error', err => {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    });

    ws.on('close', code => {
      const wasCurrent = this.ws === ws;
      this.connected = false;
      this.emit('close', code);
      if (wasCurrent && !this.stopped) this._scheduleReconnect();
    });
  }

  _scheduleReconnect() {
    this.attempts += 1;
    if (this.attempts > this.maxReconnectAttempts) {
      this.stopped = true;
      this.emit('noreconnect');
      return;
    }
    const delay = Math.min(this.maxReconnectDelayMs, 1000 * Math.pow(1.8, Math.min(8, this.attempts)));
    this.emit('reconnect', this.attempts, delay);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  _send(obj) {
    if (!this.ws || !this.connected) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  _sendSubscriptions() {
    const byMode = new Map();
    for (const [token, mode] of this.wanted) {
      if (!byMode.has(mode)) byMode.set(mode, []);
      byMode.get(mode).push(token);
    }
    for (const [mode, tokens] of byMode) {
      for (let i = 0; i < tokens.length; i += 500) {
        const batch = tokens.slice(i, i + 500);
        this._send({ a: 'subscribe', v: batch });
        this._send({ a: 'mode', v: [mode, batch] });
      }
    }
  }

  /** Subscribes tokens (kept across reconnects). Mode: 'ltp' | 'quote' | 'full'. */
  subscribe(tokens, mode = 'full') {
    const list = (tokens || []).map(Number).filter(Number.isFinite);
    for (const t of list) this.wanted.set(t, mode);
    if (this.connected && list.length) {
      for (let i = 0; i < list.length; i += 500) {
        const batch = list.slice(i, i + 500);
        this._send({ a: 'subscribe', v: batch });
        this._send({ a: 'mode', v: [mode, batch] });
      }
    }
  }

  close() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.connected = false;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }
}

module.exports = { KiteTicker, parseBinaryFrame, parsePacket, divisorFor, WS_URL };
