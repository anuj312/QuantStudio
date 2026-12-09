(function () {
  'use strict';

  const linkError = (el, shown) => {
    const errorId = el.dataset?.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter(id => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };

  // Single polite live-region announcer for field errors (validate-input-after-interaction)
  const announcer = document.createElement('div');
  announcer.setAttribute('aria-live', 'polite');
  announcer.classList.add('visually-hidden');
  document.body.append(announcer);
  let announceTimer;
  let announcedField;

  const spokenText = node => {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"]').forEach(n => n.remove());
    copy
      .querySelectorAll('[role="img"][aria-label]')
      .forEach(n => n.replaceWith(`${n.getAttribute('aria-label')}: `));
    return copy.textContent.replace(/\s+/g, ' ').trim();
  };

  const announceError = el => {
    const errEl = el.dataset?.error ? document.getElementById(el.dataset.error) : null;
    if (!errEl) return;
    const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : '';
    clearTimeout(announceTimer);
    announcer.textContent = '';
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = label + spokenText(errEl);
    }, 500);
  };

  const supportsUserInvalid = CSS.supports('selector(:user-invalid)');
  const supportsHas = CSS.supports('selector(:has(a))');
  const dirtyState = new WeakMap();
  const flagged = new WeakSet();
  const announced = new WeakSet();

  const updateFallbackClasses = (input, isInvalid) => {
    if (!supportsUserInvalid) {
      input.classList.toggle('user-invalid-fallback', isInvalid);
      input.classList.toggle('user-valid-fallback', !isInvalid);
    }
    if (!supportsHas) {
      for (const selector of ['.field', '.card-section']) {
        const container = input.closest(selector);
        if (container) {
          const anyErr = container.querySelector(':is(:user-invalid, .user-invalid-fallback)');
          container.classList.toggle('has-error-fallback', Boolean(anyErr));
        }
      }
    }
  };

  const syncAria = (el, announce = false, forceInvalid = false) => {
    if (!el.matches?.('input, select, textarea')) return;
    const isInvalid =
      forceInvalid ||
      (supportsUserInvalid ? el.matches(':user-invalid') : el.classList.contains('user-invalid-fallback'));
    if (isInvalid) {
      if (announce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        announcer.textContent = '';
      }
    }
  };

  const initValidation = () => {
    document.querySelectorAll('input, select, textarea').forEach(el => {
      el.setAttribute('aria-invalid', 'false');
    });

    if (!supportsUserInvalid) {
      const handleFallback = event => {
        const input = event.target;
        if (!input?.checkValidity) return;
        if (event.type === 'invalid') {
          dirtyState.set(input, { hasInteracted: true, hasBlurred: true });
          updateFallbackClasses(input, !input.validity.valid);
          return;
        }
        const state = dirtyState.get(input) || { hasInteracted: false, hasBlurred: false };
        if (event.type === 'input' || event.type === 'change') {
          state.hasInteracted = true;
          dirtyState.set(input, state);
          if (state.hasBlurred) updateFallbackClasses(input, !input.validity.valid);
        } else if (event.type === 'blur') {
          state.hasBlurred = true;
          dirtyState.set(input, state);
          if (state.hasInteracted) updateFallbackClasses(input, !input.validity.valid);
        }
      };
      document.addEventListener('blur', handleFallback, true);
      document.addEventListener('input', handleFallback);
      document.addEventListener('change', handleFallback);
      document.addEventListener('invalid', handleFallback, true);
    }

    document.addEventListener('blur', e => syncAria(e.target, true), true);
    document.addEventListener('input', e => {
      if (e.target.hasAttribute?.('aria-invalid')) syncAria(e.target, false);
    });
    document.addEventListener('change', e => syncAria(e.target, true), true);
    document.addEventListener(
      'invalid',
      e => {
        announced.add(e.target);
        syncAria(e.target, false, true);
      },
      true
    );
  };

  let kiteKeySaved = false;

  const setFormStatus = (el, text, kind = '') => {
    if (!el) return;
    el.className = 'form-status' + (kind ? ` ${kind}` : '');
    el.textContent = text;
  };

  const validateFormOrFocus = form => {
    if (form.checkValidity()) return true;
    const firstInvalid = form.querySelector(':invalid');
    if (firstInvalid) {
      updateFallbackClasses(firstInvalid, true);
      syncAria(firstInvalid, false, true);
      firstInvalid.focus();
    }
    return false;
  };

  const bindSecretToggle = (btnId, inputId, label) => {
    const btn = document.getElementById(btnId);
    const input = document.getElementById(inputId);
    if (!btn || !input) return null;
    const setVisible = visible => {
      input.type = visible ? 'text' : 'password';
      btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
      btn.setAttribute('aria-label', visible ? `Hide ${label}` : `Show ${label}`);
      btn.textContent = visible ? 'Hide' : 'Show';
    };
    btn.addEventListener('click', () => setVisible(input.type !== 'text'));
    return { input, reset: () => setVisible(false) };
  };

  const formatIstTimestamp = ms => {
    if (!ms) return '';
    try {
      return new Date(ms).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  };

  const renderKiteStatus = (k, st = {}) => {
    const section = document.getElementById('kiteSection');
    const badge = document.getElementById('kiteStatusBadge');
    const metaEl = document.getElementById('kiteMeta');
    const keyInput = document.getElementById('kiteApiKey');
    const tokenInput = document.getElementById('kiteAccessToken');
    const reqStar = document.getElementById('kiteTokenReqStar');
    const loginBtn = document.getElementById('kiteLoginBtn');
    const loginPill = document.getElementById('kiteLoginPill');
    const disBtn = document.getElementById('kiteDisconnectBtn');
    const redirEl = document.getElementById('kiteRedirectCode');

    const live = st.sourceMode === 'KITE_LIVE';
    const connected = Boolean(k.active && k.connected && !k.tokenExpired);

    if (redirEl && typeof location !== 'undefined' && location.origin) {
      redirEl.textContent = location.origin + '/api/kite/callback';
    }
    if (keyInput) {
      keyInput.placeholder = k.hasApiKey
        ? 'Saved (' + (k.apiKeyPreview || 'on server') + ') - leave blank to keep'
        : 'Paste Kite API key';
      keyInput.required = !k.hasApiKey;
    }
    if (tokenInput) {
      tokenInput.placeholder = connected
        ? 'Active token saved (paste a new one to replace)'
        : "Paste today's access token";
      tokenInput.required = !connected;
    }
    if (reqStar) reqStar.hidden = connected;
    if (loginBtn) loginBtn.hidden = !k.canLogin;
    if (loginPill) {
      loginPill.className = 'summary-pill' + (k.canLogin ? ' ok' : '');
      loginPill.textContent = k.canLogin ? 'Secret saved' : 'Not set';
    }
    if (section) section.classList.toggle('is-connected', connected);

    if (badge) {
      let cls = 'status-pill';
      let text = 'Not connected · demo data';
      if (connected) {
        cls += ' ok';
        const who = k.user && (k.user.userName || k.user.userId) ? ' · ' + (k.user.userName || k.user.userId) : '';
        const hist = k.history && k.history.total && k.history.loaded < k.history.total
          ? ' · history ' + k.history.loaded + '/' + k.history.total
          : '';
        text = 'Connected' + who + (k.wsConnected ? ' · Ticker live' : '') + hist;
      } else if (k.tokenExpired) {
        cls += ' err';
        text = 'Token expired or rejected · paste today\'s token';
      } else if (k.hasApiKey && !k.hasToken) {
        cls += ' warn';
        text = 'API key saved · token needed';
      } else if (k.hasToken && !live) {
        cls += ' warn';
        text = 'Token saved · MARKET_MODE is demo';
      }
      badge.className = cls;
      badge.textContent = text;
    }

    if (metaEl) {
      let text = "Paste today's access token. Kite access tokens expire every morning (around 06:00 IST).";
      let isErr = false;
      if (connected) {
        const missing = Array.isArray(k.missing) && k.missing.length
          ? ' Not on NSE: ' + k.missing.join(', ') + '.'
          : '';
        text = 'Live Kite data for ' + (k.instrumentsMapped || 0) + ' stocks (' + (k.futuresMapped || 0) +
          ' with futures OI).' + missing;
      } else if (k.tokenExpired || k.lastError) {
        isErr = true;
        text = 'Kite is not connected: ' + (k.lastError || 'token rejected') + ' The board shows demo data until a valid token is saved.';
      }
      metaEl.className = 'help-text' + (isErr ? ' is-err' : '');
      metaEl.textContent = text;
    }

    if (disBtn) disBtn.hidden = !(k.hasToken || connected);
  };

  const refreshState = async () => {
    try {
      const res = await fetch('/api/state?lite=1', { cache: 'no-store' });
      if (!res.ok) return;
      const st = await res.json();
      const k = st.kite || {};
      kiteKeySaved = Boolean(k.hasApiKey);
      renderKiteStatus(k, st);

      const cfg = st.config || {};
      const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.value = val;
      };
      setVal('cfgPollInterval', cfg.pollIntervalSec ?? 60);
      setVal('cfgTopN', cfg.topN ?? 5);
      setVal('cfgMinAgree', cfg.minAgree ?? 4);
      setVal('cfgObProx', cfg.obProximityPct ?? 0.5);
      setVal('cfgConfirmPolls', cfg.confirmPolls ?? 2);
      setVal('cfgMinPrice', cfg.minPrice ?? 0);
      setVal('cfgWatchlist', (cfg.watchlist || []).join(', '));
      setVal('cfgIgnore', (cfg.ignoreSymbols || []).join(', '));
    } catch {
      // Ignore transient load error
    }
  };

  initValidation();
  refreshState();

  const initMarketStatus = () => {
    const pill = document.getElementById('settingsMarketPill');
    if (!pill) return;
    const render = () => {
      if (!window.NSEMarketHours?.getMarketStatus) return;
      const ms = window.NSEMarketHours.getMarketStatus(new Date());
      pill.className = 'market-status-pill ' + (ms.open ? 'is-open' : 'is-closed');
      pill.textContent = `NSE ${ms.shortText}`;
      pill.title = ms.detailText;
      pill.setAttribute('aria-label', ms.detailText);
    };
    render();
    if (typeof setInterval === 'function') setInterval(render, 1000);
  };
  initMarketStatus();

  const initFxControls = () => {
    const toggleBtn = document.getElementById('fxToggleBtn');
    const toggleLabel = document.getElementById('fxToggleLabel');
    const badge = document.getElementById('fxStatusBadge');
    const msgEl = document.getElementById('fxStatusMsg');
    if (!toggleBtn) return;

    const readPaused = () => {
      try {
        return localStorage.getItem('ob_fx_paused') === '1';
      } catch {
        return false;
      }
    };

    const syncFxUi = (paused, announce = false) => {
      const playing = !paused;
      toggleBtn.setAttribute('aria-checked', String(playing));
      toggleBtn.setAttribute('aria-label', playing ? 'Play FX enabled. Click to Pause FX' : 'Pause FX enabled. Click to Play FX');
      toggleBtn.classList.toggle('is-on', playing);
      toggleBtn.classList.toggle('is-paused', paused);
      if (toggleLabel) toggleLabel.textContent = playing ? 'Play FX' : 'Pause FX';
      if (badge) {
        badge.className = 'status-pill ' + (paused ? 'warn' : 'ok');
        badge.textContent = paused ? 'FX Paused' : 'FX Playing';
      }
      if (announce) {
        setFormStatus(
          msgEl,
          paused
            ? 'Ambient FX paused. Order Block stage saves CPU & GPU until resumed.'
            : 'Ambient FX enabled on Order Block stage.',
          'ok'
        );
      }
    };

    const setFxPaused = paused => {
      try {
        localStorage.setItem('ob_fx_paused', paused ? '1' : '0');
      } catch {
        // Ignore storage restrictions
      }
      syncFxUi(Boolean(paused), true);
    };

    syncFxUi(readPaused(), false);
    toggleBtn.addEventListener('click', () => setFxPaused(!readPaused()));
    window.addEventListener?.('storage', e => {
      if (e && e.key === 'ob_fx_paused') syncFxUi(e.newValue === '1', false);
    });
  };
  initFxControls();

  const copyBtn = document.getElementById('copyRedirectBtn');
  const kiteStatus = document.getElementById('kiteStatusMsg');
  if (copyBtn) {
    copyBtn.addEventListener('click', () => {
      const txt = document.getElementById('kiteRedirectCode')?.textContent || '';
      navigator.clipboard?.writeText(txt).catch(() => {});
      copyBtn.textContent = 'Copied!';
      setFormStatus(kiteStatus, 'Redirect URL copied to clipboard.', 'ok');
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1500);
    });
  }

  const tokenToggle = bindSecretToggle('toggleKiteTokenBtn', 'kiteAccessToken', 'Access Token');
  const tokenInput = tokenToggle?.input || document.getElementById('kiteAccessToken');
  const keyInput = document.getElementById('kiteApiKey');
  const tokenForm = document.getElementById('kiteTokenForm');
  const saveBtn = document.getElementById('kiteSaveBtn');

  const resetTokenControl = stillConnected => {
    if (!tokenForm || !tokenInput) return;
    tokenInput.required = !stillConnected;
    tokenForm.reset();
    tokenToggle?.reset();
    for (const el of [tokenInput, keyInput]) {
      if (!el) continue;
      dirtyState.delete(el);
      updateFallbackClasses(el, false);
      syncAria(el, false);
    }
  };

  if (tokenForm && tokenInput) {
    tokenForm.addEventListener('submit', async e => {
      e.preventDefault();
      tokenInput.required = true;
      if (keyInput) keyInput.required = !kiteKeySaved;
      if (!validateFormOrFocus(tokenForm)) return;

      if (saveBtn) saveBtn.disabled = true;
      setFormStatus(kiteStatus, 'Verifying with Kite…');
      try {
        const res = await fetch('/api/kite/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            apiKey: keyInput?.value.trim() || undefined,
            accessToken: tokenInput.value.trim(),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          setFormStatus(kiteStatus, data.error || 'Kite verification failed.', 'err');
          return;
        }
        resetTokenControl(true);
        const who = data.user && (data.user.userName || data.user.userId);
        setFormStatus(
          kiteStatus,
          'Kite token verified' + (who ? ' for ' + who : '') + ' and saved. Live quotes, ticker and history are starting.',
          'ok'
        );
        refreshState();
      } catch {
        setFormStatus(kiteStatus, 'Network error contacting the Kite verification endpoint.', 'err');
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  }

  const disBtn = document.getElementById('kiteDisconnectBtn');
  if (disBtn) {
    disBtn.addEventListener('click', async () => {
      await fetch('/api/kite/disconnect', { method: 'POST' });
      resetTokenControl(false);
      setFormStatus(kiteStatus, 'Kite access token cleared. The board is back on demo data.', 'ok');
      refreshState();
    });
  }

  if (typeof setInterval === 'function') setInterval(refreshState, 15000);

  const rulesForm = document.getElementById('rulesForm');
  const rulesStatus = document.getElementById('rulesStatusMsg');
  const saveRulesBtn = document.getElementById('saveRulesBtn');
  if (rulesForm) {
    rulesForm.addEventListener('submit', async e => {
      e.preventDefault();
      if (!validateFormOrFocus(rulesForm)) return;

      const splitList = str =>
        String(str || '')
          .split(',')
          .map(s => s.trim().toUpperCase())
          .filter(Boolean);

      const payload = {
        pollIntervalSec: Number(document.getElementById('cfgPollInterval')?.value || 60),
        topN: Number(document.getElementById('cfgTopN')?.value || 5),
        minAgree: Number(document.getElementById('cfgMinAgree')?.value || 4),
        obProximityPct: Number(document.getElementById('cfgObProx')?.value || 0.5),
        confirmPolls: Number(document.getElementById('cfgConfirmPolls')?.value || 2),
        minPrice: Number(document.getElementById('cfgMinPrice')?.value || 0),
        watchlist: splitList(document.getElementById('cfgWatchlist')?.value),
        ignoreSymbols: splitList(document.getElementById('cfgIgnore')?.value),
      };

      if (saveRulesBtn) saveRulesBtn.disabled = true;
      setFormStatus(rulesStatus, 'Saving rules & refreshing live snapshot…');
      try {
        await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        await fetch('/api/poll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        setFormStatus(rulesStatus, 'Rules saved and live feed refreshed.', 'ok');
      } catch {
        setFormStatus(rulesStatus, 'Failed to save rules. Please try again.', 'err');
      } finally {
        if (saveRulesBtn) saveRulesBtn.disabled = false;
      }
    });
  }
})();
