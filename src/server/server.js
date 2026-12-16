'use strict';

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const compression = require('compression');
const { getFontsBundleCss } = require('./fonts-bundle');
const {
  getOrderBlockCssBundle,
  getOrderBlockLightCss,
  getOrderBlockJsBundle,
} = require('../client/orderblock');

const PUBLIC_DIR = path.join(__dirname, 'public');
const CLIENT_SETTINGS_DIR = path.resolve(__dirname, '../client/settings');
const NODE_MODULES_DIR = path.join(process.cwd(), 'node_modules');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function createDashboardServer(appController) {
  const sseClients = new Set();

  function sseWrite(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    if (typeof res.flush === 'function') res.flush();
  }

  // keep-alive comment every 15 s: an idle stream is otherwise cut or held back by routers, Windows antivirus web
  // shields and proxies, and the page would stop hearing about new data (user report: no auto refresh on a Windows PC)
  const sseBeat = setInterval(() => {
    for (const client of sseClients) {
      try { client.write(': ping\n\n'); } catch { sseClients.delete(client); }
    }
  }, 15000);
  if (sseBeat.unref) sseBeat.unref();

  function broadcast(event, data) {
    for (const client of sseClients) {
      try {
        sseWrite(client, event, data);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', 'strong');

  // Gzip / Deflate for HTML, CSS, JS, fonts and API JSON (not the live event stream, see the filter).
  app.use(
    compression({
      threshold: 512,
      // the live event stream is sent uncompressed: gzip blocks are buffered by antivirus web shields and some
      // proxies on other machines (Windows PCs on the LAN), which delays every update until the stream closes
      filter: (req, res) => req.path !== '/api/events' && compression.filter(req, res),
    })
  );

  app.use(express.json({ limit: '1mb' }));

  // Handle malformed JSON payloads cleanly
  app.use((err, _req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    return next(err);
  });

  // Helper to wrap async handlers cleanly
  const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // SSE endpoint (real-time push)
  app.get('/api/events', (req, res) => {
    if (req.socket) { req.socket.setTimeout(0); req.socket.setNoDelay(true); req.socket.setKeepAlive(true, 30000); }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n');   // reconnect 3 s after a drop
    sseWrite(res, 'state', appController.getStreamState());
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  });

  // Full dashboard state
  // ?lite=1 → status + config only (what the Settings page polls), without the ranked universe
  app.get('/api/state', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (String(req.query.lite || '') === '1') {
      return res.json({ ...appController.getStreamState(), config: appController.config });
    }
    res.json(appController.getPublicState());
  });

  // 5-Stage Visual Funnel Live Snapshot (/api/ob/live/snapshot)
  app.get(
    ['/api/ob/live/snapshot', '/api/ob/sample/snapshot'],
    asyncHandler(async (req, res) => {
      const sector = String(req.query.sector || 'ALL');
      const side = String(req.query.side || 'ALL');
      const sort = String(req.query.sort || 'MAX_GAINS');
      const snap = await appController.getOrderBlockFunnelSnapshot({ sector, side, sort });
      res.set('Cache-Control', 'private, no-cache');
      res.json(snap);
    })
  );

  // Stock detail (candles + OBs + depth + profile)
  app.get(
    '/api/stock/:symbol',
    asyncHandler(async (req, res) => {
      const symbol = decodeURIComponent(req.params.symbol).toUpperCase();
      const detail = await appController.getStockDetail(symbol);
      if (!detail) {
        return res.status(404).json({ error: `Stock ${symbol} not found in current snapshot` });
      }
      res.set('Cache-Control', 'no-store');
      res.json(detail);
    })
  );

  // Trigger immediate poll or demo replay
  app.post(
    '/api/poll',
    asyncHandler(async (req, res) => {
      const result = await appController.runPollCycle({ manual: true });
      res.json({ ok: true, ...result, state: appController.getPublicState() });
    })
  );

  // Update settings
  app.post('/api/settings', (req, res) => {
    const updated = appController.updateConfig(req.body || {});
    res.json({ ok: true, config: updated });
  });

  // Zerodha Kite Connect credentials & status (read-only market data; tokens expire daily)
  app.get('/api/kite/status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, status: appController.getKiteStatus() });
  });

  app.post(
    '/api/kite/token',
    asyncHandler(async (req, res) => {
      try {
        const body = req.body || {};
        const out = await appController.saveKiteCredentials({
          apiKey: body.apiKey,
          accessToken: body.accessToken ?? body.token,
          apiSecret: body.apiSecret,
        });
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({ ok: false, error: err?.message || 'Failed to save Kite credentials' });
      }
    })
  );

  // Optional browser login (needs KITE_API_SECRET). Set the Kite app's redirect URL to /api/kite/callback.
  app.get('/api/kite/login', (_req, res) => {
    if (!appController.kite.canLogin()) {
      return res.status(400).json({ error: 'Browser login needs KITE_API_KEY and KITE_API_SECRET in .env' });
    }
    res.redirect(302, appController.kite.loginUrl());
  });

  const resultPage = (ok, title, body) =>
    `<!doctype html><meta charset="utf-8"><body style="background:#080A0E;color:#EEF3FA;font-family:-apple-system,sans-serif;padding:40px">` +
    `<h2 style="color:${ok ? '#26C281' : '#F0565E'}">${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p>` +
    `<a href="/app/orderblock" style="color:#26C281">Open Order Block Terminal</a>` +
    (ok ? `<script>setTimeout(function(){ window.location.href = '/app/orderblock'; }, 1600);</script>` : '') +
    `</body>`;

  app.get(
    '/api/kite/callback',
    asyncHandler(async (req, res) => {
      const { request_token: requestToken, status } = req.query;
      if (status && status !== 'success') {
        return res.status(400).send(resultPage(false, 'Kite login failed', `Kite returned status "${status}".`));
      }
      if (!requestToken) {
        return res.status(400).send(resultPage(false, 'Kite login failed', 'Missing request_token.'));
      }
      try {
        const out = await appController.completeKiteLogin(String(requestToken));
        const who = out.user?.userName || out.user?.userId || 'Kite user';
        res.send(resultPage(true, 'Kite Connect live feed connected', `Signed in as ${who}. Live quotes and the ticker are starting.`));
      } catch (err) {
        res.status(400).send(resultPage(false, 'Kite login failed', appController.kite.redact(err?.message || err)));
      }
    })
  );

  app.post(
    '/api/kite/disconnect',
    asyncHandler(async (_req, res) => {
      const status = await appController.disconnectKite();
      res.json({ ok: true, status });
    })
  );

  // Local npm-installed vendor assets (immutable aggressive caching)
  const vendorCacheOpts = { maxAge: '365d', immutable: true };
  app.get('/vendor/fonts.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(getFontsBundleCss());
  });
  app.use('/vendor/fonts', express.static(path.join(NODE_MODULES_DIR, '@fontsource'), vendorCacheOpts));
  app.get('/vendor/gsap.min.js', (_req, res) => {
    res.sendFile(path.join(NODE_MODULES_DIR, 'gsap/dist/gsap.min.js'), vendorCacheOpts);
  });

  // Modular OrderBlock & Settings client bundles (ETag revalidated)
  app.get('/static/ob/orderblock.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockCssBundle());
  });
  app.get('/static/ob/orderblock-light.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockLightCss());
  });
  app.get('/static/ob/orderblock.js', (_req, res) => {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockJsBundle());
  });
  app.get('/static/settings/settings.css', (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'settings.css'));
  });
  app.get(['/settings.js', '/static/settings/settings-controller.js'], (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'settings-controller.js'));
  });
  app.get('/market-hours.js', (_req, res) => {
    res.sendFile(path.resolve(__dirname, '../market/hours.js'));
  });

  // Order Block Terminal & dedicated Settings page
  app.get(['/', '/app', '/app/orderblock'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'orderblock.html'));
  });
  // Alert outcome / edge report (forward returns, MFE/MAE, T1-vs-stop by signal group)
  app.get('/api/edge-report', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(
      appController.getEdgeReport({
        days: req.query.days,
        includeDemo: String(req.query.demo || '') === '1',
      })
    );
  });

  app.get(['/edge', '/app/edge'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'edge.html'));
  });

  app.get(['/settings', '/app/settings'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'settings.html'));
  });

  // Static assets from src/server/public
  app.use(
    express.static(PUBLIC_DIR, {
      etag: true,
      maxAge: 0,
    })
  );

  // 404 fallback
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Central error handler (credentials are redacted before anything reaches the browser)
  app.use((err, _req, res, _next) => {
    const msg = err?.message || 'Internal Server Error';
    res.status(err.status || 500).json({ error: appController.kite?.redact ? appController.kite.redact(msg) : msg });
  });

  const server = http.createServer(app);
  return { server, broadcast };
}

module.exports = { createDashboardServer };
