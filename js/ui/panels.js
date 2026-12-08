// REYBOT — terminal UI. Every panel reflects real backend state: feed health,
// real quotes, real agent runs, real paper positions. Nothing is animated
// or invented for effect.

import {
  bus, h, $, $$, clear, fmt, prefs, nowMs, isNum, clamp, toast, log
} from '../core.js';
import { UNIVERSE, TF_LIST, disp, metaOf } from '../data/sources.js';
import { registryFor } from '../data/registry.js';
import { POLICY, policyAllows } from '../trade/policy.js';
import { DRAW_TOOLS, loadDrawings, saveDrawings } from '../chart/drawings.js';
import {
  renderLiq as waveLiq,
  renderFlow as waveFlow,
  renderDeriv as waveDeriv,
  renderXven as waveXven
} from './waveb.js';
import {
  renderWhale, renderOpt, renderRadar, renderCap, renderFund
} from './wavec.js';
import { NewsBook } from '../intel/radar.js';
import { CatalystBook } from '../intel/fundamentals.js';
import { renderMem, renderRegime } from './waved.js';
import { renderLab, renderOracle } from './wavee.js';
import { StrategyRegistry } from '../research/registry.js';
import { SandboxRunner } from '../research/sandbox.js';
import { buildFixtureModel } from '../research/fixture.js';
import { renderAlpha, renderAgent, renderExec, renderRisk } from './wavef.js';
import { OpportunityEngine } from '../intel/alpha.js';
import { AgentOrchestrator } from '../intel/orchestrator.js';
import { PaperEngine } from '../trade/paper.js';
import { RiskGate } from '../trade/risk.js';
import { PointInTimeStore, PointInTimeQueryGuard } from '../intel/pit.js';
import { MemoryEngine } from '../intel/memory.js';
import { clock as activeClock } from '../contracts.js';

const fmtPrice = (v) => fmt.price(v);

function throttle(key, ms, fn) {
  const last = throttle.map.get(key) || 0;
  const now = nowMs();
  if (now - last < ms) return;
  throttle.map.set(key, now);
  fn();
}
throttle.map = new Map();

const sortValue = {
  symbol: (q, m) => m.base,
  price: (q) => (q && isNum(q.price) ? q.price : -Infinity),
  pct: (q) => (q && isNum(q.pct) ? q.pct : -Infinity),
  volume: (q) => (q && isNum(q.volume) ? q.volume : -Infinity)
};

export function mountUI(ctx) {
  const feed = ctx.feed;
  const chart = ctx.chart;
  const agents = ctx.agents;
  const broker = ctx.broker;
  const risk = ctx.risk;
  const backtest = ctx.backtest;
  const engines = ctx.engines;
  engines.broker = broker;
  const router = ctx.gemini || engines.gemini || null;
  engines.gemini = router;
  const newsBook = new NewsBook();
  const catalystBook = new CatalystBook();
  engines.alpha = engines.alpha || new OpportunityEngine({});
  engines.orchestrator = engines.orchestrator || new AgentOrchestrator({});
  engines.riskGate = engines.riskGate || new RiskGate({});
  engines.paper = engines.paper || new PaperEngine({
    feed, gate: engines.riskGate, clock: activeClock()
  });
  const pitStore = new PointInTimeStore();
  const pitGuard = new PointInTimeQueryGuard(pitStore, activeClock());
  const memory = new MemoryEngine(pitGuard);
  let regimeMatrix = null;
  engines.registry = engines.registry || new StrategyRegistry();
  engines.sandbox = engines.sandbox || new SandboxRunner({ timeoutMs: 1500, maxSteps: 50000 });
  engines.oracle = engines.oracle || buildFixtureModel();
  fetch(new URL('../../config/regime_strategy_matrix.json', import.meta.url), { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => { regimeMatrix = m; })
    .catch(() => { regimeMatrix = null; });

  const el = {
    workspace: $('#workspace'),
    watchPanel: $('#watchPanel'),
    watchHead: $('#watchHead'),
    watchBody: $('#watchBody'),
    watchMeta: $('#watchMeta'),
    watchSearch: $('#watchSearch'),
    watchSortBtn: $('#watchSortBtn'),
    watchPinBtn: $('#watchPinBtn'),
    chartPanel: $('#chartPanel'),
    chartTitle: $('#chartTitle'),
    chartMeta: $('#chartMeta'),
    chartStatus: $('#chartStatus'),
    tfBar: $('#tfBar'),
    toolBar: $('#toolBar'),
    intelPanel: $('#intelPanel'),
    intelMeta: $('#intelMeta'),
    intelTabs: $('#intelTabs'),
    intelBody: $('#intelBody'),
    bottomPanel: $('#bottomPanel'),
    bottomTabs: $('#bottomTabs'),
    bottomBody: $('#bottomBody'),
    mbarStats: $('#mbarStats'),
    statusBar: $('#statusBar'),
    clock: $('#clock'),
    envBtn: $('#envBtn'),
    killBtn: $('#killBtn'),
    modeBadge: $('#modeBadge'),
    newOrderBtn: $('#newOrderBtn'),
    autoBtn: $('#autoBtn'),
    backtestBtn: $('#backtestBtn'),
    modal: $('#modal'),
    modalBox: $('#modalBox'),
    modalBackdrop: $('#modalBackdrop'),
    chartFullBtn: $('#chartFullBtn'),
    root: document.documentElement
  };

  const state = {
    sort: prefs.get('watch.sort', { key: 'volume', dir: -1 }),
    pinned: new Set(prefs.get('watch.pinned', ['BTCUSDT'])),
    pinsOnly: false,
    search: '',
    intelTab: 'stream',
    xvenSize: 5.5,
    xvenSide: 'buy',
    xvenFees: { binance: '', bybit: '' },
    bottomTab: 'positions',
    overlays: new Set(prefs.get('chart.overlays', ['ema21'])),
    oscillators: new Set(prefs.get('chart.oscillators', ['rsi'])),
    chartType: prefs.get('chart.type', 'candles'),
    logScale: !!prefs.get('chart.log', false),
    volume: !!prefs.get('chart.volume', true),
    watchSig: '',
    watchSet: '',
    statRefs: new Map(),
    agentRefs: new Map(),
    streamItems: [],
    logs: [],
    expandedAgent: null,
    watchRows: new Map(),
    lastQuoteAt: 0
  };

  /* ------------------------------------------------------------- modal */

  let modalClose = null;
  function closeModal() {
    el.modal.classList.add('hidden');
    clear(el.modalBox);
    if (modalClose) { const f = modalClose; modalClose = null; f(); }
  }
  function openModal(title, body, foot) {
    clear(el.modalBox);
    el.modal.classList.remove('hidden');
    el.modalBox.append(
      h('div', { class: 'modal__head' },
        h('span', { class: 'modal__title', text: title }),
        h('button', { class: 'tbtn', type: 'button', onclick: closeModal, title: 'Close' }, 'ESC')
      ),
      h('div', { class: 'modal__body' }, body),
      foot ? h('div', { class: 'modal__foot' }, foot) : null
    );
    return closeModal;
  }
  el.modalBackdrop.addEventListener('click', () => closeModal());

  /* -------------------------------------------------------- market bar */

  const STATS = [
    { k: 'BTC', symbol: 'BTCUSDT' },
    { k: 'ETH', symbol: 'ETHUSDT' },
    { k: 'SOL', symbol: 'SOLUSDT' },
    { k: 'MKT CAP', key: 'mcap' },
    { k: 'BTC DOM', key: 'btcdom' },
    { k: 'VOL 24H', key: 'vol24' },
    { k: 'SENTIMENT', key: 'breadth' },
    { k: 'FUNDING', key: 'funding' },
    { k: 'LIQ 1H', key: 'liq' },
    { k: 'R.VOL 1H', key: 'rv' },
    { k: 'PAIRS LIVE', key: 'live' },
    { k: 'LATENCY', key: 'latency' }
  ];

  function buildStats() {
    clear(el.mbarStats);
    state.statRefs.clear();
    for (const def of STATS) {
      const value = h('div', { class: 'stat__v' }, '—');
      const attribution = def.key === 'mcap'
        ? h('a', {
          class: 'stat__source',
          href: 'https://www.coingecko.com/',
          target: '_blank',
          rel: 'noopener noreferrer'
        }, 'Powered by CoinGecko')
        : null;
      const cell = h('div', { class: 'stat' },
        h('div', { class: 'stat__k', text: def.k }),
        value,
        attribution
      );
      state.statRefs.set(def.k, { cell, value });
      el.mbarStats.append(cell);
    }
  }

  function updateStats() {
    const stats = feed.stats();
    const g = feed.global;
    const set = (key, text, cls, stale, na) => {
      const ref = state.statRefs.get(key);
      if (!ref) return;
      ref.value.textContent = text;
      ref.value.className = 'stat__v' + (cls ? ' ' + cls : '');
      ref.cell.classList.toggle('is-stale', !!stale && !na);
      ref.cell.classList.toggle('is-na', !!na);
    };

    for (const def of STATS) {
      if (!def.symbol) continue;
      const q = feed.quote(def.symbol);
      if (!q || !isNum(q.price)) { set(def.k, '—', '', true); continue; }
      const cls = isNum(q.pct) ? (q.pct >= 0 ? 'up' : 'dn') : '';
      const pctTxt = isNum(q.pct) ? ' ' + fmt.pct(q.pct) : '';
      set(def.k, fmt.price(q.price) + pctTxt, cls, q.stale);
    }

    set('MKT CAP', g && isNum(g.mcap) ? fmt.usd(g.mcap) : '—', '', !g);
    set('BTC DOM', g && isNum(g.btcDom) ? g.btcDom.toFixed(1) + '%' : '—', '', !g);
    set('VOL 24H', g && isNum(g.volume) ? fmt.usd(g.volume) : '—', '', !g);
    set('SENTIMENT', isNum(stats.breadth) ? stats.breadth.toFixed(0) + '% UP' : '—',
      isNum(stats.breadth) ? (stats.breadth >= 50 ? 'up' : 'dn') : '', !isNum(stats.breadth));
    const fundingLive = isNum(stats.funding) && stats.fundingCount > 0;
    set('FUNDING', fundingLive ? fmt.sgn(stats.funding, 3) + '%' : '—',
      fundingLive ? (stats.funding >= 0 ? 'dn' : 'up') : '',
      fundingLive && stats.fundingStale > 0, !fundingLive);
    set('LIQ 1H', isNum(stats.liqCount) && stats.liqCount > 0 && isNum(stats.liqHour) ? fmt.usd(stats.liqHour, 1) : '—',
      isNum(stats.liqHour) && stats.liqHour > 0 ? 'dn' : '', false, !stats.liqCount);
    set('R.VOL 1H', isNum(stats.rv) ? stats.rv.toFixed(2) + '%' : '—', '', !isNum(stats.rv));
    set('PAIRS LIVE', String(stats.live || 0) + '/' + feed.symbols.length, '', !stats.live);
    set('LATENCY', isNum(stats.latency) ? fmt.dur(stats.latency) : '—', '', !isNum(stats.latency));
  }

  /* ---------------------------------------------------------- watchlist */

  function buildWatchHead() {
    clear(el.watchHead);
    const tr = h('tr');
    tr.append(h('th', { class: 'col-pin' }));
    for (const col of [['symbol', 'SYMBOL'], ['price', 'LAST'], ['pct', '24H'], ['volume', 'VOL']]) {
      const th = h('th', { class: col[0] === 'symbol' ? '' : 'num', dataset: { key: col[0] } }, col[1]);
      th.addEventListener('click', () => {
        if (state.sort.key === col[0]) state.sort.dir *= -1;
        else { state.sort.key = col[0]; state.sort.dir = -1; }
        prefs.set('watch.sort', state.sort);
        updateSortBtn();
        renderWatch(true);
      });
      tr.append(th);
    }
    tr.append(h('th', { class: 'spark', text: 'TREND' }));
    tr.append(h('th', { class: 'bias', text: 'AI' }));
    el.watchHead.append(tr);
    updateSortBtn();
  }

  function updateSortBtn() {
    el.watchSortBtn.textContent = 'SORT ' + String(state.sort.key).toUpperCase() + (state.sort.dir < 0 ? ' ▼' : ' ▲');
  }

  function watchRows() {
    const q = state.search.trim().toUpperCase();
    const rows = [];
    for (const u of UNIVERSE) {
      if (q && u.base.indexOf(q) < 0 && u.id.indexOf(q) < 0) continue;
      if (state.pinsOnly && !state.pinned.has(u.id)) continue;
      rows.push({ symbol: u.id, meta: u });
    }
    const sv = sortValue[state.sort.key] || sortValue.volume;
    rows.sort((a, b) => {
      const pinA = state.pinned.has(a.symbol) ? 1 : 0;
      const pinB = state.pinned.has(b.symbol) ? 1 : 0;
      const qa = feed.quote(a.symbol);
      const qb = feed.quote(b.symbol);
      const d = (sv(qb, b.meta) - sv(qa, a.meta)) * -state.sort.dir;
      if (d !== 0) return d;
      return a.meta.base.localeCompare(b.meta.base) * (state.sort.dir < 0 ? 1 : -1);
    });
    return rows;
  }

  function sparkPath(symbol) {
    const s = feed.series1m(symbol);
    if (!s || s.candles.length < 3) return null;
    const closes = s.candles.slice(-36).map((c) => c.c);
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of closes) { if (v < lo) lo = v; if (v > hi) hi = v; }
    const span = hi - lo || 1;
    const pts = closes.map((v, i) => {
      const x = (i / Math.max(1, closes.length - 1)) * 42 + 1;
      const y = 13 - ((v - lo) / span) * 12;
      return x.toFixed(1) + ',' + y.toFixed(1);
    });
    return {
      pts: pts.join(' '),
      up: closes[closes.length - 1] >= closes[0],
      t: String(s.last ? s.last.t : 0)
    };
  }

  function sparkMarkup(points, up) {
    const color = up ? '#00e676' : '#ff3b5c';
    return '<svg viewBox="0 0 44 14" width="44" height="14" aria-hidden="true">' +
      '<polyline points="' + points + '" fill="none" stroke="' + color +
      '" stroke-width="1" stroke-linejoin="round" /></svg>';
  }

  function makeRow(row) {
    const reg = registryFor(row.symbol);
    const q = feed.quote(row.symbol);
    const pin = h('span', { class: 'pin' + (state.pinned.has(row.symbol) ? ' is-on' : '') }, '◆');
    const tr = h('tr', {
      dataset: { sym: row.symbol },
      title: reg ? reg.canonical_id + ' · ' + reg.registry_status + ' · ' + reg.quote_currency : row.symbol
    },
      h('td', { class: 'col-pin' }, pin),
      h('td', { class: 'sym' }, disp(row.symbol)),
      h('td', { class: 'num', dataset: { f: 'price' }, text: q ? fmt.price(q.price) : '—' }),
      h('td', { class: 'num', dataset: { f: 'pct' } }, q && isNum(q.pct) ? fmt.pct(q.pct) : '—'),
      h('td', { class: 'num', dataset: { f: 'vol' }, text: q && isNum(q.volume) ? fmt.compact(q.volume) : '—' }),
      h('td', { class: 'spark', dataset: { f: 'spark' } }),
      h('td', { class: 'bias', dataset: { f: 'bias' } }, '·')
    );
    const sp = sparkPath(row.symbol);
    const sparkCell = tr.querySelector('[data-f=spark]');
    if (sp && sparkCell) sparkCell.innerHTML = sparkMarkup(sp.pts, sp.up);
    tr.addEventListener('click', () => {
      if (feed.focus !== row.symbol) feed.setFocus(row.symbol);
      highlightFocus();
    });
    tr.querySelector('.col-pin').addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (state.pinned.has(row.symbol)) state.pinned.delete(row.symbol);
      else state.pinned.add(row.symbol);
      prefs.set('watch.pinned', Array.from(state.pinned));
      renderWatch(true);
    });
    tr.classList.toggle('is-focus', feed.focus === row.symbol);
    return tr;
  }

  function highlightFocus() {
    for (const tr of el.watchBody.querySelectorAll('tr')) {
      tr.classList.toggle('is-focus', tr.dataset.sym === feed.focus);
    }
    updateChartHead();
  }

  function renderWatch(force) {
    const rows = watchRows();
    const setSig = rows.map((r) => r.symbol).sort().join(',');
    if (force || setSig !== state.watchSet) {
      state.watchSet = setSig;
      state.watchRows.clear();
      clear(el.watchBody);
      for (const row of rows) {
        const tr = makeRow(row);
        state.watchRows.set(row.symbol, tr);
        el.watchBody.append(tr);
      }
      const pinned = rows.filter((r) => state.pinned.has(r.symbol)).length;
      el.watchMeta.textContent = rows.length + ' PAIRS · ' + pinned + ' PINNED';
      patchWatch();
      return;
    }
    for (const row of rows) {
      const tr = state.watchRows.get(row.symbol);
      if (tr) el.watchBody.append(tr);
    }
    patchWatch();
  }

  function patchWatch() {
    const now = nowMs();
    for (const [symbol, tr] of state.watchRows) {
      const q = feed.quote(symbol);
      const price = tr.querySelector('[data-f=price]');
      const pct = tr.querySelector('[data-f=pct]');
      const vol = tr.querySelector('[data-f=vol]');
      const bias = tr.querySelector('[data-f=bias]');
      const spark = tr.querySelector('[data-f=spark]');
      if (!q) {
        if (price) price.textContent = '—';
        if (pct) { pct.textContent = '—'; pct.className = 'num'; }
        tr.classList.add('is-stale');
        continue;
      }
      if (price) price.textContent = fmt.price(q.price);
      if (pct) {
        pct.textContent = isNum(q.pct) ? fmt.pct(q.pct) : '—';
        pct.className = 'num ' + (isNum(q.pct) ? (q.pct >= 0 ? 'up' : 'dn') : '');
      }
      if (vol) vol.textContent = isNum(q.volume) ? fmt.compact(q.volume) : '—';
      tr.classList.toggle('is-stale', !!q.stale);
      const b = agents.biasFor(symbol);
      if (bias) {
        if (!isNum(b)) { bias.textContent = '·'; bias.className = 'bias'; }
        else if (b > 0.22) { bias.textContent = 'LONG'; bias.className = 'bias long'; }
        else if (b < -0.22) { bias.textContent = 'SHORT'; bias.className = 'bias short'; }
        else { bias.textContent = 'FLAT'; bias.className = 'bias'; }
      }
      const sp = sparkPath(symbol);
      if (spark && sp) {
        const key = (sp.up ? 'u' : 'd') + sp.t;
        if (spark.dataset.k !== key) {
          spark.dataset.k = key;
          spark.innerHTML = sparkMarkup(sp.pts, sp.up);
        }
      }
      void now;
    }
    if (!state.lastQuoteAt) state.lastQuoteAt = now;
  }

  function sparkSvg(points, up) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 44 14');
    svg.setAttribute('width', '44');
    svg.setAttribute('height', '14');
    const poly = document.createElementNS(ns, 'polyline');
    poly.setAttribute('points', points);
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', up ? '#00e676' : '#ff3b5c');
    poly.setAttribute('stroke-width', '1');
    poly.setAttribute('stroke-linejoin', 'round');
    svg.append(poly);
    return svg;
  }

  /* --------------------------------------------------------------- chart */

  function buildTfBar() {
    clear(el.tfBar);
    const groups = [['1s', '5s', '15s'], ['1m', '3m', '5m', '15m', '30m', '1h'], ['4h', '1d', '1w', '1M']];
    groups.forEach((group, gi) => {
      if (gi > 0) el.tfBar.append(h('span', { class: 'sep' }));
      for (const tf of group) {
        const b = h('button', { class: 'tbtn' + (feed.tf === tf ? ' is-active' : ''), type: 'button', title: tf + ' candles' }, tf);
        b.dataset.tf = tf;
        b.addEventListener('click', () => {
          feed.setTimeframe(tf);
        });
        el.tfBar.append(b);
      }
    });
    void TF_LIST;
  }

  function updateTfBar() {
    for (const b of el.tfBar.querySelectorAll('button')) {
      b.classList.toggle('is-active', b.dataset.tf === feed.tf);
    }
  }

  function applyChartOptions() {
    chart.setOptions({
      type: state.chartType,
      log: state.logScale,
      volume: state.volume
    });
    prefs.set('chart.type', state.chartType);
    prefs.set('chart.log', state.logScale);
    prefs.set('chart.volume', state.volume);
    refreshToolbarState();
  }

  function applyChartIndicators(force) {
    const run = () => {
      const ids = Array.from(state.overlays);
      const osc = Array.from(state.oscillators).slice(0, 3);
      chart.setOverlays(ids);
      chart.setOscillators(osc);
    };
    if (force) run();
    else throttle('chart-ind', 1100, run);
  }

  function buildToolBar() {
    clear(el.toolBar);

    const seg = (label, items, current, onPick) => {
      const wrap = h('div', { class: 'seg', title: label });
      for (const it of items) {
        const b = h('button', {
          class: 'segbtn' + (current === it.id ? ' is-active' : ''),
          type: 'button',
          dataset: { grp: label, val: it.id },
          title: it.title || it.label
        }, it.label);
        b.addEventListener('click', () => onPick(it.id));
        wrap.append(b);
      }
      return wrap;
    };

    el.toolBar.append(
      h('span', { class: 'lbl', text: 'CHART' }),
      seg('type', [
        { id: 'candles', label: 'CNDL' },
        { id: 'line', label: 'LINE' },
        { id: 'area', label: 'AREA' },
        { id: 'ohlc', label: 'OHLC' },
        { id: 'ha', label: 'HA' }
      ], state.chartType, (id) => { state.chartType = id; applyChartOptions(); }),
      h('span', { class: 'sep' }),
      seg('scale', [
        { id: 'lin', label: 'LIN', title: 'Linear price scale' },
        { id: 'log', label: 'LOG', title: 'Logarithmic price scale' }
      ], state.logScale ? 'log' : 'lin', (id) => { state.logScale = id === 'log'; applyChartOptions(); }),
      h('span', { class: 'lbl', text: 'VOL' }),
      h('button', {
        class: 'tbtn' + (state.volume ? ' is-active' : ''),
        type: 'button',
        dataset: { act: 'volume' },
        onclick: () => { state.volume = !state.volume; applyChartOptions(); }
      }, 'VOL'),
      h('span', { class: 'sep' })
    );

    const overlays = [
      { id: 'ema21', label: 'EMA21' },
      { id: 'ema50', label: 'EMA50' },
      { id: 'sma20', label: 'SMA20' },
      { id: 'bb20', label: 'BB' },
      { id: 'vwap', label: 'VWAP' },
      { id: 'ichi', label: 'ICHI' }
    ];
    el.toolBar.append(h('span', { class: 'lbl', text: 'OVERLAY' }));
    for (const ov of overlays) {
      const b = h('button', {
        class: 'tbtn' + (state.overlays.has(ov.id) ? ' is-active' : ''),
        type: 'button',
        dataset: { ov: ov.id }
      }, ov.label);
      b.addEventListener('click', () => {
        if (state.overlays.has(ov.id)) state.overlays.delete(ov.id);
        else state.overlays.add(ov.id);
        prefs.set('chart.overlays', Array.from(state.overlays));
        applyChartIndicators(true);
        refreshToolbarState();
      });
      el.toolBar.append(b);
    }

    el.toolBar.append(h('span', { class: 'sep' }), h('span', { class: 'lbl', text: 'PANE' }));
    for (const osc of [
      { id: 'rsi', label: 'RSI' },
      { id: 'macd', label: 'MACD' },
      { id: 'stoch', label: 'STOCH' },
      { id: 'atr', label: 'ATR' },
      { id: 'obv', label: 'OBV' }
    ]) {
      const b = h('button', {
        class: 'tbtn' + (state.oscillators.has(osc.id) ? ' is-active' : ''),
        type: 'button',
        dataset: { osc: osc.id }
      }, osc.label);
      b.addEventListener('click', () => {
        if (state.oscillators.has(osc.id)) state.oscillators.delete(osc.id);
        else {
          if (state.oscillators.size >= 3) {
            toast('AT MOST 3 OSCILLATOR PANES', 'wa');
            return;
          }
          state.oscillators.add(osc.id);
        }
        prefs.set('chart.oscillators', Array.from(state.oscillators));
        applyChartIndicators(true);
        refreshToolbarState();
      });
      el.toolBar.append(b);
    }

    el.toolBar.append(h('span', { class: 'sep' }), h('span', { class: 'lbl', text: 'DRAW' }));
    for (const tool of DRAW_TOOLS) {
      const b = h('button', {
        class: 'tbtn', type: 'button', dataset: { tool: tool.id }, title: 'Drawing: ' + tool.label
      }, tool.label);
      b.addEventListener('click', () => {
        chart.setActiveTool(tool.id);
        refreshToolbarState();
      });
      el.toolBar.append(b);
    }
    el.toolBar.append(
      h('button', {
        class: 'tbtn tbtn--danger', type: 'button', dataset: { act: 'clear-drawings' },
        onclick: () => {
          chart.clearDrawings();
          toast('DRAWINGS CLEARED');
        }
      }, 'CLR'),
      h('span', { class: 'sep' }),
      h('button', {
        class: 'tbtn', type: 'button', dataset: { act: 'reset-view' },
        onclick: () => { chart.reset(); }
      }, 'RESET')
    );
    refreshToolbarState();
  }

  function refreshToolbarState() {
    for (const b of el.toolBar.querySelectorAll('[data-grp=type]')) {
      b.classList.toggle('is-active', b.dataset.val === state.chartType);
    }
    for (const b of el.toolBar.querySelectorAll('[data-grp=scale]')) {
      b.classList.toggle('is-active', b.dataset.val === (state.logScale ? 'log' : 'lin'));
    }
    const volBtn = el.toolBar.querySelector('[data-act=volume]');
    if (volBtn) volBtn.classList.toggle('is-active', state.volume);
    for (const b of el.toolBar.querySelectorAll('[data-ov]')) b.classList.toggle('is-active', state.overlays.has(b.dataset.ov));
    for (const b of el.toolBar.querySelectorAll('[data-osc]')) b.classList.toggle('is-active', state.oscillators.has(b.dataset.osc));
    for (const b of el.toolBar.querySelectorAll('[data-tool]')) b.classList.toggle('is-active', chart.activeTool === b.dataset.tool);
  }

  function updateChartHead() {
    const s = feed.activeSeries;
    el.chartTitle.textContent = disp(feed.focus) + ' · ' + feed.tf;
    if (!s) {
      el.chartMeta.textContent = 'LOADING SERIES';
      el.chartStatus.textContent = 'NO DATA';
      el.chartStatus.classList.remove('is-live');
      return;
    }
    const source = (s.source === 'binance' ? 'BINANCE' : s.source === 'bybit' ? 'BYBIT' : String(s.source).toUpperCase());
    const updated = s.updated ? fmt.ago(s.updated) : '—';
    const stale = s.updated ? nowMs() - s.updated > 20000 : true;
    const sub = !s.candles.length ? String(s.state).toUpperCase() : String(s.state).toUpperCase();
    el.chartMeta.textContent = 'SPOT · ' + source + ' · ' + sub + ' · ' + s.candles.length + ' BARS · ' + updated;
    el.chartStatus.textContent = !s.candles.length ? 'NO DATA' : stale ? 'STALE DATA — DO NOT TREAT AS LIVE' : '';
    el.chartStatus.classList.toggle('hidden', !el.chartStatus.textContent);
    el.chartStatus.classList.toggle('is-live', !stale && s.candles.length > 0);
  }

  function loadCurrentSeries() {
    const tf = feed.tf;
    feed.loadSeries(feed.focus, tf).then((s) => {
      chart.setData(s);
      applyChartIndicators(true);
      updateChartHead();
    }).catch((e) => {
      log('er', 'SERIES FAILED: ' + ((e && e.message) || e));
      chart.setData(null);
      updateChartHead();
    });
  }

  /* ---------------------------------------------------------------- intel */

  function renderIntel() {
    for (const b of el.intelTabs.querySelectorAll('.tab')) {
      b.classList.toggle('is-active', b.dataset.tab === state.intelTab);
    }
    switch (state.intelTab) {
      case 'stream': renderStream(); break;
      case 'scanner': renderScanner(); break;
      case 'flow': renderFlow(); break;
      case 'liq': renderLiq(); break;
      case 'deriv': renderDeriv(); break;
      case 'xven': renderXven(); break;
      case 'whale': renderWhale(el); break;
      case 'opt': renderOpt(el); break;
      case 'radar': renderRadar(el, newsBook); break;
      case 'cap': renderCap(el); break;
      case 'fund': renderFund(el, catalystBook); break;
      case 'mem': renderMem(el, pitGuard, memory, activeClock()); break;
      case 'regime': renderRegime(el, feed, regimeMatrix); break;
      case 'lab': renderLab(el, engines); break;
      case 'oracle': renderOracle(el, engines); break;
      case 'alpha': renderAlpha(el, engines); break;
      case 'agent': renderAgent(el, engines); break;
      case 'exec': renderExec(el, engines); break;
      case 'risk': renderRisk(el, engines); break;
      default: renderStream();
    }
  }

  function renderStream() {
    clear(el.intelBody);
    const list = state.streamItems;
    el.intelMeta.textContent = list.length ? list.length + ' EVENTS' : 'NO EVENTS YET';
    if (!list.length) {
      el.intelBody.append(h('div', { class: 'section-label' }, 'AWAITING REAL MARKET EVENTS'));
      return;
    }
    const feedBox = h('div', { class: 'feed' });
    for (const it of list.slice(0, 160)) {
      feedBox.append(h('div', { class: 'feed__item' },
        h('div', { class: 'feed__t', text: fmt.clock(it.t) }),
        h('div', { class: 'feed__tag ' + (it.cls || ''), text: it.tag }),
        h('div', { class: 'feed__msg', html: it.html || escapeHtml(it.text) })
      ));
    }
    el.intelBody.append(feedBox);
  }

  function renderScanner() {
    clear(el.intelBody);
    const rows = agents.scanner;
    el.intelMeta.textContent = rows.length ? rows.length + ' ANOMALIES' : 'SCANNER IDLE';
    el.intelBody.append(h('div', { class: 'section-label' }, 'DETERMINISTIC MARKET SCANNER · 1M AGGREGATES'));
    if (!rows.length) {
      el.intelBody.append(h('div', { class: 'section-label dim2' }, 'NOTHING QUALIFIES RIGHT NOW — NO SYNTHETIC FLAGS'));
      return;
    }
    const list = h('div', { class: 'slist' });
    for (const r of rows) {
      const row = h('div', { class: 'slist__row', dataset: { sym: r.symbol } },
        h('div', { class: 'slist__sym' }, disp(r.symbol), ' ',
          h('span', { class: r.pct >= 0 ? 'up' : 'dn' }, isNum(r.pct) ? fmt.pct(r.pct) : '—')),
        h('div', { class: 'dim mono', text: Math.round(r.score * 100) + '%' }),
        h('div', { class: 'slist__why', text: r.flags.join(' · ') })
      );
      row.addEventListener('click', () => { feed.setFocus(r.symbol); highlightFocus(); });
      list.append(row);
    }
    el.intelBody.append(list);
  }

  /*
  function canvasBox(w, hgt, draw) {
    const c = document.createElement('canvas');
    c.width = Math.round(w * (window.devicePixelRatio || 1));
    c.height = Math.round(hgt * (window.devicePixelRatio || 1));
    c.style.width = w + 'px';
    c.style.height = hgt + 'px';
    const ctx = c.getContext('2d');
    ctx.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
    draw(ctx, w, hgt);
    return h('div', { class: 'cvwrap' }, c);
  }

  function footprint(rows) {
    return canvasBox(318, 130, (ctx, w, hgt) => {
      ctx.fillStyle = '#04060a';
      ctx.fillRect(0, 0, w, hgt);
      if (!rows.length) return;
      const list = rows.slice(-26);
      const bh = Math.max(2, hgt / list.length);
      const max = list.reduce((m, r) => Math.max(m, r.buy, r.sell, 1e-9), 1);
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        const y = hgt - (i + 1) * bh;
        ctx.fillStyle = 'rgba(31,191,117,0.55)';
        ctx.fillRect(0, y + 0.5, (r.buy / max) * (w / 2 - 2), bh - 1);
        ctx.fillStyle = 'rgba(224,74,78,0.55)';
        ctx.fillRect(w / 2 + 2, y + 0.5, (r.sell / max) * (w / 2 - 2), bh - 1);
      }
    });
  }

  function cvdLine(rows) {
    let cvd = 0;
    const pts = rows.slice(-80).map((r) => { cvd += r.delta; return cvd; });
    return canvasBox(318, 54, (ctx, w, hgt) => {
      ctx.fillStyle = '#04060a';
      ctx.fillRect(0, 0, w, hgt);
      if (pts.length < 2) return;
      const lo = Math.min.apply(null, pts);
      const hi = Math.max.apply(null, pts);
      const span = hi - lo || 1;
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const x = (i / (pts.length - 1)) * w;
        const y = hgt - 3 - ((pts[i] - lo) / span) * (hgt - 6);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = pts[pts.length - 1] >= 0 ? '#00e676' : '#ff3b5c';
      ctx.stroke();
    });
  }

  function heatmap(cells) {
    return canvasBox(318, 92, (ctx, w, hgt) => {
      ctx.fillStyle = '#04060a';
      ctx.fillRect(0, 0, w, hgt);
      if (!cells.length) return;
      const cols = cells.slice(-60);
      const cw = Math.max(2, w / cols.length);
      const buckets = [];
      for (const c of cols) for (const cell of c.cells) if (buckets.indexOf(cell.bucket) < 0) buckets.push(cell.bucket);
      buckets.sort((a, b) => a - b);
      if (!buckets.length) return;
      const rh = hgt / buckets.length;
      const max = cols.reduce((m, c) => m + c.cells.reduce((s, x) => s + x.notional, 0), 0) / Math.max(1, buckets.length);
      for (let ci = 0; ci < cols.length; ci++) {
        for (const cell of cols[ci].cells) {
          const bi = buckets.indexOf(cell.bucket);
          const a = Math.min(0.85, cell.notional / Math.max(1, max));
          ctx.fillStyle = cell.side === 'bid' ? 'rgba(31,191,117,' + a + ')' : 'rgba(224,74,78,' + a + ')';
          ctx.fillRect(ci * cw, hgt - (bi + 1) * rh, Math.max(1, cw - 1), Math.max(1, rh - 1));
        }
      }
    });
  }

  function renderFlow() {
    clear(el.intelBody);
    const symbol = feed.focus;
    const out = engines.flow.ingest(symbol);
    el.intelMeta.textContent = disp(symbol) + ' · ORDER FLOW / FOOTPRINT';
    if (!out.available) {
      el.intelBody.append(h('div', { class: 'warnbox' }, 'NO TRADES RECEIVED — ORDER FLOW UNAVAILABLE'));
      return;
    }
    const cell = (k, v, cls) => h('div', { class: 'cell' },
      h('div', { class: 'cell__k', text: k }),
      h('div', { class: 'cell__v ' + (cls || ''), text: v })
    );
    const grid = h('div', { class: 'grid2' },
      cell('DELTA', fmt.group(out.delta, 3), out.delta >= 0 ? 'up' : 'dn'),
      cell('CVD', fmt.group(out.cvd, 3), out.cvd >= 0 ? 'up' : 'dn'),
      cell('POC', isNum(out.poc) ? fmt.price(out.poc) : '—'),
      cell('VALUE AREA', isNum(out.vah) ? fmt.price(out.val) + ' – ' + fmt.price(out.vah) : '—'),
      cell('VWAP', isNum(out.vwap) ? fmt.price(out.vwap) : '—'),
      cell('VWAP ±1σ', out.vwapBands ? fmt.price(out.vwapBands.p1[0]) + ' – ' + fmt.price(out.vwapBands.p1[1]) : '—'),
      cell('UNKNOWN-SIDE VOL', fmt.group(out.unknownQty, 3), out.unknownQty > 0 ? 'warn' : ''),
      cell('TAPE 10S', out.tape.trades + ' · ' + fmt.usd(out.tape.notional), ''),
      cell('STACKED IMBALANCE', out.stacked.confirmed ? out.stacked.items.length + ' CONFIRMED' : 'NONE ≥ 300%',
        out.stacked.confirmed ? 'up' : ''),
      cell('SESSION', out.session.mode + (out.session.resets ? ' · ' + out.session.resets + ' RESETS' : ''), '')
    );
    if (out.gapMs) {
      el.intelBody.append(h('div', { class: 'warnbox' }, 'PRINT GAP ' + fmt.dur(out.gapMs) + ' — CAUSE UNVERIFIED (NO TRADE OR FEED GAP)'));
    }
    el.intelBody.append(grid);
    el.intelBody.append(h('div', { class: 'section-label' }, 'FOOTPRINT · LAST ' + Math.min(26, out.rows.length) + ' PRICE BUCKETS · BID × ASK'));
    el.intelBody.append(footprint(out.rows));
    el.intelBody.append(h('div', { class: 'section-label' }, 'CVD · SESSION LINE'));
    el.intelBody.append(cvdLine(out.rows));
    const top = out.rows.slice(-10).reverse();
    el.intelBody.append(h('div', { class: 'ftbl' }, top.map((r) => h('div', { class: 'ftbl__row' },
      h('div', { class: 'mono', text: fmt.price(r.price) }),
      h('div', { class: 'up', text: fmt.group(r.buy, 3) }),
      h('div', { class: 'dn', text: fmt.group(r.sell, 3) }),
      h('div', { class: out.delta >= 0 ? 'up num' : 'dn num', text: fmt.group(r.delta, 3) })
    )));
    if (out.absorption.length) {
      el.intelBody.append(h('div', { class: 'section-label' }, 'ABSORPTION / EXHAUSTION CANDIDATES · HYPOTHESES'));
      const absorbs = out.absorption.slice(0, 5).map((a) => h('div', { class: 'slist__row' },
        h('div', { class: 'slist__sym' }, fmt.price(a.price)),
        h('div', { class: 'dim mono', text: 'delta ' + fmt.group(a.delta, 3) }),
        h('div', { class: 'slist__why' }, a.label + ' · PRICE PROGRESS ' + a.move.toFixed(3) + '%')
      ));
      el.intelBody.append(h('div', { class: 'slist' }, absorbs));
    }
    dedupeWarnings();
  }

  function renderLiq() {
    clear(el.intelBody);
    const symbol = feed.focus;
    const snap = engines.liquidity.snapshot(symbol);
    const liq = engines.liquidations.ingest(symbol);
    el.intelMeta.textContent = disp(symbol) + ' · L2 LIQUIDITY';
    if (!snap.available) {
      el.intelBody.append(h('div', { class: 'warnbox' }, 'LIQUIDITY UNAVAILABLE — ' + snap.reason));
    } else {
      const cell = (k, v, cls) => h('div', { class: 'cell' },
        h('div', { class: 'cell__k', text: k }),
        h('div', { class: 'cell__v ' + (cls || ''), text: v })
      );
      el.intelBody.append(h('div', { class: 'grid2' },
        cell('MID', fmt.price(snap.mid), ''),
        cell('MICROPRICE', isNum(snap.microprice) ? fmt.price(snap.microprice) : '—', isNum(snap.microprice) ? (snap.microprice >= snap.mid ? 'up' : 'dn') : ''),
        cell('SPREAD', isNum(snap.spreadBps) ? snap.spreadBps.toFixed(2) + 'bp' : '—'),
        cell('OBI', isNum(snap.obi) ? (snap.obi * 100).toFixed(1) + '%' : '—', isNum(snap.obi) ? (snap.obi >= 0 ? 'up' : 'dn') : ''),
        cell('BID DEPTH', fmt.usd(snap.bidDepth), 'up'),
        cell('ASK DEPTH', fmt.usd(snap.askDepth), 'dn'),
        cell('VENUE', String(snap.venue).toUpperCase(), ''),
        cell('FRESHNESS', isNum(snap.freshness_ms) ? fmt.dur(snap.freshness_ms) : '—', '')
      ));
      const bands = Object.keys(snap.bands).map((k) => {
        const b = snap.bands[k];
        return h('div', { class: 'kvnote' }, k + '  ' + (b.available === false ? 'UNAVAILABLE · ' + b.reason : 'bid ' + fmt.usd(b.bid) + ' · ask ' + fmt.usd(b.ask)));
      });
      el.intelBody.append(h('div', { class: 'section-label' }, 'DEPTH BANDS'), h('div', { class: 'book' }, bands));
      el.intelBody.append(h('div', { class: 'section-label' }, 'HEATMAP · TIME × PRICE · ' + snap.history + ' SNAPSHOTS'));
      el.intelBody.append(heatmap(engines.liquidity.historyFor(symbol)));
      el.intelBody.append(h('div', { class: 'section-label' }, 'DEPTH LADDER · BID / ASK (LAST SNAPSHOT)'));
      const box = h('div', { class: 'book' });
      const rows = Math.min(10, snap.levels.bids.length, snap.levels.asks.length);
      for (let i = 0; i < rows; i++) {
        const b = snap.levels.bids[i];
        const a = snap.levels.asks[i];
        box.append(h('div', { class: 'book__row' },
          h('div', { class: 'up', text: fmt.compact(b[1]) }),
          h('div', { class: 'mono', text: fmt.price(b[0]) + ' / ' + fmt.price(a[0]) }),
          h('div', { class: 'dn num', text: fmt.compact(a[1]) })
        ));
      }
      el.intelBody.append(box);
      el.intelBody.append(h('div', { class: 'section-label' }, 'WALL CANDIDATES · STATISTICAL OBSERVATION, NOT PROOF OF INTENT'));
      const wallRows = snap.wallCandidates.length
        ? snap.wallCandidates.map((w) => h('div', { class: 'slist__row' },
          h('div', { class: 'slist__sym' }, w.side.toUpperCase() + ' ' + fmt.price(w.price)),
          h('div', { class: 'dim mono', text: '×' + w.multiple.toFixed(1) + ' MEDIAN LEVEL' }),
          h('div', { class: 'slist__why' }, w.basis)
        ))
        : h('div', { class: 'section-label dim2' }, 'NO WALL CANDIDATE IN THIS SNAPSHOT');
      el.intelBody.append(h('div', { class: 'slist' }, wallRows));
    }
    el.intelBody.append(h('div', { class: 'section-label' }, 'LIQUIDATIONS · OBSERVED FORCED ORDERS ONLY'));
    el.intelBody.append(h('div', { class: 'grid3' },
      h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'EVENTS'), h('div', { class: 'cell__v' }, String(liq.observed.count))),
      h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'LONG NOTIONAL'), h('div', { class: 'cell__v up' }, fmt.usd(liq.observed.longNotional))),
      h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'SHORT NOTIONAL'), h('div', { class: 'cell__v dn' }, fmt.usd(liq.observed.shortNotional)))
    ));
    if (liq.observed.events.length) {
      const rowsOut = liq.observed.events.map((e) => h('div', { class: 'slist__row' },
        h('div', { class: 'slist__sym' }, fmt.clock(e.ts) + ' ' + e.side.toUpperCase() + ' ' + fmt.price(e.price)),
        h('div', { class: e.side === 'long' ? 'dn num' : 'up num', text: fmt.usd(e.notional) }),
        h('div', { class: 'slist__why' }, String(e.source).toUpperCase() + ' · ID ' + e.id_source)
      ));
      el.intelBody.append(h('div', { class: 'slist' }, rowsOut));
    } else {
      el.intelBody.append(h('div', { class: 'section-label dim2' }, 'NO OBSERVED LIQUIDATION FOR THIS PAIR'));
    }
    el.intelBody.append(h('div', { class: 'section-label' }, 'ESTIMATED CLUSTERS · LEVERAGE/MMR PROJECTION'));
    if (!liq.estimated) {
      el.intelBody.append(h('div', { class: 'warnbox' }, 'ESTIMATED CLUSTERS UNAVAILABLE — ' + liq.estimateReason));
    } else {
      el.intelBody.append(h('div', { class: 'kvnote' }, liq.estimated.method + ' · ' + liq.estimated.modelVersion + ' · ' + liq.estimated.subset + ' · CONFIDENCE ' + liq.estimated.confidence));
      const zones = liq.estimated.zones.map((z) => h('div', { class: 'slist__row' },
        h('div', { class: 'slist__sym' }, z.leverage + 'x · MMR ' + (z.mmr * 100).toFixed(2) + '%'),
        h('div', { class: 'dim mono', text: 'LONG ' + fmt.price(z.longLevel) + ' · SHORT ' + fmt.price(z.shortLevel) })
      ));
      el.intelBody.append(h('div', { class: 'slist' }, zones));
    }
    dedupeWarnings();
  }

  function renderDeriv() {
    clear(el.intelBody);
    const symbol = feed.focus;
    const out = engines.derivatives.ingest(symbol);
    el.intelMeta.textContent = disp(symbol) + ' · DERIVATIVES / POSITIONING';
    const cell = (k, v, cls) => h('div', { class: 'cell' },
      h('div', { class: 'cell__k', text: k }),
      h('div', { class: 'cell__v ' + (cls || ''), text: v })
    );
    el.intelBody.append(h('div', { class: 'grid2' },
      cell('FUNDING', isNum(out.funding.rate) ? (out.funding.rate * 100).toFixed(4) + '%' : 'UNAVAILABLE'),
      cell('ANNUALIZED', isNum(out.funding.annualized) ? out.funding.annualized.toFixed(2) + '%' : 'UNAVAILABLE'),
      cell('FUNDING INTERVAL', isNum(out.funding.intervalHours) ? out.funding.intervalHours + 'H' : 'UNKNOWN'),
      cell('PERP BASIS', isNum(out.basis.perpBps) ? out.basis.perpBps.toFixed(2) + 'bp' : 'UNAVAILABLE'),
      cell('OI', out.oi.available ? fmt.compact(out.oi.oi) + ' ' + out.oi.unit : 'UNAVAILABLE'),
      cell('OI NOTIONAL', isNum(out.oi.notionalUsd) ? fmt.usd(out.oi.notionalUsd) : 'UNAVAILABLE'),
      cell('CONTRACT CHANGE', out.oi.decomposition && isNum(out.oi.decomposition.contractChange) ? fmt.group(out.oi.decomposition.contractChange, 3) : '—'),
      cell('VALUATION CHANGE', out.oi.decomposition && isNum(out.oi.decomposition.valuationChange) ? fmt.usd(out.oi.decomposition.valuationChange) : '—')
    ));
    el.intelBody.append(h('div', { class: 'section-label' }, 'FUNDING BY VENUE · NORMALIZED ONLY WHERE THE INTERVAL IS KNOWN'));
    const fundRows = out.funding.venues.map((v) => h('div', { class: 'slist__row' },
      h('div', { class: 'slist__sym' }, String(v.venue_id).toUpperCase()),
      h('div', { class: 'mono', text: v.available ? (v.rate * 100).toFixed(4) + '% · ' + (isNum(v.annualized) ? v.annualized.toFixed(1) + '% APR' : 'APR N/A') : 'UNAVAILABLE' }),
      h('div', { class: 'slist__why' }, v.reason || (v.intervalHours + 'H INTERVAL'))
    ));
    el.intelBody.append(h('div', { class: 'slist' }, fundRows));
    el.intelBody.append(h('div', { class: 'section-label' }, 'INVERSE / DATED / POSITIONING'));
    el.intelBody.append(h('div', { class: 'warnbox' }, out.inverse.reason + ' · ' + out.datedFutures.reason + ' · ' + out.positioning.reason));
    el.intelBody.append(h('div', { class: 'section-label' }, 'TERM STRUCTURE'));
    el.intelBody.append(h('div', { class: 'kvnote' }, out.basis.reason));
    dedupeWarnings();
  }

  function renderXven() {
    clear(el.intelBody);
    const symbol = feed.focus;
    const q = engines.xven.quotes(symbol);
    el.intelMeta.textContent = disp(symbol) + ' · CROSS-VENUE';
    const cell = (k, v, cls) => h('div', { class: 'cell' },
      h('div', { class: 'cell__k', text: k }),
      h('div', { class: 'cell__v ' + (cls || ''), text: v })
    );
    const venueCells = q.rows.map((r) => cell(
      String(r.venue_id).toUpperCase(),
      r.available ? fmt.price(r.price) : 'UNAVAILABLE',
      r.available ? '' : 'dim'
    ));
    venueCells.push(cell('REFERENCE', isNum(q.reference) ? fmt.price(q.reference) : '—'));
    el.intelBody.append(h('div', { class: 'grid3' }, venueCells));
    el.intelBody.append(h('div', { class: 'kvnote' },
      'REFERENCE ' + (isNum(q.reference) ? fmt.price(q.reference) : '—') +
      ' · ' + q.method + (q.outlier ? ' · OUTLIER EXCLUDED: ' + String(q.outlier).toUpperCase() : '') +
      ' · FX UNAVAILABLE (NO USDT/USDC QUOTE)'));
    el.intelBody.append(h('div', { class: 'section-label' }, 'SPREAD HISTORY · BYBIT VS BINANCE'));
    const hist = engines.xven.spreadHistory(symbol);
    el.intelBody.append(canvasBox(318, 46, (ctx, w, hgt) => {
      ctx.fillStyle = '#04060a';
      ctx.fillRect(0, 0, w, hgt);
      if (hist.length < 2) return;
      const vals = hist.map((p) => p.bps);
      const lo = Math.min.apply(null, vals);
      const hi = Math.max.apply(null, vals);
      const span = hi - lo || 1;
      ctx.beginPath();
      for (let i = 0; i < vals.length; i++) {
        const x = (i / (vals.length - 1)) * w;
        const y = hgt - 3 - ((vals[i] - lo) / span) * (hgt - 6);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = '#00f0ff';
      ctx.stroke();
    }));
    el.intelBody.append(h('div', { class: 'section-label' }, 'SIZE-AWARE BOOK WALK · MICRO 5.50 USDT / 10K / 100K TIERS'));
    const sizeInput = h('input', { class: 'input', value: String(state.xvenSize), inputmode: 'decimal' });
    sizeInput.addEventListener('change', () => {
      const v = parseFloat(sizeInput.value);
      state.xvenSize = Number.isFinite(v) && v > 0 ? v : 5.5;
      renderXven();
    });
    const sideBtn = h('button', {
      class: 'segbtn ' + (state.xvenSide === 'buy' ? 'buy is-active' : ''),
      type: 'button'
    }, state.xvenSide === 'buy' ? 'BUY ASK-WALK' : 'SELL BID-WALK');
    sideBtn.addEventListener('click', () => {
      state.xvenSide = state.xvenSide === 'buy' ? 'sell' : 'buy';
      renderXven();
    });
    el.intelBody.append(h('div', { class: 'field__row' },
      h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'TARGET NOTIONAL (USDT)'), sizeInput),
      h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'SIDE'), sideBtn)
    ));
    const tiers = [['MICRO 5.50', 5.5], ['INST 10K', 10000], ['INST 100K', 100000]];
    el.intelBody.append(h('div', { class: 'field__row3' }, tiers.map((t) => {
      const b = h('button', { class: 'segbtn', type: 'button' }, t[0]);
      b.addEventListener('click', () => { state.xvenSize = t[1]; renderXven(); });
      return b;
    })));
    const feeInput = (venue) => {
      const node = h('input', {
        class: 'input',
        value: state.xvenFees[venue],
        placeholder: 'TAKER BPS',
        inputmode: 'decimal'
      });
      node.addEventListener('change', () => {
        const raw = node.value.trim();
        state.xvenFees[venue] = raw;
        const v = raw === '' ? null : parseFloat(raw);
        engines.xven.setFees(venue, Number.isFinite(v) && v >= 0 ? v : null);
        renderXven();
      });
      return node;
    };
    el.intelBody.append(h('div', { class: 'field__row' },
      h('div', { class: 'field' },
        h('div', { class: 'field__k' }, 'BINANCE TAKER FEE (BPS)'), feeInput('binance')),
      h('div', { class: 'field' },
        h('div', { class: 'field__k' }, 'BYBIT TAKER FEE (BPS)'), feeInput('bybit'))
    ));
    const ex = engines.xven.executable(symbol, state.xvenSide, state.xvenSize);
    const exRows = ex.venues.map((v) => h('div', { class: 'slist__row' },
      h('div', { class: 'slist__sym' }, String(v.venue_id).toUpperCase() + ' · ' + fmt.usd(state.xvenSize)),
      h('div', { class: 'mono', text: v.available
        ? 'FILLED ' + fmt.usd(v.filledNotional) + ' · SLIP ' + (isNum(v.slippageBps) ? v.slippageBps.toFixed(2) + 'bp' : '—') +
          ' · NET ' + (isNum(v.netExecutableBps) ? v.netExecutableBps.toFixed(2) + 'bp' : 'UNAVAILABLE')
        : 'UNAVAILABLE' }),
      h('div', { class: 'slist__why' }, v.reason || ('FEE ' + (isNum(v.feeBps) ? v.feeBps + 'bp ' + v.feeSource : 'UNKNOWN')))
    ));
    el.intelBody.append(h('div', { class: 'slist' }, exRows));
    el.intelBody.append(h('div', { class: 'kvnote' }, ex.note + ' · ' + ex.fx.reason));
    const ll = engines.xven.leadLag(symbol);
    el.intelBody.append(h('div', { class: 'section-label' }, 'LEAD-LAG · APPROXIMATE, NOT CAUSAL'));
    el.intelBody.append(h('div', { class: 'kvnote' }, ll.available
      ? 'BEST LAG ' + ll.lag + ' QUOTES · CORR ' + ll.corr.toFixed(2) + ' · ' + ll.samples + ' SAMPLES · ' + ll.note
      : 'UNAVAILABLE — ' + ll.reason));
    dedupeWarnings();
  }
  */

  function renderFlow() { waveFlow(el, feed, engines); }
  function renderLiq() { waveLiq(el, feed, engines); }
  function renderDeriv() { waveDeriv(el, feed, engines); }
  function renderXven() { waveXven(el, feed, engines, state); }

  /* the same warning must never be rendered twice in one panel */
  function dedupeWarnings() {
    const seen = new Set();
    for (const node of el.intelBody.querySelectorAll('.warnbox')) {
      const text = node.textContent;
      if (seen.has(text)) node.remove();
      else seen.add(text);
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* --------------------------------------------------------------- bottom */

  let handoverPromise = null;
  let handoverRequest = 0;

  function renderBottom() {
    for (const b of el.bottomTabs.querySelectorAll('.tab')) {
      b.classList.toggle('is-active', b.dataset.tab === state.bottomTab);
    }
    clear(el.bottomBody);
    switch (state.bottomTab) {
      case 'positions': renderPositions(); break;
      case 'orders': renderOrders(); break;
      case 'trades': renderTrades(); break;
      case 'portfolio': renderPortfolio(); break;
      case 'agents': renderAgents(); break;
      case 'logs': renderLogs(); break;
      case 'handover': renderHandover(); break;
      default: renderPositions();
    }
  }

  function appendHandoverInline(target, value) {
    const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
    let cursor = 0;
    let match;
    while ((match = pattern.exec(value))) {
      if (match.index > cursor) target.append(document.createTextNode(value.slice(cursor, match.index)));
      const token = match[0];
      if (token.charAt(0) === '`') target.append(h('code', { text: token.slice(1, -1) }));
      else target.append(h('strong', { text: token.slice(2, -2) }));
      cursor = pattern.lastIndex;
    }
    if (cursor < value.length) target.append(document.createTextNode(value.slice(cursor)));
  }

  function renderHandoverMarkdown(markdown, target) {
    let paragraph = [];
    let list = null;
    let listType = '';
    const flushParagraph = () => {
      if (!paragraph.length) return;
      const node = h('p');
      appendHandoverInline(node, paragraph.join(' '));
      target.append(node);
      paragraph = [];
    };
    const flushList = () => {
      if (!list) return;
      target.append(list);
      list = null;
      listType = '';
    };

    for (const line of markdown.split(/\r?\n/)) {
      const heading = /^(#{1,3})\s+(.+)$/.exec(line);
      const unordered = /^\s*[-*]\s+(.+)$/.exec(line);
      const ordered = /^\s*\d+\.\s+(.+)$/.exec(line);
      if (heading) {
        flushParagraph();
        flushList();
        const node = h('h' + heading[1].length);
        appendHandoverInline(node, heading[2]);
        target.append(node);
      } else if (unordered || ordered) {
        flushParagraph();
        const type = unordered ? 'ul' : 'ol';
        if (!list || listType !== type) {
          flushList();
          listType = type;
          list = h(type);
        }
        const item = h('li');
        appendHandoverInline(item, (unordered || ordered)[1]);
        list.append(item);
      } else if (!line.trim()) {
        flushParagraph();
        flushList();
      } else {
        flushList();
        paragraph.push(line.trim());
      }
    }
    flushParagraph();
    flushList();
  }

  function renderHandover() {
    const content = h('div', { class: 'handover__content' },
      h('div', { class: 'handover__loading', text: 'LOADING HANDOVER DOCUMENT…' })
    );
    el.bottomBody.append(h('section', { class: 'handover' },
      h('div', { class: 'handover__toolbar' },
        h('div', {},
          h('div', { class: 'handover__title', text: 'PROJECT HANDOVER' }),
          h('div', { class: 'handover__subtitle', text: 'READ-ONLY PROJECT STATUS, FINDINGS AND SAFETY GUARDRAILS' })
        ),
        h('span', { class: 'handover__badge', text: 'READ-ONLY' })
      ),
      content
    ));

    const request = ++handoverRequest;
    if (!handoverPromise) {
      handoverPromise = fetch(new URL('../../docs/REYBOT-Handover.md', import.meta.url), { cache: 'no-cache' })
        .then((response) => {
          if (!response.ok) throw new Error('HTTP ' + response.status);
          return response.text();
        });
    }
    handoverPromise.then((markdown) => {
      if (request !== handoverRequest || state.bottomTab !== 'handover') return;
      clear(content);
      renderHandoverMarkdown(markdown, content);
    }).catch((err) => {
      handoverPromise = null;
      if (request !== handoverRequest || state.bottomTab !== 'handover') return;
      clear(content);
      content.append(h('div', {
        class: 'handover__error',
        text: 'HANDOVER DOCUMENT UNAVAILABLE · ' + ((err && err.message) || 'UNKNOWN ERROR')
      }));
    });
  }

  function table(headers, rows, emptyText) {
    const t = h('table', { class: 'dtable' });
    const tr = h('tr');
    for (const hd of headers) tr.append(h('th', { class: hd.num ? 'num' : '' }, hd.label));
    t.append(h('thead', {}, tr));
    const tb = h('tbody');
    if (!rows.length) {
      tb.append(h('tr', {}, h('td', { class: 'empty', colspan: String(headers.length) }, emptyText || 'NO RECORDS')));
    } else {
      for (const r of rows) tb.append(r);
    }
    t.append(tb);
    return h('div', { class: 'tablewrap' }, t);
  }

  function renderPositions() {
    const rows = broker.positions.map((p) => {
      const dir = p.side === 'long' ? 1 : -1;
      const q = feed.quote(p.symbol);
      const fresh = !!(q && isNum(q.price) && q.price > 0 && !q.stale);
      const mark = fresh ? q.price : (isNum(p.mark) && p.mark > 0 ? p.mark : p.entry);
      const u = (mark - p.entry) * p.qty * dir;
      const cls = u >= 0 ? 'up' : 'dn';
      const closeBtn = h('button', {
        class: 'tbtn tbtn--danger', type: 'button', disabled: !fresh,
        title: fresh ? 'Close at the current fresh paper quote' : 'Manual close disabled until a fresh quote is available',
        onclick: () => {
          if (!fresh) return;
          if (!broker.closePosition(p, q.price, 'MANUAL CLOSE')) toast('CLOSE REJECTED — FRESH QUOTE REQUIRED', 'wa');
        }
      }, 'CLOSE');
      return h('tr', {},
        h('td', { class: 'sym', text: disp(p.symbol) }),
        h('td', { class: p.side === 'long' ? 'up' : 'dn', text: p.side.toUpperCase() }),
        h('td', { class: 'num', text: fmt.group(p.qty, 5) }),
        h('td', { class: 'num', text: fmt.price(p.entry) }),
        h('td', { class: 'num' + (fresh ? '' : ' dim'), title: fresh ? 'Fresh exchange quote' : 'Last saved mark; quote is stale or unavailable', text: fmt.price(mark) }),
        h('td', { class: 'num ' + cls, text: (u >= 0 ? '+' : '') + u.toFixed(2) }),
        h('td', { class: 'num ' + cls, text: fmt.pct(p.entry > 0 ? (u / (p.entry * p.qty)) * 100 : 0) }),
        h('td', { class: 'num dim', text: fmt.price(p.stop) }),
        h('td', { class: 'num dim', text: fmt.price(p.target) }),
        h('td', { class: 'dim', text: p.agent || '—' }),
        h('td', { class: 'dim', text: fmt.dur(nowMs() - p.openedAt) }),
        h('td', {}, closeBtn)
      );
    });
    el.bottomBody.append(table([
      { label: 'SYMBOL' }, { label: 'SIDE' }, { label: 'QTY', num: true }, { label: 'ENTRY', num: true },
      { label: 'MARK', num: true }, { label: 'uP&L', num: true }, { label: 'uP&L%', num: true },
      { label: 'STOP', num: true }, { label: 'TARGET', num: true }, { label: 'AGENT' }, { label: 'AGE' }, { label: '' }
    ], rows, broker.positions.length ? '' : 'NO OPEN POSITIONS — EXECUTION ENVIRONMENT IS PAPER'));
    renderServerPositions();
    renderMt5Book();
  }

  /* the MT5 guest's own book, read from /api/mt5/state; MT5 is the only host
     that can send a real order, so these rows carry no control */
  function renderMt5Book() {
    if (!mt5Guest || !mt5Guest.available) return;
    const book = mt5Guest.state || {};
    const acc = book.account || {};
    const positions = acc.positions || [];
    el.bottomBody.append(h('div', { class: 'section-label' },
      'MT5 · HFM CENT · ' + String(acc.server || book.symbol || '—') + ' · ' +
      (mt5Guest.live_armed ? 'ORDERS ARMED' : 'ORDERS UNARMED') + ' · ' +
      fmt.group(Number(acc.balance) || 0, 2) + ' USC BALANCE · ' +
      positions.length + ' OPEN · ' + (book.trades_today || 0) + ' TRADE(S)' +
      (book.last_error ? ' · ' + book.last_error : '')));
    const rows = positions.map((p) => {
      const profit = Number(p.profit) || 0;
      return h('tr', {},
        h('td', { class: 'dim mono', text: String(p.ticket) }),
        h('td', { class: 'sym', text: disp(p.symbol || book.symbol) }),
        h('td', { class: p.type === 'BUY' ? 'up' : 'dn', text: String(p.type) }),
        h('td', { class: 'num', text: (Number(p.volume) || 0).toFixed(2) }),
        h('td', { class: 'num', text: (Number(p.price_open) || 0).toFixed(2) }),
        h('td', { class: 'num dim', text: (Number(p.sl) || 0).toFixed(2) }),
        h('td', { class: 'num dim', text: (Number(p.tp) || 0).toFixed(2) }),
        h('td', { class: 'num ' + (profit >= 0 ? 'up' : 'dn'), text: (profit >= 0 ? '+' : '') + profit.toFixed(2) })
      );
    });
    el.bottomBody.append(table([
      { label: 'TICKET' }, { label: 'SYMBOL' }, { label: 'SIDE' }, { label: 'LOTS', num: true },
      { label: 'ENTRY', num: true }, { label: 'STOP', num: true }, { label: 'TARGET', num: true },
      { label: 'USC P&L', num: true }
    ], rows, positions.length ? '' : 'NO OPEN MT5 POSITION — THE SCALPER SENDS ONE AT MOST'));
  }

  /* the execution host's own book, read from /api/runtime/state; this page can
     never trade it, so the rows carry no close button */
  function renderServerPositions() {
    const book = engines && engines.serverBook ? engines.serverBook : null;
    if (!book) return;
    el.bottomBody.append(h('div', { class: 'section-label' },
      'EXECUTION HOST BOOK · ' + String(book.runtime || '—') + ' · ' +
      fmt.usd(Number(book.equity)) + ' USDT · ' + book.trades + ' TRADE(S) · ' +
      (Number(book.winrate) || 0).toFixed(1) + '% WIN · ' +
      (book.positions_open || 0) + ' OPEN'));
    const rows = (book.positions || []).map((p) => {
      const q = feed.quote(p.symbol);
      const fresh = !!(q && isNum(q.price) && q.price > 0 && !q.stale);
      const dir = p.side === 'long' ? 1 : -1;
      const mark = fresh ? q.price : Number(p.entry);
      const u = (mark - Number(p.entry)) * Number(p.qty) * dir;
      const cls = u >= 0 ? 'up' : 'dn';
      return h('tr', {},
        h('td', { class: 'sym', text: disp(p.symbol) }),
        h('td', { class: p.side === 'long' ? 'up' : 'dn', text: String(p.side).toUpperCase() }),
        h('td', { class: 'num', text: fmt.group(Number(p.qty), 6) }),
        h('td', { class: 'num', text: fmt.price(Number(p.entry)) }),
        h('td', { class: 'num' + (fresh ? '' : ' dim'), text: fmt.price(mark) }),
        h('td', { class: 'num ' + cls, text: (u >= 0 ? '+' : '') + u.toFixed(4) }),
        h('td', { class: 'num dim', text: fmt.price(Number(p.stop)) }),
        h('td', { class: 'num dim', text: fmt.price(Number(p.target)) }),
        h('td', { class: 'dim', text: String(p.phase || '—') }),
        h('td', { class: 'dim', text: fmt.dur(nowMs() - Number(p.opened_at)) })
      );
    });
    el.bottomBody.append(table([
      { label: 'SYMBOL' }, { label: 'SIDE' }, { label: 'QTY', num: true }, { label: 'ENTRY', num: true },
      { label: 'MARK', num: true }, { label: 'uP&L', num: true },
      { label: 'STOP', num: true }, { label: 'TARGET', num: true }, { label: 'PHASE' }, { label: 'AGE' }
    ], rows, (book.positions || []).length ? '' : 'NO OPEN POSITION ON THE EXECUTION HOST — IT IS EVALUATING EVERY CANDLE'));
  }

  function renderOrders() {
    const rows = broker.orders.slice(-40).reverse().map((o) => {
      const canCancel = o.status === 'working';
      const btn = canCancel ? h('button', {
        class: 'tbtn tbtn--danger', type: 'button',
        onclick: () => { broker.cancel(o.id); renderBottom(); }
      }, 'CANCEL') : null;
      return h('tr', {},
        h('td', { class: 'dim mono', text: o.id }),
        h('td', { class: 'sym', text: disp(o.symbol) }),
        h('td', { class: o.side === 'long' ? 'up' : 'dn', text: o.side.toUpperCase() }),
        h('td', { class: 'dim', text: o.type.toUpperCase() }),
        h('td', { class: 'num', text: fmt.group(o.qty, 5) }),
        h('td', { class: 'num', text: fmt.price(o.price) }),
        h('td', { class: o.status === 'filled' ? 'up' : o.status === 'cancelled' ? 'dim' : 'warn', text: o.status.toUpperCase() }),
        h('td', { class: 'dim', text: o.agent || '—' }),
        h('td', { class: 'num dim', text: fmt.ago(o.created) }),
        h('td', {}, btn)
      );
    });
    el.bottomBody.append(table([
      { label: 'ID' }, { label: 'SYMBOL' }, { label: 'SIDE' }, { label: 'TYPE' }, { label: 'QTY', num: true },
      { label: 'PRICE', num: true }, { label: 'STATUS' }, { label: 'AGENT' }, { label: 'AGE', num: true }, { label: '' }
    ], rows, 'NO ORDERS YET'));
  }

  function renderTrades() {
    const rows = broker.trades.slice(-60).reverse().map((t) => h('tr', {},
      h('td', { class: 'dim', text: fmt.clock(t.closedAt) }),
      h('td', { class: 'sym', text: disp(t.symbol) }),
      h('td', { class: t.side === 'long' ? 'up' : 'dn', text: t.side.toUpperCase() }),
      h('td', { class: 'num', text: fmt.group(t.qty, 5) }),
      h('td', { class: 'num', text: fmt.price(t.entry) }),
      h('td', { class: 'num', text: fmt.price(t.exit) }),
      h('td', { class: 'num ' + (t.pnl >= 0 ? 'up' : 'dn'), text: (t.pnl >= 0 ? '+' : '') + t.pnl.toFixed(2) }),
      h('td', { class: 'num ' + (t.pnl >= 0 ? 'up' : 'dn'), text: fmt.pct(t.pnlPct) }),
      h('td', { class: 'dim', text: t.reason || '' }),
      h('td', { class: 'dim', text: t.strategy || '' }),
      h('td', { class: 'num dim', text: fmt.dur(t.duration) })
    ));
    el.bottomBody.append(table([
      { label: 'CLOSED' }, { label: 'SYMBOL' }, { label: 'SIDE' }, { label: 'QTY', num: true },
      { label: 'ENTRY', num: true }, { label: 'EXIT', num: true }, { label: 'P&L', num: true },
      { label: 'P&L%', num: true }, { label: 'REASON' }, { label: 'STRATEGY' }, { label: 'DUR', num: true }
    ], rows, 'NO CLOSED TRADES YET'));
  }

  function metric(k, v, s, cls, title) {
    return h('div', { class: 'metric', title: title || null },
      h('div', { class: 'metric__k', text: k }),
      h('div', { class: 'metric__v ' + (cls || ''), text: v }),
      s ? h('div', { class: 'metric__s', text: s }) : null
    );
  }

  function renderPortfolio() {
    const p = broker.performance();
    const t = (x) => (isNum(x) ? fmt.usd(x) : '—');
    const grid = h('div', { class: 'metrics' },
      metric('EQUITY', '$' + p.equity.toFixed(2), p.env.toUpperCase()),
      metric('POLICY', 'MICRO-300K', 'axon-micro-300k-idr-v1 · $' + p.startEquity.toFixed(2) + ' START', '', POLICY.id),
      metric('REALIZED', (p.realized >= 0 ? '+' : '') + p.realized.toFixed(2), p.trades + ' CLOSED'),
      metric('UNREALIZED', (p.unrealized >= 0 ? '+' : '') + p.unrealized.toFixed(2), p.positions + ' OPEN'),
      metric('TOTAL P&L', (p.total >= 0 ? '+' : '') + p.total.toFixed(2), 'INCL. OPEN', p.total >= 0 ? 'up' : 'dn'),
      metric('WIN RATE', isNum(p.winRate) ? p.winRate.toFixed(0) + '%' : '—', p.wins + 'W / ' + p.losses + 'L'),
      metric('PROFIT FACTOR', isNum(p.profitFactor) ? p.profitFactor.toFixed(2) : '—', 'GROSS'),
      metric('EXPECTANCY', isNum(p.expectancy) ? '$' + p.expectancy.toFixed(2) : '—', 'PER TRADE'),
      metric('AVG WIN', isNum(p.avgWin) ? '$' + p.avgWin.toFixed(2) : '—'),
      metric('AVG LOSS', isNum(p.avgLoss) ? '$' + p.avgLoss.toFixed(2) : '—'),
      metric('MAX DD', isNum(p.maxDD) ? p.maxDD.toFixed(2) + '%' : '—', 'PEAK-TO-TROUGH · ' + POLICY.loss.maxDrawdownPct.toFixed(0) + '% LIMIT'),
      metric('RISK / TRADE', '$' + POLICY.loss.maxRiskPerTrade.toFixed(2), 'POLICY MAX'),
      metric('DAILY LOSS', '$' + Math.max(0, p.dayStart - p.equity).toFixed(2),
        'MAX $' + POLICY.loss.maxDailyLoss.toFixed(2)),
      metric('TRADES TODAY', p.tradesToday + ' / ' + p.maxTradesPerDay, 'POLICY MAX'),
      metric('COOLDOWN', p.cooldownRemaining > 0 ? fmt.dur(p.cooldownRemaining) : 'CLEAR', 'AFTER A LOSS'),
      metric('SHARPE', isNum(p.sharpe) ? p.sharpe.toFixed(2) : '—', 'PER SAMPLE · ' + p.samples),
      metric('SORTINO', isNum(p.sortino) ? p.sortino.toFixed(2) : '—', 'PER SAMPLE · DOWNSIDE'),
      metric('EXPOSURE', t(p.exposure), p.positions + ' POSITIONS · ' + p.workingOrders + ' WORKING'),
      metric('DAY START', '$' + p.dayStart.toFixed(2), 'DAILY LOSS RESET')
    );

    const wrap = h('div', {});
    wrap.append(grid);

    if (p.curve.length > 2) {
      const first = p.curve[0].v;
      const last = p.curve[p.curve.length - 1].v;
      const min = Math.min.apply(null, p.curve.map((s) => s.v));
      const max = Math.max.apply(null, p.curve.map((s) => s.v));
      const span = max - min || 1;
      const pts = p.curve.map((s, i) => {
        const x = (i / (p.curve.length - 1)) * 300;
        const y = 58 - ((s.v - min) / span) * 54;
        return x.toFixed(1) + ',' + y.toFixed(1);
      }).join(' ');
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 300 60');
      svg.setAttribute('width', '100%');
      svg.setAttribute('height', '60');
      const poly = document.createElementNS(ns, 'polyline');
      poly.setAttribute('points', pts);
      poly.setAttribute('fill', 'none');
      poly.setAttribute('stroke', last >= first ? '#00e676' : '#ff3b5c');
      poly.setAttribute('stroke-width', '1');
      svg.append(poly);
      wrap.append(h('div', { class: 'section-label' }, 'EQUITY CURVE · PAPER · ' + p.samples + ' SAMPLES'),
        h('div', { style: { padding: '4px 8px', background: '#080d16' } }, svg));
    } else {
      wrap.append(h('div', { class: 'section-label dim2' }, 'EQUITY CURVE AWAITS AT LEAST TWO SAMPLES'));
    }

    wrap.append(h('div', { class: 'section-label' }, 'ATTRIBUTION · CLOSED PAPER TRADES ONLY'));
    if (!p.byAgent.length) {
      wrap.append(h('div', { class: 'section-label dim2' }, 'NO CLOSED TRADES TO ATTRIBUTE'));
    } else {
      const maxAbs = Math.max.apply(null, p.byAgent.concat(p.bySymbol, p.byStrategy).map((x) => Math.abs(x.pnl))) || 1;
      const attrib = h('div', { class: 'attrib' });
      const section = (title, list) => {
        attrib.append(h('div', { class: 'section-label', text: title }));
        for (const a of list) {
          const w = Math.round((Math.abs(a.pnl) / maxAbs) * 100);
          attrib.append(h('div', { class: 'attrib__row' },
            h('div', { class: 'attrib__k', text: a.key }),
            h('div', { class: 'attrib__bar' }, h('i', { class: a.pnl >= 0 ? 'up' : 'dn', style: { width: w + '%' } })),
            h('div', { class: 'attrib__v', text: (a.pnl >= 0 ? '+' : '') + a.pnl.toFixed(2) }),
            h('div', { class: 'attrib__p', text: a.n + 'X' })
          ));
        }
      };
      section('BY AGENT', p.byAgent.slice(0, 9));
      section('BY SYMBOL', p.bySymbol.slice(0, 9));
      section('BY STRATEGY', p.byStrategy.slice(0, 9));
      wrap.append(attrib);
    }
    el.bottomBody.append(wrap);
  }

  function renderAgents() {
    const grid = h('div', { class: 'agents-grid' });
    for (const a of agents.agents) {
      const st = a.status.toUpperCase();
      const cls = a.status === 'active' || a.status === 'running' ? 'is-active'
        : a.status === 'blocked' ? 'is-blocked'
        : a.status === 'error' ? 'is-error' : 'is-idle';
      const card = h('div', { class: 'agentcard ' + cls },
        h('div', { class: 'agentcard__top' },
          h('div', { class: 'agentcard__id', text: a.id }),
          h('div', { class: 'agentcard__st ' + cls, text: st })
        ),
        h('div', { class: 'agentcard__name', text: a.name }),
        h('div', { class: 'agentcard__obs', text: a.observations.length ? a.observations[0] : (a.note || a.desc) }),
        h('div', { class: 'agentcard__foot' },
          h('div', {}, 'RUNS ' + a.runs),
          h('div', {}, a.lastRunAt ? fmt.ago(a.lastRunAt) : 'NEVER'),
          h('div', {}, isNum(a.confidence) ? Math.round(a.confidence * 100) + '%' : '—'),
          h('div', {}, isNum(a.latency) ? a.latency.toFixed(0) + 'ms' : '—')
        )
      );
      card.addEventListener('click', () => openAgent(a));
      grid.append(card);
    }
    el.bottomBody.append(grid);
  }

  function openAgent(a) {
    const rows = [];
    const section = (title, lines) => {
      if (!lines.length) return;
      rows.push(h('div', { class: 'section-label', text: title }));
      for (const line of lines) rows.push(h('div', { class: 'kvnote', text: line }));
    };
    section('OBSERVATIONS', a.observations);
    section('METRICS', a.metrics.map((m) => m.k + '  ' + m.v));
    section('SIGNALS', a.signals.map((s) => (s.side === 'long' ? 'LONG' : 'SHORT') + ' ' + disp(s.symbol) +
      ' · ' + Math.round(s.confidence * 100) + '% · ' + s.thesis + ' · INVALIDATION ' + fmt.price(s.invalidation)));
    section('ERRORS', a.errors.slice(-8));
    const foot = h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'CLOSE');
    openModal(a.id + ' · ' + a.name, h('div', {},
      h('div', { class: 'kvnote' }, a.desc),
      h('div', { class: 'kvnote' }, 'STATUS ' + a.status.toUpperCase() + ' · RUNS ' + a.runs +
        ' · LAST RUN ' + (a.lastRunAt ? fmt.ago(a.lastRunAt) : 'NEVER') +
        ' · LATENCY ' + (isNum(a.latency) ? a.latency.toFixed(0) + 'ms' : '—') +
        ' · CADENCE ' + fmt.dur(a.cadence)),
      a.note ? h('div', { class: 'warnbox' }, a.note) : null,
      rows.length ? rows : h('div', { class: 'section-label dim2' }, 'NO OUTPUT YET')
    ), foot);
  }

  function renderLogs() {
    const items = state.logs.slice(-220).reverse();
    el.bottomBody.append(h('div', { class: 'loglist' },
      items.length ? items.map((l) => h('div', { class: 'loglist__row' },
        h('div', { class: 'loglist__t', text: fmt.clock(l.t) }),
        h('div', { class: 'loglist__lvl ' + (l.level || 'sys'), text: (l.level || 'sys').toUpperCase() }),
        h('div', {}, l.text)
      )) : h('div', { class: 'section-label dim2' }, 'NO SYSTEM EVENTS YET')
    ));
  }

  /* ---------------------------------------------------------- status bar */

  /* the server's own Telegram poller and Gemini slots, read from this origin;
     a host that does not run the server simply leaves the two chips at — */
  let serverStatus = null;
  let serverBook = null;
  const pollServerHealth = () => {
    fetch(new URL('../../api/healthz', import.meta.url), { cache: 'no-store' })
      .then((r) => r.json().catch(() => null))
      .then((j) => {
        const next = j && typeof j === 'object' ? j : null;
        const was = serverStatus && serverStatus.telegram ? serverStatus.telegram.running : false;
        serverStatus = next;
        if (!next || was !== !!(next.telegram && next.telegram.running)) renderStatus();
      })
      .catch(() => { serverStatus = null; });
  };
  /* the execution host's own paper book, so this page shows the real balance
     instead of a second, local book of its own */
  const pollServerBook = () => {
    fetch(new URL('../../api/runtime/state', import.meta.url), { cache: 'no-store' })
      .then((r) => r.json().catch(() => null))
      .then((j) => {
        const next = j && typeof j === 'object' && j.policy_id ? j : null;
        const changed = !serverBook || !next ||
          serverBook.equity !== next.equity || serverBook.trades !== next.trades ||
          (serverBook.positions_open || 0) !== (next.positions_open || 0);
        serverBook = next;
        if (engines) engines.serverBook = serverBook;
        renderBalance();
        if (changed) {
          renderStatus();
          if (state.bottomTab === 'positions' || state.bottomTab === 'portfolio') renderBottom();
        }
      })
      .catch(() => { serverBook = null; });
  };
  const serverTimer = setInterval(() => { pollServerHealth(); pollServerBook(); }, 30000);
  const bookTimer = setInterval(pollServerBook, 10000);
  pollServerHealth();
  pollServerBook();

  /* the MT5 guest's account, read from /api/mt5/state: it is the only host that
     can hold a real position, so this page only shows it */
  let mt5Guest = null;
  const pollMt5Book = () => {
    fetch(new URL('../../api/mt5/state', import.meta.url), { cache: 'no-store' })
      .then((r) => r.json().catch(() => null))
      .then((j) => {
        const next = j && typeof j === 'object' ? j : null;
        const stamp = (v) => JSON.stringify(v && v.state) + String(v && v.available) + String(v && v.live_armed);
        const changed = stamp(mt5Guest) !== stamp(next);
        mt5Guest = next;
        renderBalance();
        if (changed) {
          renderStatus();
          if (state.bottomTab === 'positions' || state.bottomTab === 'portfolio') renderBottom();
        }
      })
      .catch(() => { mt5Guest = null; });
  };
  const mt5Timer = setInterval(pollMt5Book, 10000);
  pollMt5Book();

  /* the large balance readout in the top bar, from the execution host's book */
  function renderBalance() {
    const value = $('#balanceValue');
    const sub = $('#balanceSub');
    const box = $('#balancePanel');
    if (!value || !sub || !box) return;
    const book = serverBook;
    if (!book) {
      value.textContent = '—';
      value.className = 'balance__v';
      sub.textContent = 'WAITING FOR SERVER BOOK';
      box.classList.remove('is-up', 'is-dn');
      return;
    }
    if (mt5Guest && mt5Guest.available) {
      const book = mt5Guest.state || {};
      const acc = book.account || {};
      const balance = Number(acc.balance) || 0;
      const equity = Number(acc.equity) || balance;
      const diff = equity - balance;
      value.textContent = fmt.group(balance, 2) + ' USC';
      value.className = 'balance__v ' + (diff > 0 ? 'up' : diff < 0 ? 'dn' : '');
      box.classList.toggle('is-up', diff > 0);
      box.classList.toggle('is-dn', diff < 0);
      sub.textContent = (mt5Guest.live_armed ? 'ARMED' : 'UNARMED') + ' · ' +
        String(acc.server || 'MT5 HFM CENT') + ' · ' + (book.trades_today || 0) + 'T · ' +
        (acc.positions || []).length + 'P · ' + Number(equity).toFixed(2) + ' EQUITY USC' +
        (book.last_error ? ' · ' + book.last_error : '');
      return;
    }
    const equity = Number(book.equity);
    const start = Number(book.day_start) || equity;
    const diff = equity - start;
    const pct = start > 0 ? (diff / start) * 100 : 0;
    value.textContent = fmt.usd(equity);
    value.className = 'balance__v ' + (diff > 0 ? 'up' : diff < 0 ? 'dn' : '');
    box.classList.toggle('is-up', diff > 0);
    box.classList.toggle('is-dn', diff < 0);
    sub.textContent = (diff >= 0 ? '+' : '') + diff.toFixed(4) + ' USDT (' +
      (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%) · ' + book.trades + 'T · ' +
      (book.positions_open || 0) + 'P · ' + String(book.runtime || '—') +
      ' · ' + (Number(book.winrate) || 0).toFixed(0) + '% WIN';
  }

  function renderStatus() {
    const health = feed.health();
    const stats = feed.stats();
    const coverage = feed.coverage();
    const cat = coverage.venues[1];
    const catText = cat.catalog === 'ready'
      ? cat.supported + '/' + cat.universe + (cat.unsupported.length ? ' · ' + cat.unsupported.length + ' UNLISTED' : '')
      : String(cat.catalog).toUpperCase();
    const lastErr = feed.errors.length ? feed.errors[feed.errors.length - 1] : null;
    const p = broker.performance();
    const auto = agents.auto ? 'ON' : 'OFF';
    const routerStatus = router ? router.status() : null;
    const liveMode = health.sources.some((s) =>
      (s.id === 'binance' || s.id === 'bybit') && s.state === 'open');
    const mode = liveMode ? 'LIVE_READONLY' : 'FIXTURE';
    if (el.modeBadge) {
      el.modeBadge.textContent = 'REYBOT // ' + mode + ' • PAPER [' +
        POLICY.initialEquity.toFixed(2) + ' USDT]';
      el.modeBadge.classList.toggle('is-live', mode === 'LIVE_READONLY');
    }
    const dot = (ok) => h('span', { class: 'dot ' + (ok ? 'ok' : 'wa') });
    const parts = [
      h('span', { class: 'sb' }, h('b', {}, 'REYBOT'), 'v1.0'),
      h('span', { class: 'sb env' }, 'PAPER'),
      h('span', { class: 'sb' }, dot(health.sources[0].state === 'open'), 'BINANCE ' + health.sources[0].text),
      h('span', { class: 'sb' }, dot(health.sources[1].state === 'open'), 'BYBIT ' + health.sources[1].text),
      h('span', { class: 'sb' }, dot(health.sources[2].state === 'open'), 'CG ' + health.sources[2].text),
      h('span', {
        class: 'sb',
        title: cat.error
          ? cat.error
          : 'Bybit spot instrument catalog: ' + catText + (cat.unsupported.length ? ' · ' + cat.unsupported.join(', ') : '')
      }, dot(cat.catalog === 'ready' && !cat.unsupported.length), 'BYBIT CAT ' + catText),
      h('span', { class: 'sb' }, dot(isNum(health.latency) && health.latency < 5000), 'LAT ' + (isNum(health.latency) ? fmt.dur(health.latency) : '—')),
      h('span', {
        class: 'sb',
        title: 'the original nine-agent grid (AGENTS tab); the Wave F 14-role network is the AGENT tab'
      }, 'AGENTS ' + agents.agents.filter((a) => a.status === 'active' || a.status === 'running').length + '/' + agents.agents.length),
      h('span', {
        class: 'sb',
        title: 'Wave F roles that have run since boot; all 14 roles are listed in the AGENT tab'
      }, 'ROLES ' + engines.orchestrator.status().roles.filter((r) => r.runs > 0).length + '/' +
        engines.orchestrator.status().roles.length),
      h('span', {
        class: 'sb',
        title: router
          ? 'Gemini free-tier router · ' + routerStatus.model + ' · ' + routerStatus.keys_present + '/' +
            routerStatus.slots.length + ' KEY SLOT(S) · ' + (routerStatus.router_policy_id || 'NO ROUTING DOCUMENT') +
            ' · roles ' + (routerStatus.roles.join(', ') || 'NONE') +
            ' · every other role stays DETERMINISTIC_ONLY'
          : 'model router not mounted — every role is deterministic only'
      }, dot(!!routerStatus && routerStatus.ready), routerStatus ? routerStatus.label : 'GEMINI_KEYS_EMPTY'),
      h('span', { class: 'sb' }, 'AUTO ' + auto),
      h('span', {
        class: 'sb',
        title: lastErr
          ? lastErr.source + ': ' + lastErr.message + ' · last seen ' + fmt.clock(lastErr.ts)
          : 'no source errors recorded'
      }, dot(health.errors === 0), 'ERR ' + health.errors),
      h('span', {
        class: 'sb',
        title: serverBook
          ? 'execution host book · ' + serverBook.runtime + ' · ' + serverBook.policy_id +
            ' · day start ' + Number(serverBook.day_start).toFixed(2) + ' USDT'
          : 'no /api/runtime/state on this host'
      }, dot(!!serverBook && serverBook.runtime === 'ACTIVE'),
        'SRV ' + (serverBook
          ? fmt.usd(Number(serverBook.equity)) + ' · ' + serverBook.trades + 'T · ' +
            (serverBook.positions_open || 0) + 'P'
          : '—')),
      h('span', {
        class: 'sb',
        title: mt5Guest && mt5Guest.available
          ? 'MT5 HFM cent account · ' +
            String(((mt5Guest.state || {}).account || {}).server || 'no server') + ' · ' +
            (mt5Guest.live_armed ? 'orders armed' : 'orders unarmed') +
            ' · day start ' +
            Number(((mt5Guest.state || {}).day_start_equity) || 0).toFixed(2) + ' USC'
          : 'no /api/mt5/state on this host'
      }, dot(!!(mt5Guest && mt5Guest.available)),
        'MT5 ' + (mt5Guest && mt5Guest.available
          ? fmt.group(Number(((mt5Guest.state || {}).account || {}).balance) || 0, 2) + ' USC · ' +
            (((mt5Guest.state || {}).account || {}).positions || []).length + 'P'
          : '—')),
      h('span', {
        class: 'sb',
        title: serverStatus
          ? 'server Telegram poller · ' +
            (serverStatus.telegram ? serverStatus.telegram.sent + ' SENT' : 'NO TELEGRAM STATUS')
          : 'no /api/healthz on this host'
      }, dot(!!(serverStatus && serverStatus.telegram && serverStatus.telegram.running)),
        'TG ' + (serverStatus && serverStatus.telegram
          ? (serverStatus.telegram.configured ? (serverStatus.telegram.running ? 'ON' : 'OFF') : 'NOT SET')
          : '—'),
        ' · GEM ' + (serverStatus && serverStatus.gemini
          ? (Number(serverStatus.gemini.keys_present) > 0
            ? serverStatus.gemini.keys_present + '/4'
            : 'DET')
          : '—')),
      h('span', { class: 'sb' }, 'TRADES ' + p.trades + ' · WIN ' + (isNum(p.winRate) ? p.winRate.toFixed(0) + '%' : '—')),
      h('span', {
        class: 'sb',
        title: 'local browser paper book, kept for the ticket preview; the execution host book is the SRV chip and the large equity readout'
      }, 'LOCAL ' + fmt.usd(broker.equity())),
      h('span', {
        class: 'sb',
        title: broker.policyId + ' · PAPER_ONLY · LIVE EXECUTION DISABLED'
      }, 'POLICY ' + broker.policyId),
      h('span', { class: 'sb dim2' }, 'LIVE EXECUTION DISABLED')
    ];
    if (broker.kill) parts.splice(2, 0, h('span', { class: 'sb', style: { color: '#ff3b5c' } }, 'KILL SWITCH ENGAGED'));
    clear(el.statusBar);
    for (const part of parts) if (part) el.statusBar.append(part);
    void stats;
  }

  /* -------------------------------------------------------- order ticket */

  function openOrderTicket() {
    const symSel = h('select', { class: 'input' });
    for (const u of UNIVERSE) {
      if (!policyAllows(u.id)) continue;
      symSel.append(h('option', { value: u.id, selected: u.id === feed.focus ? 'selected' : null }, disp(u.id) + ' · SPOT'));
    }

    const sideLong = h('button', { class: 'segbtn buy is-active', type: 'button' }, 'LONG');
    const sideShort = h('button', { class: 'segbtn sell', type: 'button' }, 'SHORT');
    let side = 'long';
    sideLong.addEventListener('click', () => { side = 'long'; sideLong.classList.add('is-active'); sideShort.classList.remove('is-active'); preview(); });
    sideShort.addEventListener('click', () => { side = 'short'; sideShort.classList.add('is-active'); sideLong.classList.remove('is-active'); preview(); });

    let type = 'market';
    const typeMarket = h('button', { class: 'segbtn is-active', type: 'button' }, 'MARKET');
    const typeLimit = h('button', { class: 'segbtn', type: 'button' }, 'LIMIT');
    typeMarket.addEventListener('click', () => { type = 'market'; typeMarket.classList.add('is-active'); typeLimit.classList.remove('is-active'); preview(); });
    typeLimit.addEventListener('click', () => { type = 'limit'; typeLimit.classList.add('is-active'); typeMarket.classList.remove('is-active'); preview(); });

    const qtyInput = h('input', { class: 'input', placeholder: 'BLANK = RISK SIZED', inputmode: 'decimal' });
    const priceInput = h('input', { class: 'input', placeholder: 'MARKET', inputmode: 'decimal' });
    const stopInput = h('input', { class: 'input', placeholder: 'AUTO (ATR BASED)', inputmode: 'decimal' });
    const targetInput = h('input', { class: 'input', placeholder: 'OPTIONAL', inputmode: 'decimal' });
    const strategyInput = h('input', { class: 'input', placeholder: 'DISCRETIONARY' });

    const checksBox = h('div', { class: 'checks' });
    const verdictBox = h('div', { class: 'kvnote' });

    function currentIntent() {
      const symbol = symSel.value;
      const numOf = (node) => {
        const v = parseFloat(node.value);
        return Number.isFinite(v) ? v : undefined;
      };
      return {
        symbol,
        side,
        type,
        qty: numOf(qtyInput),
        price: numOf(priceInput),
        stop: numOf(stopInput),
        target: numOf(targetInput),
        strategy: (strategyInput.value || 'DISCRETIONARY').toUpperCase(),
        agent: 'MANUAL',
        confidence: 1,
        rationale: 'Manual paper order entered from the execution ticket.',
        evidence: ['manual ticket']
      };
    }

    function preview() {
      const intent = currentIntent();
      const verdict = risk.evaluate(intent, broker);
      clear(checksBox);
      for (const c of verdict.checks) {
        checksBox.append(h('div', { class: 'checks__row' },
          h('span', { class: c.ok ? 'checks__ok' : 'checks__no' }, c.ok ? 'OK' : 'NO'),
          h('span', { text: c.name }),
          h('span', { class: 'checks__d', text: c.detail })
        ));
      }
      verdictBox.textContent = verdict.ok
        ? 'SIZE ' + verdict.qty.toFixed(6) + ' · NOTIONAL $' + verdict.notional.toFixed(2) +
          ' · ENTRY ' + fmt.price(verdict.entry) + ' · STOP ' + fmt.price(verdict.stop) +
          ' · EST EDGE ' + (isNum(verdict.netEdgeBps) ? verdict.netEdgeBps.toFixed(0) + 'bp' : '—')
        : 'BLOCKED: ' + verdict.reasons.join(' · ');
      verdictBox.className = verdict.ok ? 'kvnote' : 'errbox';
    }

    for (const node of [qtyInput, priceInput, stopInput, targetInput, strategyInput, symSel]) {
      node.addEventListener('input', () => throttle('ticket', 180, preview));
      node.addEventListener('change', preview);
    }
    preview();

    const submitBtn = h('button', { class: 'btn btn--acc', type: 'button' }, 'SUBMIT PAPER ORDER');
    submitBtn.addEventListener('click', () => {
      const res = broker.submit(currentIntent());
      if (!res.ok) {
        toast('REJECTED — ' + res.reason, 'er');
        preview();
        return;
      }
      toast('PAPER ORDER ACCEPTED · ' + (res.order ? res.order.id : ''), 'ok');
      closeModal();
      if (state.bottomTab !== 'positions') { state.bottomTab = 'positions'; }
      renderBottom();
    });

    openModal('NEW PAPER ORDER', h('div', {},
      h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'SYMBOL'), symSel,
        h('div', { class: 'kvnote' },
          'POLICY ' + POLICY.id + ' · NOTIONAL $' + POLICY.sizing.minNotional.toFixed(2) + '–$' +
          POLICY.sizing.maxNotional.toFixed(2) + ' · MAX RISK $' + POLICY.loss.maxRiskPerTrade.toFixed(2) +
          '/TRADE · MAX SPREAD ' + POLICY.gates.maxSpreadBps.toFixed(0) + 'bp · MIN NET EDGE ' +
          POLICY.gates.minNetEdgeBps.toFixed(0) + 'bp')),
      h('div', { class: 'field__row' },
        h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'SIDE'), h('div', { class: 'seg' }, sideLong, sideShort)),
        h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'TYPE'), h('div', { class: 'seg' }, typeMarket, typeLimit))
      ),
      h('div', { class: 'field__row3' },
        h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'QUANTITY'), qtyInput),
        h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'LIMIT PRICE'), priceInput),
        h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'STRATEGY'), strategyInput)
      ),
      h('div', { class: 'field__row' },
        h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'STOP'), stopInput),
        h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'TARGET'), targetInput)
      ),
      h('div', { class: 'section-label' }, 'INDEPENDENT RISK CHECKS'),
      checksBox,
      verdictBox,
      h('div', { class: 'warnbox' }, 'PAPER ENVIRONMENT. LIVE EXECUTION IS NOT ENABLED: NO AUTHORISED EXCHANGE CREDENTIALS EXIST IN THIS TERMINAL.')
    ), h('div', {},
      h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'CANCEL'),
      submitBtn
    ));
  }

  /* ------------------------------------------------------------- backtest */

  function openBacktest() {
    if (backtest.running) { toast('BACKTEST ALREADY RUNNING', 'wa'); return; }
    const symSel = h('select', { class: 'input' });
    for (const u of UNIVERSE) symSel.append(h('option', { value: u.id }, disp(u.id)));
    symSel.value = feed.focus;
    const tfSel = h('select', { class: 'input' });
    for (const tf of ['15m', '1h', '4h', '1d']) tfSel.append(h('option', { value: tf, selected: tf === '1h' ? 'selected' : null }, tf.toUpperCase()));

    const out = h('div', { class: 'kvnote' }, 'RUNS ON REAL EXCHANGE KLINES WITH FEES AND SLIPPAGE MODELLED.');
    const runBtn = h('button', { class: 'btn btn--acc', type: 'button' }, 'RUN BACKTEST');
    runBtn.addEventListener('click', async () => {
      runBtn.disabled = true;
      runBtn.textContent = 'RUNNING…';
      out.textContent = 'FETCHING REAL HISTORY AND SIMULATING…';
      const res = await backtest.run({ symbol: symSel.value, tf: tfSel.value });
      runBtn.disabled = false;
      runBtn.textContent = 'RUN AGAIN';
      clear(out);
      if (!res || res.error) {
        out.append(h('div', { class: 'errbox' }, res && res.error ? res.error : 'BACKTEST FAILED'));
        return;
      }
      const block = (title, s) => h('div', {},
        h('div', { class: 'section-label', text: title }),
        h('div', { class: 'grid3' },
          h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'TRADES'), h('div', { class: 'cell__v' }, String(s.trades))),
          h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'NET'), h('div', { class: 'cell__v ' + (s.netPct >= 0 ? 'up' : 'dn') }, fmt.pct(s.netPct))),
          h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'WIN RATE'), h('div', { class: 'cell__v' }, isNum(s.winRate) ? s.winRate.toFixed(0) + '%' : '—')),
          h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'PROFIT FACTOR'), h('div', { class: 'cell__v' }, isNum(s.profitFactor) ? s.profitFactor.toFixed(2) : '—')),
          h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'EXPECTANCY'), h('div', { class: 'cell__v' }, isNum(s.expectancy) ? '$' + s.expectancy.toFixed(2) : '—')),
          h('div', { class: 'cell' }, h('div', { class: 'cell__k' }, 'MAX DD'), h('div', { class: 'cell__v' }, isNum(s.maxDD) ? s.maxDD.toFixed(2) + '%' : '—'))
        )
      );
      out.append(
        h('div', { class: 'kvnote' }, 'SOURCE ' + (res.source || '').toUpperCase() + ' · ' + res.bars + ' BARS · ' + disp(res.symbol) + ' ' + res.tf.toUpperCase()),
        block('ALL', res.all),
        block('IN-SAMPLE', res.inSample),
        block('OUT-OF-SAMPLE', res.outSample),
        h('div', { class: 'section-label' }, 'METHOD NOTES'),
        ...res.notes.map((n) => h('div', { class: 'kvnote' }, '· ' + n))
      );
    });

    openModal('QUANTITATIVE BACKTEST', h('div', {},
      h('div', { class: 'field__row' },
        h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'SYMBOL'), symSel),
        h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'TIMEFRAME'), tfSel)
      ),
      h('div', { class: 'warnbox' }, 'STRATEGY: EMA 9/21 CROSS WITH RSI FILTER, ATR STOPS, 2R TARGETS. WALK-FORWARD 70/30 SPLIT.'),
      runBtn,
      h('div', { style: { marginTop: '8px' } }, out)
    ), h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'CLOSE'));
  }

  /* ---------------------------------------------------------------- misc */

  el.killBtn.addEventListener('click', () => {
    broker.setKill(!broker.kill);
    el.killBtn.classList.toggle('chip--danger', !broker.kill);
    el.killBtn.textContent = broker.kill ? 'KILL ON' : 'KILL';
    el.killBtn.classList.toggle('chip--acc', broker.kill);
  });

  el.envBtn.addEventListener('click', () => {
    toast('LIVE EXECUTION IS NOT ENABLED — NO AUTHORISED EXCHANGE CREDENTIALS IN THIS TERMINAL', 'wa');
  });

  el.autoBtn.addEventListener('click', () => {
    agents.setAuto(!agents.auto);
    el.autoBtn.classList.toggle('tbtn--accent', agents.auto);
    toast('AUTONOMOUS PAPER TRADING ' + (agents.auto ? 'ENABLED' : 'DISABLED'), agents.auto ? 'ok' : '');
  });

  el.newOrderBtn.addEventListener('click', openOrderTicket);
  el.backtestBtn.addEventListener('click', openBacktest);

  el.watchSearch.addEventListener('input', () => {
    state.search = el.watchSearch.value;
    renderWatch(true);
  });
  el.watchPinBtn.addEventListener('click', () => {
    state.pinsOnly = !state.pinsOnly;
    el.watchPinBtn.classList.toggle('tbtn--accent', state.pinsOnly);
    renderWatch(true);
  });

  el.chartFullBtn.addEventListener('click', () => {
    const on = !el.chartPanel.classList.contains('is-fullscreen');
    el.chartPanel.classList.toggle('is-fullscreen', on);
    el.chartFullBtn.classList.toggle('tbtn--accent', on);
    setTimeout(() => chart.resize(), 30);
  });

  el.intelTabs.addEventListener('click', (e) => {
    const t = e.target.closest('.tab');
    if (!t) return;
    state.intelTab = t.dataset.tab;
    renderIntel();
  });
  el.bottomTabs.addEventListener('click', (e) => {
    const t = e.target.closest('.tab');
    if (!t) return;
    state.bottomTab = t.dataset.tab;
    renderBottom();
  });

  /* collapse controls */
  const collapse = (panel, workspaceClass, button) => {
    const on = !panel.classList.contains('is-collapsed');
    panel.classList.toggle('is-collapsed', on);
    if (workspaceClass) el.workspace.classList.toggle(workspaceClass, on);
    if (button) button.textContent = on ? '▸' : '▾';
    setTimeout(() => chart.resize(), 40);
  };
  $('#watchCollapse').addEventListener('click', () => collapse(el.watchPanel, 'is-watch-collapsed', $('#watchCollapse')));
  $('#intelCollapse').addEventListener('click', () => collapse(el.intelPanel, 'is-intel-collapsed', $('#intelCollapse')));
  $('#chartCollapse').addEventListener('click', () => collapse(el.chartPanel, 'is-chart-full', $('#chartCollapse')));
  $('#bottomCollapse').addEventListener('click', () => {
    const on = !el.bottomPanel.classList.contains('is-collapsed');
    el.bottomPanel.classList.toggle('is-collapsed', on);
    el.root.style.setProperty('--bottom-h', on ? '26px' : (prefs.get('ui.bottomH', 226) + 'px'));
    $('#bottomCollapse').textContent = on ? '▸' : '▾';
    setTimeout(() => chart.resize(), 40);
  });

  /* gutters */
  for (const g of $$('.gutter')) {
    g.addEventListener('pointerdown', (e) => {
      const kind = g.dataset.drag;
      if (!kind) return;
      e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      const watchW = parseFloat(getComputedStyle(el.root).getPropertyValue('--watch-w')) || 268;
      const intelW = parseFloat(getComputedStyle(el.root).getPropertyValue('--intel-w')) || 342;
      const bottomH = parseFloat(getComputedStyle(el.root).getPropertyValue('--bottom-h')) || 226;
      const move = (ev) => {
        if (kind === 'watch') {
          const w = clamp(watchW + (ev.clientX - startX), 170, 460);
          el.root.style.setProperty('--watch-w', w + 'px');
          prefs.set('ui.watchW', w);
        } else if (kind === 'intel') {
          const w = clamp(intelW - (ev.clientX - startX), 210, 560);
          el.root.style.setProperty('--intel-w', w + 'px');
          prefs.set('ui.intelW', w);
        } else if (kind === 'bottom') {
          const hgt = clamp(bottomH - (ev.clientY - startY), 120, 480);
          el.root.style.setProperty('--bottom-h', hgt + 'px');
          prefs.set('ui.bottomH', hgt);
        }
        chart.resize();
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  }

  /* restore layout sizes */
  const wW = prefs.get('ui.watchW', NaN);
  const iW = prefs.get('ui.intelW', NaN);
  const bH = prefs.get('ui.bottomH', NaN);
  if (isNum(wW)) el.root.style.setProperty('--watch-w', wW + 'px');
  if (isNum(iW)) el.root.style.setProperty('--intel-w', iW + 'px');
  if (isNum(bH)) el.root.style.setProperty('--bottom-h', bH + 'px');

  /* ------------------------------------------------------------- wiring */

  bus.on('boot', (e) => {
    void e;
  });

  bus.on('quotes', () => {
    throttle('quotes', 240, () => {
      updateStats();
      renderWatch(false);
      if (state.intelTab === 'flow') throttle('flow-render', 500, renderFlow);
    });
  });

  bus.on('global', () => {
    throttle('global', 400, updateStats);
  });

  bus.on('series', (e) => {
    if (!e) return;
    if (e.symbol === feed.focus) {
      const s = feed.activeSeries;
      if (s) {
        chart.setData(s);
        applyChartIndicators();
        updateChartHead();
      }
      if (e.tf === '1m') throttle('sparks', 600, () => renderWatch(false));
    }
    updateStats();
  });

  bus.on('tick', () => {
    throttle('chart-head', 500, updateChartHead);
    throttle('stats', 400, updateStats);
  });

  bus.on('status', () => {
    throttle('status', 700, () => { renderStatus(); updateStats(); });
  });

  bus.on('agent', (a) => {
    throttle('agents-render', 500, () => {
      if (state.bottomTab === 'agents') renderBottom();
      renderStatus();
    });
    void a;
  });

  bus.on('orchestrator', (o) => {
    throttle('orch', 500, () => {
      if (state.intelTab === 'stream') {
        el.intelMeta.textContent = 'ORCHESTRATOR · CONF ' + Math.round((o.confidence || 0) * 100) + '% · ' +
          (o.resolved || 0) + ' CANDIDATES';
      }
      if (state.bottomTab === 'agents') renderBottom();
    });
  });

  bus.on('intel', (it) => {
    state.streamItems.unshift(it);
    if (state.streamItems.length > 400) state.streamItems.length = 400;
    if (state.intelTab === 'stream') throttle('intel-render', 350, renderStream);
  });

  bus.on('scanner', () => {
    if (state.intelTab === 'scanner') throttle('scan-render', 400, renderScanner);
  });

  bus.on('flow', () => {
    if (state.intelTab === 'flow') throttle('flow-render2', 500, renderFlow);
  });

  bus.on('funding', () => {
    throttle('funding-render', 500, updateStats);
  });

  bus.on('open-interest', () => {
    if (state.intelTab === 'flow') throttle('oi-render', 500, renderFlow);
  });

  bus.on('positions', () => {
    if (state.bottomTab === 'positions' || state.bottomTab === 'portfolio') throttle('positions-render', 250, renderBottom);
  });
  bus.on('orders', () => {
    if (state.bottomTab === 'orders') throttle('orders-render', 250, renderBottom);
  });
  bus.on('trades', () => {
    if (state.bottomTab === 'trades' || state.bottomTab === 'portfolio') throttle('trades-render', 250, renderBottom);
  });
  bus.on('portfolio', () => {
    if (state.bottomTab === 'portfolio') throttle('portfolio-render', 400, renderBottom);
    throttle('status2', 500, renderStatus);
  });

  bus.on('log', (l) => {
    state.logs.push(l);
    if (state.logs.length > 400) state.logs.shift();
    if (l.level === 'er') toast(l.text, 'er');
    if (state.bottomTab === 'logs') throttle('logs-render', 300, renderBottom);
  });

  bus.on('risk-veto', () => {
    /* every veto is written to the system log by the risk engine; no overlay toast */
  });

  bus.on('kill', (on) => {
    el.killBtn.textContent = on ? 'KILL ON' : 'KILL';
    el.killBtn.classList.toggle('chip--acc', !!on);
    renderStatus();
  });

  bus.on('focus', () => {
    highlightFocus();
    loadCurrentSeries();
    updateStats();
  });
  bus.on('tf', () => {
    updateTfBar();
    applyChartIndicators(true);
    loadCurrentSeries();
  });

  bus.on('backtest', () => {
    renderStatus();
  });

  /* drawings persistence */
  chart.hooks.onDrawings = (list) => {
    saveDrawings(feed.focus, list);
  };

  /* ----------------------------------------------------------- bootstrap */

  buildStats();
  buildWatchHead();
  buildTfBar();
  buildToolBar();
  updateStats();
  renderWatch(true);
  renderIntel();
  renderBottom();
  renderStatus();
  updateChartHead();

  const startSeries = feed.activeSeries;
  if (startSeries) {
    chart.setData(startSeries);
    applyChartIndicators(true);
  }
  chart.setOptions({ type: state.chartType, log: state.logScale, volume: state.volume });
  el.autoBtn.classList.toggle('tbtn--accent', agents.auto);
  el.autoBtn.textContent = agents.auto ? 'AUTO ON' : 'AUTO';
  el.killBtn.textContent = broker.kill ? 'KILL ON' : 'KILL';

  const clockTimer = setInterval(() => {
    el.clock.textContent = fmt.clock(nowMs()) + ' UTC';
    renderStatus();
    /* the scheduler leases the fourteen roles every cycle: keep the open AGENT
       tab live without moving the reader's scroll position */
    if (state.intelTab === 'agent') throttle('agent-live', 4000, () => {
      const top = el.intelBody.scrollTop;
      renderAgent(el, engines);
      el.intelBody.scrollTop = top;
    });
  }, 1000);

  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    const typing = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
    if (e.key === 'Escape') {
      if (!el.modal.classList.contains('hidden')) { closeModal(); return; }
      if (chart.activeTool) { chart.setActiveTool(null); refreshToolbarState(); return; }
      if (typing && e.target === el.watchSearch) { el.watchSearch.value = ''; state.search = ''; renderWatch(true); return; }
      return;
    }
    if (typing) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (chart.removeSelected()) toast('DRAWING REMOVED');
      return;
    }
    if (e.key === '/') { e.preventDefault(); el.watchSearch.focus(); return; }
    if (e.altKey && (e.key === 'w' || e.key === 'W')) { e.preventDefault(); $('#watchCollapse').click(); return; }
    if (e.altKey && (e.key === 'i' || e.key === 'I')) { e.preventDefault(); $('#intelCollapse').click(); return; }
    if (e.altKey && (e.key === 'e' || e.key === 'E')) { e.preventDefault(); $('#bottomCollapse').click(); return; }
    if (e.altKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); el.chartFullBtn.click(); return; }
    if (e.altKey && (e.key === 'p' || e.key === 'P')) { e.preventDefault(); openOrderTicket(); return; }
    if (e.altKey && e.key >= '1' && e.key <= '7') {
      e.preventDefault();
      const tabs = ['positions', 'orders', 'trades', 'portfolio', 'agents', 'logs', 'handover'];
      const idx = parseInt(e.key, 10) - 1;
      if (tabs[idx]) {
        state.bottomTab = tabs[idx];
        renderBottom();
      }
      return;
    }
  });

  function refreshAll() {
    updateStats();
    renderWatch(true);
    renderIntel();
    renderBottom();
    renderStatus();
    updateChartHead();
    updateTfBar();
    refreshToolbarState();
  }

  chart.setDrawings(loadDrawings(feed.focus));
  chart.setActiveTool(null);

  void clockTimer;
  void metaOf;

  return {
    refreshAll,
    openOrderTicket,
    openBacktest,
    /* the newest sanitised headlines, for the scheduler's news role */
    headlines() {
      return newsBook.events.slice(-20).map((e) => ({
        event_id: e.event_id, title: e.title, publisher: e.publisher,
        published_at: e.published_at, status: e.status
      }));
    }
  };
}
