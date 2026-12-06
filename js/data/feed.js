// REYBOT — market feed. Connects the exchange sources, keeps the live market
// state, aggregates candles, tracks staleness and health.
// Rule: never replace live data with stale data silently, never invent data.

import { bus, nowMs, isNum, stdev, log } from '../core.js';
import {
  SYMBOLS, TF, AGG_TF, SUB_TF, REST_TF, metaOf,
  BinanceSource, BybitSource, GlobalSource, disp
} from './sources.js';

const STALE_QUOTE = 20000;   // 20s without a tick -> stale
const STALE_BOOK = 6000;     // 6s without a book update -> stale
const STALE_DERIV = 90000;   // 90s: funding/OI are polled every 60s, one missed poll = stale
const MAX_TRADES = 800;

/* ------------------------------------------------------------------ */

export class Series {
  constructor(symbol, tf) {
    this.symbol = symbol;
    this.tf = tf;
    this.candles = [];
    this.source = '—';
    this.state = 'empty';
    this.updated = 0;
    this.seedT = 0;
    this.lastMinute = null;
  }
  get last() { return this.candles.length ? this.candles[this.candles.length - 1] : null; }
  get count() { return this.candles.length; }

  setHistory(candles, source, state) {
    this.candles = (candles || []).filter((c) => c &&
      isNum(c.t) && isNum(c.o) && isNum(c.h) && isNum(c.l) && isNum(c.c) && isNum(c.v) &&
      c.o > 0 && c.h > 0 && c.l > 0 && c.c > 0 && c.v >= 0 && c.h >= Math.max(c.o, c.c, c.l) && c.l <= Math.min(c.o, c.c, c.h)
    ).map((c) => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v }));
    this.source = source;
    this.state = state || (this.candles.length ? 'ready' : 'empty');
    this.updated = nowMs();
    const last = this.last;
    this.seedT = last ? last.t : 0;
    this.lastMinute = this.tf === '1m' && last ? { t: last.t, v: last.v } : null;
  }

  /* aggregate a incoming 1m candle into this series' timeframe */
  onMinute(m) {
    if (!m || !isNum(m.c)) return false;
    if (!this.candles.length) {
      const ms0 = TF[this.tf] || 60000;
      const b0 = Math.floor(m.t / ms0) * ms0;
      this.candles.push({ t: b0, o: m.o, h: m.h, l: m.l, c: m.c, v: m.v });
      this.seedT = b0;
      this.lastMinute = { t: m.t, v: m.v };
      this.updated = nowMs();
      this.state = 'ready';
      return true;
    }
    const ms = TF[this.tf] || 60000;
    const b = Math.floor(m.t / ms) * ms;
    const last = this.last;
    if (b < last.t) return false;
    const prev = this.lastMinute;
    let dv = 0;
    if (prev && prev.t === m.t) {
      dv = Math.max(0, m.v - prev.v);
    } else if (prev) {
      dv = m.v;
    } else {
      dv = b === this.seedT ? 0 : m.v;
    }
    this.lastMinute = { t: m.t, v: m.v };
    if (b > last.t) {
      this.candles.push({ t: b, o: m.o, h: m.h, l: m.l, c: m.c, v: dv });
      if (this.candles.length > 6000) this.candles.splice(0, this.candles.length - 5000);
    } else {
      if (m.h > last.h) last.h = m.h;
      if (m.l < last.l) last.l = m.l;
      last.c = m.c;
      last.v += dv;
    }
    this.updated = nowMs();
    this.state = 'ready';
    return true;
  }

  /* build sub-minute candles from real trade prints */
  onTrade(trade) {
    const ms = TF[this.tf];
    if (!ms || !trade) return false;
    const b = Math.floor(trade.ts / ms) * ms;
    const last = this.last;
    const px = trade.price;
    if (!isNum(px)) return false;
    if (!last) {
      this.candles.push({ t: b, o: px, h: px, l: px, c: px, v: trade.qty || 0 });
      this.source = 'trades';
      this.state = 'accumulating';
      this.updated = trade.ts;
      return true;
    }
    if (b < last.t) return false;
    if (b > last.t) {
      this.candles.push({ t: b, o: px, h: px, l: px, c: px, v: trade.qty || 0 });
      if (this.candles.length > 1200) this.candles.shift();
    } else {
      if (px > last.h) last.h = px;
      if (px < last.l) last.l = px;
      last.c = px;
      last.v += trade.qty || 0;
    }
    this.source = 'trades';
    this.state = 'accumulating';
    this.updated = trade.ts;
    return true;
  }
}

/* ------------------------------------------------------------------ */

export class Feed {
  constructor() {
    this.symbols = SYMBOLS.slice();
    this.focus = 'BTCUSDT';
    this.tf = '1m';
    this.candleSource = new Map(this.symbols.map((symbol) => [symbol, 'binance']));

    this.raw = new Map();       // `${source}:${symbol}` -> quote
    this.booksRaw = new Map();  // `${source}:${symbol}` -> book
    this.fundingRaw = new Map();
    this.oiRaw = new Map();
    this.global = null;
    this.liquidations = [];
    this.trades = new Map();    // symbol -> ring of prints
    this.m1 = new Map();        // symbol -> 1m Series
    this.cache = new Map();     // `${symbol}|${tf}` -> Series
    this.poll = new Map();      // `${symbol}|${tf}` -> interval id

    this.status = { binance: 'idle', bybit: 'idle', coingecko: 'idle' };
    this.preferred = 'binance';
    this.errors = [];
    this.lastError = new Map();   // source -> { text, ts } for log de-duplication
    this.catalogs = new Map();    // source -> instruments coverage
    this.startedAt = 0;
    this.lastEventAt = 0;
    this.booted = false;

    this.binance = new BinanceSource();
    this.bybit = new BybitSource();
    this.cg = new GlobalSource();
    this._wire();
  }

  /* ------------------------------------------------------------ wiring */

  _wire() {
    for (const src of [this.binance, this.bybit, this.cg]) {
      src.on('status', (st) => {
        if (st.kind === 'core') this.status[st.source] = st.state;
        if (st.error) this._err(st.source, st.error);
        bus.emit('status', this.status);
        if (st.state === 'open' && st.kind === 'core' && src.id !== 'coingecko') {
          this._healActive();
        }
      });
    }
    this.binance.on('ticker', (q) => this._quote(Object.assign({}, q, { source: 'binance' })));
    this.bybit.on('ticker', (q) => this._quote(Object.assign({}, q, { source: 'bybit' })));
    this.binance.on('kline', (k) => this._kline(Object.assign({}, k, { source: 'binance' })));
    this.bybit.on('kline', (k) => this._kline(Object.assign({}, k, { source: 'bybit' })));
    this.binance.on('trade', (t) => this._trade(t));
    this.bybit.on('trade', (t) => this._trade(t));
    this.binance.on('book', (b) => this._book(b));
    this.bybit.on('book', (b) => this._book(b));
    this.binance.on('funding', (f) => this._funding(f));
    this.binance.on('liquidation', (l) => this._liquidation(l));
    this.binance.on('openInterest', (o) => this._oi(o));
    this.binance.on('rest-error', (r) => this._err(r.source, r.what + ' — ' + r.error));
    this.bybit.on('instruments', (c) => this._instruments(c));
    this.cg.on('global', (g) => { this.global = g; bus.emit('global', g); });
  }

  /* One record and one ER log line per DISTINCT source error, so the status-bar
     ERR count always equals the number of ER lines in the LOG panel. The same
     failure repeating only refreshes that record's timestamp. */
  _err(source, message) {
    const text = String(message);
    const now = nowMs();
    const key = source + '|' + text;
    const known = this.lastError.get(key);
    if (known) {
      known.ts = now;
      bus.emit('source-error', { source, message: text, ts: now });
      return;
    }
    const rec = { source, message: text, ts: now };
    this.errors.push(rec);
    this.lastError.set(key, rec);
    if (this.errors.length > 120) {
      const dropped = this.errors.shift();
      this.lastError.delete(dropped.source + '|' + dropped.message);
    }
    log('er', source + ' · ' + text);
    bus.emit('source-error', rec);
  }

  _instruments(c) {
    if (!c || !c.source) return;
    this.catalogs.set(c.source, c);
    bus.emit('coverage', c);
  }

  catalog(source) { return this.catalogs.get(source) || null; }

  /* ----------------------------------------------------------- lifecycle */

  async bootstrap(onStage) {
    this.startedAt = nowMs();
    const stage = onStage || (() => {});

    this.binance.start(this.symbols, this.focus);
    this.bybit.start(this.symbols, this.focus);
    this.cg.start();
    stage('sources');

    const jobs = [];
    for (const sym of this.symbols) {
      const s = new Series(sym, '1m');
      this.m1.set(sym, s);
      s.state = 'loading';
      jobs.push(this._fetchHistory(s));
    }
    await Promise.all(jobs);
    stage('history');

    await this.loadSeries(this.focus, this.tf);
    stage('chart');

    this.booted = true;
    bus.emit('boot', { done: true });
  }

  stop() {
    this.binance.stop();
    this.bybit.stop();
    this.cg.stop();
    for (const id of this.poll.values()) clearInterval(id);
    this.poll.clear();
  }

  /* ------------------------------------------------------------- quotes */

  _quote(q) {
    if (!q || !this.symbols.includes(q.symbol) || !isNum(q.price) || q.price <= 0 ||
        !isNum(q.ts) || q.ts <= 0 || q.ts > nowMs() + 60000) return;
    const source = q.source || 'binance';
    if (source !== 'binance' && source !== 'bybit') return;
    const key = source + ':' + q.symbol;
    const previous = this.raw.get(key);
    if (previous && q.ts < previous.ts) return;
    const rec = Object.assign({}, q, { source });
    for (const field of ['pct', 'high', 'low', 'volume', 'quoteVolume']) {
      if (!isNum(rec[field]) || ((field === 'high' || field === 'low' || field === 'volume' || field === 'quoteVolume') && rec[field] < 0)) rec[field] = NaN;
    }
    if (isNum(rec.high) && isNum(rec.low) && rec.high < rec.low) { rec.high = NaN; rec.low = NaN; }
    this.raw.set(key, rec);
    this.lastEventAt = nowMs();
    bus.emit('quotes', rec.symbol);
  }

  rawQuote(source, symbol) { return this.raw.get(source + ':' + symbol) || null; }
  rawBook(source, symbol) { return this.booksRaw.get(source + ':' + symbol) || null; }

  quote(symbol) {
    const now = nowMs();
    let best = null;
    let bestScore = Infinity;
    for (const src of ['binance', 'bybit']) {
      const q = this.raw.get(src + ':' + symbol);
      if (!q) continue;
      const age = Math.max(0, now - q.ts);
      const score = (age > STALE_QUOTE ? 1e9 : 0) + age;
      if (score < bestScore) { bestScore = score; best = q; }
    }
    if (best) {
      const age = Math.max(0, now - best.ts);
      return Object.assign({}, best, { age, stale: age > STALE_QUOTE });
    }
    // no live quote: fall back to the last known candle, explicitly stale
    const m1 = this.m1.get(symbol);
    const last = m1 && m1.last;
    if (last) {
      return {
        symbol, price: last.c, pct: NaN, high: last.h, low: last.l,
        volume: last.v, quoteVolume: NaN, ts: last.t,
        source: m1.source, age: Math.max(0, now - last.t), stale: true
      };
    }
    return null;
  }

  /* -------------------------------------------------------------- books */

  _book(b) {
    if (!b || !this.symbols.includes(b.symbol) || !isNum(b.ts) || b.ts <= 0 || b.ts > nowMs() + 60000) return;
    const source = b.source || 'binance';
    if (source !== 'binance' && source !== 'bybit') return;
    const normalize = (levels, descending) => (Array.isArray(levels) ? levels : [])
      .filter((row) => Array.isArray(row) && isNum(row[0]) && isNum(row[1]) && row[0] > 0 && row[1] > 0)
      .map((row) => [row[0], row[1]])
      .sort((a, c) => descending ? c[0] - a[0] : a[0] - c[0])
      .slice(0, 20);
    const bids = normalize(b.bids, true);
    const asks = normalize(b.asks, false);
    if (!bids.length || !asks.length || bids[0][0] >= asks[0][0]) return;
    const key = source + ':' + b.symbol;
    const previous = this.booksRaw.get(key);
    if (previous && b.ts < previous.ts) return;
    const rec = Object.assign({}, b, { source, bids, asks });
    this.booksRaw.set(key, rec);
    this.lastEventAt = nowMs();
    bus.emit('book', rec.symbol);
  }

  book(symbol) {
    const now = nowMs();
    let best = null;
    let bestScore = Infinity;
    for (const src of ['binance', 'bybit']) {
      const b = this.booksRaw.get(src + ':' + symbol);
      if (!b) continue;
      const age = Math.max(0, now - b.ts);
      const score = (age > STALE_BOOK ? 1e9 : 0) + age;
      if (score < bestScore) { bestScore = score; best = b; }
    }
    if (!best) return null;
    const age = Math.max(0, now - best.ts);
    return Object.assign({}, best, { age, stale: age > STALE_BOOK });
  }

  /* ------------------------------------------------------------ funding */

  _funding(f) {
    if (!f || !this.symbols.includes(f.symbol) || !isNum(f.rate) || !isNum(f.ts) || f.ts <= 0 || f.ts > nowMs() + 60000) return;
    this.fundingRaw.set((f.source || 'binance') + ':' + f.symbol, f);
    bus.emit('funding', f.symbol);
  }

  funding(symbol) {
    for (const src of ['binance', 'bybit']) {
      const f = this.fundingRaw.get(src + ':' + symbol);
      if (!f || !isNum(f.rate)) continue;
      const age = Math.max(0, nowMs() - f.ts);
      return Object.assign({}, f, { age, stale: age > STALE_DERIV });
    }
    return null;
  }

  fundingCount() {
    let n = 0;
    const now = nowMs();
    for (const f of this.fundingRaw.values()) {
      if (!isNum(f.rate) || now - f.ts > STALE_DERIV) continue;
      n += 1;
    }
    return n;
  }

  fundingStaleCount() {
    let n = 0;
    const now = nowMs();
    for (const f of this.fundingRaw.values()) {
      if (isNum(f.rate) && now - f.ts > STALE_DERIV) n += 1;
    }
    return n;
  }

  /* ------------------------------------------------------- open interest */

  _oi(o) {
    if (!o || !this.symbols.includes(o.symbol) || !isNum(o.oi) || o.oi <= 0 || !isNum(o.ts) || o.ts <= 0 || o.ts > nowMs() + 60000) return;
    this.oiRaw.set((o.source || 'binance') + ':' + o.symbol, o);
    bus.emit('open-interest', o.symbol);
  }

  openInterest(symbol) {
    const o = this.oiRaw.get('binance:' + symbol);
    if (!o || !isNum(o.oi)) return null;
    const age = Math.max(0, nowMs() - o.ts);
    return Object.assign({}, o, { age, stale: age > STALE_DERIV });
  }

  openInterestCount() {
    let n = 0;
    const now = nowMs();
    for (const o of this.oiRaw.values()) {
      if (!isNum(o.oi) || now - o.ts > STALE_DERIV) continue;
      n += 1;
    }
    return n;
  }

  openInterestStaleCount() {
    let n = 0;
    const now = nowMs();
    for (const o of this.oiRaw.values()) {
      if (isNum(o.oi) && now - o.ts > STALE_DERIV) n += 1;
    }
    return n;
  }

  /* ------------------------------------------------------- liquidations */

  _liquidation(l) {
    if (!l || !this.symbols.includes(l.symbol) || (l.side !== 'long' && l.side !== 'short') ||
        !isNum(l.price) || l.price <= 0 || !isNum(l.qty) || l.qty <= 0 || !isNum(l.ts) || l.ts <= 0 || l.ts > nowMs() + 60000) return;
    const clean = Object.assign({}, l, { notional: l.price * l.qty });
    if (!isNum(clean.notional) || clean.notional <= 0) return;
    this.liquidations.push(clean);
    if (this.liquidations.length > 400) this.liquidations.shift();
    this.lastEventAt = nowMs();
    bus.emit('liquidation', clean);
  }

  liquidationSum(ms) {
    const since = nowMs() - (ms || 3600000);
    let s = 0;
    for (const l of this.liquidations) if (l.ts >= since && isNum(l.notional)) s += l.notional;
    return s;
  }

  /* ------------------------------------------------------------ prints */

  _trade(t) {
    if (!t || !this.symbols.includes(t.symbol) || (t.source !== 'binance' && t.source !== 'bybit') ||
        (t.side !== 'buy' && t.side !== 'sell') || !isNum(t.price) || t.price <= 0 ||
        !isNum(t.qty) || t.qty <= 0 || !isNum(t.ts) || t.ts <= 0 || t.ts > nowMs() + 60000) return;
    const source = this.candleSource.get(t.symbol);
    if (source && source !== t.source) return;
    let ring = this.trades.get(t.symbol);
    if (!ring) { ring = []; this.trades.set(t.symbol, ring); }
    if (ring.length && t.ts < ring[ring.length - 1].ts) return;
    ring.push(t);
    if (ring.length > MAX_TRADES) ring.splice(0, ring.length - MAX_TRADES);
    this.lastEventAt = nowMs();
    if (t.symbol === this.focus) {
      for (const s of this.cache.values()) {
        if (s.symbol === t.symbol && SUB_TF.has(s.tf)) s.onTrade(t);
      }
      bus.emit('flow', t.symbol);
    }
  }

  recentTrades(symbol, sinceMs) {
    const ring = this.trades.get(symbol) || [];
    if (!sinceMs) return ring.slice();
    return ring.filter((t) => t.ts >= sinceMs);
  }

  /* ------------------------------------------------------------- kline */

  _kline(k) {
    if (!k || !this.symbols.includes(k.symbol) || !isNum(k.t) || k.t <= 0 || k.t > nowMs() + 60000 ||
        !isNum(k.o) || !isNum(k.h) || !isNum(k.l) || !isNum(k.c) || !isNum(k.v) ||
        k.o <= 0 || k.h <= 0 || k.l <= 0 || k.c <= 0 || k.v < 0 ||
        k.h < Math.max(k.o, k.c, k.l) || k.l > Math.min(k.o, k.c, k.h)) return;
    const sym = k.symbol;
    const source = k.source || 'binance';
    if (source !== 'binance' && source !== 'bybit') return;
    const selected = this.candleSource.get(sym);
    if (selected && source !== selected) return;
    if (!selected) this.candleSource.set(sym, source);
    this.lastEventAt = nowMs();
    const tick = { t: k.t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v };

    let m1 = this.m1.get(sym);
    if (!m1) { m1 = new Series(sym, '1m'); this.m1.set(sym, m1); }
    m1.onMinute(tick);

    for (const s of this.cache.values()) {
      if (s.symbol === sym && s.tf !== '1m' && AGG_TF.has(s.tf)) s.onMinute(tick);
    }

    if (sym === this.focus) {
      const active = this.activeSeries;
      if (active) bus.emit('series', { symbol: sym, tf: active.tf });
      bus.emit('series', { symbol: sym, tf: '1m' });
    }
    bus.emit('tick', { symbol: sym });
  }

  /* ------------------------------------------------------------- series */

  series1m(symbol) { return this.m1.get(symbol) || null; }

  meta(symbol) { return metaOf(symbol); }

  get activeSeries() {
    if (this.tf === '1m') return this.m1.get(this.focus) || null;
    return this.cache.get(this.focus + '|' + this.tf) || null;
  }

  series(symbol, tf) { return this.cache.get(symbol + '|' + tf) || null; }

  async loadSeries(symbol, tf) {
    if (tf === '1m') {
      let m1 = this.m1.get(symbol);
      if (!m1) { m1 = new Series(symbol, '1m'); this.m1.set(symbol, m1); }
      if (!m1.candles.length) {
        m1.state = 'loading';
        bus.emit('series', { symbol, tf });
        await this._fetchHistory(m1);
      }
      return m1;
    }
    const key = symbol + '|' + tf;
    const existing = this.cache.get(key);
    if (existing && existing.candles.length) {
      if (REST_TF.has(tf)) this._ensurePoll(existing);
      return existing;
    }
    const s = existing || new Series(symbol, tf);
    this.cache.set(key, s);

    if (SUB_TF.has(tf)) {
      const ring = this.trades.get(symbol) || [];
      s.setHistory([], 'trades', ring.length ? 'accumulating' : 'waiting');
      for (const t of ring) s.onTrade(t);
      bus.emit('series', { symbol, tf });
      return s;
    }

    s.state = 'loading';
    bus.emit('series', { symbol, tf });
    await this._fetchHistory(s);
    this._ensurePoll(s);
    return s;
  }

  async _fetchHistory(s) {
    const order = this.preferred === 'bybit' ? ['bybit', 'binance'] : ['binance', 'bybit'];
    const limit = s.tf === '1m' ? 1000 : 800;
    for (const id of order) {
      try {
        const src = id === 'binance' ? this.binance : this.bybit;
        const candles = await src.klines(s.symbol, s.tf, limit);
        if (!candles || !candles.length) throw new Error('no candles returned');
        if (s.tf === '1m') {
          const previous = this.candleSource.get(s.symbol);
          this.candleSource.set(s.symbol, id);
          if (previous && previous !== id) {
            this.trades.delete(s.symbol);
            for (const cached of this.cache.values()) {
              if (cached.symbol === s.symbol && SUB_TF.has(cached.tf)) cached.setHistory([], 'trades', 'waiting');
            }
          }
        }
        s.setHistory(candles, id);
        this.preferred = id;
        bus.emit('series', { symbol: s.symbol, tf: s.tf });
        return;
      } catch (e) {
        this._err(id, 'klines ' + s.symbol + ' ' + s.tf + ' — ' + String((e && e.message) || e));
      }
    }
    s.state = 'unavailable';
    bus.emit('series', { symbol: s.symbol, tf: s.tf });
  }

  /* poll exchange history for higher timeframes, then live-aggregate from 1m */
  _ensurePoll(s) {
    if (!REST_TF.has(s.tf)) return;
    const key = s.symbol + '|' + s.tf;
    if (this.poll.has(key)) return;
    const id = setInterval(() => {
      if (this.focus !== s.symbol || this.tf !== s.tf) return;
      this._fetchHistory(s);
    }, 20000);
    this.poll.set(key, id);
  }

  /* on reconnect: refill the focused series history so no gap is hidden */
  async _healActive() {
    const s = this.activeSeries;
    if (s && !SUB_TF.has(s.tf)) await this._fetchHistory(s);
  }

  /* --------------------------------------------------------------- focus */

  async setFocus(symbol) {
    if (!symbol || symbol === this.focus) return;
    this.focus = symbol;
    this.binance.setFocus(symbol);
    this.bybit.setFocus(symbol);
    await this.loadSeries(symbol, this.tf);
    bus.emit('focus', symbol);
  }

  async setTimeframe(tf) {
    if (!tf || tf === this.tf) return;
    this.tf = tf;
    await this.loadSeries(this.focus, tf);
    bus.emit('tf', tf);
  }

  /* ------------------------------------------------------------ overview */

  stats() {
    const now = nowMs();
    let up = 0;
    let n = 0;
    for (const sym of this.symbols) {
      const q = this.quote(sym);
      if (q && isNum(q.pct) && !q.stale) { n++; if (q.pct > 0) up++; }
    }
    let fundSum = 0;
    let fundN = 0;
    for (const [key, f] of this.fundingRaw) {
      if (!key.startsWith('binance:') || !isNum(f.rate)) continue;
      if (now - f.ts > STALE_DERIV) continue;   // stale funding is not averaged as live
      fundSum += f.rate;
      fundN += 1;
    }
    let rv = NaN;
    const m1 = this.m1.get(this.focus);
    if (m1 && m1.candles.length > 14) {
      const slice = m1.candles.slice(-61);
      const rets = [];
      for (let i = 1; i < slice.length; i++) {
        const a = slice[i - 1].c;
        const b = slice[i].c;
        if (a > 0 && b > 0) rets.push(Math.log(b / a));
      }
      const sd = stdev(rets);
      if (isNum(sd)) rv = sd * Math.sqrt(60) * 100;
    }
    return {
      breadth: n ? (up / n) * 100 : NaN,
      funding: fundN ? (fundSum / fundN) * 100 : NaN,
      liqHour: this.liquidationSum(3600000),
      liqSession: this.liquidationSum(now - this.startedAt + 1000),
      liqCount: this.liquidations.length,
      fundingCount: this.fundingCount(),
      fundingStale: this.fundingStaleCount(),
      oiCount: this.openInterestCount(),
      oiStale: this.openInterestStaleCount(),
      rv,
      live: n,
      errors: this.errors.length,
      latency: this.lastEventAt ? now - this.lastEventAt : NaN
    };
  }

  health() {
    const now = nowMs();
    return {
      latency: this.lastEventAt ? now - this.lastEventAt : NaN,
      sources: [
        { id: 'binance', label: 'BINANCE', state: this.status.binance, text: this.binance.statusText() },
        { id: 'bybit', label: 'BYBIT', state: this.status.bybit, text: this.bybit.statusText() },
        { id: 'coingecko', label: 'CGLOBAL', state: this.status.coingecko, text: this.cg.statusText() }
      ],
      errors: this.errors.length
    };
  }

  /* what each venue can actually deliver right now, without inventing coverage */
  coverage() {
    const bybit = this.bybit.coverage();
    return {
      venues: [
        {
          id: 'binance',
          catalog: 'not-checked',
          supported: this.symbols.length,
          universe: this.symbols.length,
          unsupported: [],
          error: null
        },
        bybit
      ],
      derivatives: {
        funding: this.fundingCount(),
        fundingStale: this.fundingStaleCount(),
        oi: this.openInterestCount(),
        oiStale: this.openInterestStaleCount()
      },
      errors: this.errors.length
    };
  }
}

export { disp };
