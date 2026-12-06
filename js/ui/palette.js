// AXON — command palette (Cmd/Ctrl+K). Routes that exist are reachable; routes
// that belong to Wave B–F are shown disabled with an explicit badge, never as a
// dead button that pretends to work.

import { h, clear } from '../core.js';

const WAVE_BF = 'COMING IN WAVE B–F';

function buildRoutes(ctx) {
  const scrollTo = (node) => {
    if (!node) return;
    if (node.scrollIntoView) node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };
  const view = (id) => () => {
    scrollTo(document.getElementById('intelPanel'));
    const tab = document.querySelector('#intelTabs [data-tab="' + id + '"]');
    if (tab) tab.click();
  };
  return [
    {
      id: 'mkt',
      label: 'MKT',
      desc: 'MARKET OVERVIEW · WATCHLIST & SYMBOL SEARCH',
      run: () => {
        scrollTo(document.getElementById('watchPanel'));
        const search = document.getElementById('watchSearch');
        if (search) search.focus();
      }
    },
    {
      id: 'chart',
      label: 'CHART',
      desc: 'PROFESSIONAL CHARTS · CANDLES, TOOLS & TIMEFRAMES',
      run: () => {
        scrollTo(document.getElementById('chartPanel'));
        if (ctx.chart) ctx.chart.resize();
      }
    },
    { id: 'liq', label: 'LIQ', desc: 'L2 LIQUIDITY, DEPTH & LIQUIDATIONS', run: view('liq') },
    { id: 'flow', label: 'FLOW', desc: 'FOOTPRINT, CVD, PROFILE & TAPE', run: view('flow') },
    { id: 'whale', label: 'WHALE', desc: 'ON-CHAIN WALLET INTELLIGENCE', run: view('whale') },
    { id: 'deriv', label: 'DERIV', desc: 'FUNDING, BASIS & OI POSITIONING', run: view('deriv') },
    { id: 'opt', label: 'OPT', desc: 'OPTIONS & VOLATILITY INTELLIGENCE', run: view('opt') },
    { id: 'radar', label: 'RADAR', desc: 'HARDENED NEWS & NARRATIVE INTELLIGENCE', run: view('radar') },
    { id: 'cap', label: 'CAP', desc: 'CAPITAL FLOWS & SECTOR ROTATION', run: view('cap') },
    { id: 'fund', label: 'FUND', desc: 'FUNDAMENTALS, SUPPLY & UNLOCKS', run: view('fund') },
    { id: 'cal', label: 'CAL', desc: 'CATALYST CALENDAR & REVISIONS', run: view('fund') },
    { id: 'mem', label: 'MEM', desc: 'POINT-IN-TIME EVENT MEMORY & SIMILARITY', run: view('mem') },
    { id: 'regime', label: 'REGIME', desc: 'CAUSAL REGIME STATE & COMPATIBILITY', run: view('regime') },
    { id: 'xven', label: 'XVEN', desc: 'CROSS-VENUE EXECUTION COST & LEAD-LAG', run: view('xven') },
    { id: 'lab', label: 'LAB', desc: 'SANDBOXED QUANT RESEARCH & WALK-FORWARD', run: view('lab') },
    { id: 'oracle', label: 'ORACLE', desc: 'CALIBRATED PROBABILISTIC FORECAST', run: view('oracle') },
    { id: 'alpha', label: 'ALPHA', desc: 'EXPLAINABLE OPPORTUNITY QUEUE', run: view('alpha') },
    { id: 'agent', label: 'AGENT', desc: '14-ROLE AGENT NETWORK & BUDGET', run: view('agent') },
    { id: 'exec', label: 'EXEC', desc: 'PAPER ORDERS, LEDGER & RISK', run: view('exec') },
    { id: 'risk', label: 'RISK', desc: 'INDEPENDENT FAIL-CLOSED RISK GATE', run: view('risk') }
  ];
}

export function mountPalette(ctx) {
  const routes = buildRoutes(ctx || {});
  let open = false;
  let index = 0;
  let query = '';

  const input = h('input', {
    class: 'palette__input',
    placeholder: 'TYPE A ROUTE — MKT, CHART…',
    autocomplete: 'off',
    spellcheck: 'false'
  });
  const list = h('div', { class: 'palette__list' });
  const root = h('div', { class: 'palette hidden', id: 'palette' },
    h('div', { class: 'palette__backdrop' }),
    h('div', { class: 'palette__box' },
      h('div', { class: 'palette__head' },
        h('span', { class: 'palette__title', text: 'REYBOT // CMD' }),
        h('span', { class: 'palette__hint', text: 'ESC CLOSE · ↑↓ SELECT · ENTER RUN' })),
      input,
      list
    ));
  document.body.append(root);

  function matches() {
    const q = query.trim().toUpperCase();
    if (!q) return routes;
    return routes.filter((r) => r.label.indexOf(q) >= 0 || (r.desc || '').toUpperCase().indexOf(q) >= 0);
  }

  function render() {
    const rows = matches();
    if (index >= rows.length) index = Math.max(0, rows.length - 1);
    clear(list);
    if (!rows.length) {
      list.append(h('div', { class: 'palette__empty', text: 'NO ROUTE MATCHES' }));
      return;
    }
    rows.forEach((r, i) => {
      const disabled = !!r.wave;
      const node = h('button', {
        type: 'button',
        class: 'palette__item' + (i === index ? ' is-active' : '') + (disabled ? ' is-disabled' : ''),
        disabled: disabled ? 'disabled' : null,
        onclick: () => {
          if (disabled) return;
          run(r);
        }
      },
      h('span', { class: 'palette__route', text: r.label }),
      h('span', { class: 'palette__desc', text: r.desc }),
      disabled ? h('span', { class: 'palette__badge', text: WAVE_BF }) : null);
      list.append(node);
    });
  }

  function run(route) {
    close();
    try { route.run(); } catch (e) { /* a route must not break the terminal */ }
  }

  function openPalette() {
    open = true;
    index = 0;
    query = '';
    input.value = '';
    root.classList.remove('hidden');
    render();
    input.focus();
  }

  function close() {
    open = false;
    root.classList.add('hidden');
  }

  input.addEventListener('input', () => {
    query = input.value;
    index = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    const rows = matches();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      index = Math.min(rows.length - 1, index + 1);
      render();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      index = Math.max(0, index - 1);
      render();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const route = rows[index];
      if (route && !route.wave) run(route);
    }
  });

  const onKey = (e) => {
    if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      if (open) close(); else openPalette();
      return;
    }
    if (e.key === 'Escape' && open) {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener('keydown', onKey);

  const launcher = document.getElementById('paletteBtn');
  if (launcher) launcher.addEventListener('click', openPalette);
  const backdrop = root.querySelector('.palette__backdrop');
  if (backdrop) backdrop.addEventListener('click', close);

  return {
    open: openPalette,
    close,
    toggle: () => (open ? close() : openPalette()),
    destroy: () => {
      document.removeEventListener('keydown', onKey);
      if (launcher) launcher.removeEventListener('click', openPalette);
      if (backdrop) backdrop.removeEventListener('click', close);
      root.remove();
    }
  };
}
