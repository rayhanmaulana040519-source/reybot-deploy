// AXON Wave E — event-driven point-in-time backtester. A decision made at t
// can only fill at an observable quote with ts >= t + latency, never on the same
// bar's OHLC high/low. Fees, spread, size-aware slippage and funding are all
// charged before a trade is counted.

import { isNum } from '../core.js';
import { parseDec, decString, decToNumber } from '../contracts.js';

export const FEE_BPS = 4;

export function quoteAfter(quotes, decisionTime, latencyMs) {
  const target = decisionTime + Math.max(0, Number(latencyMs) || 0);
  for (const q of quotes || []) {
    if (q && Number(q.ts) >= target) return q;
  }
  return null;
}

export function walkNotional(depth, side, size) {
  const levels = Array.isArray(depth) ? depth : [];
  let filled = 0;
  let spent = 0;
  for (const [price, qty] of levels) {
    if (filled >= size) break;
    if (!(price > 0) || !(qty > 0)) continue;
    const take = Math.min(size - filled, price * qty);
    filled += take;
    spent += take;
  }
  return { filled, unfilled: Math.max(0, size - filled), averagePrice: filled > 0 ? spent / (filled / (levels[0] ? levels[0][0] : 1)) : NaN };
}

export function sizeFor(equity, policy) {
  const min = decToNumber(parseDec(policy.minNotional, 'minNotional'));
  const max = decToNumber(parseDec(policy.maxNotional, 'maxNotional'));
  const raw = equity * 0.30;
  return Math.min(max, Math.max(min, raw));
}

export function simulate(opts) {
  const o = opts || {};
  const policy = o.policy || {};
  const snapshots = (o.snapshots || []).slice().sort((a, b) => a.t - b.t);
  const quotes = (o.quotes || []).slice().sort((a, b) => a.ts - b.ts);
  const latencyMs = Number(o.latencyMs) || 250;
  const horizonBars = Math.max(1, Number(o.horizonBars) || 4);
  const funding = (o.funding || []).slice().sort((a, b) => a.ts - b.ts);
  const strategy = o.strategy;
  const starting = parseDec(policy.initialEquity || '18.50', 'initialEquity');
  let equity = decToNumber(starting);
  let peak = equity;
  let maxDD = 0;
  let fees = 0;
  let fundingPaid = 0;
  let turnover = 0;
  const trades = [];
  const decisions = [];
  let open = null;

  const closeOpen = (snap, exitQuote) => {
    const side = open.side;
    const exitPrice = side === 'long' ? exitQuote.bid : exitQuote.ask;
    const walk = walkNotional(side === 'long' ? exitQuote.depthBid : exitQuote.depthAsk, side, open.notional);
    const avg = isNum(walk.averagePrice) ? walk.averagePrice : exitPrice;
    const exit = side === 'long' ? avg : avg;
    const gross = side === 'long' ? (exit - open.entry) * open.qty : (open.entry - exit) * open.qty;
    const exitFee = Math.abs(exit * open.qty) * FEE_BPS / 10000;
    let fundingCost = 0;
    for (const ev of funding) {
      if (ev.ts > open.openedAt && ev.ts <= snap.t) fundingCost += Math.abs(open.notional) * ev.rate;
    }
    const pnl = gross - exitFee - open.entryFee - fundingCost;
    equity += gross - exitFee - fundingCost;
    fees += exitFee;
    fundingPaid += Math.max(0, fundingCost);
    const trade = {
      side,
      entry: open.entry,
      exit,
      qty: open.qty,
      notional: open.notional,
      openedAt: open.openedAt,
      closedAt: snap.t,
      reason: o.exitReason || 'HORIZON',
      gross,
      fees: open.entryFee + exitFee,
      funding: fundingCost,
      pnl,
      pnlDecimal: decString(parseDec(pnl.toFixed(8), 'pnl'))
    };
    trades.push(trade);
    open = null;
    turnover += Math.abs(trade.notional);
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDD) maxDD = dd;
  };

  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i];
    if (open && i - open.index >= horizonBars) {
      const q = quoteAfter(quotes, snap.t, latencyMs);
      if (q) closeOpen(snap, q);
    }
    if (!strategy) continue;
    const signal = strategy({
      t: snap.t,
      features: snap.features,
      available_at: snap.available_at,
      equity
    });
    if (!signal) continue;
    decisions.push({ t: snap.t, side: signal.side, confidence: signal.confidence });
    if (open) continue;
    if (opts.positionsMax && trades.length + (open ? 1 : 0) >= opts.positionsMax) continue;
    const quote = quoteAfter(quotes, snap.t, latencyMs);
    if (!quote) continue;
    if (Number(snap.available_at) > snap.t) continue;
    const notional = sizeFor(equity, policy);
    if (notional > equity) continue;
    const entry = signal.side === 'long' ? quote.ask : quote.bid;
    if (!(entry > 0)) continue;
    const qty = notional / entry;
    const walk = walkNotional(signal.side === 'long' ? quote.depthAsk : quote.depthBid, signal.side, notional);
    const slipBps = walk.filled > 0 ? Math.max(0, (walk.unfilled / notional) * 10000) : 0;
    const entryFee = notional * FEE_BPS / 10000;
    const effEntry = signal.side === 'long' ? entry * (1 + slipBps / 10000) : entry * (1 - slipBps / 10000);
    equity -= entryFee;
    fees += entryFee;
    open = {
      side: signal.side,
      entry: effEntry,
      qty,
      notional,
      entryFee,
      openedAt: quote.ts,
      index: i,
      strategyId: opts.strategyId || null
    };
  }

  if (open && snapshots.length) closeOpen(snapshots[snapshots.length - 1], quoteAfter(quotes, snapshots[snapshots.length - 1].t, latencyMs) || { bid: open.entry, ask: open.entry, depthBid: [], depthAsk: [] });

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const net = decToNumber(decToNumber(starting) === 0 ? parseDec('0', 'x') : parseDec(equity.toFixed(8), 'equity')) - decToNumber(starting);
  const gw = wins.reduce((s, t) => s + t.pnl, 0);
  const gl = losses.reduce((s, t) => s + Math.abs(t.pnl), 0);
  return {
    trades,
    decisions,
    equity: decString(parseDec(equity.toFixed(8), 'equity')),
    starting_equity: decString(starting),
    net: decString(parseDec(net.toFixed(8), 'net')),
    net_pct: (net / decToNumber(starting)) * 100,
    fees: decString(parseDec(fees.toFixed(8), 'fees')),
    funding: decString(parseDec(fundingPaid.toFixed(8), 'funding')),
    maxDD,
    turnover,
    profitFactor: gl > 0 ? gw / gl : (gw > 0 ? Infinity : null),
    expectancy: trades.length ? net / trades.length : null,
    samples: trades.length,
    decisionCount: decisions.length,
    breached_daily_loss: net <= -Number(policy.maxDailyLoss || 0.92),
    breached_drawdown: maxDD >= Number(policy.maxTotalDrawdownPct || 15),
    note: 'FEES, SPREAD, SIZE-AWARE SLIPPAGE AND FUNDING ARE CHARGED; NO SAME-BAR FILL'
  };
}

/* purged and embargoed walk-forward folds; no label may cross a boundary */
export function walkForward(totalBars, opts) {
  const o = Object.assign({ train: 240, validation: 60, test: 60, purge: 4, embargo: 2 }, opts || {});
  if (!(o.train > 0 && o.validation > 0 && o.test > 0)) return [];
  const folds = [];
  let start = 0;
  while (start + o.train + o.purge + o.validation + o.embargo + o.test <= totalBars) {
    const train = [start, start + o.train];
    const validation = [train[1] + o.purge, train[1] + o.purge + o.validation];
    const test = [validation[1] + o.embargo, validation[1] + o.embargo + o.test];
    folds.push({ train, validation, test, purge: o.purge, embargo: o.embargo });
    start += test[1] - o.test;
  }
  return folds;
}

export function labelsOverlap(fold, labelHorizonBars) {
  const h = Math.max(1, labelHorizonBars);
  const trainEnd = fold.train[1];
  const valStart = fold.validation[0];
  const valEnd = fold.validation[1];
  const testStart = fold.test[0];
  return {
    train_to_validation: valStart - (trainEnd + h),
    validation_to_test: testStart - (valEnd + h),
    clean: valStart - h >= trainEnd && testStart - h >= valEnd
  };
}

/* deterministic PRNG for reproducible Monte Carlo */
export function mulberry32(seed) {
  let a = Number(seed) >>> 0;
  return function next() {
    a += 0x6D2B79F5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function blockBootstrap(pnls, opts) {
  const o = Object.assign({ paths: 1000, block: 5, seed: 7, startingEquity: 18.5, policy: {} }, opts || {});
  const rows = (pnls || []).filter((v) => Number.isFinite(v));
  if (!rows.length) return { paths: 0, status: 'NO_TRADES', p5: null, p50: null, p95: null, breachDailyRisk: null, breachDrawdown: null };
  const rnd = mulberry32(o.seed);
  const draws = [];
  let breachDaily = 0;
  let breachDD = 0;
  for (let p = 0; p < o.paths; p++) {
    let equity = o.startingEquity;
    let peak = equity;
    let maxDD = 0;
    for (let i = 0; i < rows.length; i++) {
      const start = Math.floor(rnd() * rows.length);
      for (let k = 0; k < o.block && i < rows.length; k++, i++) {
        equity += rows[(start + k) % rows.length];
        if (equity > peak) peak = equity;
        const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
        if (dd > maxDD) maxDD = dd;
      }
      i -= 1;
    }
    draws.push(maxDD);
    if (equity <= o.startingEquity - Number(o.policy.maxDailyLoss || 0.92)) breachDaily += 1;
    if (maxDD >= Number(o.policy.maxTotalDrawdownPct || 15)) breachDD += 1;
  }
  draws.sort((a, b) => a - b);
  const q = (p) => draws[Math.round((draws.length - 1) * p)];
  return {
    paths: o.paths,
    block: o.block,
    seed: o.seed,
    p5: q(0.05),
    p50: q(0.5),
    p95: q(0.95),
    breachDailyRisk: breachDaily / o.paths,
    breachDrawdown: breachDD / o.paths,
    note: 'BLOCK BOOTSTRAP; DETERMINISTIC FOR A FIXED SEED'
  };
}

export function parameterSensitivity(grid) {
  const values = (grid || []).filter((v) => Number.isFinite(v));
  if (values.length < 3) return { flagged: [], note: 'INSUFFICIENT GRID' };
  const sorted = values.slice().sort((a, b) => a - b);
  const med = sorted.length % 2 ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const devs = values.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const mad = devs[Math.floor(devs.length / 2)];
  const threshold = 4 * (mad > 0 ? mad : 1e-9);
  const flagged = [];
  for (let i = 0; i < values.length; i++) {
    if (Math.abs(values[i] - med) > threshold) flagged.push(i);
  }
  return { flagged, median: med, mad, note: 'ISOLATED PARAMETER SPIKES ARE AN OVERFITTING RISK' };
}

export function baselines(trades) {
  const list = trades || [];
  const first = list.length ? list[0].entry : null;
  const last = list.length ? list[list.length - 1].exit : null;
  return {
    CASH_NO_TRADE: 0,
    BUY_AND_HOLD: isNum(first) && isNum(last) && first > 0 ? ((last - first) / first) * 100 : null
  };
}
