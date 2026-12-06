// AXON Wave B — intelligence panel renderers. Text tables over the real
// engines; no WebGL/canvas heatmap is claimed here (see the Wave B report).
import { h, clear, fmt, isNum } from '../core.js';
import { disp } from '../data/sources.js';

const cell = (k, v, cls) => h('div', { class: 'cell' },
  h('div', { class: 'cell__k', text: k }),
  h('div', { class: 'cell__v ' + (cls || ''), text: String(v) })
);

const rows = (list, fn) => h('div', { class: 'slist' }, list.map((r) => h('div', { class: 'slist__row' },
  h('div', { class: 'slist__sym' }, fn(r)[0]),
  h('div', { class: 'dim mono', text: fn(r)[1] }),
  h('div', { class: 'slist__why' }, fn(r)[2] || '')
)));

export function renderLiq(el, feed, engines) {
  clear(el.intelBody);
  const symbol = feed.focus;
  const snap = engines.liquidity.snapshot(symbol);
  const liq = engines.liquidations.ingest(symbol);
  el.intelMeta.textContent = disp(symbol) + ' · LIQUIDITY / LIQUIDATIONS';
  if (!snap.available) {
    el.intelBody.append(h('div', { class: 'warnbox' }, 'L2 LIQUIDITY UNAVAILABLE — ' + snap.reason));
  } else {
    el.intelBody.append(h('div', { class: 'grid2' },
      cell('MID', fmt.price(snap.mid)),
      cell('MICROPRICE', isNum(snap.microprice) ? fmt.price(snap.microprice) : '—'),
      cell('SPREAD', isNum(snap.spreadBps) ? snap.spreadBps.toFixed(2) + 'bp' : '—'),
      cell('OBI', isNum(snap.obi) ? (snap.obi * 100).toFixed(1) + '%' : '—'),
      cell('BID DEPTH', fmt.usd(snap.bidDepth), 'up'),
      cell('ASK DEPTH', fmt.usd(snap.askDepth), 'dn'),
      cell('VENUE', String(snap.venue).toUpperCase()),
      cell('FRESHNESS', isNum(snap.freshness_ms) ? fmt.dur(snap.freshness_ms) : '—')
    ));
    el.intelBody.append(h('div', { class: 'section-label' }, 'DEPTH BANDS · DELIVERED DEPTH ONLY'));
    el.intelBody.append(rows(Object.keys(snap.bands), (k) => {
      const b = snap.bands[k];
      return [k, b.available ? 'bid ' + fmt.usd(b.bid) + ' / ask ' + fmt.usd(b.ask) : 'UNAVAILABLE', b.reason || ''];
    }));
    el.intelBody.append(h('div', { class: 'section-label' }, 'WALL CANDIDATES · STATISTICAL OBSERVATION'));
    el.intelBody.append(snap.wallCandidates.length
      ? rows(snap.wallCandidates, (w) => [w.side.toUpperCase() + ' ' + fmt.price(w.price), '×' + w.multiple.toFixed(1) + ' MEDIAN', w.basis])
      : h('div', { class: 'section-label dim2' }, 'NONE IN THIS SNAPSHOT'));
  }
  el.intelBody.append(h('div', { class: 'section-label' }, 'OBSERVED LIQUIDATIONS · ' + liq.observed.count + ' EVENTS'));
  el.intelBody.append(h('div', { class: 'grid3' },
    cell('EVENTS', liq.observed.count),
    cell('LONG', fmt.usd(liq.observed.longNotional), 'up'),
    cell('SHORT', fmt.usd(liq.observed.shortNotional), 'dn')
  ));
  if (liq.observed.events.length) {
    el.intelBody.append(rows(liq.observed.events, (e) => [e.side.toUpperCase() + ' ' + fmt.price(e.price),
      fmt.usd(e.notional), fmt.clock(e.ts) + ' · ' + String(e.source).toUpperCase() + ' · ' + e.id_source]));
  }
  el.intelBody.append(h('div', { class: 'section-label' }, 'ESTIMATED CLUSTERS · SEPARATE FROM OBSERVED'));
  if (!liq.estimated) {
    el.intelBody.append(h('div', { class: 'warnbox' }, liq.estimateReason));
  } else {
    el.intelBody.append(rows(liq.estimated.zones, (z) => [z.leverage + 'x MMR ' + (z.mmr * 100).toFixed(2) + '%',
      'LONG ' + fmt.price(z.longLevel) + ' · SHORT ' + fmt.price(z.shortLevel),
      'CONFIDENCE ' + liq.estimated.confidence + ' · ' + liq.estimated.modelVersion]));
  }
}

export function renderFlow(el, feed, engines) {
  clear(el.intelBody);
  const symbol = feed.focus;
  const out = engines.flow.ingest(symbol);
  el.intelMeta.textContent = disp(symbol) + ' · FOOTPRINT / ORDER FLOW';
  if (!out.available) {
    el.intelBody.append(h('div', { class: 'warnbox' }, 'NO TRADES RECEIVED — FLOW UNAVAILABLE'));
    return;
  }
  el.intelBody.append(h('div', { class: 'grid2' },
    cell('DELTA', fmt.group(out.delta, 3), out.delta >= 0 ? 'up' : 'dn'),
    cell('CVD', fmt.group(out.cvd, 3), out.cvd >= 0 ? 'up' : 'dn'),
    cell('POC', fmt.price(out.poc)),
    cell('VALUE AREA', fmt.price(out.val) + ' – ' + fmt.price(out.vah)),
    cell('VWAP', fmt.price(out.vwap)),
    cell('UNKNOWN-SIDE VOL', fmt.group(out.unknownQty, 3), out.unknownQty ? 'warn' : ''),
    cell('TAPE 10S', out.tape.trades + ' · ' + fmt.usd(out.tape.notional)),
    cell('STACKED IMBALANCE', out.stacked.confirmed ? 'CONFIRMED' : 'NONE', out.stacked.confirmed ? 'up' : ''),
    cell('SESSION', out.session.mode + ' · ' + out.session.resets + ' RESETS'),
    cell('PRICE BUCKETS', String(out.rows.length))
  ));
  el.intelBody.append(h('div', { class: 'section-label' }, 'FOOTPRINT · PRICE / BID / ASK / DELTA (LAST 10)'));
  el.intelBody.append(rows(out.rows.slice(-10).reverse(), (r) => [fmt.price(r.price),
    'B ' + fmt.group(r.buy, 3) + ' · A ' + fmt.group(r.sell, 3), 'DELTA ' + fmt.group(r.delta, 3)]));
  if (out.absorption.length) {
    el.intelBody.append(h('div', { class: 'section-label' }, 'ABSORPTION CANDIDATES · HYPOTHESES'));
    el.intelBody.append(rows(out.absorption.slice(0, 5), (a) => [fmt.price(a.price), fmt.group(a.delta, 3), a.label]));
  }
}

export function renderDeriv(el, feed, engines) {
  clear(el.intelBody);
  const symbol = feed.focus;
  const out = engines.derivatives.ingest(symbol);
  el.intelMeta.textContent = disp(symbol) + ' · DERIVATIVES / POSITIONING';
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
  el.intelBody.append(h('div', { class: 'section-label' }, 'FUNDING BY VENUE'));
  el.intelBody.append(rows(out.funding.venues, (v) => [String(v.venue_id).toUpperCase(),
    v.available ? (v.rate * 100).toFixed(4) + '%' : 'UNAVAILABLE',
    v.reason || (v.intervalHours + 'H INTERVAL')]));
  el.intelBody.append(h('div', { class: 'warnbox' },
    out.inverse.reason + ' · ' + out.datedFutures.reason + ' · ' + out.positioning.reason));
}

export function renderXven(el, feed, engines, state) {
  clear(el.intelBody);
  const symbol = feed.focus;
  const q = engines.xven.quotes(symbol);
  el.intelMeta.textContent = disp(symbol) + ' · CROSS-VENUE EXECUTION';
  const venueCells = q.rows.map((r) => cell(String(r.venue_id).toUpperCase(),
    r.available ? fmt.price(r.price) : 'UNAVAILABLE', r.available ? '' : 'dim'));
  venueCells.push(cell('REFERENCE', isNum(q.reference) ? fmt.price(q.reference) : '—'));
  el.intelBody.append(h('div', { class: 'grid3' }, venueCells));
  el.intelBody.append(h('div', { class: 'kvnote' },
    q.method + (q.outlier ? ' · OUTLIER ' + String(q.outlier).toUpperCase() : '') + ' · FX UNAVAILABLE'));
  const size = h('input', { class: 'input', value: String(state.xvenSize), inputmode: 'decimal' });
  size.addEventListener('change', () => {
    const v = parseFloat(size.value);
    state.xvenSize = Number.isFinite(v) && v > 0 ? v : 5.5;
    renderXven(el, feed, engines, state);
  });
  const side = h('button', { class: 'segbtn ' + (state.xvenSide === 'buy' ? 'buy is-active' : ''), type: 'button' },
    state.xvenSide === 'buy' ? 'BUY ASK-WALK' : 'SELL BID-WALK');
  side.addEventListener('click', () => {
    state.xvenSide = state.xvenSide === 'buy' ? 'sell' : 'buy';
    renderXven(el, feed, engines, state);
  });
  el.intelBody.append(h('div', { class: 'field__row' },
    h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'TARGET NOTIONAL'), size),
    h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'SIDE'), side)
  ));
  const fee = (venue) => {
    const node = h('input', { class: 'input', value: state.xvenFees[venue], placeholder: 'TAKER BPS', inputmode: 'decimal' });
    node.addEventListener('change', () => {
      state.xvenFees[venue] = node.value.trim();
      const n = parseFloat(node.value);
      engines.xven.setFees(venue, Number.isFinite(n) && n >= 0 ? n : null);
      renderXven(el, feed, engines, state);
    });
    return node;
  };
  el.intelBody.append(h('div', { class: 'field__row' },
    h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'BINANCE FEE BPS'), fee('binance')),
    h('div', { class: 'field' }, h('div', { class: 'field__k' }, 'BYBIT FEE BPS'), fee('bybit'))
  ));
  const ex = engines.xven.executable(symbol, state.xvenSide, state.xvenSize);
  el.intelBody.append(rows(ex.venues, (v) => [String(v.venue_id).toUpperCase(),
    'FILLED ' + fmt.usd(v.filledNotional) + ' · NET ' + (isNum(v.netExecutableBps) ? v.netExecutableBps.toFixed(2) + 'bp' : 'UNAVAILABLE'),
    v.reason || ('FEE ' + (isNum(v.feeBps) ? v.feeBps + 'bp ' + v.feeSource : 'UNKNOWN'))]));
  el.intelBody.append(h('div', { class: 'kvnote' }, ex.note + ' · ' + ex.fx.reason));
  const ll = engines.xven.leadLag(symbol);
  el.intelBody.append(h('div', { class: 'section-label' }, 'LEAD-LAG · APPROXIMATE, NOT CAUSAL'));
  el.intelBody.append(h('div', { class: 'kvnote' }, ll.available
    ? 'BEST LAG ' + ll.lag + ' · CORR ' + ll.corr.toFixed(2) + ' · ' + ll.samples + ' SAMPLES'
    : 'UNAVAILABLE — ' + ll.reason));
  el.intelBody.append(h('div', { class: 'section-label' }, 'SIZE TIERS'));
  el.intelBody.append(h('div', { class: 'field__row3' }, [5.5, 10000, 100000].map((t) => {
    const b = h('button', { class: 'segbtn', type: 'button' }, t >= 1000 ? fmt.usd(t, 0) : fmt.usd(t));
    b.addEventListener('click', () => { state.xvenSize = t; renderXven(el, feed, engines, state); });
    return b;
  })));
}
