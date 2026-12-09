# Kite Flow Alerts: Order Block & Order-Flow Terminal

A self-hosted Node.js service and real-time **Order Block Terminal** (`http://127.0.0.1:8000`) for the
NSE F&O universe in `src/market/sectors.js`, built on **Zerodha Kite Connect**. It ranks every stock
by a 5-signal order-flow confluence, detects intraday order blocks, and raises review alerts.

> **Read-only:** it reads quotes, historical candles and ticker data. It never places orders or
> changes anything in your Kite account. Analytics for research, not investment advice.

## Run

Requires **Node.js ≥ 22.5** (built-in `node:sqlite`).

```powershell
npm install
copy .env.example .env     # then edit .env
npm start                  # MARKET_MODE from .env
npm run demo               # synthetic market, no credentials needed
```

Open http://127.0.0.1:8000.

| `.env` | Meaning |
| :--- | :--- |
| `MARKET_MODE` | `demo` (synthetic market, labelled DEMO) or `kite` |
| `HOST` / `PORT` | Defaults `127.0.0.1` / `8000`. The dashboard has no login: keep it on localhost unless it sits behind real authentication. |
| `KITE_API_KEY` / `KITE_ACCESS_TOKEN` | Server-side only. Access tokens expire every morning (~06:00 IST). |
| `KITE_API_SECRET` | Optional. Enables **Login with Kite** in Settings (redirect URL `http://127.0.0.1:8000/api/kite/callback`). |

You can also paste the API key and today's access token in **Settings** (`/app/settings`). They are
verified against `/user/profile`, then saved to `.env`, and the terminal switches to live data. If Kite
rejects the token at start-up, the terminal runs the synthetic demo as `DEMO_FALLBACK` and Settings
shows the reason.

## Data from Kite Connect

| What | Source |
| :--- | :--- |
| Universe & sectors | `src/market/sectors.js`. A stock's sector is the first non-index group it is in; NIFTY_50-only names go to OTHERS. Symbols not found on NSE EQ are listed in Settings. |
| Price, VWAP, volume, depth, total buy/sell qty | KiteTicker in FULL mode, plus a `/quote` poll every poll cycle (≤ 500 instruments per call) |
| Candles | Latest session's 1-minute candles from historical, extended live from ticks; aggregated to 3-minute (order blocks, alerts) and 5-minute (tiles) |
| Previous close, pivots | Daily candles (cached per day in `data/.cache/`) |
| Build-up, ΔOI | Nearest stock future (skips a contract expiring today): OI from the ticker vs. the previous session's daily OI |

The first start of a day loads history at ~2.5 requests/s (Kite allows 3/s): about 3 calls per symbol,
so roughly 4–5 minutes for the whole universe, NIFTY 50 names first. The board fills in as symbols load
and Settings shows `history n/total`. A restart the same day only reloads minute candles (~1.5 min).

### Order-flow inputs computed locally

Kite has no order-flow analytics, so these are derived from its data (`src/market/market-state.js`):

- **Buy% / CVD:** per 1-minute bar, the aggressor-classified volume from live ticks (prevailing-quote
  rule with a tick-rule fallback, `src/engine/aggressor.js`) when ticks classified at least half of the
  bar's volume. Otherwise a close-location estimate, `buy = volume × (close − low) / (high − low)`.
  `buy_pct_src` is `KITE_TICKS` or `CANDLE_EST`, depending on which dominates the day's volume.
- **POC / VAH / VAL:** the volume-at-price profile of today's 1-minute bars, with each bar's volume
  spread evenly over its range and a 70% value area.
- **Book imbalance:** `(total buy qty − total sell qty) / sum`, from the quote. It is kept separate
  from buy%, so the resting book is never counted twice.

Limits: the tick split only covers time since the ticker connected, and a restart mid-session clears
it, so earlier bars fall back to the candle estimate. The ticker sends snapshots, not every trade.

## Scripts

| Command | Description |
| :--- | :--- |
| `npm start` | Live service & dashboard (`MARKET_MODE` from `.env`) |
| `npm run demo` | Synthetic session for the full universe (any hour) |
| `npm run dry-run` | One poll (waits for history in Kite mode), prints top setups & alerts, exits |
| `npm test` | Test suite |
| `npm run backtest:ob` | Order-block retest backtest on Kite 3-minute history (`--days 90`, `--symbols A,B`, `--offline`) |

## Pages

- **`/app/orderblock`**: 5-stage flow funnel, sector/side filters, three sort modes, volume-at-price
  tiles, hover inspector. ⌘/Ctrl+Click a tile to open its Kite chart.
- **`/app/edge`**: what price did after each live alert (live Kite data only, in-session only).
- **`/app/settings`**: Kite credentials, ambient FX, terminal rules.

## Ranking, order blocks and alerts

These are unchanged from the original engine. See [docs/ORDER_FLOW_RANKING.md](docs/ORDER_FLOW_RANKING.md)
and [docs/ORDER_BLOCK_BACKTEST.md](docs/ORDER_BLOCK_BACKTEST.md).

- **5 checks:** LTP > VWAP, LTP > POC, Buy% > 50, CVD > 0, book imbalance > 0, each with neutral bands.
- **Strength (0–100)** and **Setup score (0–100)**: flow strength, momentum and aligned order-block proximity.
- **Order blocks:** the last opposite candle before a 1–3 candle impulse ≥ 1.8× average range that breaks
  the prior 7-candle extreme. Only closed candles are used, and quality rules come from the backtest.
- **Alerts** fire only while NSE is open (09:15–15:30 IST, holidays in `src/market/hours.js`). The demo is exempt.

## Project structure

```text
src/
  kite/       Kite REST client (rate-limited) and KiteTicker binary parser
  feed/       KiteFeed (instruments, ticker, history, quotes) and DemoFeed (synthetic market)
  market/     sector map, per-symbol market state & derivations, NSE hours
  engine/     flow scoring, order blocks, ranking, signals, outcomes
  service/    poll loop and feed lifecycle
  server/     Express server, SSE stream, static pages
  client/     terminal and settings front-end bundles
  store/      SQLite persistence (data/flow-alerts.db)
test/         node:test suites (test/kite.test.js covers the Kite layer)
```

## License

[MIT](LICENSE)
