// AXON Wave B — futures and perpetual positioning. Linear USDT-M Binance data
// only; inverse contracts, dated futures, public long/short ratios and funding
// intervals are reported unavailable instead of being assumed.

import { nowMs, isNum } from '../core.js';
import { RingBuffer, makeFeatureSnapshot } from '../contracts.js';
import { disp } from '../data/sources.js';

export class DerivativesEngine {
  constructor(feed) {
    this.feed = feed;
    this.prev = new Map();       // symbol -> { oi, mark, ts }
    this.history = new Map();    // symbol -> RingBuffer of snapshots
    this.intervals = { binance: null, bybit: null };   // verified hours or null
  }

  setFundingInterval(venue, hours) {
    if (!venue) return false;
    if (hours === null) { this.intervals[venue] = null; return true; }
    if (!isNum(hours) || hours <= 0) return false;
    this.intervals[venue] = hours;
    return true;
  }

  ingest(symbol) {
    const now = nowMs();
    const funding = this.feed.funding ? this.feed.funding(symbol) : null;
    const oi = this.feed.openInterest ? this.feed.openInterest(symbol) : null;
    const quote = this.feed.quote(symbol);

    const mark = funding && isNum(funding.mark) && !funding.stale ? funding.mark : NaN;
    const fundingFresh = !!(funding && isNum(funding.rate) && !funding.stale);
    const interval = funding && isNum(funding.intervalHours) ? funding.intervalHours : this.intervals.binance;
    const annualized = fundingFresh && isNum(interval)
      ? funding.rate * 100 * (24 / interval) * 365
      : NaN;

    const spot = quote && isNum(quote.price) && !quote.stale ? quote.price : NaN;
    const perpBasis = isNum(mark) && isNum(spot) && spot > 0
      ? ((mark - spot) / spot) * 10000
      : NaN;

    const oiFresh = !!(oi && isNum(oi.oi) && !oi.stale);
    const before = this.prev.get(symbol);
    let decomposition = null;
    if (oiFresh && before && isNum(before.oi) && isNum(oi.oi) && isNum(before.mark) && isNum(mark)) {
      decomposition = {
        unit: 'BASE_ASSET_CONTRACTS',
        contractChange: oi.oi - before.oi,
        valuationChange: before.oi * (mark - before.mark),
        windowMs: now - before.ts,
        note: 'PRICE VALUATION IS NOT A LEVERAGE INFLOW'
      };
    } else if (oiFresh) {
      decomposition = { unit: 'BASE_ASSET_CONTRACTS', contractChange: null, valuationChange: null, reason: 'NO PREVIOUS OBSERVATION' };
    }
    if (oiFresh) this.prev.set(symbol, { oi: oi.oi, mark, ts: now });

    let ring = this.history.get(symbol);
    if (!ring) { ring = new RingBuffer(240); this.history.set(symbol, ring); }
    ring.push({ t: now, mark, oi: oiFresh ? oi.oi : null, rate: fundingFresh ? funding.rate : null });

    const venues = [
      {
        venue_id: 'binance', available: fundingFresh,
        rate: fundingFresh ? funding.rate : null,
        annualized,
        intervalHours: interval,
        reason: fundingFresh ? (isNum(interval) ? '' : 'FUNDING INTERVAL NOT PROVIDED — APR UNAVAILABLE') : 'NO FRESH FUNDING'
      },
      {
        venue_id: 'bybit', available: false, rate: null, annualized: null, intervalHours: null,
        reason: 'NO KEYLESS BYBIT DERIVATIVE FEED IN THIS TERMINAL'
      }
    ];

    return {
      symbol,
      label: disp(symbol),
      ts: now,
      contract: 'LINEAR_USDT_M',
      inverse: { available: false, reason: 'INVERSE CONTRACT DATA NOT CONNECTED' },
      datedFutures: { available: false, reason: 'NO DATED FUTURES FEED — NO EXPIRY OR ANNUALIZED TERM BASIS' },
      funding: {
        rate: fundingFresh ? funding.rate : NaN,
        intervalHours: interval,
        annualized,
        freshness_ms: funding ? Math.max(0, now - funding.ts) : null,
        venues
      },
      oi: {
        available: oiFresh,
        oi: oiFresh ? oi.oi : NaN,
        unit: 'BASE_ASSET_CONTRACTS',
        notionalUsd: oiFresh && isNum(mark) ? oi.oi * mark : NaN,
        freshness_ms: oiFresh ? Math.max(0, now - oi.ts) : null,
        decomposition
      },
      basis: {
        perpBps: perpBasis,
        mark: isNum(mark) ? mark : null,
        spot: isNum(spot) ? spot : null,
        annualizedTerm: null,
        reason: 'PERPETUAL BASIS ONLY — NO DATED EXPIRY TO ANNUALIZE'
      },
      positioning: { available: false, reason: 'NO PUBLIC LONG/SHORT ACCOUNT OR POSITION-RATIO SOURCE' },
      feature: makeFeatureSnapshot({
        feature_id: 'deriv.positioning.v1',
        feature_version: '1.0.0',
        instrument_id: symbol,
        venue_id: 'binance',
        lookback: 60000,
        as_of: now,
        available_at: now,
        observation_type: 'OBSERVED',
        value: { perpBasisBps: perpBasis, fundingRate: fundingFresh ? funding.rate : null, oi: oiFresh ? oi.oi : null },
        unit: 'USDT-M base contracts / bps',
        source_event_ids: [],
        coverage_ratio: (fundingFresh ? 0.5 : 0) + (oiFresh ? 0.5 : 0),
        freshness_ms: funding ? Math.max(0, now - funding.ts) : 60000,
        quality: fundingFresh && oiFresh ? 'VALID' : 'STALE'
      })
    };
  }

  historyFor(symbol) {
    const ring = this.history.get(symbol);
    return ring ? ring.toArray() : [];
  }
}
