// AXON Wave E panels: LAB (sandboxed research) and ORACLE (calibrated forecast).
// Both render real engine output or an explicit FIXTURE/UNAVAILABLE state.
import { h, clear, fmt, isNum } from '../core.js';
import { walkForward, simulate, blockBootstrap, parameterSensitivity, baselines } from '../research/backtest.js';
import { forecast } from '../intel/oracle.js';

const box = (t) => h('div', { class: 'warnbox' }, t);
const kv = (k, v) => h('div', { class: 'kvnote' }, k + '  ' + v);
const rows = (list, fn) => h('div', { class: 'slist' }, list.map((r) => h('div', { class: 'slist__row' },
  h('div', { class: 'slist__sym' }, fn(r)[0]),
  h('div', { class: 'dim mono', text: fn(r)[1] }),
  h('div', { class: 'slist__why' }, fn(r)[2] || '')
)));

function panel(w, hgt, draw) {
  const c = document.createElement('canvas');
  const dpr = window.devicePixelRatio || 1;
  c.width = Math.round(w * dpr);
  c.height = Math.round(hgt * dpr);
  c.style.width = w + 'px';
  c.style.height = hgt + 'px';
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw(ctx, w, hgt);
  return h('div', { class: 'cvwrap' }, c);
}

export const LAB_STATE = {
  registry: null,
  sandbox: null,
  model: null,
  lastFold: null,
  lastRun: null,
  lastStress: null,
  lastForecast: null
};

/* a deterministic tiny strategy for the fixture account */
export const fixtureStrategy = (s) => {
  const rv = Number(s.features && s.features.rv);
  if (!Number.isFinite(rv)) return null;
  if (rv > 1.3) return { side: 'short', confidence: 0.7, horizonBars: 4 };
  if (rv < 0.9) return { side: 'long', confidence: 0.7, horizonBars: 4 };
  return null;
};

export function ensureDemo(engines) {
  if (LAB_STATE.registry && LAB_STATE.sandbox) return;
  const { registry, sandbox } = engines;
  registry.register({
    strategy_id: 'DEMO_RV_REVERSION', version: 'v1', code_hash: 'fixture-code-1',
    config_hash: 'fixture-config-1', dataset_manifest_hash: 'fixture-manifest-1',
    prng_seed: 7, hypothesis: 'RV extremes mean-revert over 4h',
    economic_mechanism: 'LIQUIDATION AND OVEREXTENSION REVERSION', universe: ['BTCUSDT'],
    horizon: '4h', entry_exit_rules: { entry: 'RV > q80 short / RV < q20 long', exit: '4h horizon' },
    cost_model: { fee_bps: 4 }, null_baseline: 'CASH_NO_TRADE', failure_criteria: 'NO NET EDGE AFTER COSTS',
    promotion_stage: 'PROPOSAL'
  });
  LAB_STATE.registry = registry;
  LAB_STATE.sandbox = sandbox;
}

export function renderLab(el, engines) {
  clear(el.intelBody);
  ensureDemo(engines);
  const registry = engines.registry;
  const sandbox = engines.sandbox;
  el.intelMeta.textContent = 'LAB · SANDBOXED RESEARCH';
  el.intelBody.append(box('SANDBOXED RESEARCH RUNS ON A DETERMINISTIC FIXTURE — NOT A LIVE MARKET BACKTEST'));
  const strategies = Array.from(registry.strategies.values()).flatMap((m) => Array.from(m.values()));
  el.intelBody.append(h('div', { class: 'section-label' }, 'STRATEGY REGISTRY'));
  el.intelBody.append(rows(strategies, (s) => [s.strategy_id + ' ' + s.version,
    s.promotion_stage, 'SEED ' + s.prng_seed + ' · COST ' + s.cost_model.fee_bps + 'bp · ' + s.horizon]));
  const jobId = sandbox.submit({ id: 'demo-job-1', strategy: fixtureStrategy, payload: { features: { rv: 1.5 } } });
  el.intelBody.append(h('div', { class: 'section-label' }, 'JOB ' + jobId + ' · SANDBOX'));
  el.intelBody.append(kv('ISOLATION', typeof Worker === 'undefined' ? 'IN_PROCESS_BOUNDED' : 'WORKER'));
  el.intelBody.append(kv('ENV / SECRETS / NETWORK / WRITE', 'STRIPPED / DENIED / DENIED / DENIED'));
  el.intelBody.append(kv('BUDGET', 'WALL CLOCK TIMEOUT + COOPERATIVE STEP CAP'));
  sandbox.runNext().then((rec) => {
    if (!rec) return;
    el.intelBody.append(kv('RESULT', rec.status + ' · ' + rec.isolation +
      (rec.error ? ' · ' + rec.error : '')));
  }).catch(() => { /* a sandbox failure never breaks the UI */ });
  el.intelBody.append(h('div', { class: 'section-label' }, 'PURGED WALK-FORWARD (INDEX RANGES)'));
  const folds = walkForward(600, { train: 240, validation: 60, test: 60, purge: 4, embargo: 2 });
  LAB_STATE.lastFold = folds[0] || null;
  el.intelBody.append(kv('FOLDS', String(folds.length) + ' · PURGE 4 · EMBARGO 2'));
  el.intelBody.append(rows(folds.slice(0, 3), (f) => [
    'TRAIN ' + f.train[0] + '–' + f.train[1], 'VAL ' + f.validation[0] + '–' + f.validation[1],
    'TEST ' + f.test[0] + '–' + f.test[1] + ' · PURGED/EMBARGOED']));
  el.intelBody.append(h('div', { class: 'section-label' }, 'MONTE CARLO STRESS · 1000 BLOCK-BOOTSTRAP PATHS'));
  const stress = blockBootstrap([0.004, -0.002, 0.001, -0.006, 0.003], {
    paths: 1000, block: 5, seed: 7, startingEquity: 18.5,
    policy: { maxDailyLoss: 0.92, maxTotalDrawdownPct: 15 }
  });
  LAB_STATE.lastStress = stress;
  el.intelBody.append(kv('MAX DD FAN', 'p5 ' + fmt.pct(stress.p5 || 0) + ' · p50 ' + fmt.pct(stress.p50 || 0) + ' · p95 ' + fmt.pct(stress.p95 || 0)));
  el.intelBody.append(kv('BREACH RISK', 'DAILY ' + ((stress.breachDailyRisk || 0) * 100).toFixed(1) + '% · DD ' + ((stress.breachDrawdown || 0) * 100).toFixed(1) + '%'));
  el.intelBody.append(kv('PARAMETER SENSITIVITY', parameterSensitivity([0.1, 0.12, 1.8, 0.14]).flagged.length ? 'ISOLATED SPIKE — OVERFITTING RISK' : 'NONE FLAGGED'));
  const demoSnaps = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({
    t: i * 60000, available_at: i * 60000, features: { rv: i < 4 ? 1.5 : 0.5 }
  }));
  const demoQuotes = demoSnaps.map((s) => ({
    ts: s.t, bid: 100, ask: 100.1, depthBid: [[99.9, 1e9]], depthAsk: [[100.1, 1e9]]
  }));
  const run = simulate({
    strategy: fixtureStrategy, snapshots: demoSnaps, quotes: demoQuotes,
    latencyMs: 250, horizonBars: 2,
    policy: {
      initialEquity: '18.50', minNotional: '5.10', maxNotional: '6.00',
      maxDailyLoss: 0.92, maxTotalDrawdownPct: 15
    }
  });
  LAB_STATE.lastRun = run;
  const base = baselines(run.trades);
  el.intelBody.append(kv('BASELINES', 'CASH_NO_TRADE ' + fmt.pct(base.CASH_NO_TRADE) +
    ' · BUY_AND_HOLD ' + (isNum(base.BUY_AND_HOLD) ? fmt.pct(base.BUY_AND_HOLD) : 'UNAVAILABLE')));
  el.intelBody.append(kv('REPLAY', run.samples + ' TRADES · NET ' + fmt.pct(run.net_pct) +
    ' · MAX DD ' + fmt.pct(run.maxDD) + ' · FEES ' + fmt.usd(Number(run.fees))));
  el.intelBody.append(h('div', { class: 'section-label' }, 'PROMOTION GATE · ONE STAGE, SELF-APPROVAL REFUSED'));
  el.intelBody.append(kv('NEXT STAGE', 'INDEPENDENT_VALIDATION — REQUIRES A DIFFERENT REVIEWER'));
  el.intelBody.append(kv('OUT-OF-SAMPLE', 'NOT RUN — NO PROMOTION ON BACKTEST METRICS'));
}

export function renderOracle(el, engines) {
  clear(el.intelBody);
  const { oracle } = engines;
  el.intelMeta.textContent = 'ORACLE · CALIBRATED FORECAST';
  el.intelBody.append(box('FORECAST IS A DETERMINISTIC FIXTURE MODEL — NOT A LIVE PREDICTION'));
  const model = oracle;
  if (!model) {
    el.intelBody.append(box('NO TRAINED MODEL — FORECAST UNAVAILABLE, NEVER A GUESSED PERCENTAGE'));
    return;
  }
  el.intelBody.append(h('div', { class: 'section-label' }, 'MODEL CARD · ' + model.model_id + ' ' + model.version));
  el.intelBody.append(kv('FEATURE / SCALER', model.feature_version + ' / ' + model.scaler_id));
  el.intelBody.append(kv('CALIBRATION', model.calibration_method + ' · VALIDATION FOLDS ONLY'));
  const m = model.holdout_metrics;
  el.intelBody.append(kv('HOLDOUT BRIER / LOG LOSS', m.brier.toFixed(4) + ' / ' + m.log_loss.toFixed(4)));
  el.intelBody.append(kv('PINBALL / ECE', m.pinball.toFixed(5) + ' / ' + m.ece.toFixed(4)));
  el.intelBody.append(kv('COVERAGE 50/90', (m.coverage_50 * 100).toFixed(1) + '% / ' + (m.coverage_90 * 100).toFixed(1) + '%'));
  const rawFeatures = { rv: 1.2, funding: 0.0001, depth: 40000 };
  const features = model.transform ? model.transform(rawFeatures) : rawFeatures;
  const f = forecast(model, features, { freshnessMs: 1000, coverage: 0.95, oodDistance: 1 });
  LAB_STATE.lastForecast = f;
  el.intelBody.append(h('div', { class: 'section-label' }, 'FORECAST · 1H · PRE-REGISTERED BANDS'));
  if (f.status !== 'OK') {
    el.intelBody.append(box('ABSTAINED — ' + f.reason + ' · NO FALLBACK PERCENTAGE IS EMITTED'));
    return;
  }
  el.intelBody.append(kv('BEAR / NEUTRAL / BULL', ((f.probabilities.BEAR) * 100).toFixed(1) + '% / ' +
    (f.probabilities.NEUTRAL * 100).toFixed(1) + '% / ' + (f.probabilities.BULL * 100).toFixed(1) + '% · Σ≈1'));
  el.intelBody.append(kv('NET-OF-COST POSITIVE', isNum(f.netOfCostPositive) ? (f.netOfCostPositive * 100).toFixed(1) + '%' : 'NOT CALIBRATED'));
  el.intelBody.append(kv('QUANTILES', ['p10', 'p25', 'p50', 'p75', 'p90'].map((k) => k + ' ' + fmt.pct(f.quantiles[k] * 100)).join(' · ')));
  el.intelBody.append(kv('BANDS', 'BEAR < ' + fmt.pct(-0.45) + ' · BULL > ' + fmt.pct(0.45) + ' · NET EDGE ' + f.thresholdBps + 'bp'));
  const abstain = forecast(model, features, { freshnessMs: 999999, coverage: 0.95, oodDistance: 1 });
  el.intelBody.append(kv('STALE INPUT TEST', abstain.status + ' · ' + abstain.reason));
  el.intelBody.append(panel(318, 72, (ctx, w, hgt) => {
    ctx.fillStyle = '#04060a';
    ctx.fillRect(0, 0, w, hgt);
    const qs = f.quantiles;
    const lo = qs.p10;
    const hi = qs.p90;
    const span = (hi - lo) || 1;
    const line = (v, color) => {
      const y = hgt - 8 - ((v - lo) / span) * (hgt - 16);
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.moveTo(8, y);
      ctx.lineTo(w - 8, y);
      ctx.stroke();
    };
    line(qs.p10, '#ff3b5c');
    line(qs.p25, '#8c3f4c');
    line(qs.p50, '#00f0ff');
    line(qs.p75, '#2f7f4d');
    line(qs.p90, '#00e676');
  }));
  el.intelBody.append(h('div', { class: 'section-label' }, 'REALIZED VS PREDICTED · FIXTURE AUDIT'));
  el.intelBody.append(kv('LAST 20 FORECASTS', 'INSUFFICIENT HISTORY — NOT CALIBRATED AGAINST LIVE'));
  el.intelBody.append(kv('ABSTENTION', 'STALE / LOW COVERAGE / OOD → ABSTAINED, NEVER A GUESS'));
  el.intelBody.append(kv('LLM ROLE', 'EVIDENCE NARRATIVE ONLY — NO NUMERICAL PROBABILITY'));
}
