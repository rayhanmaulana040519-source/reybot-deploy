// AXON Wave F panels: ALPHA opportunity queue, AGENT network, EXEC paper ledger
// and RISK gate. Each view shows real engine output or an explicit unavailable
// state, and never a fabricated number or a live order.

import { h, clear, fmt, isNum } from '../core.js';
import { POLICY } from '../trade/policy.js';
import { REASONS } from '../trade/risk.js';
import { SCOPED_TOOLS } from '../intel/orchestrator.js';

const box = (t) => h('div', { class: 'warnbox' }, t);
const kv = (k, v) => h('div', { class: 'kvnote' }, k + '  ' + v);
const rows = (list, fn) => h('div', { class: 'slist' }, list.map((r) => h('div', { class: 'slist__row' },
  h('div', { class: 'slist__sym' }, fn(r)[0]),
  h('div', { class: 'dim mono', text: fn(r)[1] }),
  h('div', { class: 'slist__why' }, fn(r)[2] || '')
)));

export function renderAlpha(el, engines) {
  clear(el.intelBody);
  el.intelMeta.textContent = 'ALPHA · OPPORTUNITY QUEUE';
  const alpha = engines.alpha;
  if (!alpha) {
    el.intelBody.append(box('ALPHA ENGINE NOT MOUNTED — NO CANDIDATE IS SHOWN'));
    return;
  }
  el.intelBody.append(box('CANDIDATES ARE A RESEARCH RANKING, NOT EXECUTION. ZERO CANDIDATES IS VALID.'));
  const q = alpha.queue;
  el.intelBody.append(h('div', { class: 'section-label' }, 'ACCEPTED CANDIDATES · RANK INDEX, NOT WIN PROBABILITY'));
  if (!q.length) {
    el.intelBody.append(h('div', { class: 'section-label dim2' }, 'NO CANDIDATE RIGHT NOW — NO SYNTHETIC OPPORTUNITY'));
  } else {
    el.intelBody.append(rows(q, (c) => [c.symbol + ' · ' + c.strategy_id,
      'RANK ' + c.opportunity_rank_index + '/100 · EDGE ' + c.net_edge_bps.toFixed(1) + 'bp · TTL ' + Math.round(c.signal_ttl_ms / 1000) + 's',
      'P(CAL) ' + c.calibrated_probability.toFixed(2) + ' · ' + (c.regime || 'REGIME UNKNOWN') +
        ' · ' + c.scorer_version + ' · INV ' + (isNum(c.invalidation) ? fmt.price(c.invalidation) : '—')]));
    el.intelBody.append(h('div', { class: 'section-label' }, 'EVIDENCE CHIPS'));
    el.intelBody.append(rows(q.slice(0, 4), (c) => [c.symbol,
      c.evidence.slice(0, 4).join(' · '), c.summary]));
  }
  const audit = alpha.audit();
  el.intelBody.append(h('div', { class: 'section-label' }, 'REJECTED CANDIDATES · AUDITED FOR FALSE NEGATIVES'));
  if (!audit.rejected.length) {
    el.intelBody.append(h('div', { class: 'section-label dim2' }, 'NO REJECTION IN THE LAST EVALUATION'));
  } else {
    el.intelBody.append(rows(audit.rejected.slice(-6).reverse(), (r) => [r.symbol, r.code, r.reason]));
  }
}

export function renderAgent(el, engines) {
  clear(el.intelBody);
  el.intelMeta.textContent = 'AGENT · 14-ROLE NETWORK';
  const orch = engines.orchestrator;
  if (!orch) {
    el.intelBody.append(box('AGENT ORCHESTRATOR NOT MOUNTED'));
    return;
  }
  const st = orch.status();
  el.intelBody.append(box('AGENTS RUN ON FEATURE SNAPSHOTS AND BOUNDED JOBS — NEVER ON EVERY TICK'));
  el.intelBody.append(kv('TWO NETWORKS',
    'THIS IS THE WAVE F 14-ROLE NETWORK · THE ORIGINAL 9-AGENT GRID IS THE AGENTS TAB'));
  el.intelBody.append(h('div', { class: 'grid2' },
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'CIRCUIT'), h('div', { class: 'cell__v ' + (st.circuit === 'CLOSED' ? 'up' : 'warn') }, st.circuit)),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'QUEUE'), h('div', { class: 'cell__v' }, String(st.queue))),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'DEAD LETTER'), h('div', { class: 'cell__v' }, String(st.dead_letter))),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'TOKENS TODAY'), h('div', { class: 'cell__v' }, String(st.totals.dayTokens))),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'USD TODAY'), h('div', { class: 'cell__v' }, '$' + (st.totals.dayUsd || 0).toFixed(2))),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'PAUSED REASON'), h('div', { class: 'cell__v' }, st.paused_reason || '—'))
  ));
  if (st.circuit === 'BUDGET_PAUSED') {
    el.intelBody.append(box('BUDGET PAUSED — OPTIONAL SYNTHESIS STOPPED; INGESTION, FEATURES AND RISK CONTINUE.'));
  }
  el.intelBody.append(h('div', { class: 'section-label' }, 'ROLES · LAST RUN AND SPEND'));
  el.intelBody.append(rows(st.roles, (r) => [r.id, r.status + (r.heartbeat_at ? ' · HB ' + fmt.ago(r.heartbeat_at) : ''),
    'RUNS ' + r.runs + ' · TOKENS ' + r.tokens + ' · $' + r.usd.toFixed(4)]));
  el.intelBody.append(h('div', { class: 'section-label' }, 'SCOPED TOOLS · READ-ONLY'));
  el.intelBody.append(h('div', { class: 'kvnote' }, Object.keys(SCOPED_TOOLS)
    .map((k) => k + ' ' + SCOPED_TOOLS[k].length).join(' · ')));
  el.intelBody.append(h('div', { class: 'section-label' }, 'MODEL ROUTER · NO CHAIN-OF-THOUGHT STORED'));
  const router = engines.gemini;
  const rs = router ? router.status() : null;
  el.intelBody.append(kv('GEMINI LITE', rs
    ? rs.label + ' · ' + rs.model + ' · ' + rs.keys_present + '/' + rs.slots.length + ' KEY(S)' +
      (rs.last_error ? ' · ' + rs.last_error : '')
    : 'NOT MOUNTED — EVERY ROLE IS DETERMINISTIC_ONLY'));
  el.intelBody.append(kv('MODEL ROLES', rs && rs.roles.length
    ? rs.roles.join(' · ') + ' · SYNTHESIS NEEDS 45.0bp NET EDGE'
    : 'NONE — ELEVEN ROLES STAY DETERMINISTIC_ONLY'));
}

export function renderExec(el, engines) {
  clear(el.intelBody);
  el.intelMeta.textContent = 'EXEC · PAPER LEDGER & RISK';
  const paper = engines.paper;
  const risk = engines.riskGate;
  if (!paper || !risk) {
    el.intelBody.append(box('PAPER ENGINE OR RISK GATE NOT MOUNTED — MODE PAPER ONLY'));
    return;
  }
  el.intelBody.append(box('PAPER ONLY. LIVE EXECUTION IS HARD-LOCKED AND CANNOT BE ENABLED FROM THIS TERMINAL.'));
  el.intelBody.append(h('div', { class: 'grid2' },
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'POLICY LEDGER'),
      h('div', { class: 'cell__v' }, fmt.usd(Number(paper.balance)))),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'EXPOSURE'), h('div', { class: 'cell__v' }, fmt.usd(Number(paper.exposure())))),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'MODE'), h('div', { class: 'cell__v up' }, 'PAPER_ONLY')),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'LIVE'), h('div', { class: 'cell__v dn' }, 'LOCKED'))
  ));
  const broker = engines.broker;
  el.intelBody.append(kv('AUTONOMOUS BROKER BOOK',
    broker ? fmt.usd(Number(broker.equity())) + ' · ' + broker.performance().trades + ' TRADE(S)' : 'NOT MOUNTED'));
  el.intelBody.append(kv('TWO SEPARATE PAPER BOOKS',
    'THIS POLICY LEDGER AND THE AUTONOMOUS BROKER BOOK ARE NOT YET UNIFIED'));
  el.intelBody.append(h('div', { class: 'section-label' }, 'OPEN POSITIONS'));
  el.intelBody.append(rows(paper.positions.filter((p) => p.status === 'OPEN'), (p) => [p.symbol,
    p.side.toUpperCase() + ' · ' + fmt.usd(Number(p.notional)),
    'ENTRY ' + fmt.price(Number(p.entry)) + ' · ' + fmt.ago(p.opened_at)]));
  el.intelBody.append(h('div', { class: 'section-label' }, 'ORDERS · MONOTONIC LIFECYCLE'));
  el.intelBody.append(rows(paper.orders.slice(-8).reverse(), (o) => [o.symbol + ' ' + o.order_id,
    o.status + ' · ' + o.side + ' · ' + fmt.usd(Number(o.filled_notional || o.notional)),
    o.reason || '']));
  el.intelBody.append(h('div', { class: 'section-label' }, 'DOUBLE-ENTRY LEDGER'));
  el.intelBody.append(rows(paper.ledgerEntries().slice(-6).reverse(), (l) => [l.debit + ' / ' + l.credit,
    fmt.usd(Number(l.amount)), l.memo]));
  el.intelBody.append(kv('RECONCILED ON RESTART', String(paper.reconciled) + ' ORDER(S)'));
  return risk;
}

export function renderRisk(el, engines) {
  clear(el.intelBody);
  el.intelMeta.textContent = 'RISK · INDEPENDENT GATE';
  const risk = engines.riskGate;
  if (!risk) {
    el.intelBody.append(box('RISK GATE NOT MOUNTED — EVERY ORDER MUST BE REJECTED'));
    return;
  }
  el.intelBody.append(box('DETERMINISTIC AND IMMUTABLE TO LLMs. A MISSING OR STALE INPUT REJECTS THE ORDER.'));
  const p = POLICY;
  el.intelBody.append(h('div', { class: 'grid2' },
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'POLICY'), h('div', { class: 'cell__v' }, p.id)),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'POLICY LEDGER'), h('div', { class: 'cell__v' }, fmt.usd(p.initialEquity))),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'ORDER BAND'), h('div', { class: 'cell__v' }, fmt.usd(p.sizing.minNotional) + ' – ' + fmt.usd(p.sizing.maxNotional))),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'KILL'), h('div', { class: 'cell__v ' + (risk.kill ? 'dn' : 'up') }, risk.kill ? 'TRIPPED' : 'CLEAR')),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'LOCK'), h('div', { class: 'cell__v ' + (risk.locked ? 'dn' : 'up') }, risk.locked ? 'LOCKED' : 'OPEN')),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'TRADES TODAY'), h('div', { class: 'cell__v' }, String(risk.tradesToday))),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'COOLDOWN'), h('div', { class: 'cell__v' }, risk.lastLossAt ? fmt.ago(risk.lastLossAt) : 'NONE')),
    h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'SPREAD / SLIP / EDGE'), h('div', { class: 'cell__v' }, p.gates.maxSpreadBps + 'bp / ' + p.gates.maxSlippageBps + 'bp / ' + p.gates.minNetEdgeBps + 'bp'))
  ));
  el.intelBody.append(h('div', { class: 'section-label' }, 'REASON CODES · FAIL CLOSED'));
  el.intelBody.append(h('div', { class: 'kvnote' }, Object.keys(REASONS).sort().map((k) => k).join(' · ')));
  const last = risk.evaluations.length ? risk.evaluations[risk.evaluations.length - 1] : null;
  el.intelBody.append(h('div', { class: 'section-label' }, 'LAST DECISION'));
  el.intelBody.append(kv('VERDICT', last ? last.verdict : 'NONE EVALUATED'));
  if (last && !last.ok) el.intelBody.append(kv('REASONS', last.reasons.join(' · ')));
}
