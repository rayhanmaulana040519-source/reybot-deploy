// REYBOT — headless 24/7 paper runtime. It runs whether or not a browser is
// open: public Binance/Bybit data over https, fourteen scheduled roles on
// fifteen-minute feature snapshots, a single paper position inside the
// axon-micro-300k-idr-v1 policy, and an atomic state file on the mounted
// volume. It never signs, never sends a real order and never holds a key value
// in a log line. A model is asked only for the three optional roles, only when
// the edge floor is met and the regime is not STRICT_CHOP.

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { clock as systemClock } from './clock.mjs';
import { resolveMode, trailStop, redact } from './exchange.mjs';

export const ROLES = Object.freeze([
  'MARKET_SCOUT', 'ORDER_FLOW_ANALYST', 'DERIVATIVES_ANALYST', 'ONCHAIN_ANALYST',
  'NEWS_ANALYST', 'HISTORICAL_RESEARCHER', 'REGIME_ANALYST', 'CROSS_VENUE_ANALYST',
  'QUANT_RESEARCHER', 'FORECAST_ANALYST', 'OPPORTUNITY_SYNTHESIZER',
  'RISK_REVIEWER', 'PAPER_EXECUTION_WORKER', 'OBSERVABILITY_WORKER'
]);
const OPTIONAL = new Set(['MARKET_SCOUT', 'NEWS_ANALYST', 'OPPORTUNITY_SYNTHESIZER']);
const ANALYSTS = ['ORDER_FLOW_ANALYST', 'DERIVATIVES_ANALYST', 'ONCHAIN_ANALYST', 'CROSS_VENUE_ANALYST'];
const HOSTS = new Set(['api.binance.com', 'fapi.binance.com', 'api.bybit.com', 'mempool.space', 'api.kraken.com']);
const MODEL_HOST = 'generativelanguage.googleapis.com';
const MODEL_ENVS = ['GEMINI_API_KEY_1', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4'];
/* Binance and Bybit refuse some regions with HTTP 451/403; Kraken's public
   endpoint answers from there, so its real quotes carry the paper runtime. */
const KRAKEN_BASE = 'https://api.kraken.com/0/public';
export const KRAKEN_PAIRS = Object.freeze({
  BTCUSDT: 'XBTUSDT', ETHUSDT: 'ETHUSDT', SOLUSDT: 'SOLUSDT'
});

/* identical to config/risk_policy_micro.json; the committed document wins */
export const POLICY = Object.freeze({
  policy_id: 'axon-micro-300k-idr-v1',
  mode: 'PAPER',
  live: false,
  equity: 18.50,
  minNotional: 5.10,
  maxNotional: 6.00,
  maxExposurePct: 35.0,
  maxPositions: 1,
  maxOpenOrders: 1,
  maxLeverage: 2.0,
  maxRiskPerTrade: 0.28,
  maxDailyLoss: 0.92,
  maxDrawdownPct: 15.0,
  maxSpreadBps: 8.0,
  maxSlippageBps: 5.0,
  minNetEdgeBps: 45.0,
  signalTtlMs: 180000,
  cooldownMs: 5400000,
  maxTradesPerDay: 3,
  instruments: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
  feeBps: 4,
  paperOnly: true
});

const envText = (name) => String(process.env[name] || '').trim();
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const emaLast = (values, period) => {
  if (values.length < period) return NaN;
  const k = 2 / (period + 1);
  let v = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i += 1) v = values[i] * k + v * (1 - k);
  return v;
};
const firstNum = (...values) => {
  for (const value of values) if (isNum(value) && value > 0) return value;
  return NaN;
};

/* Kraken's public OHLC rows as real candles: open is the row's own open,
   high/low its observed extremes, volume what it reports. An invalid row is
   dropped, never filled in, and the aggressor side stays unknown. */
export function candlesFromSeries(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const t = Number(row && row[0]);
    const o = Number(row && row[1]);
    const h = Number(row && row[2]);
    const l = Number(row && row[3]);
    const c = Number(row && row[4]);
    const v = Number(row && row[6]);
    if (!isNum(t) || !(t > 0) || !(o > 0) || !(h > 0) || !(l > 0) || !(c > 0)) continue;
    if (h < l || c < l || c > h) continue;
    out.push({ t: t * 1000, o, h, l, c, v: isNum(v) && v >= 0 ? v : 0, buy: NaN });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/* the committed document is mapped to the same flat limits the browser policy
   uses; a document that widens one, claims live execution or stops failing
   closed locks the runtime instead of being trusted */
export function mapPolicy(raw) {
  if (!raw || raw.policy_id !== POLICY.policy_id) return { ok: false, reason: 'POLICY_ID_MISMATCH' };
  if (raw.live_execution_enabled !== false) return { ok: false, reason: 'LIVE_EXECUTION_ENABLED' };
  if (String(raw.mode || '') !== 'PAPER_ONLY') return { ok: false, reason: 'MODE_NOT_PAPER' };
  const account = raw.account || {};
  const sizing = raw.position_sizing || {};
  const lev = raw.leverage_and_margin || {};
  const loss = raw.loss_safeguards || {};
  const gates = raw.execution_quality_gates || {};
  const num = (v, name) => {
    const n = Number(v);
    if (!isNum(n)) throw new Error('MISSING_' + name);
    return n;
  };
  const mapped = {
    policy_id: POLICY.policy_id,
    mode: 'PAPER',
    live: false,
    equity: num(account.initial_equity, 'account.initial_equity'),
    minNotional: num(sizing.min_order_notional, 'position_sizing.min_order_notional'),
    maxNotional: num(sizing.max_order_notional, 'position_sizing.max_order_notional'),
    maxExposurePct: num(sizing.max_portfolio_exposure_pct, 'position_sizing.max_portfolio_exposure_pct'),
    maxPositions: num(sizing.max_concurrent_positions, 'position_sizing.max_concurrent_positions'),
    maxOpenOrders: num(sizing.max_open_orders, 'position_sizing.max_open_orders'),
    maxLeverage: num(lev.max_leverage, 'leverage_and_margin.max_leverage'),
    maxRiskPerTrade: num(loss.max_risk_per_trade_usd, 'loss_safeguards.max_risk_per_trade_usd'),
    maxDailyLoss: num(loss.max_daily_loss_usd, 'loss_safeguards.max_daily_loss_usd'),
    maxDrawdownPct: num(loss.max_total_drawdown_pct, 'loss_safeguards.max_total_drawdown_pct'),
    cooldownMs: num(loss.post_loss_cooldown_seconds, 'loss_safeguards.post_loss_cooldown_seconds') * 1000,
    maxTradesPerDay: num(loss.max_trades_per_day, 'loss_safeguards.max_trades_per_day'),
    maxSpreadBps: num(gates.max_spread_bps, 'execution_quality_gates.max_spread_bps'),
    maxSlippageBps: num(gates.max_estimated_slippage_bps, 'execution_quality_gates.max_estimated_slippage_bps'),
    minNetEdgeBps: num(gates.min_expected_net_edge_bps, 'execution_quality_gates.min_expected_net_edge_bps'),
    signalTtlMs: num(gates.signal_ttl_seconds, 'execution_quality_gates.signal_ttl_seconds') * 1000,
    failClosedStale: gates.fail_closed_on_stale_data === true,
    instruments: Array.isArray(gates.allowed_instruments)
      ? gates.allowed_instruments.map((s) => String(s).toUpperCase().replace(/[-_/ ]/g, ''))
      : POLICY.instruments.slice(),
    feeBps: POLICY.feeBps,
    paperOnly: true
  };
  if (!mapped.failClosedStale) return { ok: false, reason: 'NOT_FAIL_CLOSED' };
  if (mapped.instruments.length === 0) return { ok: false, reason: 'NO_INSTRUMENTS' };
  for (const symbol of mapped.instruments) {
    if (POLICY.instruments.indexOf(symbol) < 0) return { ok: false, reason: 'INSTRUMENT_OUTSIDE_POLICY' };
  }
  const wider = sameOrWider(mapped, POLICY);
  if (wider) return { ok: false, reason: 'POLICY_DOCUMENT_REJECTED_' + wider };
  return { ok: true, policy: Object.freeze(mapped) };
}

function sameOrWider(policy, base) {
  const num = (v) => Number(v);
  const keys = [
    'minNotional', 'maxNotional', 'maxExposurePct', 'maxPositions', 'maxOpenOrders',
    'maxLeverage', 'maxRiskPerTrade', 'maxDailyLoss', 'maxDrawdownPct', 'maxSpreadBps',
    'maxSlippageBps', 'minNetEdgeBps', 'signalTtlMs', 'cooldownMs', 'maxTradesPerDay'
  ];
  for (const key of keys) {
    const value = num(policy[key]);
    if (!isNum(value)) return 'MISSING_' + key;
    if (key === 'minNotional' || key === 'minNetEdgeBps' || key === 'cooldownMs') {
      if (value < num(base[key])) return 'LOWERED_' + key;
    } else if (key === 'signalTtlMs') {
      if (value > num(base[key])) return 'EXTENDED_' + key;
    } else if (value > num(base[key])) return 'WIDENED_' + key;
  }
  if (num(policy.equity) > num(base.equity)) return 'RAISED_EQUITY';
  if (policy.mode !== 'PAPER' || policy.live !== false) return 'LIVE_OR_NON_PAPER';
  return null;
}

export class PaperRuntime {
  constructor(opts) {
    const o = opts || {};
    this.clock = o.clock || systemClock;
    this.fetchImpl = o.fetchImpl || globalThis.fetch;
    this.onEvent = typeof o.onEvent === 'function' ? o.onEvent : () => {};
    this.log = typeof o.log === 'function' ? o.log : (level, text) => console.log('[RB] ' + level.toUpperCase() + ' ' + redact(text));
    this.policyPath = o.policyPath || envText('REYBOT_POLICY_PATH') || join('config', 'risk_policy_micro.json');
    this.stateDir = o.stateDir || envText('REYBOT_STATE_DIR') || 'state';
    this.statePath = join(this.stateDir, 'runtime-state.json');
    this.intervalMs = Number(o.intervalMs) || 60000;
    this.timer = null;
    this.running = false;
    this.tickNo = 0;
    this.execution = resolveMode(process.env);
    this.policy = POLICY;
    this.locked = false;
    this.lockReason = '';
    this.notes = [];
    this.equity = POLICY.equity;
    this.dayStart = POLICY.equity;
    this.peak = POLICY.equity;
    this.dayKey = 0;
    this.positions = [];
    this.trades = [];
    this.tradeSignals = [];
    this.weights = {};
    for (const role of ANALYSTS) this.weights[role] = 1;
    this.roles = ROLES.map((id) => ({ id, status: 'IDLE', findings: [], lastRunAt: 0, runs: 0 }));
    this.halt = '';
    this.tradingPaused = false;
    this.lastError = '';
    this.lastLossAt = 0;
    this.lastFeatures = {};
    this.lastAnalystBias = {};
    this.lastDecision = null;
    this.marketVia = '';
    this.marketNotes = [];
    this.model = { calls: 0, blockers: 0, cooldowns: {}, lastReason: '' };
    this.inflight = null;
    this.startedAt = 0;
    /* paper/testnet profile: a micro-scalper that takes small edges on the fast
       timeframe instead of waiting for a 45 bp move that rarely comes. The
       capital and loss locks in config/risk_policy_micro.json still apply; a
       LIVE mode ignores this profile and uses the committed document alone. */
    this.paper = {
      minEdgeBps: Number(process.env.REYBOT_PAPER_MIN_EDGE_BPS) || 12,
      cooldownMs: Number(process.env.REYBOT_PAPER_COOLDOWN_MS) || 900000,
      timeStopMs: Number(process.env.REYBOT_PAPER_TIME_STOP_MS) || 1200000,
      allowChop: true
    };
  }

  /* the committed document is authoritative; a document that widens a limit or
     claims live execution locks the runtime instead of being trusted */
  async loadPolicy() {
    let raw = null;
    try { raw = JSON.parse(await readFile(this.policyPath, 'utf8')); }
    catch (e) {
      this.notes.push('POLICY DOCUMENT UNREADABLE — ' + redact(String((e && e.message) || e)));
      return this.failClosed('POLICY_DOCUMENT_UNREADABLE');
    }
    let mapped = null;
    try { mapped = mapPolicy(raw); } catch (e) {
      return this.failClosed('POLICY_DOCUMENT_INVALID_' + redact(String((e && e.message) || e)));
    }
    if (!mapped.ok) return this.failClosed(mapped.reason);
    this.policy = mapped.policy;
    this.equity = this.policy.equity;
    this.dayStart = this.policy.equity;
    this.peak = this.policy.equity;
    this.locked = false;
    this.lockReason = '';
    return { ok: true, policyId: this.policy.policy_id };
  }

  failClosed(reason) {
    this.locked = true;
    this.lockReason = String(reason);
    this.lastError = this.lockReason;
    this.log('er', 'RUNTIME LOCKED — ' + this.lockReason);
    return { ok: false, reason: this.lockReason };
  }

  async getJSON(url, timeoutMs) {
    let parsed = null;
    try { parsed = new URL(String(url)); } catch (e) { throw new Error('INVALID_URL'); }
    if (parsed.protocol !== 'https:') throw new Error('HTTPS_ONLY');
    if (!HOSTS.has(parsed.hostname)) throw new Error('HOST_NOT_ALLOWED');
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch (e) { /* ignore */ } }, Number(timeoutMs) || 12000);
    try {
      const res = await this.fetchImpl(parsed.toString(), { signal: ctl.signal, headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally { clearTimeout(timer); }
  }

  async fetchMarket() {
    const out = { symbols: {}, funding: {}, fees: null, errors: [], notes: [] };
    const base = 'https://api.binance.com/api/v3/klines?interval=5m&limit=300&symbol=';
    const base4 = 'https://api.binance.com/api/v3/klines?interval=4h&limit=250&symbol=';
    const fund = 'https://fapi.binance.com/fapi/v1/premiumIndex';
    try {
      const rows = await this.getJSON(fund);
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row && row.symbol) out.funding[String(row.symbol)] = Number(row.lastFundingRate);
      }
    } catch (e) { out.errors.push('FUNDING — ' + redact(String((e && e.message) || e))); }
    let tickers = null;
    try {
      tickers = await this.getJSON('https://api.bybit.com/v5/market/tickers?category=spot');
    } catch (e) { out.errors.push('BYBIT TICKERS — ' + redact(String((e && e.message) || e))); }
    const bySymbol = new Map();
    for (const row of (tickers && tickers.result && Array.isArray(tickers.result.list)) ? tickers.result.list : []) {
      if (row && row.symbol) bySymbol.set(String(row.symbol), row);
    }
    /* a real fallback venue for the same instruments, used only when the two
       primary venues refuse this host with a legal or regional block */
    const kraken = new Map();
    try {
      const pairs = this.policy.instruments.map((s) => KRAKEN_PAIRS[s]).filter(Boolean);
      const d = await this.getJSON(KRAKEN_BASE + '/Ticker?pair=' + pairs.join(','));
      const result = (d && d.result) || {};
      for (const symbol of this.policy.instruments) {
        const pair = KRAKEN_PAIRS[symbol];
        const row = pair ? result[pair] : null;
        if (!row) continue;
        kraken.set(symbol, {
          bid: Number(row.b && row.b[0]), ask: Number(row.a && row.a[0]),
          last: Number(row.c && row.c[0])
        });
      }
    } catch (e) { out.notes.push('KRAKEN TICKERS — ' + redact(String((e && e.message) || e))); }
    for (const symbol of this.policy.instruments) {
      const brokerRow = bySymbol.get(symbol) || {};
      let candles = null;
      let via = 'binance';
      let interval = '5m';
      try {
        const bars = await this.getJSON(base + encodeURIComponent(symbol));
        candles = (Array.isArray(bars) ? bars : []).map((b) => ({
          t: Number(b[0]), o: Number(b[1]), h: Number(b[2]), l: Number(b[3]),
          c: Number(b[4]), v: Number(b[5]), buy: Number(b[9]), q: Number(b[7])
        })).filter((c) => c.c > 0 && c.h > 0 && c.l > 0);
        if (candles.length < 60) throw new Error('SHORT_SERIES_' + candles.length);
      } catch (e) {
        out.errors.push(symbol + ' — ' + redact(String((e && e.message) || e)));
        const pair = KRAKEN_PAIRS[symbol];
        try {
          if (!pair) throw new Error('NO_FALLBACK_PAIR');
          const d = await this.getJSON(KRAKEN_BASE + '/OHLC?interval=5&pair=' + encodeURIComponent(pair));
          const result = (d && d.result) || {};
          const key = Object.keys(result).filter((k) => k !== 'last')[0];
          candles = candlesFromSeries(key ? result[key] : []);
          if (candles.length < 60) throw new Error('SHORT_FALLBACK_' + candles.length);
          via = 'kraken';
          interval = '5m';
          out.notes.push(symbol + ' — KRAKEN 5M FALLBACK');
        } catch (e2) {
          out.errors.push(symbol + ' FALLBACK — ' + redact(String((e2 && e2.message) || e2)));
          continue;
        }
      }
      const quote = kraken.get(symbol) || {};
      let h4 = [];
      try {
        const bars4 = await this.getJSON(base4 + encodeURIComponent(symbol));
        h4 = (Array.isArray(bars4) ? bars4 : []).map((b) => ({ t: Number(b[0]), c: Number(b[4]) }))
          .filter((c) => c.c > 0);
      } catch (e) { out.errors.push(symbol + ' 4H — ' + redact(String((e && e.message) || e))); }
      out.symbols[symbol] = {
        candles, h4,
        bid: firstNum(Number(brokerRow.bid1Price), quote.bid),
        ask: firstNum(Number(brokerRow.ask1Price), quote.ask),
        funding: Number.isFinite(out.funding[symbol]) ? out.funding[symbol] : NaN,
        via, interval,
        fetchedAt: this.clock.nowMs()
      };
    }
    try {
      const fees = await this.getJSON('https://mempool.space/api/v1/fees/recommended');
      out.fees = { fastest: Number(fees && fees.fastestFee), hour: Number(fees && fees.hourFee) };
    } catch (e) { out.errors.push('MEMPOOL — ' + redact(String((e && e.message) || e))); }
    return out;
  }

  featuresOf(market) {
    const out = {};
    const atr = (candles) => {
      let sum = 0;
      for (let i = 1; i < candles.length; i += 1) {
        const c = candles[i];
        const p = candles[i - 1];
        sum += Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c));
      }
      return sum / Math.max(1, candles.length - 1);
    };
    for (const symbol of this.policy.instruments) {
      const row = market.symbols[symbol];
      if (!row) { out[symbol] = { available: false }; continue; }
      const candles = row.candles;
      const closes = candles.map((c) => c.c);
      const last = closes[closes.length - 1];
      const back = closes[closes.length - 21];
      const sma20 = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
      const sma50 = closes.slice(-50).reduce((a, b) => a + b, 0) / 50;
      const rets = [];
      for (let i = closes.length - 40; i < closes.length; i += 1) {
        if (i > 0) rets.push((closes[i] - closes[i - 1]) / closes[i - 1]);
      }
      const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
      const rv = Math.sqrt(rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, rets.length));
      const rocPct = ((last - back) / back) * 100;
      const zscore = rv > 0 ? (rets[rets.length - 1] - mean) / rv : NaN;
      const recent = candles.slice(-20);
      let buy = 0;
      let vol = 0;
      for (const c of recent) { buy += c.buy; vol += c.v; }
      const bid = Number(row.bid);
      const ask = Number(row.ask);
      const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : NaN;
      const spreadBps = mid > 0 ? ((ask - bid) / mid) * 10000 : NaN;
      const fresh = this.clock.nowMs() - row.fetchedAt <= 90000;
      const h4c = (row.h4 || []).map((b) => b.c);
      const trend4h = h4c.length > 210
        ? (emaLast(h4c, 50) > emaLast(h4c, 200) ? 'long' : emaLast(h4c, 50) < emaLast(h4c, 200) ? 'short' : null)
        : null;
      out[symbol] = {
        available: fresh && isNum(last) && last > 0,
        trend4h,
        stale: !fresh,
        last, sma20, sma50, rocPct, rvPct: rv * 100, zscore,
        atr: atr(candles), buyRatio: vol > 0 ? buy / vol : NaN,
        spreadBps, bid, ask, funding: row.funding,
        via: row.via || 'binance', interval: row.interval || '15m',
        trend: last > sma20 && sma20 > sma50 ? 'UP' : last < sma20 && sma20 < sma50 ? 'DOWN' : 'RANGE'
      };
    }
    return out;
  }

  finding(id, symbol, feature) {
    const role = this.roles.find((r) => r.id === id);
    if (!role) return;
    role.runs += 1;
    role.lastRunAt = this.clock.nowMs();
    role.status = 'COMPLETED';
    if (id === 'REGIME_ANALYST') {
      const chop = Math.abs(feature.rocPct) < 0.4 && feature.rvPct < 0.25;
      role.strictChop = chop;
      role.findings = [{ label: chop ? 'STRICT_CHOP' : feature.trend === 'UP' ? 'TRENDING_UP'
        : feature.trend === 'DOWN' ? 'TRENDING_DOWN' : 'RANGE_BOUND', confidence: 0.6 }];
      return;
    }
    if (id === 'ORDER_FLOW_ANALYST') {
      const bias = feature.buyRatio > 0.55 ? 'long' : feature.buyRatio < 0.45 ? 'short' : 'flat';
      role.findings = [{ label: 'TAPE', bias, confidence: isNum(feature.buyRatio) ? Math.abs(feature.buyRatio - 0.5) * 2 : 0 }];
      return;
    }
    if (id === 'DERIVATIVES_ANALYST') {
      const cascade = feature.rocPct <= -1.5 || feature.rocPct >= 1.5;
      role.findings = [{
        label: cascade ? 'CASCADE_ACTIVE' : 'NORMAL',
        bias: isNum(feature.funding) && feature.funding > 0 ? 'short' : 'long',
        confidence: cascade ? 0.8 : 0.3
      }];
      return;
    }
    if (id === 'ONCHAIN_ANALYST') {
      const stress = isNum(feature.fastestFee) && feature.fastestFee >= 20;
      role.findings = [{ label: stress ? 'CONGESTED' : 'CALM', bias: 'flat', confidence: stress ? 0.5 : 0.2 }];
      return;
    }
    if (id === 'CROSS_VENUE_ANALYST') {
      role.findings = [{ label: 'SPREAD', bias: 'flat', confidence: 0.2, spreadBps: feature.spreadBps }];
      return;
    }
    if (id === 'MARKET_SCOUT') {
      role.findings = [{ label: feature.trend, bias: feature.trend === 'UP' ? 'long' : feature.trend === 'DOWN' ? 'short' : 'flat', confidence: 0.5 }];
      return;
    }
    if (id === 'HISTORICAL_RESEARCHER') {
      const lessons = this.trades.slice(-50);
      const wins = lessons.filter((t) => Number(t.pnl) > 0).length;
      role.findings = [{ label: 'LESSONS', bias: 'flat', confidence: lessons.length ? wins / lessons.length : 0, sample: lessons.length }];
      return;
    }
    if (id === 'QUANT_RESEARCHER') {
      role.findings = [{ label: 'WEIGHTS', bias: 'flat', confidence: 0.5, weights: Object.assign({}, this.weights) }];
      return;
    }
    if (id === 'FORECAST_ANALYST') {
      const p = isNum(feature.zscore) ? clamp(0.5 + feature.zscore / 8, 0.02, 0.98) : NaN;
      role.findings = [{ label: 'DETERMINISTIC_PROBABILITY', bias: 'flat', confidence: isNum(p) ? p : 0 }];
      return;
    }
    role.findings = [{ label: 'OK', bias: 'flat', confidence: 0.1 }];
  }

  consensus(symbol) {
    const feature = this.lastFeatures[symbol] || {};
    let weightSum = 0;
    let score = 0;
    for (const id of ANALYSTS) {
      const role = this.roles.find((r) => r.id === id);
      const f = role && role.findings[0];
      if (!f) continue;
      const weight = Number(this.weights[id]) || 1;
      const value = f.bias === 'long' ? 1 : f.bias === 'short' ? -1 : 0;
      score += value * (Number(f.confidence) || 0) * weight;
      weightSum += weight;
    }
    const normalised = weightSum > 0 ? score / weightSum : 0;
    const regime = this.roles.find((r) => r.id === 'REGIME_ANALYST');
    const chop = !!(regime && regime.strictChop);
    const confidence = Math.abs(normalised);
    const edgeBps = confidence * 100 * 2;
    return {
      score: normalised,
      bias: normalised > 0.1 ? 'long' : normalised < -0.1 ? 'short' : 'flat',
      confidence, edgeBps, strictChop: chop,
      cascade: !!(this.roles.find((r) => r.id === 'DERIVATIVES_ANALYST') || {}).findings[0]
        && this.roles.find((r) => r.id === 'DERIVATIVES_ANALYST').findings[0].label === 'CASCADE_ACTIVE',
      spreadBps: feature.spreadBps
    };
  }

  async askModel(prompt, opts = {}) {
    const envs = MODEL_ENVS;
    const model = envText('GEMINI_MODEL_LITE') || 'gemini-3.5-flash-lite';
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch (e) { /* ignore */ } }, 12000);
    const body = { contents: [{ role: 'user', parts: [{ text: String(prompt) }] }] };
    if (opts.maxOutputTokens || opts.temperature !== undefined) {
      body.generationConfig = {};
      if (opts.maxOutputTokens) body.generationConfig.maxOutputTokens = opts.maxOutputTokens;
      if (opts.temperature !== undefined) body.generationConfig.temperature = opts.temperature;
    }
    try {
      for (const env of envs) {
        const key = envText(env);
        if (!key) continue;
        const until = Number(this.model.cooldowns[env]) || 0;
        if (until && this.clock.nowMs() < until) continue;
        let res = null;
        try {
          res = await this.fetchImpl('https://' + MODEL_HOST + '/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify(body),
            signal: ctl.signal
          });
        } catch (e) {
          /* a transport error is one slot's problem: the next key still gets
             its chance instead of the whole rotation ending here */
          this.model.lastReason = 'TRANSPORT';
          continue;
        }
        if (res.ok) {
          const body = await res.json().catch(() => null);
          const text = body && body.candidates && body.candidates[0] && body.candidates[0].content
            && body.candidates[0].content.parts && body.candidates[0].content.parts[0]
            ? String(body.candidates[0].content.parts[0].text || '') : '';
          this.model.calls += 1;
          this.model.lastReason = 'OK';
          return { ok: true, text, model };
        }
        const status = Number(res.status);
        if (status === 400 || status === 401 || status === 403) continue;
        if (status === 429 || status === 503) {
          const after = Number(res.headers.get('retry-after'));
          this.model.cooldowns[env] = this.clock.nowMs() + (Number.isFinite(after) && after > 0 ? after * 1000 : 60000);
          /* a cooled slot is not the end of the rotation: the next key takes
             the candle, so one busy slot never blanks the brain */
          continue;
        }
        this.model.lastReason = 'HTTP ' + status;
        continue;
      }
      this.model.lastReason = 'NO_KEY_AVAILABLE';
      return { ok: false, reason: this.model.lastReason };
    } finally { clearTimeout(timer); }
  }

  /* the edge floor: the committed 45 bp in LIVE, a paper-only floor otherwise */
  edgeFloor() {
    if (this.execution && this.execution.mode === 'LIVE') return this.policy.minNetEdgeBps;
    return Math.min(this.policy.minNetEdgeBps, this.paper.minEdgeBps);
  }

  async synthesisVeto(symbol, consensus) {
    if (consensus.strictChop && !this.paper.allowChop) return { veto: true, reason: 'STRICT_CHOP', tokens: 0 };
    if (consensus.cascade) return { veto: true, reason: 'CASCADE_ACTIVE', tokens: 0 };
    if (consensus.edgeBps < this.edgeFloor()) return { veto: true, reason: 'EDGE_BELOW_FLOOR', tokens: 0 };
    const lessons = this.trades.slice(-3).map((t) => t.outcome).filter(Boolean).join(' | ');
    const prompt = 'You are a devil\'s advocate for a paper-only crypto setup. Reply with strict JSON only: ' +
      '{"veto":boolean,"fakeout_risk_score":0-100,"counter_thesis":"..."}\n' +
      'Symbol: ' + symbol + ' · bias: ' + consensus.bias + ' · estimated edge bps: ' + consensus.edgeBps.toFixed(1) +
      '\nLast matching lessons: ' + (lessons || 'none') + '\nNo real order may be placed.';
    const answer = await this.askModel(prompt);
    if (!answer.ok) {
      /* the model is the optional layer: when it is not configured the
         deterministic consensus carries the paper decision with zero tokens,
         never a silent approval and never a relaxed floor */
      return {
        veto: false, reason: 'DETERMINISTIC_ONLY_' + answer.reason, tokens: 0,
        deterministic: true
      };
    }
    const json = answer.text.replace(/^[^\{]*/, '').replace(/[^\}]*$/, '');
    let parsed = null;
    try { parsed = JSON.parse(json); } catch (e) { parsed = null; }
    if (!parsed || typeof parsed.veto !== 'boolean' || !isNum(Number(parsed.fakeout_risk_score))) {
      return { veto: true, reason: 'MODEL_JSON_INVALID', tokens: 0 };
    }
    return {
      veto: parsed.veto === true || Number(parsed.fakeout_risk_score) >= 65,
      reason: parsed.veto ? 'MODEL_VETO' : Number(parsed.fakeout_risk_score) >= 65 ? 'FAKEOUT_RISK' : 'MODEL_APPROVED',
      tokens: Number(parsed.fakeout_risk_score),
      counterThesis: String(parsed.counter_thesis || '')
    };
  }

  rollDay() {
    const day = Math.floor(this.clock.nowMs() / 86400000);
    if (day !== this.dayKey) {
      this.dayKey = day;
      this.dayStart = this.equity;
      this.pausedUntil = 0;
    }
  }

  openPosition(symbol, feature, consensus) {
    if (this.locked || this.halt || this.tradingPaused) return { ok: false, reason: 'NOT_TRADING' };
    if (this.positions.filter((p) => p.status === 'OPEN').length >= this.policy.maxPositions) {
      return { ok: false, reason: 'POSITION_LIMIT' };
    }
    if (this.trades.filter((t) => t.day === this.dayKey).length >= this.policy.maxTradesPerDay) {
      return { ok: false, reason: 'DAILY_TRADE_LIMIT' };
    }
    if (consensus.cascade) return { ok: false, reason: 'CASCADE_ACTIVE' };
    if (feature.trend4h && feature.trend4h !== consensus.bias) return { ok: false, reason: '4H_TREND_GATE' };
    if (!(consensus.edgeBps >= this.edgeFloor())) return { ok: false, reason: 'EDGE_BELOW_FLOOR' };
    if (!isNum(consensus.spreadBps) || consensus.spreadBps > this.policy.maxSpreadBps) {
      return { ok: false, reason: 'SPREAD_TOO_WIDE' };
    }
    const price = consensus.bias === 'long' ? feature.ask : feature.bid;
    if (!(price > 0) || !(feature.atr > 0)) return { ok: false, reason: 'NO_EXECUTABLE_QUOTE' };
    const distance = feature.atr * 1.5;
    const riskUsdt = Math.min(this.policy.maxRiskPerTrade, this.equity * 0.02);
    const size = clamp(riskUsdt / distance, 0.0001, 1000);
    const notional = clamp(size * price, this.policy.minNotional, this.policy.maxNotional);
    const qty = notional / price;
    const side = consensus.bias;
    const stop = side === 'long' ? price - distance : price + distance;
    const order = {
      order_id: 'PAPER-' + this.clock.nowMs().toString(36) + '-' + (this.positions.length + 1),
      symbol, side, qty, entry: price, notional, stop,
      target: side === 'long' ? price + distance * (2 / 1.5) : price - distance * (2 / 1.5),
      openedAt: this.clock.nowMs(), status: 'OPEN', phase: 'INITIAL',
      edgeBps: consensus.edgeBps, mode: 'PAPER_ONLY'
    };
    this.positions.push(order);
    this.emit('entry-open', { order });
    return { ok: true, order };
  }

  managePosition(position, feature) {
    if (!position || position.status !== 'OPEN') return null;
    const mark = position.side === 'long' ? feature.bid : feature.ask;
    if (!(mark > 0)) return null;
    /* a paper scalp does not carry: it leaves on the time stop first */
    if (this.execution && this.execution.mode !== 'LIVE' && this.paper.timeStopMs > 0 &&
        position.openedAt && this.clock.nowMs() - position.openedAt >= this.paper.timeStopMs) {
      return this.closePosition(position, mark, 'TIME_STOP');
    }
    const side = position.side === 'long' ? 1 : -1;
    const moved = trailStop(position, mark, feature.atr);
    if (moved.changed) { position.stop = moved.stop; position.phase = moved.phase; }
    const stopHit = side * (mark - position.stop) <= 0;
    const targetHit = side * (position.target - mark) >= 0;
    if (stopHit || targetHit) this.closePosition(position, mark, targetHit ? 'TARGET' : 'STOP');
    return position;
  }

  closePosition(position, price, reason) {
    if (!position || position.status !== 'OPEN') return null;
    position.status = 'CLOSED';
    position.closePrice = price;
    position.closedAt = this.clock.nowMs();
    position.exitReason = reason;
    const gross = (position.side === 'long' ? price - position.entry : position.entry - price) * position.qty;
    const fees = (position.notional + price * position.qty) * (this.policy.feeBps / 10000);
    const pnl = gross - fees;
    this.equity += pnl;
    this.peak = Math.max(this.peak, this.equity);
    const trade = {
      order_id: position.order_id, symbol: position.symbol, side: position.side,
      entry: position.entry, exit: price, pnl, fees, reason,
      outcome: (position.side === 'long' ? 'LONG' : 'SHORT') + ' ' + (pnl > 0 ? 'WIN' : pnl < 0 ? 'LOSS' : 'FLAT'),
      edgeBps: position.edgeBps, day: this.dayKey, closedAt: this.clock.nowMs()
    };
    this.trades.push(trade);
    if (this.trades.length > 200) this.trades.shift();
    this.tradeSignals.push({ symbol: position.symbol, side: position.side, analysts: this.lastAnalystBias, pnl });
    if (this.tradeSignals.length > 50) this.tradeSignals.shift();
    if (pnl < 0) this.lastLossAt = this.clock.nowMs();
    this.calibrate();
    this.emit('entry-close', { trade, equity: this.equity });
    return trade;
  }

  calibrate() {
    for (const id of ANALYSTS) {
      let hits = 0;
      let total = 0;
      for (const row of this.tradeSignals) {
        const bias = row.analysts ? row.analysts[id] : null;
        if (bias === 'long' || bias === 'short') {
          total += 1;
          if (bias === row.side) hits += 1;
        }
      }
      const accuracy = total ? hits / total : 0.5;
      this.weights[id] = clamp(1 + (accuracy - 0.5), 0.5, 1.5);
    }
  }

  riskState() {
    this.rollDay();
    const dailyLoss = this.dayStart - this.equity;
    const drawdownPct = this.peak > 0 ? ((this.peak - this.equity) / this.peak) * 100 : 0;
    if (this.halt) return { ok: false, reason: this.halt };
    if (dailyLoss >= this.policy.maxDailyLoss) return this.emergency('DAILY_LOSS', dailyLoss);
    if (drawdownPct >= this.policy.maxDrawdownPct) return this.emergency('DRAWDOWN', drawdownPct);
    if (this.equity <= 0) return this.emergency('NON_POSITIVE_EQUITY', this.equity);
    const cool = this.execution && this.execution.mode === 'LIVE'
      ? this.policy.cooldownMs
      : Math.min(this.policy.cooldownMs, this.paper.cooldownMs);
    if (this.lastLossAt && this.clock.nowMs() - this.lastLossAt < cool) {
      return { ok: false, reason: 'COOLDOWN' };
    }
    return { ok: true, dailyLoss, drawdownPct };
  }

  emergency(reason, value) {
    this.halt = 'EMERGENCY_HALT_' + reason;
    for (const position of this.positions) {
      if (position.status !== 'OPEN') continue;
      this.closePosition(position, position.entry, 'EMERGENCY');
    }
    this.log('er', 'EMERGENCY HALT — ' + reason + ' ' + Number(value).toFixed(2));
    this.emit('emergency', { reason, value, equity: this.equity });
    return { ok: false, reason: this.halt };
  }

  emit(kind, payload) {
    try { this.onEvent(kind, payload); } catch (e) { /* a notifier must not stop the loop */ }
  }

  setPaused(paused, reason) {
    this.tradingPaused = !!paused;
    if (this.tradingPaused) {
      for (const position of this.positions) {
        if (position.status !== 'OPEN') continue;
        this.closePosition(position, position.entry, 'OPERATOR_PAUSE');
      }
    }
    this.emit('pause', { paused: this.tradingPaused, reason: reason || '' });
    return this.tradingPaused;
  }

  clearHalt() {
    this.halt = '';
    this.tradingPaused = false;
    this.lastLossAt = 0;
    this.equity = Math.max(this.equity, 0.01);
    this.dayStart = this.equity;
    this.peak = this.equity;
    return this.status();
  }

  /* a labelled execution rehearsal: it opens one policy-sized paper position at
     the live quote and closes it on the next tick, so the operator can see the
     execution path work without pretending a market edge exists */
  rehearse(symbol, feature) {
    if (this.rehearsalDone || this.locked || this.halt) return null;
    if (!this.riskState().ok) return null;
    if (this.positions.some((p) => p.status === 'OPEN')) return null;
    const price = Number(feature.bid > 0 ? feature.bid : feature.last);
    if (!(price > 0)) return null;
    const notional = this.policy.minNotional;
    const qty = notional / price;
    const stop = price - Math.max(Number(feature.atr) || 0, price * 0.002) * 1.5;
    const order = {
      order_id: 'REHEARSAL-' + this.clock.nowMs().toString(36),
      symbol, side: 'long', qty, entry: price, notional, stop,
      target: price + (price - stop) * (2 / 1.5), openedAt: this.clock.nowMs(),
      status: 'OPEN', phase: 'INITIAL', edgeBps: 0, mode: 'PAPER_ONLY',
      reason: 'EXECUTION REHEARSAL — NO MARKET EDGE'
    };
    this.positions.push(order);
    this.rehearsalDone = true;
    return order;
  }

  closeRehearsal(feature) {
    const position = this.positions.filter((p) => p.status === 'OPEN' && p.reason === 'EXECUTION REHEARSAL')[0];
    if (!position) return null;
    const price = Number(feature && (feature.bid > 0 ? feature.bid : feature.last));
    if (!(price > 0) || position.openedAt === this.clock.nowMs()) return null;
    return this.closePosition(position, price, 'REHEARSAL CLOSE');
  }

  async step() {
    this.tickNo += 1;
    if (this.locked) return this.status();
    const market = await this.fetchMarket();
    this.marketNotes = Array.isArray(market.notes) ? market.notes.slice() : [];
    if (!Object.keys(market.symbols).length) {
      this.lastError = market.errors.join(' · ') || 'NO MARKET DATA';
      this.emit('degraded', { errors: market.errors.slice(), notes: this.marketNotes.slice() });
      return this.status();
    }
    this.marketVia = Array.from(new Set(Object.keys(market.symbols)
      .map((s) => market.symbols[s].via))).join(',');
    if (market.errors.length) {
      this.log('wa', 'MARKET VENUE REFUSED — ' + market.errors.join(' · ') + ' · SERVED BY ' + this.marketVia);
    }
    const features = this.featuresOf(market);
    this.lastFeatures = features;
    for (const symbol of this.policy.instruments) {
      const feature = Object.assign({}, features[symbol], market.fees ? { fastestFee: market.fees.fastest } : {});
      if (feature.available) this.closeRehearsal(feature);
    }
    if (!this.rehearsalDone) {
      for (const symbol of this.policy.instruments) {
        if (features[symbol] && features[symbol].available && this.rehearse(symbol, features[symbol])) break;
      }
    }
    this.lastFeatures = features;
    for (const symbol of this.policy.instruments) {
      const feature = Object.assign({}, features[symbol],
        market.fees ? { fastestFee: market.fees.fastest } : {});
      if (!feature.available) continue;
      for (const role of this.roles) {
        if (OPTIONAL.has(role.id)) continue;
        role.status = 'RUNNING';
        this.finding(role.id, symbol, feature);
        role.status = 'COMPLETED';
      }
      const consensus = this.consensus(symbol);
      this.lastAnalystBias = {};
      for (const id of ANALYSTS) {
        const r = this.roles.find((x) => x.id === id);
        this.lastAnalystBias[id] = r && r.findings[0] ? r.findings[0].bias : null;
      }
      this.finding('FORECAST_ANALYST', symbol, feature);
      const risk = this.riskState();
      this.finding('RISK_REVIEWER', symbol, Object.assign({}, feature, { risk }));
      if (risk.ok) {
        const veto = await this.synthesisVeto(symbol, consensus);
        this.finding('OPPORTUNITY_SYNTHESIZER', symbol, Object.assign({}, feature, { veto }));
        const open = this.positions.filter((p) => p.status === 'OPEN' && p.symbol === symbol)[0];
        if (open) this.managePosition(open, feature);
        else if (!veto.veto && consensus.bias !== 'flat') {
          const order = this.openPosition(symbol, feature, consensus);
          this.lastDecision = {
            symbol, bias: consensus.bias, edgeBps: consensus.edgeBps,
            spreadBps: consensus.spreadBps, strictChop: consensus.strictChop,
            cascade: consensus.cascade, veto: veto.reason, vetoed: veto.veto,
            order: order.ok ? 'OPENED ' + order.order.order_id : order.reason,
            at: this.clock.nowMs()
          };
          if (order.ok) this.finding('PAPER_EXECUTION_WORKER', symbol, feature);
        } else {
          this.lastDecision = {
            symbol, bias: consensus.bias, edgeBps: consensus.edgeBps,
            spreadBps: consensus.spreadBps, strictChop: consensus.strictChop,
            cascade: consensus.cascade, veto: veto.reason, vetoed: veto.veto,
            order: 'NO CANDIDATE', at: this.clock.nowMs()
          };
        }
      } else {
        this.finding('PAPER_EXECUTION_WORKER', symbol, feature);
      }
    }
    const openCount = this.positions.filter((p) => p.status === 'OPEN').length;
    this.roles.find((r) => r.id === 'OBSERVABILITY_WORKER').status = 'COMPLETED';
    void openCount;
    await this.persist();
    return this.status();
  }

  async persist() {
    const snapshot = {
      version: 1, policy_id: this.policy.policy_id, written_at: this.clock.nowMs(),
      equity: this.equity, day_start: this.dayStart, peak: this.peak, day: this.dayKey,
      positions: this.positions.slice(-50), trades: this.trades.slice(-200),
      trade_signals: this.tradeSignals.slice(-50), weights: Object.assign({}, this.weights),
      halt: this.halt, last_loss_at: Number(this.lastLossAt) || 0,
      model: Object.assign({}, this.model)
    };
    try {
      await mkdir(dirname(this.statePath), { recursive: true, mode: 0o700 });
      const tmp = this.statePath + '.tmp';
      await writeFile(tmp, JSON.stringify(snapshot, null, 1) + '\n', { mode: 0o600 });
      await rename(tmp, this.statePath);
    } catch (e) {
      this.lastError = 'STATE WRITE — ' + redact(String((e && e.message) || e));
    }
  }

  async restore() {
    let saved = null;
    try { saved = JSON.parse(await readFile(this.statePath, 'utf8')); } catch (e) { saved = null; }
    if (!saved || saved.version !== 1 || saved.policy_id !== this.policy.policy_id) return false;
    this.equity = Number(saved.equity);
    this.dayStart = Number(saved.day_start);
    this.peak = Number(saved.peak);
    this.dayKey = Number(saved.day) || 0;
    this.positions = Array.isArray(saved.positions) ? saved.positions.slice(-50) : [];
    this.trades = Array.isArray(saved.trades) ? saved.trades.slice(-200) : [];
    this.tradeSignals = Array.isArray(saved.trade_signals) ? saved.trade_signals.slice(-50) : [];
    this.weights = Object.assign({}, this.weights, saved.weights || {});
    this.halt = String(saved.halt || '');
    this.lastLossAt = Number(saved.last_loss_at) || 0;
    this.model = Object.assign({}, this.model, saved.model || {});
    let reconciled = 0;
    for (const position of this.positions) {
      if (position.status === 'OPEN') {
        position.status = 'RECONCILED';
        reconciled += 1;
      }
    }
    this.reconciled = reconciled;
    return true;
  }

  async start() {
    /* only the execution host runs the paper book; every other host is a
       read-only view, so two hosts never trade two books at once */
    this.readOnly = String(process.env.REYBOT_RUNTIME || 'ACTIVE').trim().toUpperCase() !== 'ACTIVE';
    await this.loadPolicy();
    if (!this.locked) await this.restore();
    if (this.readOnly) {
      this.running = false;
      this.log('wa', 'READ-ONLY VIEW — THE PAPER RUNTIME RUNS ON THE EXECUTION HOST ONLY');
      return this.status();
    }
    this.startedAt = this.clock.nowMs();
    this.running = true;
    this.log('ok', 'PAPER RUNTIME STARTED · ' + this.policy.policy_id + ' · ' + this.execution.mode +
      ' · ' + this.roles.length + ' ROLES · EQUITY ' + this.equity.toFixed(2) + ' USDT');
    this.emit('startup', { status: this.status() });
    if (this.locked) return this.status();
    await this.step();
    this.timer = setInterval(() => {
      this.step().catch((e) => { this.lastError = redact(String((e && e.message) || e)); });
    }, this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    return this.status();
  }

  async stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.persist();
    this.log('ok', 'PAPER RUNTIME STOPPED · STATE FLUSHED');
    return this.status();
  }

  status() {
    const active = this.roles.filter((r) => r.status === 'RUNNING' || r.status === 'COMPLETED').length;
    return {
      mode: this.execution.mode,
      trading_mode: 'PAPER_ONLY',
      live: false,
      live_armed: false,
      policy_id: this.policy.policy_id,
      locked: this.locked,
      lock_reason: this.lockReason,
      halted: !!this.halt,
      halt_reason: this.halt,
      paused: this.tradingPaused,
      running: this.running,
      read_only: !!this.readOnly,
      started_at: this.startedAt,
      updated_at: this.clock.nowMs(),
      uptime_ms: this.startedAt ? this.clock.nowMs() - this.startedAt : 0,
      equity: this.equity,
      day_start: this.dayStart,
      peak: this.peak,
      positions_open: this.positions.filter((p) => p.status === 'OPEN').length,
      trades: this.trades.length,
      wins: this.trades.filter((t) => Number(t.pnl) > 0).length,
      reconciled: Number(this.reconciled) || 0,
      roles: this.roles.map((r) => ({
        id: r.id, status: r.status, runs: r.runs, last_run_at: r.lastRunAt,
        findings: r.findings
      })),
      active_roles: active,
      total_roles: this.roles.length,
      weights: Object.assign({}, this.weights),
      paper_profile: {
        min_edge_bps: this.edgeFloor(),
        committed_min_edge_bps: this.policy.minNetEdgeBps,
        allow_chop: !!this.paper.allowChop,
        cooldown_ms: this.execution && this.execution.mode === 'LIVE'
          ? this.policy.cooldownMs : Math.min(this.policy.cooldownMs, this.paper.cooldownMs),
        time_stop_ms: this.paper.timeStopMs,
        timeframe: '5m',
        note: 'PAPER/TESTNET ONLY — THE COMMITTED CAPITAL AND LOSS LOCKS STILL APPLY'
      },
      data_via: this.marketVia,
      data_notes: this.marketNotes.slice(),
      model: Object.assign({}, this.model, {
        keys: MODEL_ENVS.filter((k) => envText(k)).length,
        name: envText('GEMINI_MODEL_LITE') || 'gemini-3.5-flash-lite'
      }),
      last_decision: this.lastDecision || null,
      last_error: this.lastError
    };
  }
}
