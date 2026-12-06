// REYBOT — zero-token historical replay. It fetches the last fourteen days of
// public fifteen-minute klines and funding rates from Binance and Bybit, steps a
// virtual clock bar by bar (never Date.now for the replay), and writes the
// reflection lessons and the four analyst weights into the mounted state folder.
// It is a calibration run, not a forecast and not a profitability claim.

import { writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const SYMBOLS = ['BTCUSDT', 'ETHUSDT'];
const DAYS = 14;
const FEE_BPS = 4;
const OUT_PATH = join(process.env.REYBOT_STATE_DIR || 'state', 'replay.json');
const ANALYSTS = ['ORDER_FLOW_ANALYST', 'DERIVATIVES_ANALYST', 'ONCHAIN_ANALYST', 'CROSS_VENUE_ANALYST'];
const HOSTS = new Set(['api.binance.com', 'fapi.binance.com', 'api.bybit.com']);

let virtualNow = 0;

async function getJSON(url, timeoutMs) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !HOSTS.has(parsed.hostname)) {
    throw new Error('HOST_NOT_ALLOWED ' + parsed.hostname);
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => { try { ctl.abort(); } catch (e) { /* ignore */ } }, timeoutMs || 15000);
  try {
    const res = await fetch(parsed.toString(), { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally { clearTimeout(timer); }
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const mean = (list) => list.reduce((a, b) => a + b, 0) / Math.max(1, list.length);

function atr(candles, index, length) {
  let sum = 0;
  let n = 0;
  for (let i = Math.max(1, index - length + 1); i <= index; i += 1) {
    const p = candles[i - 1];
    const c = candles[i];
    sum += Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c));
    n += 1;
  }
  return n ? sum / n : NaN;
}

async function candles(symbol) {
  const limit = Math.min(1500, DAYS * 96 + 60);
  const url = 'https://api.binance.com/api/v3/klines?interval=15m&limit=' + limit + '&symbol=' + symbol;
  const rows = await getJSON(url);
  return (Array.isArray(rows) ? rows : []).map((b) => ({
    t: Number(b[0]), o: Number(b[1]), h: Number(b[2]), l: Number(b[3]),
    c: Number(b[4]), v: Number(b[5]), buy: Number(b[9]), q: Number(b[7])
  })).filter((c) => c.c > 0 && c.h > 0 && c.l > 0);
}

async function funding(symbol) {
  const url = 'https://fapi.binance.com/fapi/v1/fundingRate?limit=200&symbol=' + symbol;
  const rows = await getJSON(url);
  return (Array.isArray(rows) ? rows : []).map((r) => ({ t: Number(r.fundingTime), rate: Number(r.fundingRate) }))
    .filter((r) => Number.isFinite(r.rate));
}

/* one deterministic variant per analyst: a rule that can win or lose */
const RULES = {
  ORDER_FLOW_ANALYST: (candles, i) => {
    const recent = candles.slice(Math.max(0, i - 19), i + 1);
    const buy = recent.reduce((a, c) => a + c.buy, 0) / Math.max(1, recent.reduce((a, c) => a + c.v, 0));
    return buy > 0.55 ? 'long' : buy < 0.45 ? 'short' : null;
  },
  DERIVATIVES_ANALYST: (candles, i, fund) => {
    const rate = fund[i] ? fund[i].rate : 0;
    const roc = ((candles[i].c - candles[Math.max(0, i - 20)].c) / candles[Math.max(0, i - 20)].c) * 100;
    if (rate > 0.0002 && roc > 0.5) return 'short';
    if (rate < -0.0002 && roc < -0.5) return 'long';
    return null;
  },
  ONCHAIN_ANALYST: (candles, i) => {
    const v = mean(candles.slice(Math.max(0, i - 5), i + 1).map((c) => c.v));
    const all = mean(candles.slice(Math.max(0, i - 40), i + 1).map((c) => c.v));
    return v > all * 1.2 ? null : v < all * 0.8 ? 'long' : null;
  },
  CROSS_VENUE_ANALYST: (candles, i) => {
    const c = candles[i];
    const range = Math.abs(c.c - c.o) / c.o;
    return range > 0.001 ? (c.c > c.o ? 'long' : 'short') : null;
  }
};

async function main() {
  const results = [];
  for (const symbol of SYMBOLS) {
    let bars = [];
    let fund = [];
    try {
      bars = await candles(symbol);
      fund = await funding(symbol);
    } catch (e) {
      console.error('REPLAY ' + symbol + ' SKIPPED — ' + String((e && e.message) || e));
      continue;
    }
    if (bars.length < 200) {
      console.error('REPLAY ' + symbol + ' SKIPPED — SERIES TOO SHORT');
      continue;
    }
    for (let i = 60; i < bars.length - 2; i += 1) {
      virtualNow = bars[i].t;
      const next = bars[i + 1];
      const value = atr(bars, i, 14);
      if (!(value > 0)) continue;
      for (const analyst of ANALYSTS) {
        const bias = RULES[analyst](bars, i, fund);
        if (!bias) continue;
        const side = bias === 'long' ? 1 : -1;
        const entry = next.o;
        const stop = entry - side * 1.5 * value;
        const target = entry + side * 3 * value;
        let exit = next.c;
        let reason = 'TIME';
        if (side * (next.l - stop) <= 0) { exit = stop; reason = 'STOP'; }
        else if (side * (next.h - target) >= 0) { exit = target; reason = 'TARGET'; }
        const gross = (side > 0 ? exit - entry : entry - exit);
        const fees = (entry + exit) * (FEE_BPS / 10000);
        results.push({
          analyst, symbol, at: bars[i].t, side: bias, entry, exit, reason,
          pnl: gross - fees, rMultiple: (side * (exit - entry)) / (1.5 * value)
        });
      }
    }
  }

  const weights = {};
  const lessons = [];
  for (const analyst of ANALYSTS) {
    const rows = results.filter((r) => r.analyst === analyst);
    const wins = rows.filter((r) => r.pnl > 0).length;
    const accuracy = rows.length ? wins / rows.length : 0.5;
    weights[analyst] = clamp(1 + (accuracy - 0.5), 0.5, 1.5);
    lessons.push({ analyst, trades: rows.length, wins, accuracy, weight: weights[analyst] });
  }
  const overall = {
    generated_at: new Date().toISOString(),
    virtual_clock_ms: virtualNow,
    days: DAYS,
    symbols: SYMBOLS,
    trades: results.length,
    wins: results.filter((r) => r.pnl > 0).length,
    net: results.reduce((a, r) => a + r.pnl, 0),
    fee_bps: FEE_BPS,
    weights,
    lessons,
    note: 'REPLAY CALIBRATION, NOT A FORECAST AND NOT A PROFITABILITY CLAIM'
  };
  await mkdir(dirname(OUT_PATH), { recursive: true, mode: 0o700 });
  const tmp = OUT_PATH + '.tmp';
  await writeFile(tmp, JSON.stringify(overall, null, 1) + '\n', { mode: 0o600 });
  await rename(tmp, OUT_PATH);
  console.log('REPLAY OK — ' + overall.trades + ' TRADES · ' + overall.wins + ' WINS · NET ' +
    overall.net.toFixed(4) + ' USDT · 0 GEMINI CALLS');
  for (const row of lessons) {
    console.log('  ' + row.analyst + ' · ' + row.trades + ' TRADES · ' +
      (row.accuracy * 100).toFixed(1) + '% · WEIGHT ' + row.weight.toFixed(2) + 'x');
  }
}

main().catch((e) => {
  console.error('REPLAY FAILED — ' + String((e && e.message) || e));
  process.exitCode = 1;
});
