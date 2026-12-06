// AXON Wave D — point-in-time store with physical outcome isolation and a
// centralized anti-leakage guard. Every read is filtered by
// `available_at <= clock.asOfCutoff()`; a future record throws instead of
// being silently included.

import { nowMs } from '../core.js';
import { makeFeatureSnapshot } from '../contracts.js';

export const LOOKAHEAD = 'LOOKAHEAD_LEAKAGE_VIOLATION';

function leak(message) {
  const err = new Error(LOOKAHEAD + ' — ' + message);
  err.code = LOOKAHEAD;
  return err;
}

export class PointInTimeStore {
  constructor() {
    this.features = [];        // decision-time feature rows
    this.outcomes = new Map(); // episode_id -> post-event outcomes (separate)
    this.news = [];            // available_at-stamped headlines
  }

  putFeature(rec) {
    const snap = makeFeatureSnapshot(rec);
    this.features.push(snap);
    return snap;
  }

  /* outcomes live in their own map, keyed by episode, never merged into rows */
  putOutcome(episodeId, outcome) {
    if (!episodeId || !outcome) return null;
    const rec = Object.assign({ episode_id: episodeId, stored_at: nowMs() }, outcome);
    this.outcomes.set(episodeId, rec);
    return rec;
  }

  putNews(rec) {
    if (!rec || !rec.title) return null;
    const item = {
      id: rec.id || 'n-' + (this.news.length + 1),
      title: String(rec.title),
      published_at: Number(rec.published_at) || nowMs(),
      available_at: Number(rec.available_at) || Number(rec.published_at) || nowMs(),
      revision: Number(rec.revision) || 0
    };
    this.news.push(item);
    return item;
  }
}

export class PointInTimeQueryGuard {
  constructor(store, clock, opts) {
    this.store = store;
    this.clock = clock;
    this.role = (opts && opts.role) || 'FEATURE_READER';
  }

  cutoff() {
    const c = this.clock.asOfCutoff();
    return c instanceof Date ? c.getTime() : Number(c);
  }

  assertVisible(rec) {
    if (!rec) throw leak('record missing');
    const at = Number(rec.available_at);
    if (!(at > 0)) throw leak('record has no available_at');
    if (at > this.cutoff()) throw leak('available_at ' + at + ' is after cutoff ' + this.cutoff());
    return rec;
  }

  features(query) {
    const q = query || {};
    const cut = this.cutoff();
    return this.store.features
      .filter((r) => {
        if (q.instrument_id && r.instrument_id !== q.instrument_id) return false;
        if (q.feature_version && r.feature_version !== q.feature_version) return false;
        return Number(r.available_at) <= cut;
      })
      .sort((a, b) => (a.as_of - b.as_of) || (a.feature_id < b.feature_id ? -1 : 1));
  }

  news(query) {
    const cut = this.cutoff();
    const q = query || {};
    return this.store.news
      .filter((n) => Number(n.available_at) <= cut)
      .filter((n) => (q.since ? n.available_at >= q.since : true))
      .sort((a, b) => a.available_at - b.available_at);
  }

  /* outcomes are readable only by an explicitly privileged research reader,
     and never before the episode's own outcome horizon has elapsed */
  outcomes(episodeId) {
    if (this.role !== 'OUTCOME_READER') throw leak('outcome access denied to role ' + this.role);
    const rec = this.store.outcomes.get(episodeId);
    if (!rec) return null;
    if (Number(rec.available_at) > this.cutoff()) throw leak('outcome not yet knowable');
    return rec;
  }
}

/* Scaler fitted strictly on a past window; later data cannot change it. */
export class FeatureScaler {
  constructor(artifact) {
    this.artifact = artifact || null;
  }

  static fit(rows, keys, opts) {
    const o = opts || {};
    const method = o.method === 'ROBUST_MEDIAN_IQR' ? 'ROBUST_MEDIAN_IQR' : 'MEAN_STD';
    const cutoff = Number(o.fitCutoff);
    if (!(cutoff > 0)) throw new Error('SCALER — fitCutoff is required');
    const usable = (rows || []).filter((r) => Number(r.available_at) <= cutoff);
    if (!usable.length) throw new Error('SCALER — no rows inside the fit window');
    const params = {};
    for (const key of keys) {
      const vals = usable.map((r) => Number(r.value && r.value[key])).filter((v) => Number.isFinite(v));
      if (!vals.length) { params[key] = { center: 0, scale: 1, missing: true }; continue; }
      if (method === 'MEAN_STD') {
        const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
        const sd = Math.sqrt(vals.reduce((s, v) => s + (v - mean) * (v - mean), 0) / Math.max(1, vals.length - 1));
        params[key] = { center: mean, scale: sd > 0 ? sd : 1 };
      } else {
        const sorted = vals.slice().sort((a, b) => a - b);
        const med = sorted[Math.floor(sorted.length / 2)];
        const q1 = sorted[Math.floor(sorted.length * 0.25)];
        const q3 = sorted[Math.floor(sorted.length * 0.75)];
        const iqr = q3 - q1;
        params[key] = { center: med, scale: iqr > 0 ? iqr : 1 };
      }
    }
    return new FeatureScaler({
      scaler_id: 'scaler-' + method.toLowerCase() + '-' + cutoff,
      feature_version: o.featureVersion || 'unversioned',
      fit_cutoff_utc: new Date(cutoff).toISOString(),
      sample_count: usable.length,
      method,
      keys: keys.slice(),
      params
    });
  }

  transform(values) {
    const out = {};
    for (const key of this.artifact.keys) {
      const p = this.artifact.params[key];
      const v = Number(values && values[key]);
      out[key] = Number.isFinite(v) ? (v - p.center) / p.scale : null;
    }
    return out;
  }
}
