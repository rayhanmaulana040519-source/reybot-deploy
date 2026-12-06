// REYBOT — execution mode and venue layer. PAPER_ONLY is the hard default: a
// real order leaves this module only when EXECUTION_MODE is exactly LIVE *and*
// LIVE_TRADING_ARMED is exactly true. Paper never signs, never sends a live
// order and never holds a key in a log line. Signing uses node:crypto and runs
// only on the server, never in a browser.

import { createHmac, randomBytes } from 'node:crypto';

export const MODES = Object.freeze(['PAPER_ONLY', 'TESTNET', 'LIVE']);
export const VENUES = Object.freeze({
  binance: { host: 'api.binance.com', spot: '/api/v3', futures: '/fapi/v1', feeBps: 4, makerBps: 2 },
  bybit: { host: 'api.bybit.com', spot: '/v5/market', futures: '/v5/market', feeBps: 4, makerBps: 2 }
});

export function resolveMode(env) {
  const e = env || {};
  const mode = String(e.EXECUTION_MODE || '').trim().toUpperCase();
  const armed = String(e.LIVE_TRADING_ARMED || '').trim().toLowerCase() === 'true';
  if (mode === 'LIVE') {
    return {
      mode: armed ? 'LIVE' : 'LIVE_REFUSED',
      armed,
      allowed: false,
      reason: armed ? 'LIVE_ADAPTER_NOT_DEPLOYED' : 'LIVE_TRADING_NOT_ARMED'
    };
  }
  if (mode === 'TESTNET') return { mode: 'TESTNET', armed, allowed: false, reason: 'TESTNET_KEYS_NOT_DEPLOYED' };
  return { mode: 'PAPER_ONLY', armed, allowed: false, reason: 'PAPER_ONLY' };
}

/* best execution: the venue with the higher net edge, after its own fee */
export function bestVenue(quotes, side) {
  const out = { venue: null, netEdgeBps: -Infinity, reason: 'NO_QUOTE' };
  for (const q of quotes || []) {
    if (!q || !q.available) continue;
    const fee = q.feeBps === undefined ? 4 : Number(q.feeBps) || 0;
    const edge = side === 'buy'
      ? (Number(q.ask) && Number(q.reference) ? (Number(q.reference) - Number(q.ask)) : NaN)
      : (Number(q.bid) && Number(q.reference) ? (Number(q.bid) - Number(q.reference)) : NaN);
    if (!Number.isFinite(edge) || !(Number(q.reference) > 0)) continue;
    const net = (edge / Number(q.reference)) * 10000 - fee;
    if (net > out.netEdgeBps) { out.venue = q.venue; out.netEdgeBps = net; out.reason = 'OK'; }
  }
  return out;
}

/* post-only limit order: at most three re-pegs, then abort cleanly */
export function rePeg(state, now, price) {
  const s = state || {};
  const count = Number(s.repegs) || 0;
  if (!(Number(price) > 0)) return { action: 'ABORT', reason: 'INVALID_PRICE', state: s };
  if (now - (Number(s.postedAt) || now) < 4000) {
    return { action: 'WAIT', reason: 'POST_ONLY_WINDOW', state: s };
  }
  if (count >= 3) return { action: 'ABORT', reason: 'REPEG_LIMIT', state: s };
  return {
    action: 'REPLACE',
    reason: 'REPEG_' + (count + 1),
    state: { postedAt: now, price: Number(price), repegs: count + 1, orderId: s.orderId || null }
  };
}

/* breakeven then a 1.5x ATR trail; never moves a stop backwards */
export function trailStop(position, mark, atr) {
  const p = position || {};
  const entry = Number(p.entry);
  const stop = Number(p.stop);
  const a = Number(atr);
  if (!(entry > 0) || !(a > 0) || !(Number(mark) > 0)) return { changed: false, stop, phase: p.phase || 'INITIAL' };
  const side = p.side === 'short' ? -1 : 1;
  const breakeven = entry + side * a;
  const trail = Number(mark) - side * 1.5 * a;
  let next = stop;
  let phase = String(p.phase || 'INITIAL');
  if (phase === 'INITIAL' && side * (Number(mark) - breakeven) >= 0) {
    next = entry + side * (a * 0.02);
    phase = 'BREAKEVEN';
  }
  if (phase !== 'INITIAL' && side * (trail - next) > 0) { next = trail; phase = 'TRAILING'; }
  if (!Number.isFinite(next) || (side > 0 ? next < stop : next > stop) || next === stop) {
    return { changed: false, stop, phase };
  }
  return { changed: true, stop: next, phase };
}

/* a signed request; only reachable when resolveMode allowed (never in paper) */
export function signedRequest(venue, path, params, keys) {
  const v = VENUES[venue];
  const k = keys || {};
  if (!v || !k.apiKey || !k.apiSecret) return { ok: false, reason: 'NO_CREDENTIALS' };
  const query = new URLSearchParams(params || {}).toString();
  const stamp = String(params && params.timestamp ? params.timestamp : '');
  const signature = createHmac('sha256', String(k.apiSecret)).update(query).digest('hex');
  return {
    ok: true,
    url: 'https://' + v.host + path + '?' + query + '&signature=' + signature,
    headers: { 'X-MBX-APIKEY': String(k.apiKey), 'content-type': 'application/json' },
    nonce: randomBytes(8).toString('hex'),
    stamp
  };
}

export function redact(text) {
  return String(text || '')
    .replace(/[A-Za-z0-9_-]{30,}/g, '[REDACTED]')
    .replace(/(x-goog-api-key|X-MBX-APIKEY|api[_-]?key|signature|bot)[^ &\n]*/gi, '$1 [REDACTED]');
}
