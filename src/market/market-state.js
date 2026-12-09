'use strict';

/**
 * Per-symbol market state built from Kite Connect data, and the derivations the flow / order-block
 * engine needs. Kite gives price, volume, VWAP, depth and candles; it has no order-flow analytics,
 * so these are computed here:
 *
 *   1-minute bars  seeded from Kite historical `minute` candles, then extended by ticks/quotes
 *                  (bar volume = increase in cumulative day volume).
 *   buy% / CVD     per bar: aggressor-classified volume from live ticks (AggressorTracker: prevailing
 *                  quote rule, tick-rule fallback) when at least half the bar's volume was classified;
 *                  otherwise a close-location estimate  buy = v · (close − low) / (high − low).
 *                  `buy_pct_src` says which one dominates today's volume.
 *   POC/VAH/VAL    volume-at-price profile of today's 1-minute bars (each bar's volume spread evenly
 *                  over its high–low range), 70% value area grown outward from the POC.
 *   Book imbalance (total buy qty − total sell qty) / (sum) from the quote/tick.
 *   Levels         floor pivots S1/S2/R1/R2 from the previous session's daily candle.
 *   Build-up       price change vs. change in the nearest stock future's OI against the previous session.
 */

const { AggressorTracker } = require('../engine/aggressor');
const { SECTOR_OF, ALL_SYMBOLS, displayName } = require('./sectors');

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const OPEN_MIN = 9 * 60 + 15;
const CLOSE_MIN = 15 * 60 + 30;
const PROFILE_BINS = 60;
const VALUE_AREA = 0.7;

let lastDayNum = null;
let lastDayStr = '';
/** IST calendar date 'yyyy-mm-dd' (memoised: called for every tick). */
function istDate(ms) {
  const dayNum = Math.floor((Number(ms) + IST_OFFSET_MS) / 86400000);
  if (dayNum !== lastDayNum) {
    lastDayNum = dayNum;
    lastDayStr = new Date(dayNum * 86400000).toISOString().slice(0, 10);
  }
  return lastDayStr;
}

function istMinuteOfDay(ms) {
  const m = Math.floor((Number(ms) + IST_OFFSET_MS) / 60000) % 1440;
  return m < 0 ? m + 1440 : m;
}

function sessionOpenSec(dateStr) {
  return Math.floor(Date.parse(`${dateStr}T09:15:00+05:30`) / 1000);
}

function inSessionMinute(ms) {
  const m = istMinuteOfDay(ms);
  return m >= OPEN_MIN && m < CLOSE_MIN;
}

const round2 = v => Math.round(Number(v) * 100) / 100;
const pos = v => Number.isFinite(Number(v)) && Number(v) > 0;

/** [buy, sell, tickClassifiedVolume] for one 1-minute bar. */
function barSplit(bar, prevClose) {
  const v = Math.max(0, Number(bar.v) || 0);
  if (v === 0) return [0, 0, 0];
  const ab = Number(bar.ab) || 0;
  const as = Number(bar.as) || 0;
  if (ab + as >= v * 0.5) {
    const k = v / (ab + as);
    return [ab * k, as * k, Math.min(v, ab + as)];
  }
  const range = bar.h - bar.l;
  let frac;
  if (range > 0) frac = (bar.c - bar.l) / range;
  else if (pos(prevClose)) frac = bar.c > prevClose ? 1 : bar.c < prevClose ? 0 : 0.5;
  else frac = 0.5;
  return [v * frac, v * (1 - frac), 0];
}

/** Volume-at-price profile over the bars' range: POC, 70% value area and the bins. */
function volumeProfile(bars, bins = PROFILE_BINS) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const b of bars) {
    if (b.l < lo) lo = b.l;
    if (b.h > hi) hi = b.h;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  if (hi <= lo) {
    const p = round2(lo);
    return { lo: p, hi: p, step: 0, bins: [bars.reduce((s, b) => s + (b.v || 0), 0)], poc: p, vah: p, val: p };
  }
  const n = bins;
  const step = (hi - lo) / n;
  const vol = new Array(n).fill(0);
  for (const b of bars) {
    const v = Number(b.v) || 0;
    if (v <= 0) continue;
    const i0 = Math.min(n - 1, Math.max(0, Math.floor((b.l - lo) / step)));
    const i1 = Math.min(n - 1, Math.max(0, Math.floor((b.h - lo) / step)));
    const share = v / (i1 - i0 + 1);
    for (let i = i0; i <= i1; i++) vol[i] += share;
  }
  const total = vol.reduce((s, x) => s + x, 0);
  let pocIdx = 0;
  for (let i = 1; i < n; i++) if (vol[i] > vol[pocIdx]) pocIdx = i;
  let a = pocIdx;
  let z = pocIdx;
  let inArea = vol[pocIdx];
  while (total > 0 && inArea < total * VALUE_AREA && (a > 0 || z < n - 1)) {
    const down = a > 0 ? vol[a - 1] : -1;
    const up = z < n - 1 ? vol[z + 1] : -1;
    if (up >= down) inArea += vol[++z];
    else inArea += vol[--a];
  }
  return {
    lo: round2(lo),
    hi: round2(hi),
    step: Number(step.toFixed(4)),
    bins: vol.map(x => Math.round(x)),
    poc: round2(lo + (pocIdx + 0.5) * step),
    vah: round2(lo + (z + 1) * step),
    val: round2(lo + a * step),
  };
}

/** Classic floor pivots from the previous session's high / low / close. */
function floorPivots(day) {
  if (!day || !pos(day.h) || !pos(day.l) || !pos(day.c)) return null;
  const p = (day.h + day.l + day.c) / 3;
  return {
    p: round2(p),
    r1: round2(2 * p - day.l),
    s1: round2(2 * p - day.h),
    r2: round2(p + (day.h - day.l)),
    s2: round2(p - (day.h - day.l)),
  };
}

function buildupLabel(chgPct, oi, prevOi) {
  if (!pos(oi) || !pos(prevOi) || !Number.isFinite(Number(chgPct))) return null;
  const up = chgPct >= 0;
  const oiUp = oi >= prevOi;
  if (up && oiUp) return 'LONG BUILD-UP';
  if (up) return 'SHORT COVERING';
  if (oiUp) return 'SHORT BUILD-UP';
  return 'LONG UNWINDING';
}

/** Aggregates 1-minute bars into n-minute buckets anchored at 09:15 IST. */
function aggregateBars(bars, minutes, sessionDate, prevClose) {
  if (!bars.length) return [];
  const open = sessionOpenSec(sessionDate);
  const span = minutes * 60;
  const out = [];
  let cur = null;
  let lastClose = prevClose;
  for (const b of bars) {
    const t = open + Math.floor((b.t - open) / span) * span;
    const [buy, sell] = barSplit(b, lastClose);
    lastClose = b.c;
    if (!cur || cur.t !== t) {
      cur = { t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, delta: buy - sell };
      out.push(cur);
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
      cur.delta += buy - sell;
    }
  }
  return out;
}

function istIso(sec) {
  return new Date(sec * 1000 + IST_OFFSET_MS).toISOString().slice(0, 19) + '+05:30';
}

class MarketState {
  /**
   * @param {object} [opts]
   * @param {string[]} [opts.symbols] universe (defaults to the sector map)
   * @param {AggressorTracker} [opts.aggressor]
   */
  constructor({ symbols = ALL_SYMBOLS, aggressor } = {}) {
    this.aggressor = aggressor || new AggressorTracker({ minSamples: 20 });
    this.bySymbol = new Map();
    this.byToken = new Map(); // token -> { symbol, kind: 'EQ' | 'FUT' }
    for (const sym of symbols) this._ensure(sym);
  }

  _ensure(symbol) {
    const sym = String(symbol).toUpperCase();
    let st = this.bySymbol.get(sym);
    if (!st) {
      const raw = SECTOR_OF.get(sym);
      st = {
        symbol: sym,
        sector: raw ? displayName(raw) : 'OTHERS',
        name: sym,
        token: null,
        futToken: null,
        lotSize: null,
        tickSize: null,
        daily: [],
        futOiDaily: [],
        sessionDate: null,
        bars: [],
        quote: null,
        lastCumVol: null,
        oi: null,
        historyLoaded: false,
        version: 0,
        cache: null,
      };
      this.bySymbol.set(sym, st);
    }
    return st;
  }

  symbols() {
    return [...this.bySymbol.keys()];
  }

  get(symbol) {
    return this.bySymbol.get(String(symbol || '').toUpperCase()) || null;
  }

  _touch(st) {
    st.version += 1;
    st.cache = null;
  }

  setInstrument(symbol, { token, name, lotSize, tickSize } = {}) {
    const st = this._ensure(symbol);
    if (token) {
      st.token = Number(token);
      this.byToken.set(st.token, { symbol: st.symbol, kind: 'EQ' });
    }
    if (name) st.name = String(name);
    if (lotSize) st.lotSize = Number(lotSize);
    if (tickSize) st.tickSize = Number(tickSize);
    this._touch(st);
  }

  setFuture(symbol, { token, expiry, tradingsymbol } = {}) {
    const st = this._ensure(symbol);
    if (!token) return;
    st.futToken = Number(token);
    st.futExpiry = expiry || null;
    st.futSymbol = tradingsymbol || null;
    this.byToken.set(st.futToken, { symbol: st.symbol, kind: 'FUT' });
  }

  lookupToken(token) {
    return this.byToken.get(Number(token)) || null;
  }

  /** Daily candles, any order: [{ date: 'yyyy-mm-dd', o, h, l, c }]. */
  setDaily(symbol, rows = []) {
    const st = this._ensure(symbol);
    st.daily = rows
      .filter(r => r && r.date && pos(r.c))
      .map(r => ({ date: r.date, o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c) }))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    this._touch(st);
  }

  /** Nearest future's daily OI: [{ date, oi }]. */
  setFutOiDaily(symbol, rows = []) {
    const st = this._ensure(symbol);
    st.futOiDaily = rows
      .filter(r => r && r.date && pos(r.oi))
      .map(r => ({ date: r.date, oi: Number(r.oi) }))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    this._touch(st);
  }

  /**
   * Seeds 1-minute bars from history (ascending { ts (ms), o, h, l, c, v }). Only the latest
   * session inside 09:15–15:30 IST is kept. Live bars that already exist for that session win
   * from their first minute on.
   */
  seedBars(symbol, rows = []) {
    const st = this._ensure(symbol);
    st.historyLoaded = true;
    const valid = rows.filter(r => r && pos(r.ts) && pos(r.c) && inSessionMinute(r.ts));
    if (!valid.length) {
      this._touch(st);
      return;
    }
    const latest = istDate(valid[valid.length - 1].ts);
    if (st.sessionDate && latest < st.sessionDate) {
      this._touch(st);
      return;
    }
    const hist = valid
      .filter(r => istDate(r.ts) === latest)
      .map(r => ({
        t: Math.floor(r.ts / 60000) * 60,
        o: Number(r.o),
        h: Number(r.h),
        l: Number(r.l),
        c: Number(r.c),
        v: Math.max(0, Number(r.v) || 0),
        ab: 0,
        as: 0,
      }));
    if (st.sessionDate === latest && st.bars.length) {
      const firstLive = st.bars[0].t;
      st.bars = [...hist.filter(b => b.t < firstLive), ...st.bars];
    } else {
      st.bars = hist;
      if (st.sessionDate !== latest) st.lastCumVol = null;
    }
    st.sessionDate = latest;
    this._touch(st);
  }

  /**
   * Applies a quote or tick to the equity.
   * q: { ltp, volume, avgPrice, tbq, tsq, ohlc: { open, high, low, close }, depth: { buy, sell },
   *      lastTradeTime (ms), exchangeTimestamp (ms) }
   * source 'tick' (WebSocket, also feeds the aggressor classifier) or 'rest' (polled quote).
   */
  applyQuote(symbol, q, { source = 'rest', nowMs = Date.now() } = {}) {
    const st = this.get(symbol);
    if (!st || !q || !pos(q.ltp)) return false;
    let tradeTs = Number(q.lastTradeTime || q.exchangeTimestamp || nowMs);
    if (!Number.isFinite(tradeTs) || tradeTs <= 0 || tradeTs > nowMs + 5000) tradeTs = nowMs;
    const date = istDate(tradeTs);

    if (st.sessionDate && date < st.sessionDate) return false; // stale (older session)
    if (!st.sessionDate || date > st.sessionDate) {
      // a new session starts with its first trade
      if (st.sessionDate && date > st.sessionDate) {
        st.bars = [];
        st.lastCumVol = null;
      }
      st.sessionDate = date;
    }

    const prevQuote = st.quote || {};
    const cumVol = pos(q.volume) ? Number(q.volume) : null;
    st.quote = {
      ltp: Number(q.ltp),
      vwap: pos(q.avgPrice) ? Number(q.avgPrice) : prevQuote.vwap ?? null,
      volume: cumVol ?? prevQuote.volume ?? null,
      tbq: Number.isFinite(Number(q.tbq)) ? Number(q.tbq) : prevQuote.tbq ?? null,
      tsq: Number.isFinite(Number(q.tsq)) ? Number(q.tsq) : prevQuote.tsq ?? null,
      ohlc: q.ohlc || prevQuote.ohlc || null,
      depth: q.depth || prevQuote.depth || null,
      ts: tradeTs,
    };

    let dVol = 0;
    if (cumVol !== null) {
      if (st.lastCumVol === null) st.lastCumVol = cumVol;
      else if (cumVol >= st.lastCumVol) {
        dVol = cumVol - st.lastCumVol;
        st.lastCumVol = cumVol;
      } else {
        // a cumulative volume going backwards is an out-of-order snapshot: price only
        dVol = 0;
      }
    }

    let dBuy = 0;
    let dSell = 0;
    if (source === 'tick' && cumVol !== null) {
      // read the tracker's running totals directly: the per-tick buy/sell delta goes into this bar
      const raw = this.aggressor.bySymbol.get(st.symbol);
      const before = raw ? { buy: raw.buyVol, sell: raw.sellVol, dateKey: raw.dateKey } : null;
      const bid = q.depth?.buy?.[0]?.price;
      const ask = q.depth?.sell?.[0]?.price;
      this.aggressor.update(st.symbol, {
        ltp: q.ltp,
        vtt: cumVol,
        bid: pos(bid) ? bid : null,
        ask: pos(ask) ? ask : null,
        ts: tradeTs,
      });
      const after = this.aggressor.bySymbol.get(st.symbol);
      if (after) {
        const same = before && before.dateKey === after.dateKey;
        dBuy = Math.max(0, after.buyVol - (same ? before.buy : 0));
        dSell = Math.max(0, after.sellVol - (same ? before.sell : 0));
      }
    }

    if (inSessionMinute(tradeTs)) {
      const t = Math.floor(tradeTs / 60000) * 60;
      const last = st.bars[st.bars.length - 1];
      const ltp = Number(q.ltp);
      if (!last || t > last.t) {
        st.bars.push({ t, o: ltp, h: ltp, l: ltp, c: ltp, v: dVol, ab: dBuy, as: dSell });
      } else {
        // same minute (or a late packet): extend the latest bar
        if (t === last.t) {
          last.h = Math.max(last.h, ltp);
          last.l = Math.min(last.l, ltp);
          last.c = ltp;
        }
        last.v += dVol;
        last.ab += dBuy;
        last.as += dSell;
      }
    }

    this._touch(st);
    return true;
  }

  applyFutOi(symbol, oi) {
    const st = this.get(symbol);
    if (!st || !pos(oi)) return false;
    if (st.oi === Number(oi)) return false;
    st.oi = Number(oi);
    this._touch(st);
    return true;
  }

  _prevDaily(st) {
    const ref = st.sessionDate || istDate(Date.now());
    for (let i = st.daily.length - 1; i >= 0; i--) {
      if (st.daily[i].date < ref) return st.daily[i];
    }
    return null;
  }

  _prevFutOi(st) {
    const ref = st.sessionDate || istDate(Date.now());
    for (let i = st.futOiDaily.length - 1; i >= 0; i--) {
      if (st.futOiDaily[i].date < ref) return st.futOiDaily[i].oi;
    }
    return null;
  }

  _derive(st) {
    if (st.cache) return st.cache;
    const q = st.quote || {};
    const bars = st.bars;
    const last = bars[bars.length - 1];
    const ltp = pos(q.ltp) ? q.ltp : last?.c;
    if (!pos(ltp)) {
      st.cache = { stock: null, detail: null };
      return st.cache;
    }
    const prevDay = this._prevDaily(st);
    const prev = prevDay?.c || (pos(q.ohlc?.close) ? q.ohlc.close : null);
    const chgPct = pos(prev) ? round2(((ltp - prev) / prev) * 100) : 0;

    let pv = 0;
    let vSum = 0;
    let buy = 0;
    let sell = 0;
    let tickVol = 0;
    let dayHigh = -Infinity;
    let dayLow = Infinity;
    let lastClose = prev;
    for (const b of bars) {
      pv += ((b.h + b.l + b.c) / 3) * b.v;
      vSum += b.v;
      const [bb, ss, tv] = barSplit(b, lastClose);
      lastClose = b.c;
      buy += bb;
      sell += ss;
      tickVol += tv;
      if (b.h > dayHigh) dayHigh = b.h;
      if (b.l < dayLow) dayLow = b.l;
    }
    const vwap = pos(q.vwap) ? q.vwap : vSum > 0 ? round2(pv / vSum) : null;
    const volume = pos(q.volume) ? q.volume : vSum || null;
    const classified = buy + sell;
    const buyPct = classified > 0 ? round2((buy / classified) * 100) : null;
    const tickShare = vSum > 0 ? tickVol / vSum : 0;

    const profile = bars.length ? volumeProfile(bars) : null;
    const piv = floorPivots(prevDay);
    const levels = [];
    if (piv) {
      levels.push(
        { label: 'S1', price: piv.s1, kind: 's' },
        { label: 'S2', price: piv.s2, kind: 's' },
        { label: 'R1', price: piv.r1, kind: 'r' },
        { label: 'R2', price: piv.r2, kind: 'r' },
        { label: 'PP', price: piv.p, kind: 'p' }
      );
    }
    if (profile) {
      levels.push(
        { label: 'VAH', price: profile.vah, kind: 'vah' },
        { label: 'VAL', price: profile.val, kind: 'val' },
        { label: 'POC', price: profile.poc, kind: 'poc' }
      );
    }

    const tbq = Number(q.tbq) || 0;
    const tsq = Number(q.tsq) || 0;
    const bookTotal = tbq + tsq;
    const imb = bookTotal > 0 ? round2(((tbq - tsq) / bookTotal) * 100) : null;
    const bookBuyPct = tbq > 0 && tsq > 0 ? round2((tbq / bookTotal) * 100) : null;
    const depth =
      q.depth || bookTotal > 0
        ? { tbq, tsq, imb, buy: q.depth?.buy || [], sell: q.depth?.sell || [] }
        : null;

    const prevOi = this._prevFutOi(st);
    const buildup = buildupLabel(chgPct, st.oi, prevOi);
    const doi = pos(st.oi) && pos(prevOi) ? round2(((st.oi - prevOi) / prevOi) * 100) : null;

    const stock = {
      symbol: st.symbol,
      name: st.name,
      sector: st.sector,
      token: st.token,
      ltp: round2(ltp),
      prev: pos(prev) ? round2(prev) : null,
      chg_pct: chgPct,
      open: pos(q.ohlc?.open) ? q.ohlc.open : bars[0]?.o ?? null,
      high: Number.isFinite(dayHigh) ? Math.max(dayHigh, ltp) : q.ohlc?.high ?? null,
      low: Number.isFinite(dayLow) ? Math.min(dayLow, ltp) : q.ohlc?.low ?? null,
      vwap,
      poc: profile?.poc ?? null,
      vah: profile?.vah ?? null,
      val: profile?.val ?? null,
      buy_pct: buyPct,
      buy_pct_src: buyPct === null ? null : tickShare >= 0.5 ? 'KITE_TICKS' : 'CANDLE_EST',
      aggr_coverage_pct: Number((tickShare * 100).toFixed(1)),
      book_buy_pct: bookBuyPct,
      cvd: Math.round(buy - sell),
      tv: volume,
      volume,
      imb,
      depth,
      levels,
      buildup,
      oi: st.oi,
      doi,
      quoteDate: st.sessionDate || '',
    };

    const sessionDate = st.sessionDate || istDate(Date.now());
    let cvd = 0;
    const candles = aggregateBars(bars, 3, sessionDate, prev).map(c => {
      cvd += c.delta;
      return [c.t, round2(c.o), round2(c.h), round2(c.l), round2(c.c), Math.round(c.v), Math.round(c.delta), Math.round(cvd)];
    });
    const detail = {
      symbol: st.symbol,
      ltp: stock.ltp,
      vwap,
      poc: stock.poc,
      vah: stock.vah,
      val: stock.val,
      candles,
      candle_min: 3,
      profile,
      levels,
      depth,
    };
    st.cache = { stock, detail, prev };
    return st.cache;
  }

  buildStock(symbol) {
    const st = this.get(symbol);
    return st ? this._derive(st).stock : null;
  }

  buildDetail(symbol) {
    const st = this.get(symbol);
    return st ? this._derive(st).detail : null;
  }

  /** n-minute bars for tiles: [{ ts (ms), iso (IST), o, h, l, c, v }]. */
  bars(symbol, minutes = 5) {
    const st = this.get(symbol);
    if (!st || !st.bars.length || !st.sessionDate) return [];
    const prev = this._derive(st).prev;
    return aggregateBars(st.bars, minutes, st.sessionDate, prev).map(c => ({
      ts: c.t * 1000,
      iso: istIso(c.t),
      o: c.o,
      h: c.h,
      l: c.l,
      c: c.c,
      v: c.v,
    }));
  }

  /** Every symbol with a price: { stocks: [...], details: Map(symbol → detail) }. */
  snapshot() {
    const stocks = [];
    const details = new Map();
    for (const st of this.bySymbol.values()) {
      const { stock, detail } = this._derive(st);
      if (!stock) continue;
      stocks.push(stock);
      details.set(st.symbol, detail);
    }
    return { stocks, details };
  }

  counts() {
    let priced = 0;
    let withHistory = 0;
    for (const st of this.bySymbol.values()) {
      if (pos(st.quote?.ltp) || st.bars.length) priced += 1;
      if (st.historyLoaded) withHistory += 1;
    }
    return { total: this.bySymbol.size, priced, withHistory };
  }
}

module.exports = {
  MarketState,
  barSplit,
  volumeProfile,
  floorPivots,
  buildupLabel,
  aggregateBars,
  istDate,
  istMinuteOfDay,
  inSessionMinute,
  sessionOpenSec,
};
