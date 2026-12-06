// AXON Wave F — explainable opportunity engine. Every candidate is ranked by a
// versioned, auditable score over real feature snapshots; the rank index is not a
// win probability, and every rejected candidate is stored with a reason code.

import { nowMs, isNum, clamp } from '../core.js';
import { POLICY } from '../trade/policy.js';

export const SCORER_VERSION = 'alpha-ranker.v1';
export const REJECT = Object.freeze({
  NO_SNAPSHOT: 'NO_FEATURE_SNAPSHOT',
  STALE: 'STALE_SNAPSHOT',
  NOT_ELIGIBLE: 'STRATEGY_NOT_PAPER_ELIGIBLE',
  REGIME_BLOCKED: 'REGIME_NOT_COMPATIBLE',
  NET_EDGE: 'NET_EDGE_BELOW_FLOOR',
  SPREAD: 'SPREAD_TOO_WIDE',
  SLIPPAGE: 'SLIPPAGE_ABOVE_MAX',
  TTL: 'SIGNAL_TTL_EXPIRED',
  COOLDOWN: 'INSTRUMENT_COOLDOWN'
});

/* component weights are versioned and auditable; never tuned by an LLM */
export const WEIGHTS = Object.freeze({
  version: 'alpha-weights.v1',
  oracle: 0.35,
  edge: 0.30,
  evidence: 0.20,
  regime: 0.15
});

export class OpportunityEngine {
  constructor(opts) {
    const o = opts || {};
    this.weights = Object.assign({}, WEIGHTS, o.weights || {});
    this.cooldowns = new Map();
    this.cooldownMs = Number(o.cooldownMs) || 180000;
    this.queue = [];
    this.rejections = [];
    this.accepted = [];
    this.seq = 0;
    this.maxQueue = Number(o.maxQueue) || 60;
  }

  /* inputs are the already-validated Wave A–E outputs for one as_of cutoff */
  evaluate(input) {
    const now = Number(input && input.now) || nowMs();
    const queue = [];
    const rejections = [];
    const instruments = (input && input.instruments) || [];
    for (const symbol of instruments) {
      const snap = input.snapshot ? input.snapshot(symbol) : null;
      const reject = (code, reason) => rejections.push({
        symbol, code, reason, scorer_version: SCORER_VERSION,
        weights_version: this.weights.version,
        as_of: input.asOf || now, timestamp: now
      });
      if (!snap) { reject(REJECT.NO_SNAPSHOT, 'no feature snapshot'); continue; }
      if (!(Number(snap.available_at) <= (input.asOf || now)) ||
          snap.quality === 'STALE' || snap.quality === 'QUARANTINED') {
        reject(REJECT.STALE, 'snapshot not available or stale'); continue;
      }
      /* an instrument only cools down after it was actually signalled */
      if (this.cooldowns.has(symbol)) {
        const cool = this.cooldowns.get(symbol);
        if (now - cool < this.cooldownMs) {
          reject(REJECT.COOLDOWN, 'cooldown ' + (this.cooldownMs - (now - cool)) + 'ms');
          continue;
        }
      }
      const strategies = (input.strategies || []).filter((s) => s.strategy_id !== undefined);
      const regime = input.regime ? input.regime(symbol) : null;
      const compatible = input.compatibility ? input.compatibility(regime) : [];
      const eligible = strategies.filter((s) => s.promotion_stage === 'PAPER_ELIGIBLE' && compatible.indexOf(s.strategy_id) >= 0);
      if (!eligible.length) {
        reject(REJECT.NOT_ELIGIBLE, strategies.length ? 'no paper-eligible strategy for this regime' : 'no strategies registered');
        continue;
      }
      const executable = input.executable ? input.executable(symbol) : null;
      if (!executable || !executable.ok) {
        reject(REJECT.NET_EDGE, executable ? executable.reason || 'no executable quote' : 'no cross-venue quote');
        continue;
      }
      if (isNum(executable.spreadBps) && executable.spreadBps > POLICY.gates.maxSpreadBps) {
        reject(REJECT.SPREAD, executable.spreadBps + 'bp > ' + POLICY.gates.maxSpreadBps + 'bp'); continue;
      }
      if (isNum(executable.slippageBps) && executable.slippageBps > POLICY.gates.maxSlippageBps) {
        reject(REJECT.SLIPPAGE, executable.slippageBps + 'bp > ' + POLICY.gates.maxSlippageBps + 'bp'); continue;
      }
      const edge = Number(executable.netEdgeBps);
      if (!isNum(edge) || edge < POLICY.gates.minNetEdgeBps) {
        reject(REJECT.NET_EDGE, (isNum(edge) ? edge.toFixed(1) : '—') + 'bp < ' + POLICY.gates.minNetEdgeBps.toFixed(1) + 'bp');
        continue;
      }
      for (const strategy of eligible) {
        const invalidation = input.invalidation ? input.invalidation(strategy, snap) : null;
        const ttl = Number(strategy.horizon === '4h' ? 4 * 3600000 : POLICY.gates.signalTtlMs);
        const asOf = Number(input.asOf) || now;
        if (now - asOf > ttl) { reject(REJECT.TTL, 'signal age ' + (now - asOf) + 'ms'); continue; }
        const oracle = input.oracle ? input.oracle(strategy, snap) : null;
        const probability = oracle && isNum(oracle.p) ? oracle.p : NaN;
        if (!isNum(probability)) {
          reject(REJECT.NET_EDGE, 'oracle abstained: ' + (oracle ? oracle.reason : 'unavailable'));
          continue;
        }
        const evidence = (input.evidence || []).filter((e) => e.instrument_id === symbol).slice(0, 8);
        const score = clamp(
          this.weights.oracle * probability +
          this.weights.edge * clamp(edge / 100, 0, 1) +
          this.weights.evidence * Math.min(1, evidence.length / 4) +
          this.weights.regime * (compatible.indexOf(strategy.strategy_id) >= 0 ? 1 : 0),
          0, 1
        );
        const candidate = {
          candidate_id: 'cand-' + (++this.seq),
          symbol,
          strategy_id: strategy.strategy_id,
          strategy_version: strategy.version,
          direction: probability >= 0.5 ? 'long' : 'short',
          opportunity_rank_index: Math.round(score * 100),
          calibrated_probability: probability,
          net_edge_bps: edge,
          round_trip_cost_bps: (executable.feeBps || 0) * 2 + (executable.slippageBps || 0),
          regime: regime ? regime.label || regime.state : null,
          invalidation,
          signal_ttl_ms: ttl,
          as_of: asOf,
          scorer_version: SCORER_VERSION,
          weights_version: this.weights.version,
          evidence: evidence.map((e) => e.evidence_id || e.id),
          summary: 'RANK INDEX ' + Math.round(score * 100) + '/100 IS NOT A WIN PROBABILITY'
        };
        queue.push(candidate);
      }
    }
    queue.sort((a, b) => (b.opportunity_rank_index - a.opportunity_rank_index) ||
      (a.candidate_id < b.candidate_id ? -1 : 1));
    for (const c of queue) this.accepted.push(c);
    this.rejections = this.rejections.concat(rejections);
    this.queue = queue.slice(0, this.maxQueue);
    return {
      as_of: Number(input && input.asOf) || now,
      queue: this.queue,
      rejections,
      accepted: this.queue.slice(),
      scorer_version: SCORER_VERSION,
      weights_version: this.weights.version,
      note: queue.length ? 'RANKED CANDIDATES, NOT GUARANTEED TRADES' : 'ZERO CANDIDATES IS VALID'
    };
  }

  markCooldown(symbol, at) { this.cooldowns.set(symbol, Number(at) || nowMs()); }

  audit() {
    return {
      accepted: this.accepted.slice(),
      rejected: this.rejections.slice(),
      note: 'REJECTIONS ARE KEPT SO FALSE NEGATIVES CAN BE AUDITED'
    };
  }
}
