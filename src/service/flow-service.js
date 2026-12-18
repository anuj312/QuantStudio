'use strict';

const path = require('node:path');
const { loadDotEnv, saveDotEnvKeyValues } = require('../config/env');
const { loadDefaultConfig } = require('../config/defaults');
const { getMarketStatus } = require('../market/hours');
const { KiteClient } = require('../kite/client');
const { KiteFeed } = require('../feed/kite-feed');
const { DemoFeed } = require('../feed/demo-feed');
const { scoreAndRankUniverse, trailingRangePct } = require('../engine/flow');
const { locateActionableOB } = require('../engine/orderblocks');
const {
  buildOrderBlockRealData,
  getDirectionalFlowMetrics,
  computeSetupScore,
  compareOrderBlockCandidates,
  computeCleanStrength,
} = require('../engine/orderblock-ranking');
const { SignalEngine } = require('../engine/signals');
const { createOutcomeSeed, advanceOutcome, buildEdgeReport } = require('../engine/outcomes');
const { FlowStore } = require('../store/db');
const { createDashboardServer } = require('../server/server');
const { printDryRunSummary } = require('./dry-run-printer');

const LIVE_MODE = 'KITE_LIVE';

function httpError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

class FlowService {
  /**
   * @param {object} [options]
   * @param {boolean} [options.demo]      force the synthetic demo market
   * @param {'kite'|'demo'} [options.mode] overrides MARKET_MODE
   * @param {boolean} [options.dryRun]
   * @param {Function} [options.now]      clock for market-hours decisions (tests)
   * @param {Function} [options.feedFactory] (mode, service) => feed (tests)
   * @param {KiteClient} [options.kiteClient]
   */
  constructor(options = {}) {
    this.envFile = options.envPath || path.join(process.cwd(), '.env');
    this.persistProcessEnv = !options.envPath;
    loadDotEnv(this.envFile);
    this.host = options.host || process.env.HOST || '127.0.0.1';
    this.port = Number(options.port || process.env.PORT || 8000);
    this.dashboardUrl = `http://${this.host === '0.0.0.0' ? 'localhost' : this.host}:${this.port}`;
    const envMode = String(process.env.MARKET_MODE || 'demo').trim().toLowerCase();
    this.marketMode = options.demo ? 'demo' : String(options.mode || envMode) === 'kite' ? 'kite' : 'demo';
    this.dryRun = Boolean(options.dryRun);
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();

    this.store = new FlowStore(options.dbPath);
    const baseCfg = loadDefaultConfig();
    const savedCfg = this.store.getSavedSettings();
    this.config = { ...baseCfg, ...(savedCfg || {}) };

    this.kite = options.kiteClient || new KiteClient();
    this.feedFactory =
      options.feedFactory ||
      (mode =>
        mode === 'kite'
          ? new KiteFeed({ client: this.kite, now: this.now })
          : new DemoFeed());
    this.feed = null;
    this.lastKiteStatus = null;
    this.signals = new SignalEngine({ db: this.store });

    this.state = {
      sourceMode: 'STARTING',
      authStatus: this.kite.hasCredentials() ? 'CONFIGURED' : 'NO_CREDENTIALS',
      lastError: null,
      lastPollAt: null,
      nextPollAt: null,
      pollCount: 0,
      orderflowMeta: { open: false, asof: null, sources: [] },
      stocksBySymbol: new Map(),
      detailBySymbol: new Map(),
      flowBySymbol: {},
      obBySymbol: new Map(),
      topBull: [],
      topBear: [],
      allRanked: [],
      sectors: [],
    };

    this.broadcast = () => {};
    this.pollTimer = null;
    this.isPolling = false;
    this.tickTimer = null;
  }

  // ------------------------------------------------------------------ feed lifecycle

  clock() {
    return this.feed?.clock ? this.feed.clock() : this.now();
  }

  isLiveData() {
    return this.state.sourceMode === LIVE_MODE;
  }

  /**
   * Starts the market feed for `mode` ('kite' | 'demo'). When Kite cannot start (no / expired token,
   * network), the synthetic demo runs instead as DEMO_FALLBACK so the terminal still renders, and the
   * Kite status keeps the reason.
   */
  async startFeed(mode = this.marketMode) {
    this.stopFeed();
    const feed = this.feedFactory(mode === 'kite' ? 'kite' : 'demo', this);
    this.feed = feed;
    feed.on('ticks', () => this.onFeedTicks());
    feed.on('status', () => this.broadcastState());
    try {
      await feed.start(this.dryRun && feed.mode === 'demo' ? { autoAdvance: false } : undefined);
      if (feed.mode === 'kite') {
        this.state.sourceMode = LIVE_MODE;
        this.state.authStatus = 'AUTHENTICATED';
        this.state.lastError = null;
      } else {
        this.state.sourceMode = mode === 'demo-fallback' ? 'DEMO_FALLBACK' : 'DEMO';
        if (mode !== 'demo-fallback') this.state.lastError = null;
      }
    } catch (err) {
      if (feed.mode !== 'kite') throw err;
      this.lastKiteStatus = feed.getStatus();
      this.state.lastError = err.message;
      this.state.authStatus = err.tokenError ? 'AUTH_ERROR' : 'NETWORK_ERROR';
      console.warn(`Kite feed unavailable, running the synthetic demo instead: ${err.message}`);
      return this.startFeed('demo-fallback');
    }
    if (feed.mode === 'kite') this.lastKiteStatus = null;
    this.refreshFromFeed();
    return this.feed;
  }

  stopFeed() {
    if (!this.feed) return;
    if (this.feed.mode === 'kite') this.lastKiteStatus = this.feed.getStatus();
    this.feed.removeAllListeners();
    this.feed.stop();
    this.feed = null;
  }

  /** Rebuilds the stock + detail maps from the feed's market state. */
  refreshFromFeed() {
    if (!this.feed) return 0;
    const { stocks, details } = this.feed.state.snapshot();
    this.state.stocksBySymbol = new Map(stocks.map(s => [s.symbol, s]));
    this.state.detailBySymbol = details;
    return stocks.length;
  }

  /** Ticks arrive in bursts: re-rank at most once every ~900 ms. */
  onFeedTicks() {
    if (this.tickTimer) return;
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      if (!this.feed || this.isPolling) return;
      if (this.refreshFromFeed() > 0) {
        this.recomputeFromCurrentStocks();
        // live ticks re-rank about once a second; open pages are told (and reload the board) at most every 5 s
        // (user choice: 5 s live refresh; every ~1 s cost ~5.6 GB/month per browser on Render's bandwidth)
        const now = Date.now();
        if (now - (this.lastTickBroadcastAt || 0) >= 5000) {
          this.lastTickBroadcastAt = now;
          this.broadcast('tick', { ts: now, feed: this.feed.mode });
          this.broadcastState();
        }
      }
    }, 900);
    this.tickTimer.unref?.();
  }

  // ------------------------------------------------------------------ views

  enrichCardItem(stock, flow) {
    const obInfo =
      this.state.obBySymbol.get(stock.symbol) ||
      locateActionableOB(stock, this.state.detailBySymbol.get(stock.symbol), flow, { nowMs: this.clock() });
    this.state.obBySymbol.set(stock.symbol, obInfo);

    const detail = this.state.detailBySymbol.get(stock.symbol);
    const inferredBuildup =
      stock.buildup ||
      ((stock.chg_pct ?? 0) >= 0 && (stock.cvd ?? 0) >= 0
        ? 'LONG BUILD-UP'
        : (stock.chg_pct ?? 0) >= 0
        ? 'SHORT COVERING'
        : (stock.cvd ?? 0) < 0
        ? 'SHORT BUILD-UP'
        : 'LONG UNWINDING');

    return {
      symbol: stock.symbol,
      name: stock.name,
      sector: stock.sector || 'OTHERS',
      token: stock.token ?? null,
      ltp: stock.ltp,
      prev: stock.prev,
      chgPct: stock.chg_pct,
      vwap: stock.vwap,
      poc: stock.poc,
      val: stock.val,
      vah: stock.vah,
      buyPct: stock.buy_pct,
      buyPctSource: stock.buy_pct_src || null,
      bookBuyPct: stock.book_buy_pct ?? null,
      cvd: stock.cvd,
      tv: stock.tv ?? null,
      buildup: String(inferredBuildup).toUpperCase(),
      buildupSource: stock.buildup ? 'FUT_OI' : 'INFERRED',
      doi: stock.doi ?? null,
      imb: flow.imb,
      rupeeFlowCr: Number(flow.rupeeFlowCr.toFixed(2)),
      side: flow.side,
      agree: flow.agree,
      totalChecks: flow.n,
      score: flow.score,
      strengthScore: flow.strengthScore,
      rank: flow.rank,
      chgRank: flow.chgRank,
      tag: flow.tag,
      checks: flow.checks,
      primaryOB: obInfo.primaryOB,
      bestBullOB: obInfo.bestBullOB || null,
      bestBearOB: obInfo.bestBearOB || null,
      keyLevels: obInfo.keyLevels || {},
      levels: detail?.levels || stock.levels || [],
      profile: detail?.profile || null,
      referencePlan: obInfo.referencePlan,
      allOBs: obInfo.allOBs,
      summaryOB: stock.ob || null,
    };
  }

  getKiteStatus() {
    if (this.feed?.mode === 'kite') return { ...this.feed.getStatus(), active: true };
    const key = this.kite.apiKey;
    return {
      mode: 'kite',
      active: false,
      configured: Boolean(key),
      hasApiKey: Boolean(key),
      hasToken: Boolean(this.kite.accessToken),
      canLogin: this.kite.canLogin(),
      apiKeyPreview: key ? `${key.slice(0, 4)}…${key.slice(-2)}` : '',
      connected: false,
      wsConnected: false,
      tokenExpired: false,
      authFailed: false,
      phase: 'inactive',
      ...(this.lastKiteStatus
        ? {
            tokenExpired: this.lastKiteStatus.tokenExpired,
            authFailed: this.lastKiteStatus.authFailed,
            lastError: this.lastKiteStatus.lastError,
            phase: this.lastKiteStatus.phase,
          }
        : { lastError: null }),
    };
  }

  /**
   * Slim state for the SSE stream (sent up to about once a second). The browser only reads the feed
   * status and lastPollAt from it, then fetches the board via /api/ob/live/snapshot, so the full
   * ranked universe (~1 MB) stays out of the stream. /api/state still returns everything.
   */
  getStreamState() {
    return {
      sourceMode: this.state.sourceMode,
      marketMode: this.marketMode,
      authStatus: this.state.authStatus,
      kite: this.getKiteStatus(),
      feed: this.feed ? this.feed.getStatus() : null,
      lastError: this.state.lastError,
      lastPollAt: this.state.lastPollAt,
      nextPollAt: this.state.nextPollAt,
      pollCount: this.state.pollCount,
      market: getMarketStatus(),
      alertsPaused: this.state.alertsPaused || null,
      orderflowMeta: this.state.orderflowMeta,
    };
  }

  broadcastState() {
    this.broadcast('state', this.getStreamState());
  }

  getPublicState() {
    const market = getMarketStatus();
    return {
      sourceMode: this.state.sourceMode,
      marketMode: this.marketMode,
      authStatus: this.state.authStatus,
      hasCredentials: this.kite.hasCredentials(),
      kite: this.getKiteStatus(),
      feed: this.feed ? this.feed.getStatus() : null,
      lastError: this.state.lastError,
      lastPollAt: this.state.lastPollAt,
      nextPollAt: this.state.nextPollAt,
      pollCount: this.state.pollCount,
      market,
      alertsPaused: this.state.alertsPaused || null,
      orderflowMeta: this.state.orderflowMeta,
      topBull: this.state.topBull,
      topBear: this.state.topBear,
      universe: this.state.allRanked,
      sectors: this.state.sectors,
      alerts: this.store.listAlerts(50, true),
      config: this.config,
    };
  }

  async getOrderBlockFunnelSnapshot({ sector = 'ALL', side = 'ALL', sort = 'MAX_GAINS' } = {}) {
    const all = this.state.allRanked || [];
    const secStatsMap = new Map();
    for (const c of all) {
      const sec = String(c.sector || 'OTHERS').toUpperCase();
      if (!secStatsMap.has(sec)) {
        secStatsMap.set(sec, { sec, sumChg: 0, adv: 0, n: 0 });
      }
      const st = secStatsMap.get(sec);
      const chg = Number(c.chgPct || 0);
      st.sumChg += chg;
      if (chg > 0 || (chg === 0 && c.side !== 'BEAR')) st.adv += 1;
      st.n += 1;
    }

    const allSectors = [...secStatsMap.values()]
      .map(s => ({
        sec: s.sec,
        chg: Number((s.sumChg / Math.max(1, s.n)).toFixed(2)),
        adv: s.adv,
        n: s.n,
      }))
      .sort((a, b) => b.chg - a.chg);

    const normSector = String(sector || 'ALL').trim().toUpperCase();
    const sectorFiltered =
      normSector && normSector !== 'ALL'
        ? all.filter(c => String(c.sector || 'OTHERS').toUpperCase() === normSector)
        : all;

    // Setup Score (Clean Strength, OrderBlock-style): a stock's side is the way it has moved *today* (from the
    // close of the 09:15-09:20 candle, else the open), so a stock that gapped down and has climbed all day is a bull.
    // Max Gains keeps the split by % change from the previous close.
    const cleanState = this.feed?.state || null;
    const daySetup = sort === 'SETUP_SCORE';
    const rawBulls = [];
    const rawBears = [];
    for (const c of sectorFiltered) {
      const chg = Number(c.chgPct || 0);
      let isBull = chg > 0 || (chg === 0 && c.side !== 'BEAR');
      c.cleanBars = null; c.dayMovePct = null;
      if (daySetup && cleanState) {
        const bars5 = cleanState.bars(c.symbol, 5);
        const ltp = Number(c.ltp || 0);
        const ref = bars5.length >= 3 ? bars5[0].c : bars5.length ? bars5[0].o : 0;
        c.cleanBars = bars5;
        if (ref > 0 && ltp > 0) {
          c.dayMovePct = ((ltp - ref) / ref) * 100;
          if (c.dayMovePct !== 0) isBull = c.dayMovePct > 0;
        }
      }
      if (isBull) rawBulls.push(c);
      else rawBears.push(c);
    }

    const counts = {
      all: sectorFiltered.length,
      bull: rawBulls.length,
      bear: rawBears.length,
      universeTotal: all.length,
    };

    // Setup Score sort: attach each stock's Clean Strength (today's move vs its own 50-session daily range x how
    // clean today's 5-minute path is) before ranking; other sorts are untouched
    for (const list of [rawBulls, rawBears]) {
      const isBull = list === rawBulls;
      for (const c of list) {
        if (!daySetup) { c.cleanStrength = null; continue; }
        const st = cleanState ? cleanState.get(c.symbol) : null;
        c.cleanStrength = computeCleanStrength(c, isBull, {
          daily: st ? st.daily : null,
          bars5: c.cleanBars,
          movePct: c.dayMovePct,
        });
      }
    }

    rawBulls.sort((a, b) => compareOrderBlockCandidates(a, b, true, sort));
    rawBears.sort((a, b) => compareOrderBlockCandidates(a, b, false, sort));

    // Setup Score: a real percentile on one strength scale for the whole board (bulls +Clean Strength, bears -),
    // like OrderBlock's p99.8 for the strongest bull and p0.2 for the strongest bear; ties share the midpoint
    const pctOf = new Map();
    if (daySetup) {
      const signed = [];
      for (const c of rawBulls) signed.push([c, c.cleanStrength ? c.cleanStrength.score : 0]);
      for (const c of rawBears) signed.push([c, -(c.cleanStrength ? c.cleanStrength.score : 0)]);
      const vals = signed.map(x => x[1]).sort((a, b) => a - b), N = vals.length;
      const lowerBound = v => { let lo = 0, hi = N; while (lo < hi) { const m = (lo + hi) >> 1; if (vals[m] < v) lo = m + 1; else hi = m; } return lo; };
      const upperBound = v => { let lo = 0, hi = N; while (lo < hi) { const m = (lo + hi) >> 1; if (vals[m] <= v) lo = m + 1; else hi = m; } return lo; };
      for (const [c, v] of signed) {
        const below = lowerBound(v), same = upperBound(v) - below;
        pctOf.set(c, N ? (below + same / 2) / N : 0.5);
      }
    }

    const maxContendersPerSide = normSector !== 'ALL' ? Math.min(20, Math.max(3, rawBulls.length)) : 20;
    const maxBearContenders = normSector !== 'ALL' ? Math.min(20, Math.max(3, rawBears.length)) : 20;

    // 5-minute bars for the top contenders' volume-at-price tiles, built locally from the feed
    const chartSymbols = [
      ...rawBulls.slice(0, maxContendersPerSide).map(c => c.symbol),
      ...rawBears.slice(0, maxBearContenders).map(c => c.symbol),
    ];
    const marketState = this.feed?.state || null;
    const candleMap = new Map();
    if (marketState) {
      for (const sym of chartSymbols) {
        const bars = marketState.bars(sym, 5);
        if (bars.length > 0) candleMap.set(sym, bars);
      }
    }
    const clockMs = this.clock();

    let maxBars = 0;
    for (const bars of candleMap.values()) {
      if (Array.isArray(bars) && bars.length > maxBars) {
        maxBars = Math.min(75, bars.length);
      }
    }

    // OI label: price direction x OI direction. With Setup Score the price direction is today's move (from the
    // 09:20 reference), as OrderBlock does: a stock up on the day but falling since the open with OI rising is
    // SHORT BUILD-UP. The OI side is read from the feed's own label (OI up = a BUILD-UP label).
    const dayBuildup = (c, isBull) => {
      const base = c.buildup || (isBull ? 'LONG BUILD-UP' : 'SHORT BUILD-UP');
      if (!daySetup || c.dayMovePct === null || !c.buildup) return base;
      const oiUp = /BUILD-UP/.test(c.buildup), up = c.dayMovePct >= 0;
      return up ? (oiUp ? 'LONG BUILD-UP' : 'SHORT COVERING') : (oiUp ? 'SHORT BUILD-UP' : 'LONG UNWINDING');
    };

    const formatStock = (c, idx, total, isBull) => {
      const ltp = Number(c.ltp || 100);
      let chg = Number(c.chgPct || 0);
      // Max Gains splits by this sign, so it always agrees; with Setup Score the side is today's direction and the
      // real % from the previous close is shown as it is (a bull can be down on the day)
      if (!daySetup) {
        if (isBull && chg <= 0) chg = 0.08;
        if (!isBull && chg >= 0) chg = -0.08;
      }

      const prev = Number(c.prev || ltp / (1 + chg / 100));
      const cp = Number((ltp - prev).toFixed(2));
      const frac = total > 1 ? idx / (total - 1) : 0;
      const p = pctOf.has(c)
        ? Number(Math.min(0.999, Math.max(0.001, pctOf.get(c))).toFixed(4))
        : isBull
        ? Number((0.999 - frac * 0.495).toFixed(4))
        : Number((0.001 + frac * 0.495).toFixed(4));

      const w = Number(Math.max(0.55, Math.min(4.2, 0.7 + Math.abs(Number(c.rupeeFlowCr || 1)) / 22)).toFixed(3));
      const maxTop = isBull ? Math.min(20, maxContendersPerSide) : Math.min(20, maxBearContenders);
      const isTop = idx < maxTop;

      const dirFlow = getDirectionalFlowMetrics(c, isBull);
      const item = {
        s: c.symbol,
        n: c.name || c.symbol,
        et: c.token || null,
        sec: String(c.sector || 'OTHERS').toUpperCase(),
        g: isBull ? 'bull' : 'bear',
        c: Number(chg.toFixed(2)),
        cp,
        p,
        o: Number(prev.toFixed(2)),
        l: Number(ltp.toFixed(2)),
        top: isTop,
        fo: true,
        w,
        bu: dayBuildup(c, isBull),
        flowSide: c.side || (isBull ? 'BULL' : 'BEAR'),
        flowAgree: dirFlow.agreeInDir,
        flowTotal: dirFlow.total,
        flowCr: Number(c.rupeeFlowCr || 0),
        strengthScore: dirFlow.strengthInDir,
        // with the Setup Score sort, CONV blends Clean Strength (60%: 2x the normal day, cleanly, is full marks)
        // with the earlier setup points (40%: flow, momentum, order-block proximity)
        setupScore: c.cleanStrength
          ? Math.round(Math.min(100, (c.cleanStrength.score / 2) * 100) * 0.6 + computeSetupScore(c, isBull) * 0.4)
          : computeSetupScore(c, isBull),
        ...(c.cleanStrength ? { cs: c.cleanStrength, dm: c.dayMovePct === null ? null : Number(c.dayMovePct.toFixed(2)) } : {}),
        obStr: Number(
          (isBull ? c.bestBullOB?.str || c.primaryOB?.str : c.bestBearOB?.str || c.primaryOB?.str) || 1.5
        ),
      };

      if (isTop && candleMap.has(c.symbol)) {
        const quoteDate = this.state.stocksBySymbol.get(c.symbol)?.quoteDate || '';
        const realX = buildOrderBlockRealData(candleMap.get(c.symbol), {
          isBull,
          ltp,
          prevClose: prev,
          quoteDate,
        });
        if (realX) {
          item.x = realX;
          // aggressor (trade-side) volume by price for the tile's buy/sell split; absent until
          // the live feed has classified volume for this symbol today
          const ag = marketState?.aggressor?.profile?.(c.symbol, { bins: 48, now: clockMs });
          // its own key: x.a is the ATR (a number) and the page's funnel paths are built from it
          if (ag) item.x.ag = ag;
        }
      }

      return item;
    };

    const bullItems = rawBulls.map((c, i) => formatStock(c, i, rawBulls.length, true));
    const bearItems = rawBears.map((c, i) => formatStock(c, i, rawBears.length, false));
    const stocksOut = [...bullItems, ...bearItems];

    const activeSecNames = new Set(stocksOut.map(s => s.sec));
    const activeSectors = allSectors.filter(s => activeSecNames.has(s.sec));

    const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
    const hh = String(nowIst.getUTCHours()).padStart(2, '0');
    const mm = String(nowIst.getUTCMinutes()).padStart(2, '0');
    const ss = String(nowIst.getUTCSeconds()).padStart(2, '0');
    const elMinutes = maxBars > 0 ? Math.min(375, Math.max(5, maxBars * 5)) : 375;

    return {
      meta: {
        generated_at_ist: new Date().toISOString(),
        source: this.state.sourceMode,
        universe: {
          total_stocks: stocksOut.length,
          priced: stocksOut.length,
          bullish: bullItems.length,
          bearish: bearItems.length,
          mosaic_cells: stocksOut.filter(s => s.top).length,
          real_charts: candleMap.size,
        },
        status: 'live',
        clock: `${hh}:${mm}:${ss}`,
        el: elMinutes,
        open: '09:15',
        close: '15:30',
        filter: { sector: normSector, side: String(side || 'ALL').toUpperCase(), sort },
        counts,
        allSectors,
      },
      sectors: activeSectors.length ? activeSectors : allSectors,
      stocks: stocksOut,
    };
  }

  async getStockDetail(symbol) {
    const sym = String(symbol || '').toUpperCase();
    const stock = this.state.stocksBySymbol.get(sym);
    if (!stock) return null;
    const detail = this.state.detailBySymbol.get(sym) || this.feed?.state?.buildDetail(sym) || null;
    const flow = this.state.flowBySymbol[sym];
    const obInfo = locateActionableOB(stock, detail, flow, { nowMs: this.clock() });
    this.state.obBySymbol.set(sym, obInfo);

    return {
      symbol: sym,
      stock,
      detail,
      candleMin: detail?.candle_min || 3,
      candles: detail?.candles || [],
      profile: detail?.profile || null,
      levels: detail?.levels || stock.levels || [],
      depth: detail?.depth || stock.depth || null,
      flow,
      obInfo,
    };
  }

  // ------------------------------------------------------------------ poll cycle

  async runPollCycle({ manual = false } = {}) {
    if (this.isPolling) return { skipped: true };
    this.isPolling = true;

    try {
      if (!this.feed) await this.startFeed();

      if (this.feed.mode === 'kite') {
        try {
          await this.feed.refreshQuotes();
          this.state.authStatus = 'AUTHENTICATED';
          this.state.lastError = null;
        } catch (err) {
          // keep ranking what the ticker / history already delivered
          this.state.lastError = err.message;
          this.state.authStatus = err.tokenError ? 'AUTH_ERROR' : 'NETWORK_ERROR';
        }
      }

      this.refreshFromFeed();
      const stocks = [...this.state.stocksBySymbol.values()];
      const marketOpen = Boolean(getMarketStatus(new Date(this.now())).open);
      this.state.orderflowMeta = {
        open: this.feed.mode === 'demo' ? true : marketOpen,
        asof: Math.floor(Date.now() / 1000),
        sources: [this.feed.mode === 'kite' ? 'Zerodha Kite Connect' : 'Synthetic demo session'],
        totalStocks: stocks.length,
        manual: Boolean(manual),
      };

      const ranked = scoreAndRankUniverse(stocks, this.buildScoreOptions());
      this.state.flowBySymbol = ranked.bySymbol;
      this.state.sectors = ranked.sectors;

      this.state.obBySymbol.clear();
      const topCandidates = [];

      const topBullCards = ranked.topBull.map(({ stock, flow }) => {
        const card = this.enrichCardItem(stock, flow);
        topCandidates.push({ stock, flow, obInfo: this.state.obBySymbol.get(stock.symbol) });
        return card;
      });

      const topBearCards = ranked.topBear.map(({ stock, flow }) => {
        const card = this.enrichCardItem(stock, flow);
        topCandidates.push({ stock, flow, obInfo: this.state.obBySymbol.get(stock.symbol) });
        return card;
      });

      this.state.topBull = topBullCards;
      this.state.topBear = topBearCards;
      this.state.allRanked = ranked.rankedStocks.map(({ stock, flow }) => this.enrichCardItem(stock, flow));
      const intervalMs = Math.max(15, Number(this.config.pollIntervalSec || 60)) * 1000;
      this.state.lastPollAt = Date.now();
      this.state.nextPollAt = Date.now() + intervalMs;
      this.state.pollCount += 1;

      // Live alerts only while NSE is open. Polling may continue outside hours (pollAlways) to keep
      // the dashboard fresh, but pre-open, after-close, weekend and holiday data is stale: an alert
      // from it cannot be acted on, and it would also build confirmPolls streaks that fire the
      // moment the market opens. The demo is exempt so it works at any hour.
      const isLiveData = this.isLiveData();
      const alertsAllowed = !isLiveData || marketOpen;
      this.state.alertsPaused = alertsAllowed ? null : 'MARKET_CLOSED';

      // keep every live in-session poll's flow state for future flow + order-block backtests
      if (isLiveData && marketOpen) {
        try {
          this.recordFlowSnapshot(stocks);
        } catch (err) {
          this.state.lastSnapshotError = err.message;
        }
      }

      const pollInput = {
        candidates: topCandidates,
        bySymbol: this.state.flowBySymbol,
        stocksBySymbol: this.state.stocksBySymbol,
        obBySymbol: this.state.obBySymbol,
      };

      // demo only: pre-confirm the first poll so the alert list is not empty on start
      let warmupAlerts = [];
      if (alertsAllowed && !isLiveData && this.state.pollCount === 1 && this.store.listAlerts(5).length === 0) {
        warmupAlerts = this.signals.evaluatePoll(pollInput, this.config, Date.now() - 65000);
      }

      const newAlerts = alertsAllowed ? this.signals.evaluatePoll(pollInput, this.config, Date.now()) : [];

      const allTriggered = [...warmupAlerts, ...newAlerts];
      const savedAlerts = [];

      for (const alert of allTriggered) {
        alert.sector = alert.sector || this.state.stocksBySymbol.get(alert.symbol)?.sector || null;
        alert.sourceMode = this.state.sourceMode;
        const id = this.store.insertAlert(alert);
        const stored = { ...alert, id, reviewed: false };
        savedAlerts.push(stored);

        // Outcome tracking only for live data (demo data would pollute the edge stats) and only
        // while the market is open: an alert raised pre-open, after the close or on a holiday
        // has no tradable entry price.
        if (isLiveData && marketOpen) {
          const seed = createOutcomeSeed(id, alert, this.state.sourceMode);
          if (seed) this.store.insertOutcome(seed);
        }

        if (!this.dryRun) {
          this.broadcast('alert', stored);
        }
      }

      try {
        this.updateAlertOutcomes();
      } catch (err) {
        this.state.lastOutcomeError = err.message;
      }

      this.broadcastState();
      return {
        ok: true,
        sourceMode: this.state.sourceMode,
        alertsTriggered: savedAlerts.length,
        alerts: savedAlerts,
      };
    } finally {
      this.isPolling = false;
    }
  }

  recordFlowSnapshot(stocks = []) {
    const ts = this.now();
    const round = (v, d = 2) => (Number.isFinite(Number(v)) ? Number(Number(v).toFixed(d)) : null);
    const rows = [];
    for (const s of stocks) {
      const f = this.state.flowBySymbol?.[s.symbol];
      if (!f) continue;
      rows.push([
        s.symbol, round(s.ltp), round(s.chg_pct), round(s.vwap), round(s.buy_pct, 1),
        f.side || null, f.agree ?? null, f.n ?? null, f.strengthScore ?? null, round(f.rupeeFlowCr), round(f.imb, 1),
      ]);
    }
    if (!rows.length) return;
    const sessionDate = new Date(ts + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    this.store.insertFlowSnapshot(ts, sessionDate, rows);
  }

  updateConfig(partial) {
    const clean = {};
    if (partial.topN !== undefined) clean.topN = Math.max(1, Math.min(15, Number(partial.topN)));
    if (partial.pollIntervalSec !== undefined) {
      clean.pollIntervalSec = Math.max(15, Math.min(300, Number(partial.pollIntervalSec)));
    }
    if (partial.pollAlways !== undefined) clean.pollAlways = Boolean(partial.pollAlways);
    if (partial.minAgree !== undefined) clean.minAgree = Math.max(1, Math.min(5, Number(partial.minAgree)));
    if (partial.confirmPolls !== undefined) clean.confirmPolls = Math.max(1, Math.min(5, Number(partial.confirmPolls)));
    if (partial.obProximityPct !== undefined) clean.obProximityPct = Math.max(0.05, Math.min(5, Number(partial.obProximityPct)));
    if (partial.cooldownMinutes !== undefined) clean.cooldownMinutes = Math.max(1, Math.min(240, Number(partial.cooldownMinutes)));
    if (partial.minPrice !== undefined) clean.minPrice = Math.max(0, Number(partial.minPrice));
    if (Array.isArray(partial.sectors)) clean.sectors = partial.sectors.map(s => String(s).trim()).filter(Boolean);
    if (Array.isArray(partial.watchlist)) clean.watchlist = partial.watchlist.map(s => String(s).trim().toUpperCase()).filter(Boolean);
    if (Array.isArray(partial.ignoreSymbols)) clean.ignoreSymbols = partial.ignoreSymbols.map(s => String(s).trim().toUpperCase()).filter(Boolean);
    if (partial.soundOnInZone !== undefined) clean.soundOnInZone = Boolean(partial.soundOnInZone);
    if (partial.soundOnApproach !== undefined) clean.soundOnApproach = Boolean(partial.soundOnApproach);

    this.config = { ...this.config, ...clean };
    this.store.saveSettings(this.config);
    if (this.pollTimer && clean.pollIntervalSec !== undefined) {
      this.startPollLoop();
    }
    this.broadcastState();
    return this.config;
  }

  startPollLoop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    const intervalMs = Math.max(15, Number(this.config.pollIntervalSec || 60)) * 1000;
    this.state.nextPollAt = Date.now() + intervalMs;
    this.pollTimer = setInterval(async () => {
      const mkt = getMarketStatus();
      const pollAlways =
        this.config.pollAlways !== false ||
        String(process.env.POLL_ALWAYS || '').toLowerCase() === 'true';
      if (mkt.open || pollAlways || this.feed?.mode === 'demo') {
        await this.runPollCycle().catch(err => {
          this.state.lastError = err.message;
        });
      } else {
        this.state.nextPollAt = Date.now() + intervalMs;
      }
    }, intervalMs);
  }

  /**
   * Advances every still-TRACKING alert outcome with the latest candles + LTP.
   * Runs each poll; finalizes rows once their session has closed.
   */
  updateAlertOutcomes(nowMs = Date.now()) {
    const open = this.store.listTrackingOutcomes();
    if (!open.length) return 0;
    const isLiveData = this.isLiveData();
    const pollMs = Math.max(15, Number(this.config.pollIntervalSec || 60)) * 1000;
    let changed = 0;
    for (const row of open) {
      const detail = this.state.detailBySymbol.get(row.symbol);
      const stock = this.state.stocksBySymbol.get(row.symbol);
      const next = advanceOutcome(row, {
        candles: isLiveData ? detail?.candles : [],
        candleMin: detail?.candle_min || 3,
        ltp: isLiveData ? stock?.ltp : null,
        nowMs,
        lateToleranceMs: Math.max(150000, pollMs * 2.5),
      });
      if (JSON.stringify(next) !== JSON.stringify(row)) {
        this.store.updateOutcome(next);
        changed++;
      }
    }
    return changed;
  }

  getEdgeReport({ days = 30, includeDemo = false } = {}) {
    const d = Math.max(1, Math.min(365, Number(days) || 30));
    const rows = this.store.listOutcomeRows(Date.now() - d * 86400000, { includeDemo });
    return {
      days: d,
      generatedAt: Date.now(),
      ...buildEdgeReport(rows, { inSession: ms => Boolean(getMarketStatus(new Date(ms)).open) }),
      recent: rows.slice(0, 60),
    };
  }

  /**
   * Scoring options = terminal config + each stock's own volatility unit
   * (avg 3m candle range % over the trailing 14 candles) for VWAP normalization.
   */
  buildScoreOptions() {
    const volPctBySymbol = {};
    for (const [sym, detail] of this.state.detailBySymbol) {
      const v = trailingRangePct(detail?.candles, 14);
      if (v) volPctBySymbol[sym] = v;
    }
    return { ...this.config, volPctBySymbol };
  }

  recomputeFromCurrentStocks() {
    const stocks = [...this.state.stocksBySymbol.values()];
    if (stocks.length === 0) return;
    const ranked = scoreAndRankUniverse(stocks, this.buildScoreOptions());
    this.state.flowBySymbol = ranked.bySymbol;
    this.state.sectors = ranked.sectors;
    // order blocks are re-detected each poll; between polls ticks reuse them (as the original did)
    this.state.topBull = ranked.topBull.map(({ stock, flow }) => this.enrichCardItem(stock, flow));
    this.state.topBear = ranked.topBear.map(({ stock, flow }) => this.enrichCardItem(stock, flow));
    this.state.allRanked = ranked.rankedStocks.map(({ stock, flow }) => this.enrichCardItem(stock, flow));
    this.state.lastPollAt = Date.now();
  }

  // ------------------------------------------------------------------ Kite credentials

  _saveEnv(updates) {
    saveDotEnvKeyValues(updates, this.envFile, { updateProcessEnv: this.persistProcessEnv });
  }

  /**
   * Verifies and saves Kite credentials (.env), then switches the terminal to live Kite data.
   * apiKey may be omitted when one is already configured.
   */
  async saveKiteCredentials({ apiKey, accessToken, apiSecret } = {}, { verify = true } = {}) {
    const key = String(apiKey || '').trim() || this.kite.apiKey;
    const token = String(accessToken || '').trim();
    if (!key) throw httpError('Kite API key is required', 400);
    if (token.length < 8) throw httpError('Paste a valid Kite access token', 400);
    if (/\s/.test(key) || /\s/.test(token)) throw httpError('API key and access token cannot contain spaces', 400);

    let profile = null;
    if (verify) {
      const probe = new KiteClient({ apiKey: key, accessToken: token, apiSecret: '', fetchImpl: this.kite.fetch });
      try {
        profile = await probe.profile();
      } catch (err) {
        throw httpError(probe.redact(err.message), err.tokenError ? 401 : 502);
      }
    }

    const env = { KITE_API_KEY: key, KITE_ACCESS_TOKEN: token, MARKET_MODE: 'kite' };
    const secret = String(apiSecret || '').trim();
    if (secret) env.KITE_API_SECRET = secret;
    this._saveEnv(env);
    this.kite.setCredentials({ apiKey: key, accessToken: token, ...(secret ? { apiSecret: secret } : {}) });
    this.marketMode = 'kite';
    this.lastKiteStatus = null;
    this.state.authStatus = 'CONFIGURED';

    if (!this.dryRun) {
      await this.startFeed('kite');
      this.runPollCycle({ manual: true }).catch(() => {});
    }
    this.broadcastState();
    return {
      ok: true,
      user: profile ? { userId: profile.user_id || '', userName: profile.user_name || '' } : null,
      status: this.getKiteStatus(),
    };
  }

  /** Browser login redirect: exchanges request_token for today's access token. */
  async completeKiteLogin(requestToken) {
    const session = await this.kite.generateSession(requestToken);
    const out = await this.saveKiteCredentials({ accessToken: session.access_token }, { verify: false });
    return { ...out, user: { userId: session.user_id || '', userName: session.user_name || '' } };
  }

  async disconnectKite() {
    this._saveEnv({ KITE_ACCESS_TOKEN: '', MARKET_MODE: 'demo' });
    this.kite.setCredentials({ accessToken: '' });
    this.marketMode = 'demo';
    this.lastKiteStatus = null;
    this.state.authStatus = 'NO_CREDENTIALS';
    if (!this.dryRun) {
      await this.startFeed('demo');
      this.runPollCycle({ manual: true }).catch(() => {});
    }
    this.broadcastState();
    return this.getKiteStatus();
  }

  // ------------------------------------------------------------------ lifecycle

  async start() {
    if (this.dryRun) {
      await this.startFeed();
      if (this.feed.historyPromise) {
        console.log('Loading Kite history (about 1 request per symbol per day after the first run)…');
        await this.feed.historyPromise;
      }
      await this.runPollCycle();
      printDryRunSummary(this.state, this.store);
      this.stopFeed();
      this.store.close();
      return;
    }

    const { server, broadcast } = createDashboardServer(this);
    this.broadcast = broadcast;

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, resolve);
    });

    console.log(`Kite Flow Alerts running at ${this.dashboardUrl} (${this.marketMode} mode)`);
    if (this.host !== '127.0.0.1' && this.host !== 'localhost') {
      console.warn('Warning: the dashboard has no login. Only bind to a non-local address behind real authentication.');
    }

    await this.runPollCycle();
    this.startPollLoop();
  }

  stop() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
    clearTimeout(this.tickTimer);
    this.tickTimer = null;
    this.stopFeed();
  }
}

module.exports = { FlowService };
