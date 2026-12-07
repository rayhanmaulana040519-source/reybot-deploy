// REYBOT — low-frequency structural replay: 1H entries, 4H trend gate, 3-of-4
// confluence, 0.28 USDT risk on the 18.50 USDT micro book, 2.2 ATR stop and
// 5.5 ATR target, 4h cooldown, max 2 trades per UTC day and a -5% daily halt.
// It calibrates on public Binance data and promotes nothing by itself: the
// verdict is printed and stored, never assumed.

import { writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
const HOSTS = new Set(['api.binance.com', 'fapi.binance.com']);
const OUT = join(process.env.REYBOT_STATE_DIR || 'state', 'replay.json');

export const BASE = Object.freeze({
  equity: 18.50, riskUsdt: 0.28, minNotional: 5.10, maxNotional: 6.00, maxLeverage: 3,
  feeBps: 4, slipBps: 5, cooldownMs: 4 * 3600000, maxTradesPerDay: 2,
  dailyLossPct: 5.0, stopAtr: 2.2, takeAtr: 5.5, breakevenAtr: 2.0,
  minEdgeBps: 55, minConfluence: 3
});

const mean = (l) => l.reduce((a, b) => a + b, 0) / Math.max(1, l.length);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

async function getJSON(url, ms) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname)) throw new Error('HOST_NOT_ALLOWED');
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
  return (Array.isArray(rows) ? rows : []).map((r) => ({ t: Number(r.fundingTime), rate: Number(r.fundingRate) }))
    .filter((r) => Number.isFinite(r.rate));
}

async function openInterest(symbol) {
  const rows = await getJSON('https://fapi.binance.com/futures/data/openInterestHist?symbol=' +
    symbol + '&period=1h&limit=500');
  return (Array.isArray(rows) ? rows : []).map((r) => ({ t: Number(r.timestamp), oi: Number(r.sumOpenInterest) }))
    .filter((r) => Number.isFinite(r.oi));
}

export function ema(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let v = NaN;
  for (let i = 0; i < values.length; i += 1) {
    if (i < period - 1) { out.push(NaN); continue; }
    v = Number.isFinite(v) ? values[i] * k + v * (1 - k) : mean(values.slice(0, period));
    out.push(v);
  }
  return out;
}

export function atrAt(bars, i, period) {
  let sum = 0;
  let n = 0;
  for (let j = Math.max(1, i - period + 1); j <= i; j += 1) {
    const p = bars[j - 1];
    const c = bars[j];
    sum += Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c));
    n += 1;
  }
  return n ? sum / n : NaN;
}

function swings(bars, from, to, key, cmp) {
  const out = [];
  for (let i = Math.max(2, from); i <= Math.min(to, bars.length - 3); i += 1) {
    const v = bars[i][key];
    if (cmp(v, bars[i - 1][key]) && cmp(v, bars[i - 2][key]) &&
        cmp(v, bars[i + 1][key]) && cmp(v, bars[i + 2][key])) out.push(v);
  }
  return out;
}

export function structure(bars, i) {
  const lows = swings(bars, i - 70, i, 'l', (a, b) => a <= b);
  const highs = swings(bars, i - 70, i, 'h', (a, b) => a >= b);
  const up = lows.length >= 2 && lows[lows.length - 1] > lows[lows.length - 2];
  const down = highs.length >= 2 && highs[highs.length - 1] < highs[highs.length - 2];
  return { up, down };
}

function lastByTime(list, t) {
  let row = null;
  for (const r of list) if (r.t <= t) row = r;
  return row;
}

/* four confluence checks; at least three must agree with the side */
export function confluence(bars, i, long, fund, oi) {
  const c = bars[i];
  const atr = atrAt(bars, i, 14);
  if (!(atr > 0)) return { count: 0, atr, checks: [] };
  const e21v = Number.isFinite(c.e21) ? c.e21 : ema(bars.map((b) => b.c), 21)[i];
  const vwap = mean(bars.slice(Math.max(0, i - 20), i + 1).map((b) => b.c));
  const zone = Math.abs(c.c - e21v) / c.c <= 0.005 || Math.abs(c.c - vwap) / c.c <= 0.005;
  const volAvg = mean(bars.slice(Math.max(0, i - 20), i).map((b) => b.v));
  const contract = mean(bars.slice(Math.max(0, i - 3), i).map((b) => b.v)) < volAvg * 0.8;
  const expand = c.v > volAvg * 1.2;
  const pullback = zone && contract && expand;
  const f = lastByTime(fund, c.t);
  const payoff = !!f && (long ? f.rate <= 0 : f.rate >= 0);
  const buyRatio = c.v > 0 ? c.buy / c.v : NaN;
  const flow = Number.isFinite(buyRatio) && (long ? buyRatio >= 0.55 : buyRatio <= 0.45);
  const oiNow = lastByTime(oi, c.t);
  const oiPast = lastByTime(oi, c.t - 3 * 3600000);
  const oiRising = !!oiNow && !!oiPast && oiNow.oi > oiPast.oi;
  const hi = Math.max(...bars.slice(Math.max(0, i - 20), i).map((b) => b.h));
  const lo = Math.min(...bars.slice(Math.max(0, i - 20), i).map((b) => b.l));
  const roc = ((c.c - bars[Math.max(0, i - 6)].c) / bars[Math.max(0, i - 6)].c) * 100;
  const reversal = long ? (c.c > c.o && roc <= -1.5) : (c.c < c.o && roc >= 1.5);
  const move = (long ? c.c > hi : c.c < lo) && oiRising;
  const checks = [
    { id: 'PULLBACK_ZONE', ok: pullback },
    { id: 'FUNDING_PAYOFF', ok: payoff },
    { id: 'ORDER_FLOW', ok: flow },
    { id: 'BREAKOUT_OR_REVERSAL', ok: move || reversal }
  ];
  return { count: checks.filter((x) => x.ok).length, atr, checks };
}

export function simulate(data, params) {
  const p = Object.assign({}, BASE, params || {});
  const trades = [];
  for (const symbol of Object.keys(data)) {
    const pack = data[symbol];
    if (!pack) continue;
    const bars = pack.h1;
    const h4 = pack.h4;
    if (!bars || bars.length < 260 || !h4 || h4.length < 210) continue;
    const h4c = h4.map((b) => b.c);
    const fast = ema(h4c, 50);
    const slow = ema(h4c, 200);
    const e21 = ema(bars.map((b) => b.c), 21);
    let day = 0;
    let dayStart = p.equity;
    let equity = p.equity;
    let cool = 0;
    const perDay = new Map();
    let open = null;
    for (let i = 210; i < bars.length - 1; i += 1) {
      const c = bars[i];
      const next = bars[i + 1];
      c.e21 = e21[i];
      const d = Math.floor(c.t / 86400000);
      if (d !== day) { day = d; dayStart = equity; }
      if (p.startAt && c.t < p.startAt) { open = null; continue; }
      if (equity <= dayStart * (1 - p.dailyLossPct / 100)) { open = null; continue; }
      if (open) {
        const side = open.side === 'long' ? 1 : -1;
        if (!open.moved && side * (c.h - open.breakeven) >= 0) { open.stop = open.breakeven; open.moved = true; }
        const stopHit = side * (c.l - open.stop) <= 0;
        const takeHit = side * (c.h - open.take) >= 0;
        if (stopHit || takeHit) {
          const exit = stopHit ? open.stop : open.take;
          const gross = side * (exit - open.entry) * open.qty;
          const fees = (open.notional + exit * open.qty) * (p.feeBps / 10000);
          const slip = open.notional * (p.slipBps / 10000) * 2;
          const pnl = gross - fees - slip;
          equity += pnl;
          trades.push({
            symbol, side: open.side, at: open.at, entry: open.entry, exit,
            qty: open.qty, notional: open.notional, pnl, fees, slip,
            r: (side * (exit - open.entry)) / open.riskDistance,
            reason: takeHit ? 'TAKE' : 'STOP', checks: open.checks
          });
          cool = c.t + p.cooldownMs;
          open = null;
        }
        continue;
      }
      if (c.t < cool) continue;
      if ((perDay.get(d) || 0) >= p.maxTradesPerDay) continue;
      let j = h4.length - 1;
      while (j > 0 && h4[j].t > c.t) j -= 1;
      const long = fast[j] > slow[j];
      const short = fast[j] < slow[j];
      const st = structure(bars, i);
      const sideName = long && st.up ? 'long' : short && st.down ? 'short' : null;
      if (!sideName) continue;
      const conf = confluence(bars, i, sideName === 'long', pack.funding || [], pack.oi || []);
      if (conf.count < p.minConfluence || !(conf.atr > 0)) continue;
      const riskDistance = p.stopAtr * conf.atr;
      const takeDistance = p.takeAtr * conf.atr;
      const costs = (p.feeBps + p.slipBps) * 2;
      /* break-even 50% hit rate: only the 2.5R asymmetry clears the cost */
      const edge = 0.5 * (takeDistance / c.c) * 10000 - 0.5 * (riskDistance / c.c) * 10000 - costs;
      if (edge < p.minEdgeBps) continue;
      const entry = next.o;
      const side = sideName === 'long' ? 1 : -1;
      const notional = clamp((p.riskUsdt / riskDistance) * entry, p.minNotional, p.maxNotional);
      if (notional / p.maxLeverage > equity) continue;
      open = {
        symbol, side: sideName, at: c.t, entry, qty: notional / entry, notional,
        stop: entry - side * riskDistance, take: entry + side * takeDistance,
        breakeven: entry + side * riskDistance * (p.breakevenAtr / p.stopAtr) +
          side * (costs / 10000) * entry,
        riskDistance, moved: false,
        checks: conf.checks.filter((x) => x.ok).map((x) => x.id)
      };
      perDay.set(d, (perDay.get(d) || 0) + 1);
    }
  }
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl < 0);
  const gw = wins.reduce((a, t) => a + t.pnl, 0);
  const gl = Math.abs(losses.reduce((a, t) => a + t.pnl, 0));
  const net = trades.reduce((a, t) => a + t.pnl, 0);
  let peak = p.equity;
  let dd = 0;
  let eq = p.equity;
  for (const t of trades) { eq += t.pnl; peak = Math.max(peak, eq); dd = Math.max(dd, ((peak - eq) / peak) * 100); }
  return {
    trades: trades.length, wins: wins.length, losses: losses.length,
    winrate: trades.length ? (wins.length / trades.length) * 100 : 0,
    profitFactor: gl > 0 ? gw / gl : (gw > 0 ? Infinity : 0),
    net, fees: trades.reduce((a, t) => a + t.fees, 0),
    equity: p.equity + net, maxDrawdownPct: dd,
    avgR: trades.length ? mean(trades.map((t) => t.r)) : 0,
    detail: trades
  };
}

export function promotionVerdict(r) {
  const reasons = [];
  /* a small but strong sample may promote: at least three trades, profit factor
     of 2.0 or more and a drawdown of 2.0% or less */
  const smallButStrong = r.trades >= 3 && r.profitFactor >= 2.0 && r.maxDrawdownPct <= 2.0;
  if (r.trades < 12 && !smallButStrong) reasons.push('TRADES_BELOW_12');
  if (r.trades > 60) reasons.push('TRADES_ABOVE_60');
  if (!(r.profitFactor > 1.25)) reasons.push('PROFIT_FACTOR_NOT_ABOVE_1_25');
  if (!(r.net > 0)) reasons.push('NET_NOT_POSITIVE');
  return { promote: reasons.length === 0, small_but_strong: smallButStrong, reasons };
}

export async function loadMarket(symbols) {
  const out = {};
  for (const symbol of symbols) {
    try {
      const [h1, h4, fund, oi] = await Promise.all([
        klines(symbol, '1h', 720), klines(symbol, '4h', 240),
        funding(symbol).catch(() => []), openInterest(symbol).catch(() => [])
      ]);
      if (h1.length < 260 || h4.length < 210) {
        console.error('REPLAY ' + symbol + ' SKIPPED — SERIES TOO SHORT');
        continue;
      }
      out[symbol] = { h1, h4, funding: fund, oi };
    } catch (e) {
      console.error('REPLAY ' + symbol + ' SKIPPED — ' + String((e && e.message) || e));
    }
  }
  return out;
}

export async function saveReport(report, params, verdict) {
  const out = {
    generated_at: new Date().toISOString(), timeframe: '1h',
    trend_gate: '4H EMA50/EMA200 + 1H structure', base: BASE, params: params || {},
    symbols: SYMBOLS, trades: report.trades, wins: report.wins, losses: report.losses,
    winrate: report.winrate,
    profit_factor: report.profitFactor === Infinity ? 'INFINITY' : report.profitFactor,
    net_usdt: report.net, fees_usdt: report.fees, equity_usdt: report.equity,
    max_drawdown_pct: report.maxDrawdownPct, avg_r: report.avgR,
    promotion: verdict,
    note: 'DETERMINISTIC CALIBRATION ON PUBLIC BINANCE DATA — NOT A FORECAST, NOT A PROFIT CLAIM'
  };
  await mkdir(dirname(OUT), { recursive: true, mode: 0o700 });
  const tmp = OUT + '.tmp';
  await writeFile(tmp, JSON.stringify(Object.assign({}, out, { detail: report.detail.slice(-200) }), null, 1) + '\n',
    { mode: 0o600 });
  await rename(tmp, OUT);
  return out;
}

function printReport(out) {
  console.log('REPLAY 1H — ' + out.trades + ' TRADES · ' + out.wins + ' WINS · ' +
    out.winrate.toFixed(1) + '% · PF ' +
    (typeof out.profit_factor === 'number' ? out.profit_factor.toFixed(2) : out.profit_factor) +
    ' · NET ' + out.net_usdt.toFixed(4) + ' USDT · MAX DD ' +
    out.max_drawdown_pct.toFixed(2) + '% · EQUITY ' + out.equity_usdt.toFixed(2) + ' USDT');
  console.log('PROMOTION ' + (out.promotion.promote ? 'ELIGIBLE' : 'REFUSED — ' + out.promotion.reasons.join(' · ')));
}

async function main() {
  const market = await loadMarket(SYMBOLS);
  if (!Object.keys(market).length) { console.error('REPLAY — NO MARKET DATA'); process.exitCode = 1; return; }
  const report = simulate(market);
  const verdict = promotionVerdict(report);
  const out = await saveReport(report, {}, verdict);
  printReport(out);
  for (const t of report.detail.slice(-12)) {
    console.log('  ' + t.symbol + ' ' + t.side.toUpperCase() + ' ' + t.reason + ' · R ' +
      t.r.toFixed(2) + ' · ' + t.pnl.toFixed(4) + ' USDT · ' + t.checks.join('+'));
  }
}

if (process.argv[1] && process.argv[1].endsWith('replay_backtest.js')) {
  main().catch((e) => { console.error('REPLAY FAILED — ' + String((e && e.message) || e)); process.exitCode = 1; });
}
