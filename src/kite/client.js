'use strict';

/**
 * Read-only Zerodha Kite Connect v3 REST client (no order placement, no account changes).
 *
 * Used endpoints: /user/profile, /instruments/:exchange (CSV), /quote, /instruments/historical,
 * and /session/token for the optional browser login. Credentials only ever go into request
 * headers; error messages are passed through `redact()` before they reach logs or the browser.
 */

const crypto = require('node:crypto');

const API_BASE = 'https://api.kite.trade';
const LOGIN_BASE = 'https://kite.zerodha.com/connect/login';
const IST_OFFSET_MS = 5.5 * 3600 * 1000;

/** Serialises calls so they start at least `minIntervalMs` apart (Kite rate limits are per second). */
class Throttle {
  constructor(minIntervalMs) {
    this.minIntervalMs = minIntervalMs;
    this.chain = Promise.resolve();
    this.last = 0;
  }

  run(fn) {
    const next = this.chain.then(async () => {
      const wait = this.last + this.minIntervalMs - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      this.last = Date.now();
    });
    this.chain = next.catch(() => {});
    return next.then(fn);
  }
}

/** Parses Kite's instrument dump (CSV with a header row; names may be quoted). */
function parseInstrumentsCsv(text) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const splitRow = line => {
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') {
        out.push(cur);
        cur = '';
      } else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const header = splitRow(lines[0]).map(h => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = splitRow(lines[i]);
    const row = {};
    header.forEach((h, idx) => {
      row[h] = cells[idx] ?? '';
    });
    row.instrument_token = Number(row.instrument_token);
    row.exchange_token = Number(row.exchange_token);
    row.lot_size = Number(row.lot_size || 0);
    row.tick_size = Number(row.tick_size || 0);
    rows.push(row);
  }
  return rows;
}

/** Kite timestamps: '2024-01-05T09:15:00+0530' (historical) or '2024-01-05 15:29:59' (IST, quotes). */
function parseKiteTime(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return value < 1e11 ? value * 1000 : value;
  const s = String(value).trim();
  let iso = s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(iso)) iso = `${iso.replace(' ', 'T')}+05:30`;
  else if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) iso = `${iso}T00:00:00+05:30`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** 'yyyy-mm-dd hh:mm:ss' in IST, the format Kite's historical API expects. */
function formatIstDateTime(ms) {
  const d = new Date(Number(ms) + IST_OFFSET_MS);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

class KiteClient {
  constructor(options = {}) {
    this.apiKey = String(options.apiKey ?? process.env.KITE_API_KEY ?? '').trim();
    this.accessToken = String(options.accessToken ?? process.env.KITE_ACCESS_TOKEN ?? '').trim();
    this.apiSecret = String(options.apiSecret ?? process.env.KITE_API_SECRET ?? '').trim();
    this.baseUrl = options.baseUrl || API_BASE;
    this.fetch = options.fetchImpl || ((...a) => fetch(...a));
    const historyRate = Number(options.historyRatePerSec ?? process.env.HISTORY_RATE_PER_SEC ?? 2.5);
    this.historyThrottle = new Throttle(1000 / Math.max(0.5, Math.min(3, historyRate || 2.5)));
    this.quoteThrottle = new Throttle(options.quoteIntervalMs ?? 1000);
    this.timeoutMs = options.timeoutMs ?? 20000;
  }

  hasCredentials() {
    return Boolean(this.apiKey && this.accessToken);
  }

  canLogin() {
    return Boolean(this.apiKey && this.apiSecret);
  }

  setCredentials({ apiKey, accessToken, apiSecret } = {}) {
    if (apiKey !== undefined) this.apiKey = String(apiKey).trim();
    if (accessToken !== undefined) this.accessToken = String(accessToken).trim();
    if (apiSecret !== undefined) this.apiSecret = String(apiSecret).trim();
  }

  /** Never let a credential reach logs or the browser. */
  redact(text) {
    let out = String(text ?? '');
    for (const secret of [this.apiKey, this.accessToken, this.apiSecret]) {
      if (secret && secret.length >= 4) out = out.split(secret).join('***');
    }
    return out.slice(0, 300);
  }

  _headers(extra = {}) {
    return {
      'X-Kite-Version': '3',
      Authorization: `token ${this.apiKey}:${this.accessToken}`,
      ...extra,
    };
  }

  async _raw(path, { method = 'GET', query = null, form = null, auth = true, accept = 'application/json' } = {}) {
    let url = `${this.baseUrl}${path}`;
    if (query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        for (const item of Array.isArray(v) ? v : [v]) {
          if (item !== undefined && item !== null) qs.append(k, String(item));
        }
      }
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const headers = auth ? this._headers({ Accept: accept }) : { 'X-Kite-Version': '3', Accept: accept };
    let body;
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form).toString();
    }
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), this.timeoutMs) : null;
    try {
      return await this.fetch(url, { method, headers, body, signal: ctrl?.signal });
    } catch (err) {
      const e = new Error(this.redact(`Kite request failed (${path}): ${err?.message || err}`));
      e.status = 0;
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  _error(res, json, path) {
    const type = json?.error_type || '';
    const msg = json?.message || `Kite API HTTP ${res.status} on ${path}`;
    const err = new Error(this.redact(msg));
    err.status = res.status;
    err.errorType = type;
    err.tokenError = type === 'TokenException' || res.status === 403;
    if (err.tokenError) {
      err.message = this.redact(
        `Kite rejected the access token (${msg}). Tokens expire every morning (~06:00 IST): put today's token in KITE_ACCESS_TOKEN or Settings.`
      );
    }
    return err;
  }

  async request(path, opts = {}) {
    const attempts = opts.retries ?? 3;
    for (let attempt = 0; ; attempt++) {
      const res = await this._raw(path, opts);
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.status !== 'error') return json?.data;
      const err = this._error(res, json, path);
      const retryable = res.status === 429 || res.status >= 500 || err.errorType === 'NetworkException';
      if (!retryable || attempt >= attempts) throw err;
      await new Promise(r => setTimeout(r, (res.status === 429 ? 1500 : 700) * (attempt + 1)));
    }
  }

  async profile() {
    return this.request('/user/profile', { retries: 1 });
  }

  /** Full instrument dump for one exchange ('NSE', 'NFO', ...). */
  async instruments(exchange) {
    const path = `/instruments/${encodeURIComponent(exchange)}`;
    const res = await this._raw(path, { accept: 'text/csv' });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw this._error(res, json, path);
    }
    return parseInstrumentsCsv(await res.text());
  }

  /**
   * Full quotes for 'EXCHANGE:TRADINGSYMBOL' keys (max 500 per request; ~1 request/sec).
   * Returns { 'NSE:INFY': quote, ... }.
   */
  async quote(keys = []) {
    const out = {};
    const list = [...new Set(keys.filter(Boolean))];
    for (let i = 0; i < list.length; i += 500) {
      const batch = list.slice(i, i + 500);
      const data = await this.quoteThrottle.run(() => this.request('/quote', { query: { i: batch } }));
      Object.assign(out, data || {});
    }
    return out;
  }

  /**
   * Historical candles. interval: minute | 3minute | 5minute | 10minute | 15minute | 30minute | 60minute | day.
   * Returns ascending rows { ts (ms), date (IST yyyy-mm-dd), o, h, l, c, v, oi? }.
   */
  async historical(instrumentToken, interval, fromMs, toMs, { oi = false } = {}) {
    const path = `/instruments/historical/${encodeURIComponent(instrumentToken)}/${encodeURIComponent(interval)}`;
    const query = { from: formatIstDateTime(fromMs), to: formatIstDateTime(toMs), continuous: 0 };
    if (oi) query.oi = 1;
    const data = await this.historyThrottle.run(() => this.request(path, { query }));
    const rows = Array.isArray(data?.candles) ? data.candles : [];
    const out = [];
    for (const r of rows) {
      const ts = parseKiteTime(r[0]);
      if (!ts) continue;
      out.push({
        ts,
        date: new Date(ts + IST_OFFSET_MS).toISOString().slice(0, 10),
        o: Number(r[1]),
        h: Number(r[2]),
        l: Number(r[3]),
        c: Number(r[4]),
        v: Number(r[5] || 0),
        ...(oi && r.length > 6 ? { oi: Number(r[6]) } : {}),
      });
    }
    return out;
  }

  loginUrl() {
    if (!this.apiKey) throw new Error('KITE_API_KEY is not set');
    return `${LOGIN_BASE}?v=3&api_key=${encodeURIComponent(this.apiKey)}`;
  }

  /** Exchanges the login redirect's request_token for an access token (needs KITE_API_SECRET). */
  async generateSession(requestToken) {
    if (!this.canLogin()) throw new Error('KITE_API_KEY and KITE_API_SECRET are required for browser login');
    const token = String(requestToken || '').trim();
    if (!token) throw new Error('Missing request_token');
    const checksum = crypto.createHash('sha256').update(this.apiKey + token + this.apiSecret).digest('hex');
    const data = await this.request('/session/token', {
      method: 'POST',
      auth: false,
      form: { api_key: this.apiKey, request_token: token, checksum },
      retries: 0,
    });
    if (!data?.access_token) throw new Error('Kite session response had no access_token');
    return data;
  }
}

module.exports = {
  KiteClient,
  Throttle,
  parseInstrumentsCsv,
  parseKiteTime,
  formatIstDateTime,
  API_BASE,
};
