/* OrderBlock 5-Stage Visual Funnel Live Feed (Unlocked, Real-Time 218 NSE F&O) */
(function () {
  "use strict";
  var feed = window.OBF_FEED = {
    data: null,
    etag: "",
    onUpdate: null,
    onStatus: null,
    status: { state: "LIVE", mode: "rest" },
    filter: { sector: "ALL", side: "ALL", sort: "MAX_GAINS" }
  };
  var LG = window.OBF_LOGOS = { v: "", m: {} };
  var PEEK = window.OB_PEEK = /[?&]peek=1(?:&|$)/.test(location.search);
  window.OB_LOCKED = 0;
  var ready;
  feed.ready = new Promise(function (r) { ready = r; });

  feed.chart = function () { return Promise.resolve(null); };

  var busy = false;
  function load(opts) {
    if (opts) {
      if (opts.sector !== undefined) feed.filter.sector = opts.sector;
      if (opts.side !== undefined) feed.filter.side = opts.side;
      if (opts.sort !== undefined) feed.filter.sort = opts.sort;
    }
    if (busy && !opts) return Promise.resolve();
    busy = true;
    var qs = "?sector=" + encodeURIComponent(feed.filter.sector) +
             "&side=" + encodeURIComponent(feed.filter.side) +
             "&sort=" + encodeURIComponent(feed.filter.sort);
    return fetch("/api/ob/live/snapshot" + qs, { credentials: "same-origin" })
      .then(function (res) {
        if (!res.ok) throw new Error("feed " + res.status);
        return res.json();
      })
      .then(function (d) {
        feed.at = Date.now();
        if (!d || !d.stocks || !d.stocks.length) return;
        if (!feed.data) {
          feed.data = d;
          ready();
        } else if (feed.onUpdate) {
          feed.data = d;
          feed.onUpdate(d);
        }
      })
      .catch(function (err) { console.warn("OBF_FEED load error:", err); })
      .then(function () { busy = false; });
  }

  feed.load = load;
  load();

  /* History loading progress in the top bar: the server loads each stock's candles from Kite after a start
     (about 1.5 min on a restart, 4-5 min on the first start of a day). The SSE state carries
     feed.history = { loaded, total, failed, failedSymbols, cached, startedAt, doneAt }. */
  var HP = { shown: false, wasLoading: false, hideT: 0, samples: [] };
  function fmtEta(sec) {
    if (!(sec > 0) || !isFinite(sec)) return "";
    if (sec < 60) return "~" + Math.max(1, Math.round(sec)) + "s left";
    var m = Math.floor(sec / 60), r = Math.round(sec % 60);
    return "~" + m + "m " + (r < 10 ? "0" : "") + r + "s left";
  }
  feed.setHistory = function (h, phase) {
    var pill = document.getElementById("obHistPill"), line = document.getElementById("obHistLine");
    if (!pill || !line) return;
    var total = h && h.total || 0, loaded = h && h.loaded || 0, failed = h && h.failed || 0, done = loaded + failed;
    var preparing = phase === "connecting" || (phase === "loading" && !total);
    var loading = preparing || (total > 0 && done < total && phase !== "error" && phase !== "stopped");
    var fill = document.getElementById("obHistFill"), num = document.getElementById("obHistNum");
    var eta = document.getElementById("obHistEta"), lbl = document.getElementById("obHistLbl");
    var pct = total ? Math.min(100, done / total * 100) : 0;
    if (loading) {
      clearTimeout(HP.hideT); HP.wasLoading = true; HP.shown = true;
      pill.hidden = false; pill.className = "ob-hist-pill is-loading" + (failed ? " has-fail" : "");
      lbl.textContent = preparing ? "Connecting" : "Loading history";
      num.textContent = preparing ? "…" : loaded + "/" + total;
      // rate over the last ~30 s of samples
      var now = Date.now(); HP.samples.push([now, done]);
      while (HP.samples.length > 2 && now - HP.samples[0][0] > 30000) HP.samples.shift();
      var s0 = HP.samples[0], rate = s0 && now > s0[0] ? (done - s0[1]) / ((now - s0[0]) / 1000) : 0;
      eta.textContent = (failed ? failed + " failed · " : "") + (rate > 0 ? fmtEta((total - done) / rate) : "");
      pill.title = preparing ? "Connecting to Kite and mapping instruments"
        : "Loading candles from Kite for every stock (NIFTY 50 first). Charts show real data as each stock loads." +
          (h.cached ? "\nDaily candles for " + h.cached + " stocks come from today's cache." : "") +
          (failed ? "\nFailed: " + (h.failedSymbols || []).join(", ") : "");
      fill.style.width = pct + "%"; line.className = "ob-hist-line on"; line.firstChild.style.width = pct + "%";
    } else if (HP.wasLoading && total > 0) {
      // finished: show the result briefly, then fade the pill and the line out
      HP.wasLoading = false; HP.samples = [];
      pill.className = "ob-hist-pill is-done" + (failed ? " has-fail" : "");
      lbl.textContent = "History loaded";
      num.textContent = loaded + "/" + total;
      var took = h.startedAt && h.doneAt ? Math.round((h.doneAt - h.startedAt) / 1000) : 0;
      eta.textContent = failed ? failed + " failed" : took ? "in " + (took >= 60 ? Math.floor(took / 60) + "m " + (took % 60) + "s" : took + "s") : "";
      pill.title = failed ? "Failed (charts for these stay simulated until the next restart): " + (h.failedSymbols || []).join(", ") : "Every stock's candles are loaded.";
      fill.style.width = "100%"; line.firstChild.style.width = "100%"; line.className = "ob-hist-line on done";
      clearTimeout(HP.hideT);
      HP.hideT = setTimeout(function () {
        pill.classList.add("is-out"); line.className = "ob-hist-line";
        setTimeout(function () { if (!HP.wasLoading) { pill.hidden = true; pill.classList.remove("is-out"); HP.shown = false; } }, 450);
      }, failed ? 12000 : 6000);
    } else if (!HP.shown) {
      pill.hidden = true; line.className = "ob-hist-line";
    }
  };

  // Real-time SSE subscription to local server poll cycle & Kite connection state
  if (!PEEK && typeof EventSource !== "undefined") {
    try {
      var es = new EventSource("/api/events");
      var lastPoll = 0;
      var lastReloadAt = 0;
      var staleWhileHidden = false;
      es.addEventListener("state", function (ev) {
        try {
          var st = JSON.parse(ev.data);
          if (st && st.feed && typeof feed.setHistory === "function") feed.setHistory(st.feed.history, st.feed.phase);
          if (st && (st.kite || st.sourceMode)) {
            var k = st.kite || {};
            var demo = String(st.sourceMode || "").indexOf("DEMO") === 0;
            feed.status = {
              state: k.tokenExpired ? "EXPIRED" : demo ? "DEMO" : k.wsConnected ? "WS LIVE" : "LIVE",
              mode: !demo && k.wsConnected ? "ws" : "rest",
              tokenExpired: Boolean(k.tokenExpired),
            };
            if (typeof feed.onStatus === "function") feed.onStatus(feed.status);
          }
          if (st && st.lastPollAt && st.lastPollAt !== lastPoll) {
            var now = Date.now();
            if (lastPoll !== 0 && now - lastReloadAt >= 2500) {
              if (typeof document !== "undefined" && document.hidden) {
                staleWhileHidden = true;
              } else {
                lastReloadAt = now;
                load();
              }
            }
            lastPoll = st.lastPollAt;
          }
        } catch (e) {}
      });
      if (typeof document !== "undefined" && document.addEventListener) {
        document.addEventListener("visibilitychange", function () {
          if (!document.hidden && staleWhileHidden) {
            staleWhileHidden = false;
            lastReloadAt = Date.now();
            load();
          }
        });
      }
    } catch (e) {}
  }
  if (!PEEK) setInterval(function () {
    if (typeof document !== "undefined" && document.hidden) return;
    load();
  }, 60000);
})();
