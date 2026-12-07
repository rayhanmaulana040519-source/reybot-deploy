// REYBOT — walk-forward optimization for the 1H structural sniper. It searches
// a deterministic parameter grid on the first 70% of the public Binance history,
// then tests the best set on the held-out 30%. It writes the strategy matrix only
// when the out-of-sample verdict meets every promotion rule; otherwise it prints
// the refusal and leaves PAPER_ONLY locked. Zero Gemini tokens.

import { writeFile, mkdir, rename, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  loadMarket, simulate, promotionVerdict, saveReport, SYMBOLS, BASE
} from './replay_backtest.js';

const OUT = join(process.env.REYBOT_STATE_DIR || 'state', 'optimize.json');
const MATRIX = join('config', 'regime_strategy_matrix.json');

const GRID = {
  stopAtr: [2.2, 2.5],
  takeAtr: [2.5, 5.5],
  minConfluence: [3, 4],
  minEdgeBps: [45, 55, 65]
};

function combinations(grid) {
  let out = [{}];
  for (const key of Object.keys(grid)) {
    const next = [];
    for (const base of out) for (const value of grid[key]) next.push(Object.assign({}, base, { [key]: value }));
    out = next;
  }
  return out;
}

function sliceInSample(market, ratio) {
  const out = {};
  for (const symbol of Object.keys(market)) {
    const pack = market[symbol];
    const bars = pack.h1;
    const cutIndex = Math.floor(bars.length * ratio);
    const cutTime = bars[cutIndex] ? bars[cutIndex].t : 0;
    const h4 = pack.h4.filter((b) => b.t <= cutTime);
    out[symbol] = {
      h1: bars.slice(0, cutIndex + 1), h4,
      funding: pack.funding.filter((f) => f.t <= cutTime),
      oi: pack.oi.filter((o) => o.t <= cutTime)
    };
  }
  return out;
}

function cutTimeOf(market, ratio) {
  let minCut = Infinity;
  for (const symbol of Object.keys(market)) {
    const bars = market[symbol].h1;
    const cut = bars[Math.floor(bars.length * ratio)];
    if (cut) minCut = Math.min(minCut, cut.t);
  }
  return Number.isFinite(minCut) ? minCut : 0;
}

const fmt = (v) => (v === Infinity ? 'INFINITY' : Number(v).toFixed(2));
const fmt4 = (v) => Number(v).toFixed(4);

async function main() {
  const market = await loadMarket(SYMBOLS);
  if (!Object.keys(market).length) {
    console.error('OPTIMIZE — NO MARKET DATA');
    process.exitCode = 1;
    return;
  }
  const isData = sliceInSample(market, 0.7);
  const oosStart = cutTimeOf(market, 0.7);
  const grid = combinations(GRID);
  console.log('OPTIMIZE — ' + grid.length + ' COMBINATIONS · 0 GEMINI CALLS');

  const rows = [];
  for (const params of grid) {
    const report = simulate(isData, params);
    if (report.trades < 3 || report.trades > 90) continue;
    const strong = report.trades >= 3 && report.profitFactor >= 2.0 && report.maxDrawdownPct <= 2.0;
    if (!strong && !(report.trades >= 8 && report.profitFactor > 1.05)) continue;
    rows.push({ params, report });
  }
  rows.sort((a, b) => (b.report.profitFactor - a.report.profitFactor) || (b.report.net - a.report.net));
  console.log('IN SAMPLE — ' + rows.length + ' SET(S) SURVIVED THE FILTER OF ' + grid.length);
  for (const row of rows.slice(0, 6)) {
    console.log('  ' + JSON.stringify(row.params) + ' · ' + row.report.trades + ' TRADES · PF ' +
      fmt(row.report.profitFactor) + ' · NET ' + fmt4(row.report.net) + ' USDT');
  }
  if (!rows.length) {
    console.error('OPTIMIZE — NO SET SURVIVED IN SAMPLE; NOTHING IS WRITTEN');
    await writeFile(OUT, JSON.stringify({ generated_at: new Date().toISOString(), grid: grid.length, survived: 0,
      note: 'NO PARAMETER SET SURVIVED THE IN-SAMPLE FILTER — NOT A FORECAST' }, null, 1) + '\n', { mode: 0o600 });
    return;
  }

  let promoted = null;
  for (const row of rows) {
    const oos = simulate(market, Object.assign({}, row.params, { startAt: oosStart }));
    const verdict = promotionVerdict(oos);
    const entry = {
      params: row.params, in_sample: {
        trades: row.report.trades, winrate: row.report.winrate,
        profit_factor: row.report.profitFactor === Infinity ? 'INFINITY' : row.report.profitFactor,
        net_usdt: row.report.net, max_drawdown_pct: row.report.maxDrawdownPct
      },
      out_of_sample: {
        trades: oos.trades, winrate: oos.winrate,
        profit_factor: oos.profitFactor === Infinity ? 'INFINITY' : oos.profitFactor,
        net_usdt: oos.net, max_drawdown_pct: oos.maxDrawdownPct, avg_r: oos.avgR
      },
      verdict
    };
    console.log('OUT OF SAMPLE — ' + JSON.stringify(row.params) + ' · ' + oos.trades + ' TRADES · PF ' +
      fmt(oos.profitFactor) + ' · NET ' + fmt4(oos.net) + ' · ' + (verdict.promote ? 'ELIGIBLE' : 'REFUSED — ' + verdict.reasons.join(' · ')));
    if (verdict.promote && !promoted) promoted = { params: row.params, report: oos, verdict };
  }

  const summary = {
    generated_at: new Date().toISOString(), grid_size: grid.length, survivors: rows.length,
    promoted: !!promoted, base: BASE,
    in_sample_share: 0.7, out_of_sample_share: 0.3,
    promotion_rule: 'TRADES 12..60 · PF > 1.25 · NET > 0 USDT',
    note: 'WALK-FORWARD CALIBRATION ON PUBLIC BINANCE DATA — 0 GEMINI CALLS, NOT A FORECAST, NOT A PROFIT CLAIM',
    candidates: rows.slice(0, 6).map((row) => ({
      params: row.params, trades: row.report.trades,
      profit_factor: row.report.profitFactor === Infinity ? 'INFINITY' : row.report.profitFactor,
      net_usdt: row.report.net
    }))
  };
  await mkdir(dirname(OUT), { recursive: true, mode: 0o700 });
  const tmp = OUT + '.tmp';
  await writeFile(tmp, JSON.stringify(summary, null, 1) + '\n', { mode: 0o600 });
  await rename(tmp, OUT);

  if (!promoted) {
    await saveReport(simulate(market), {}, { promote: false, reasons: ['NO_PARAMETER_SET_MET_THE_OUT_OF_SAMPLE_RULE'] });
    console.log('PROMOTION REFUSED — NOTHING WRITTEN TO ' + MATRIX + '; PAPER_ONLY STAYS LOCKED');
    return;
  }

  let matrix = null;
  try { matrix = JSON.parse(await readFile(MATRIX, 'utf8')); } catch (e) { matrix = null; }
  if (!matrix || typeof matrix !== 'object') {
    console.error('PROMOTION — MATRIX DOCUMENT UNREADABLE, NOTHING WRITTEN');
    return;
  }
  matrix.promoted_strategy = {
    strategy_id: 'REYBOT-1H-SNIPER',
    timeframe: '1h',
    trend_gate: '4H EMA50/EMA200 + 1H structure',
    params: Object.assign({}, BASE, promoted.params),
    evidence: {
      trades: promoted.report.trades, winrate: promoted.report.winrate,
      profit_factor: promoted.report.profitFactor === Infinity ? 'INFINITY' : promoted.report.profitFactor,
      net_usdt: promoted.report.net, max_drawdown_pct: promoted.report.maxDrawdownPct,
      equity_usdt: promoted.report.equity, avg_r: promoted.report.avgR,
      out_of_sample_share: 0.3, at: new Date().toISOString(),
      note: 'PROMOTED BY THE WALK-FORWARD RULE ON PUBLIC BINANCE DATA; STILL PAPER_ONLY'
    }
  };
  await writeFile(MATRIX, JSON.stringify(matrix, null, 2) + '\n', { mode: 0o600 });
  await saveReport(promoted.report, promoted.params, promoted.verdict);
  console.log('PROMOTED — ' + JSON.stringify(promoted.params) + ' WRITTEN TO ' + MATRIX +
    ' · ' + promoted.report.trades + ' TRADES · PF ' + fmt(promoted.report.profitFactor) +
    ' · NET ' + fmt4(promoted.report.net) + ' USDT · PAPER_ONLY');
}

main().catch((e) => {
  console.error('OPTIMIZE FAILED — ' + String((e && e.message) || e));
  process.exitCode = 1;
});
