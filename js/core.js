// REYBOT — core primitives: bus, formatting, math, storage, DOM helpers.
// Time comes from the injectable clock in js/contracts.js (never Date.now here).

import { nowMs as clockNow, SystemClock, VirtualClock, setClock } from './contracts.js';

export { SystemClock, VirtualClock, setClock };

export const nowMs = () => clockNow();

/* ------------------------------------------------------------------ bus */
export const bus = (() => {
  const chans = new Map();
  return {
    on(evt, fn) {
      let list = chans.get(evt);
      if (!list) { list = []; chans.set(evt, list); }
      list.push(fn);
      return () => bus.off(evt, fn);
    },
    off(evt, fn) {
      const list = chans.get(evt);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    emit(evt, payload) {
      const list = chans.get(evt);
      if (!list) return;
      for (let i = 0; i < list.length; i++) {
        try { list[i](payload); } catch (err) { console.error('[bus]', evt, err); }
      }
    }
  };
})();

/* central system log, rendered by the LOG panel */
export function log(level, text) {
  bus.emit('log', { t: nowMs(), level, text: String(text) });
}
['sys', 'ok', 'wa', 'er', 'tr'].forEach(() => {});

/* ------------------------------------------------------------------ math */
export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
export const num = (v, d = 0) => (isNum(v) ? v : d);

export function avg(arr) {
  let s = 0, n = 0;
  for (const v of arr) if (isNum(v)) { s += v; n++; }
  return n ? s / n : NaN;
}

export function stdev(arr) {
  const m = avg(arr);
  if (!isNum(m)) return NaN;
  let s = 0, n = 0;
  for (const v of arr) if (isNum(v)) { s += (v - m) * (v - m); n++; }
  return n > 1 ? Math.sqrt(s / (n - 1)) : NaN;
}

export function median(arr) {
  const a = arr.filter(isNum).slice().sort((x, y) => x - y);
  if (!a.length) return NaN;
  const i = a.length >> 1;
  return a.length % 2 ? a[i] : (a[i - 1] + a[i]) / 2;
}

export function pctChange(a, b) {
  if (!isNum(a) || !isNum(b) || b === 0) return NaN;
  return ((a - b) / b) * 100;
}

export const tanh = (x) => Math.tanh(x);

/* ------------------------------------------------------------ formatting */
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const pad = (n, w = 2) => String(n).padStart(w, '0');
const dp = (v) => {
  const a = Math.abs(v);
  if (a >= 10000) return 1;
  if (a >= 1000) return 2;
  if (a >= 100) return 3;
  if (a >= 1) return 4;
  if (a >= 0.01) return 5;
  if (a >= 0.0001) return 7;
  return 9;
};

export const fmt = {
  price(v) {
    if (!isNum(v)) return '—';
    const d = dp(v);
    return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  },
  group(v, d = 2) {
    if (!isNum(v)) return '—';
    return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  },
  pct(v, d = 2) {
    if (!isNum(v)) return '—';
    return (v >= 0 ? '+' : '') + v.toFixed(d) + '%';
  },
  compact(v, d = 2) {
    if (!isNum(v)) return '—';
    const a = Math.abs(v);
    if (a >= 1e12) return (v / 1e12).toFixed(d) + 'T';
    if (a >= 1e9) return (v / 1e9).toFixed(d) + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(d) + 'M';
    if (a >= 1e3) return (v / 1e3).toFixed(d) + 'K';
    return v.toFixed(a < 1 ? 3 : d);
  },
  usd(v, d) {
    if (!isNum(v)) return '—';
    const a = Math.abs(v);
    const s = fmt.compact(a, d === undefined ? 2 : d);
    return '$' + s;
  },
  int(v) {
    if (!isNum(v)) return '—';
    return Math.round(v).toLocaleString('en-US');
  },
  bp(v, d = 1) {
    if (!isNum(v)) return '—';
    return (v >= 0 ? '+' : '') + v.toFixed(d) + 'bp';
  },
  clock(ts) {
    const d = new Date(isNum(ts) ? ts : nowMs());
    return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());
  },
  hhmm(ts) {
    const d = new Date(isNum(ts) ? ts : nowMs());
    return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
  },
  date(ts) {
    const d = new Date(isNum(ts) ? ts : nowMs());
    return MONTHS[d.getUTCMonth()] + ' ' + pad(d.getUTCDate());
  },
  stamp(ts) {
    return fmt.clock(ts);
  },
  dur(ms) {
    if (!isNum(ms) || ms < 0) return '—';
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm' + pad(s % 60) + 's';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h' + pad(m % 60) + 'm';
    return Math.floor(h / 24) + 'd' + pad(h % 24) + 'h';
  },
  sgn(v, d = 2) {
    if (!isNum(v)) return '—';
    return (v >= 0 ? '+' : '') + v.toFixed(d);
  },
  ago(ts) {
    if (!isNum(ts)) return '—';
    const dt = nowMs() - ts;
    if (dt < 1500) return 'now';
    return fmt.dur(dt) + ' ago';
  }
};

/* --------------------------------------------------------------- storage */
const NS = 'axon.terminal.v1.';
const LEGACY_NS = 'reybot.terminal.v1.';
export const prefs = {
  get(key, def) {
    try {
      const raw = localStorage.getItem(NS + key);
      if (raw !== null) return JSON.parse(raw);
      const legacy = localStorage.getItem(LEGACY_NS + key);
      if (legacy === null) return def;
      const value = JSON.parse(legacy);
      try { localStorage.setItem(NS + key, legacy); } catch (e) { /* legacy value remains readable */ }
      return value;
    } catch (e) { return def; }
  },
  set(key, val) {
    try { localStorage.setItem(NS + key, JSON.stringify(val)); return true; }
    catch (e) { log('wa', 'persist failed: ' + key + ' — ' + (e && e.message)); return false; }
  },
  del(key) { try { localStorage.removeItem(NS + key); } catch (e) { /* ignore */ } }
};

/* ----------------------------------------------------------- dom helpers */
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  const p = props || {};
  for (const k of Object.keys(p)) {
    const v = p[k];
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class' || k === 'className') el.className = v;
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'dataset') { for (const dk of Object.keys(v)) el.dataset[dk] = v[dk]; }
    else if (k === 'style' && typeof v === 'object') { for (const sk of Object.keys(v)) el.style[sk] = v[sk]; }
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  const flat = kids.flat(3);
  for (const kid of flat) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export const $ = (sel, root) => (root || document).querySelector(sel);
export const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
export function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }

/* ---------------------------------------------------------------- toasts */
function toastHost() {
  let host = document.getElementById('toasts');
  if (!host) {
    host = h('div', { id: 'toasts' });
    document.body.append(host);
  }
  return host;
}

export function toast(text, kind = '') {
  const host = toastHost();
  const node = h('div', { class: 'toast ' + kind, text: String(text) });
  host.append(node);
  setTimeout(() => { try { node.remove(); } catch (e) { /* ignore */ } }, kind === 'er' ? 6500 : 4200);
}
