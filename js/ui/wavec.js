// AXON Wave C panels. Each view states what is connected and what is not; the
// engines are real, the external feeds for these domains are not connected.
import { h, clear, fmt } from '../core.js';
import { black76, impliedVol, greeks } from '../intel/options.js';

const box = (text) => h('div', { class: 'warnbox' }, text);
const kv = (k, v) => h('div', { class: 'kvnote' }, k + '  ' + v);

export function renderWhale(el) {
  clear(el.intelBody);
  el.intelMeta.textContent = 'WHALE · WALLETS';
  el.intelBody.append(box('NO AUTHORIZED CHAIN/WALLET FEED CONNECTED — NO TRANSFER, LABEL OR P&L IS SHOWN'));
  el.intelBody.append(h('div', { class: 'section-label' }, 'ENGINE READY'));
  el.intelBody.append(kv('REORG HANDLING', 'ATOMIC ROLLBACK OF PROVISIONAL BLOCKS/TRANSFERS (TESTED)'));
  el.intelBody.append(kv('BRIDGE DEDUPE', 'bridge_correlation_id (TESTED)'));
  el.intelBody.append(kv('COST BASIS', 'FIFO ONLY WITH FULL HISTORY; ELSE INSUFFICIENT_COST_BASIS'));
  el.intelBody.append(kv('LABELS', 'label_source · confidence_score · label_version; NEVER OWNERSHIP'));
}

export function renderOpt(el) {
  clear(el.intelBody);
  el.intelMeta.textContent = 'OPT · VOLATILITY INTELLIGENCE';
  el.intelBody.append(box('NO OPTION CHAIN FEED CONNECTED — NO IV, SKEW OR GEX IS SHOWN AS MARKET DATA'));
  const price = black76('CALL', 100, 100, 1, 0.5);
  const iv = impliedVol('CALL', price, 100, 100, 1);
  const g = greeks('CALL', 100, 100, 1, 0.5);
  el.intelBody.append(h('div', { class: 'section-label' }, 'ENGINE SELF-CHECK · FIXTURE F=K=100 T=1 σ=0.5'));
  el.intelBody.append(kv('BLACK-76 CALL', fmt.price(price)));
  el.intelBody.append(kv('IV ROUND TRIP', iv.status + (iv.iv ? ' · ' + iv.iv.toFixed(6) : '')));
  el.intelBody.append(kv('DELTA / GAMMA / VEGA', g ? g.delta.toFixed(4) + ' · ' + g.gamma.toFixed(5) + ' · ' + g.vega.toFixed(3) : '—'));
  el.intelBody.append(kv('SURFACE / SKEW / GEX', 'UNAVAILABLE — REQUIRES A QUOTED CHAIN'));
  el.intelBody.append(kv('GEX LABEL', 'MODELED ONLY; NEVER OBSERVED DEALER POSITIONS'));
}

export function renderRadar(el, radarBook) {
  clear(el.intelBody);
  el.intelMeta.textContent = 'RADAR · NEWS & NARRATIVE';
  const items = radarBook ? radarBook.events.slice(-12).reverse() : [];
  if (!items.length) {
    el.intelBody.append(box('NO HARDENED NEWS ITEM INGESTED YET — THE FIREWALL IS ACTIVE, THE FEED IS NOT WIRED'));
  }
  el.intelBody.append(h('div', { class: 'section-label' }, 'FIREWALL · NONCE-DELIMITED UNTRUSTED PAYLOAD'));
  el.intelBody.append(kv('SANITISATION', 'HTML/SCRIPT STRIPPED · ZERO RAW HTML RENDERED'));
  el.intelBody.append(kv('INJECTION SCAN', 'FLAGGED, NEVER EXECUTED · NEWS ROLE HAS NO WRITE/ORDER/SECRET ACCESS'));
  for (const it of items) {
    el.intelBody.append(h('div', { class: 'slist__row' },
      h('div', { class: 'slist__sym' }, it.title.slice(0, 90)),
      h('div', { class: 'dim mono', text: it.status + ' · ' + it.publisher }),
      h('div', { class: 'slist__why' }, 'INJECTION ' + (it.untrusted.injection ? 'FLAGGED' : 'NONE') +
        ' · REVISIONS ' + (radarBook.revisions.filter((r) => r.event_id === it.event_id).length))
    ));
  }
}

export function renderCap(el) {
  clear(el.intelBody);
  el.intelMeta.textContent = 'CAP · FLOWS';
  el.intelBody.append(box('CHAIN/EXCHANGE FLOW FEED NOT CONNECTED — NO FLOW NUMBER IS INVENTED'));
  el.intelBody.append(h('div', { class: 'section-label' }, 'ACCOUNTING IDENTITY (TESTED)'));
  el.intelBody.append(kv('IDENTITY', 'Δ MARKET CAP = NET FLOW + VALUATION EFFECT + SUPPLY ISSUANCE'));
  el.intelBody.append(kv('PRICE PUMP', 'CLASSIFIED VALUATION_CHANGE, NET FLOW 0'));
  el.intelBody.append(kv('BRIDGE', 'DEST INFLOW = SRC OUTFLOW − BRIDGE FEE'));
  el.intelBody.append(kv('STABLECOIN SUPPLY', 'AVAILABLE FROM DEFILLAMA IN THE ON-CHAIN AGENT (NOT A FLOW)'));
}

export function renderFund(el, catalystBook) {
  clear(el.intelBody);
  el.intelMeta.textContent = 'FUND/CAL · DOSSIER';
  el.intelBody.append(box('NO PRIMARY-SOURCE FUNDAMENTAL OR CALENDAR FEED CONNECTED'));
  el.intelBody.append(h('div', { class: 'section-label' }, 'METHODOLOGY GUARDS (TESTED)'));
  el.intelBody.append(kv('MAX SUPPLY', 'UNKNOWN STAYS UNKNOWN — NO FDV IS COERCED'));
  el.intelBody.append(kv('UNLOCKS', '% OF CIRCULATING AND × TRAILING 30D ADV'));
  el.intelBody.append(kv('REVENUE', 'PROTOCOL FEES / PROTOCOL REVENUE / TOKENHOLDER REVENUE SEPARATE'));
  const upcoming = catalystBook ? catalystBook.upcoming() : [];
  el.intelBody.append(kv('CATALYSTS', upcoming.length + ' TRACKED · REVISION HISTORY APPEND-ONLY'));
}
