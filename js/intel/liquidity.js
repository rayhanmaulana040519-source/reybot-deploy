// AXON Wave B — L2 order-book liquidity engine. Real depth only: it never
// invents a level when a venue does not deliver depth, and a stale book is
// reported unavailable rather than treated as live.

import { nowMs, isNum, median } from '../core.js';
import { RingBuffer, makeFeatureSnapshot } from '../contracts.js';
import { disp } from '../data/sources.js';

const BANDS = [5, 10, 25, 50];
const MAX_HISTORY = 240;

function notional(levels, mid, band) {
  let sum = 0;
  for (const [price, qty] of levels) {
    if (!(price > 0) || !(qty > 0)) continue;
    if (band && Math.abs((price - mid) / mid) * 10000 > band) continue;
    sum += price * qty;
  }
  return sum;
}

export class LiquidityEngine {
  constructor(feed) {
    this.feed = feed;
    this.history = new Map();   // symbol -> RingBuffer of heat cells
    this.last = new Map();      // symbol -> last snapshot
    this.walls = new Map();     // symbol -> last wall candidates
  }

  snapshot(symbol) {
    const book = this.feed.book(symbol);
    const now = nowMs();
    if (!book) {
      const out = { symbol, available: false, reason: 'NO BOOK RECEIVED', ts: now };
      this.last.set(symbol, out);
      return out;
    }
    const freshness = now - (book.ts || 0);
    if (book.stale || !(freshness <= 6000)) {
      const out = { symbol, available: false, reason: 'STALE BOOK · ' + (isNum(freshness) ? (freshness / 1000).toFixed(1) + 's' : '—'), ts: now, freshness_ms: freshness };
      this.last.set(symbol, out);
      return out;
    }
    const bids = book.bids || [];
    const asks = book.asks || [];
    if (!bids.length || !asks.length) {
      const out = { symbol, available: false, reason: 'EMPTY BOOK SIDE', ts: now };
      this.last.set(symbol, out);
      return out;
    }
    const bestBid = bids[0][0];
    const bestAsk = asks[0][0];
    if (!(bestBid > 0) || !(bestAsk > bestBid)) {
      const out = { symbol, available: false, reason: 'CROSSED OR INVALID BOOK', ts: now };
      this.last.set(symbol, out);
      return out;
    }
    const mid = (bestBid + bestAsk) / 2;
    const bidDepth = notional(bids, mid, 0);
    const askDepth = notional(asks, mid, 0);
    const totalDepth = bidDepth + askDepth;
    const micro = totalDepth > 0
      ? (bids[0][0] * asks[0][1] + asks[0][0] * bids[0][1]) / (bids[0][1] + asks[0][1])
      : NaN;
    const bands = {};
    const deep = (levels) => levels.reduce((m, l) => Math.max(m, Math.abs((l[0] - mid) / mid) * 10000), 0);
    const delivered = Math.min(deep(bids), deep(asks));
    for (const b of BANDS) {
      if (!(bids.length >= 5 && asks.length >= 5) || delivered < b) {
        bands['±' + b + 'bps'] = { available: false, reason: 'DEPTH ONLY DELIVERED TO ' + delivered.toFixed(1) + ' bps' };
        continue;
      }
      bands['±' + b + 'bps'] = { available: true, bid: notional(bids, mid, b), ask: notional(asks, mid, b) };
    }
    const obi = totalDepth > 0 ? (bidDepth - askDepth) / totalDepth : NaN;
    const spreadBps = ((bestAsk - bestBid) / mid) * 10000;

    /* wall candidates: a level far above the median level size, labelled a
       statistical observation, never proof of intent or spoofing */
    const sizes = bids.concat(asks).map((l) => l[0] * l[1]).filter((v) => v > 0);
    const typical = median(sizes);
    const walls = [];
    if (isNum(typical) && typical > 0) {
      for (const side of [['bid', bids], ['ask', asks]]) {
        for (const [price, qty] of side[1]) {
          const size = price * qty;
          if (size >= typical * 8 && Math.abs((price - mid) / mid) * 10000 >= 2) {
            walls.push({ side: side[0], price, size, multiple: size / typical });
          }
        }
      }
    }
    walls.sort((a, b) => b.size - a.size);
    const wallCandidates = walls.slice(0, 8).map((w) => Object.assign({ symbol, ts: now }, w,
      { label: 'WALL_PULL_CANDIDATE', basis: 'STATISTICAL OBSERVATION — NOT PROOF OF INTENT' }));

    /* heat cells: aggregate delivered levels into 5 bps price buckets */
    const cells = [];
    const bucketBps = 5;
    const add = (levels, side) => {
      for (const [price, qty] of levels) {
        const bucket = Math.round(((price - mid) / mid) * 10000 / bucketBps) * bucketBps;
        let cell = cells.find((c) => c.bucket === bucket && c.side === side);
        if (!cell) { cell = { bucket, side, notional: 0 }; cells.push(cell); }
        cell.notional += price * qty;
      }
    };
    add(bids.slice(0, 20), 'bid');
    add(asks.slice(0, 20), 'ask');
    let ring = this.history.get(symbol);
    if (!ring) { ring = new RingBuffer(MAX_HISTORY); this.history.set(symbol, ring); }
    ring.push({ t: now, mid, cells, totalDepth });

    this.walls.set(symbol, wallCandidates);
    const out = {
      symbol,
      label: disp(symbol),
      available: true,
      venue: book.source || '—',
      ts: now,
      freshness_ms: freshness,
      mid,
      microprice: micro,
      spreadBps,
      obi,
      bidDepth,
      askDepth,
      bands,
      bestBid,
      bestAsk,
      levels: {
        bids: bids.slice(0, 20),
        asks: asks.slice(0, 20)
      },
      wallCandidates,
      history: ring.length,
      feature: makeFeatureSnapshot({
        feature_id: 'liq.snapshot.v1',
        feature_version: '1.0.0',
        instrument_id: symbol,
        venue_id: book.source || 'unknown',
        lookback: 6000,
        as_of: now,
        available_at: now,
        observation_type: 'OBSERVED',
        value: { mid, microprice: micro, obi, spreadBps },
        unit: 'USDT price',
        source_event_ids: [],
        coverage_ratio: Math.min(1, Math.min(bids.length, asks.length) / 20),
        freshness_ms: freshness,
        quality: 'VALID'
      })
    };
    this.last.set(symbol, out);
    return out;
  }

  historyFor(symbol) {
    const ring = this.history.get(symbol);
    return ring ? ring.toArray() : [];
  }

  lastFor(symbol) { return this.last.get(symbol) || null; }
  wallCandidates(symbol) { return this.walls.get(symbol) || []; }
}
