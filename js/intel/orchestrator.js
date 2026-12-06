// AXON Wave F — event-driven 14-role intelligence network with a persistent
// token/USD budget circuit breaker. Agents work on feature snapshots, not on every
// tick; optional synthesis pauses on budget, market ingestion and risk do not.

import { nowMs, isNum } from '../core.js';

export const ROLES = Object.freeze([
  'MARKET_SCOUT', 'ORDER_FLOW_ANALYST', 'DERIVATIVES_ANALYST', 'ONCHAIN_ANALYST',
  'NEWS_ANALYST', 'HISTORICAL_RESEARCHER', 'REGIME_ANALYST', 'CROSS_VENUE_ANALYST',
  'QUANT_RESEARCHER', 'FORECAST_ANALYST', 'OPPORTUNITY_SYNTHESIZER',
  'RISK_REVIEWER', 'PAPER_EXECUTION_WORKER', 'OBSERVABILITY_WORKER'
]);

export const DEFAULT_BUDGET = Object.freeze({
  hourlyUsd: 1.5,
  dailyUsd: 12,
  hourlyTokens: 250000,
  dailyTokens: 1500000
});

const OPTIONAL_ROLES = ['OPPORTUNITY_SYNTHESIZER', 'NEWS_ANALYST', 'FORECAST_ANALYST'];

const MODEL_ROUTER = Object.freeze({
  tagging: { model: 'light', maxTokens: 1200, costPer1kTokens: 0.0002 },
  summarize: { model: 'light', maxTokens: 2000, costPer1kTokens: 0.0002 },
  synthesis: { model: 'strong', maxTokens: 3500, costPer1kTokens: 0.0025 },
  arithmetic: { model: 'deterministic', maxTokens: 0, costPer1kTokens: 0 }
});

function routeFor(role) {
  if (role === 'RISK_REVIEWER') return MODEL_ROUTER.arithmetic;
  if (role === 'OPPORTUNITY_SYNTHESIZER') return MODEL_ROUTER.synthesis;
  if (role === 'NEWS_ANALYST' || role === 'HISTORICAL_RESEARCHER') return MODEL_ROUTER.summarize;
  return MODEL_ROUTER.tagging;
}

export class AgentOrchestrator {
  constructor(opts) {
    const o = opts || {};
    this.clock = o.clock || null;
    this.budget = Object.assign({}, DEFAULT_BUDGET, o.budget || {});
    this.queue = [];
    this.deadLetter = [];
    this.leases = new Map();
    this.idempotency = new Set();
    this.spend = [];
    this.decisions = [];
    this.entities = new Map();
    this.hourStart = null;
    this.dayStart = null;
    this.totals = { dayTokens: 0, dayUsd: 0, hourTokens: 0, hourUsd: 0 };
    this.circuit = 'CLOSED';
    this.pausedReason = '';
    this.roles = ROLES.map((id) => ({
      id, status: 'IDLE', runs: 0, failures: 0, lastRunAt: 0,
      leaseUntil: 0, heartbeatAt: 0, tokens: 0, usd: 0, model: routeFor(id).model
    }));
  }

  _now() { return this.clock ? this.clock.nowMs() : nowMs(); }

  _roll() {
    const t = this._now();
    const hour = Math.floor(t / 3600000);
    const day = Math.floor(t / 86400000);
    if (this.hourStart !== hour) { this.hourStart = hour; this.totals.hourTokens = 0; this.totals.hourUsd = 0; }
    if (this.dayStart !== day) { this.dayStart = day; this.totals.dayTokens = 0; this.totals.dayUsd = 0; }
  }

  /* atomic spend: a breach trips the breaker for optional synthesis only */
  charge(role, tokens, usd) {
    this._roll();
    const cost = Number(usd) || 0;
    const usedTokens = Number(tokens) || 0;
    const b = this.budget;
    const hourOver = this.totals.hourUsd + cost > b.hourlyUsd || this.totals.hourTokens + usedTokens > b.hourlyTokens;
    const dayOver = this.totals.dayUsd + cost > b.dailyUsd || this.totals.dayTokens + usedTokens > b.dailyTokens;
    if (hourOver || dayOver) {
      this.circuit = 'BUDGET_PAUSED';
      this.pausedReason = hourOver ? 'HOURLY_BUDGET_EXCEEDED' : 'DAILY_BUDGET_EXCEEDED';
      return { ok: false, reason: this.pausedReason, totals: this.totals };
    }
    this.totals.hourUsd += cost;
    this.totals.dayUsd += cost;
    this.totals.hourTokens += usedTokens;
    this.totals.dayTokens += usedTokens;
    const agent = this.roles.find((a) => a.id === role);
    if (agent) { agent.tokens += usedTokens; agent.usd += cost; }
    this.spend.push({ at: this._now(), role, tokens: usedTokens, usd: cost });
    return { ok: true, totals: this.totals };
  }

  submit(job) {
    if (!job || !job.role_id) return { ok: false, reason: 'MISSING_ROLE' };
    const role = this.roles.find((a) => a.id === job.role_id);
    if (!role) return { ok: false, reason: 'UNKNOWN_ROLE' };
    if (this.circuit === 'BUDGET_PAUSED' && OPTIONAL_ROLES.indexOf(role.id) >= 0) {
      return { ok: false, reason: 'BUDGET_PAUSED' };
    }
    const key = job.idempotency_key || role.id + ':' + (job.as_of || 0) + ':' + (job.feature_id || '') + ':' + (job.method_version || '');
    if (this.idempotency.has(key)) return { ok: false, reason: 'IDEMPOTENT_DUPLICATE' };
    this.idempotency.add(key);
    const rec = {
      job_id: 'job-' + (this.queue.length + 1) + '-' + this._now().toString(36),
      role_id: role.id,
      priority: Number(job.priority) || (role.id === 'RISK_REVIEWER' || role.id === 'PAPER_EXECUTION_WORKER' ? 10 : 5),
      as_of: Number(job.as_of) || 0,
      feature_id: job.feature_id || null,
      method_version: job.method_version || null,
      payload: job.payload || null,
      idempotency_key: key,
      attempts: 0,
      maxRetries: Number(job.maxRetries) || 0,
      leaseUntil: 0,
      created_at: this._now()
    };
    this.queue.push(rec);
    this.queue.sort((a, b) => b.priority - a.priority || a.created_at - b.created_at);
    return { ok: true, job: rec };
  }

  cancel(jobId) {
    const i = this.queue.findIndex((j) => j.job_id === jobId);
    if (i < 0) return false;
    const [job] = this.queue.splice(i, 1);
    this.leases.delete(job.job_id);
    this.decisions.push({ at: this._now(), job_id: jobId, action: 'CANCELLED' });
    return true;
  }

  heartbeat(jobId) {
    const job = this.queue.find((j) => j.job_id === jobId);
    if (!job) return false;
    job.leaseUntil = this._now() + 15000;
    const role = this.roles.find((a) => a.id === job.role_id);
    if (role) role.heartbeatAt = this._now();
    return true;
  }

  /* scheduler lifecycle: a lease marks the role RUNNING, the release marks it
     COMPLETED and records the run with its spend. A deterministic run costs
     nothing, so only a model run can reach the budget breaker. */
  begin(jobId) {
    const job = this.queue.find((j) => j.job_id === jobId);
    if (!job) return null;
    const t = this._now();
    job.leaseUntil = t + 15000;
    this.leases.set(job.job_id, job.leaseUntil);
    const role = this.roles.find((a) => a.id === job.role_id);
    if (!role) return null;
    role.status = 'RUNNING';
    role.leaseUntil = job.leaseUntil;
    role.heartbeatAt = t;
    return job;
  }

  complete(jobId, result) {
    const r = result || {};
    const i = this.queue.findIndex((j) => j.job_id === jobId);
    if (i < 0) {
      /* a lease that expired before its answer arrived still closes its role,
         so a slow model call can never leave a role stuck in RUNNING */
      const role = r.role_id ? this.roles.find((a) => a.id === r.role_id) : null;
      if (!role) return { ok: false, reason: 'NOT_LEASED' };
      role.status = 'COMPLETED';
      role.lastRunAt = this._now();
      role.leaseUntil = 0;
      role.runs += 1;
      if (r.ok === false) role.failures += 1;
      return { ok: true, role_id: role.id, tokens: 0, recovered: true };
    }
    const job = this.queue.splice(i, 1)[0];
    this.leases.delete(job.job_id);
    const role = this.roles.find((a) => a.id === job.role_id);
    const route = routeFor(job.role_id);
    const tokens = Math.max(0, Math.min(route.maxTokens, Number(r.tokens) || 0));
    const usd = (tokens / 1000) * route.costPer1kTokens;
    const spend = tokens > 0 ? this.charge(job.role_id, tokens, usd) : { ok: true, totals: this.totals };
    const at = this._now();
    if (role) {
      role.status = spend.ok ? 'COMPLETED' : 'BLOCKED';
      role.lastRunAt = at;
      role.leaseUntil = 0;
      role.runs += 1;
      if (r.ok === false) role.failures += 1;
    }
    this.decisions.push({
      at, job_id: job.job_id, role: job.role_id, action: 'COMPLETED',
      tokens: spend.ok ? tokens : 0, usd: spend.ok ? usd : 0,
      note: r.note ? String(r.note) : ''
    });
    return { ok: true, job, role_id: job.role_id, tokens: spend.ok ? tokens : 0, spend };
  }

  drain() {
    const dropped = this.queue.filter((j) => j.leaseUntil > 0 && this._now() > j.leaseUntil);
    this.deadLetter.push(...dropped.map((j) => Object.assign({}, j, { failure: 'LEASE_EXPIRED' })));
    this.queue = this.queue.filter((j) => dropped.indexOf(j) < 0);
    return dropped.length;
  }

  /* a model verdict is only a decision summary; arithmetic and risk are code */
  decide(input) {
    const t = this._now();
    this._roll();
    const roleEvent = input && input.role_id;
    const role = this.roles.find((a) => a.id === roleEvent);
    if (!role) return { ok: false, reason: 'UNKNOWN_ROLE' };
    if (this.circuit === 'BUDGET_PAUSED' && OPTIONAL_ROLES.indexOf(role.id) >= 0) {
      return { ok: false, reason: 'BUDGET_PAUSED' };
    }
    const route = routeFor(role.id);
    const tokens = Math.min(route.maxTokens, Math.max(0, Number(input.tokens) || 0));
    const usd = (tokens / 1000) * route.costPer1kTokens;
    const spend = this.charge(role.id, tokens, usd);
    if (!spend.ok) return { ok: false, reason: spend.reason, circuit: this.circuit };
    const summary = {
      role_id: role.id,
      model: route.model,
      model_version: (input && input.model_version) || 'fixture-router.v1',
      prompt_version: (input && input.prompt_version) || 'prompt-v1',
      source_event_ids: Array.isArray(input && input.source_event_ids) ? input.source_event_ids.slice(0, 20) : [],
      as_of: Number(input && input.as_of) || t,
      tokens,
      usd,
      finding: input && input.finding ? input.finding : null,
      uncertainty: input && input.uncertainty ? input.uncertainty : 'UNSPECIFIED',
      note: 'MODEL SUMMARY, NOT A TRADE AND NOT CHAIN-OF-THOUGHT'
    };
    this.decisions.push(summary);
    role.runs += 1;
    role.lastRunAt = t;
    role.status = 'IDLE';
    return { ok: true, summary, circuit: this.circuit };
  }

  entity(roleId, key) {
    if (ROLES.indexOf(roleId) < 0 || !key) return null;
    const id = roleId + ':' + String(key).slice(0, 64);
    if (this.entities.has(id)) return this.entities.get(id);
    const rec = { id, role: roleId, status: 'READY', created_at: this._now() };
    this.entities.set(id, rec);
    return rec;
  }

  pause(reason) { this.circuit = 'BUDGET_PAUSED'; this.pausedReason = reason || 'OPERATOR_PAUSE'; return this.circuit; }
  resume() { this.circuit = 'CLOSED'; this.pausedReason = ''; return this.circuit; }

  status() {
    return {
      circuit: this.circuit,
      paused_reason: this.pausedReason,
      queue: this.queue.length,
      dead_letter: this.deadLetter.length,
      roles: this.roles.map((a) => ({
        id: a.id, status: a.status, runs: a.runs, failures: a.failures,
        last_run_at: a.lastRunAt, heartbeat_at: a.heartbeatAt, tokens: a.tokens, usd: a.usd
      })),
      totals: Object.assign({}, this.totals),
      note: 'OPTIONAL SYNTHESIS PAUSES; INGESTION, FEATURES AND RISK CONTINUE'
    };
  }
}

export const SCOPED_TOOLS = Object.freeze({
  ALPHA: ['list_research_candidates', 'get_candidate_evidence', 'get_candidate_rejection', 'request_paper_evaluation'],
  AGENT: ['read_feature_snapshot', 'read_source_evidence', 'read_paper_status'],
  RISK: ['read_risk_policy', 'read_risk_status'],
  EXEC: ['request_paper_evaluation']
});
