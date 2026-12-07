// REYBOT — market quotes through the app's own server. The container reads the
// public Binance ticker feed and this page reads that server, so the panels
// fill even when this browser cannot reach an exchange directly. A failed read
// leaves the last real quote marked stale; nothing is invented.

import { bus, nowMs } from '../core.js';

export function mountMarketProxy(feed) {
  if (!feed || typeof feed._quote !== 'function') return { stop: () => {} };
  let timer = null;
  let stopped = false;
  const poll = () => {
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
      .catch(() => { /* the last real quote stays, the status bar shows the feed */ });
  };
  poll();
  timer = setInterval(poll, 8000);
  return {
    stop: () => { stopped = true; if (timer) clearInterval(timer); timer = null; }
  };
}
