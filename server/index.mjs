// REYBOT — the terminal's own small server. It serves `dist/` and runs the two
// things that need a secret: the Gemini proxy and the Telegram command centre.
// Every key lives in this process's environment, never in the page and never in
// a log line. It also runs the 24/7 paper runtime headless, so the roles and
// the paper book work while no browser is open.
//
//   GET  /healthz             -> container health, uptime, mode, slots, roles
//   GET  /api/agents/status   -> 14-role telemetry and dynamic weights
//   GET  /api/gemini/status   -> { keys_present, model, slots: [{ id, has_key }] }
//   POST /api/gemini/generate -> { model, body } forwarded; the provider's JSON
//                                 answer comes back unchanged, with its status
//
// The four slots rotate: 400/401/403 marks a slot INVALID and the next one takes
// over; 429/503 cools the slot for its Retry-After window and the router falls
// back to the deterministic provider instead of retrying.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { basename, extname, join, resolve, sep } from 'node:path';
import { clock } from './clock.mjs';
import { resolveMode, redact, spotMode, spotTestnetOrder, spotTestnetAccount } from './exchange.mjs';
import { PaperRuntime } from './runtime.mjs';
import { TelegramWorker } from './telegram.mjs';
import { startBrain } from './brain.mjs';

const ROOT = resolve(process.cwd(), 'dist');
const PORT = Number(process.env.PORT) || 8080;
const HOST = '0.0.0.0';
const SLOT_ENVS = ['GEMINI_API_KEY_1', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4'];
const MODEL_ENV = 'GEMINI_MODEL_LITE';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const PROVIDER = 'https://generativelanguage.googleapis.com/v1beta';
const PROVIDER_TIMEOUT = 15000;
const FAILOVER_CODES = new Set([400, 401, 403]);
const COOLDOWN_CODES = new Set([429, 503]);
const COOLDOWN_DEFAULT_MS = 60000;
const MAX_BODY = 64 * 1024;

const MODEL = String(process.env[MODEL_ENV] || '').trim() || DEFAULT_MODEL;

/* a container may hand the name over as written, in lower case, or with the
   quotes a form kept: the bare value is what is stored, and `present` says
   whether the name exists at all — a defined-but-empty variable is not a key */
function envValue(name) {
  const direct = process.env[name];
  const lower = process.env[name.toLowerCase()];
  const raw = direct !== undefined ? direct : (lower !== undefined ? lower : '');
  let text = String(raw).trim();
  const first = text.charAt(0);
  if ((first === '"' || first === "'") && text.charAt(text.length - 1) === first) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

const slots = SLOT_ENVS.map((env, index) => {
  const key = envValue(env);
  return {
    id: 'SLOT_' + (index + 1), env, key,
    present: process.env[env] !== undefined || process.env[env.toLowerCase()] !== undefined,
    state: key ? 'READY' : 'EMPTY', cooldownUntil: 0
  };
});

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function send(res, status, body, type, extra) {
  const headers = Object.assign({
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'geolocation=(), microphone=(), camera=()'
  }, extra || {});
  res.writeHead(status, headers);
  res.end(body);
}

function sendJSON(res, status, obj, extra) {
  send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8', extra);
}

function readableSlots() {
  const now = clock.nowMs();
  for (const slot of slots) {
    if (slot.state === 'COOLDOWN' && now >= slot.cooldownUntil) {
      slot.state = slot.key ? 'READY' : 'EMPTY';
      slot.cooldownUntil = 0;
    }
  }
  return slots.filter((slot) => slot.state === 'READY' && !!slot.key);
}

function statusPayload() {
  const ready = readableSlots();
  return {
    keys_present: ready.length,
    env_seen: slots.filter((slot) => slot.present).length,
    model: MODEL,
    slots: slots.map((slot) => ({
      id: slot.id,
      has_key: !!slot.key,
      present: slot.present,
      state: slot.state,
      cooldown_ms: slot.state === 'COOLDOWN' ? Math.max(0, slot.cooldownUntil - clock.nowMs()) : 0
    }))
  };
}

const MARKET_SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT',
  'AVAXUSDT', 'LINKUSDT', 'TONUSDT', 'SUIUSDT', 'ARBUSDT', 'OPUSDT', 'NEARUSDT'
];
const TRADING_SYMBOLS = new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);

async function marketJSON(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.binance.com') {
    throw new Error('HOST_NOT_ALLOWED');
  }
  const res = await fetch(parsed.toString(), { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

/* the panel's own quotes: the container reads the public ticker feed and the
   page reads this server, so a browser that cannot reach the exchange still
   shows real prices. A failed read is an error, never a made-up price. */
async function marketQuote() {
  const symbols = encodeURIComponent(JSON.stringify(MARKET_SYMBOLS));
  const rows = await marketJSON('https://api.binance.com/api/v3/ticker/24hr?symbols=' + symbols);
  const list = Array.isArray(rows) ? rows : [];
  const out = { as_of: new Date(clock.nowMs()).toISOString(), source: 'vps_proxy', rows: [] };
  for (const symbol of MARKET_SYMBOLS) {
    const row = list.filter((r) => r && r.symbol === symbol)[0] || null;
    if (!row) continue;
    const price = Number(row.lastPrice);
    if (!(price > 0)) continue;
    out.rows.push({
      symbol, last: price, pct: Number(row.priceChangePercent),
      volume: Number(row.quoteVolume), ts: clock.nowMs()
    });
  }
  return out;
}

const MARKET_INTERVALS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M']);

/* the chart's own candles: the container reads the public kline feed and the
   page reads this server. A refused read is an error, never a made-up candle. */
async function marketKlines(query) {
  const symbol = String(query.searchParams.get('symbol') || '');
  const interval = String(query.searchParams.get('interval') || '');
  const limit = Math.max(1, Math.min(1000, Number(query.searchParams.get('limit')) || 300));
  if (MARKET_SYMBOLS.indexOf(symbol) < 0) throw new Error('SYMBOL_NOT_ALLOWED');  if (!MARKET_INTERVALS.has(interval)) throw new Error('INTERVAL_NOT_ALLOWED');
  const url = 'https://api.binance.com/api/v3/klines?symbol=' + encodeURIComponent(symbol) +
    '&interval=' + encodeURIComponent(interval) + '&limit=' + limit;
  const rows = await marketJSON(url);
  return {
    as_of: new Date(clock.nowMs()).toISOString(),
    source: 'vps_proxy',
    symbol,
    interval,
    rows: (Array.isArray(rows) ? rows : []).map((b) => ({
      t: Number(b[0]), o: Number(b[1]), h: Number(b[2]),
      l: Number(b[3]), c: Number(b[4]), v: Number(b[5])
    })).filter((c) => c.c > 0 && c.h > 0 && c.l > 0)
  };
}

function readJSON(req) {
  return new Promise((done, fail) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { fail(new Error('BODY TOO LARGE')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { fail(new Error('INVALID JSON')); }
    });
    req.on('error', () => fail(new Error('REQUEST FAILED')));
  });
}

async function callProvider(slot, model, body) {
  const url = PROVIDER + '/models/' + encodeURIComponent(model) + ':generateContent';
  const ctl = new AbortController();
  const timer = setTimeout(() => { try { ctl.abort(); } catch (e) { /* ignore */ } }, PROVIDER_TIMEOUT);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': slot.key },
      body: JSON.stringify(body),
      signal: ctl.signal
    });
    const status = Number(res.status) || 0;
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = null; }
    if (res.ok && json) return { ok: true, status, body: json };
    const after = Number(res.headers.get('retry-after'));
    return {
      ok: false, status, reason: 'HTTP ' + status,
      cooldownMs: Number.isFinite(after) && after > 0 ? after * 1000 : COOLDOWN_DEFAULT_MS
    };
  } catch (e) {
    return { ok: false, status: 0, reason: redact(String((e && e.message) || e)), cooldownMs: COOLDOWN_DEFAULT_MS };
  } finally {
    clearTimeout(timer);
  }
}

async function generate(req, res) {
  let payload = null;
  try { payload = await readJSON(req); }
  catch (e) { sendJSON(res, 400, { error: String((e && e.message) || e) }); return; }
  const model = String((payload && payload.model) || '').trim() || MODEL;
  const body = payload && payload.body && typeof payload.body === 'object' ? payload.body : null;
  if (!body) { sendJSON(res, 400, { error: 'MISSING_BODY' }); return; }
  const ready = readableSlots();
  if (!ready.length) { sendJSON(res, 503, { error: 'NO_KEY_AVAILABLE' }); return; }
  for (const slot of ready) {
    const answer = await callProvider(slot, model, body);
    if (answer.ok) { sendJSON(res, 200, answer.body); return; }
    if (FAILOVER_CODES.has(answer.status)) {
      slot.state = 'INVALID';
      console.error('MODEL ROUTER ' + slot.id + ' INVALID — ' + answer.reason);
      continue;
    }
    if (COOLDOWN_CODES.has(answer.status)) {
      slot.state = 'COOLDOWN';
      slot.cooldownUntil = clock.nowMs() + answer.cooldownMs;
      console.error('MODEL ROUTER ' + slot.id + ' COOLDOWN ' +
        Math.round(answer.cooldownMs / 1000) + 's — ' + answer.reason);
      sendJSON(res, 429, { error: 'PROVIDER_COOLDOWN' },
        { 'retry-after': String(Math.max(1, Math.round(answer.cooldownMs / 1000))) });
      return;
    }
    sendJSON(res, 502, { error: answer.reason });
    return;
  }
  sendJSON(res, 503, { error: 'NO_KEY_AVAILABLE' });
}

async function serveStatic(req, res, pathname) {
  let path = pathname;
  if (path === '/' || path === '') path = '/index.html';
  let file = '';
  try { file = resolve(join(ROOT, decodeURIComponent(path))); }
  catch (e) { send(res, 404, 'NOT FOUND', 'text/plain; charset=utf-8'); return; }
  const inside = file === ROOT || file.indexOf(ROOT + sep) === 0;
  if (!inside || basename(file).charAt(0) === '.') {
    send(res, 404, 'NOT FOUND', 'text/plain; charset=utf-8');
    return;
  }
  let buf = null;
  try { buf = await readFile(file); }
  catch (e) { send(res, 404, 'NOT FOUND', 'text/plain; charset=utf-8'); return; }
  send(res, 200, buf, TYPES[extname(file).toLowerCase()] || 'application/octet-stream');
}

/* ---------------------------------------------------------------- runtime */

const runtime = new PaperRuntime({
  clock,
  log: (level, text) => console.log('[RB ' + String(level).toUpperCase() + '] ' + redact(text))
});

const telegram = new TelegramWorker({
  clock,
  token: process.env.TELEGRAM_BOT_TOKEN,
  chatId: process.env.TELEGRAM_CHAT_ID,
  runtime,
  log: (level, text) => console.log('[TG ' + String(level).toUpperCase() + '] ' + redact(text))
});

/* proactive alerts: startup, a paper entry and exit, a cooldown and a halt.
   No message carries a key, a token or a full account id. */
runtime.onEvent = (kind, payload) => {
  const head = '<b>REYBOT · ' + String(kind).toUpperCase().replace(/_/g, ' ') + '</b>';
  if (kind === 'startup') {
    telegram.send(head + '\nPAPER ONLY · LIVE EXECUTION DISABLED · ' + telegram.commands.join(' '));
    return;
  }
  if (kind === 'entry-open' && payload && payload.order) {
    const o = payload.order;
    telegram.send(head + '\n' + o.symbol + ' · ' + String(o.side).toUpperCase() + ' · QTY ' +
      Number(o.qty).toFixed(6) + ' · ENTRY ' + Number(o.entry).toFixed(4) +
      ' · STOP ' + Number(o.stop).toFixed(4) + '\nPAPER ORDER · NO REAL FUNDS');
    return;
  }
  if (kind === 'entry-close' && payload && payload.trade) {
    const t = payload.trade;
    telegram.send(head + '\n' + t.symbol + ' · ' + String(t.side).toUpperCase() + ' · P&amp;L ' +
      (Number(t.pnl) >= 0 ? '+' : '') + Number(t.pnl).toFixed(4) + ' USDT · ' + t.reason +
      '\nEQUITY ' + Number(payload.equity).toFixed(2) + ' USDT');
    return;
  }
  if (kind === 'emergency') {
    telegram.send(head + '\n' + String((payload && payload.reason) || 'HALT') +
      ' · PAPER POSITIONS CLOSED · NEW ORDERS BLOCKED');
    return;
  }
  if (kind === 'degraded') {
    const errors = (payload && payload.errors) || [];
    const notes = (payload && payload.notes) || [];
    telegram.send(head + '\n' + (errors.slice(0, 3).join('\n') || 'NO MARKET DATA') +
      (notes.length ? '\nNO FALLBACK VENUE — ' + notes.slice(0, 2).join(' · ') : ''));
  }
};

/* the model proxy spends a free-tier quota and can never be reached from the
   public tunnel: only the container itself (its own health read) may call it */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function isLoopback(req) {
  const address = String((req.socket && req.socket.remoteAddress) || '');
  return LOOPBACK.has(address);
}

/* one read budget per address, so the public tunnel cannot be used to hammer the
   exchange read APIs */
const RATE_WINDOW_MS = 60000;
const RATE_MAX = 120;
const RATE = new Map();
function rateLimited(req) {
  const key = String((req.socket && req.socket.remoteAddress) || 'unknown');
  const now = clock.nowMs();
  const row = RATE.get(key) || { start: now, count: 0 };
  if (now - row.start >= RATE_WINDOW_MS) { row.start = now; row.count = 0; }
  row.count += 1;
  RATE.set(key, row);
  if (RATE.size > 5000) RATE.clear();
  return row.count > RATE_MAX;
}

/* the MT5 adapter writes its own state on the shared volume; this host only
   reads it, so a broker account is never traded from two places. The adapter may
   run in the Windows guest, whose state reaches this host through the shared
   folder that MT5_STATE_PATH points at. */
const MT5_STATE = process.env.MT5_STATE_PATH || join(process.env.REYBOT_STATE_DIR || 'state', 'mt5-state.json');
async function readMt5State() {
  try {
    const raw = await readFile(MT5_STATE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) { return null; }
}

const server = createServer((req, res) => {
  const raw = String(req.url || '/');
  const pathname = raw.split('?')[0];
  if (pathname.indexOf('/api/gemini/') === 0 && !isLoopback(req)) {
    sendJSON(res, 403, { error: 'LOOPBACK_ONLY' });
    return;
  }
  if (pathname.indexOf('/api/market/') === 0 && rateLimited(req)) {
    sendJSON(res, 429, { error: 'RATE_LIMITED' }, { 'retry-after': '60' });
    return;
  }
  if (pathname === '/healthz' || pathname === '/api/healthz') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    const status = runtime.status();
    const gemini = statusPayload();
    const mode = resolveMode(process.env);
    const healthy = !status.locked && !status.halted && (status.running || status.read_only);
    sendJSON(res, healthy ? 200 : 503, {
      status: healthy ? 'ok' : 'degraded',
      service: 'reybot',
      mode: mode.mode,
      trading_mode: 'PAPER_ONLY',
      runtime: status.read_only ? 'READ_ONLY' : (status.running ? 'ACTIVE' : 'IDLE'),
      live: false,
      live_armed: false,
      policy_id: status.policy_id,
      uptime_ms: status.uptime_ms,
      equity: status.equity,
      day_start: status.day_start,
      roles: { active: status.active_roles, total: status.total_roles },
      gemini: { keys_present: gemini.keys_present, model: gemini.model, slots: gemini.slots },
      telegram: { configured: telegram.enabled, running: telegram.running, sent: telegram.sent },
      halted: status.halted,
      exchange: spotMode(process.env),
      halt_reason: status.halt_reason,
      locked: status.locked,
      lock_reason: status.lock_reason,
      errors: status.last_error ? [status.last_error] : []
    });
    return;
  }
  if (pathname === '/api/agents/status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    const status = runtime.status();
    const gemini = statusPayload();
    sendJSON(res, 200, {
      mode: status.mode,
      trading_mode: 'PAPER_ONLY',
      runtime: status.read_only ? 'READ_ONLY' : (status.running ? 'ACTIVE' : 'IDLE'),
      live: false,
      live_armed: false,
      policy_id: status.policy_id,
      as_of: new Date(clock.nowMs()).toISOString(),
      paused: status.paused,
      halted: status.halted,
      exchange: spotMode(process.env),
      roles: status.roles,
      active_roles: status.active_roles,
      total_roles: status.total_roles,
      weights: status.weights,
      data_via: status.data_via,
      data_notes: status.data_notes,
      equity: status.equity,
      trades: status.trades,
      wins: status.wins,
      last_decision: status.last_decision,
      gemini: {
        label: gemini.keys_present ? 'GEMINI_LITE_READY' : 'GEMINI_KEYS_EMPTY',
        keys_present: gemini.keys_present,
        model: gemini.model,
        slots: gemini.slots
      }
    });
    return;
  }
  if (pathname === '/api/market/klines') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    marketKlines(new URL(raw, 'http://localhost')).then((out) => sendJSON(res, 200, out))
      .catch((e) => sendJSON(res, 502, { error: redact(String((e && e.message) || e)) }));
    return;
  }
  if (pathname === '/api/exchange/account') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    if (!isLoopback(req)) { sendJSON(res, 403, { error: 'LOOPBACK_ONLY' }); return; }
    if (spotMode(process.env).mode !== 'TESTNET') {
      sendJSON(res, 410, { error: 'TESTNET_DISABLED', note: 'THE MT5 HOST IS THE ONLY EXECUTION PATH' });
      return;
    }
    spotTestnetAccount(process.env, fetch, clock.nowMs()).then((out) => {
      sendJSON(res, out.ok ? 200 : 400, out);
    }).catch(() => sendJSON(res, 500, { ok: false, reason: 'ADAPTER_ERROR' }));
    return;
  }
  if (pathname === '/api/exchange/order') {
    if (req.method !== 'POST') { sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' }); return; }
    if (!isLoopback(req)) { sendJSON(res, 403, { error: 'LOOPBACK_ONLY' }); return; }
    if (spotMode(process.env).mode !== 'TESTNET') {
      sendJSON(res, 410, { error: 'TESTNET_DISABLED', note: 'THE MT5 HOST IS THE ONLY EXECUTION PATH' });
      return;
    }
    readJSON(req).then((body) => spotTestnetOrder(body, process.env, fetch, clock.nowMs()))
      .then((out) => sendJSON(res, out.ok ? 200 : 400, out))
      .catch(() => sendJSON(res, 400, { ok: false, reason: 'INVALID_REQUEST' }));
    return;
  }
  if (pathname === '/api/runtime/state') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    const s = runtime.status();
    sendJSON(res, 200, {
      service: 'reybot',
      as_of: new Date(clock.nowMs()).toISOString(),
      runtime: s.read_only ? 'READ_ONLY' : (s.running ? 'ACTIVE' : 'IDLE'),
      mode: s.mode,
      policy_id: s.policy_id,
      equity: s.equity,
      day_start: s.day_start,
      peak: s.peak,
      trades: s.trades,
      wins: s.wins,
      winrate: s.trades > 0 ? (s.wins / s.trades) * 100 : 0,
      positions_open: s.positions_open,
      positions: runtime.positions.filter((p) => p.status === 'OPEN').map((p) => ({
        symbol: p.symbol, side: p.side, qty: p.qty, entry: p.entry,
        stop: p.stop, target: p.target, notional: p.notional, opened_at: p.openedAt,
        phase: p.phase
      })),
      last_trades: runtime.trades.slice(-10).map((t) => ({
        symbol: t.symbol, side: t.side, pnl: t.pnl, reason: t.reason, closed_at: t.closedAt
      })),
      last_decision: s.last_decision || null,
      paper_profile: s.paper_profile || null,
      roles: s.roles.map((r) => ({ id: r.id, status: r.status, runs: r.runs })),
      active_roles: s.active_roles,
      total_roles: s.total_roles,
      weights: s.weights,
      note: 'THE EXECUTION HOST TRADES; EVERY OTHER HOST ONLY SHOWS THIS BOOK'
    });
    return;
  }
  if (pathname === '/api/mt5/state') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    readMt5State().then((state) => {
      sendJSON(res, 200, {
        available: !!state,
        venue: 'MT5 HFM CENT',
        symbol: process.env.MT5_SYMBOL || 'XAUUSDc',
        currency: 'USC',
        live_armed: state && typeof state.live_armed === 'boolean'
          ? state.live_armed
          : String(process.env.MT5_LIVE_ARMED || '').trim().toLowerCase() === 'true',
        state: state || null,
        note: 'READ FROM THE SHARED VOLUME — THE MT5 BRIDGE IS THE ONLY WRITER'
      });
    }).catch(() => sendJSON(res, 500, { available: false }));
    return;
  }
  if (pathname === '/api/market/quote') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    marketQuote().then((out) => sendJSON(res, 200, out)).catch((e) => {
      sendJSON(res, 502, { error: redact(String((e && e.message) || e)) });
    });
    return;
  }
  if (pathname === '/api/gemini/status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    sendJSON(res, 200, statusPayload());
    return;
  }
  if (pathname === '/api/gemini/generate') {
    if (req.method !== 'POST') { sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' }); return; }
    generate(req, res).catch((err) => {
      sendJSON(res, 500, { error: redact(String((err && err.message) || err)) });
    });
    return;
  }
  serveStatic(req, res, pathname).catch(() => {
    send(res, 500, 'SERVER ERROR', 'text/plain; charset=utf-8');
  });
});

let shuttingDown = false;
/* the AI candle brain watcher, started once the runtime is up */
let brain = null;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('REYBOT SERVER · ' + signal + ' · FLUSHING STATE');
  if (brain) brain.stop();
  telegram.stop();
  try { await runtime.stop(); }
  catch (e) { console.error('REYBOT SERVER · FLUSH FAILED — ' + redact(String((e && e.message) || e))); }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => { shutdown('SIGINT'); });
process.on('SIGTERM', () => { shutdown('SIGTERM'); });

server.listen(PORT, HOST, () => {
  const ready = readableSlots().length;
  const seen = slots.filter((slot) => slot.present).length;
  console.log('REYBOT SERVER · ' + HOST + ':' + PORT + ' · ' + ready + '/' + slots.length +
    ' KEY(S) · ' + seen + ' ENV NAME(S) DEFINED · ' + MODEL + ' · LIVE EXECUTION DISABLED');
  runtime.start().then(async (status) => {
    /* read on demand, not once: the guest writes its book as it trades, so a
       snapshot taken at boot would answer /status with yesterday's numbers */
    telegram.mt5 = async () => {
      const s = await readMt5State();
      if (!s) return { available: false };
      const book = s.state || {};
      const account = book.account || {};
      return Object.assign({}, account, {
        available: true,
        symbol: s.symbol || account.symbol,
        live_armed: s.live_armed === true || book.live_armed === true,
        trades_today: book.trades_today || 0,
        win_streak: book.win_streak || 0,
        best_win_streak: book.best_win_streak || 0,
        target_streak: book.target_streak || 5,
        last_error: book.last_error || ''
      });
    };
    if (status && status.locked) {
      console.error('REYBOT SERVER · PAPER RUNTIME LOCKED — ' + status.lock_reason);
      return null;
    }
    /* the AI candle brain: one Gemini/Groq read per closed M1 candle the
       adapter drops into the share; the paper runtime's router answers it */
    brain = startBrain(runtime, MT5_STATE, (line) =>
      console.log('REYBOT BRAIN · ' + redact(String(line))));
    return telegram.start();
  }).catch((e) => {
    console.error('REYBOT SERVER · STARTUP FAILED — ' + redact(String((e && e.message) || e)));
  });
});
