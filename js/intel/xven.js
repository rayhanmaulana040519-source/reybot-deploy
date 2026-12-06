// AXON Wave B — cross-venue pricing. Two real venues (Binance, Bybit spot); a
// venue that is silent or stale is shown unavailable, size-aware execution cost
// is walked over delivered depth, and fees/FX are user or source supplied —
// never assumed. No guaranteed-arbitrage claim is made.

import { nowMs, isNum, median, avg, stdev } from '../core.js';
import { RingBuffer, makeFeatureSnapshot } from '../contracts.js';
import { disp } from '../data/sources.js';

const MAX_SAMPLES = 600;
const MICRO_NOTIONAL = 5.5;

function walk(levels, side, targetNotional) {
  const rows = Array.isArray(levels) ? levels : [];
  let filled = 0;
  let spent = 0;
  let base = 0;
  let levels_used = 0;
  for (const [price, qty] of rows) {
    if (filled >= targetNotional) break;
    if (!(price > 0) || !(qty > 0)) continue;
    const take = Math.min(targetNotional - filled, price * qty);
    spent += take;
    base += take / price;
    filled += take;
    levels_used += 1;
  }
  return {
    filled,
    unfilled: Math.max(0, targetNotional - filled),
    averagePrice: base > 0 ? spent / base : NaN,
    levels: levels_used,
    complete: filled >= targetNotional - 1e-9
  };
}

export class XvenEngine {
  constructor(feed) {
    this.feed = feed;
    this.history = new Map();   // symbol -> RingBuffer of { t, binance, bybit }
    this.fees = { binance: null, bybit: null };   // bps per venue, user supplied only
    this.samples = new Map();   // symbol -> array of per-venue mids
  }

  setFees(venue, takerBps) {
    if (venue !== 'binance' && venue !== 'bybit') return false;
    if (!isNum(takerBps) || takerBps < 0) { this.fees[venue] = null; return false; }
    this.fees[venue] = takerBps;
    return true;
  }

  quotes(symbol) {
    const now = nowMs();
    const rows = [];
    for (const venue of ['binance', 'bybit']) {
      const q = this.feed.rawQuote(venue, symbol);
      const aged = q ? now - q.ts : Infinity;
      rows.push({
        venue_id: venue,
        available: !!(q && isNum(q.price) && q.price > 0 && !q.stale && aged <= 20000),
        price: q && isNum(q.price) ? q.price : null,
        volume: q && isNum(q.quoteVolume) ? q.quoteVolume : null,
        freshness_ms: Number.isFinite(aged) ? aged : null,
        reason: q ? (aged > 20000 || q.stale ? 'STALE QUOTE' : '') : 'NO QUOTE RECEIVED'
      });
    }
    const live = rows.filter((r) => r.available);
    let reference = NaN;
    let outlier = null;
    if (live.length) {
      let wsum = 0;
      let psum = 0;
      for (const r of live) {
        const w = isNum(r.volume) && r.volume > 0 ? r.volume : 1;
        wsum += w;
        psum += r.price * w;
      }
      reference = wsum > 0 ? psum / wsum : NaN;
      const mids = live.map((r) => r.price);
      const med = median(mids);
      for (const r of live) {
        const dev = isNum(reference) && reference > 0 ? ((r.price - reference) / reference) * 10000 : NaN;
        r.deviationBps = dev;
        if (live.length > 1 && isNum(med) && Math.abs((r.price - med) / med) * 10000 > 50) {
          outlier = r.venue_id;
        }
      }
    }
    let ring = this.history.get(symbol);
    if (!ring) { ring = new RingBuffer(MAX_SAMPLES); this.history.set(symbol, ring); }
    ring.push({
      t: now,
      binance: rows[0].available ? rows[0].price : null,
      bybit: rows[1].available ? rows[1].price : null
    });

    return { symbol, label: disp(symbol), ts: now, reference, rows, outlier, method: 'VOLUME_WEIGHTED REFERENCE MID' };
  }

  executable(symbol, side, targetNotional) {
    const quotes = this.quotes(symbol);
    const target = isNum(targetNotional) && targetNotional > 0 ? targetNotional : MICRO_NOTIONAL;
    const venues = [];
    for (const q of quotes.rows) {
      const book = this.feed.rawBook(q.venue_id, symbol);
      const depth = book && !book.stale ? (side === 'buy' ? book.asks : book.bids) : null;
      const w = walk(depth, side, target);
      const fee = this.fees[q.venue_id];
      const ref = quotes.reference;
      const adverseBps = isNum(w.averagePrice) && isNum(ref) && ref > 0
        ? (side === 'buy' ? (w.averagePrice - ref) : (ref - w.averagePrice)) / ref * 10000
        : NaN;
      const netBps = isNum(adverseBps) && isNum(fee) ? -adverseBps - fee * 2 : NaN;
      const spreadBps = isNum(ref) && isNum(q.price) && ref > 0 ? ((q.price - ref) / ref) * 10000 : NaN;
      venues.push({
        venue_id: q.venue_id,
        available: q.available && !!depth,
        targetNotional: target,
        filledNotional: w.filled,
        unfilledNotional: w.unfilled,
        levels: w.levels,
        complete: w.complete,
        averagePrice: w.averagePrice,
        feeBps: fee,
        feeSource: isNum(fee) ? 'USER_SUPPLIED' : 'UNKNOWN',
        topOfBookDeviationBps: spreadBps,
        slippageBps: adverseBps,
        netExecutableBps: netBps,
        reason: q.available ? (depth ? (isNum(fee) ? '' : 'FEE NOT SUPPLIED — NET UNAVAILABLE') : 'NO FRESH BOOK — FAIL CLOSED') : q.reason
      });
    }
    return {
      symbol, side, ts: quotes.ts, target,
      reference: quotes.reference,
      venues,
      fx: { available: false, reason: 'NO USDT/USDC QUOTE — FX ADJUSTMENT UNAVAILABLE' },
      note: 'WALKED OVER DELIVERED DEPTH; THEORETICAL TOP-OF-BOOK SPREAD IS NOT EXECUTABLE PROFIT'
    };
  }

  leadLag(symbol) {
    const ring = this.history.get(symbol);
    const rows = ring ? ring.toArray() : [];
    const pairs = rows.filter((r) => isNum(r.binance) && isNum(r.bybit));
    if (pairs.length < 10) {
      return { available: false, reason: 'INSUFFICIENT PAIRED QUOTES (' + pairs.length + '/10)', samples: pairs.length };
    }
    const rets = (key) => {
      const out = [];
      for (let i = 1; i < pairs.length; i++) {
        const a = pairs[i - 1][key];
        const b = pairs[i][key];
        if (isNum(a) && isNum(b) && a > 0) out.push(b / a - 1);
      }
      return out;
    };
    const rb = rets('binance');
    const ry = rets('bybit');
    const n = Math.min(rb.length, ry.length);
    let best = { lag: 0, corr: NaN };
    for (let lag = -5; lag <= 5; lag++) {
      const xs = [];
      const ys = [];
      for (let i = 0; i < n; i++) {
        const j = i + lag;
        if (j < 0 || j >= n) continue;
        xs.push(rb[i]);
        ys.push(ry[j]);
      }
      if (xs.length < 8) continue;
      const mx = avg(xs);
      const my = avg(ys);
      const sx = stdev(xs);
      const sy = stdev(ys);
      if (!(sx > 0 && sy > 0)) continue;
      let cov = 0;
      for (let k = 0; k < xs.length; k++) cov += (xs[k] - mx) * (ys[k] - my);
      const corr = cov / ((xs.length - 1) * sx * sy);
      if (!isNum(best.corr) || Math.abs(corr) > Math.abs(best.corr)) best = { lag, corr, samples: xs.length };
    }
    return Object.assign({ available: isNum(best.corr), samples: pairs.length, note: 'APPROXIMATE, TIME-ALIGNED, NOT CAUSAL' }, best);
  }

  health() {
    const health = this.feed.health();
    return health.sources.map((s) => ({ venue_id: s.id, state: s.state, text: s.text }));
  }

  spreadHistory(symbol) {
    const ring = this.history.get(symbol);
    const rows = ring ? ring.toArray() : [];
    return rows.filter((r) => isNum(r.binance) && isNum(r.bybit))
      .map((r) => ({ t: r.t, bps: ((r.bybit - r.binance) / r.binance) * 10000 }));
  }

  feature(symbol) {
    const q = this.quotes(symbol);
    return makeFeatureSnapshot({
      feature_id: 'xven.quotes.v1',
      feature_version: '1.0.0',
      instrument_id: symbol,
      venue_id: 'binance+bybit',
      lookback: 20000,
      as_of: q.ts,
      available_at: nowMs(),
      observation_type: 'OBSERVED',
      value: { reference: q.reference },
      unit: 'USDT spot',
      source_event_ids: [],
      coverage_ratio: q.rows.filter((r) => r.available).length / 2,
      freshness_ms: q.rows.reduce((m, r) => (isNum(r.freshness_ms) ? Math.max(m, r.freshness_ms) : m), 0),
      quality: q.rows.every((r) => r.available) ? 'VALID' : 'STALE'
    });
  }
}
