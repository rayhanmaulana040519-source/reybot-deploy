// AXON Wave D — comparable-event memory. Episodes are pre-registered, distances
// are deterministic, statistics disclose small samples and overlap, and an
// outcome is never part of a decision-time vector.

import { PointInTimeQueryGuard } from './pit.js';

const DEFAULTS = { maxMissingRatio: 0.2, k: 10 };

export const TRIGGERS = Object.freeze([
  'VOLATILITY_EXPANSION', 'LIQUIDATION_CASCADE', 'FUNDING_EXTREME',
  'TOKEN_UNLOCK', 'CONFIRMED_EVENT', 'NEGATIVE_CONTROL'
]);

export function makeEpisode(input) {
  const e = Object.assign({}, input);
  if (!e.episode_id || !e.trigger || TRIGGERS.indexOf(e.trigger) < 0) {
    throw new Error('EPISODE — unknown or missing trigger');
  }
  if (!(Number(e.as_of) > 0) || !(Number(e.available_at) >= Number(e.as_of))) {
    throw new Error('EPISODE — invalid as_of/available_at');
  }
  if (!e.features || typeof e.features !== 'object') throw new Error('EPISODE — features required');
  return e;
}

/* weighted Euclidean over standardized features; missing features are skipped
   and counted, and a candidate above the missingness budget is excluded */
export function distance(a, b, weights) {
  let sum = 0;
  let used = 0;
  let missing = 0;
  const contributions = {};
  for (const key of Object.keys(weights)) {
    const w = Number(weights[key]);
    const x = Number(a[key]);
    const y = Number(b[key]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) { missing += 1; continue; }
    const d = (x - y) * (x - y) * w;
    contributions[key] = d;
    sum += d;
    used += 1;
  }
  return { distance: Math.sqrt(sum), used, missing, contributions };
}

export class MemoryEngine {
  constructor(guard) {
    this.guard = guard;
    this.episodes = [];
  }

  add(episode) {
    this.episodes.push(makeEpisode(episode));
    return episode;
  }

  /* the query vector is built only from rows visible at the cutoff */
  visibleEpisodes() {
    const cut = this.guard.cutoff();
    return this.episodes.filter((e) => Number(e.available_at) <= cut);
  }

  similar(queryVector, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const weights = o.weights || {};
    const keys = Object.keys(weights);
    const missingInQuery = keys.filter((k) => !Number.isFinite(Number(queryVector[k]))).length;
    const rows = [];
    for (const ep of this.visibleEpisodes()) {
      if (o.excludeId && ep.episode_id === o.excludeId) continue;
      const d = distance(queryVector, ep.features, weights);
      const ratio = keys.length ? d.missing / keys.length : 0;
      if (ratio > o.maxMissingRatio) continue;
      rows.push({ episode: ep, distance: d.distance, missing_ratio: ratio, contributions: d.contributions });
    }
    rows.sort((a, b) => (a.distance - b.distance) || (a.episode.episode_id < b.episode.episode_id ? -1 : 1));
    return { queryMissing: missingInQuery, neighbours: rows.slice(0, o.k) };
  }
}

/* statistics over outcomes the caller has already read through the guard */
export function distribution(returns, baseline) {
  const vals = (returns || []).filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b);
  const n = vals.length;
  const warnings = [];
  if (n < 15) warnings.push('SMALL_SAMPLE_WARNING');
  if (!n) {
    return { n: 0, warnings, median: null, iqr: null, mean: null, sd: null, ci95: null, baseRate: baseline || null };
  }
  const mean = vals.reduce((s, v) => s + v, 0) / n;
  const sd = n > 1 ? Math.sqrt(vals.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (n - 1)) : 0;
  const median = n % 2 ? vals[(n - 1) / 2] : (vals[n / 2 - 1] + vals[n / 2]) / 2;
  const q1 = vals[Math.floor(n * 0.25)];
  const q3 = vals[Math.floor(n * 0.75)];
  const se = n > 1 ? sd / Math.sqrt(n) : 0;
  return {
    n,
    warnings,
    mean,
    sd,
    median,
    iqr: [q1, q3],
    ci95: [mean - 1.96 * se, mean + 1.96 * se],
    baseRate: baseline || null,
    note: 'HISTORICAL FREQUENCY IS NOT A CALIBRATED PROBABILITY'
  };
}

/* overlapping forward windows reduce the effective sample size */
export function effectiveSample(episodes, horizonMs) {
  const rows = (episodes || []).slice().sort((a, b) => a.as_of - b.as_of);
  const n = rows.length;
  if (!n) return { n: 0, nEff: 0, overlaps: 0, warnings: ['SMALL_SAMPLE_WARNING'] };
  let clusters = 1;
  for (let i = 1; i < n; i++) {
    if (rows[i].as_of - rows[i - 1].as_of >= horizonMs) clusters += 1;
  }
  const warnings = [];
  if (n < 15) warnings.push('SMALL_SAMPLE_WARNING');
  if (clusters < n) warnings.push('OVERLAPPING_WINDOW_CAVEAT');
  return { n, nEff: clusters, overlaps: n - clusters, warnings };
}
