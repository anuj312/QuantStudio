'use strict';

/**
 * Synthetic market for MARKET_MODE=demo (and as the fallback when Kite cannot start).
 *
 * Every symbol in the sector map gets a deterministic random walk (market + sector + own trend,
 * occasional impulse bars, U-shaped intraday volume) and a nearest-future OI path. The data goes
 * through the same MarketState pipeline as live Kite data: seeded 1-minute history, then simulated
 * ticks with a bid/ask so the aggressor classifier, buy% / CVD, profiles and order blocks all run.
 *
 * The simulated session starts at `startMinute` after 09:15 and advances one minute every
 * `secondsPerMinute` real seconds; at 15:30 it starts a new synthetic day.
 */

const { EventEmitter } = require('node:events');
const { MarketState, istDate } = require('../market/market-state');
const { ALL_SYMBOLS, SECTOR_OF } = require('../market/sectors');

const SESSION_MIN = 375;
const TICKS_PER_MIN = 6;

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand) {
  const u = Math.max(1e-12, rand());
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function tickFor(price) {
  return price >= 1000 ? 0.5 : price >= 250 ? 0.1 : 0.05;
}

function roundTo(price, tick) {
  return Math.max(tick, Math.round(price / tick) * tick);
}

/** U-shaped intraday volume weight for minute m (0 = 09:15). */
function volumeShape(m) {
  const x = m / (SESSION_MIN - 1);
  return 0.55 + 1.6 * Math.pow(1 - x, 6) + 0.9 * Math.pow(x, 5);
}

class DemoFeed extends EventEmitter {
  constructor(options = {}) {
    super();
    this.mode = 'demo';
    this.symbols = options.symbols || ALL_SYMBOLS;
    this.state = options.state || new MarketState({ symbols: this.symbols });
    this.secondsPerMinute = Math.max(0.2, Number(options.secondsPerMinute ?? process.env.DEMO_SECONDS_PER_MINUTE ?? 2));
    this.startMinute = Math.max(20, Math.min(SESSION_MIN - 1, Number(options.startMinute ?? process.env.DEMO_START_MINUTE ?? 150)));
    this.realNow = typeof options.now === 'function' ? options.now : () => Date.now();
    this.seedBase = options.seed ?? 7;
    this.timer = null;
    this.day = 0;
    this.minute = 0;
    this.sessionDate = istDate(this.realNow());
    this.status = { phase: 'idle', message: '' };
    this._build();
  }

  /** Simulated wall clock (ms) — the current simulated minute of the demo session. */
  clock() {
    return Date.parse(`${this.sessionDate}T09:15:00+05:30`) + Math.min(this.minute, SESSION_MIN - 1) * 60000 + 59000;
  }

  _build() {
    const dayKey = `${this.sessionDate}#${this.day}`;
    const rand = mulberry32(hashStr(`market:${dayKey}`) ^ this.seedBase);
    const marketDrift = gaussian(rand) * 0.006;
    const sectorDrift = new Map();
    for (const sec of new Set(SECTOR_OF.values())) {
      const r = mulberry32(hashStr(`sector:${sec}:${dayKey}`));
      sectorDrift.set(sec, gaussian(r) * 0.009);
    }
    this.sim = new Map();
    for (const sym of this.symbols) {
      const r = mulberry32(hashStr(`${sym}:${dayKey}`) ^ this.seedBase);
      const base = Math.exp(Math.log(60) + r() * (Math.log(9000) - Math.log(60)));
      const tick = tickFor(base);
      const dailyVol = 0.011 + r() * 0.02;
      const prevClose = roundTo(base, tick);
      const prevHigh = roundTo(prevClose * (1 + dailyVol * (0.3 + r() * 0.6)), tick);
      const prevLow = roundTo(prevClose * (1 - dailyVol * (0.3 + r() * 0.6)), tick);
      const sec = SECTOR_OF.get(sym) || 'OTHERS';
      const dayDrift = marketDrift + (sectorDrift.get(sec) || 0) + gaussian(r) * dailyVol * 0.6;
      const gap = gaussian(r) * dailyVol * 0.25;
      const avgDayVol = Math.round(Math.exp(Math.log(2e5) + r() * (Math.log(4e7) - Math.log(2e5))));
      const prevOi = Math.round(avgDayVol * (1.5 + r() * 4));
      this.sim.set(sym, {
        rand: r,
        tick,
        sigma: dailyVol / Math.sqrt(SESSION_MIN),
        drift: dayDrift / SESSION_MIN,
        price: roundTo(prevClose * (1 + gap), tick),
        prevClose,
        prevHigh,
        prevLow,
        avgMinVol: avgDayVol / SESSION_MIN,
        cumVol: 0,
        pvSum: 0,
        oi: prevOi,
        prevOi,
        oiBias: (r() - 0.35) * 0.0012,
        momentum: 0,
        dayOpen: null,
        dayHigh: -Infinity,
        dayLow: Infinity,
      });
      this.state.setInstrument(sym, {
        token: 100000 + (hashStr(sym) % 9000000),
        name: sym,
        tickSize: tick,
        lotSize: 1,
      });
      const prevDate = istDate(Date.parse(`${this.sessionDate}T12:00:00+05:30`) - 86400000);
      this.state.setDaily(sym, [{ date: prevDate, o: prevClose, h: prevHigh, l: prevLow, c: prevClose }]);
      this.state.setFutOiDaily(sym, [{ date: prevDate, oi: prevOi }]);
    }
  }

  /** One simulated minute for one symbol: TICKS_PER_MIN price/volume steps. */
  _stepMinute(sym, m, { emitTicks }) {
    const s = this.sim.get(sym);
    const r = s.rand;
    const t0 = Date.parse(`${this.sessionDate}T09:15:00+05:30`) + m * 60000;
    // impulses: ~1.2% of minutes, mostly with the day's trend
    let impulse = 0;
    if (r() < 0.012) {
      const withTrend = r() < 0.7 ? Math.sign(s.drift || 1) : -Math.sign(s.drift || 1);
      impulse = withTrend * s.sigma * (4 + r() * 3);
    }
    s.momentum = s.momentum * 0.85 + gaussian(r) * s.sigma * 0.12;
    const minuteRet = s.drift + s.momentum + gaussian(r) * s.sigma + impulse;
    const minVol = s.avgMinVol * volumeShape(m) * (0.6 + r() * 0.8) * (1 + Math.abs(minuteRet) / s.sigma * 0.35);
    const bar = { o: s.price, h: s.price, l: s.price, c: s.price, v: 0 };
    for (let k = 0; k < TICKS_PER_MIN; k++) {
      const stepRet = minuteRet / TICKS_PER_MIN + gaussian(r) * s.sigma * 0.15;
      const prevPrice = s.price;
      s.price = roundTo(s.price * (1 + stepRet), s.tick);
      if (s.dayOpen === null) s.dayOpen = prevPrice;
      const dv = Math.max(1, Math.round((minVol / TICKS_PER_MIN) * (0.5 + r())));
      s.cumVol += dv;
      s.pvSum += s.price * dv;
      s.dayHigh = Math.max(s.dayHigh, s.price);
      s.dayLow = Math.min(s.dayLow, s.price);
      bar.h = Math.max(bar.h, s.price);
      bar.l = Math.min(bar.l, s.price);
      bar.c = s.price;
      bar.v += dv;
      // OI follows the day's trend: build-ups dominate, with some covering / unwinding
      s.oi = Math.max(1, Math.round(s.oi * (1 + s.oiBias / TICKS_PER_MIN + gaussian(r) * 0.0004)));
      if (emitTicks) {
        const spread = s.tick;
        const up = s.price >= prevPrice;
        // traders lift the offer on upticks and hit the bid on downticks (mostly)
        const aggressiveBuy = up ? r() < 0.8 : r() < 0.2;
        const bid = aggressiveBuy ? s.price - spread : s.price;
        const ask = aggressiveBuy ? s.price : s.price + spread;
        const tbq = Math.round(minVol * (0.8 + r()) * (1 + (s.drift > 0 ? 0.25 : -0.15)));
        const tsq = Math.round(minVol * (0.8 + r()) * (1 + (s.drift < 0 ? 0.25 : -0.15)));
        const ts = t0 + Math.round(((k + 1) * 60000) / (TICKS_PER_MIN + 1));
        this.state.applyQuote(
          sym,
          {
            ltp: s.price,
            volume: s.cumVol,
            avgPrice: Number((s.pvSum / s.cumVol).toFixed(2)),
            tbq,
            tsq,
            ohlc: { open: s.dayOpen, high: s.dayHigh, low: s.dayLow, close: s.prevClose },
            depth: {
              buy: [{ price: bid, quantity: Math.round(dv * 2), orders: 3 }],
              sell: [{ price: ask, quantity: Math.round(dv * 2), orders: 3 }],
            },
            lastTradeTime: ts,
            exchangeTimestamp: ts,
          },
          { source: 'tick', nowMs: ts + 1000 }
        );
      }
    }
    if (emitTicks) this.state.applyFutOi(sym, s.oi);
    return { ts: t0, ...bar };
  }

  _seedHistory() {
    for (const sym of this.symbols) {
      const rows = [];
      for (let m = 0; m < this.startMinute; m++) rows.push(this._stepMinute(sym, m, { emitTicks: false }));
      this.state.seedBars(sym, rows);
      const s = this.sim.get(sym);
      // the first live tick sets the volume baseline, so hand over the seeded cumulative volume
      const t = Date.parse(`${this.sessionDate}T09:15:00+05:30`) + (this.startMinute - 1) * 60000 + 59000;
      this.state.applyQuote(
        sym,
        {
          ltp: s.price,
          volume: s.cumVol,
          avgPrice: Number((s.pvSum / s.cumVol).toFixed(2)),
          tbq: 0,
          tsq: 0,
          ohlc: { open: s.dayOpen, high: s.dayHigh, low: s.dayLow, close: s.prevClose },
          lastTradeTime: t,
        },
        { source: 'tick', nowMs: t + 1000 }
      );
      this.state.applyFutOi(sym, s.oi);
    }
    this.minute = this.startMinute;
  }

  advance() {
    if (this.minute >= SESSION_MIN) {
      // next synthetic day: the same MarketState resets its bars on the newer session date
      this.day += 1;
      this.sessionDate = istDate(Date.parse(`${this.sessionDate}T12:00:00+05:30`) + 86400000);
      this._build();
      this._seedHistory();
      this.emit('ticks', [...this.symbols]);
      return;
    }
    for (const sym of this.symbols) this._stepMinute(sym, this.minute, { emitTicks: true });
    this.minute += 1;
    this.emit('ticks', [...this.symbols]);
  }

  async start({ autoAdvance = true } = {}) {
    this._seedHistory();
    this.status = { phase: 'live', message: 'demo session' };
    if (autoAdvance) {
      clearInterval(this.timer);
      this.timer = setInterval(() => this.advance(), this.secondsPerMinute * 1000);
      this.timer.unref?.();
    }
    return this.getStatus();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.status.phase = 'stopped';
  }

  async refreshQuotes() {
    return 0;
  }

  getStatus() {
    const hh = String(9 + Math.floor((15 + this.minute) / 60)).padStart(2, '0');
    const mm = String((15 + this.minute) % 60).padStart(2, '0');
    return {
      mode: 'demo',
      phase: this.status.phase,
      message: `synthetic session ${this.sessionDate} · ${hh}:${mm}`,
      wsConnected: false,
      connected: false,
      tokenExpired: false,
    };
  }
}

module.exports = { DemoFeed, mulberry32, hashStr };
