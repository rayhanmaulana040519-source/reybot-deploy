// AXON Wave C — Black-76 pricing, deterministic implied volatility and Greeks.
// Forward-settled crypto options use r = 0 by policy. No quote is interpolated
// or clamped: an unsolvable IV returns IV_UNSOLVABLE.

const SQRT2 = Math.SQRT2;
const inv2 = 1 / 2;

function ncdf(x) {
  // Abramowitz-Stegun erf approximation (|error| < 1.5e-7)
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
  return inv2 * (1 + (x >= 0 ? y : -y));
}
const npdf = (x) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);

export function black76(type, F, K, T, sigma, r = 0) {
  if (!(F > 0) || !(K > 0) || !(T > 0) || !(sigma > 0)) return NaN;
  const df = Math.exp(-r * T);
  const s = sigma * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  const call = df * (F * ncdf(d1) - K * ncdf(d2));
  return type === 'PUT' ? call - df * (F - K) : call;
}

export function impliedVol(type, price, F, K, T, r = 0) {
  if (!(price > 0) || !(F > 0) || !(K > 0) || !(T > 0)) return { status: 'IV_UNSOLVABLE', reason: 'INVALID INPUTS' };
  const intrinsic = Math.exp(-r * T) * Math.max(0, type === 'PUT' ? K - F : F - K);
  if (price < intrinsic - 1e-12) return { status: 'IV_UNSOLVABLE', reason: 'BELOW INTRINSIC' };
  let lo = 0.01;
  let hi = 10;
  let flo = black76(type, F, K, T, lo, r) - price;
  let fhi = black76(type, F, K, T, hi, r) - price;
  if (!(flo <= 0 && fhi >= 0)) return { status: 'IV_UNSOLVABLE', reason: 'NO BRACKET IN [0.01, 10.00]' };
  let mid = 0.5 * (lo + hi);
  for (let i = 0; i < 100; i++) {
    mid = 0.5 * (lo + hi);
    const fm = black76(type, F, K, T, mid, r) - price;
    if (Math.abs(fm) < 1e-8 || (hi - lo) < 1e-10) return { status: 'OK', iv: mid, iterations: i + 1 };
    if (fm > 0) hi = mid; else lo = mid;
    if (mid < 0.01 || mid > 10) break;
  }
  return { status: 'IV_UNSOLVABLE', reason: 'CONVERGENCE FAILED' };
}

/* analytical Greeks, forward-settled, r = 0 by default */
export function greeks(type, F, K, T, sigma, r = 0) {
  if (!(F > 0) || !(K > 0) || !(T > 0) || !(sigma > 0)) return null;
  const df = Math.exp(-r * T);
  const s = sigma * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  const n1 = npdf(d1);
  const delta = type === 'PUT' ? df * (ncdf(d1) - 1) : df * ncdf(d1);
  const gamma = df * n1 / (F * s);
  const vega = df * F * n1 * Math.sqrt(T) / 100;   // per 1 vol point
  const theta = -df * F * n1 * sigma / (2 * Math.sqrt(T)) / 365;   // per day
  const vanna = -df * n1 * d2 / sigma;
  const charm = -df * n1 * (2 * r * T - d2 * s) / (2 * T * s);
  const volga = df * F * n1 * Math.sqrt(T) * d1 * d2 / sigma;
  return { delta, gamma, vega, theta, vanna, charm, volga, d1, d2 };
}

export function quoteValid(q, opts = {}) {
  if (!q || !(q.bid > 0) || !(q.ask > 0) || !(q.F > 0) || !(q.K > 0) || !(q.T > 0)) {
    return { ok: false, reason: 'INVALID QUOTE' };
  }
  if (q.ageMs > (opts.quoteTtlMs || 60000)) return { ok: false, reason: 'STALE QUOTE' };
  const mid = (q.bid + q.ask) / 2;
  const spread = (q.ask - q.bid) / mid;
  if (spread > (opts.maxSpreadPct || 0.5)) return { ok: false, reason: 'SPREAD_TOO_WIDE' };
  const intrinsic = Math.max(0, q.type === 'PUT' ? q.F - q.K : q.K - q.F);
  if (mid < intrinsic) return { ok: false, reason: 'BELOW_INTRINSIC' };
  return { ok: true };
}
