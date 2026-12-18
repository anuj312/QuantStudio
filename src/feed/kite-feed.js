'use strict';

/**
 * Zerodha Kite Connect market feed (read-only: no orders, no account changes).
 *
 * 1. Verify the access token (/user/profile).
 * 2. Resolve NSE EQ tokens for the universe and each symbol's nearest stock future (skipping a
 *    contract that expires today, whose OI collapses on rollover). Instrument dumps are cached per day.
 * 3. One KiteTicker socket in FULL mode: equities (price, volume, VWAP, depth) and futures (OI).
 * 4. Throttled history loader (Kite allows ~3 historical requests/sec; default 2.5/s):
 *    daily candles (previous session for pivots / change) and futures daily OI (previous session OI),
 *    both cached per day, then the latest session's 1-minute candles. NIFTY 50 names load first.
 * 5. `refreshQuotes()` polls /quote (≤500 instruments per call) every poll cycle, so the board stays
 *    correct when the socket is down and outside market hours.
 */

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { KiteClient, parseKiteTime } = require('../kite/client');
const { KiteTicker } = require('../kite/ticker');
const { MarketState, istDate } = require('../market/market-state');
const { ALL_SYMBOLS, NIFTY50 } = require('../market/sectors');

const DAY_MS = 86400000;

function resolveEquities(instruments, symbols) {
  const wanted = new Set(symbols);
  const found = new Map();
  for (const ins of instruments) {
    const ts = ins.tradingsymbol;
    if (wanted.has(ts) && ins.segment === 'NSE' && ins.instrument_type === 'EQ' && !found.has(ts)) {
      found.set(ts, ins);
    }
  }
  const missing = [...wanted].filter(s => !found.has(s)).sort();
  return { found, missing };
}

/** Nearest-expiry stock future per symbol, skipping contracts that expire on/before `today`. */
function nearestFutures(instruments, symbols, today) {
  const wanted = new Set(symbols);
  const best = new Map();
  for (const ins of instruments) {
    if (!wanted.has(ins.name) || ins.segment !== 'NFO-FUT' || ins.instrument_type !== 'FUT') continue;
    const exp = String(ins.expiry || '').slice(0, 10);
    if (!exp || exp <= today) continue;
    const cur = best.get(ins.name);
    if (!cur || exp < cur.expiry) best.set(ins.name, { ...ins, expiry: exp });
  }
  return best;
}

/** Kite REST quote → the shape MarketState.applyQuote expects. */
function normalizeRestQuote(q) {
  if (!q) return null;
  return {
    ltp: Number(q.last_price),
    volume: Number(q.volume ?? q.volume_traded ?? 0),
    avgPrice: Number(q.average_price || 0),
    tbq: Number(q.buy_quantity || 0),
    tsq: Number(q.sell_quantity || 0),
    ohlc: q.ohlc
      ? { open: Number(q.ohlc.open), high: Number(q.ohlc.high), low: Number(q.ohlc.low), close: Number(q.ohlc.close) }
      : null,
    depth: q.depth
      ? {
          buy: (q.depth.buy || []).map(l => ({ price: Number(l.price), quantity: Number(l.quantity), orders: Number(l.orders || 0) })),
          sell: (q.depth.sell || []).map(l => ({ price: Number(l.price), quantity: Number(l.quantity), orders: Number(l.orders || 0) })),
        }
      : null,
    lastTradeTime: parseKiteTime(q.last_trade_time),
    exchangeTimestamp: parseKiteTime(q.timestamp),
    oi: Number(q.oi || 0),
  };
}

class KiteFeed extends EventEmitter {
  constructor(options = {}) {
    super();
    this.mode = 'kite';
    this.client = options.client || new KiteClient(options);
    this.state = options.state || new MarketState({ symbols: options.symbols || ALL_SYMBOLS });
    this.cacheDir = options.cacheDir || process.env.CACHE_DIR || path.join(process.cwd(), 'data', '.cache');
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.TickerImpl = options.TickerImpl || KiteTicker;
    this.loadHistory = options.loadHistory !== false;
    this.ticker = null;
    this.status = {
      phase: 'idle',
      message: '',
      user: null,
      wsConnected: false,
      wsState: 'idle',
      lastTickAt: null,
      lastQuoteAt: null,
      instrumentsMapped: 0,
      futuresMapped: 0,
      missing: [],
      history: { loaded: 0, total: 0, failed: 0, failedSymbols: [], cached: 0, startedAt: null, doneAt: null },
      tokenError: false,
      lastError: null,
    };
    this.stopped = false;
    this.historyPromise = null;
  }

  clock() {
    return this.now();
  }

  _setError(err, phase) {
    const msg = this.client.redact(err?.message || String(err));
    this.status.lastError = msg;
    if (err?.tokenError) this.status.tokenError = true;
    if (phase) this.status.phase = phase;
    this.emit('status', this.getStatus());
  }

  getStatus() {
    const s = this.status;
    const key = this.client.apiKey;
    return {
      mode: 'kite',
      configured: Boolean(key),
      hasApiKey: Boolean(key),
      hasToken: Boolean(this.client.accessToken),
      canLogin: this.client.canLogin(),
      apiKeyPreview: key ? `${key.slice(0, 4)}…${key.slice(-2)}` : '',
      connected: s.phase === 'live' || s.phase === 'loading',
      phase: s.phase,
      message: s.message,
      tokenExpired: s.tokenError,
      authFailed: s.tokenError,
      user: s.user,
      wsConnected: s.wsConnected,
      wsState: s.wsState,
      lastTickAt: s.lastTickAt,
      lastQuoteAt: s.lastQuoteAt,
      instrumentsMapped: s.instrumentsMapped,
      futuresMapped: s.futuresMapped,
      missing: s.missing,
      history: { ...s.history, failedSymbols: [...(s.history.failedSymbols || [])] },
      lastError: s.lastError,
    };
  }

  async start() {
    this.stopped = false;
    this.status.tokenError = false;
    this.status.lastError = null;
    if (!this.client.hasCredentials()) {
      const err = new Error('KITE_API_KEY / KITE_ACCESS_TOKEN missing in .env (or Settings)');
      err.tokenError = true;
      this._setError(err, 'error');
      throw err;
    }
    this.status.phase = 'connecting';
    this.status.message = 'verifying Kite access token';
    try {
      const profile = await this.client.profile();
      this.status.user = profile ? { userId: profile.user_id || '', userName: profile.user_name || profile.user_shortname || '' } : null;
    } catch (err) {
      this._setError(err, 'error');
      throw err;
    }

    this.status.message = 'loading instruments';
    const today = istDate(this.now());
    const { nse, nfo } = await this._loadInstruments(today);
    const { found, missing } = resolveEquities(nse, this.state.symbols());
    for (const [sym, ins] of found) {
      this.state.setInstrument(sym, { token: ins.instrument_token, name: ins.name, lotSize: ins.lot_size, tickSize: ins.tick_size });
    }
    const futs = nearestFutures(nfo, found.keys(), today);
    for (const [sym, ins] of futs) {
      this.state.setFuture(sym, { token: ins.instrument_token, expiry: ins.expiry, tradingsymbol: ins.tradingsymbol });
    }
    this.status.instrumentsMapped = found.size;
    this.status.futuresMapped = futs.size;
    this.status.missing = missing;
    if (missing.length) console.warn(`Kite: ${missing.length} symbol(s) not found on NSE EQ: ${missing.join(', ')}`);

    this.status.phase = 'loading';
    this.status.message = 'loading quotes';
    await this.refreshQuotes().catch(err => this._setError(err));
    this._startTicker();
    if (this.loadHistory) {
      this.historyPromise = this._loadAllHistory(today).catch(err => this._setError(err));
    } else {
      this.status.phase = 'live';
    }
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  stop() {
    this.stopped = true;
    if (this.ticker) {
      this.ticker.removeAllListeners();
      this.ticker.close();
      this.ticker = null;
    }
    this.status.wsConnected = false;
    this.status.wsState = 'stopped';
    if (this.status.phase !== 'error') this.status.phase = 'stopped';
  }

  _cachePath(name) {
    return path.join(this.cacheDir, name);
  }

  _readJson(name) {
    try {
      return JSON.parse(fs.readFileSync(this._cachePath(name), 'utf8'));
    } catch {
      return null;
    }
  }

  _writeJson(name, data) {
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const p = this._cachePath(name);
      fs.writeFileSync(`${p}.tmp`, JSON.stringify(data));
      fs.renameSync(`${p}.tmp`, p);
    } catch {
      // cache is an optimisation only
    }
  }

  _pruneCache(today) {
    try {
      for (const f of fs.readdirSync(this.cacheDir)) {
        const m = /(\d{4}-\d{2}-\d{2})\.json$/.exec(f);
        if (m && m[1] < today) fs.unlinkSync(this._cachePath(f));
      }
    } catch {
      // ignore
    }
  }

  async _loadInstruments(today) {
    const name = `instruments-${today}.json`;
    const cached = this._readJson(name);
    if (cached?.nse?.length && cached?.nfo?.length) return cached;
    this._pruneCache(today);
    const symbols = new Set(this.state.symbols());
    const slim = r => ({
      instrument_token: r.instrument_token,
      tradingsymbol: r.tradingsymbol,
      name: r.name,
      expiry: r.expiry,
      lot_size: r.lot_size,
      tick_size: r.tick_size,
      instrument_type: r.instrument_type,
      segment: r.segment,
    });
    const nse = (await this.client.instruments('NSE')).filter(r => symbols.has(r.tradingsymbol)).map(slim);
    const nfo = (await this.client.instruments('NFO'))
      .filter(r => r.segment === 'NFO-FUT' && symbols.has(r.name))
      .map(slim);
    const out = { nse, nfo };
    this._writeJson(name, out);
    return out;
  }

  _quoteKeys() {
    const keys = [];
    for (const sym of this.state.symbols()) {
      const st = this.state.get(sym);
      if (st.token) keys.push(`NSE:${sym}`);
      if (st.futToken && st.futSymbol) keys.push(`NFO:${st.futSymbol}`);
    }
    return keys;
  }

  /** Polls /quote for every equity and its nearest future ('NSE:SYM' / 'NFO:SYMyyMMMFUT'). */
  async refreshQuotes() {
    if (this.stopped || !this.client.hasCredentials()) return 0;
    const keys = this._quoteKeys();
    if (!keys.length) return 0;
    let data;
    try {
      data = await this.client.quote(keys);
    } catch (err) {
      this._setError(err, err.tokenError ? 'error' : undefined);
      throw err;
    }
    const now = this.now();
    let n = 0;
    for (const [key, raw] of Object.entries(data || {})) {
      const token = Number(raw?.instrument_token);
      const info = this.state.lookupToken(token) || (key.startsWith('NSE:') ? { symbol: key.slice(4), kind: 'EQ' } : null);
      if (!info) continue;
      const q = normalizeRestQuote(raw);
      if (info.kind === 'FUT') {
        if (this.state.applyFutOi(info.symbol, q.oi)) n++;
      } else if (this.state.applyQuote(info.symbol, q, { source: 'rest', nowMs: now })) {
        n++;
      }
    }
    this.status.lastQuoteAt = now;
    this.status.lastError = null;
    return n;
  }

  _startTicker() {
    const tokens = [];
    for (const sym of this.state.symbols()) {
      const st = this.state.get(sym);
      if (st.token) tokens.push(st.token);
      if (st.futToken) tokens.push(st.futToken);
    }
    if (!tokens.length) return;
    const ticker = new this.TickerImpl({ apiKey: this.client.apiKey, accessToken: this.client.accessToken });
    this.ticker = ticker;
    ticker.on('connect', () => {
      this.status.wsConnected = true;
      this.status.wsState = 'connected';
      this.emit('status', this.getStatus());
    });
    ticker.on('close', code => {
      this.status.wsConnected = false;
      this.status.wsState = `closed (${code})`;
    });
    ticker.on('reconnect', n => {
      this.status.wsState = `reconnecting (${n})`;
    });
    ticker.on('noreconnect', () => {
      this.status.wsState = 'stopped';
    });
    ticker.on('error', err => {
      if (err?.tokenError) this._setError(err, 'error');
      else this.status.lastError = this.client.redact(err?.message || 'Kite ticker error');
    });
    ticker.on('ticks', ticks => this._onTicks(ticks));
    ticker.subscribe(tokens, 'full');
    ticker.connect();
  }

  _onTicks(ticks) {
    const now = this.now();
    const changed = new Set();
    for (const t of ticks) {
      const info = this.state.lookupToken(t.token);
      if (!info) continue;
      if (info.kind === 'FUT') {
        if (this.state.applyFutOi(info.symbol, t.oi)) changed.add(info.symbol);
        continue;
      }
      const ok = this.state.applyQuote(
        info.symbol,
        {
          ltp: t.ltp,
          volume: t.volume,
          avgPrice: t.avgPrice,
          tbq: t.tbq,
          tsq: t.tsq,
          ohlc: t.ohlc,
          depth: t.depth,
          lastTradeTime: t.lastTradeTime,
          exchangeTimestamp: t.exchangeTimestamp,
        },
        { source: 'tick', nowMs: now }
      );
      if (ok) changed.add(info.symbol);
    }
    if (changed.size) {
      this.status.lastTickAt = now;
      this.emit('ticks', [...changed]);
    }
  }

  async _loadAllHistory(today) {
    const now = this.now();
    const dailyName = `daily-${today}.json`;
    const cache = this._readJson(dailyName) || {};
    const order = this.state
      .symbols()
      .filter(s => this.state.get(s).token)
      .sort((a, b) => Number(!NIFTY50.has(a)) - Number(!NIFTY50.has(b)) || (a < b ? -1 : a > b ? 1 : 0));
    this.status.history = { loaded: 0, total: order.length, failed: 0, failedSymbols: [], cached: Object.keys(cache).length, startedAt: Date.now(), doneAt: null };
    this.status.message = 'loading history';
    let sinceSave = 0;
    for (const sym of order) {
      if (this.stopped) return;
      const st = this.state.get(sym);
      try {
        let c = cache[sym];
        if (!c) {
          // ~50 sessions of daily candles: the Setup Score sort measures today's move against each stock's normal day
          const eq = await this.client.historical(st.token, 'day', now - 80 * DAY_MS, now);
          let fut = [];
          if (st.futToken) {
            fut = await this.client.historical(st.futToken, 'day', now - 20 * DAY_MS, now, { oi: true });
          }
          // today's daily row is only final after the close; keep completed sessions only
          c = cache[sym] = {
            eq: eq.filter(r => r.date < today).map(r => ({ date: r.date, o: r.o, h: r.h, l: r.l, c: r.c })),
            fut: fut.filter(r => r.date < today && r.oi).map(r => ({ date: r.date, oi: r.oi })),
          };
          if (++sinceSave >= 20) {
            this._writeJson(dailyName, cache);
            sinceSave = 0;
          }
        }
        this.state.setDaily(sym, c.eq);
        this.state.setFutOiDaily(sym, c.fut);
        // the latest session's minute candles (7 calendar days covers weekends and holidays)
        const bars = await this.client.historical(st.token, 'minute', now - 7 * DAY_MS, now);
        this.state.seedBars(sym, bars);
        this.status.history.loaded += 1;
        this.emit('ticks', [sym]);
      } catch (err) {
        if (err?.tokenError) {
          this._setError(err, 'error');
          this._writeJson(dailyName, cache);
          return;
        }
        this.status.history.failed += 1;
        if (this.status.history.failedSymbols.length < 50) this.status.history.failedSymbols.push(sym);
        console.warn(`Kite history ${sym} failed: ${this.client.redact(err?.message || err)}`);
        this.state.seedBars(sym, []);
      }
    }
    this._writeJson(dailyName, cache);
    this.status.history.doneAt = Date.now();
    this.status.phase = 'live';
    this.status.message = 'live';
    this.emit('status', this.getStatus());
  }
}

module.exports = { KiteFeed, resolveEquities, nearestFutures, normalizeRestQuote };
