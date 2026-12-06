// AXON — browser-local read APIs. There is no HTTP server in this delivery;
// each call is a typed read over the live feed, registry, risk engine and paper
// broker, and every response carries the same `meta` block:
// as_of, source_ids, coverage, freshness_ms, quality, mode, schema_version
// and next_cursor. `mode` is FIXTURE (deterministic/static), LIVE_READONLY
// (public market data) or PAPER (the local paper account).

import { SCHEMA_VERSION, nowMs } from '../contracts.js';
import { registryCoverage, registryFor } from '../data/registry.js';
import { POLICY } from '../trade/policy.js';

function meta(fields) {
  return Object.assign({
    as_of: new Date(nowMs()).toISOString(),
    source_ids: [],
    coverage: null,
    freshness_ms: null,
    quality: 'STALE',
    mode: 'FIXTURE',
    schema_version: SCHEMA_VERSION,
    next_cursor: null
  }, fields || {});
}

function sourceMode(feed) {
  const h = feed && feed.health ? feed.health() : null;
  if (!h) return 'FIXTURE';
  const live = h.sources.some((s) => (s.id === 'binance' || s.id === 'bybit') && s.state === 'open');
  return live ? 'LIVE_READONLY' : 'FIXTURE';
}

export const api = {
  /* /api/market/instruments */
  getInstruments(feed) {
    const symbols = feed && Array.isArray(feed.symbols) ? feed.symbols : [];
    return {
      data: symbols.map((s) => registryFor(s)).filter(Boolean),
      meta: meta({ source_ids: ['registry'], coverage: registryCoverage(), quality: 'VALID', mode: 'FIXTURE' })
    };
  },

  /* /api/market/candles */
  getCandles(feed, symbol, tf, limit) {
    const s = feed && feed.series ? feed.series(symbol, tf || feed.tf) : null;
    const n = Math.max(1, Math.min(2000, Number(limit) || 400));
    if (!s) {
      return {
        data: [],
        meta: meta({ source_ids: [], coverage: { symbols: 1, loaded: 0 }, quality: 'STALE', mode: 'FIXTURE' })
      };
    }
    const candles = s.candles.slice(-n);
    const fresh = s.updated ? nowMs() - s.updated : Infinity;
    return {
      data: candles,
      meta: meta({
        source_ids: [String(s.source)],
        coverage: { symbols: 1, loaded: candles.length, requested: n },
        freshness_ms: Number.isFinite(fresh) ? fresh : null,
        quality: candles.length && fresh <= 20000 ? 'VALID' : 'STALE',
        mode: sourceMode(feed)
      })
    };
  },

  /* /api/market/trades */
  getTrades(feed, symbol, limit) {
    const n = Math.max(1, Math.min(800, Number(limit) || 200));
    const ring = feed && feed.recentTrades ? feed.recentTrades(symbol) : [];
    const data = ring.slice(-n);
    return {
      data,
      meta: meta({
        source_ids: Array.from(new Set(data.map((t) => String(t.source)))),
        coverage: { trades: ring.length, requested: n },
        freshness_ms: data.length ? nowMs() - data[data.length - 1].ts : null,
        quality: data.length ? 'VALID' : 'STALE',
        mode: sourceMode(feed)
      })
    };
  },

  /* /api/risk/policy */
  getRiskPolicy(risk) {
    const r = risk || null;
    return {
      data: {
        policy_id: r && r.policyId ? r.policyId : POLICY.id,
        mode: 'PAPER_ONLY',
        live_execution_enabled: false,
        locked: !!(r && r.locked),
        lock_reason: r && r.lockReason ? r.lockReason : '',
        limits: r && r.cfg ? Object.assign({}, r.cfg) : null
      },
      meta: meta({ source_ids: ['config/risk_policy_micro.json'], quality: 'VALID', mode: 'PAPER' })
    };
  },

  /* /api/system/health */
  getSystemHealth(feed, risk, policyState, extra) {
    const health = feed && feed.health ? feed.health() : null;
    const inFlight = extra || {};
    const quality = health && health.sources.every((s) => s.state === 'open') ? 'VALID' : 'DEGRADED';
    return {
      data: {
        boot: inFlight.boot || 'UNKNOWN',
        sources: health ? health.sources : [],
        errors: health ? health.errors : 0,
        latency_ms: health && Number.isFinite(health.latency) ? health.latency : null,
        coverage: feed && feed.coverage ? feed.coverage() : null,
        registry: registryCoverage(),
        risk_gate: {
          policy_id: risk && risk.policyId ? risk.policyId : POLICY.id,
          state: policyState || 'UNKNOWN',
          locked: !!(risk && risk.locked)
        },
        execution: { mode: 'PAPER', live: false, enabled: false },
        live_execution: 'DISABLED',
        /* the free-tier router's active slot or its deterministic fallback;
           `last_error` never carries a key value */
        model_router: inFlight.model_router || null
      },
      meta: meta({
        source_ids: ['feed', 'registry', 'risk', 'config/model_router_gemini_free.json'],
        coverage: { sources: health ? health.sources.length : 0 }, quality, mode: 'PAPER'
      })
    };
  }
};
