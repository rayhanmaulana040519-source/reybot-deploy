// AXON Wave E — immutable strategy and experiment registry with a guarded
// promotion pipeline. A strategy is deterministic code + parameters, never prose.
// Promotion never happens on metrics alone and a proposer cannot approve itself.

import { parseDec, decString, decCmp } from '../contracts.js';

export const STAGES = Object.freeze([
  'PROPOSAL', 'RESEARCH', 'INDEPENDENT_VALIDATION', 'PAPER_ELIGIBLE', 'REVIEW'
]);

export const HORIZONS = Object.freeze(['1h', '4h']);

export function strategyDefinition(input) {
  const s = Object.assign({}, input);
  for (const key of ['strategy_id', 'version', 'code_hash', 'config_hash',
    'dataset_manifest_hash', 'hypothesis', 'economic_mechanism', 'universe']) {
    if (!s[key]) throw new Error('STRATEGY — missing ' + key);
  }
  if (!Number.isInteger(s.prng_seed)) throw new Error('STRATEGY — prng_seed must be an integer');
  if (HORIZONS.indexOf(s.horizon) < 0) throw new Error('STRATEGY — horizon must be 1h or 4h');
  if (!s.entry_exit_rules || typeof s.entry_exit_rules !== 'object') {
    throw new Error('STRATEGY — entry_exit_rules required');
  }
  if (!s.cost_model || !s.cost_model.fee_bps) throw new Error('STRATEGY — a cost model is required');
  if (!s.null_baseline) throw new Error('STRATEGY — a null baseline is required');
  if (!s.failure_criteria) throw new Error('STRATEGY — failure criteria are required');
  if (STAGES.indexOf(s.promotion_stage) < 0) throw new Error('STRATEGY — unknown promotion stage');
  s.frozen = true;
  return Object.freeze(s);
}

export class StrategyRegistry {
  constructor() {
    this.strategies = new Map(); // strategy_id -> version -> definition
    this.experiments = new Map();
    this.history = [];
  }

  register(def) {
    const s = strategyDefinition(def);
    let versions = this.strategies.get(s.strategy_id);
    if (!versions) { versions = new Map(); this.strategies.set(s.strategy_id, versions); }
    versions.set(s.version, s);
    this.history.push({ at: Date.now(), action: 'REGISTER', strategy_id: s.strategy_id, version: s.version });
    return s;
  }

  get(strategyId, version) {
    const versions = this.strategies.get(strategyId);
    return versions ? versions.get(version) || null : null;
  }

  latest(strategyId) {
    const versions = this.strategies.get(strategyId);
    if (!versions) return null;
    let out = null;
    for (const s of versions.values()) {
      if (!out || decCmp(parseDec(s.version.replace(/^v/, '') || '0', 'version'),
        parseDec(out.version.replace(/^v/, '') || '0', 'version')) > 0) out = s;
    }
    return out;
  }

  recordExperiment(run) {
    if (!run || !run.experiment_id || !run.strategy_id) throw new Error('EXPERIMENT — incomplete');
    const rec = {
      experiment_id: run.experiment_id,
      strategy_id: run.strategy_id,
      version: run.version,
      config_diff: run.config_diff || {},
      dataset_manifest_hash: run.dataset_manifest_hash || null,
      prng_seed: run.prng_seed,
      started_at: run.started_at || Date.now(),
      finished_at: run.finished_at || null,
      status: run.status || 'QUEUED',
      resource: run.resource || null,
      artifacts: run.artifacts || [],
      metrics: run.metrics || null
    };
    this.experiments.set(rec.experiment_id, rec);
    return rec;
  }

  compare(aId, bId) {
    const a = this.experiments.get(aId);
    const b = this.experiments.get(bId);
    if (!a || !b) return null;
    const keys = Object.keys(a.metrics || {});
    const diff = {};
    for (const k of keys) {
      const av = Number(a.metrics[k]);
      const bv = Number(b.metrics[k]);
      diff[k] = Number.isFinite(av) && Number.isFinite(bv) ? bv - av : null;
    }
    return { a: aId, b: bId, metrics: diff, same_seed: a.prng_seed === b.prng_seed };
  }

  /* promotion moves at most one stage at a time, never on metrics alone */
  promote(strategyId, version, request) {
    const s = this.get(strategyId, version);
    if (!s) return { ok: false, reason: 'STRATEGY NOT FOUND' };
    const r = request || {};
    if (!r.reviewerId) return { ok: false, reason: 'A REVIEWER IS REQUIRED' };
    if (r.reviewerId === r.proposerId) return { ok: false, reason: 'SELF_APPROVAL_REFUSED' };
    const from = STAGES.indexOf(s.promotion_stage);
    const to = STAGES.indexOf(r.stage);
    if (to !== from + 1) return { ok: false, reason: 'PROMOTION MUST ADVANCE ONE STAGE' };
    if (r.stage === 'INDEPENDENT_VALIDATION' && !(r.evidence && r.evidence.independent)) {
      return { ok: false, reason: 'INDEPENDENT EVIDENCE REQUIRED' };
    }
    if (r.stage === 'PAPER_ELIGIBLE' && !(r.evidence && r.evidence.out_of_sample_verified)) {
      return { ok: false, reason: 'OUT-OF-SAMPLE VERIFICATION REQUIRED' };
    }
    if (!r.evidence || !r.evidence.holdout_metrics) {
      return { ok: false, reason: 'HOLDOUT EVIDENCE REQUIRED' };
    }
    const next = strategyDefinition(Object.assign({}, s, { promotion_stage: r.stage }));
    const versions = this.strategies.get(strategyId);
    versions.set(s.version, next);
    this.history.push({
      at: Date.now(), action: 'PROMOTE', strategy_id: strategyId, version: s.version,
      from: s.promotion_stage, to: r.stage, reviewer_id: r.reviewerId, proposer_id: r.proposerId
    });
    return { ok: true, strategy: next };
  }

  rollback(strategyId, version) {
    const versions = this.strategies.get(strategyId);
    if (!versions || !versions.has(version)) return false;
    versions.delete(version);
    this.history.push({ at: Date.now(), action: 'ROLLBACK', strategy_id: strategyId, version });
    return true;
  }
}

export const stageOrder = (stage) => STAGES.indexOf(stage);
export const decimalString = (value) => decString(parseDec(String(value), 'value'));
