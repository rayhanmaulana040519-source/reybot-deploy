// AXON Wave C — capital flow and sector accounting. Flow, valuation and supply
// issuance are separate terms; a price rally with no transfers is not inflow.

export function decompose({ deltaMarketCap, netFlow, netSupplyIssuance }) {
  const d = Number(deltaMarketCap);
  const f = Number(netFlow);
  const s = Number(netSupplyIssuance);
  if (![d, f, s].every(Number.isFinite)) return { status: 'UNAVAILABLE', reason: 'MISSING INPUT' };
  const valuation = d - f - s;
  return {
    status: 'OK',
    delta_market_cap: d,
    net_observable_flow: f,
    net_supply_issuance: s,
    price_valuation_effect: valuation,
    identity: Math.abs(d - (f + valuation + s)) < 1e-9,
    label: Math.abs(f) < 1e-9 && Math.abs(valuation) > 0 ? 'VALUATION_CHANGE' : 'FLOW'
  };
}

export function bridgeConserve(srcOutflow, fee) {
  const src = Number(srcOutflow);
  const f = Number(fee);
  if (!(src > 0) || !(f >= 0) || f > src) return { status: 'INVALID', reason: 'BRIDGE FEE INVALID' };
  return { status: 'OK', src_outflow: src, bridge_fee: f, dest_inflow: src - f, conserved: Math.abs((src - f) + f - src) < 1e-9 };
}

export function classifyFlow({ depositedToExchange, withdrawalFromExchange, dexSwap, bridge, internal }) {
  const flags = [depositedToExchange, withdrawalFromExchange, dexSwap, bridge, internal].filter(Boolean).length;
  if (flags > 1) return { classification: 'UNKNOWN', reason: 'CONFLICTING FLOW EVIDENCE' };
  if (depositedToExchange) return { classification: 'EXCHANGE_DEPOSIT' };
  if (withdrawalFromExchange) return { classification: 'EXCHANGE_WITHDRAWAL' };
  if (dexSwap) return { classification: 'DEX_SWAP' };
  if (bridge) return { classification: 'BRIDGE_TRANSFER' };
  if (internal) return { classification: 'INTERNAL_TRANSFER' };
  return { classification: 'UNKNOWN' };
}

export function sectorFlows(rows, taxonomyVersion) {
  const out = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || !r.sector || !Number.isFinite(Number(r.flow))) continue;
    const cur = out.get(r.sector) || { sector: r.sector, flow: 0, valuation: 0, count: 0 };
    cur.flow += Number(r.flow);
    cur.valuation += Number(r.valuation) || 0;
    cur.count += 1;
    out.set(r.sector, cur);
  }
  return { taxonomy_version: taxonomyVersion || 'unversioned', sectors: Array.from(out.values()) };
}
