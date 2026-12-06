// AXON Wave B — liquidation intelligence. Observed forced-liquidation prints
// and leverage-modelled concentration zones are separate schemas: an estimate is
// never presented as an observed event, and a wallet/position claim is never made.

import { nowMs, isNum } from '../core.js';
import { makeFeatureSnapshot } from '../contracts.js';
import { disp } from '../data/sources.js';

export class LiquidationEngine {
  constructor(feed) {
    this.feed = feed;
    this.seen = new Set();
    this.observed = [];
    this.bySymbol = new Map();
    this.mmr = null;   // verified schedule required before estimating; never assumed
    this.modelVersion = 'liq-cluster.v1';
  }

  /* a verified maintenance-margin schedule (tier, mmr) unlocks estimation */
  setMmrSchedule(schedule, version) {
    const rows = Array.isArray(schedule) ? schedule : null;
    if (!rows || !rows.length) { this.mmr = null; return false; }
    for (const r of rows) if (!(r && Number(r.tier) > 0 && Number(r.mmr) >= 0)) { this.mmr = null; return false; }
    this.mmr = rows;
    this.modelVersion = 'liq-cluster.v1+mmr:' + (version || 'unversioned');
    return true;
  }

  ingest(symbol) {
    const now = nowMs();
    const events = (this.feed.liquidations || []).filter((l) => l.symbol === symbol);
    const fresh = [];
    for (const e of events) {
      /* provider event id when present; otherwise a deterministic content key,
         explicitly labelled a synthetic key rather than a provider id */
      const key = e.eventId
        ? e.venue_id + ':' + e.eventId
        : 'synthetic:' + e.source + ':' + e.side + ':' + e.price + ':' + e.qty + ':' + e.ts;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      const rec = Object.assign({}, e, { dedupe_key: key, id_source: e.eventId ? 'PROVIDER' : 'SYNTHETIC_CONTENT_KEY' });
      this.observed.push(rec);
      if (this.observed.length > 400) this.observed.shift();
      fresh.push(rec);
    }
    let list = this.bySymbol.get(symbol);
    if (!list) { list = []; this.bySymbol.set(symbol, list); }
    list.push(...fresh);
    if (list.length > 200) list.splice(0, list.length - 200);

    const longs = list.filter((l) => l.side === 'long');
    const shorts = list.filter((l) => l.side === 'short');
    const sum = (rows) => rows.reduce((s, l) => s + (isNum(l.notional) ? l.notional : 0), 0);

    /* estimated clusters: only with a verified MMR schedule and real inputs */
    const quote = this.feed.quote(symbol);
    const funding = this.feed.funding ? this.feed.funding(symbol) : null;
    const mark = funding && isNum(funding.mark) && !funding.stale ? funding.mark : NaN;
    const oi = this.feed.openInterest ? this.feed.openInterest(symbol) : null;
    const oiFresh = oi && !oi.stale && isNum(oi.oi) && oi.oi > 0;
    let estimated = null;
    let estimateReason = '';
    if (!this.mmr) estimateReason = 'MMR SCHEDULE NOT VERIFIED — ESTIMATION UNAVAILABLE';
    else if (!(isNum(mark) && mark > 0)) estimateReason = 'MARK PRICE UNAVAILABLE — ESTIMATION UNAVAILABLE';
    else if (!oiFresh) estimateReason = 'FRESH OPEN INTEREST UNAVAILABLE — ESTIMATION UNAVAILABLE';
    else if (!(quote && isNum(quote.price) && !quote.stale)) estimateReason = 'SPOT REFERENCE UNAVAILABLE — ESTIMATION UNAVAILABLE';
    else {
      const zones = [];
      for (const r of this.mmr) {
        const lev = Number(r.tier);
        const mmr = Number(r.mmr);
        if (!(lev > 0) || !(mmr >= 0) || mmr >= 1 / lev) continue;
        zones.push({
          leverage: lev,
          mmr,
          longLevel: mark * (1 - 1 / lev + mmr),
          shortLevel: mark * (1 + 1 / lev - mmr)
        });
      }
      estimated = {
        method: 'LEVERAGE_MMR_PROJECTION',
        modelVersion: this.modelVersion,
        entryBasis: 'PERPETUAL MARK PRICE',
        mark,
        oi: oi.oi,
        subset: 'NOT A WALLET OR POSITION MAP — MARKET-WIDE PROJECTION ONLY',
        zones,
        coverage: zones.length / this.mmr.length,
        confidence: 'LOW'
      };
    }

    return {
      symbol,
      label: disp(symbol),
      ts: now,
      observed: {
        count: list.length,
        longNotional: sum(longs),
        shortNotional: sum(shorts),
        events: list.slice(-12).reverse()
      },
      estimated,
      estimateReason,
      separation: 'OBSERVED FORCED LIQUIDATIONS AND ESTIMATED CLUSTERS ARE SEPARATE',
      feature: makeFeatureSnapshot({
        feature_id: 'liquidation.pressure.v1',
        feature_version: '1.0.0',
        instrument_id: symbol,
        venue_id: 'binance',
        lookback: 86400000,
        as_of: now,
        available_at: now,
        observation_type: 'OBSERVED',
        value: { observedNotional: sum(longs) + sum(shorts), models: estimated ? estimated.zones.length : null },
        unit: 'USDT notional',
        source_event_ids: [],
        coverage_ratio: Math.min(1, list.length / 20),
        freshness_ms: list.length ? Math.max(0, now - list[list.length - 1].ts) : 86400000,
        quality: list.length ? 'VALID' : 'STALE'
      })
    };
  }

  events(symbol) { return this.bySymbol.get(symbol) || []; }
}
