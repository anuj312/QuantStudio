'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { detectOrderBlocks, locateActionableOB, closedCandles, OB_RULES } = require('../src/engine/orderblocks');
const { computeSetupScore } = require('../src/engine/orderblock-ranking');

const T0 = Date.parse('2026-11-20T09:15:00+05:30') / 1000;

// flat tape around 100 (range 0.2), a down candle at bar 20, a 2-bar impulse up (str ≈ 5.75), a drift above
function candles() {
  const d = [];
  let i = 0;
  const bar = (o, h, l, c, v = 1000) => d.push([T0 + 180 * i++, o, h, l, c, v]);
  for (let k = 0; k < 20; k++) bar(100, 100.1, 99.9, 100 + (k % 2 ? 0.05 : -0.05));
  bar(100, 100.05, 99.7, 99.75, 1500);     // OB candle: zone 99.70–100.05
  bar(99.8, 100.4, 99.8, 100.35, 3000);
  bar(100.35, 100.9, 100.3, 100.85, 3000);
  for (let k = 0; k < 5; k++) bar(100.9, 101.1, 100.8, 101);
  return d;
}
const lastClose = d => (d[d.length - 1][0] + 180) * 1000;
const at = hhmm => Date.parse(`2026-11-20T${hhmm}:00+05:30`);

test('order blocks: Upstox object candles detect the same blocks as tuples', () => {
  const d = candles();
  const obj = d.map(c => ({ ts: c[0] * 1000, o: c[1], h: c[2], l: c[3], c: c[4], v: c[5] }));
  const a = detectOrderBlocks(d);
  const b = detectOrderBlocks(obj);
  assert.ok(a.length >= 1);
  assert.deepEqual(b.map(x => [x.bull, x.top, x.bot, x.str]), a.map(x => [x.bull, x.top, x.bot, x.str]));
});

test('order blocks: the still-forming last candle is ignored', () => {
  const d = candles();
  const formingNow = (d[d.length - 1][0] + 60) * 1000; // one minute into the last 3-minute bar
  assert.equal(closedCandles(d, 3, formingNow).length, d.length - 1);
  assert.equal(closedCandles(d, 3, lastClose(d)).length, d.length);
});

test('order blocks: far blocks are not attached; quality flags impulse, VWAP side and time', () => {
  const detail = { candles: candles(), candle_min: 3 };
  const flow = { side: 'BULL' };
  const near = locateActionableOB({ ltp: 100.8, vwap: 100.5 }, detail, flow, { nowMs: at('11:00') });
  assert.ok(near.primaryOB, 'block 0.74% below price is attached');
  assert.equal(near.primaryOB.status, 'UNTESTED');
  assert.ok(near.primaryOB.qualityNotes.includes('strong impulse'));   // str ≈ 5.75
  assert.ok(!near.primaryOB.qualityNotes.includes('against VWAP'));
  assert.ok(!near.primaryOB.qualityNotes.includes('after 14:30'));

  const far = locateActionableOB({ ltp: 102.2, vwap: 101 }, detail, flow, { nowMs: at('11:00') });
  assert.equal(far.primaryOB, null, `block ${(100 * (102.2 - 100.05) / 102.2).toFixed(2)}% away exceeds ${OB_RULES.maxDistPct}%`);

  const late = locateActionableOB({ ltp: 100.8, vwap: 101.5 }, detail, flow, { nowMs: at('15:00') });
  assert.ok(late.primaryOB.qualityNotes.includes('against VWAP'));
  assert.ok(late.primaryOB.qualityNotes.includes('after 14:30'));
  assert.ok(late.primaryOB.quality < near.primaryOB.quality);

  // the setup score's OB points shrink with quality
  const card = q => ({ chgPct: 1, side: 'BULL', agree: 5, checks: [], strengthScore: 80, bestBullOB: q.primaryOB, primaryOB: q.primaryOB });
  assert.ok(computeSetupScore(card(late), true) < computeSetupScore(card(near), true));
});

test('order blocks: reference stop sits 0.5 × ATR beyond the zone', () => {
  const d = candles();
  const info = locateActionableOB({ ltp: 100.8, vwap: 100.5 }, { candles: d, candle_min: 3 }, { side: 'BULL' }, { nowMs: lastClose(d) });
  const tail = d.slice(-OB_RULES.atrLookback);
  const atr = tail.reduce((s, c) => s + (c[2] - c[3]), 0) / tail.length;
  assert.equal(info.referencePlan.invalidation, Number((info.primaryOB.bot - OB_RULES.stopAtr * atr).toFixed(2)));
});

// ---- Clean Strength (Setup Score sort) ----
const { computeCleanStrength, avgDailyRangePct, pathCleanliness, compareOrderBlockCandidates } = require('../src/engine/orderblock-ranking');
const bars5From = closes => closes.map((c, i) => ({ ts: i * 300000, o: i ? closes[i - 1] : c, h: c + 0.2, l: c - 0.2, c, v: 1000 }));
const dailyFlat = (n, rangePct, px = 100) => Array.from({ length: n }, (_, i) => ({ date: `2026-10-${String(i + 1).padStart(2, '0')}`, o: px, h: px * (1 + rangePct / 200), l: px * (1 - rangePct / 200), c: px }));

test('clean strength: a straight trend is clean, a run-up that came back is choppy and scores 0', () => {
  const trend = bars5From([100, 100.4, 100.8, 101.1, 101.6, 102, 102.3, 102.7]);
  const roundTrip = bars5From([100, 101.5, 103, 104, 102.5, 101, 100.6, 100.5]);
  assert.ok(pathCleanliness(trend, true) > 0.95);
  assert.ok(pathCleanliness(roundTrip, true) < 0.2);
  const daily = dailyFlat(50, 2);
  const a = computeCleanStrength({ chgPct: 2.7 }, true, { daily, bars5: trend });
  const b = computeCleanStrength({ chgPct: 2.7 }, true, { daily, bars5: roundTrip });
  assert.ok(a.score > 1 && !a.choppy);
  assert.equal(b.score, 0); assert.equal(b.choppy, true);
});

test('clean strength: the move is measured against the stock\'s own normal day (50 sessions)', () => {
  assert.ok(Math.abs(avgDailyRangePct(dailyFlat(60, 2)) - 2) < 0.05);
  const bars5 = bars5From([100, 100.5, 101, 101.5, 102, 102.5]);
  const quiet = computeCleanStrength({ chgPct: 2.4 }, true, { daily: dailyFlat(50, 1.2), bars5 });   // 2x its normal day
  const wild = computeCleanStrength({ chgPct: 4.0 }, true, { daily: dailyFlat(50, 5), bars5 });      // under its normal day
  assert.ok(quiet.score > wild.score, `quiet ${quiet.score} vs wild ${wild.score}`);
});

test('clean strength: a bear needs a falling path; no history falls back to a 2% day and a neutral path', () => {
  const falling = bars5From([100, 99.6, 99.1, 98.7, 98.2]);
  assert.ok(pathCleanliness(falling, false) > 0.95);
  assert.equal(pathCleanliness(falling, true), 0);
  const none = computeCleanStrength({ chgPct: -1 }, false, {});
  assert.equal(none.adr, 2); assert.equal(none.clean, 0.5); assert.equal(none.score, 0.25);
});

test('setup score sort ranks by clean strength first; other sorts ignore it', () => {
  const mk = (sym, chgPct, score) => ({ symbol: sym, chgPct, rupeeFlowCr: 1, cleanStrength: { score } });
  const choppyBig = mk('BIG', 4.5, 0), cleanSmall = mk('CLEAN', 2.4, 1.9);
  const setup = [choppyBig, cleanSmall].sort((x, y) => compareOrderBlockCandidates(x, y, true, 'SETUP_SCORE'));
  assert.deepEqual(setup.map(x => x.symbol), ['CLEAN', 'BIG']);
  const gains = [cleanSmall, choppyBig].sort((x, y) => compareOrderBlockCandidates(x, y, true, 'MAX_GAINS'));
  assert.deepEqual(gains.map(x => x.symbol), ['BIG', 'CLEAN']);
});
