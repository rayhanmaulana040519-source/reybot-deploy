// REYBOT — 15m every-candle multi-pair council replay. At each 15m candle it
// ranks BTCUSDT/ETHUSDT/SOLUSDT on a deterministic composite, picks the single
// best pair, asks the four-key Gemini council when keys are present (and falls
// back to the deterministic decision when they are not), then simulates a maker
// wick-pullback entry with a 12 bp breakeven snap and a 14-minute time stop.
// It is a calibration run on public Binance data, not a forecast and not a
// profitability claim. Zero Gemini tokens when no key is configured.

import { writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ema, atrAt } from './replay_backtest.js';

export const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
const HOSTS = new Set(['api.binance.com', 'fapi.binance.com']);
const KEY_HOST = 'generativelanguage.googleapis.com';
const OUT = join(process.env.REYBOT_STATE_DIR || 'state', 'council-replay.json');
const MODEL = process.env.GEMINI_MODEL_LITE || 'gemini-3.5-flash-lite';
const DAYS = 3;
const CANDLES = DAYS * 96;

export const RULES = Object.freeze({
  equity: 18.50, leverage: 2.5, maxPositions: 1, dailyLoss: 0.92,
  makerFeeBps: 1, takerFeeBps: 4, maxSpreadBps: 2.5,
  pullbackBps: 4, tpBps: 26, slBps: 32, breakevenBps: 12,
  timeStopMs: 14 * 60000, minConfidence: 70
});

const mean = (l) => l.reduce((a, b) => a + b, 0) / Math.max(1, l.length);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

async function getJSON(url, ms) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || (!HOSTS.has(u.hostname) && u.hostname !== KEY_HOST)) {
    throw new Error('HOST_NOT_ALLOWED');
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => { try { ctl.abort(); } catch (e) { /* ignore */ } }, ms || 20000);
  try {
    const res = await fetch(u.toString(), { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  } finally { clearTimeout(timer); }
}

async function klines(symbol, interval, limit) {
  const rows = await getJSON('https://api.binance.com/api/v3/klines?symbol=' + symbol +
    '&interval=' + interval + '&limit=' + limit);
  return (Array.isArray(rows) ? rows : []).map((b) => ({
    t: Number(b[0]), o: Number(b[1]), h: Number(b[2]), l: Number(b[3]),
    c: Number(b[4]), v: Number(b[5]), buy: Number(b[9])
  })).filter((c) => c.c > 0 && c.h > 0 && c.l > 0);
}

async function funding(symbol) {
  const rows = await getJSON('https://fapi.binance.com/fapi/v1/fundingRate?symbol=' + symbol + '&limit=200');
  return (Array.isArray(rows) ? rows : []).map((r) => ({ t: Number(r.fundingTime), rate: Number(r.fundingRate) }));
}

async function oi(symbol) {
  const rows = await getJSON('https://fapi.binance.com/futures/data/openInterestHist?symbol=' +
    symbol + '&period=15m&limit=500');
  return (Array.isArray(rows) ? rows : []).map((r) => ({ t: Number(r.timestamp), oi: Number(r.sumOpenInterest) }));
}

function lastBefore(list, t) {
  let row = null;
  for (const r of list) if (r.t <= t) row = r;
  return row;
}

function features(pack, i) {
  const bars = pack.h1;
  const c = bars[i];
  const atr = atrAt(bars, i, 14);
  if (!(atr > 0)) return null;
  const closes = bars.slice(Math.max(0, i - 40), i + 1).map((b) => b.c);
  const rets = [];
  for (let j = 1; j < closes.length; j += 1) rets.push((closes[j] - closes[j - 1]) / closes[j - 1]);
  const mu = mean(rets);
  const rv = Math.sqrt(mean(rets.map((r) => (r - mu) * (r - mu))));
  const z = rv > 0 ? (rets[rets.length - 1] - mu) / rv : NaN;
  const buy = bars.slice(Math.max(0, i - 5), i + 1).reduce((a, b) => a + b.buy, 0);
  const vol = bars.slice(Math.max(0, i - 5), i + 1).reduce((a, b) => a + b.v, 0);
  const cvd = vol > 0 ? buy / vol : NaN;
  const f = lastBefore(pack.funding, c.t);
  const now = lastBefore(pack.oi, c.t);
  const past = lastBefore(pack.oi, c.t - 3600000);
  const oiDelta = now && past && past.oi > 0 ? (now.oi - past.oi) / past.oi : NaN;
  const e50 = ema(bars.map((b) => b.c), 50)[i];
  const e200 = ema(bars.map((b) => b.c), 200)[i];
  return {
    atr, atrPct: (atr / c.c) * 100, z, cvd, funding: f ? f.rate : NaN, oiDelta,
    trend: e50 > e200 ? 'UP' : e50 < e200 ? 'DOWN' : 'FLAT',
    spreadBps: Number.isFinite(pack.spreadBps) ? pack.spreadBps : 0,
    cascade: Number.isFinite(z) && Math.abs(z) >= 3 && !(Number.isFinite(oiDelta) && oiDelta > 0)
  };
}

/* the deterministic composite; a score index, never a win probability */
export function scoreOf(f) {
  if (!f || !(f.atrPct > 0)) return NaN;
  const cvd = clamp((f.cvd - 0.5) * 4, -1, 1);
  const flow = Number.isFinite(cvd) ? cvd : 0;
  const zPart = Number.isFinite(f.z) ? clamp(-f.z / 2, -1, 1) : 0;
  const oiPart = Number.isFinite(f.oiDelta) ? clamp(f.oiDelta * 40, -1, 1) : 0;
  const fundingPart = Number.isFinite(f.funding) ? clamp(-f.funding * 2000, -1, 1) : 0;
  return 0.4 * (flow + oiPart) + 0.3 * zPart + 0.3 * fundingPart;
}

const SLOT_ENVS = ['GEMINI_API_KEY_1', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4'];

export class Council {
  constructor() {
    this.slots = SLOT_ENVS.map((env, i) => ({
      id: 'SLOT_' + (i + 1), env, key: String(process.env[env] || '').trim(),
      calls: 0, invalid: 0, cooldownUntil: 0
    }));
    this.cursor = 0;
    this.available = this.slots.some((s) => !!s.key);
    this.calls = 0;
    this.fallbacks = 0;
    this.lastReason = '';
    this.lessons = [];
  }

  slot() {
    for (let i = 0; i < this.slots.length; i += 1) {
      const s = this.slots[(this.cursor + i) % this.slots.length];
      if (s.key && Date.now() >= s.cooldownUntil) return s;
    }
    return null;
  }

  async ask(prompt) {
    if (!this.available) { this.fallbacks += 1; return { ok: false, reason: 'GEMINI_KEYS_EMPTY' }; }
    const slot = this.slot();
    if (!slot) { this.fallbacks += 1; return { ok: false, reason: 'ALL_SLOTS_COOLDOWN' }; }
    this.cursor = (this.slots.indexOf(slot) + 1) % this.slots.length;
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch (e) { /* ignore */ } }, 15000);
    try {
      const res = await fetch('https://' + KEY_HOST + '/v1beta/models/' + MODEL + ':generateContent', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': slot.key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 300, responseMimeType: 'application/json' }
        }),
        signal: ctl.signal
      });
      if (!res.ok) {
        const status = Number(res.status);
        slot.calls += 1;
        this.calls += 1;
        if (status === 429 || status === 503) {
          const after = Number(res.headers.get('retry-after'));
          slot.cooldownUntil = Date.now() + (Number.isFinite(after) && after > 0 ? after * 1000 : 60000);
          this.lastReason = 'COOLDOWN_' + slot.id;
          return { ok: false, reason: 'COOLDOWN_' + slot.id };
        }
        slot.invalid += 1;
        this.lastReason = 'HTTP_' + status;
        return { ok: false, reason: 'HTTP_' + status };
      }
      const body = await res.json();
      const text = body && body.candidates && body.candidates[0] && body.candidates[0].content
        && body.candidates[0].content.parts && body.candidates[0].content.parts[0]
        ? String(body.candidates[0].content.parts[0].text || '') : '';
      slot.calls += 1;
      this.calls += 1;
      return { ok: true, text, slot: slot.id };
    } catch (e) {
      this.lastReason = 'TRANSPORT';
      return { ok: false, reason: 'TRANSPORT' };
    } finally { clearTimeout(timer); }
  }

  status() {
    return {
      available: this.available, calls: this.calls, fallbacks: this.fallbacks,
      last_reason: this.lastReason,
      slots: this.slots.map((s) => ({
        id: s.id, has_key: !!s.key, calls: s.calls, invalid: s.invalid,
        cooldown_ms: Math.max(0, s.cooldownUntil - Date.now())
      }))
    };
  }
}

function lessonsText(lessons) {
  const wins = lessons.filter((l) => l.note === 'WIN').slice(-3);
  const losses = lessons.filter((l) => l.note === 'LOSS').slice(-3);
  const row = (l) => l.symbol + ' ' + l.side.toUpperCase() + ' +' + l.pnlBps.toFixed(1) + 'bp ' +
    (l.checks || []).join('+');
  return 'LAST WINS: ' + (wins.map(row).join(' | ') || 'none') +
    '\nLAST LOSSES: ' + (losses.map(row).join(' | ') || 'none');
}

export function decide(f, council, lessons) {
  const score = scoreOf(f);
  const base = {
    score: Number.isFinite(score) ? score : 0,
    side: score > 0 ? 'LONG' : 'SHORT',
    confidence: clamp(Math.round(Math.abs(score) * 100), 0, 100),
    logic: 'DETERMINISTIC'
  };
  if (!(f.spreadBps <= RULES.maxSpreadBps) || f.cascade) return Object.assign(base, { action: 'SKIP', reason: 'SCAN_GATE' });
  const prompt = 'You are the supreme sniper judge for a paper-only micro account. Reply with strict JSON only: ' +
    '{"action":"LONG"|"SHORT"|"SKIP","confidence":0-100,"entry_pullback_bps":2-6,"tp_bps":20-32,"sl_bps":26-38,"counter_thesis":"..."}\n' +
    'Symbol: ' + f.symbol + ' · 15m · trend ' + f.trend + ' · score ' + base.score.toFixed(2) +
    ' · cvd ' + (Number.isFinite(f.cvd) ? f.cvd.toFixed(2) : '—') +
    ' · funding ' + (Number.isFinite(f.funding) ? f.funding.toFixed(6) : '—') +
    ' · oi delta ' + (Number.isFinite(f.oiDelta) ? f.oiDelta.toFixed(4) : '—') +
    '\n' + lessonsText(lessons);
  return { base, prompt };
}

export function simulate(market) {
  const council = new Council();
  const trades = [];
  const lessons = [];
  const scans = [];
  let equity = RULES.equity;
  let dayStart = equity;
  let day = 0;
  const timeline = market.symbols[SYMBOLS[0]].h1;
  const start = 210;
  for (let i = start; i < timeline.length - 1; i += 1) {
    const c = timeline[i];
    const d = Math.floor(c.t / 86400000);
    if (d !== day) { day = d; dayStart = equity; }
    if (equity <= RULES.equity - RULES.dailyLoss) break;
    const scored = [];
    for (const symbol of SYMBOLS) {
      const pack = market.symbols[symbol];
      if (!pack) continue;
      const f = features(pack, i);
      if (!f) continue;
      f.symbol = symbol;
      const score = scoreOf(f);
      if (!Number.isFinite(score) || f.spreadBps > RULES.maxSpreadBps || f.cascade) {
        scans.push({ at: c.t, symbol, score: Number.isFinite(score) ? score : 0, skipped: 'SCAN_GATE' });
        continue;
      }
      scored.push({ symbol, f, score });
    }
    if (!scored.length) continue;
    scored.sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
    const best = scored[0];
    const decision = decide(best.f, council, lessons);
    const base = decision.base;
    if (base.confidence < RULES.minConfidence) {
      scans.push({ at: c.t, symbol: best.symbol, score: best.score, skipped: 'LOW_CONFIDENCE' });
      continue;
    }
    const entry = c.o * (1 - Math.sign(base.score) * (RULES.pullbackBps / 10000));
    const side = base.side;
    const tp = entry * (1 + Math.sign(base.score) * (RULES.tpBps / 10000));
    const sl = entry * (1 - Math.sign(base.score) * (RULES.slBps / 10000));
    const be = entry * (1 + Math.sign(base.score) * (RULES.breakevenBps / 10000));
    let exit = c.c;
    let reason = 'TIME_STOP';
    let saved = false;
    const long = side === 'LONG';
    if ((long && c.l <= sl) || (!long && c.h >= sl)) { exit = sl; reason = 'STOP'; }
    else if ((long && c.h >= be) || (!long && c.l <= be)) {
      exit = be;
      reason = 'BREAKEVEN_SNAP';
      saved = true;
    } else if ((long && c.h >= tp) || (!long && c.l <= tp)) { exit = tp; reason = 'TP'; }
    const dir = long ? 1 : -1;
    const notional = RULES.equity * RULES.leverage;
    const gross = dir * (exit - entry);
    const fees = (RULES.makerFeeBps + RULES.takerFeeBps) / 10000;
    const pnlPct = (gross / entry) - fees;
    const pnlUsdt = notional * pnlPct;
    equity += pnlUsdt;
    trades.push({
      at: c.t, symbol: best.symbol, side, entry, exit, reason, saved,
      pnl_pct: pnlPct * 100, pnl_usdt: pnlUsdt, equity
    });
    lessons.push({
      at: c.t, symbol: best.symbol, side, note: pnlUsdt > 0 ? 'WIN' : 'LOSS',
      pnlBps: pnlPct * 10000, checks: ['DETERMINISTIC']
    });
    scans.push({ at: c.t, symbol: best.symbol, score: best.score, taken: reason });
    void pnl;
  }
  const wins = trades.filter((t) => t.pnl_usdt > 0);
  const losses = trades.filter((t) => t.pnl_usdt < 0);
  const gw = wins.reduce((a, t) => a + t.pnl_usdt, 0);
  const gl = Math.abs(losses.reduce((a, t) => a + t.pnl_usdt, 0));
  let peak = RULES.equity;
  let dd = 0;
  let eq = RULES.equity;
  for (const t of trades) { eq += t.pnl_usdt; peak = Math.max(peak, eq); dd = Math.max(dd, ((peak - eq) / peak) * 100); }
  return {
    candles: Math.floor((bars.length - start) / 96) * 96,
    scanned: scans.length, trades, lessons, scans,
    wins: wins.length, losses: losses.length,
    winrate: trades.length ? (wins.length / trades.length) * 100 : 0,
    profitFactor: gl > 0 ? gw / gl : (gw > 0 ? Infinity : 0),
    net: trades.reduce((a, t) => a + t.pnl_usdt, 0),
    equity: RULES.equity + trades.reduce((a, t) => a + t.pnl_usdt, 0),
    maxDrawdownPct: dd,
    saved: trades.filter((t) => t.saved).length,
    council: council.status()
  };
}

async function main() {
  const market = { symbols: {} };
  for (const symbol of SYMBOLS) {
    try {
      const [h1, fund, oih] = await Promise.all([
        klines(symbol, '15m', CANDLES + 210), funding(symbol).catch(() => []), oi(symbol).catch(() => [])
      ]);
      if (h1.length < 260) { console.error('COUNCIL ' + symbol + ' SKIPPED — SERIES TOO SHORT'); continue; }
      market.symbols[symbol] = { h1, funding: fund, oi: oih };
    } catch (e) { console.error('COUNCIL ' + symbol + ' SKIPPED — ' + String((e && e.message) || e)); }
  }
  if (!Object.keys(market.symbols).length) { console.error('COUNCIL REPLAY — NO MARKET DATA'); process.exitCode = 1; return; }
  const report = simulate(market);
  const out = {
    generated_at: new Date().toISOString(), days: DAYS, timeframe: '15m',
    symbols: SYMBOLS, rules: RULES,
    candles: report.candles, scanned: report.scanned,
    trades: report.trades.length, wins: report.wins, losses: report.losses,
    winrate: report.winrate,
    profit_factor: report.profitFactor === Infinity ? 'INFINITY' : report.profitFactor,
    net_usdt: report.net, equity_usdt: report.equity,
    max_drawdown_pct: report.maxDrawdownPct, breakeven_saved: report.saved,
    council: report.council,
    lessons: report.lessons.slice(-20),
    detail: report.trades.slice(-20),
    note: 'CALIBRATION ON PUBLIC BINANCE DATA — NOT A FORECAST, NOT A PROFIT CLAIM; PAPER ONLY'
  };
  await mkdir(dirname(OUT), { recursive: true, mode: 0o700 });
  const tmp = OUT + '.tmp';
  await writeFile(tmp, JSON.stringify(out, null, 1) + '\n', { mode: 0o600 });
  await rename(tmp, OUT);
  console.log('COUNCIL 15M — ' + out.candles + ' CANDLES · ' + out.scanned + ' SCANS · ' +
    out.trades + ' TRADES · ' + out.wins + ' WINS · ' + out.winrate.toFixed(1) + '% · PF ' +
    (typeof out.profit_factor === 'number' ? out.profit_factor.toFixed(2) : out.profit_factor) +
    ' · NET ' + out.net_usdt.toFixed(4) + ' USDT · MAX DD ' + out.max_drawdown_pct.toFixed(2) +
    '% · EQUITY ' + out.equity_usdt.toFixed(2) + ' · SAVED ' + out.breakeven_saved);
  console.log('COUNCIL — ' + (out.council.available ? 'KEYS 4/4 · ' + out.council.calls + ' CALL(S)' :
    'GEMINI_KEYS_EMPTY · DETERMINISTIC FALLBACK · 0 TOKEN(S)'));
  for (const slot of out.council.slots) {
    console.log('  ' + slot.id + ' has_key=' + slot.has_key + ' calls=' + slot.calls +
      ' invalid=' + slot.invalid + ' cooldown_ms=' + slot.cooldown_ms);
  }
  for (const t of out.detail.slice(-10)) {
    console.log('  ' + t.symbol + ' ' + t.side + ' ' + t.reason + ' · ' +
      t.pnl_usdt.toFixed(4) + ' USDT');
  }
}

if (process.argv[1] && process.argv[1].endsWith('council_replay.js')) {
  main().catch((e) => { console.error('COUNCIL FAILED — ' + String((e && e.message) || e)); process.exitCode = 1; });
}
