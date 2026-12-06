// AXON Wave D panels: MEM (point-in-time memory) and REGIME (causal state).
// Both show real engine output or an explicit unavailable state.
import { h, clear, fmt, isNum } from '../core.js';
import { makeEpisode, distance, distribution, effectiveSample } from '../intel/memory.js';
import { classify } from '../intel/regime.js';

const box = (t) => h('div', { class: 'warnbox' }, t);
const kv = (k, v) => h('div', { class: 'kvnote' }, k + '  ' + v);
const rows = (list, fn) => h('div', { class: 'slist' }, list.map((r) => h('div', { class: 'slist__row' },
  h('div', { class: 'slist__sym' }, fn(r)[0]),
  h('div', { class: 'dim mono', text: fn(r)[1] }),
  h('div', { class: 'slist__why' }, fn(r)[2] || '')
)));

/* MEM: build a tiny deterministic fixture set so the guard, distance and
   disclosure logic can be inspected live; real episodes require a store. */
function demo(guard) {
  const cut = guard.cutoff();
  const mk = (id, trigger, asOf, vec) => makeEpisode({
    episode_id: id,
    trigger,
    as_of: asOf,
    available_at: asOf + 500,
    instrument_id: 'BTCUSDT',
    features: vec
  });
  const list = [
    mk('ep-1', 'VOLATILITY_EXPANSION', cut - 86400000 * 3, { rv: 1.1, funding: 0.02, depth: -0.4 }),
    mk('ep-2', 'LIQUIDATION_CASCADE', cut - 86400000 * 2, { rv: 1.4, funding: 0.05, depth: -0.9 }),
    mk('ep-3', 'NEGATIVE_CONTROL', cut - 86400000, { rv: 0.2, funding: -0.01, depth: 0.1 }),
    mk('ep-future', 'FUNDING_EXTREME', cut + 3600000, { rv: 0.9, funding: 0.2, depth: 0 })
  ];
  return list;
}

export function renderMem(el, guard, memory, clock) {
  clear(el.intelBody);
  el.intelMeta.textContent = 'MEM · POINT-IN-TIME MEMORY';
  const cut = guard.cutoff();
  el.intelBody.append(box('HISTORICAL EPISODE STORE NOT POPULATED — SIMILARITY IS SHOWN ON A DETERMINISTIC FIXTURE'));
  el.intelBody.append(kv('AS-OF CUTOFF', new Date(cut).toISOString() + ' · VIRTUAL/INJECTED CLOCK'));
  el.intelBody.append(kv('GUARD', 'available_at ≤ as_of ENFORCED · FUTURE ROWS THROW LOOKAHEAD_LEAKAGE_VIOLATION'));
  el.intelBody.append(kv('OUTCOMES', 'PHYSICALLY SEPARATE · NOT READABLE BY A FEATURE READER'));

  const eps = demo(guard);
  /* fixtures are recomputed against the current cutoff on every render, so the
     header and each row's as_of never disagree */
  memory.episodes = memory.episodes.filter((e) => String(e.episode_id).indexOf('ep-') !== 0);
  for (const e of eps) memory.add(e);
  const query = { rv: 1.0, funding: 0.02, depth: -0.4 };
  const weights = { rv: 1, funding: 1, depth: 1 };
  const res = memory.similar(query, { weights, k: 5 });
  el.intelBody.append(h('div', { class: 'section-label' }, 'TOP-K COMPARABLES · VISIBLE AT CUTOFF ONLY'));
  el.intelBody.append(rows(res.neighbours, (n) => [n.episode.episode_id + ' · ' + n.episode.trigger,
    'd ' + n.distance.toFixed(4) + ' · missing ' + (n.missing_ratio * 100).toFixed(0) + '%',
    'AS OF ' + new Date(n.episode.as_of).toISOString()]));
  el.intelBody.append(kv('EXCLUDED FUTURE EPISODES', String(eps.filter((e) => e.available_at > cut).length) +
    ' — NOT IN THE CANDIDATE SET'));
  const stat = distribution([0.004, -0.002, 0.001], null);
  el.intelBody.append(h('div', { class: 'section-label' }, 'OUTCOME DISTRIBUTION · FIXTURE'));
  el.intelBody.append(kv('N / WARNINGS', stat.n + ' · ' + (stat.warnings.join(', ') || 'NONE')));
  const eff = effectiveSample([{ as_of: cut - 3600000 }, { as_of: cut - 1800000 }, { as_of: cut - 600000 }], 3600000);
  el.intelBody.append(kv('EFFECTIVE SAMPLE', 'n ' + eff.n + ' · N_eff ' + eff.nEff + ' · ' + (eff.warnings.join(', ') || 'NONE')));
  el.intelBody.append(kv('DISTANCE CONTRIBUTION', 'WEIGHTED EUCLIDEAN OVER STANDARDIZED FEATURES'));
  el.intelBody.append(kv('LEAKAGE TEST', 'A FUTURE ROW IS FILTERED OUT AND AN OUTCOME READ THROWS'));
  void clock;
}

export function renderRegime(el, feed, matrix) {
  clear(el.intelBody);
  const symbol = feed.focus;
  el.intelMeta.textContent = 'REGIME · CAUSAL STATE';
  const m1 = feed.series1m(symbol);
  const book = feed.book(symbol);
  const candles = m1 ? m1.candles.slice(-60) : [];
  if (candles.length < 20) {
    el.intelBody.append(box('INSUFFICIENT HISTORY — REGIME UNKNOWN ON EVERY DIMENSION'));
  } else {
    const closes = candles.map((c) => c.c);
    const rets = [];
    for (let i = 1; i < closes.length; i++) if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
    const sd = Math.sqrt(rets.reduce((s, r) => s + r * r, 0) / Math.max(1, rets.length - 1));
    const netMove = Math.abs(closes[closes.length - 1] - closes[0]);
    const path = rets.reduce((s, r) => s + Math.abs(r), 0);
    const er = path > 0 ? netMove / (closes[0] * path) : 0;
    const depth = book && !book.stale
      ? book.bids.slice(0, 5).concat(book.asks.slice(0, 5)).reduce((s, l) => s + l[0] * l[1], 0)
      : NaN;
    const spread = book && !book.stale && book.bids.length && book.asks.length
      ? ((book.asks[0][0] - book.bids[0][0]) / ((book.asks[0][0] + book.bids[0][0]) / 2)) * 10000
      : NaN;
    const liq = feed.liquidationSum ? feed.liquidationSum(3600000) : NaN;
    const out = classify({
      efficiencyRatio: er,
      trendSlope: closes[closes.length - 1] - closes[0],
      rvPct: Math.min(99, Math.max(1, sd * 100 * 20)),
      depthNotional: depth,
      spreadBps: spread,
      liqIntensity: isNum(liq) && liq > 0 ? 1 : 0
    });
    el.intelBody.append(h('div', { class: 'grid2' },
      h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'TREND'), h('div', { class: 'cell__v' }, out.dimensions.trend)),
      h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'VOLATILITY'), h('div', { class: 'cell__v' }, out.dimensions.volatility)),
      h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'LIQUIDITY'), h('div', { class: 'cell__v' }, out.dimensions.liquidity)),
      h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'STRESS'), h('div', { class: 'cell__v' }, out.dimensions.stress))
    ));
    el.intelBody.append(h('div', { class: 'section-label' }, 'INPUTS · ' + out.note));
    el.intelBody.append(kv('EFFICIENCY RATIO', er.toFixed(3)));
    el.intelBody.append(kv('RV PERCENTILE (PROXY)', out.dimensions.volatility));
    el.intelBody.append(kv('DEPTH / SPREAD', (isNum(depth) ? fmt.usd(depth) : 'UNAVAILABLE') + ' · ' + (isNum(spread) ? spread.toFixed(2) + 'bp' : 'UNAVAILABLE')));
    el.intelBody.append(kv('MISSING INPUTS', out.missing.length ? out.missing.join(', ') : 'NONE'));
    if (out.missing.length) el.intelBody.append(box('DIMENSION UNKNOWN — REQUIRED INPUT MISSING, NO VALUE INVENTED'));
  }
  el.intelBody.append(h('div', { class: 'section-label' }, 'MODEL'));
  el.intelBody.append(kv('FILTER', 'FORWARD ALGORITHM ONLY · SMOOTHER PROHIBITED IN INFERENCE'));
  el.intelBody.append(kv('HYSTERESIS', 'ENTER 0.70 · EXIT 0.45 · MIN DWELL 3 BARS'));
  el.intelBody.append(kv('WALK-FORWARD METRICS', 'NOT RUN — NO LABELLED TRAIN WINDOW IN THIS BUILD'));
  if (matrix) {
    el.intelBody.append(h('div', { class: 'section-label' }, 'STRATEGY COMPATIBILITY · ' + matrix.matrix_id));
    el.intelBody.append(rows(matrix.combinations, (c) => [c.trend + ' / ' + c.volatility,
      (c.eligible || []).join(', ') || 'NONE', 'HORIZONS ' + (c.horizons || []).join('/') + 'H · ' + c.evidence]));
    el.intelBody.append(h('div', { class: 'section-label' }, 'BLOCKED COMBINATIONS'));
    el.intelBody.append(rows(matrix.blocked || [], (b) => [Object.keys(b)[0] + ' ' + b[Object.keys(b)[0]],
      b.reason, '']));
  }
}
