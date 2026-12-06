// AXON Wave B — institutional order flow: price-level footprint,
// aggressor-classified volume, delta/CVD, VWAP, POC/value area, diagonal
// imbalances, tape velocity and absorption/exhaustion candidates.

import { nowMs, isNum, avg, stdev } from '../core.js';
import { makeFeatureSnapshot } from '../contracts.js';
import { disp } from '../data/sources.js';

const MAX_BUCKETS = 400;
const MIN_DIAGONAL_VOLUME = 15;

export class FlowEngine {
  constructor(feed) {
    this.feed = feed;
    this.state = new Map();   // symbol -> session
    this.tape = new Map();    // symbol -> RingBuffer of prints
  }

  _session(symbol, now) {
    let st = this.state.get(symbol);
    const day = Math.floor(now / 86400000);
    if (!st) {
      st = { symbol, day, cvd: 0, cvdResets: 0, resetMode: 'UTC_00:00', vwapPv: 0, vwapQty: 0, prices: [] };
      this.state.set(symbol, st);
    }
    if (st.resetMode === 'UTC_00:00' && day !== st.day) {
      st.day = day;
      st.cvd = 0;
      st.cvdResets += 1;
      st.resetAt = now;
      st.vwapPv = 0;
      st.vwapQty = 0;
      st.prices = [];
    }
    return st;
  }

  ingest(symbol) {
    const now = nowMs();
    const st = this._session(symbol, now);
    const trades = this.feed.recentTrades(symbol) || [];
    const book = this.feed.book(symbol);
    const mid = book && !book.stale && book.bids.length && book.asks.length
      ? (book.bids[0][0] + book.asks[0][0]) / 2
      : (trades.length ? trades[trades.length - 1].price : NaN);
    /* grouping: 1 bp of mid, because no native tick size is delivered */
    const step = isNum(mid) && mid > 0 ? mid * 0.0001 : 0.01;
    const buckets = new Map();
    let unknownQty = 0;
    let buyQty = 0;
    let sellQty = 0;
    let lastTs = 0;
    let gapMs = 0;
    for (const t of trades) {
      if (!t || !(t.price > 0) || !(t.qty > 0)) continue;
      const key = (Math.round(t.price / step) * step).toFixed(6);
      let b = buckets.get(key);
      if (!b) { b = { price: Number(key), buy: 0, sell: 0, unknown: 0, trades: 0 }; buckets.set(key, b); }
      const native = t.side === 'buy' || t.side === 'sell';
      if (native) {
        if (t.side === 'buy') { b.buy += t.qty; buyQty += t.qty; } else { b.sell += t.qty; sellQty += t.qty; }
      } else {
        b.unknown += t.qty;
        unknownQty += t.qty;
      }
      b.trades += 1;
      if (lastTs && t.ts - lastTs > 60000) gapMs = Math.max(gapMs, t.ts - lastTs);
      lastTs = t.ts || lastTs;
      st.cvd += native ? (t.side === 'buy' ? t.qty : -t.qty) : 0;
      st.vwapPv += t.price * t.qty;
      st.vwapQty += t.qty;
    }
    const rows = Array.from(buckets.values()).sort((a, b) => a.price - b.price);
    if (rows.length > MAX_BUCKETS) rows.splice(0, rows.length - MAX_BUCKETS);
    for (const r of rows) {
      r.delta = r.buy - r.sell;
      r.total = r.buy + r.sell + r.unknown;
      r.imbalance = r.total > 0 ? (r.buy - r.sell) / r.total : NaN;
    }

    const total = rows.reduce((s, r) => s + r.total, 0);
    const delta = rows.reduce((s, r) => s + r.delta, 0);
    let poc = rows.length ? rows[0] : null;
    for (const r of rows) if (poc && r.total > poc.total) poc = r;
    let vah = NaN;
    let val = NaN;
    if (poc && total > 0) {
      let acc = poc.total;
      let lo = rows.indexOf(poc);
      let hi = lo;
      while (acc < total * 0.7 && (lo > 0 || hi < rows.length - 1)) {
        const prev = lo > 0 ? rows[lo - 1].total : -1;
        const next = hi < rows.length - 1 ? rows[hi + 1].total : -1;
        if (next >= prev) { hi += 1; acc += Math.max(0, next); } else { lo -= 1; acc += Math.max(0, prev); }
      }
      vah = rows[hi] ? rows[hi].price : NaN;
      val = rows[lo] ? rows[lo].price : NaN;
    }

    /* stacked diagonal imbalance: ask at one level vs bid at the next, >= 300 % */
    const stacked = [];
    let run = 0;
    for (let i = 1; i < rows.length; i++) {
      const ask = rows[i].sell;
      const bid = rows[i - 1].buy;
      const ratio = bid > 0 ? (ask / bid) * 100 : NaN;
      if (ask >= MIN_DIAGONAL_VOLUME && isNum(ratio) && ratio >= 300) {
        run += 1;
        stacked.push({ price: rows[i].price, side: 'ASK', ratio, run });
      } else {
        run = 0;
      }
    }
    const stackedConfirmed = stacked.length >= 3;

    const vwap = st.vwapQty > 0 ? st.vwapPv / st.vwapQty : NaN;
    const prices = rows.length ? rows.map((r) => r.price) : [];
    const sd = prices.length > 1 ? stdev(prices) : NaN;

    /* tape velocity over the last 10 seconds */
    let tape = this.tape.get(symbol);
    if (!tape) { tape = []; this.tape.set(symbol, tape); }
    for (const t of trades) {
      if (!tape.length || t.ts >= tape[tape.length - 1].ts) tape.push(t);
    }
    const cut = now - 10000;
    const recent = tape.filter((t) => t.ts >= cut);
    const notional = recent.reduce((s, t) => s + t.price * t.qty, 0);

    /* absorption: a strong delta with almost no price progress */
    const meanAbs = avg(rows.map((r) => Math.abs(r.delta)).filter((v) => isNum(v)));
    const absorption = [];
    if (rows.length >= 2 && isNum(meanAbs) && meanAbs > 0) {
      for (let i = 1; i < rows.length; i++) {
        const d = Math.abs(rows[i].delta);
        const move = Math.abs((rows[i].price - rows[i - 1].price) / rows[i - 1].price) * 100;
        if (d >= meanAbs * 2 && move <= 0.02) {
          absorption.push({ price: rows[i].price, delta: rows[i].delta, move, label: 'ABSORPTION_CANDIDATE' });
        }
      }
    }

    const out = {
      symbol,
      label: disp(symbol),
      available: rows.length > 0,
      ts: now,
      session: { mode: st.resetMode, resets: st.cvdResets },
      rows,
      total,
      delta,
      cvd: st.cvd,
      poc: poc ? poc.price : NaN,
      vah,
      val,
      vwap,
      vwapBands: isNum(sd) ? { p1: [vwap - sd, vwap + sd], p2: [vwap - sd * 2, vwap + sd * 2] } : null,
      stacked: { items: stacked, confirmed: stackedConfirmed, thresholdPct: 300, minTicks: 3 },
      unknownQty,
      tape: { trades: recent.length, notional, tradesPerSec: recent.length / 10, notionalPerSec: notional / 10 },
      absorption,
      gapMs,
      quality: rows.length && !gapMs ? 'VALID' : rows.length ? 'GAP_SUSPECT' : 'STALE',
      feature: rows.length ? makeFeatureSnapshot({
        feature_id: 'flow.footprint.v1',
        feature_version: '1.0.0',
        instrument_id: symbol,
        venue_id: book && book.source ? book.source : 'unknown',
        lookback: 3600000,
        as_of: now,
        available_at: now,
        observation_type: 'OBSERVED',
        value: { delta, cvd: st.cvd, poc: poc ? poc.price : null },
        unit: 'base quantity',
        source_event_ids: [],
        coverage_ratio: Math.min(1, rows.length / 20),
        freshness_ms: trades.length ? Math.max(0, now - trades[trades.length - 1].ts) : 3600000,
        quality: gapMs ? 'GAP_SUSPECT' : 'VALID'
      }) : null
    };
    return out;
  }

  setSession(symbol, mode) {
    const st = this.state.get(symbol);
    if (st) st.resetMode = mode === 'CONTINUOUS' ? 'CONTINUOUS' : 'UTC_00:00';
    return st ? st.resetMode : 'UTC_00:00';
  }

  history(symbol) {
    const st = this.state.get(symbol);
    return st ? { cvd: st.cvd, resets: st.cvdResets } : null;
  }
}
