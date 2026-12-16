/* ============================================================================================================
   TOP-8 CHARTS VIEW (user request). The All · Bullish · Bearish buttons in the top bar now switch views:
   All = the board; Bullish / Bearish = the top 8 of that side, each as a card
       rank · STOCK · % change · conviction ring
       sector · build-up · price · flow
       [the same 5-minute chart as the hover popup: candles, VWAP, order block, S1/Z/R1/R2]
   Order = the board's own (the selected SORT; Max Gains by default), bears down >10% stay out as events
   (as on the board), conviction = the top-3 ring's number. Redrawn whenever the board's data refreshes.
   ============================================================================================================ */
const OBTOP = (() => {
  const N = 8;
  let side = null, root = null, lastM = null, lastKey = '', timer = 0;

  function frame() {
    if (root) return root;
    root = document.createElement('section');
    root.id = 'obTop'; root.setAttribute('aria-label', 'Top 8 charts'); root.hidden = true;
    root.innerHTML = '<div class="tp-grid" role="list"></div>';
    document.body.appendChild(root);
    return root;
  }
  // sits exactly over the board: under the top bar, right of the side rail
  function place() {
    const bar = document.getElementById('obTopBar'), rail = document.getElementById('obSideRail');
    const top = bar ? Math.round(bar.getBoundingClientRect().bottom) : 36;
    const rr = rail && getComputedStyle(rail).display !== 'none' ? rail.getBoundingClientRect() : null;
    root.style.top = top + 'px';
    root.style.left = (rr && rr.width && !S.stacked ? Math.round(rr.right) : 0) + 'px';
  }

  function list() {
    const d = OBF_FEED && OBF_FEED.data;
    if (!d || !Array.isArray(d.stocks) || !M) return [];
    const g = side === 'bear' ? 'bear' : 'bull';
    return d.stocks
      .filter(x => x.g === g && !(g === 'bear' && Math.abs(x.c) > 10))
      .slice(0, N)
      .map((x, i) => ({ rank: i + 1, raw: x, s: M.bySym && M.bySym[x.s] }))
      .filter(r => r.s);
  }

  function head(r) {
    const s = r.s, x = r.raw, cv = Math.round(Math.max(0, Math.min(100, Number(s.conv) || 0)));
    const sub = [`<span>${esc(x.sec || s.sec || '')}</span>`];
    if (x.bu) sub.push(`<span class="bu">${esc(x.bu)}</span>`);
    sub.push(`<span class="px">₹${inr(x.l)}</span>`);
    if (x.flowTotal) sub.push(`<span>flow ${x.flowAgree}/${x.flowTotal}</span>`);
    return `<div class="tp-hd"><span class="tp-rk">${String(r.rank).padStart(2, '0')}</span>` +
      `<span class="tp-tk" style="font-size:${tkSize(x.s)}px" title="${esc(x.s)}">${esc(x.s)}</span><span class="tp-pc">${pctStr(x.c)}</span>` +
      `<span class="tp-cv${cv >= 70 ? ' hi' : ''}" style="--v:${cv}" aria-label="Conviction ${cv} of 100"><b>${cv}</b><small>CONV</small></span></div>` +
      `<div class="tp-sub">${sub.join('')}</div>`;
  }
  // longer names get a smaller font so they fit beside the % and the ring (BRITANNIA, ATHERENERG…)
  const tkSize = t => { const n = String(t).length; return n <= 7 ? 22 : n === 8 ? 20 : n === 9 ? 18.5 : n === 10 ? 17 : 15.5; };
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function render(force) {
    if (!side || !root) return;
    place();
    const rows = list(), grid = root.querySelector('.tp-grid');
    const W = window.innerWidth, key = side + '|' + W + 'x' + window.innerHeight + '|' + document.documentElement.dataset.theme;
    if (!force && M === lastM && key === lastKey) return;
    lastM = M; lastKey = key;
    grid.innerHTML = '';
    if (!rows.length) {
      grid.innerHTML = `<div class="tp-empty">No ${side === 'bear' ? 'bearish' : 'bullish'} stocks on the board right now.</div>`;
      return;
    }
    rows.forEach((r, i) => {
      const c = document.createElement('article');
      c.className = `tp-card ${side}`; c.setAttribute('role', 'listitem'); c.style.animationDelay = (i * 35) + 'ms';
      c.style.setProperty('--sc', SC[r.s.side]); c.style.setProperty('--hi', SCHI[r.s.side]);
      c.innerHTML = head(r) + '<div class="tp-ch"></div>';
      grid.appendChild(c);
    });
    // charts after layout, at the cards' real size
    requestAnimationFrame(() => {
      const cards = grid.querySelectorAll('.tp-card');
      rows.forEach((r, i) => {
        const box = cards[i] && cards[i].querySelector('.tp-ch'); if (!box) return;
        const w = Math.floor(box.clientWidth), h = Math.floor(box.clientHeight);
        if (w < 120 || h < 80) return;
        if (!r.s.L || r.s.event) { box.innerHTML = '<div class="tp-wait">Waiting for the first 5-minute candles</div>'; return; }
        chart(box, r.s, w, h);
      });
    });
  }

  // compact price tags (user request: R1 / R2 / Z / S1 small, more room for the candles). The shared chip spec
  // scales tags up by the board's zoom, which is wrong for this unscaled overlay, so the size is set here from the
  // card width instead, and the empty strip after the last candle is kept narrow.
  function chart(parent, s, w, h) {
    const box = el('div', 'ichart', parent);
    css(box, { width: w, height: h });
    box.style.setProperty('--sc', SC[s.side]); box.style.setProperty('--hi', SCHI[s.side]); box.style.setProperty('--hot', SCHOT[s.side]);
    const L = s.L, fs = Math.max(8.5, Math.min(9.5, w / 36)), pfs = Math.max(6.5, Math.round(fs * 0.76 * 10) / 10);
    const ch = Math.min(Math.ceil(fs + 2), Math.floor((h - 5) / 4)), pw = Math.ceil(pfs * 1.35);
    const mx = Math.max(...[L.T2, L.T1, L.E, L.SL].map(p => inr(p).length));
    const chip = { fs: Math.min(fs, ch - 3), pfs, pw, h: ch, w: Math.ceil(6 + pw + 2 + mx * 0.6 * fs * 0.98) };
    buildChart(box, s, w, h, { x: 0, y: 0, vp: false, gutW: chip.w, projW: 2, chip, compact: true, fit: true,
      k: Math.min(2, window.devicePixelRatio || 1), T: 1, padT: 2, padB: 13, timeAxis: true, vwapTag: false, legend: '', stack: true, mids: true });
  }

  function show(next) {
    frame();
    side = next;
    document.body.classList.toggle('ob-top-on', !!side);
    root.hidden = !side;
    if (side) { root.dataset.side = side; render(true); }
  }

  // redraw when the board's data refreshes (M is rebuilt) or the window changes. Each hook is guarded: the
  // bundle also loads in the tests' minimal DOM and in peek mode, where some of these do not exist.
  if (typeof setInterval === 'function') timer = setInterval(() => { if (side && M !== lastM) render(false); }, 700);
  let rz = 0;
  if (typeof window.addEventListener === 'function') window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => side && render(true), 160); });
  if (typeof MutationObserver === 'function') new MutationObserver(() => side && render(true)).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  if (typeof window.addEventListener === 'function') window.addEventListener('keydown', e => { if (e.key === 'Escape' && side && !document.querySelector('#inspector.on')) { const all = document.querySelector('.obc-pill[data-side="ALL"]'); if (all) all.click(); } });

  return { show, render, get side() { return side; } };
})();
window.OBTOP = OBTOP;
