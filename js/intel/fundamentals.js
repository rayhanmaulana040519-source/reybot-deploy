// AXON Wave C — fundamentals, dilution and revision-tracked catalysts. Unknown
// supply stays UNKNOWN; protocol fees, protocol revenue and tokenholder revenue
// are separate metrics.

import { nowMs } from '../core.js';

export function supplyMetrics({ circulating, maxSupply, price, methodology }) {
  const c = Number(circulating);
  if (!(c > 0)) return { status: 'UNAVAILABLE', reason: 'CIRCULATING SUPPLY MISSING' };
  const knownMax = maxSupply !== null && maxSupply !== undefined && Number(maxSupply) > 0;
  const m = knownMax ? Number(maxSupply) : null;
  return {
    status: 'OK',
    circulating: c,
    max_supply: knownMax ? m : 'UNKNOWN',
    fdv: knownMax && Number(price) > 0 ? m * Number(price) : null,
    market_cap: Number(price) > 0 ? c * Number(price) : null,
    dilution_pct: knownMax ? (1 - c / m) * 100 : null,
    methodology: methodology || 'UNSPECIFIED',
    note: knownMax ? '' : 'MAX SUPPLY UNKNOWN — NOT COERCED FROM CIRCULATING'
  };
}

export function unlockMetrics({ tokens, circulating, adv30d }) {
  const t = Number(tokens);
  if (!(t > 0)) return { status: 'UNAVAILABLE', reason: 'UNLOCK SIZE MISSING' };
  const pct = Number(circulating) > 0 ? (t / Number(circulating)) * 100 : null;
  const multiple = Number(adv30d) > 0 ? t / Number(adv30d) : null;
  return {
    status: 'OK',
    tokens: t,
    pct_circulating: pct,
    adv_multiple: multiple,
    note: pct === null || multiple === null ? 'PARTIAL METRIC — MISSING CIRCULATING OR ADV' : ''
  };
}

export class CatalystBook {
  constructor() {
    this.events = new Map();
    this.revisions = [];
  }

  add(ev) {
    if (!ev || !ev.id || !ev.title || !(Number(ev.at) > 0)) return null;
    const rec = {
      id: ev.id, title: ev.title, asset_id: ev.asset_id || null,
      status: ev.status || 'TENTATIVE', at: Number(ev.at), timezone: ev.timezone || 'UTC',
      source_url: ev.source_url || '', available_at: Number(ev.available_at) || nowMs(),
      revision: 1
    };
    this.events.set(rec.id, rec);
    return rec;
  }

  revise(id, patch, reason) {
    const cur = this.events.get(id);
    if (!cur) return null;
    const before = Object.assign({}, cur);
    Object.assign(cur, patch, { revision: cur.revision + 1 });
    const rec = { id, at: nowMs(), reason: reason || 'REVISION', before, after: Object.assign({}, cur) };
    this.revisions.push(rec);
    return rec;
  }

  upcoming(now = nowMs()) {
    return Array.from(this.events.values()).filter((e) => e.at >= now)
      .sort((a, b) => a.at - b.at);
  }
}
