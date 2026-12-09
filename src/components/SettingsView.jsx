'use client';

import React from 'react';
import Script from 'next/script';

export default function SettingsView() {
  return (
    <div className="has-ob-rail settings-page">
      <link rel="stylesheet" href="/vendor/fonts.css" />
      <link rel="stylesheet" href="/theme-ob.css" />
      <link rel="stylesheet" href="/static/settings/settings.css" />
      <Script src="/market-hours.js" strategy="afterInteractive" />
      <Script src="/nav-rail.js" strategy="afterInteractive" />
      <Script src="/settings.js" strategy="afterInteractive" />

      <main className="settings-main">
        <header className="settings-header">
          <div className="settings-title-wrap">
            <h1>Settings</h1>
            <span id="settingsMarketPill" className="market-status-pill" role="status" aria-live="off" title="NSE session status (IST)">
              NSE Closed · opens —
            </span>
          </div>
          <a href="/app/orderblock" className="btn-ui">← Back to Order Block</a>
        </header>

        <section className="card-section" id="kiteSection" aria-labelledby="kiteHeading">
          <div className="card-head">
            <h2 id="kiteHeading">Zerodha Kite Connect</h2>
            <span id="kiteStatusBadge" className="status-pill">Checking…</span>
          </div>

          <p id="kiteMeta" className="help-text">
            Paste today&apos;s access token. Kite access tokens expire every morning (around 06:00 IST).
          </p>

          <form id="kiteTokenForm" aria-labelledby="kiteTokenHeading" method="POST" action="/api/kite/token" noValidate>
            <div className="field full" style={{ marginBottom: '10px' }}>
              <h3 id="kiteTokenHeading" className="subhead">API Key &amp; Access Token</h3>
              <p id="kiteTokenHelp" className="help-text">
                This dashboard only reads quotes, historical candles and ticker data. It never places orders. Create an app in the{' '}
                <a href="https://developers.kite.trade/apps" target="_blank" rel="noopener">
                  Kite Connect developer console
                </a>
                , generate today&apos;s access token, and paste it here. Both values are saved to <code>.env</code> on this machine.
              </p>
            </div>

            <fieldset className="rule-group">
              <legend className="visually-hidden">Kite Connect credentials</legend>

              <div className="field full">
                <label htmlFor="kiteApiKey">API Key</label>
                <input
                  type="text"
                  id="kiteApiKey"
                  name="apiKey"
                  className="control"
                  minLength={6}
                  placeholder="Paste Kite API key"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="next"
                  data-error="kiteKeyError"
                />
                <div id="kiteKeyError" className="error-msg">
                  <span role="img" aria-label="Error">❌</span> Enter your Kite API key (at least 6 characters).
                </div>
              </div>

              <div className="field full">
                <label htmlFor="kiteAccessToken">
                  Access Token <span id="kiteTokenReqStar" aria-hidden="true">*</span>
                </label>
                <div className="input-wrap">
                  <input
                    type="password"
                    id="kiteAccessToken"
                    name="accessToken"
                    className="control"
                    required
                    minLength={8}
                    placeholder="Paste today's access token"
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    enterKeyHint="done"
                    aria-describedby="kiteTokenHelp"
                    data-error="kiteTokenError"
                  />
                  <button
                    type="button"
                    id="toggleKiteTokenBtn"
                    className="btn-ui"
                    aria-pressed="false"
                    aria-label="Show Access Token"
                    aria-describedby="toggleKiteTokenWarn"
                  >
                    Show
                  </button>
                  <span id="toggleKiteTokenWarn" className="visually-hidden">
                    Warning: this will display your access token on screen.
                  </span>
                </div>
                <div id="kiteTokenError" className="error-msg">
                  <span role="img" aria-label="Error">❌</span> Paste a valid Kite access token (at least 8 characters).
                </div>
              </div>
            </fieldset>

            <div className="btn-row">
              <button type="submit" id="kiteSaveBtn" className="btn-ui">Verify &amp; Save</button>
              <a id="kiteLoginBtn" className="btn-ui" href="/api/kite/login" hidden>Login with Kite</a>
              <button type="button" id="kiteDisconnectBtn" className="btn-ui" hidden>Disconnect</button>
            </div>
            <div id="kiteStatusMsg" className="form-status" role="status" aria-live="polite" />
          </form>

          <details id="kiteLoginDetails" className="oauth-disclosure">
            <summary>
              Daily browser login (optional, needs KITE_API_SECRET)
              <span id="kiteLoginPill" className="summary-pill" />
            </summary>
            <div className="disclosure-body">
              <p className="help-text">
                Add <code>KITE_API_SECRET</code> to <code>.env</code> and set your Kite app&apos;s Redirect URL to the address
                below. <strong>Login with Kite</strong> then fetches today&apos;s access token for you. The secret never leaves this server.
              </p>
              <div className="field">
                <label htmlFor="kiteRedirectCode">Redirect URL</label>
                <div className="redirect-row">
                  <code id="kiteRedirectCode">http://127.0.0.1:8000/api/kite/callback</code>
                  <button type="button" id="copyRedirectBtn" className="btn-ui">Copy</button>
                </div>
              </div>
            </div>
          </details>
        </section>

        <section className="card-section" id="fxSection" aria-labelledby="fxHeading">
          <div className="card-head">
            <h2 id="fxHeading">Display &amp; Ambient FX</h2>
            <span id="fxStatusBadge" className="status-pill ok">FX Playing</span>
          </div>

          <p id="fxHelpText" className="help-text">
            Control continuous background particles, spine comet, sweep light, tile shimmer, and glow pulses on the Order Block terminal. Live quotes and the hover inspector always stay active.
          </p>

          <div className="btn-row">
            <button type="button" id="fxToggleBtn" className="btn-ui fx-toggle-btn is-on" role="switch" aria-checked="true" aria-label="Toggle ambient FX">
              <span className="fx-switch-track" aria-hidden="true"><span className="fx-switch-thumb" /></span>
              <span id="fxToggleLabel" className="fx-toggle-label">Play FX</span>
            </button>
          </div>
          <div id="fxStatusMsg" className="form-status" role="status" aria-live="polite" />
        </section>

        <section className="card-section" id="rulesSection" aria-labelledby="rulesHeading">
          <div className="card-head">
            <h2 id="rulesHeading">Terminal Rules</h2>
          </div>

          <form id="rulesForm" aria-labelledby="rulesHeading" method="POST" action="/api/settings" noValidate>
            <fieldset className="rule-group">
              <legend className="visually-hidden">Polling and Filter Rules</legend>

              <div className="field">
                <label htmlFor="cfgPollInterval">Poll Frequency (sec)</label>
                <input
                  type="number"
                  id="cfgPollInterval"
                  name="pollIntervalSec"
                  className="control"
                  min={15}
                  max={300}
                  step={5}
                  required
                  inputMode="numeric"
                  data-error="pollError"
                />
                <div id="pollError" className="error-msg">
                  <span role="img" aria-label="Error">❌</span> Enter a value between 15 and 300.
                </div>
              </div>

              <div className="field">
                <label htmlFor="cfgTopN">Top-N per Side</label>
                <input
                  type="number"
                  id="cfgTopN"
                  name="topN"
                  className="control"
                  min={1}
                  max={15}
                  step={1}
                  required
                  inputMode="numeric"
                  data-error="topNError"
                />
                <div id="topNError" className="error-msg">
                  <span role="img" aria-label="Error">❌</span> Enter a value between 1 and 15.
                </div>
              </div>

              <div className="field">
                <label htmlFor="cfgMinAgree">Min Signals (1–5)</label>
                <input
                  type="number"
                  id="cfgMinAgree"
                  name="minAgree"
                  className="control"
                  min={1}
                  max={5}
                  step={1}
                  required
                  inputMode="numeric"
                  data-error="agreeError"
                />
                <div id="agreeError" className="error-msg">
                  <span role="img" aria-label="Error">❌</span> Enter a value between 1 and 5.
                </div>
              </div>

              <div className="field">
                <label htmlFor="cfgObProx">OB Proximity (%)</label>
                <input
                  type="number"
                  id="cfgObProx"
                  name="obProximityPct"
                  className="control"
                  min={0.05}
                  max={5}
                  step={0.05}
                  required
                  inputMode="decimal"
                  data-error="proxError"
                />
                <div id="proxError" className="error-msg">
                  <span role="img" aria-label="Error">❌</span> Enter a value between 0.05 and 5.
                </div>
              </div>

              <div className="field">
                <label htmlFor="cfgConfirmPolls">Confirm Polls</label>
                <input
                  type="number"
                  id="cfgConfirmPolls"
                  name="confirmPolls"
                  className="control"
                  min={1}
                  max={5}
                  step={1}
                  required
                  inputMode="numeric"
                  data-error="confirmError"
                />
                <div id="confirmError" className="error-msg">
                  <span role="img" aria-label="Error">❌</span> Enter a value between 1 and 5.
                </div>
              </div>

              <div className="field">
                <label htmlFor="cfgMinPrice">Min Price (₹)</label>
                <input
                  type="number"
                  id="cfgMinPrice"
                  name="minPrice"
                  className="control"
                  min={0}
                  step={10}
                  required
                  inputMode="numeric"
                  data-error="priceError"
                />
                <div id="priceError" className="error-msg">
                  <span role="img" aria-label="Error">❌</span> Enter 0 or higher.
                </div>
              </div>

              <div className="field full">
                <label htmlFor="cfgWatchlist">Watchlist (comma-separated, blank = whole universe)</label>
                <input
                  type="text"
                  id="cfgWatchlist"
                  name="watchlist"
                  className="control"
                  placeholder="RELIANCE, ICICIBANK, PAYTM"
                  autoCorrect="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                />
              </div>

              <div className="field full">
                <label htmlFor="cfgIgnore">Ignore Symbols</label>
                <input
                  type="text"
                  id="cfgIgnore"
                  name="ignoreSymbols"
                  className="control"
                  placeholder="IDEA, YESBANK"
                  autoCorrect="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                />
              </div>
            </fieldset>

            <div className="btn-row">
              <button type="submit" id="saveRulesBtn" className="btn-ui">Save Rules</button>
            </div>
            <div id="rulesStatusMsg" className="form-status" role="status" aria-live="polite" />
          </form>
        </section>
      </main>
    </div>
  );
}
