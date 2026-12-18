'use strict';

const { detectOrderBlocks } = require('./orderblocks');

const IST_OFFSET_MS = 5.5 * 3600 * 1000;

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function istBarDate(bar) {
  if (!bar) return '';
  if (typeof bar.iso === 'string' && /^\d{4}-\d{2}-\d{2}/.test(bar.iso)) {
    return bar.iso.slice(0, 10);
  }
  const ts = Number(bar.ts);
  if (Number.isFinite(ts) && ts > 0) {
    return new Date(ts + IST_OFFSET_MS).toISOString().slice(0, 10);
  }
  return '';
}

/**
 * Every order block on the chart's own candles, for drawing (not for alerts or ranking).
 * Uses the same rules as the alert engine (detectOrderBlocks) on closed candles only, so a block
 * does not appear and vanish with the forming candle. Packed per block as
 * [dir (1 bull / -1 bear), base candle index, zone low, zone high, end index (-1 = still open), touched (0/1)].
 * The end index is the first candle that closed through the block's far edge (the block is broken there).
 * The page's own primary block (base candle kB, or any same-side block over its zone) is left out: the chart already draws it.
 */
function chartOrderBlocks(tail, bars, kB, primary = null, maxBlocks = 6) {
  const closed = bars.length - 1;
  if (closed < 8) return [];
  const tuples = [];
  for (let i = 0; i < closed; i++) {
    const raw = tail[i] || {};
    const ts = Number(raw.ts);
    tuples.push([Number.isFinite(ts) && ts > 0 ? Math.floor(ts / 1000) : i, bars[i].o, bars[i].h, bars[i].l, bars[i].c, bars[i].v]);
  }
  const found = detectOrderBlocks(tuples, { maxBlocks: maxBlocks * 2 });
  const out = [];
  for (const ob of found) {
    if (ob.i === kB) continue;
    // a same-side block over the primary zone would just double the page's own OB box
    if (primary && ob.bull === primary.bull && ob.bot <= primary.hi && ob.top >= primary.lo) continue;
    let end = -1;
    for (let j = ob.breakIdx + 1; j < closed; j++) {
      if (ob.bull ? bars[j].c < ob.bot : bars[j].c > ob.top) { end = j; break; }
    }
    out.push([ob.bull ? 1 : -1, ob.i, round2(ob.bot), round2(ob.top), end, ob.mit ? 1 : 0]);
  }
  // open blocks first, then untouched, then the most recent
  out.sort((a, b) => Number(a[4] >= 0) - Number(b[4] >= 0) || a[5] - b[5] || b[1] - a[1]);
  return out.slice(0, maxBlocks);
}

function buildOrderBlockRealData(rawBars, { isBull, ltp, prevClose, quoteDate } = {}) {
  if (!Array.isArray(rawBars) || rawBars.length < 2) return null;
  const lastRaw = rawBars[rawBars.length - 1];
  const lastBarDate = istBarDate(lastRaw);
  if (quoteDate && lastBarDate && lastBarDate < quoteDate) {
    return null;
  }

  const tail = rawBars.slice(-75);
  const bars = tail.map(b => ({
    o: Number(b.o),
    h: Number(b.h),
    l: Number(b.l),
    c: Number(b.c),
    v: Number(b.v || 0),
  }));
  const n = bars.length;
  const lastClose = bars[n - 1].c;
  const live = Number(ltp || lastClose);
  const prev = Number(prevClose || 0);
  if (
    prev > 0 &&
    n >= 60 &&
    Math.abs(lastClose - prev) <= Math.max(0.05, prev * 0.0025) &&
    Math.abs(live - lastClose) > Math.max(0.5, lastClose * 0.008)
  ) {
    return null;
  }

  bars[n - 1].c = live;
  bars[n - 1].h = Math.max(bars[n - 1].h, live);
  bars[n - 1].l = Math.min(bars[n - 1].l, live);

  const o = [];
  const h = [];
  const l = [];
  const c = [];
  const v = [];
  const w = [];
  const trs = [];
  let dayH = -Infinity;
  let dayL = Infinity;
  let cumPV = 0;
  let cumV = 0;

  for (let i = 0; i < n; i++) {
    const bar = bars[i];
    o.push(round2(bar.o));
    h.push(round2(bar.h));
    l.push(round2(bar.l));
    c.push(round2(bar.c));
    v.push(Math.round(bar.v));
    dayH = Math.max(dayH, bar.h);
    dayL = Math.min(dayL, bar.l);
    const vol = bar.v > 0 ? bar.v : 1;
    const tp = (bar.h + bar.l + bar.c) / 3;
    cumPV += tp * vol;
    cumV += vol;
    w.push(round2(cumPV / cumV));
    const tr =
      i === 0
        ? bar.h - bar.l
        : Math.max(bar.h - bar.l, Math.abs(bar.h - bars[i - 1].c), Math.abs(bar.l - bars[i - 1].c));
    trs.push(tr);
  }

  const atrSlice = trs.slice(-14);
  const rawAtr = atrSlice.reduce((s, x) => s + x, 0) / Math.max(1, atrSlice.length);
  const rangeFallback = Math.max((dayH - dayL) / 10, live * 0.003);
  const atr = Math.max(0.05, round2(rawAtr > 0 ? rawAtr : rangeFallback));

  // Find strongest directional displacement candle and its base Order Block candle
  let bestScore = -Infinity;
  let kB = Math.max(0, Math.min(n - 3, Math.floor(n * 0.55)));
  const maxIdx = Math.max(1, n - 2);
  for (let i = 1; i <= maxIdx; i++) {
    const disp = isBull ? bars[i].c - bars[i].o : bars[i].o - bars[i].c;
    const nextDisp = i + 1 < n ? (isBull ? bars[i + 1].c - bars[i + 1].o : bars[i + 1].o - bars[i + 1].c) : 0;
    const base = bars[i - 1];
    const oppositeBonus = (isBull ? base.c <= base.o : base.c >= base.o) ? atr * 0.35 : 0;
    const recencyBonus = (i / n) * atr * 0.25;
    const score = disp + Math.max(0, nextDisp) * 0.5 + oppositeBonus + recencyBonus;
    if (score > bestScore) {
      bestScore = score;
      kB = i - 1;
    }
  }
  kB = Math.max(0, Math.min(n - 2, kB));

  let obLo = bars[kB].l;
  let obHi = bars[kB].h;
  if (obHi - obLo < atr * 0.15) {
    const mid = (obLo + obHi) / 2;
    obLo = mid - atr * 0.15;
    obHi = mid + atr * 0.15;
  }

  // Morning breakout / origin block if earlier displacement exists
  let kub = -1;
  let kO = -1;
  const earlyEnd = Math.min(kB - 2, Math.floor(n * 0.45));
  if (earlyEnd >= 2) {
    let earlyBest = 0;
    for (let i = 1; i <= earlyEnd; i++) {
      const d = isBull ? bars[i].c - bars[i].o : bars[i].o - bars[i].c;
      if (d > earlyBest) {
        earlyBest = d;
        kub = i;
      }
    }
    if (kub >= 1) {
      for (let j = kub - 1; j >= Math.max(0, kub - 6); j--) {
        if (isBull ? bars[j].c < bars[j].o : bars[j].c > bars[j].o) {
          kO = j;
          break;
        }
      }
    }
  }

  const obs = chartOrderBlocks(tail, bars, kB, { bull: !!isBull, lo: obLo, hi: obHi });

  // Pullback / retest candle after kB nearest the zone
  let kd = n - 1;
  let nearestDist = Infinity;
  for (let i = kB + 2; i < n; i++) {
    const dist = isBull ? Math.abs(bars[i].l - obHi) : Math.abs(bars[i].h - obLo);
    if (dist <= nearestDist) {
      nearestDist = dist;
      kd = i;
    }
  }

  // Fair-value gap right after kB if present
  let f = [0, 0, -1, kd];
  if (kB + 2 < n) {
    if (isBull && bars[kB + 2].l > bars[kB].h) {
      f = [round2(bars[kB].h), round2(bars[kB + 2].l), kB + 1, kd];
    } else if (!isBull && bars[kB + 2].h < bars[kB].l) {
      f = [round2(bars[kB + 2].h), round2(bars[kB].l), kB + 1, kd];
    }
  }

  const vwapEnd = w[n - 1] || round2(live);
  const zW = obHi - obLo;
  const eLo = round2(obLo);
  const eHi = round2(obHi);
  const E = round2((obLo + obHi) / 2);
  const spanCap = Math.max(atr * 3.2, (dayH - dayL) * 0.55, zW * 2.5);

  let SL;
  let T1;
  let T2;
  let oppLo;
  let oppHi;
  if (isBull) {
    SL = round2(obLo - Math.max(atr * 0.4, zW * 0.22));
    const R = Math.max(E - SL, atr * 0.5);
    const rawT1 = Math.max(live + atr * 0.35, E + R * 1.45);
    const rawT2 = Math.max(dayH + atr * 0.35, E + R * 2.35);
    T1 = round2(Math.min(rawT1, dayH + spanCap * 0.55));
    T2 = round2(Math.min(Math.max(rawT2, T1 + atr * 0.3), Math.max(dayH, live) + spanCap * 0.8));
    oppLo = round2(T2 - atr * 0.35);
    oppHi = round2(T2 + atr * 0.25);
  } else {
    SL = round2(obHi + Math.max(atr * 0.4, zW * 0.22));
    const R = Math.max(SL - E, atr * 0.5);
    const rawT1 = Math.min(live - atr * 0.35, E - R * 1.45);
    const rawT2 = Math.min(dayL - atr * 0.35, E - R * 2.35);
    T1 = round2(Math.max(rawT1, dayL - spanCap * 0.55));
    T2 = round2(Math.max(Math.min(rawT2, T1 - atr * 0.3), Math.min(dayL, live) - spanCap * 0.8));
    oppLo = round2(T2 - atr * 0.25);
    oppHi = round2(T2 + atr * 0.35);
  }

  return {
    z: [eLo, eHi],
    e: [eLo, eHi, E],
    sl: SL,
    t: [T1, T2],
    op: [oppLo, oppHi],
    a: atr,
    hl: [round2(Math.max(dayH, prevClose || dayH)), round2(Math.min(dayL, prevClose || dayL))],
    vw: vwapEnd,
    k: {
      iv: 5,
      o,
      h,
      l,
      c,
      v,
      w,
      b: kB,
      obs,
      g: kO,
      u: kub,
      f,
    },
  };
}

/**
 * Computes flow confluence and strength specifically in the requested direction (`isBull`).
 * Prevents counter-flow stocks (e.g., green price with BEAR flow) from earning opposing flow credit.
 */
function getDirectionalFlowMetrics(c, isBull) {
  const wantSide = isBull ? 'BULL' : 'BEAR';
  const aligned = !c.side || c.side === wantSide;
  const total = Number(c.checks?.length || c.totalChecks || 5);
  let agreeInDir;
  if (Array.isArray(c.checks) && c.checks.length > 0) {
    // Neutral checks count for neither side. Legacy check objects without `state`
    // fall back to the boolean `bull` flag.
    const want = isBull ? 'BULL' : 'BEAR';
    agreeInDir = c.checks.filter(ch =>
      ch.state ? ch.state === want : isBull ? ch.bull : !ch.bull
    ).length;
  } else if (c.side === wantSide) {
    agreeInDir = Number(c.agree || 0);
  } else if (c.side && c.side !== 'FLAT') {
    agreeInDir = Math.max(0, total - Number(c.agree || 0));
  } else {
    agreeInDir = Math.min(total, Number(c.agree || 0));
  }
  const strengthInDir = aligned ? Math.max(0, Math.min(100, Number(c.strengthScore || 0))) : 0;
  return { aligned, agreeInDir, strengthInDir, total };
}

/**
 * Computes a 0–100 Setup Score combining aligned flow strength (60%),
 * directional % momentum (20%), and aligned Order Block proximity/status (20%).
 */
function computeSetupScore(c, isBull) {
  const { strengthInDir } = getDirectionalFlowMetrics(c, isBull);
  const flowPts = strengthInDir * 0.6;
  const absChg = Math.abs(Number(c.chgPct || 0));
  const momPts = Math.min(1, absChg / 5) * 20;

  const alignedOB = isBull
    ? (c.bestBullOB || (c.primaryOB?.bull ? c.primaryOB : null))
    : (c.bestBearOB || (c.primaryOB && !c.primaryOB.bull ? c.primaryOB : null));

  let obPts = 0;
  if (alignedOB && !alignedOB.invalidated && alignedOB.status !== 'MITIGATED') {
    const dist = alignedOB.distPct;
    if (alignedOB.status === 'IN_ZONE' || dist === 0) obPts = 20;
    else if (alignedOB.status === 'RETESTED_HELD') {
      if (dist !== null && dist <= 0.5) obPts = 17;
      else if (dist !== null && dist <= 1.5) obPts = 9;
      else obPts = 4;
    } else if (dist !== null && dist <= 0.5) obPts = 15;
    else if (dist !== null && dist <= 1.5) obPts = 10;
    else obPts = 5;
    // block quality (freshness, impulse size, zone width, VWAP side, time of day) scales the points
    if (Number.isFinite(alignedOB.quality)) obPts *= alignedOB.quality / 100;
  }

  return Math.round((flowPts + momPts + obPts) * 10) / 10;
}

/**
 * Clean Strength (Setup Score sort): how far a stock moved for *that* stock, times how cleanly it got there.
 *   strength    = |today's % move| (from the 09:15-09:20 candle's close, else the % change from the previous close)
 *                 / its average daily range % over the last (up to) 50 completed sessions
 *   cleanliness = signed efficiency of today's 5-minute path from 09:20 (after the opening noise):
 *                 net move in the side's direction / total up-and-down travel of the closes, 0..1
 *   clean       = strength x cleanliness; a choppy path (cleanliness < 0.2: ran up and came back) scores 0
 * Without daily history the previous session's range (or 2%) stands in for the average; without candles yet
 * the cleanliness is a neutral 0.5, so the first minutes rank by normalised move alone.
 */
const CLEAN_SESSIONS = 50;
const CLEAN_CHOPPY = 0.2;
function avgDailyRangePct(daily) {
  const rows = Array.isArray(daily) ? daily.slice(-CLEAN_SESSIONS) : [];
  let sum = 0, n = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], base = i > 0 ? rows[i - 1].c : r.o;
    if (!(r.h > 0) || !(r.l > 0) || !(base > 0) || r.h < r.l) continue;
    // true range, so gaps count as part of a stock's normal day
    const tr = Math.max(r.h - r.l, Math.abs(r.h - base), Math.abs(r.l - base));
    sum += (tr / base) * 100; n += 1;
  }
  return n ? sum / n : null;
}
function pathCleanliness(bars5, isBull) {
  const bars = Array.isArray(bars5) ? bars5.filter(b => b && Number.isFinite(b.c) && b.c > 0) : [];
  if (bars.length < 2) return null;
  // from the close of the 09:15-09:20 bar: the opening minutes are noise
  const start = bars.length >= 3 ? 0 : -1;
  let prev = start === 0 ? bars[0].c : bars[0].o, travel = 0;
  for (let i = start === 0 ? 1 : 0; i < bars.length; i++) { travel += Math.abs(bars[i].c - prev); prev = bars[i].c; }
  const first = start === 0 ? bars[0].c : bars[0].o;
  const net = (bars[bars.length - 1].c - first) * (isBull ? 1 : -1);
  if (!(travel > 0)) return 0;
  return Math.max(0, Math.min(1, net / travel));
}
function computeCleanStrength(c, isBull, { daily = null, bars5 = null, movePct = null } = {}) {
  // today's move (from the 09:20 reference) when the snapshot has it, else the % change from the previous close
  const absChg = Math.abs(Number(Number.isFinite(movePct) ? movePct : c.chgPct || 0));
  let adr = avgDailyRangePct(daily);
  if (!(adr > 0)) adr = 2;
  const strength = absChg / Math.max(0.3, adr);
  const er = pathCleanliness(bars5, isBull);
  const clean = er === null ? 0.5 : er;
  const score = clean < CLEAN_CHOPPY ? 0 : strength * clean;
  return { score: Math.round(score * 1000) / 1000, strength: round2(strength), clean: round2(clean), adr: round2(adr), choppy: clean < CLEAN_CHOPPY };
}

function compareOrderBlockCandidates(a, b, isBull, sort = 'MAX_GAINS') {
  const dir = isBull ? 1 : -1;
  const absChgA = Math.abs(Number(a.chgPct || 0));
  const absChgB = Math.abs(Number(b.chgPct || 0));
  const flowA = Number(a.rupeeFlowCr || 0) * dir;
  const flowB = Number(b.rupeeFlowCr || 0) * dir;
  const dirA = getDirectionalFlowMetrics(a, isBull);
  const dirB = getDirectionalFlowMetrics(b, isBull);

  if (sort === 'SETUP_SCORE') {
    // Clean Strength first (when the snapshot attached it), then the earlier setup ordering breaks ties
    const csA = a.cleanStrength ? a.cleanStrength.score : null, csB = b.cleanStrength ? b.cleanStrength.score : null;
    return (
      (csA !== null && csB !== null ? csB - csA : 0) ||
      Number(dirB.aligned) - Number(dirA.aligned) ||
      computeSetupScore(b, isBull) - computeSetupScore(a, isBull) ||
      dirB.agreeInDir - dirA.agreeInDir ||
      dirB.strengthInDir - dirA.strengthInDir ||
      flowB - flowA ||
      absChgB - absChgA
    );
  }

  if (sort === 'FLOW_SCORE') {
    return (
      Number(dirB.aligned) - Number(dirA.aligned) ||
      dirB.agreeInDir - dirA.agreeInDir ||
      dirB.strengthInDir - dirA.strengthInDir ||
      flowB - flowA ||
      absChgB - absChgA
    );
  }

  // MAX_GAINS — rank strictly by % move first, then aligned strength and directional flow
  return (
    absChgB - absChgA ||
    Number(dirB.aligned) - Number(dirA.aligned) ||
    dirB.strengthInDir - dirA.strengthInDir ||
    flowB - flowA
  );
}

module.exports = {
  buildOrderBlockRealData,
  chartOrderBlocks,
  getDirectionalFlowMetrics,
  computeSetupScore,
  computeCleanStrength,
  avgDailyRangePct,
  pathCleanliness,
  compareOrderBlockCandidates,
};
