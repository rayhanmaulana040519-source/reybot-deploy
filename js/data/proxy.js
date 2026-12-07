// REYBOT — market data through the app's own server. The container reads the
// public Binance quote and kline feeds and this page reads that server, so the
// panels and the chart fill even when this browser cannot reach an exchange
// directly. A failed read leaves the last real value marked stale; nothing is
// invented.

import { bus, nowMs } from '../core.js';
import { Series } from './feed.js';

const SEEDED = new Map();

export function mountMarketProxy(feed) {
  if (!feed || typeof feed._quote !== 'function') return { stop: () => {} };
  let stopped = false;
  let timer = null;
  let klineTimer = null;

  const pollQuotes = () => {
    fetch(new URL('../../api/market/quote', import.meta.url), { cache: 'no-store' })
      .then((r) => r.json().catch(() => null))
      .then((body) => {
        if (stopped) return;
        const rows = body && Array.isArray(body.rows) ? body.rows : [];
        if (!rows.length) return;
        for (const row of rows) {
          feed._quote({
            symbol: row.symbol,
            price: Number(row.last),
            pct: Number(row.pct),
            volume: Number(row.volume),
            ts: nowMs(),
            source: 'binance',
            stale: false
          });
        }
        bus.emit('quotes');
      })
      .catch(() => { /* the last real quote stays; the feed status names the source */ });
  };

  const pollKlines = () => {
    const symbol = feed.focus;
    const tf = feed.tf;
    if (!symbol || !tf) return;
    const url = new URL('../../api/market/klines', import.meta.url);
    url.searchParams.set('symbol', symbol);
    url.searchParams.set('interval', tf);
    url.searchParams.set('limit', '500');
    fetch(url, { cache: 'no-store' })
      .then((r) => r.json().catch(() => null))
      .then((body) => {
        if (stopped) return;
        const rows = body && Array.isArray(body.rows) ? body.rows : [];
        if (rows.length < 20) return;
        const key = symbol + '@' + tf;
        if (SEEDED.get(key) === rows.length) return;
        const cacheKey = symbol + '|' + tf;
        let series = tf === '1m'
          ? (feed.m1.get(symbol) || null)
          : (feed.cache.get(cacheKey) || null);
        if (!series) {
          series = new Series(symbol, tf);
          if (tf === '1m') feed.m1.set(symbol, series);
          else feed.cache.set(cacheKey, series);
        }
        if (typeof series.setHistory !== 'function') return;
        SEEDED.set(key, rows.length);
        series.setHistory(rows, 'binance');
        bus.emit('focus', symbol);
      })
      .catch(() => { /* the chart keeps its own empty state */ });
  };

  pollQuotes();
  pollKlines();
  timer = setInterval(pollQuotes, 8000);
  klineTimer = setInterval(pollKlines, 15000);

  return {
    stop: () => {
      stopped = true;
      if (timer) clearInterval(timer);
      if (klineTimer) clearInterval(klineTimer);
      timer = null;
      klineTimer = null;
    }
  };
}
