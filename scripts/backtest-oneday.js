#!/usr/bin/env node
'use strict';

/**
 * "One order-block trade a day" backtest, in rupees.
 *
 *   npm run backtest:oneday                     # 90 days, downloads + caches Kite 3-minute candles first time
 *   npm run backtest:oneday -- --offline        # rerun from data/backtest-cache/3m (no network)
 *   npm run backtest:oneday -- --risk 5000 --capital 100000 --cost 0.05 --fixed 100 --delta 0.5 --prem 2
 *
 * Rule (per trading day):
 *   - scan every F&O stock's 3-minute candles; take the FIRST order-block retest that fills at or after 10:00
 *     (ties: the stronger impulse); nothing else that day
 *   - entry: limit at the zone's near edge; stop: 0.25 × zone beyond the far edge (what the live plan uses)
 *   - target 2R (1:2), else the stop, else exit at the close (15:30)
 *   - size: the stop costs exactly --risk rupees (default ₹5,000), so the target pays 2 × risk (₹10,000)
 * Two versions are run: "any" (the first retest after 10:00) and "filtered" (the conditions that did best in
 * docs/ORDER_BLOCK_BACKTEST.md: retest within 3 bars of the block forming, trading with VWAP, zone 0.5–1.5 ATR,
 * filled 10:00–14:30).
 *
 * Options: the backtest runs on the stock price. An options position sized so the stock reaching the stop loses
 * the same rupees behaves about the same in R; it ignores theta, IV changes, gamma, whole-lot sizing and the
 * option's own bid-ask. To show whether ₹1 lakh can even hold that position, each trade's premium is estimated as
 * (exposure ÷ delta) × prem% (defaults: delta 0.5 for at-the-money, premium 2% of the stock price); trades that do
 * not fit the capital are reported, and a third version keeps only those that fit.
 *
 * Costs per trade: --cost % of the stock exposure (round trip: spread + slippage, default 0.05%) + --fixed rupees
 * (brokerage, STT, exchange, GST; default ₹100). Read-only: it never places orders.
 */

const fs = require('fs');
const path = require('path');
const { KiteClient } = require('../src/kite/client');
const { ALL_SYMBOLS } = require('../src/market/sectors');
const { backtestDay } = require('../src/engine/ob-backtest');

const ROOT = path.join(__dirname, '..');
const IST_MS = 5.5 * 3600 * 1000;
function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
const CACHE_DIR = path.resolve(arg('cache', path.join(ROOT, 'data', 'backtest-cache', '3m')));
const RISK = Number(arg('risk', 5000));
const CAPITAL = Number(arg('capital', 100000));
const COST_PCT = Number(arg('cost', 0.05));
const FIXED = Number(arg('fixed', 100));
const DELTA = Number(arg('delta', 0.5));
const PREM_PCT = Number(arg('prem', 2));
const TARGET = 2;
const istDate = ms => new Date(ms + IST_MS).toISOString().slice(0, 10);
const inr = v => (v < 0 ? '−₹' : '₹') + Math.round(Math.abs(v)).toLocaleString('en-IN');
const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/* ---------- data: the same cache files as scripts/backtest-ob.js ---------- */
async function fetchSymbol(kite, tokens, sym, fromMs, toMs) {
  const file = path.join(CACHE_DIR, `${sym}.json`);
  if (fs.existsSync(file)) {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (arg('offline') || (cached.from <= istDate(fromMs) && cached.to >= istDate(toMs))) return cached.candles;
  }
  if (arg('offline')) return null;
  const token = tokens.get(sym);
  if (!token) return null;
  const all = [];
  for (let end = toMs; end > fromMs; end -= 90 * 86400000) {
    const start = Math.max(fromMs, end - 90 * 86400000);
    all.push(...(await kite.historical(token, '3minute', start, end)));
  }
  const seen = new Set();
  const candles = all
    .filter(c => (seen.has(c.ts) ? false : seen.add(c.ts)))
    .sort((a, b) => a.ts - b.ts)
    .map(c => [Math.floor(c.ts / 1000), c.o, c.h, c.l, c.c, c.v]);
  fs.writeFileSync(file, JSON.stringify({ symbol: sym, from: istDate(fromMs), to: istDate(toMs), candles }));
  return candles;
}
function splitDays(candles) {
  const days = new Map();
  for (const c of candles) {
    const m = new Date(c[0] * 1000 + IST_MS), mod = m.getUTCHours() * 60 + m.getUTCMinutes();
    if (mod < 555 || mod >= 930) continue;
    const d = istDate(c[0] * 1000);
    if (!days.has(d)) days.set(d, []);
    days.get(d).push(c);
  }
  return [...days.entries()].filter(([, bars]) => {
    const m0 = new Date(bars[0][0] * 1000 + IST_MS);
    return bars.length >= 100 && m0.getUTCHours() * 60 + m0.getUTCMinutes() === 555;
  });
}
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------- the one-trade-a-day simulation ---------- */
const filters = {
  any: e => e.minuteOfDay >= 600,
  filtered: e => e.minuteOfDay >= 600 && e.minuteOfDay <= 870 && e.barsSinceBirth <= 3 && e.withVwap === true && e.zoneAtr >= 0.5 && e.zoneAtr <= 1.5,
};

function trade(e) {
  const exposure = RISK / (e.riskPct / 100);                 // stock exposure that loses RISK at the stop
  const premium = (exposure / DELTA) * (PREM_PCT / 100);      // rough at-the-money option premium for it
  const cost = exposure * (COST_PCT / 100) + FIXED;
  const R = e.exp[TARGET];
  const outcome = e.firstHit[TARGET] === 'T' ? 'target' : e.firstHit[TARGET] === 'S' ? 'stop' : 'close';
  return { date: e.date, symbol: e.symbol, side: e.side, at: e.minuteOfDay, str: e.str, riskPct: e.riskPct, exposure, premium, fits: premium <= CAPITAL, R, outcome, pnl: R * RISK - cost, cost, ctrlR: e.control.exp[TARGET] };
}

function run(byDay, keep, onlyFits) {
  const out = [];
  for (const [date, evs] of byDay) {
    const cand = evs.filter(keep).map(trade).filter(t => !onlyFits || t.fits);
    if (!cand.length) { out.push({ date, none: true }); continue; }
    cand.sort((a, b) => a.at - b.at || b.str - a.str);
    out.push(cand[0]);
  }
  return out;
}

function report(title, days) {
  // a real account stops trading once it cannot cover one more stop
  let bal = CAPITAL, stopAt = -1;
  days.forEach((d, i) => { if (stopAt < 0 && !d.none) { bal += d.pnl; if (bal < RISK) stopAt = i; } });
  if (stopAt >= 0) days = days.slice(0, stopAt + 1);
  const tr = days.filter(d => !d.none);
  console.log(`\n## ${title}`);
  if (!tr.length) { console.log('no trades'); return; }
  let eq = CAPITAL, peak = CAPITAL, maxDD = 0, streak = 0, worstStreak = 0, ruined = null;
  const months = new Map();
  for (const t of tr) {
    eq += t.pnl; peak = Math.max(peak, eq); maxDD = Math.max(maxDD, peak - eq);
    streak = t.pnl < 0 ? streak + 1 : 0; worstStreak = Math.max(worstStreak, streak);
    if (ruined === null && eq < RISK) ruined = t.date;
    const m = t.date.slice(0, 7); months.set(m, (months.get(m) || 0) + t.pnl);
  }
  const n = tr.length, cnt = k => tr.filter(t => t.outcome === k).length;
  const sum = tr.reduce((a, t) => a + t.pnl, 0), avgR = tr.reduce((a, t) => a + t.R, 0) / n;
  const ctrl = tr.reduce((a, t) => a + t.ctrlR, 0) / n;
  const med = a => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  console.log(`days ${days.length} · trades ${n} · no setup ${days.length - n}`);
  console.log(`target hit ${cnt('target')} (${(cnt('target') / n * 100).toFixed(0)}%) · stopped ${cnt('stop')} (${(cnt('stop') / n * 100).toFixed(0)}%) · closed at 15:30 ${cnt('close')}`);
  console.log(`avg ${avgR >= 0 ? '+' : ''}${avgR.toFixed(2)}R before costs (random entry, same risk: ${ctrl >= 0 ? '+' : ''}${ctrl.toFixed(2)}R) · avg cost ${inr(tr.reduce((a, t) => a + t.cost, 0) / n)} per trade`);
  console.log(`P&L ${inr(sum)} · ₹1 lakh → ${inr(CAPITAL + sum)} · max drawdown ${inr(maxDD)} · worst losing streak ${worstStreak} days${ruined ? ` · ACCOUNT BLOWN on ${ruined} (below one stop, trading stopped)` : ''}`);
  console.log(`median stop distance ${med(tr.map(t => t.riskPct)).toFixed(2)}% of price → stock exposure for a ₹${RISK.toLocaleString('en-IN')} stop ${inr(med(tr.map(t => t.exposure)))} · est. option premium ${inr(med(tr.map(t => t.premium)))} · fit in ${inr(CAPITAL)}: ${tr.filter(t => t.fits).length}/${n}`);
  console.log('by month: ' + [...months].map(([m, v]) => `${m} ${inr(v)}`).join(' · '));
  if (arg('trades')) for (const t of tr) console.log(`  ${t.date} ${hhmm(t.at)} ${t.symbol.padEnd(12)} ${t.side.padEnd(4)} ${t.outcome.padEnd(6)} ${(t.R >= 0 ? '+' : '') + t.R.toFixed(2)}R ${inr(t.pnl).padStart(9)}  stop ${t.riskPct.toFixed(2)}%`);
}

async function main() {
  const daysBack = Number(arg('days', 90));
  const toMs = Date.now(), fromMs = toMs - daysBack * 86400000;
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  let symbols = typeof arg('symbols') === 'string' ? arg('symbols').split(',').map(s => s.trim().toUpperCase()) : ALL_SYMBOLS;
  if (arg('offline') && typeof arg('symbols') !== 'string') symbols = fs.readdirSync(CACHE_DIR).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5));
  const kite = new KiteClient(), tokens = new Map();
  if (!arg('offline')) {
    if (!kite.hasCredentials()) throw new Error("KITE_API_KEY / KITE_ACCESS_TOKEN missing in .env (use today's token), or add --offline to reuse the cache.");
    for (const ins of await kite.instruments('NSE')) if (ins.segment === 'NSE' && ins.instrument_type === 'EQ') tokens.set(ins.tradingsymbol, ins.instrument_token);
  }
  const byDay = new Map(), rng = mulberry32(42), queue = symbols.slice();
  let done = 0;
  const work = async () => {
    while (queue.length) {
      const sym = queue.shift();
      let candles = null;
      try { candles = await fetchSymbol(kite, tokens, sym, fromMs, toMs); } catch (err) { if (err.tokenError) throw err; process.stderr.write(`\n${sym}: ${kite.redact ? kite.redact(err.message) : err.message}`); }
      process.stderr.write(`\r${++done}/${symbols.length} symbols`);
      if (!candles) continue;
      for (const [date, bars] of splitDays(candles)) {
        const evs = backtestDay(bars, { symbol: sym, date, rng, zones: ['wick'], stops: ['zone25'], maxTouches: 1 });
        if (!byDay.has(date)) byDay.set(date, []);
        byDay.get(date).push(...evs.filter(e => e.touch === 1));
      }
    }
  };
  await Promise.all(Array.from({ length: arg('offline') ? 1 : 3 }, work));
  process.stderr.write('\n');
  const sorted = new Map([...byDay].sort((a, b) => a[0].localeCompare(b[0])));
  const dates = [...sorted.keys()];
  console.log(`# One order-block trade a day · ${symbols.length} stocks · ${dates.length} sessions ${dates[0]} → ${dates[dates.length - 1]}`);
  console.log(`risk ${inr(RISK)} per trade (target ${inr(RISK * TARGET)}, 1:${TARGET}) · capital ${inr(CAPITAL)} · costs ${COST_PCT}% of exposure + ${inr(FIXED)} · option estimate: delta ${DELTA}, premium ${PREM_PCT}% of price`);
  report('A · first order-block retest after 10:00', run(sorted, filters.any, false));
  report('B · first FILTERED retest (fresh ≤3 bars, with VWAP, zone 0.5–1.5 ATR, 10:00–14:30)', run(sorted, filters.filtered, false));
  report('C · as B, but only trades whose option premium fits the capital', run(sorted, filters.filtered, true));
  console.log('\nThis is a historical test on stock prices, not a forecast and not advice. Options add theta, IV, spread and lot-size effects it does not model.');
}

main().catch(err => { console.error(err.message || err); process.exit(1); });
