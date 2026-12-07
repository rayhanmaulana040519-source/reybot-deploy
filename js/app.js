// AXON — application bootstrap. Drives the initialization sequence from
// real readiness: the terminal is only revealed once live market data,
// chart history, the validated risk policy and the intelligence network are
// actually up — or the operator chooses the explicitly degraded path.

import { $, bus, h, clear, log, toast } from './core.js';
import { Feed } from './data/feed.js';
import { ChartEngine } from './chart/engine.js';
import { loadDrawings } from './chart/drawings.js';
import { AgentNetwork } from './intel/agents.js';
import { PaperBroker, RiskEngine, Backtester } from './trade/engine.js';
import { LiquidityEngine } from './intel/liquidity.js';
import { LiquidationEngine } from './intel/liquidations.js';
import { FlowEngine } from './intel/flow.js';
import { DerivativesEngine } from './intel/derivatives.js';
import { XvenEngine } from './intel/xven.js';
import { mountUI } from './ui/panels.js';
import { mountPalette } from './ui/palette.js';
import { mountMarketProxy } from './data/proxy.js';
import { geminiRouter, bootGeminiRouter } from './intel/gemini_router.js';
import { MarketScheduler } from './intel/scheduler.js';
import { assertRegistry, INSTRUMENTS, registryCoverage } from './data/registry.js';
import { validateRiskPolicy, riskConfigFromPolicy, EXPECTED_RISK_POLICY } from './contracts.js';
import { api } from './api/service.js';

const bootEl = $('#boot');
const bootLog = $('#bootlog');
const bootFoot = $('#bootstate');
const bootSkip = $('#bootskip');

const steps = [
  { key: 'store', text: 'DATABASE', state: 'ok', note: 'BROWSER · VERSIONED' },
  { key: 'registry', text: 'INSTRUMENT_REGISTRY', state: 'wait', note: 'LOADING' },
  { key: 'data', text: 'MARKET_INGESTION', state: 'wait', note: 'CONNECTING' },
  { key: 'history', text: 'HISTORICAL_STORAGE', state: 'wait', note: '0/0' },
  { key: 'risk', text: 'RISK_GATE', state: 'wait', note: 'LOADING' },
  { key: 'paper', text: 'PAPER_ENGINE', state: 'ok', note: 'RESTORING' },
  { key: 'exec', text: 'LIVE_EXECUTION', state: 'ok', note: 'DISABLED BY POLICY' },
  { key: 'intel', text: 'INTELLIGENCE_NETWORK', state: 'wait', note: 'NOT STARTED' },
  { key: 'quant', text: 'QUANTITATIVE_ENGINE', state: 'wait', note: 'NOT STARTED' },
  { key: 'chart', text: 'CHARTING_ENGINE', state: 'wait', note: 'NO SERIES' }
];

const stateWord = (s) => {
  if (s.key === 'exec') return 'DISABLED';
  if (s.state === 'ok') return 'READY';
  if (s.state === 'wa') return 'DEGRADED';
  if (s.state === 'er') return 'OFFLINE';
  return 'WAIT';
};

/* a four-segment signal glyph for the readiness state; it is a status glyph,
   not a measurement, and the badge word carries the actual state */
const SIGNAL = { ok: 4, wa: 2, er: 1, wait: 0 };

function drawBoot() {
  if (!bootLog) return;
  clear(bootLog);
  bootLog.append(h('div', { class: 'bootline bootline--head' },
    h('span', { class: 'bootline__badge' }, 'REYBOT'),
    h('span', { class: 'bootline__name' }, 'SYSTEM DIAGNOSTIC · REAL READINESS'),
    h('span', { class: 'bootline__note' }, 'PAPER ONLY · NO CANNED TIMERS')));
  for (const s of steps) {
    const filled = SIGNAL[s.state] === undefined ? 0 : SIGNAL[s.state];
    const sig = h('span', { class: 'bootline__sig', 'aria-hidden': 'true' });
    for (let i = 0; i < 4; i += 1) sig.append(h('i', { class: i < filled ? 'on' : '' }));
    bootLog.append(h('div', { class: 'bootline bootline--' + (s.key === 'exec' ? 'exec' : (s.state || 'wait')) },
      h('span', { class: 'bootline__badge' }, stateWord(s)),
      h('span', { class: 'bootline__name' }, s.text),
      sig,
      h('span', { class: 'bootline__note' }, s.note || '')
    ));
  }
  bootLog.append(h('div', { class: 'bootline bootline--policy' },
    h('span', { class: 'bootline__name' }, 'MODE'),
    h('span', { class: 'bootline__note' },
      'PAPER · LIVE EXECUTION DISABLED · POLICY axon-micro-300k-idr-v1')));
  const done = steps.filter((s) => s.state === 'ok').length;
  const progress = $('#bootProgress');
  if (progress) progress.style.width = Math.round((done / steps.length) * 100) + '%';
  const progressText = $('#bootProgressText');
  if (progressText) {
    progressText.textContent = done + '/' + steps.length + ' READY · PAPER · LIVE EXECUTION DISABLED';
  }
}

function setStep(key, state, note) {
  const s = steps.find((x) => x.key === key);
  if (!s) return;
  s.state = state;
  if (note !== undefined) s.note = note;
  drawBoot();
}

function allOk() {
  return steps.every((s) => s.state === 'ok');
}

/* The validated policy document wins over the embedded defaults. A document
   that cannot be fetched falls back to the identical embedded policy; a document
   that is fetched but invalid (live enabled or a changed limit) locks orders. */
async function loadPolicy(risk) {
  let raw = null;
  let fetchError = null;
  try {
    const res = await fetch(new URL('../config/risk_policy_micro.json', import.meta.url), { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    raw = await res.json();
  } catch (e) {
    fetchError = e;
  }
  if (raw) {
    try {
      validateRiskPolicy(raw);
      risk.applyPolicy(riskConfigFromPolicy(raw));
      return { state: 'READY', source: 'config/risk_policy_micro.json' };
    } catch (e) {
      risk.lockPolicy((e && e.message) || 'policy document rejected');
      return { state: 'REJECTED', source: 'config/risk_policy_micro.json' };
    }
  }
  try {
    risk.applyPolicy(riskConfigFromPolicy(EXPECTED_RISK_POLICY));
    return { state: 'READY', source: 'embedded (' + ((fetchError && fetchError.message) || 'unavailable') + ')' };
  } catch (e) {
    risk.lockPolicy((e && e.message) || 'embedded policy rejected');
    return { state: 'REJECTED', source: 'embedded' };
  }
}

const app = async () => {
  drawBoot();
  bootFoot.textContent = 'INITIALIZING';

  try {
    assertRegistry(INSTRUMENTS);
  } catch (e) {
    setStep('registry', 'er', (e && e.message) || 'REGISTRY INVALID');
    bootFoot.textContent = 'REGISTRY INVALID';
    log('er', (e && e.message) || 'REGISTRY INVALID');
    return;
  }
  const coverage = registryCoverage();
  setStep('registry', 'ok',
    coverage.verified + '/' + coverage.total + ' VERIFIED · ' + coverage.spot + ' SPOT · ' +
    coverage.quotes.join('/'));

  const feed = new Feed();
  const chart = new ChartEngine($('#chartCanvas'), {});
  const risk = new RiskEngine(null);
  setStep('risk', 'wa', 'LOADING POLICY DOCUMENT');
  const policy = await loadPolicy(risk);
  const policySource = policy.source.indexOf('config/') === 0 ? 'CONFIG DOCUMENT'
    : policy.source.indexOf('embedded') === 0 ? 'EMBEDDED FALLBACK' : 'POLICY DOCUMENT';
  const gateEquity = risk.cfg && Number.isFinite(Number(risk.cfg.startEquity))
    ? Number(risk.cfg.startEquity).toFixed(2) + ' USDT'
    : 'EQUITY UNKNOWN';
  setStep('risk', policy.state === 'READY' ? 'ok' : 'er',
    (risk.policyId || 'axon-micro-300k-idr-v1') + ' · ' + gateEquity + ' · ' + policySource);
  log(policy.state === 'READY' ? 'ok' : 'er',
    'RISK GATE ' + policy.state + ' · ' + (risk.policyId || 'axon-micro-300k-idr-v1') + ' · ' +
    gateEquity + ' · ' + policySource);

  const broker = new PaperBroker(feed, risk, { startEquity: risk.cfg.startEquity });
  risk.broker = broker;
  setStep('paper', 'ok', broker.restored
    ? 'PAPER ACCOUNT RESTORED · $' + broker.balance.toFixed(2)
    : 'NEW PAPER ACCOUNT · $' + broker.balance.toFixed(2));
  const agents = new AgentNetwork(feed, broker, risk);
  const backtest = new Backtester(feed);
  const engines = {
    liquidity: new LiquidityEngine(feed),
    liquidations: new LiquidationEngine(feed),
    flow: new FlowEngine(feed),
    derivatives: new DerivativesEngine(feed),
    xven: new XvenEngine(feed)
  };

  let ui = null;
  /* the model router reads .env and its routing document; an unreadable file,
     an empty key or a cooldown leaves the deterministic provider in charge and
     never blocks the boot */
  const gemini = geminiRouter();
  await bootGeminiRouter({});
  agents.attachRouter(gemini);
  try {
    ui = mountUI({ feed, chart, agents, broker, risk, backtest, engines, gemini });
    mountPalette({ feed, chart });
  } catch (err) {
    log('er', 'UI MOUNT FAILED: ' + ((err && err.message) || err));
    bootFoot.textContent = 'UI INITIALIZATION FAILED';
    return;
  }

  /* read-only read API, exposed for audit and for the palette/console */
  window.AXON_API = api;

  /* the panel's quotes come through the app's own server, so they fill even
     when this browser cannot reach an exchange directly */
  mountMarketProxy(feed);

  /* the market scheduler leases all fourteen roles on live data every cycle:
     eleven deterministic roles cost no tokens, and the three model roles share
     one rate limit, then fall back to deterministic_local on a cooldown */
  let scheduler = null;
  try {
    scheduler = new MarketScheduler({
      feed, engines, broker, risk, router: gemini,
      news: () => (ui && typeof ui.headlines === 'function' ? ui.headlines() : [])
    });
    scheduler.start();
  } catch (err) {
    log('wa', 'SCHEDULER NOT STARTED: ' + ((err && err.message) || err));
  }

  chart.setDrawings(loadDrawings(feed.focus));
  bus.on('focus', () => chart.setDrawings(loadDrawings(feed.focus)));

  let quotes = 0;
  let agentRuns = 0;
  let operational = false;

  bus.on('quotes', () => { quotes += 1; });
  bus.on('agent', () => { agentRuns += 1; });

  const evaluate = () => {
    if (operational) return;
    const health = feed.health();
    const binance = health.sources[0];
    const bybit = health.sources[1];
    const cg = health.sources[2];

    if (quotes > 0) {
      setStep('data', 'ok', 'BINANCE ' + binance.text + ' · BYBIT ' + bybit.text);
    } else if (binance.state === 'error' && bybit.state === 'error') {
      setStep('data', 'er', 'BOTH EXCHANGES UNREACHABLE');
    } else {
      setStep('data', 'wa', 'BINANCE ' + binance.text + ' · BYBIT ' + bybit.text + (cg.state === 'open' ? ' · CG OK' : ''));
    }

    let loaded = 0;
    for (const s of feed.m1.values()) if (s.candles.length > 4) loaded += 1;
    const focusHistory = feed.m1.get(feed.focus);
    if (focusHistory && focusHistory.candles.length > 4) {
      setStep('history', 'ok', loaded + '/' + feed.symbols.length + ' PAIRS · FOCUS READY');
    } else {
      setStep('history', 'wa', loaded + '/' + feed.symbols.length + ' PAIRS · FOCUS WAITING');
    }

    if (agentRuns > 0) {
      const active = agents.agents.filter((a) => a.status === 'active' || a.status === 'running').length;
      const blocked = agents.agents.filter((a) => a.status === 'blocked').length;
      setStep('intel', 'ok', active + ' ACTIVE · ' + blocked + ' BLOCKED');
    }

    if (agents.agents[2] && agents.agents[2].runs > 0) setStep('quant', 'ok', agents.agents[2].runs + ' RUNS');

    const s = feed.activeSeries;
    if (s && s.candles.length > 4) {
      setStep('chart', 'ok', s.candles.length + ' BARS · ' + String(s.source === 'binance' ? 'BINANCE' : s.source).toUpperCase());
    } else {
      setStep('chart', 'wa', s ? String(s.state).toUpperCase() : 'NO SERIES');
    }

    if (allOk()) {
      operational = true;
      for (const st of steps) st.state = 'ok';
      drawBoot();
      bootFoot.textContent = 'SYSTEM OPERATIONAL · PAPER · LIVE DISABLED';
      setTimeout(() => reveal(), 420);
    }
  };

  const timer = setInterval(evaluate, 400);
  setTimeout(evaluate, 60);

  function reveal() {
    if (bootEl.classList.contains('hidden')) return;
    clearInterval(timer);
    clearTimeout(failSafe);
    bootEl.classList.add('hidden');
    const terminal = $('#terminal');
    if (terminal) terminal.classList.remove('hidden');
    chart.resize();
    if (ui) ui.refreshAll();
    log('ok', 'REYBOT TERMINAL OPERATIONAL · PAPER · LIVE DISABLED');
  }

  const failSafe = setTimeout(() => {
    if (operational) return;
    const health = feed.health();
    const policyLine = policy.state === 'READY' ? 'RISK GATE READY · ' + policy.source : 'RISK GATE ' + policy.state;
    bootFoot.textContent = policy.state === 'READY' ? 'DEGRADED — DATA INCOMPLETE' : 'DEGRADED — ' + policy.state;
    bootSkip.classList.remove('hidden');
    bootSkip.onclick = () => {
      clearInterval(timer);
      clearTimeout(failSafe);
      bootEl.classList.add('hidden');
      const terminal = $('#terminal');
      if (terminal) terminal.classList.remove('hidden');
      chart.resize();
      if (ui) ui.refreshAll();
      log('wa', 'TERMINAL OPENED WITH DEGRADED DATA — SEE FEED STATUS');
      toast('DEGRADED DATA — SEE STATUS BAR', 'wa');
    };
    if (!bootLog) return;
    const reasons = health.sources.map((s) => s.label + ' ' + s.text).join(' · ');
    const pre = document.createElement('pre');
    pre.className = 'warnbox';
    pre.textContent = 'FAILED OR INCOMPLETE:\n' + steps.filter((s) => s.state !== 'ok')
      .map((s) => '· ' + s.text + ' — ' + stateWord(s) + ' · ' + (s.note || '')).join('\n') +
      '\n\nSOURCES: ' + reasons +
      '\n' + policyLine +
      '\n\nMODE: PAPER · LIVE EXECUTION: DISABLED. NO SYNTHETIC DATA IS EVER SHOWN.';
    if (bootLog.parentElement) bootLog.parentElement.append(pre);
  }, 16000);

  feed.bootstrap((stage) => {
    if (operational) return;
    if (stage === 'sources') setStep('data', 'wa', 'STREAMS OPENING');
    if (stage === 'history') {
      let loaded = 0;
      for (const s of feed.m1.values()) if (s.candles.length > 4) loaded += 1;
      setStep('history', 'wa', loaded + '/' + feed.symbols.length + ' PAIRS');
    }
    if (stage === 'chart') setStep('chart', 'wa', 'SERIES BUILDING');
  }).catch((err) => {
    setStep('data', 'er', 'BOOTSTRAP ERROR');
    log('er', 'BOOTSTRAP FAILED: ' + ((err && err.message) || err));
  });

  broker.start();
  agents.start();

  window.addEventListener('error', (e) => {
    const message = String((e && e.message) || 'unknown');
    /* "ResizeObserver loop completed with undelivered notifications" is a browser
       layout notification, not an application exception */
    if (message.indexOf('ResizeObserver loop') >= 0) log('wa', 'BROWSER LAYOUT: ' + message);
    else log('er', 'UNCAUGHT ERROR: ' + message);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e && e.reason;
    log('er', 'UNHANDLED PROMISE: ' + ((r && r.message) || r));
  });
};

app().catch((err) => {
  if (bootFoot) bootFoot.textContent = 'INITIALIZATION FAILED';
  if (bootLog) {
    const pre = document.createElement('pre');
    pre.className = 'errbox';
    pre.textContent = 'REYBOT FAILED TO INITIALIZE\n' + String((err && err.stack) || err);
    if (bootLog.parentElement) bootLog.parentElement.append(pre);
  }
});
