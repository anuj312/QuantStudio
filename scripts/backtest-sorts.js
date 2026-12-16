'use strict';

/**
 * Backtest of the board's three SORT modes (MAX_GAINS, FLOW_SCORE, SETUP_SCORE) on recorded live sessions.
 *
 *   npm run backtest:sorts                       # data/flow-alerts.db, entries 10:00–14:30
 *   npm run backtest:sorts -- --db path/to.db --from 09:30 --to 15:00 --cost 0.05
 *
 * Data: the flow_snapshots table (one row per stock per poll: price, % change, VWAP, buy%, flow side, agreeing
 * checks, strength, ₹ flow, book imbalance). At every recorded poll the script rebuilds each side's ranking with
 * the app's own comparator (compareOrderBlockCandidates) and pick rule (top 3 a side, at most 2 per sector,
 * bearish names down more than 10% excluded as events), exactly as the board does.
 *
 * A "trade" is a stock entering a side's top 3: bought (bull) or shorted (bear) at the NEXT poll's price, so the
 * ranking cannot see its own entry price. Exits: fixed +15 / +30 / +60 minutes, the session's last poll (EOD),
 * and "rotate": out at the first poll where it is no longer a pick. Returns are in % of entry, direction-adjusted,
 * net of a round-trip cost (default 0.05%). "vs side avg" compares each trade with the average of every stock on the
 * same side over the same window, so a market-wide drift is not mistaken for skill.
 *
 * Limits: Setup Score's order-block part (20 of 100 points) needs candles, which snapshots do not store. They are
 * rebuilt from the per-poll prices (open = previous poll, close = this poll, high/low = the two; no true wicks,
 * no volume), so that part is approximate. Only as many sessions as the database holds; read the n column.
 */

const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { compareOrderBlockCandidates } = require('../src/engine/orderblock-ranking');
const { locateActionableOB } = require('../src/engine/orderblocks');
const { sectorFor } = require('../src/market/sectors');

const args = process.argv.slice(2);
const arg = (k, d) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d;
};
const DB = path.resolve(arg('db', path.join(__dirname, '..', 'data', 'flow-alerts.db')));
const COST = Number(arg('cost', '0.05'));
const toMin = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
const FROM = toMin(arg('from', '10:00'));
const TO = toMin(arg('to', '14:30'));
const MODES = ['MAX_GAINS', 'FLOW_SCORE', 'SETUP_SCORE'];
const HZ = [15, 30, 60];
const OPEN_MIN = 9 * 60 + 15;
const istMin = ts => { const d = new Date(ts + 5.5 * 3600e3); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

const db = new DatabaseSync(DB, { readOnly: true });
const rows = db.prepare('SELECT ts, session_date, data FROM flow_snapshots ORDER BY ts').all();
const sessions = new Map();
for (const r of rows) {
  if (!sessions.has(r.session_date)) sessions.set(r.session_date, []);
  const m = new Map();
  for (const t of JSON.parse(r.data)) {
    const [symbol, ltp, chgPct, vwap, buyPct, side, agree, checks, strength, flowCr, imb] = t;
    if (!(ltp > 0) || !Number.isFinite(chgPct)) continue;
    m.set(symbol, { symbol, ltp, chgPct, vwap, buyPct, side, agree, checks, strength, flowCr, imb });
  }
  sessions.get(r.session_date).push({ ts: Number(r.ts), min: istMin(Number(r.ts)), m });
}

/** 3-minute candles per symbol from the per-poll prices, up to and including poll index i. */
function makeCandleBook(snaps) {
  const book = new Map(); // sym -> { candles: [[t,o,h,l,c,v]], lastBucket, prev }
  let upto = -1;
  return function advance(i) {
    for (let k = upto + 1; k <= i; k++) {
      const s = snaps[k];
      const bucket = Math.floor((s.min - OPEN_MIN) / 3);
      if (bucket < 0) continue;
      const day0 = Math.floor((s.ts + 5.5 * 3600e3) / 86400e3) * 86400e3 - 5.5 * 3600e3;
      const tSec = Math.floor((day0 + (OPEN_MIN + bucket * 3) * 60e3) / 1000);
      for (const [sym, r] of s.m) {
        let b = book.get(sym);
        if (!b) { b = { candles: [], lastBucket: -1, prev: r.ltp }; book.set(sym, b); }
        const o = b.prev, c = r.ltp;
        if (bucket !== b.lastBucket) { b.candles.push([tSec, o, Math.max(o, c), Math.min(o, c), c, 0]); b.lastBucket = bucket; }
        else { const x = b.candles[b.candles.length - 1]; x[2] = Math.max(x[2], c); x[3] = Math.min(x[3], c); x[4] = c; }
        b.prev = c;
      }
    }
    upto = i;
    return book;
  };
}

function rankSide(cands, isBull, mode) {
  const list = cands.slice().sort((a, b) => compareOrderBlockCandidates(a, b, isBull, mode));
  const out = [], perSec = {};
  for (const c of list) {
    if (!isBull && Math.abs(c.chgPct) > 10) continue; // event names are never picked
    const sec = sectorFor(c.symbol) || 'OTHERS';
    if ((perSec[sec] || 0) >= 2) continue;
    perSec[sec] = (perSec[sec] || 0) + 1;
    out.push(c.symbol);
    if (out.length === 3) break;
  }
  return out;
}

const pct = (a, b, dir) => (dir * (b - a)) / a * 100;
function firstAt(snaps, i0, minute) { for (let k = i0; k < snaps.length; k++) if (snaps[k].min >= minute) return k; return -1; }

const trades = Object.fromEntries(MODES.map(m => [m, []]));
for (const [date, snaps] of sessions) {
  if (snaps.length < 30) continue;
  const advance = makeCandleBook(snaps);
  const prevPicks = Object.fromEntries(MODES.map(m => [m, new Set()]));
  const open = Object.fromEntries(MODES.map(m => [m, new Map()])); // sym -> trade awaiting a rotate exit
  for (let i = 0; i < snaps.length - 1; i++) {
    const s = snaps[i];
    const book = advance(i);
    // candidate objects, as the server builds them for the comparator
    const cands = [];
    for (const r of s.m.values()) {
      const c = { symbol: r.symbol, chgPct: r.chgPct, rupeeFlowCr: r.flowCr || 0, side: r.side || null, agree: r.agree || 0, totalChecks: r.checks || 5, strengthScore: r.strength || 0, ltp: r.ltp, vwap: r.vwap };
      cands.push(c);
    }
    const needOB = s.min >= OPEN_MIN + 24; // 8 closed 3-min candles
    for (const mode of MODES) {
      if (mode === 'SETUP_SCORE' && needOB) {
        for (const c of cands) {
          if (c._ob) continue;
          const b = book.get(c.symbol);
          const info = b ? locateActionableOB({ ltp: c.ltp, vwap: c.vwap }, { candles: b.candles, candle_min: 3, ltp: c.ltp, vwap: c.vwap }, null, { nowMs: s.ts }) : {};
          c.bestBullOB = info.bestBullOB || null; c.bestBearOB = info.bestBearOB || null; c.primaryOB = info.primaryOB || null; c._ob = 1;
        }
      }
      const bulls = rankSide(cands.filter(c => c.chgPct > 0), true, mode);
      const bears = rankSide(cands.filter(c => c.chgPct < 0), false, mode);
      const now = new Set([...bulls.map(x => 'B:' + x), ...bears.map(x => 'S:' + x)]);
      // rotate exits: a held pick that dropped out closes at the next poll
      for (const [key, t] of open[mode]) {
        if (!now.has(key)) { const px = snaps[i + 1].m.get(t.sym)?.ltp; if (px) { t.rot = pct(t.entry, px, t.dir) - COST; t.hold = snaps[i + 1].min - t.at; } open[mode].delete(key); }
      }
      if (s.min >= FROM && s.min <= TO) {
        for (const key of now) {
          if (prevPicks[mode].has(key) || open[mode].has(key)) continue;
          const sym = key.slice(2), dir = key[0] === 'B' ? 1 : -1;
          const e = snaps[i + 1].m.get(sym); if (!e) continue;
          const t = { mode, date, sym, dir, at: s.min, entry: e.ltp };
          const sideSyms = [...s.m.values()].filter(r => (dir > 0 ? r.chgPct > 0 : r.chgPct < 0)).map(r => r.symbol);
          const exitAt = k => {
            if (k < 0) return null;
            const x = snaps[k].m.get(sym); if (!x) return null;
            const own = pct(t.entry, x.ltp, dir) - COST;
            let sum = 0, n = 0;
            for (const ss of sideSyms) { const a = snaps[i + 1].m.get(ss), b = snaps[k].m.get(ss); if (a && b) { sum += pct(a.ltp, b.ltp, dir); n++; } }
            return { own, rel: own - (n ? sum / n - COST : 0) };
          };
          for (const h of HZ) t['h' + h] = exitAt(firstAt(snaps, i + 1, s.min + 1 + h));
          t.eod = exitAt(snaps.length - 1);
          trades[mode].push(t);
          open[mode].set(key, t);
        }
      }
      prevPicks[mode] = now;
    }
  }
  // still held at the last poll: rotate exit = EOD
  for (const mode of MODES) for (const t of open[mode].values()) if (t.rot === undefined && t.eod) { t.rot = t.eod.own; t.hold = snaps[snaps.length - 1].min - t.at; }
}

function stats(vals) {
  const v = vals.filter(Number.isFinite);
  if (!v.length) return { n: 0 };
  const s = v.slice().sort((a, b) => a - b), sum = v.reduce((a, b) => a + b, 0);
  return { n: v.length, avg: sum / v.length, med: s[Math.floor(s.length / 2)], win: v.filter(x => x > 0).length / v.length * 100 };
}
const f = (x, d = 3) => (Number.isFinite(x) ? (x >= 0 ? '+' : '') + x.toFixed(d) : '—');

const dates = [...sessions.keys()].filter(d => sessions.get(d).length >= 30);
console.log(`\nSort-mode backtest · ${path.basename(DB)} · sessions: ${dates.join(', ')} · entries ${arg('from', '10:00')}–${arg('to', '14:30')} IST · cost ${COST}% round trip\n`);
const exits = [['+15m', t => t.h15?.own], ['+30m', t => t.h30?.own], ['+60m', t => t.h60?.own], ['EOD', t => t.eod?.own], ['rotate', t => t.rot]];
const header = 'mode          side  trades | ' + exits.map(([k]) => `${k.padStart(6)} avg  win%`).join(' | ') + ' | +60m vs side avg';
console.log(header); console.log('-'.repeat(header.length));
const out = {};
for (const mode of MODES) {
  out[mode] = {};
  for (const [label, keep] of [['all', () => true], ['bull', t => t.dir > 0], ['bear', t => t.dir < 0]]) {
    const ts = trades[mode].filter(keep);
    const cols = exits.map(([k, get]) => { const st = stats(ts.map(get)); out[mode][label + ' ' + k] = st; return `${f(st.avg).padStart(10)} ${st.n ? st.win.toFixed(0).padStart(4) : '   —'}`; });
    const rel = stats(ts.map(t => t.h60?.rel));
    out[mode][label + ' rel60'] = rel;
    console.log(`${mode.padEnd(13)} ${label.padEnd(5)} ${String(ts.length).padStart(6)} | ${cols.join(' | ')} | ${f(rel.avg).padStart(8)}`);
  }
  console.log('');
}
console.log('How long a stock stays a pick (rotate holds, minutes):');
for (const m of MODES) { const h = trades[m].map(t => t.hold).filter(Number.isFinite).sort((a, b) => a - b); if (h.length) console.log(`  ${m.padEnd(12)} median ${h[Math.floor(h.length / 2)]}  ·  25% hold ≤ ${h[Math.floor(h.length * .25)]}  ·  75% hold ≤ ${h[Math.floor(h.length * .75)]}  ·  new picks per session hour ${(trades[m].length / dates.length / ((TO - FROM) / 60)).toFixed(1)}`); }
console.log('');
console.log('Per session (+60m avg, net):');
for (const d of dates) console.log('  ' + d + '  ' + MODES.map(m => `${m} ${f(stats(trades[m].filter(t => t.date === d).map(t => t.h60?.own)).avg)} (n ${trades[m].filter(t => t.date === d).length})`).join('   '));
if (args.includes('--json')) console.log(JSON.stringify(out));
