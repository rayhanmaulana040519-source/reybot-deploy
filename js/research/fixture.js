// AXON Wave E — deterministic fixture dataset and a genuinely fitted, calibrated
// model used to exercise the ORACLE panel. Every number below is computed from
// fixture rows, and the panel labels it FIXTURE. It is not a market forecast.

import {
  ridge, quantileLinear, fitMultinomial, probabilities, temperatureFit,
  calibrated, evaluate, pinball, modelCard, CLASSES
} from '../intel/oracle.js';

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

export function fixtureRows(count = 240, seed = 11) {
  const rnd = mulberry32(seed);
  const out = [];
  for (let i = 0; i < count; i++) {
    const rv = 0.6 + rnd() * 1.2;
    const funding = (rnd() - 0.5) * 0.0004;
    const depth = 20000 + rnd() * 60000;
    const mu = (1.2 - rv) * 0.004 + funding * 4;
    const ret = mu + (rnd() - 0.5) * 0.01;
    const label = ret > 0.002 ? 'BULL' : ret < -0.002 ? 'BEAR' : 'NEUTRAL';
    out.push({ features: { rv, funding, depth }, outcome: ret, outcome_label: label });
  }
  return out;
}

export function buildFixtureModel() {
  const raw = fixtureRows(240, 11);
  const keys = ['rv', 'funding', 'depth'];
  const trainRaw = raw.slice(0, 160);
  const mean = {};
  const sd = {};
  for (const k of keys) {
    const vals = trainRaw.map((r) => Number(r.features[k])).filter((v) => Number.isFinite(v));
    const m = vals.reduce((s, v) => s + v, 0) / vals.length;
    const v = vals.length > 1 ? vals.reduce((s, x) => s + (x - m) * (x - m), 0) / (vals.length - 1) : 0;
    mean[k] = m;
    sd[k] = Math.sqrt(v) || 1;
  }
  const standardize = (rows) => rows.map((r) => {
    const features = {};
    for (const k of keys) features[k] = (Number(r.features[k]) - mean[k]) / sd[k];
    return Object.assign({}, r, { features });
  });
  const rows = standardize(raw);
  const train = rows.slice(0, 160);
  const validation = rows.slice(160, 200);
  const holdout = rows.slice(200);
  const reg = ridge(train, keys);
  const q = quantileLinear(reg);
  const clf = fitMultinomial(train, keys, 400);
  if (!reg || !q || !clf) return null;
  const base = {
    model_id: 'oracle-fixture-ladder',
    version: 'v1',
    feature_version: 'fixture-v1',
    scaler_id: 'scaler-mean-std-fixture',
    calibration_method: 'TEMPERATURE_SCALING',
    train_window: { from: 0, to: 160 },
    keys,
    scaler: { mean, sd, fit_window: 'TRAIN_ONLY' },
    quantile: q,
    classifier: clf
  };
  const temp = temperatureFit(clf, validation);
  const probs = [];
  for (const r of holdout) {
    const p = calibrated(clf, temp.T, r.features);
    if (p) probs.push({ p, y: CLASSES.indexOf(r.outcome_label) });
  }
  const ev = evaluate(probs, []);
  let pin = 0;
  let inside50 = 0;
  let inside90 = 0;
  for (const r of holdout) {
    const m2 = q.keys.reduce((s, k, i) => s + Number(r.features[k]) * q.beta[i + 1], q.beta[0]);
    const pred = { p10: m2 + q.p10, p25: m2 + q.p25, p50: m2 + q.p50, p75: m2 + q.p75, p90: m2 + q.p90 };
    pin += pinball(r.outcome, pred);
    if (r.outcome >= pred.p25 && r.outcome <= pred.p75) inside50 += 1;
    if (r.outcome >= pred.p10 && r.outcome <= pred.p90) inside90 += 1;
  }
  const n = holdout.length;
  const card = modelCard({
    model_id: base.model_id,
    version: base.version,
    feature_version: base.feature_version,
    scaler_id: base.scaler_id,
    calibration_method: base.calibration_method + ' T=' + temp.T.toFixed(2),
    train_window: base.train_window,
    holdout_metrics: {
      brier: ev ? ev.brier : 1,
      log_loss: ev ? ev.log_loss : 1,
      pinball: pin / n,
      coverage_50: inside50 / n,
      coverage_90: inside90 / n,
      ece: ev ? ev.ece : 1
    },
    regime_sliced: null,
    retraining_triggers: ['OOD share above 5%', 'PSI above 0.25', 'holdout drift above tolerance']
  });
  return Object.assign(base, {
    temperature: temp.T,
    holdout_metrics: card.holdout_metrics,
    netOfCostPositive: null,
    card,
    transform(features) {
      const out = {};
      for (const k of keys) out[k] = (Number(features[k]) - mean[k]) / sd[k];
      return out;
    }
  });
}
