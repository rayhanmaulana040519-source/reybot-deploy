// AXON Wave D — causal regime detection. Four orthogonal dimensions from an
// interpretable baseline, a forward-only HMM posterior (never the smoother),
// BOCPD change-point evidence and hysteresis with a minimum dwell time.

import { clamp } from '../core.js';

export const DIMENSIONS = Object.freeze({
  trend: ['TRENDING_UP', 'TRENDING_DOWN', 'RANGE_BOUND'],
  volatility: ['LOW_VOL', 'NORMAL_VOL', 'ELEVATED_VOL'],
  liquidity: ['DEEP_BOOK', 'THIN_BOOK', 'DISLOCATED'],
  stress: ['NORMAL', 'FORCED_LIQUIDATION_CASCADE']
});

const TAU_ENTER = 0.7;
const TAU_EXIT = 0.45;
const MIN_DWELL = 3;

function gaussPdf(x, mu, sd) {
  const v = sd > 0 ? sd : 1e-9;
  return Math.exp(-0.5 * ((x - mu) / v) ** 2) / (v * Math.sqrt(2 * Math.PI));
}

/* 2-3 state Gaussian HMM, parameters fitted from the given observations only */
export function fitHmm(observations, states, iterations) {
  const xs = (observations || []).filter((v) => Number.isFinite(v));
  const k = states || 2;
  if (xs.length < k * 2) return null;
  const sorted = xs.slice().sort((a, b) => a - b);
  const mu = [];
  const sd = [];
  for (let i = 0; i < k; i++) {
    const lo = Math.floor((i / k) * sorted.length);
    const hi = Math.floor(((i + 1) / k) * sorted.length);
    const slice = sorted.slice(lo, Math.max(lo + 1, hi));
    const m = slice.reduce((s, v) => s + v, 0) / slice.length;
    const v = slice.reduce((s, x) => s + (x - m) * (x - m), 0) / Math.max(1, slice.length - 1);
    mu.push(m);
    sd.push(Math.sqrt(v) || (Math.abs(m) * 0.1 + 1e-6));
  }
  const A = [];
  for (let i = 0; i < k; i++) A.push(new Array(k).fill(1 / k));
  const pi = new Array(k).fill(1 / k);
  for (let it = 0; it < (iterations || 25); it++) {
    /* forward only, then a single EM pass using the filtered posteriors */
    const gamma = [];
    let alpha = pi.map((p, i) => p * gaussPdf(xs[0], mu[i], sd[i]));
    let norm = alpha.reduce((s, v) => s + v, 0) || 1;
    alpha = alpha.map((v) => v / norm);
    gamma.push(alpha);
    for (let t = 1; t < xs.length; t++) {
      let next = new Array(k).fill(0);
      for (let j = 0; j < k; j++) {
        let acc = 0;
        for (let i = 0; i < k; i++) acc += alpha[i] * A[i][j];
        next[j] = acc * gaussPdf(xs[t], mu[j], sd[j]);
      }
      const n2 = next.reduce((s, v) => s + v, 0) || 1;
      alpha = next.map((v) => v / n2);
      gamma.push(alpha);
    }
    for (let j = 0; j < k; j++) {
      let wsum = 0;
      let msum = 0;
      for (let t = 0; t < xs.length; t++) { wsum += gamma[t][j]; msum += gamma[t][j] * xs[t]; }
      if (wsum > 1e-9) {
        mu[j] = msum / wsum;
        let vsum = 0;
        for (let t = 0; t < xs.length; t++) vsum += gamma[t][j] * (xs[t] - mu[j]) ** 2;
        sd[j] = Math.sqrt(vsum / wsum) || sd[j];
      }
    }
  }
  return { states: k, mu, sd, A, pi, samples: xs.length, filter: 'FORWARD_ONLY' };
}

/* forward filter for one new observation; returns the filtered posterior only */
export function forwardStep(model, prevPosterior, x) {
  if (!model) return null;
  const k = model.states;
  const prev = Array.isArray(prevPosterior) && prevPosterior.length === k ? prevPosterior : model.pi;
  let next = new Array(k).fill(0);
  for (let j = 0; j < k; j++) {
    let acc = 0;
    for (let i = 0; i < k; i++) acc += prev[i] * model.A[i][j];
    next[j] = acc * gaussPdf(x, model.mu[j], model.sd[j]);
  }
  const norm = next.reduce((s, v) => s + v, 0) || 1;
  next = next.map((v) => v / norm);
  return next;
}

/* Bayesian online change-point detection (run-length posterior) */
export class Bocpd {
  constructor(opts) {
    const o = opts || {};
    this.hazard = Number(o.hazard) || 1 / 50;
    this.mu0 = Number(o.mu0) || 0;
    this.kappa0 = Number(o.kappa0) || 1;
    this.alpha0 = Number(o.alpha0) || 1;
    this.beta0 = Number(o.beta0) || 1;
    this.reset();
  }

  reset() {
    this.r = [1];
    this.mu = [this.mu0];
    this.kappa = [this.kappa0];
    this.alpha = [this.alpha0];
    this.beta = [this.beta0];
  }

  update(x) {
    const H = this.hazard;
    const preds = this.r.map((_, i) => {
      const sd = Math.sqrt(this.beta[i] / this.alpha[i] * (1 + 1 / this.kappa[i]));
      return gaussPdf(x, this.mu[i], sd);
    });
    const growth = this.r.map((r, i) => r * preds[i] * (1 - H));
    const cp = this.r.reduce((s, r, i) => s + r * preds[i] * H, 0);
    const evidence = cp + growth.reduce((s, v) => s + v, 0) || 1;
    const rNext = [cp / evidence].concat(growth.map((v) => v / evidence));
    const muNext = [(this.kappa0 * this.mu0 + x) / (this.kappa0 + 1)];
    const kNext = [this.kappa0 + 1];
    const aNext = [this.alpha0 + 0.5];
    const bNext = [this.beta0 + (this.kappa0 * (x - this.mu0) ** 2) / (2 * (this.kappa0 + 1))];
    for (let i = 0; i < this.r.length; i++) {
      const k = this.kappa[i] + 1;
      muNext.push((this.kappa[i] * this.mu[i] + x) / k);
      kNext.push(k);
      aNext.push(this.alpha[i] + 0.5);
      bNext.push(this.beta[i] + (this.kappa[i] * (x - this.mu[i]) ** 2) / (2 * k));
    }
    this.r = rNext;
    this.mu = muNext;
    this.kappa = kNext;
    this.alpha = aNext;
    this.beta = bNext;
    return { changeProbability: rNext[0], runLength: rNext.length - 1 };
  }
}

function pct(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).slice().sort((a, b) => a - b);
  if (!v.length) return NaN;
  return v[clamp(Math.round(p * (v.length - 1)), 0, v.length - 1)];
}

/* interpretable baseline over explicit inputs */
export function classify(features) {
  const f = features || {};
  const need = ['efficiencyRatio', 'rvPct', 'spreadBps', 'depthNotional'];
  const missing = need.filter((k) => !Number.isFinite(Number(f[k])));
  const dims = {};
  if (missing.length) {
    dims.trend = 'UNKNOWN';
    dims.volatility = 'UNKNOWN';
    dims.liquidity = 'UNKNOWN';
    dims.stress = 'UNKNOWN';
    return { dimensions: dims, missing, coverage: 0, note: 'MISSING INPUTS — UNKNOWN' };
  }
  const er = Number(f.efficiencyRatio);
  dims.trend = er >= 0.35 ? (Number(f.trendSlope) >= 0 ? 'TRENDING_UP' : 'TRENDING_DOWN') : 'RANGE_BOUND';
  const rv = Number(f.rvPct);
  dims.volatility = rv >= 75 ? 'ELEVATED_VOL' : rv <= 25 ? 'LOW_VOL' : 'NORMAL_VOL';
  const depth = Number(f.depthNotional);
  const spread = Number(f.spreadBps);
  dims.liquidity = spread >= 25 ? 'DISLOCATED' : depth < 5000 ? 'THIN_BOOK' : 'DEEP_BOOK';
  dims.stress = Number(f.liqIntensity) >= 1 ? 'FORCED_LIQUIDATION_CASCADE' : 'NORMAL';
  return { dimensions: dims, missing: [], coverage: 1, note: 'RULE BASELINE' };
}

/* hysteresis + dwell: a new label must clear TAU_ENTER and hold MIN_DWELL bars */
export class RegimeTracker {
  constructor(opts) {
    const o = opts || {};
    this.state = null;
    this.posterior = null;
    this.dwell = 0;
    this.enter = o.enter || TAU_ENTER;
    this.exit = o.exit || TAU_EXIT;
    this.minDwell = o.minDwell || MIN_DWELL;
    this.history = [];
  }

  step(label, confidence) {
    const conf = Number(confidence);
    if (this.state === null) {
      this.state = label;
      this.posterior = conf;
      this.dwell = 1;
      this.history.push(this.state);
      return this.snapshot(false);
    }
    if (label === this.state) {
      this.dwell += 1;
      this.posterior = conf;
      this.history.push(this.state);
      return this.snapshot(false);
    }
    const leave = conf >= this.enter && this.posterior !== null && this.posterior <= this.exit;
    const switchNow = conf >= this.enter && this.dwell >= this.minDwell;
    if (switchNow || leave) {
      this.state = label;
      this.posterior = conf;
      this.dwell = 1;
    } else {
      this.dwell += 1;
    }
    this.history.push(this.state);
    return this.snapshot(switchNow || leave);
  }

  snapshot(switched) {
    return { state: this.state, posterior: this.posterior, dwell: this.dwell, switched: !!switched };
  }
}

export function transitionMatrix(model) {
  return model ? model.A.map((row) => row.slice()) : null;
}
