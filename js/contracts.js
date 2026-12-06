// AXON — frozen shared contracts for Wave A: injectable clock, exact
// fixed-point decimals, normalized event envelope, provider adapter
// capabilities, risk-policy validation and the outbound egress (SSRF) guard.
// This module has no imports so every layer can depend on it.

export const SCHEMA_VERSION = '1.0.0';

/* ================================================================ CLOCK */

export class SystemClock {
  nowMs() { return Date.now(); }
  nowUtc() { return new Date(this.nowMs()); }
  asOfCutoff() { return this.nowUtc(); }
}

export class VirtualClock {
  constructor(at) {
    this.t = typeof at === 'number' ? at : (at ? Date.parse(at) : 0);
    if (!Number.isFinite(this.t)) throw new Error('CLOCK CONTRACT — invalid virtual time');
  }
  nowMs() { return this.t; }
  nowUtc() { return new Date(this.t); }
  asOfCutoff() { return this.nowUtc(); }
  advance(ms) { this.t += Number(ms) || 0; return this.nowUtc(); }
  set(at) { this.t = typeof at === 'number' ? at : Date.parse(at); return this.nowUtc(); }
}

let activeClock = new SystemClock();

export const clock = () => activeClock;

export function setClock(next) {
  if (!next || typeof next.nowMs !== 'function' || typeof next.nowUtc !== 'function' ||
      typeof next.asOfCutoff !== 'function') {
    throw new Error('CLOCK CONTRACT — nowMs, nowUtc and asOfCutoff are required');
  }
  activeClock = next;
  return activeClock;
}

export const nowMs = () => activeClock.nowMs();

/* ============================================================ DECIMALS */

const DEC_RE = /^-?\d+(\.\d{1,8})?$/;
const SCALE = 8n;
const FACTOR = 100000000n;

export function parseDec(input, field) {
  if (typeof input !== 'string' || !DEC_RE.test(input)) {
    throw new Error('DECIMAL CONTRACT — ' + (field || 'value') + ' must be an exact decimal string (max 8 dp)');
  }
  const neg = input.charAt(0) === '-';
  const body = neg ? input.slice(1) : input;
  const parts = body.split('.');
  const frac = (parts[1] || '') + '00000000';
  let units = BigInt(parts[0]) * FACTOR + BigInt(frac.slice(0, 8));
  if (neg) units = -units;
  return { units, scale: 8 };
}

export const decAdd = (a, b) => ({ units: a.units + b.units, scale: 8 });
export const decSub = (a, b) => ({ units: a.units - b.units, scale: 8 });
export const decCmp = (a, b) => (a.units < b.units ? -1 : a.units > b.units ? 1 : 0);

export function decString(d) {
  const neg = d.units < 0n;
  const abs = neg ? -d.units : d.units;
  const whole = abs / FACTOR;
  const frac = (abs % FACTOR).toString().padStart(8, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + whole.toString() + (frac ? '.' + frac : '');
}

export const decToNumber = (d) => Number(d.units) / Number(FACTOR);

export function decMulInt(d, n) {
  return { units: d.units * BigInt(Math.trunc(n)), scale: 8 };
}

/* ====================================================== EVENT ENVELOPE */

export const QUALITY = Object.freeze(['VALID', 'STALE', 'GAP_SUSPECT', 'QUARANTINED']);

const required = ['event_id', 'event_type', 'source_id', 'venue_id', 'instrument_id',
  'event_time', 'received_at', 'available_at', 'sequence', 'quality'];

export function makeEnvelope(input) {
  const env = Object.assign({}, input);
  for (const key of required) {
    if (env[key] === undefined || env[key] === null || env[key] === '') {
      throw new Error('EVENT CONTRACT — missing ' + key);
    }
  }
  if (!Number.isInteger(env.sequence) || env.sequence < 0) {
    throw new Error('EVENT CONTRACT — sequence must be a non-negative integer');
  }
  if (QUALITY.indexOf(env.quality) < 0) {
    throw new Error('EVENT CONTRACT — unknown quality ' + env.quality);
  }
  const et = Number(env.event_time);
  const rt = Number(env.received_at);
  const at = Number(env.available_at);
  if (!(et > 0 && rt > 0 && at > 0) || rt < et || at < et) {
    throw new Error('EVENT CONTRACT — event_time ≤ received_at ≤ available_at is required');
  }
  env.schema_version = SCHEMA_VERSION;
  env.provenance = env.provenance || { provider_version: null, ingest: env.source_id };
  env.payload = env.payload || null;
  return env;
}

/* ============================================ PROVIDER ADAPTER CONTRACT */

export const ADAPTER_CAPABILITIES = Object.freeze({
  market_data: ['supports_l2', 'supports_trades', 'supports_funding', 'supports_historical_backfill', 'requires_auth'],
  order_book: ['supports_l2', 'supports_snapshot', 'supports_delta', 'requires_auth'],
  derivatives: ['supports_funding', 'supports_open_interest', 'supports_historical_backfill', 'requires_auth'],
  chain: ['supports_events', 'supports_labels', 'requires_auth'],
  news: ['supports_revisions', 'requires_auth'],
  fundamentals: ['supports_revisions', 'requires_auth'],
  execution: ['supports_paper', 'supports_live', 'requires_auth'],
  historical: ['supports_backfill', 'supports_pagination', 'requires_auth']
});

export function assertAdapter(kind, adapter) {
  const caps = ADAPTER_CAPABILITIES[kind];
  if (!caps) throw new Error('ADAPTER CONTRACT — unsupported kind ' + kind);
  if (!adapter || typeof adapter !== 'object') throw new Error('ADAPTER CONTRACT — ' + kind + ' adapter missing');
  for (const cap of caps) {
    if (typeof adapter[cap] !== 'boolean') {
      throw new Error('ADAPTER CONTRACT — ' + kind + ' must declare ' + cap);
    }
  }
  if (kind === 'execution' && adapter.supports_live) {
    throw new Error('ADAPTER CONTRACT — live execution is not permitted');
  }
  return adapter;
}

/* ================================================= RISK POLICY SCHEMA */

export const EXPECTED_RISK_POLICY = Object.freeze({
  policy_id: 'axon-micro-300k-idr-v1',
  mode: 'PAPER_ONLY',
  live_execution_enabled: false,
  account: { base_currency: 'USDT', initial_equity: '18.50', approx_idr_reference: '300000' },
  position_sizing: {
    min_order_notional: '5.10', max_order_notional: '6.00',
    max_portfolio_exposure_pct: '35.0', max_concurrent_positions: 1, max_open_orders: 1
  },
  leverage_and_margin: { default_leverage: '1.0', max_leverage: '2.0', margin_mode: 'ISOLATED_ONLY' },
  loss_safeguards: {
    max_risk_per_trade_usd: '0.28', max_daily_loss_usd: '0.92', max_total_drawdown_pct: '15.0',
    post_loss_cooldown_seconds: 5400, max_trades_per_day: 3
  },
  execution_quality_gates: {
    allowed_instruments: ['BTC-USDT', 'ETH-USDT', 'SOL-USDT'],
    max_spread_bps: '8.0', max_estimated_slippage_bps: '5.0',
    min_expected_net_edge_bps: '45.0', signal_ttl_seconds: 180, fail_closed_on_stale_data: true
  }
});

const DEC_FIELDS = [
  ['account', 'initial_equity'],
  ['position_sizing', 'min_order_notional'],
  ['position_sizing', 'max_order_notional'],
  ['position_sizing', 'max_portfolio_exposure_pct'],
  ['leverage_and_margin', 'default_leverage'],
  ['leverage_and_margin', 'max_leverage'],
  ['loss_safeguards', 'max_risk_per_trade_usd'],
  ['loss_safeguards', 'max_daily_loss_usd'],
  ['loss_safeguards', 'max_total_drawdown_pct'],
  ['execution_quality_gates', 'max_spread_bps'],
  ['execution_quality_gates', 'max_estimated_slippage_bps'],
  ['execution_quality_gates', 'min_expected_net_edge_bps']
];

const INT_FIELDS = [
  ['account', 'approx_idr_reference'],
  ['position_sizing', 'max_concurrent_positions'],
  ['position_sizing', 'max_open_orders'],
  ['loss_safeguards', 'post_loss_cooldown_seconds'],
  ['loss_safeguards', 'max_trades_per_day'],
  ['execution_quality_gates', 'signal_ttl_seconds']
];

export function validateRiskPolicy(raw) {
  const fail = (why) => { throw new Error('RISK POLICY REJECTED — ' + why); };
  if (!raw || typeof raw !== 'object') fail('policy document missing');
  if (raw.policy_id !== EXPECTED_RISK_POLICY.policy_id) fail('unexpected policy_id');
  if (raw.mode !== 'PAPER_ONLY') fail('mode must be PAPER_ONLY');
  if (raw.live_execution_enabled !== false) fail('live_execution_enabled must be false');
  for (const [section, key] of DEC_FIELDS) {
    const got = raw[section] && raw[section][key];
    const want = parseDec(EXPECTED_RISK_POLICY[section][key], section + '.' + key);
    if (typeof got !== 'string') fail(section + '.' + key + ' must be a decimal string');
    const mine = parseDec(got, section + '.' + key);
    if (decCmp(mine, want) !== 0) {
      fail(section + '.' + key + ' must be exactly ' + EXPECTED_RISK_POLICY[section][key]);
    }
  }
  for (const [section, key] of INT_FIELDS) {
    if ((raw[section] && raw[section][key]) !== EXPECTED_RISK_POLICY[section][key]) {
      fail(section + '.' + key + ' must be exactly ' + EXPECTED_RISK_POLICY[section][key]);
    }
  }
  const g = raw.execution_quality_gates || {};
  if (!Array.isArray(g.allowed_instruments) ||
      g.allowed_instruments.join('|') !== EXPECTED_RISK_POLICY.execution_quality_gates.allowed_instruments.join('|')) {
    fail('allowed_instruments must be exactly BTC-USDT, ETH-USDT, SOL-USDT');
  }
  if (g.fail_closed_on_stale_data !== true) fail('fail_closed_on_stale_data must be true');
  if ((raw.leverage_and_margin || {}).margin_mode !== 'ISOLATED_ONLY') fail('margin_mode must be ISOLATED_ONLY');
  return { ok: true, policyId: raw.policy_id, schemaVersion: SCHEMA_VERSION };
}

export function riskConfigFromPolicy(raw) {
  validateRiskPolicy(raw);
  const num = (section, key) => decToNumber(parseDec(raw[section][key], section + '.' + key));
  return {
    id: raw.policy_id,
    riskPerTrade: num('loss_safeguards', 'max_risk_per_trade_usd') / num('account', 'initial_equity'),
    maxRiskPerTrade: num('loss_safeguards', 'max_risk_per_trade_usd'),
    minNotional: num('position_sizing', 'min_order_notional'),
    maxNotional: num('position_sizing', 'max_order_notional'),
    maxNotionalPct: num('position_sizing', 'max_portfolio_exposure_pct') / 100,
    maxGrossExposurePct: num('position_sizing', 'max_portfolio_exposure_pct') / 100,
    maxPositions: raw.position_sizing.max_concurrent_positions,
    maxOpenOrders: raw.position_sizing.max_open_orders,
    maxDailyLoss: num('loss_safeguards', 'max_daily_loss_usd'),
    maxDrawdownPct: num('loss_safeguards', 'max_total_drawdown_pct') / 100,
    cooldownMs: raw.loss_safeguards.post_loss_cooldown_seconds * 1000,
    maxTradesPerDay: raw.loss_safeguards.max_trades_per_day,
    maxSpreadBps: num('execution_quality_gates', 'max_spread_bps'),
    maxSlipBps: num('execution_quality_gates', 'max_estimated_slippage_bps'),
    minNetEdgeBps: num('execution_quality_gates', 'min_expected_net_edge_bps'),
    signalTtlMs: raw.execution_quality_gates.signal_ttl_seconds * 1000,
    failClosedStale: raw.execution_quality_gates.fail_closed_on_stale_data,
    startEquity: num('account', 'initial_equity'),
    leverage: num('leverage_and_margin', 'max_leverage'),
    allowedInstruments: raw.execution_quality_gates.allowed_instruments.slice(),
    mode: 'PAPER_ONLY',
    live: false
  };
}

/* ========================================================= EGRESS GUARD */

const EGRESS_HOSTS = new Set([
  'stream.binance.com', 'fstream.binance.com', 'api.binance.com', 'fapi.binance.com',
  'stream.bybit.com', 'api.bybit.com', 'www.binance.com', 'www.bybit.com',
  'api.coingecko.com', 'www.coingecko.com',
  'api.gdeltproject.org', 'api.llama.fi', 'stablecoins.llama.fi', 'mempool.space',
  'generativelanguage.googleapis.com'
]);

const PRIVATE = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[::1?\]|::1$)/;

export function assertEgressUrl(raw) {
  let url;
  try { url = new URL(String(raw)); }
  catch (e) { throw new Error('EGRESS GUARD — invalid URL'); }
  if (url.protocol !== 'https:' && url.protocol !== 'wss:') {
    throw new Error('EGRESS GUARD — only https and wss are permitted');
  }
  /* this app's own origin is its own server, the one place a secret can live
     outside the browser; nothing else about the host rules changes */
  const page = typeof location !== 'undefined' && location && location.origin
    ? String(location.origin) : '';
  if (page && url.origin === page) return url;
  const host = url.hostname.toLowerCase();
  if (PRIVATE.test(host) || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    throw new Error('EGRESS GUARD — private, loopback and IP-literal hosts are blocked: ' + host);
  }
  if (!EGRESS_HOSTS.has(host)) {
    throw new Error('EGRESS GUARD — host is not on the provider allowlist: ' + host);
  }
  return url;
}


/* ===================================== WAVE B SHARED CONTRACTS ==== */
// Frozen, versioned records that the Wave B engines, the read APIs, the UI and
// future agents consume. Nothing here fabricates market data.

export const OBSERVATION = Object.freeze(['OBSERVED', 'ESTIMATED']);
export const AGGRESSOR_SIDES = Object.freeze(['BUY', 'SELL', 'UNKNOWN']);

export function makeFeatureSnapshot(input) {
  const f = Object.assign({}, input);
  for (const key of ['feature_id', 'feature_version', 'instrument_id', 'venue_id',
    'as_of', 'available_at', 'observation_type', 'unit', 'quality']) {
    if (f[key] === undefined || f[key] === null || f[key] === '') {
      throw new Error('FEATURE CONTRACT — missing ' + key);
    }
  }
  if (OBSERVATION.indexOf(f.observation_type) < 0) throw new Error('FEATURE CONTRACT — unknown observation_type');
  if (QUALITY.indexOf(f.quality) < 0) throw new Error('FEATURE CONTRACT — unknown quality');
  if (!Number.isInteger(f.lookback) || f.lookback <= 0) throw new Error('FEATURE CONTRACT — lookback must be a positive integer');
  if (!Number.isFinite(f.coverage_ratio) || f.coverage_ratio < 0 || f.coverage_ratio > 1) {
    throw new Error('FEATURE CONTRACT — coverage_ratio must be 0..1');
  }
  if (!Number.isFinite(f.freshness_ms) || f.freshness_ms < 0) throw new Error('FEATURE CONTRACT — freshness_ms must be >= 0');
  if (!Array.isArray(f.source_event_ids)) throw new Error('FEATURE CONTRACT — source_event_ids must be an array');
  if (!(Number(f.as_of) > 0 && Number(f.available_at) >= Number(f.as_of))) {
    throw new Error('FEATURE CONTRACT — available_at must not precede as_of');
  }
  if (Number(f.available_at) > nowMs()) throw new Error('FEATURE CONTRACT — future available_at');
  if (f.value === undefined || f.value === null) throw new Error('FEATURE CONTRACT — missing value');
  f.schema_version = SCHEMA_VERSION;
  return Object.freeze(f);
}

export function makeEvidence(input) {
  const e = Object.assign({}, input);
  for (const key of ['evidence_id', 'source_ref', 'observed_fact', 'interpretation', 'confidence_basis']) {
    if (e[key] === undefined || e[key] === null || e[key] === '') {
      throw new Error('EVIDENCE CONTRACT — missing ' + key);
    }
  }
  if (!Array.isArray(e.conflicting_evidence)) throw new Error('EVIDENCE CONTRACT — conflicting_evidence must be an array');
  if (!Number.isFinite(e.confidence) || e.confidence < 0 || e.confidence > 1) {
    throw new Error('EVIDENCE CONTRACT — confidence must be 0..1');
  }
  e.schema_version = SCHEMA_VERSION;
  return Object.freeze(e);
}

/* fixed-capacity ring: O(1) push, deterministic oldest→newest indexing */
export class RingBuffer {
  constructor(capacity = 200) {
    this.capacity = Math.max(1, Math.floor(Number(capacity) || 200));
    this.items = [];
    this.start = 0;
  }
  get length() { return this.items.length; }
  push(item) {
    if (this.items.length < this.capacity) this.items.push(item);
    else {
      this.items[this.start] = item;
      this.start = (this.start + 1) % this.capacity;
    }
    return item;
  }
  at(i) {
    if (!Number.isInteger(i) || i < 0 || i >= this.items.length) return undefined;
    return this.items[(this.start + i) % this.items.length];
  }
  toArray() {
    const out = [];
    for (let i = 0; i < this.items.length; i++) out.push(this.at(i));
    return out;
  }
}

/* Exchange-agnostic L2 reconstructor. A crossed book or a sequence gap
   invalidates the book instead of silently merging an unusable one. */
export class BookState {
  constructor(opts) {
    this.venue_id = (opts && opts.venue_id) || 'unknown';
    this.instrument_id = (opts && opts.instrument_id) || 'unknown';
    this.maxLevels = Math.max(1, (opts && opts.maxLevels) || 200);
    this.bids = new Map();
    this.asks = new Map();
    this.lastUpdateId = 0;
    this.status = 'EMPTY';
    this.reason = '';
    this.applied = 0;
  }
  reset() { this.bids.clear(); this.asks.clear(); this.lastUpdateId = 0; this.status = 'EMPTY'; this.reason = ''; }
  _invalidate(reason) { this.status = 'INVALIDATED'; this.reason = reason; return { applied: false, status: this.status, reason }; }
  _levels(map, rows) {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!Array.isArray(row)) continue;
      const price = String(row[0]);
      const size = Number(row[1]);
      if (!(Number(price) > 0) || !Number.isFinite(size)) continue;
      if (size <= 0) map.delete(price); else map.set(price, size);
    }
  }
  _sorted(map, descending) {
    const rows = Array.from(map.entries()).map(([p, q]) => [Number(p), q]);
    rows.sort((a, b) => (descending ? b[0] - a[0] : a[0] - b[0]));
    return rows.slice(0, this.maxLevels);
  }
  bestBid() { const b = this._sorted(this.bids, true); return b.length ? b[0][0] : NaN; }
  bestAsk() { const a = this._sorted(this.asks, false); return a.length ? a[0][0] : NaN; }
  levels() { return { bids: this._sorted(this.bids, true), asks: this._sorted(this.asks, false) }; }
  crossed() { return !!(this.bestBid() > 0 && this.bestAsk() > 0 && this.bestBid() >= this.bestAsk()); }

  /* snapshot {type:'snapshot', finalUpdateId}; delta {firstUpdateId, finalUpdateId,
     prevFinalUpdateId}. Missing ids are treated as a snapshot by the adapter. */
  apply(update) {
    if (!update) return { applied: false, status: this.status, reason: 'NO UPDATE' };
    if (update.type === 'snapshot' || update.firstUpdateId === undefined) {
      this.reset();
      this._levels(this.bids, update.bids);
      this._levels(this.asks, update.asks);
      this.lastUpdateId = Number(update.finalUpdateId) || 0;
      if (this.crossed()) {
        this.status = 'CROSSED_BOOK_INVALID';
        this.reason = 'BEST BID >= BEST ASK';
        return { applied: false, status: this.status, reason: this.reason };
      }
      this.status = 'LIVE';
      this.applied += 1;
      return { applied: true, status: this.status, reason: 'SNAPSHOT' };
    }
    if (this.status !== 'LIVE') return { applied: false, status: this.status, reason: 'RESYNC REQUIRED' };
    const first = Number(update.firstUpdateId);
    const final = Number(update.finalUpdateId);
    const prev = Number(update.prevFinalUpdateId);
    if (!(first > 0) || !(final >= first)) return this._invalidate('INVALID_UPDATE_IDS');
    if (Number.isFinite(prev) && prev > 0) {
      if (prev !== this.lastUpdateId) return this._invalidate('SEQUENCE_GAP');
    } else if (first > this.lastUpdateId + 1) {
      return this._invalidate('SEQUENCE_GAP');
    }
    this._levels(this.bids, update.bids);
    this._levels(this.asks, update.asks);
    this.lastUpdateId = final;
    this.applied += 1;
    if (this.crossed()) {
      this.status = 'CROSSED_BOOK_INVALID';
      this.reason = 'BEST BID >= BEST ASK';
      return { applied: false, status: this.status, reason: this.reason };
    }
    return { applied: true, status: this.status, reason: 'APPLIED' };
  }
}

/* Aggressor provenance: an exchange flag is native; a comparison is inferred. */
export function classifyAggressor(trade, prevPrice) {
  if (!trade) return { side: 'UNKNOWN', method: 'UNCLASSIFIED' };
  if (trade.classificationMethod) {
    return { side: trade.side === 'buy' ? 'BUY' : trade.side === 'sell' ? 'SELL' : 'UNKNOWN',
      method: trade.classificationMethod };
  }
  if (trade.side === 'buy' || trade.side === 'sell') {
    return { side: trade.side.toUpperCase(), method: 'EXCHANGE_NATIVE' };
  }
  if (Number.isFinite(Number(trade.price)) && Number.isFinite(Number(prevPrice))) {
    return { side: Number(trade.price) >= Number(prevPrice) ? 'BUY' : 'SELL', method: 'TICK_RULE' };
  }
  return { side: 'UNKNOWN', method: 'UNCLASSIFIED' };
}
