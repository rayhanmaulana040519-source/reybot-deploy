// AXON Wave E — calibrated probabilistic forecaster. Baselines come first,
// calibration is fitted on validation data only, probabilities are normalised and
// quantiles are isotonically rearranged. LLMs never produce a number here.

export const HORIZONS = Object.freeze({ '5m': 5, '15m': 15, '1h': 60, '4h': 240 });
export const CLASSES = Object.freeze(['BEAR', 'NEUTRAL', 'BULL']);

export const DECLARED_BANDS = Object.freeze({
  '5m': 0.002, '15m': 0.003, '1h': 0.0045, '4h': 0.009
});

export const NET_OF_COST_BPS = 45;

const inv = (a) => {
  const m = new Map();
  for (const r of a) {
    r.forEach((v, j) => {
      const cur = m.get(j) || { sum: 0, n: 0 };
      cur.sum += v;
      cur.n += 1;
      m.set(j, cur);
    });
  }
  return Array.from(m.entries()).sort((x, y) => x[0] - y[0]).map((e) => e[1].sum / e[1].n);
};

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => row.concat([b[i]]));
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) continue;
    const t = M[c]; M[c] = M[p]; M[p] = t;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
}

export function ridge(rows, keys, lambda = 1e-3) {
  const xs = rows.map((r) => keys.map((k) => Number(r.features && r.features[k])).filter((v) => Number.isFinite(v)));
  const ys = rows.map((r) => Number(r.outcome));
  const valid = xs.map((x, i) => x.length === keys.length && Number.isFinite(ys[i]));
  const X = [];
  const Y = [];
  for (let i = 0; i < xs.length; i++) if (valid[i]) { X.push([1].concat(xs[i])); Y.push(ys[i]); }
  if (X.length < keys.length + 2) return null;
  const d = keys.length + 1;
  const A = Array.from({ length: d }, () => new Array(d).fill(0));
  const b = new Array(d).fill(0);
  for (const x of X) for (let i = 0; i < d; i++) {
    b[i] += 0;
    for (let j = 0; j < d; j++) A[i][j] += x[i] * x[j];
  }
  for (let i = 0; i < X.length; i++) for (let j = 0; j < d; j++) b[j] += X[i][j] * Y[i];
  for (let i = 1; i < d; i++) A[i][i] += lambda;
  const beta = solve(A, b);
  const residuals = X.map((x, i) => Y[i] - x.reduce((s, v, j) => s + v * beta[j], 0));
  residuals.sort((a, b2) => a - b2);
  return { beta, keys: keys.slice(), samples: X.length, residuals };
}

export function quantileLinear(model) {
  if (!model) return null;
  const q = (p) => model.residuals[Math.round((model.residuals.length - 1) * p)] || 0;
  return { p10: q(0.10), p25: q(0.25), p50: q(0.50), p75: q(0.75), p90: q(0.90), keys: model.keys, beta: model.beta };
}

/* multinomial logistic with deterministic gradient descent */
export function fitMultinomial(rows, keys, iterations = 200) {
  const X = [];
  const Y = [];
  for (const r of rows) {
    const x = keys.map((k) => Number(r.features && r.features[k]));
    if (x.some((v) => !Number.isFinite(v))) continue;
    const label = CLASSES.indexOf(r.outcome_label);
    if (label < 0) continue;
    X.push([1].concat(x));
    Y.push(label);
  }
  if (X.length < keys.length * 4) return null;
  const d = keys.length + 1;
  const W = Array.from({ length: 3 }, () => new Array(d).fill(0));
  const lr = 0.1;
  for (let it = 0; it < iterations; it++) {
    const grad = Array.from({ length: 3 }, () => new Array(d).fill(0));
    for (let i = 0; i < X.length; i++) {
      const logits = W.map((w) => w.reduce((s, v, j) => s + v * X[i][j], 0));
      const max = Math.max.apply(null, logits);
      const ex = logits.map((l) => Math.exp(l - max));
      const sum = ex.reduce((s, v) => s + v, 0) || 1;
      for (let c = 0; c < 3; c++) {
        const p = ex[c] / sum;
        const g = (Y[i] === c ? 1 : 0) - p;
        for (let j = 0; j < d; j++) grad[c][j] += g * X[i][j];
      }
    }
    for (let c = 0; c < 3; c++) for (let j = 0; j < d; j++) W[c][j] += lr * grad[c][j] / X.length;
  }
  return { W, keys: keys.slice(), samples: X.length };
}

export function probabilities(model, features) {
  if (!model || !features) return null;
  const x = [1].concat(model.keys.map((k) => Number(features[k])));
  if (x.some((v) => !Number.isFinite(v))) return null;
  const logits = model.W.map((w) => w.reduce((s, v, j) => s + v * x[j], 0));
  const max = Math.max.apply(null, logits);
  const ex = logits.map((l) => Math.exp(l - max));
  const sum = ex.reduce((s, v) => s + v, 0) || 1;
  const raw = ex.map((v) => v / sum);
  const norm = raw.reduce((s, v) => s + v, 0);
  return raw.map((v) => v / norm);
}

export function temperatureFit(model, rows) {
  let best = { T: 1, loss: Infinity };
  const pairs = [];
  for (const r of rows) {
    const p = probabilities(model, r.features);
    if (p) pairs.push({ p, y: CLASSES.indexOf(r.outcome_label) });
  }
  if (!pairs.length) return best;
  for (let T = 0.5; T <= 3.0001; T += 0.1) {
    let loss = 0;
    for (const pair of pairs) {
      const logits = pair.p.map((v) => Math.pow(v, 1 / T));
      const sum = logits.reduce((s, v) => s + v, 0) || 1;
      const p = Math.max(1e-12, logits[pair.y] / sum);
      loss -= Math.log(p);
    }
    if (loss < best.loss) best = { T, loss: loss / pairs.length };
  }
  return { T: best.T, loss: best.loss, method: 'TEMPERATURE_SCALING' };
}

export function calibrated(model, temperature, features) {
  const p = probabilities(model, features);
  if (!p) return null;
  const t = Number(temperature) || 1;
  const logits = p.map((v) => Math.pow(Math.max(1e-12, v), 1 / t));
  const sum = logits.reduce((s, v) => s + v, 0);
  return logits.map((v) => v / sum);
}

export function evaluate(probs, labels) {
  if (!probs.length) return null;
  let brier = 0;
  let logLoss = 0;
  const bins = Array.from({ length: 10 }, () => ({ n: 0, p: 0, y: 0 }));
  for (const row of probs) {
    for (let c = 0; c < 3; c++) {
      const y = row.y === c ? 1 : 0;
      brier += Math.pow(row.p[c] - y, 2);
    }
    logLoss -= Math.log(Math.max(1e-12, row.p[row.y]));
    const conf = Math.max.apply(null, row.p);
    const bin = Math.min(9, Math.floor(conf * 10));
    bins[bin].n += 1;
    bins[bin].p += conf;
    bins[bin].y += row.p[row.y] > conf ? 1 : 0;
  }
  const n = probs.length;
  let ece = 0;
  for (const b of bins) if (b.n) ece += (b.n / n) * Math.abs(b.p / b.n - b.y / b.n);
  return { n, brier: brier / n, log_loss: logLoss / n, ece };
}

export function pinball(actual, pred) {
  let sum = 0;
  for (const q of ['p10', 'p25', 'p50', 'p75', 'p90']) {
    const p = Number(q.slice(1)) / 100;
    const e = actual - pred[q];
    sum += e >= 0 ? p * e : (p - 1) * e;
  }
  return sum / 5;
}

export function forecast(model, features, opts) {
  const o = opts || {};
  const reason = (code) => ({ status: 'ABSTAINED', reason: code, probabilities: null, quantiles: null });
  if (!model) return reason('NO_MODEL');
  if (!Number.isFinite(Number(o.freshnessMs)) || Number(o.freshnessMs) > (o.maxFreshnessMs || 60000)) return reason('STALE_FEATURE');
  if (!Number.isFinite(Number(o.coverage)) || Number(o.coverage) < (o.minCoverage || 0.8)) return reason('LOW_COVERAGE');
  if (Number.isFinite(Number(o.oodDistance)) && Number(o.oodDistance) > (o.maxOodDistance || 3)) return reason('OUT_OF_DISTRIBUTION');
  const probs = calibrated(model.classifier, model.temperature, features);
  if (!probs) return reason('UNSUPPORTED_FEATURE');
  const q = model.quantile;
  if (!q || !Array.isArray(q.keys) || !Array.isArray(q.beta)) return reason('NO_QUANTILE_MODEL');
  const mean = model.quantile.keys.reduce((s, k, i) => s + Number(features[k]) * model.quantile.beta[i + 1], model.quantile.beta[0]);
  const raw = { p10: mean + q.p10, p25: mean + q.p25, p50: mean + q.p50, p75: mean + q.p75, p90: mean + q.p90 };
  /* isotonic rearrangement guarantees monotonic quantiles */
  const order = ['p10', 'p25', 'p50', 'p75', 'p90'];
  const sorted = order.map((k) => raw[k]).sort((a, b) => a - b);
  const quantiles = {};
  order.forEach((k, i) => { quantiles[k] = sorted[i]; });
  const sum = probs.reduce((s, v) => s + v, 0);
  const p = probs.map((v) => v / sum);
  return {
    status: 'OK',
    probabilities: { BEAR: p[0], NEUTRAL: p[1], BULL: p[2] },
    quantiles,
    thresholdBps: NET_OF_COST_BPS,
    netOfCostPositive: model.netOfCostPositive || null,
    model_id: model.model_id,
    model_version: model.version,
    calibration: model.calibration_method
  };
}

export function modelCard(input) {
  const c = Object.assign({}, input);
  for (const key of ['model_id', 'version', 'feature_version', 'scaler_id', 'calibration_method',
    'train_window', 'holdout_metrics']) {
    if (c[key] === undefined || c[key] === null) throw new Error('MODEL CARD — missing ' + key);
  }
  const m = c.holdout_metrics;
  for (const key of ['brier', 'log_loss', 'pinball', 'coverage_50', 'coverage_90', 'ece']) {
    if (!Number.isFinite(Number(m[key]))) throw new Error('MODEL CARD — missing holdout metric ' + key);
  }
  return Object.freeze(c);
}
