'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');

const sectors = require('../src/market/sectors');
const { parseBinaryFrame, parsePacket, KiteTicker } = require('../src/kite/ticker');
const { KiteClient, parseInstrumentsCsv, parseKiteTime, formatIstDateTime } = require('../src/kite/client');
const { MarketState, volumeProfile, floorPivots, buildupLabel, barSplit } = require('../src/market/market-state');
const { KiteFeed, resolveEquities, nearestFutures } = require('../src/feed/kite-feed');
const { DemoFeed } = require('../src/feed/demo-feed');
const { FlowService } = require('../src/index');

const IST = iso => Date.parse(`${iso}+05:30`);

// ---------------------------------------------------------------- sectors

test('sectors: first non-index group wins; OTHERS is only listed while some name falls into it', () => {
  assert.equal(sectors.SECTOR_OF.get('ADANIENT'), 'METAL'); // also in NIFTY_50, METAL comes first
  assert.equal(sectors.SECTOR_OF.get('BHARTIARTL'), 'DURABLES'); // listed with the telecom names (was alone in OTHERS)
  assert.equal(sectors.SECTOR_OF.get('SBIN'), 'PSUBANK');
  assert.equal(sectors.SECTOR_OF.get('M&M'), 'AUTO');
  assert.ok(!sectors.SECTORS.includes('NIFTY_50'));
  assert.ok(!sectors.SECTORS.includes('OTHERS'), 'every stock in the map has a sector (BHARTIARTL moved to DURABLES)');
  assert.equal(sectors.displayName('PSUBANK'), 'PSU BANK');
  assert.equal(sectors.displayName('FINSERVICE'), 'FIN SERVICE');
  assert.equal(sectors.sectorFor('sbin'), 'PSU BANK');
  assert.equal(sectors.sectorFor('NOPE'), null);
  assert.ok(sectors.NIFTY50.has('RELIANCE'));
  // every listed name is in the universe exactly once, sorted
  const all = new Set(Object.values(sectors.SECTOR_DEFINITIONS).flat());
  assert.equal(sectors.ALL_SYMBOLS.length, all.size);
  assert.deepEqual([...sectors.ALL_SYMBOLS].sort(), sectors.ALL_SYMBOLS);
});

// ---------------------------------------------------------------- ticker

function fullPacket({ token, ltp, lastQty = 5, avg, volume, tbq, tsq, o, h, l, c, ltt, oi = 0, ets, bids = [], asks = [] }, div = 100) {
  const b = Buffer.alloc(184);
  const p = v => Math.round(v * div);
  b.writeUInt32BE(token, 0);
  b.writeUInt32BE(p(ltp), 4);
  b.writeUInt32BE(lastQty, 8);
  b.writeUInt32BE(p(avg), 12);
  b.writeUInt32BE(volume, 16);
  b.writeUInt32BE(tbq, 20);
  b.writeUInt32BE(tsq, 24);
  b.writeUInt32BE(p(o), 28);
  b.writeUInt32BE(p(h), 32);
  b.writeUInt32BE(p(l), 36);
  b.writeUInt32BE(p(c), 40);
  b.writeUInt32BE(ltt, 44);
  b.writeUInt32BE(oi, 48);
  b.writeUInt32BE(oi + 10, 52);
  b.writeUInt32BE(Math.max(0, oi - 10), 56);
  b.writeUInt32BE(ets, 60);
  [...bids, ...asks].forEach((lvl, i) => {
    const off = 64 + i * 12;
    b.writeUInt32BE(lvl.quantity, off);
    b.writeUInt32BE(p(lvl.price), off + 4);
    b.writeUInt16BE(lvl.orders, off + 8);
  });
  return b;
}

function frame(packets) {
  const parts = [Buffer.alloc(2)];
  parts[0].writeUInt16BE(packets.length, 0);
  for (const pk of packets) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(pk.length, 0);
    parts.push(len, pk);
  }
  return Buffer.concat(parts);
}

test('ticker: parses FULL packets (prices ÷ 100, depth, timestamps) and quote/ltp packets in one frame', () => {
  const ltt = Math.floor(IST('2026-11-20T10:01:02') / 1000);
  const levels = n => Array.from({ length: 5 }, (_, i) => ({ quantity: 100 + i, price: n - i * 0.05, orders: i + 1 }));
  const full = fullPacket({
    token: 738561, // NSE segment (token & 0xff === 1)
    ltp: 2928.45, avg: 2915.1, volume: 4_250_000, tbq: 310_000, tsq: 270_000,
    o: 2900, h: 2940.5, l: 2895.25, c: 2890.1, ltt, ets: ltt + 1, oi: 0,
    bids: levels(2928.4), asks: levels(2928.5).map(x => ({ ...x, price: x.price + 0.2 })),
  });
  const quote = Buffer.alloc(44);
  quote.writeUInt32BE(408065, 0);
  quote.writeUInt32BE(150025, 4);
  quote.writeUInt32BE(148000, 40);
  const ltp = Buffer.alloc(8);
  ltp.writeUInt32BE(884737, 0);
  ltp.writeUInt32BE(98765, 4);

  const ticks = parseBinaryFrame(frame([full, quote, ltp]));
  assert.equal(ticks.length, 3);
  const t = ticks[0];
  assert.equal(t.mode, 'full');
  assert.equal(t.token, 738561);
  assert.equal(t.ltp, 2928.45);
  assert.equal(t.avgPrice, 2915.1);
  assert.equal(t.volume, 4_250_000);
  assert.equal(t.tbq, 310_000);
  assert.deepEqual(t.ohlc, { open: 2900, high: 2940.5, low: 2895.25, close: 2890.1 });
  assert.equal(t.lastTradeTime, ltt * 1000);
  assert.equal(t.exchangeTimestamp, (ltt + 1) * 1000);
  assert.equal(t.depth.buy.length, 5);
  assert.equal(t.depth.sell.length, 5);
  assert.deepEqual(t.depth.buy[0], { quantity: 100, price: 2928.4, orders: 1 });
  assert.equal(t.depth.sell[0].price, 2928.7);
  assert.equal(ticks[1].mode, 'quote');
  assert.equal(ticks[1].ltp, 1500.25);
  assert.ok(Math.abs(ticks[1].change - ((1500.25 - 1480) / 1480) * 100) < 1e-9);
  assert.deepEqual(ticks[2], { token: 884737, mode: 'ltp', tradable: true, ltp: 987.65 });

  assert.deepEqual(parseBinaryFrame(Buffer.from([0])), [], '1-byte heartbeat');
  // currency segment (3) prices are ÷ 1e7
  const cds = Buffer.alloc(8);
  cds.writeUInt32BE((1234 << 8) | 3, 0);
  cds.writeUInt32BE(834512345, 4);
  assert.equal(parsePacket(cds).ltp, 83.4512345);
});

class FakeWs extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.sent = [];
    FakeWs.instances.push(this);
  }
  send(s) {
    this.sent.push(JSON.parse(s));
  }
  close() {
    this.emit('close', 1000);
  }
  terminate() {
    this.emit('close', 1006);
  }
}
FakeWs.instances = [];

test('ticker: subscribes in FULL mode on open, emits ticks, and stops reconnecting on a 403 handshake', () => {
  FakeWs.instances = [];
  const tk = new KiteTicker({ apiKey: 'key1', accessToken: 'tok1', WebSocketImpl: FakeWs, maxReconnectDelayMs: 5 });
  const got = [];
  const errors = [];
  tk.on('ticks', t => got.push(...t));
  tk.on('error', e => errors.push(e));
  tk.subscribe([1, 2, 3], 'full');
  tk.connect();
  const ws = FakeWs.instances[0];
  assert.match(ws.url, /^wss:\/\/ws\.kite\.trade\?api_key=key1&access_token=tok1$/);
  ws.emit('open');
  assert.deepEqual(ws.sent, [{ a: 'subscribe', v: [1, 2, 3] }, { a: 'mode', v: ['full', [1, 2, 3]] }]);

  const ltp = Buffer.alloc(8);
  ltp.writeUInt32BE(2, 0);
  ltp.writeUInt32BE(10050, 4);
  ws.emit('message', frame([ltp]), true);
  assert.equal(got.length, 1);
  assert.equal(got[0].ltp, 100.5);

  ws.emit('message', JSON.stringify({ type: 'error', data: 'bad thing' }), false);
  assert.match(errors.at(-1).message, /bad thing/);

  // token rejected at handshake: no reconnect loop
  ws.emit('unexpected-response', {}, { statusCode: 403 });
  assert.equal(errors.at(-1).tokenError, true);
  assert.equal(tk.stopped, true);
  assert.equal(tk.reconnectTimer, null);
  tk.close();
});

// ---------------------------------------------------------------- REST client

function jsonRes(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

test('client: auth headers, quote batching (≤500 keys), historical query format and +0530 parsing', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), headers: init.headers });
    const u = new URL(url);
    if (u.pathname === '/quote') {
      const keys = u.searchParams.getAll('i');
      return jsonRes(200, { status: 'success', data: Object.fromEntries(keys.map(k => [k, { last_price: 1 }])) });
    }
    if (u.pathname.startsWith('/instruments/historical/')) {
      return jsonRes(200, {
        status: 'success',
        data: { candles: [['2026-11-20T09:15:00+0530', 100, 101, 99.5, 100.5, 1200, 55]] },
      });
    }
    return jsonRes(404, {});
  };
  const client = new KiteClient({ apiKey: 'k123', accessToken: 'secret-token', apiSecret: '', fetchImpl, quoteIntervalMs: 0, historyRatePerSec: 3 });
  const keys = Array.from({ length: 620 }, (_, i) => `NSE:S${i}`);
  const q = await client.quote(keys);
  assert.equal(Object.keys(q).length, 620);
  const quoteCalls = calls.filter(c => c.url.pathname === '/quote');
  assert.equal(quoteCalls.length, 2);
  assert.equal(quoteCalls[0].url.searchParams.getAll('i').length, 500);
  assert.equal(quoteCalls[0].headers.Authorization, 'token k123:secret-token');
  assert.equal(quoteCalls[0].headers['X-Kite-Version'], '3');

  const rows = await client.historical(738561, 'minute', IST('2026-11-13T09:00:00'), IST('2026-11-20T10:00:00'), { oi: true });
  const h = calls.at(-1).url;
  assert.equal(h.pathname, '/instruments/historical/738561/minute');
  assert.equal(h.searchParams.get('from'), '2026-11-13 09:00:00');
  assert.equal(h.searchParams.get('to'), '2026-11-20 10:00:00');
  assert.equal(h.searchParams.get('oi'), '1');
  assert.deepEqual(rows, [{ ts: IST('2026-11-20T09:15:00'), date: '2026-11-20', o: 100, h: 101, l: 99.5, c: 100.5, v: 1200, oi: 55 }]);

  assert.equal(parseKiteTime('2026-11-20 15:29:59'), IST('2026-11-20T15:29:59'));
  assert.equal(parseKiteTime('2026-11-20T09:15:00+0530'), IST('2026-11-20T09:15:00'));
  assert.equal(formatIstDateTime(IST('2026-01-02T03:04:05')), '2026-01-02 03:04:05');
});

test('client: TokenException maps to tokenError and never leaks credentials into the message', async () => {
  const fetchImpl = async () =>
    jsonRes(403, { status: 'error', error_type: 'TokenException', message: 'Invalid `api_key` or `access_token` secret-token' });
  const client = new KiteClient({ apiKey: 'k123', accessToken: 'secret-token', apiSecret: 'sss-secret', fetchImpl });
  await assert.rejects(client.profile(), err => {
    assert.equal(err.tokenError, true);
    assert.equal(err.status, 403);
    assert.ok(!err.message.includes('secret-token'));
    assert.match(err.message, /expire every morning/);
    return true;
  });
  assert.equal(client.redact('a k123 b secret-token c sss-secret'), 'a *** b *** c ***');
});

test('client: instruments CSV (quoted names) and request_token checksum for the login flow', async () => {
  const csv = [
    'instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange',
    '738561,2885,RELIANCE,"RELIANCE INDUSTRIES, LTD",0,,0,0.1,1,EQ,NSE,NSE',
    '13368834,52222,RELIANCE26NOVFUT,RELIANCE,0,2026-11-26,0,0.1,500,FUT,NFO-FUT,NFO',
  ].join('\n');
  const rows = parseInstrumentsCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'RELIANCE INDUSTRIES, LTD');
  assert.equal(rows[0].instrument_token, 738561);
  assert.equal(rows[1].lot_size, 500);
  assert.equal(rows[1].expiry, '2026-11-26');

  let body = null;
  const fetchImpl = async (_url, init) => {
    body = new URLSearchParams(init.body);
    return jsonRes(200, { status: 'success', data: { access_token: 'new-token', user_id: 'AB1234' } });
  };
  const client = new KiteClient({ apiKey: 'kk', accessToken: '', apiSecret: 'ss', fetchImpl });
  const s = await client.generateSession('rt1');
  assert.equal(s.access_token, 'new-token');
  assert.equal(body.get('checksum'), crypto.createHash('sha256').update('kkrt1ss').digest('hex'));
  assert.match(client.loginUrl(), /^https:\/\/kite\.zerodha\.com\/connect\/login\?v=3&api_key=kk$/);
});

// ---------------------------------------------------------------- market state derivations

function minuteRows(dateIso, startHHMM, closes, vol = 1000) {
  const t0 = IST(`${dateIso}T${startHHMM}:00`);
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    return { ts: t0 + i * 60000, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c, v: vol };
  });
}

test('market state: latest session only, previous-day close & pivots, value area, 3m tuples with delta/CVD', () => {
  const ms = new MarketState({ symbols: ['SBIN'] });
  ms.setInstrument('SBIN', { token: 779521, name: 'STATE BANK OF INDIA' });
  ms.setDaily('SBIN', [
    { date: '2026-11-18', o: 790, h: 800, l: 780, c: 795 },
    { date: '2026-11-19', o: 795, h: 812, l: 792, c: 806 },
  ]);
  const yesterday = minuteRows('2026-11-19', '15:20', [805, 806]);
  const today = minuteRows('2026-11-20', '09:15', [807, 808, 809, 810, 811, 812]);
  ms.seedBars('SBIN', [...yesterday, ...today]);

  const s = ms.buildStock('SBIN');
  assert.equal(s.sector, 'PSU BANK');
  assert.equal(s.name, 'STATE BANK OF INDIA');
  assert.equal(s.quoteDate, '2026-11-20');
  assert.equal(s.prev, 806); // the close of the session before the latest one
  assert.equal(s.ltp, 812);
  assert.equal(s.chg_pct, Number((((812 - 806) / 806) * 100).toFixed(2)));
  const piv = floorPivots({ h: 812, l: 792, c: 806 });
  assert.deepEqual(
    s.levels.filter(l => ['S1', 'R1', 'S2', 'R2'].includes(l.label)).map(l => [l.label, l.price]),
    [['S1', piv.s1], ['S2', piv.s2], ['R1', piv.r1], ['R2', piv.r2]]
  );
  assert.ok(s.val <= s.poc && s.poc <= s.vah, 'POC inside the value area');
  // rising bars that close near their high are mostly buying
  assert.ok(s.buy_pct > 50 && s.cvd > 0);
  assert.equal(s.buy_pct_src, 'CANDLE_EST');

  const d = ms.buildDetail('SBIN');
  assert.equal(d.candle_min, 3);
  assert.equal(d.candles.length, 2); // 6 one-minute bars → two 3-minute candles
  const [c1, c2] = d.candles;
  assert.equal(c1[0], IST('2026-11-20T09:15:00') / 1000);
  assert.equal(c1[1], 807 - 0); // first bar's open (= its close in this fixture)
  assert.equal(c2[4], 812);
  assert.equal(c1[5] + c2[5], 6000);
  assert.equal(c2[7], c1[6] + c2[6], 'cvd is the running sum of deltas');

  const five = ms.bars('SBIN', 5);
  assert.equal(five.length, 2);
  assert.equal(five[0].iso, '2026-11-20T09:15:00+05:30');
});

test('market state: ticks build bars from cumulative volume; stale and out-of-order snapshots are ignored', () => {
  const ms = new MarketState({ symbols: ['ABC'] });
  const t = IST('2026-11-20T10:00:10');
  const q = (ltp, volume, dt, extra = {}) => ms.applyQuote('ABC', { ltp, volume, lastTradeTime: t + dt, ...extra }, { source: 'rest', nowMs: t + dt + 100 });
  assert.equal(q(100, 1000, 0), true); // baseline: no volume booked
  q(101, 1500, 20_000);
  q(100.5, 1400, 25_000); // cumulative volume went backwards: price only
  q(102, 2000, 60_000); // next minute
  assert.equal(ms.applyQuote('ABC', { ltp: 90, volume: 10, lastTradeTime: IST('2026-11-19T15:29:00') }, { nowMs: t }), false);
  const bars = ms.get('ABC').bars;
  assert.equal(bars.length, 2);
  assert.deepEqual([bars[0].o, bars[0].h, bars[0].l, bars[0].c, bars[0].v], [100, 101, 100, 100.5, 500]);
  assert.deepEqual([bars[1].o, bars[1].c, bars[1].v], [102, 102, 500]);

  // outside 09:15–15:30 the quote updates price but makes no bar
  ms.applyQuote('ABC', { ltp: 103, volume: 2100, lastTradeTime: IST('2026-11-20T15:45:00') }, { nowMs: IST('2026-11-20T15:46:00') });
  assert.equal(ms.get('ABC').bars.length, 2);
  assert.equal(ms.buildStock('ABC').ltp, 103);

  // a newer session resets the bars
  ms.applyQuote('ABC', { ltp: 104, volume: 50, lastTradeTime: IST('2026-11-23T09:15:30') }, { nowMs: IST('2026-11-23T09:16:00') });
  assert.equal(ms.get('ABC').sessionDate, '2026-11-23');
  assert.equal(ms.get('ABC').bars.length, 1);
});

test('market state: build-up from futures OI vs previous session, profile and split helpers', () => {
  assert.equal(buildupLabel(1.2, 110, 100), 'LONG BUILD-UP');
  assert.equal(buildupLabel(1.2, 90, 100), 'SHORT COVERING');
  assert.equal(buildupLabel(-1.2, 110, 100), 'SHORT BUILD-UP');
  assert.equal(buildupLabel(-1.2, 90, 100), 'LONG UNWINDING');
  assert.equal(buildupLabel(1, null, 100), null);

  const ms = new MarketState({ symbols: ['XYZ'] });
  ms.setDaily('XYZ', [{ date: '2026-11-19', o: 100, h: 101, l: 99, c: 100 }]);
  ms.setFutOiDaily('XYZ', [{ date: '2026-11-19', oi: 1_000_000 }]);
  ms.applyQuote('XYZ', { ltp: 98, volume: 10, lastTradeTime: IST('2026-11-20T11:00:00') }, { nowMs: IST('2026-11-20T11:00:01') });
  ms.applyFutOi('XYZ', 1_100_000);
  const s = ms.buildStock('XYZ');
  assert.equal(s.buildup, 'SHORT BUILD-UP');
  assert.equal(s.doi, 10);

  const prof = volumeProfile([
    { h: 101, l: 100, v: 100 },
    { h: 105, l: 104, v: 900 },
  ], 10);
  assert.ok(prof.poc >= 104 && prof.poc <= 105);
  assert.ok(prof.vah >= prof.poc && prof.val <= prof.poc);

  assert.deepEqual(barSplit({ o: 10, h: 11, l: 10, c: 11, v: 100 }), [100, 0, 0]);
  // tick-classified volume wins when it covers ≥ half the bar
  assert.deepEqual(barSplit({ o: 10, h: 11, l: 10, c: 11, v: 100, ab: 20, as: 60 }), [25, 75, 80]);
});

// ---------------------------------------------------------------- Kite feed (fake client + ticker)

class FakeTicker extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this.tokens = [];
    FakeTicker.last = this;
  }
  subscribe(tokens, mode) {
    this.tokens.push(...tokens);
    this.mode = mode;
  }
  connect() {
    this.emit('connect');
  }
  close() {}
}

function fakeKiteClient({ today }) {
  const calls = { historical: [], quote: [] };
  const client = new KiteClient({ apiKey: 'k1', accessToken: 't1', apiSecret: '', fetchImpl: async () => jsonRes(500, {}) });
  client.profile = async () => ({ user_id: 'AB1234', user_name: 'Trader' });
  client.instruments = async ex =>
    ex === 'NSE'
      ? [
          { instrument_token: 11, tradingsymbol: 'SBIN', name: 'STATE BANK OF INDIA', segment: 'NSE', instrument_type: 'EQ', lot_size: 1, tick_size: 0.05 },
          { instrument_token: 12, tradingsymbol: 'INFY', name: 'INFOSYS', segment: 'NSE', instrument_type: 'EQ', lot_size: 1, tick_size: 0.05 },
        ]
      : [
          { instrument_token: 91, tradingsymbol: 'SBIN26NOVFUT', name: 'SBIN', segment: 'NFO-FUT', instrument_type: 'FUT', expiry: today },
          { instrument_token: 92, tradingsymbol: 'SBIN26DECFUT', name: 'SBIN', segment: 'NFO-FUT', instrument_type: 'FUT', expiry: '2026-12-29' },
          { instrument_token: 93, tradingsymbol: 'SBIN27JANFUT', name: 'SBIN', segment: 'NFO-FUT', instrument_type: 'FUT', expiry: '2027-01-27' },
        ];
  client.quote = async keys => {
    calls.quote.push(keys);
    return {
      'NSE:SBIN': {
        instrument_token: 11, last_price: 812, volume: 5000, average_price: 810, buy_quantity: 600, sell_quantity: 400,
        ohlc: { open: 805, high: 813, low: 804, close: 806 }, last_trade_time: `${today} 10:00:05`,
        depth: { buy: [{ price: 811.95, quantity: 10, orders: 1 }], sell: [{ price: 812.05, quantity: 12, orders: 2 }] },
      },
      'NFO:SBIN26DECFUT': { instrument_token: 92, last_price: 815, oi: 1_200_000 },
    };
  };
  client.historical = async (token, interval) => {
    calls.historical.push([token, interval]);
    if (interval === 'day' && token === 11) {
      return [
        { date: '2026-11-19', o: 795, h: 812, l: 792, c: 806 },
        { date: today, o: 806, h: 813, l: 804, c: 812 }, // today's partial row must be dropped
      ];
    }
    if (interval === 'day' && token === 92) return [{ date: '2026-11-19', oi: 1_000_000 }];
    if (interval === 'minute' && token === 11) return minuteRows(today, '09:15', [806, 807, 808]);
    return [];
  };
  return { client, calls };
}

test('kite feed: resolves EQ + nearest non-expiring future, polls quotes, applies ticks and loads cached history', async () => {
  const today = '2026-11-20';
  const now = () => IST(`${today}T10:00:30`);
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-feed-'));
  try {
    const { client, calls } = fakeKiteClient({ today });
    const feed = new KiteFeed({ client, symbols: ['SBIN', 'INFY', 'GONE'], cacheDir, now, TickerImpl: FakeTicker });
    await feed.start();
    await feed.historyPromise;

    const st = feed.getStatus();
    assert.equal(st.phase, 'live');
    assert.equal(st.user.userName, 'Trader');
    assert.equal(st.instrumentsMapped, 2);
    assert.equal(st.futuresMapped, 1);
    assert.deepEqual(st.missing, ['GONE']);
    assert.equal(st.wsConnected, true);
    assert.equal(feed.state.get('SBIN').futToken, 92, 'contract expiring today is skipped');
    assert.deepEqual(calls.quote[0], ['NSE:SBIN', 'NFO:SBIN26DECFUT', 'NSE:INFY']);
    assert.equal(FakeTicker.last.mode, 'full');
    assert.deepEqual(FakeTicker.last.tokens.sort((a, b) => a - b), [11, 12, 92]);
    assert.equal(FakeTicker.last.opts.accessToken, 't1');

    let s = feed.state.buildStock('SBIN');
    assert.equal(s.prev, 806);
    assert.equal(s.vwap, 810);
    assert.equal(s.imb, 20);
    assert.equal(s.buildup, 'LONG BUILD-UP');
    assert.equal(s.doi, 20);
    assert.equal(feed.state.buildDetail('SBIN').candles.length, 2); // 3 seeded + 1 live 1m bars → 2 × 3m

    // a FULL tick updates price/volume and the future's OI
    const emitted = [];
    feed.on('ticks', syms => emitted.push(...syms));
    FakeTicker.last.emit('ticks', [
      { token: 11, ltp: 813, volume: 5600, avgPrice: 810.5, tbq: 500, tsq: 500, lastTradeTime: now() + 5000, depth: { buy: [{ price: 812.9 }], sell: [{ price: 813 }] } },
      { token: 92, oi: 1_250_000 },
    ]);
    s = feed.state.buildStock('SBIN');
    assert.equal(s.ltp, 813);
    assert.equal(s.oi, 1_250_000);
    assert.deepEqual(emitted, ['SBIN']);

    // second start the same day: daily candles + futures OI come from the cache
    const second = fakeKiteClient({ today });
    const feed2 = new KiteFeed({ client: second.client, symbols: ['SBIN', 'INFY'], cacheDir, now, TickerImpl: FakeTicker });
    await feed2.start();
    await feed2.historyPromise;
    assert.deepEqual(second.calls.historical.map(c => c[1]).sort(), ['minute', 'minute']);
    feed.stop();
    feed2.stop();
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('kite feed helpers: equity resolution and nearest future', () => {
  const { found, missing } = resolveEquities(
    [
      { tradingsymbol: 'A', segment: 'NSE', instrument_type: 'EQ', instrument_token: 1 },
      { tradingsymbol: 'B', segment: 'BSE', instrument_type: 'EQ', instrument_token: 2 },
    ],
    ['A', 'B']
  );
  assert.deepEqual([...found.keys()], ['A']);
  assert.deepEqual(missing, ['B']);
  const fut = nearestFutures(
    [
      { name: 'A', segment: 'NFO-FUT', instrument_type: 'FUT', expiry: '2026-11-20', instrument_token: 9 },
      { name: 'A', segment: 'NFO-FUT', instrument_type: 'FUT', expiry: '2027-01-27', instrument_token: 8 },
      { name: 'A', segment: 'NFO-FUT', instrument_type: 'FUT', expiry: '2026-12-29', instrument_token: 7 },
    ],
    ['A'],
    '2026-11-20'
  );
  assert.equal(fut.get('A').instrument_token, 7);
});

// ---------------------------------------------------------------- service wiring

test('service: a rejected Kite token falls back to the labelled demo and reports why', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-fallback-'));
  const client = new KiteClient({ apiKey: 'k1', accessToken: 'expired-token', apiSecret: '', fetchImpl: async () =>
    jsonRes(403, { status: 'error', error_type: 'TokenException', message: 'Token is invalid or has expired.' }) });
  const svc = new FlowService({ mode: 'kite', dryRun: true, dbPath: path.join(tmp, 'f.db'), envPath: path.join(tmp, 'none.env'), kiteClient: client });
  const warn = console.warn;
  console.warn = () => {};
  try {
    await svc.runPollCycle();
    assert.equal(svc.state.sourceMode, 'DEMO_FALLBACK');
    assert.equal(svc.state.authStatus, 'AUTH_ERROR');
    const pub = svc.getPublicState();
    assert.equal(pub.kite.tokenExpired, true);
    assert.match(pub.kite.lastError, /expire every morning/);
    assert.ok(!JSON.stringify(pub).includes('expired-token'), 'token never reaches the browser state');
    assert.ok(pub.universe.length > 200, 'board still renders from the synthetic market');
  } finally {
    console.warn = warn;
    svc.stop();
    svc.store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bandwidth: SSE stream is plain (never gzip-buffered), sent per event and slim; /api/state?lite=1 skips the universe', async () => {
  const http = require('node:http');
  const { createDashboardServer } = require('../src/server/server');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-gzip-'));
  const svc = new FlowService({ demo: true, dryRun: true, dbPath: path.join(tmp, 'f.db'), envPath: path.join(tmp, 'none.env') });
  const { server, broadcast } = createDashboardServer(svc);
  svc.broadcast = broadcast;
  try {
    await svc.runPollCycle();
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    const events = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { 'Accept-Encoding': 'gzip' } }, res => {
        // uncompressed on purpose: antivirus web shields and proxies hold gzip blocks back (no auto refresh on a
        // Windows PC on the LAN); no-transform keeps proxies from re-encoding it
        assert.equal(res.headers['content-encoding'], undefined);
        assert.match(String(res.headers['cache-control']), /no-transform/);
        res.setEncoding('utf8');
        let text = '';
        res.on('data', d => {
          text += d;
          // the initial event plus one broadcast must arrive without closing the stream
          if ((text.match(/^event: state$/gm) || []).length >= 2) {
            req.destroy();
            resolve(text);
          }
        });
        setTimeout(() => svc.broadcastState(), 100);
      });
      req.on('error', err => (err.code === 'ECONNRESET' ? null : reject(err)));
      setTimeout(() => reject(new Error('SSE events not flushed')), 5000);
    });
    const first = JSON.parse(events.split('\n').find(l => l.startsWith('data: ')).slice(6));
    assert.equal(first.sourceMode, 'DEMO');
    assert.ok(first.lastPollAt);
    assert.equal('universe' in first, false, 'stream state carries no ranked universe');
    assert.ok(JSON.stringify(first).length < 20000);

    const lite = await (await fetch(`http://127.0.0.1:${port}/api/state?lite=1`)).json();
    assert.equal('universe' in lite, false);
    assert.equal(lite.config.topN, svc.config.topN);
    const full = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
    assert.ok(full.universe.length > 200);
  } finally {
    await new Promise(r => server.close(r));
    svc.stop();
    svc.store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('demo feed: every sector-map symbol is priced, ranked and gets bars; the session advances', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-demo-'));
  const svc = new FlowService({ demo: true, dryRun: true, dbPath: path.join(tmp, 'f.db'), envPath: path.join(tmp, 'none.env') });
  try {
    await svc.runPollCycle();
    assert.equal(svc.state.sourceMode, 'DEMO');
    const syms = new Set(svc.state.allRanked.map(c => c.symbol));
    assert.equal(syms.size, sectors.ALL_SYMBOLS.length);
    for (const s of sectors.ALL_SYMBOLS) assert.ok(syms.has(s), s);
    const sectorNames = new Set(svc.state.allRanked.map(c => c.sector));
    assert.ok(sectorNames.has('PSU BANK') && sectorNames.has('DURABLES') && !sectorNames.has('OTHERS'));

    const snap = await svc.getOrderBlockFunnelSnapshot({ sector: 'ALL' });
    assert.ok(snap.meta.universe.real_charts >= 30, 'top tiles have volume-at-price data');
    const before = svc.feed.minute;
    svc.feed.advance();
    assert.equal(svc.feed.minute, before + 1);
    svc.refreshFromFeed();
    const anyTicks = [...svc.state.stocksBySymbol.values()].some(s => s.aggr_coverage_pct > 0);
    assert.ok(anyTicks, 'simulated ticks reach the aggressor classifier');

    // deterministic per day
    const a = new DemoFeed({ startMinute: 60 });
    const b = new DemoFeed({ startMinute: 60 });
    await a.start({ autoAdvance: false });
    await b.start({ autoAdvance: false });
    assert.deepEqual(a.state.buildStock('RELIANCE'), b.state.buildStock('RELIANCE'));
  } finally {
    svc.stop();
    svc.store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
