// REYBOT — market data sources. Every number that reaches the terminal comes
// from here: live exchange WebSocket streams and exchange REST history.
// Nothing in this file fabricates prices, candles or activity.

import { nowMs } from '../core.js';
import { assertEgressUrl } from '../contracts.js';

/* ------------------------------------------------------------ universe */

export const UNIVERSE = [
  { id: 'BTCUSDT', base: 'BTC', quote: 'USDT', name: 'Bitcoin', sector: 'STA' },
  { id: 'ETHUSDT', base: 'ETH', quote: 'USDT', name: 'Ethereum', sector: 'L1' },
  { id: 'SOLUSDT', base: 'SOL', quote: 'USDT', name: 'Solana', sector: 'L1' },
  { id: 'BNBUSDT', base: 'BNB', quote: 'USDT', name: 'BNB', sector: 'L1' },
  { id: 'XRPUSDT', base: 'XRP', quote: 'USDT', name: 'XRP', sector: 'PAY' },
  { id: 'DOGEUSDT', base: 'DOGE', quote: 'USDT', name: 'Dogecoin', sector: 'MEM' },
  { id: 'ADAUSDT', base: 'ADA', quote: 'USDT', name: 'Cardano', sector: 'L1' },
  { id: 'AVAXUSDT', base: 'AVAX', quote: 'USDT', name: 'Avalanche', sector: 'L1' },
  { id: 'LINKUSDT', base: 'LINK', quote: 'USDT', name: 'Chainlink', sector: 'ORA' },
  { id: 'TONUSDT', base: 'TON', quote: 'USDT', name: 'Toncoin', sector: 'L1' },
  { id: 'SUIUSDT', base: 'SUI', quote: 'USDT', name: 'Sui', sector: 'L1' },
  { id: 'ARBUSDT', base: 'ARB', quote: 'USDT', name: 'Arbitrum', sector: 'L2' },
  { id: 'OPUSDT', base: 'OP', quote: 'USDT', name: 'Optimism', sector: 'L2' },
  { id: 'NEARUSDT', base: 'NEAR', quote: 'USDT', name: 'NEAR', sector: 'L1' }
];

const BY_ID = new Map(UNIVERSE.map((u) => [u.id, u]));
export const metaOf = (symbol) => BY_ID.get(symbol) || { id: symbol, base: symbol.replace(/USDT$/, ''), quote: 'USDT', name: symbol, sector: '—' };
export const disp = (symbol) => { const m = metaOf(symbol); return m.base + '/' + m.quote; };
export const SYMBOLS = UNIVERSE.map((u) => u.id);

/* ---------------------------------------------------------- timeframes */

export const TF = {
  '1s': 1000, '5s': 5000, '15s': 15000,
  '1m': 60000, '3m': 180000, '5m': 300000, '15m': 900000, '30m': 1800000, '1h': 3600000,
  '4h': 14400000, '1d': 86400000, '1w': 604800000, '1M': 2592000000
};
export const TF_LIST = ['1s', '5s', '15s', '1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];
export const AGG_TF = new Set(['1m', '3m', '5m', '15m', '30m', '1h']);
export const SUB_TF = new Set(['1s', '5s', '15s']);
export const REST_TF = new Set(['4h', '1d', '1w', '1M']);

export const BINANCE_IV = { '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1h', '4h': '4h', '1d': '1d', '1w': '1w', '1M': '1M' };
export const BYBIT_IV = { '1m': '1', '3m': '3', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '4h': '240', '1d': 'D', '1w': 'W', '1M': 'M' };

/* ------------------------------------------------------------ emitter */

export class Emitter {
  constructor() { this._h = new Map(); }
  on(evt, fn) {
    let list = this._h.get(evt);
    if (!list) { list = []; this._h.set(evt, list); }
    list.push(fn);
    return this;
  }
  off(evt, fn) {
    const list = this._h.get(evt);
    if (!list) return this;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
    return this;
  }
  emit(evt, payload) {
    const list = this._h.get(evt);
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      try { list[i](payload); } catch (err) { console.error('[source:' + evt + ']', err); }
    }
  }
}

/* -------------------------------------------------------------- helpers */

// `accept` is a CORS-safelisted header, so these calls stay simple GETs and
// never trigger a preflight that an API might refuse.
async function getJSON(url, timeout = 9000) {
  const target = assertEgressUrl(url);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(target.toString(), { signal: ctl.signal, headers: { accept: 'application/json' }, mode: 'cors' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/* One reconnecting socket with exponential backoff and status callbacks. */
class WSLoop {
  constructor(opts) {
    this.opts = opts;
    this.ws = null;
    this.stopped = true;
    this.timer = null;
    this.pings = null;
    this.backoff = 900;
    this.attempts = 0;
  }
  start() { this.stopped = false; this._connect(); }
  stop() {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this._close();
  }
  restart() { if (this.stopped) return; this._close(); this._connect(); }
  send(obj) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); return true; }
    catch (e) { return false; }
  }
  _close() {
    if (this.pings) { clearInterval(this.pings); this.pings = null; }
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; ws.close(); }
    catch (e) { /* ignore */ }
  }
  _connect() {
    if (this.stopped) return;
    this.opts.onStatus && this.opts.onStatus('connecting');
    let ws;
    try { ws = new WebSocket(assertEgressUrl(this.opts.url()).toString()); }
    catch (e) { this._retry(); return; }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempts = 0;
      this.backoff = 900;
      this.opts.onStatus && this.opts.onStatus('open');
      try { this.opts.onOpen && this.opts.onOpen(ws); } catch (e) { console.error(e); }
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      try { this.opts.onMessage && this.opts.onMessage(msg); } catch (e) { console.error(e); }
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.opts.onStatus && this.opts.onStatus('error');
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped) return;
      this.opts.onStatus && this.opts.onStatus('closed');
      this._retry();
    };
    if (this.opts.ping && !this.pings) {
      this.pings = setInterval(() => {
        const cur = this.ws;
        if (cur && cur.readyState === 1) {
          try { cur.send(this.opts.ping()); } catch (e) { /* ignore */ }
        }
      }, this.opts.pingMs || 20000);
    }
  }
  _retry() {
    this._close();
    if (this.stopped) return;
    this.attempts++;
    const jitter = 0.8 + Math.random() * 0.4;
    const wait = Math.min(15000, this.backoff * jitter);
    this.backoff = Math.min(15000, this.backoff * 1.9);
    this.timer = setTimeout(() => { this.timer = null; this._connect(); }, wait);
  }
}

/* ========================================================== BINANCE ==== */

const BIN_SPOT_WS = 'wss://stream.binance.com:9443';
const BIN_FUT_WS = 'wss://fstream.binance.com';
const BIN_REST = 'https://api.binance.com';

export class BinanceSource extends Emitter {
  constructor() {
    super();
    this.id = 'binance';
    this.label = 'BINANCE';
    this.state = { core: 'idle', focus: 'idle', fut: 'idle' };
    this.symbols = [];
    this.focus = null;
    this.loops = { core: null, focus: null, fut: null };
  }
  statusText() {
    if (this.state.core === 'open') return 'CONNECTED';
    if (this.state.core === 'connecting') return 'CONNECTING';
    if (this.state.core === 'closed' || this.state.core === 'error') return 'DISCONNECTED';
    return this.state.core.toUpperCase();
  }
  start(symbols, focus) {
    this.symbols = symbols.slice();
    this.focus = focus;
    this._ensureCore();
    this._ensureFocus();
    this._ensureFut();
    this._ensureRest();
  }
  stop() {
    for (const k of Object.keys(this.loops)) if (this.loops[k]) this.loops[k].stop();
    if (this.restTimer) { clearInterval(this.restTimer); this.restTimer = null; }
  }
  setFocus(symbol) {
    if (!symbol || symbol === this.focus) return;
    this.focus = symbol;
    if (this.loops.focus) this.loops.focus.restart();
  }
  _status(kind, state) {
    this.state[kind] = state;
    this.emit('status', { source: this.id, kind, state });
  }
  _streamUrl(host, streams) {
    return host + '/stream?streams=' + streams.join('/');
  }
  _coreStreams() {
    const out = [];
    for (const s of this.symbols) {
      const l = s.toLowerCase();
      out.push(l + '@ticker', l + '@kline_1m');
    }
    return out;
  }
  _focusStreams() {
    if (!this.focus) return [];
    const l = this.focus.toLowerCase();
    return [l + '@aggTrade', l + '@depth20@100ms'];
  }
  _ensureCore() {
    if (this.loops.core) { this.loops.core.restart(); return; }
    this.loops.core = new WSLoop({
      url: () => this._streamUrl(BIN_SPOT_WS, this._coreStreams()),
      onStatus: (st) => this._status('core', st),
      onMessage: (m) => this._handle(m)
    });
    this.loops.core.start();
  }
  _ensureFocus() {
    if (!this.focus) return;
    if (this.loops.focus) { this.loops.focus.restart(); return; }
    this.loops.focus = new WSLoop({
      url: () => this._streamUrl(BIN_SPOT_WS, this._focusStreams()),
      onStatus: (st) => this._status('focus', st),
      onMessage: (m) => this._handle(m)
    });
    this.loops.focus.start();
  }
  _ensureFut() {
    if (this.loops.fut) { this.loops.fut.restart(); return; }
    const streams = [];
    for (const s of this.symbols) streams.push(s.toLowerCase() + '@markPrice@1s');
    streams.push('!forceOrder@arr');
    this.loops.fut = new WSLoop({
      url: () => this._streamUrl(BIN_FUT_WS, streams),
      onStatus: (st) => this._status('fut', st),
      onMessage: (m) => this._handle(m)
    });
    this.loops.fut.start();
  }

  _ensureRest() {
    if (this.restTimer) return;
    this._pollFapi();
    this.restTimer = setInterval(() => this._pollFapi(), 60000);
  }

  /* funding rate for the whole universe in one call, open interest per symbol;
     both endpoints allow this origin (access-control-allow-origin: *) */
  async _pollFapi() {
    if (!this.symbols.length) return;
    try {
      const all = await getJSON('https://fapi.binance.com/fapi/v1/premiumIndex', 8000);
      if (!Array.isArray(all)) throw new Error('bad premiumIndex payload');
      const want = new Set(this.symbols);
      let n = 0;
      for (const r of all) {
        if (!r || !want.has(r.symbol)) continue;
        const rate = +r.lastFundingRate;
        if (!Number.isFinite(rate)) continue;
        n += 1;
        this.emit('funding', {
          symbol: r.symbol, rate, mark: +r.markPrice, next: +r.nextFundingTime,
          ts: +r.time || nowMs(), source: 'binance', via: 'rest'
        });
      }
      if (!n) throw new Error('no universe symbols in premiumIndex');
    } catch (e) {
      this.emit('rest-error', { source: 'binance', what: 'FUNDING RATE', error: String((e && e.message) || e) });
    }

    try {
      const rows = await Promise.all(this.symbols.map((s) =>
        getJSON('https://fapi.binance.com/fapi/v1/openInterest?symbol=' + encodeURIComponent(s), 8000)
          .then((r) => ({ symbol: s, oi: +r.openInterest, ts: +r.time || nowMs() }))
          .catch(() => null)
      ));
      let n = 0;
      for (const r of rows) {
        if (!r || !Number.isFinite(r.oi) || r.oi <= 0) continue;
        n += 1;
        this.emit('openInterest', { symbol: r.symbol, oi: r.oi, ts: r.ts, source: 'binance' });
      }
      if (!n) throw new Error('no open interest returned');
    } catch (e) {
      this.emit('rest-error', { source: 'binance', what: 'OPEN INTEREST', error: String((e && e.message) || e) });
    }
  }

  _handle(msg) {
    if (!msg) return;
    const d = msg.data || msg;
    if (!d) return;
    const ts = d.E || d.T || nowMs();

    if (d.e === '24hrTicker') {
      this.emit('ticker', {
        symbol: d.s, price: +d.c, pct: +d.P,
        high: +d.h, low: +d.l, volume: +d.v, quoteVolume: +d.q,
        ts
      });
      return;
    }
    if (d.e === 'kline' && d.k) {
      const k = d.k;
      this.emit('kline', {
        symbol: d.s,
        t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v,
        closed: !!k.x, ts
      });
      return;
    }
    if (d.e === 'aggTrade') {
      this.emit('trade', {
        symbol: d.s, price: +d.p, qty: +d.q,
        side: d.m ? 'sell' : 'buy', ts: d.T || ts, source: this.id
      });
      return;
    }
    if (d.e === 'depthUpdate' || (!d.e && d.bids && d.asks)) {
      this.emit('book', {
        symbol: d.s || (msg.stream ? msg.stream.split('@')[0].toUpperCase() : ''),
        bids: (d.bids || []).map((r) => [+r[0], +r[1]]),
        asks: (d.asks || []).map((r) => [+r[0], +r[1]]),
        snapshot: true, ts, source: this.id
      });
      return;
    }
    if (d.e === 'markPriceUpdate') {
      this.emit('funding', { symbol: d.s, rate: +d.r, mark: +d.p, next: d.T, ts, source: this.id });
      return;
    }
    if (d.e === 'forceOrder' && d.o) {
      const o = d.o;
      const price = +o.ap || +o.p;
      const qty = +o.q;
      this.emit('liquidation', {
        symbol: o.s,
        side: o.S === 'SELL' ? 'long' : 'short',
        price, qty, notional: price * qty,
        ts: o.T || ts, source: this.id
      });
    }
  }

  async klines(symbol, tf, limit = 900) {
    const iv = BINANCE_IV[tf];
    if (!iv) return null;
    const url = BIN_REST + '/api/v3/klines?symbol=' + encodeURIComponent(symbol) +
      '&interval=' + iv + '&limit=' + Math.min(1000, limit);
    const rows = await getJSON(url);
    if (!Array.isArray(rows) || !rows.length) throw new Error('no kline rows');
    return rows.map((r) => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }));
  }
}

/* ============================================================ BYBIT ==== */

const BYBIT_WS = 'wss://stream.bybit.com/v5/public/spot';
const BYBIT_REST = 'https://api.bybit.com';

export class BybitSource extends Emitter {
  constructor() {
    super();
    this.id = 'bybit';
    this.label = 'BYBIT';
    this.state = 'idle';
    this.symbols = [];
    this.focus = null;
    this.loop = null;
    this.books = new Map();
    this.sawTicker = 0;
    this.sawRest = 0;
    this.watchdog = null;
    this.restTimer = null;
    this.restFailed = false;
    this.stopped = false;
    this.streamsOpened = false;
    this.rejections = 0;
    this.lastBatch = [];
    this.catalogTimer = null;
    this.catalog = { state: 'unchecked', checkedAt: 0, supported: null, unsupported: [], error: null };
  }
  statusText() {
    if (this.state === 'open') return 'CONNECTED';
    if (this.state === 'connecting') return 'CONNECTING';
    if (this.state === 'closed' || this.state === 'error') return 'DISCONNECTED';
    return this.state.toUpperCase();
  }
  start(symbols, focus) {
    this.symbols = symbols.slice();
    this.focus = focus;
    this.stopped = false;
    this._ensureRest();
    this._ensureCatalog();
  }
  stop() {
    this.stopped = true;
    this.streamsOpened = false;
    if (this.loop) this.loop.stop();
    if (this.restTimer) { clearInterval(this.restTimer); this.restTimer = null; }
    if (this.catalogTimer) { clearInterval(this.catalogTimer); this.catalogTimer = null; }
  }
  setFocus(symbol) {
    if (!symbol || symbol === this.focus) return;
    this.focus = symbol;
    if (this.loop) this.loop.restart();
  }
  _ensureRest() {
    if (this.restTimer) return;
    this._pollTickers();
    this.restTimer = setInterval(() => this._pollTickers(), 5000);
  }

  /* spot tickers for the whole universe in one call; this keeps the
     cross-exchange comparison live even when the ticker subscription is silent */
  async _pollTickers() {
    if (!this.symbols.length) return;
    try {
      const d = await getJSON(BYBIT_REST + '/v5/market/tickers?category=spot', 8000);
      const list = d && d.result && Array.isArray(d.result.list) ? d.result.list : [];
      if (!list.length) throw new Error('no spot tickers returned');
      const want = new Set(this.symbols);
      const ts = +d.time || nowMs();
      let n = 0;
      for (const t of list) {
        if (!t || !want.has(t.symbol)) continue;
        const price = +t.lastPrice;
        if (!Number.isFinite(price) || price <= 0) continue;
        n += 1;
        this.emit('ticker', {
          symbol: t.symbol, price, pct: (+t.price24hPcnt) * 100,
          high: +t.highPrice24h, low: +t.lowPrice24h,
          volume: +t.volume24h, quoteVolume: +t.turnover24h,
          ts, via: 'rest'
        });
      }
      if (!n) throw new Error('no universe symbols in spot tickers');
      this.sawRest += n;
      if (this.restFailed) {
        this.restFailed = false;
        if (this.state === 'open') this.emit('status', { source: this.id, kind: 'core', state: 'open' });
      }
    } catch (e) {
      if (this.restFailed) return;
      this.restFailed = true;
      if (this.sawTicker > 0) return;
      this.emit('status', {
        source: this.id, kind: 'core', state: 'error',
        error: 'BYBIT TICKERS REST — ' + String((e && e.message) || e)
      });
    }
  }

  /* The Bybit spot instrument catalog is authoritative. A symbol Bybit has
     delisted (TONUSDT after the Toncoin -> Gram rebrand) must never be
     subscribed: one rejected argument can take the whole socket batch down with
     it. Until the catalog resolves, no subscription is opened at all. */
  _ensureCatalog() {
    if (this.catalogTimer) return;
    this._pollInstruments();
    this.catalogTimer = setInterval(() => this._pollInstruments(), 300000);
  }

  async _pollInstruments() {
    try {
      const d = await getJSON(BYBIT_REST + '/v5/market/instruments-info?category=spot', 9000);
      const list = d && d.result && Array.isArray(d.result.list) ? d.result.list : null;
      if (!list) throw new Error('bad instruments-info payload');
      this.applyCatalog(list);
    } catch (e) {
      this.catalog.state = 'unavailable';
      this.catalog.checkedAt = nowMs();
      this.catalog.error = String((e && e.message) || e);
      this.emit('instruments', this.coverage());
      this.emit('status', {
        source: this.id, kind: 'catalog', state: 'error',
        error: 'BYBIT INSTRUMENT CATALOG — ' + this.catalog.error
      });
    } finally {
      this._openStreams();
    }
  }

  /* pure: apply a catalog payload (or a deterministic fixture) without network */
  applyCatalog(list) {
    const rows = Array.isArray(list) ? list : [];
    const supported = new Set();
    for (const r of rows) {
      if (!r) continue;
      const symbol = String(r.symbol || r).toUpperCase();
      if (!symbol) continue;
      const status = r.status === undefined ? 'Trading' : String(r.status);
      if (status === 'Trading') supported.add(symbol);
    }
    this.catalog.state = supported.size ? 'ready' : 'empty';
    this.catalog.checkedAt = nowMs();
    this.catalog.error = null;
    this.catalog.supported = supported;
    this.catalog.unsupported = this.symbols.filter((s) => !supported.has(s));
    this.emit('instruments', this.coverage());
    if (!this.catalog.unsupported.length) {
      this.emit('status', { source: this.id, kind: 'catalog', state: 'open' });
    } else {
      const all = this.catalog.unsupported.length === this.symbols.length;
      this.emit('status', {
        source: this.id, kind: 'catalog', state: all ? 'error' : 'partial',
        error: 'BYBIT SPOT NOT LISTED — NOT SUBSCRIBED: ' + this.catalog.unsupported.join(', ')
      });
    }
    this.streamsOpened = false;
    this._openStreams();
    return this.catalog;
  }

  coverage() {
    const supported = this.catalog.supported;
    return {
      source: this.id,
      catalog: this.catalog.state,
      checkedAt: this.catalog.checkedAt,
      /* how many of THIS universe's symbols the venue lists, not the venue's
         whole catalog size — the two must never be printed as a fraction */
      supported: supported ? this.symbols.filter((s) => supported.has(s)).length : 0,
      universe: this.symbols.length,
      venueInstruments: supported ? supported.size : 0,
      unsupported: this.catalog.unsupported.slice(),
      error: this.catalog.error
    };
  }

  _subscribable() {
    const supported = this.catalog.supported;
    if (!supported) return this.symbols.slice();
    return this.symbols.filter((s) => supported.has(s));
  }

  _openStreams() {
    if (this.stopped || this.streamsOpened || !this.symbols.length) return;
    this.streamsOpened = true;
    this._ensure();
  }

  /* a rejected subscribe names the offending argument when Bybit echoes it;
     without an echo the batch that was just sent is the rejected one */
  _rejectArgs(args, why) {
    const list = Array.isArray(args) && args.length ? args : this.lastBatch;
    const supported = this.catalog.supported || new Set(this.symbols);
    const bad = [];
    for (const arg of list) {
      const parts = String(arg).split('.');
      const symbol = (parts[parts.length - 1] || '').toUpperCase();
      if (!symbol || !this.symbols.includes(symbol)) continue;
      if (supported.delete(symbol)) bad.push(symbol);
      if (this.catalog.unsupported.indexOf(symbol) < 0) this.catalog.unsupported.push(symbol);
    }
    if (!bad.length) {
      this.emit('status', { source: this.id, kind: 'core', state: 'error', error: 'BYBIT ' + why });
      return;
    }
    this.catalog.state = supported.size ? 'ready' : 'empty';
    this.catalog.checkedAt = nowMs();
    this.catalog.supported = supported;
    this.emit('instruments', this.coverage());
    this.emit('status', {
      source: this.id, kind: 'catalog', state: supported.size ? 'partial' : 'error',
      error: 'BYBIT REJECTED SUBSCRIPTION (' + why + ') — NOT SUBSCRIBED: ' + bad.join(', ')
    });
  }

  _args() {
    const usable = this._subscribable();
    const args = [];
    for (const s of usable) args.push('tickers.' + s, 'kline.1.' + s);
    if (this.focus && usable.indexOf(this.focus) >= 0) {
      args.push('publicTrade.' + this.focus, 'orderbook.50.' + this.focus);
    }
    return args;
  }
  _ensure() {
    if (this.loop) { this.loop.restart(); return; }
    this.loop = new WSLoop({
      url: () => BYBIT_WS,
      ping: () => JSON.stringify({ op: 'ping' }),
      pingMs: 20000,
      onStatus: (st) => {
        this.state = st;
        this.emit('status', { source: this.id, kind: 'core', state: st });
        if (st === 'open') {
          this.sawTicker = 0;
          if (this.watchdog) clearTimeout(this.watchdog);
          this.watchdog = setTimeout(() => {
            if (this.sawTicker > 0 || this.sawRest > 0) return;
            this.emit('status', {
              source: this.id, kind: 'core', state: 'error',
              error: 'BYBIT CONNECTED BUT NO TICKER DATA — SUBSCRIPTION NOT DELIVERING'
            });
          }, 11000);
        }
      },
      onOpen: (ws) => {
        const all = this._args();
        let i = 0;
        const sendBatch = () => {
          if (i >= all.length) return;
          const batch = all.slice(i, i + 10);
          i += 10;
          this.lastBatch = batch;
          try { if (ws.readyState === 1) ws.send(JSON.stringify({ op: 'subscribe', args: batch })); }
          catch (e) { /* ignore */ }
          if (i < all.length) setTimeout(sendBatch, 140);
        };
        setTimeout(sendBatch, 40);
      },
      onMessage: (m) => this._handle(m)
    });
    this.loop.start();
  }
  _handle(m) {
    if (!m || !m.topic) {
      if (m && m.op === 'ping' && this.loop) this.loop.send({ op: 'pong' });
      if (m && m.op === 'subscribe' && m.success === false) {
        const why = m.ret_msg || 'subscription rejected';
        this._rejectArgs(m.args, why);
        if (this.rejections < 2 && this._subscribable().length) {
          this.rejections += 1;
          setTimeout(() => { if (!this.stopped && this.loop) this.loop.restart(); }, 400);
        }
      }
      return;
    }
    const topic = m.topic;
    const ts = m.ts || nowMs();
    const parts = topic.split('.');
    const kind = parts[0];

    if (kind === 'kline') {
      const arr = Array.isArray(m.data) ? m.data : [m.data];
      for (const k of arr) {
        if (!k) continue;
        this.emit('kline', {
          symbol: k.symbol || parts[2],
          t: +k.start, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: +k.volume,
          closed: !!k.confirm, ts
        });
      }
      return;
    }
    if (kind === 'tickers') {
      const list = Array.isArray(m.data) ? m.data : [m.data || {}];
      for (const d of list) {
        const sym = d.symbol || parts[1];
        if (!sym) continue;
        const price = +d.lastPrice;
        if (!Number.isFinite(price)) continue;
        this.sawTicker += 1;
        this.emit('ticker', {
          symbol: sym, price, pct: (+d.price24hPcnt) * 100,
          high: +d.highPrice24h, low: +d.lowPrice24h,
          volume: +d.volume24h, quoteVolume: +d.turnover24h, ts
        });
      }
      return;
    }
    if (kind === 'publicTrade') {
      const arr = Array.isArray(m.data) ? m.data : [m.data];
      for (const t of arr) {
        if (!t) continue;
        this.emit('trade', {
          symbol: t.s || parts[1], price: +t.p, qty: +t.v,
          side: t.S === 'Buy' ? 'buy' : 'sell', ts: +t.T || ts, source: this.id
        });
      }
      return;
    }
    if (kind === 'orderbook') {
      const sym = parts[2];
      const d = m.data || {};
      let book = this.books.get(sym);
      if (!book || m.type === 'snapshot') { book = { bids: new Map(), asks: new Map() }; this.books.set(sym, book); }
      for (const [p, q] of (d.b || [])) {
        const k = String(p), sz = +q;
        if (sz <= 0) book.bids.delete(k); else book.bids.set(k, sz);
      }
      for (const [p, q] of (d.a || [])) {
        const k = String(p), sz = +q;
        if (sz <= 0) book.asks.delete(k); else book.asks.set(k, sz);
      }
      const bids = Array.from(book.bids.entries()).map((e) => [+e[0], e[1]]).sort((a, b) => b[0] - a[0]).slice(0, 20);
      const asks = Array.from(book.asks.entries()).map((e) => [+e[0], e[1]]).sort((a, b) => a[0] - b[0]).slice(0, 20);
      this.emit('book', { symbol: sym, bids, asks, snapshot: m.type === 'snapshot', ts, source: this.id });
    }
  }
  async klines(symbol, tf, limit = 900) {
    const iv = BYBIT_IV[tf];
    if (!iv) return null;
    const url = BYBIT_REST + '/v5/market/kline?category=spot&symbol=' + encodeURIComponent(symbol) +
      '&interval=' + iv + '&limit=' + Math.min(1000, limit);
    const payload = await getJSON(url);
    const list = payload && payload.result && payload.result.list;
    if (!Array.isArray(list) || !list.length) throw new Error('no kline rows');
    const out = list.map((r) => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }));
    out.sort((a, b) => a.t - b.t);
    return out;
  }
}

/* ================================================== GLOBAL MKT (CG) ==== */

export class GlobalSource extends Emitter {
  constructor() {
    super();
    this.id = 'coingecko';
    this.label = 'COINGECKO';
    this.state = 'idle';
    this.timer = null;
    this.failures = 0;
  }
  statusText() {
    if (this.state === 'open') return 'CONNECTED';
    if (this.state === 'error') return 'DEGRADED';
    return this.state.toUpperCase();
  }
  start() {
    if (this.timer) return;
    this._poll();
    this.timer = setInterval(() => this._poll(), 120000);
  }
  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
  async _poll() {
    try {
      const d = await getJSON('https://api.coingecko.com/api/v3/global', 12000);
      const g = d && d.data;
      if (!g || !g.total_market_cap) throw new Error('bad global payload');
      this.state = 'open';
      this.failures = 0;
      this.emit('global', {
        mcap: g.total_market_cap.usd,
        volume: g.total_volume.usd,
        btcDom: g.market_cap_percentage.btc,
        ethDom: g.market_cap_percentage.eth,
        active: g.active_cryptocurrencies,
        ts: g.updated_at ? g.updated_at * 1000 : nowMs(),
        source: this.id
      });
      this.emit('status', { source: this.id, kind: 'core', state: 'open' });
    } catch (err) {
      this.failures++;
      this.state = 'error';
      this.emit('status', { source: this.id, kind: 'core', state: 'error', error: String((err && err.message) || err) });
    }
  }
}
