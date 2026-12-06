// REYBOT — technical indicator math. All values are computed from real candles.
// No smoothing tricks, no fabricated warm-up values: entries that cannot be
// computed yet are null and are simply not drawn.

import { isNum } from '../core.js';

/* ------------------------------------------------------------- averages */

export function sma(values, period) {
  const out = new Array(values.length).fill(null);
  if (period < 1) return out;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!isNum(v)) { sum = 0; count = 0; continue; }
    sum += v;
    count++;
    if (count > period) { sum -= values[i - period]; count = period; }
    if (count === period) out[i] = sum / period;
  }
  return out;
}

export function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (period < 1) return out;
  const k = 2 / (period + 1);
  let seed = 0;
  let n = 0;
  let prev = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!isNum(v)) continue;
    if (prev === null) {
      seed += v;
      n++;
      if (n === period) { prev = seed / period; out[i] = prev; }
      continue;
    }
    prev = v * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function stdevWindow(values, end, period) {
  if (end < period - 1) return NaN;
  let s = 0;
  let s2 = 0;
  let n = 0;
  for (let i = end - period + 1; i <= end; i++) {
    const v = values[i];
    if (!isNum(v)) return NaN;
    s += v;
    s2 += v * v;
    n++;
  }
  if (n < 2) return NaN;
  const mean = s / n;
  const variance = Math.max(0, s2 / n - mean * mean);
  return Math.sqrt(variance);
}

/* ---------------------------------------------------------------- RSI */

export function rsi(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (period < 2) return out;
  let gain = 0;
  let loss = 0;
  let count = 0;
  let avgGain = null;
  let avgLoss = null;
  for (let i = 1; i < closes.length; i++) {
    const a = closes[i - 1];
    const b = closes[i];
    if (!isNum(a) || !isNum(b)) { count = 0; gain = 0; loss = 0; avgGain = null; avgLoss = null; continue; }
    const ch = b - a;
    const g = ch > 0 ? ch : 0;
    const l = ch < 0 ? -ch : 0;
    if (avgGain === null) {
      gain += g;
      loss += l;
      count++;
      if (count === period) {
        avgGain = gain / period;
        avgLoss = loss / period;
        out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
      }
      continue;
    }
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

/* --------------------------------------------------------------- MACD */

export function macd(closes, fast = 12, slow = 26, signal = 9) {
  const ef = ema(closes, fast);
  const es = ema(closes, slow);
  const line = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i++) {
    if (isNum(ef[i]) && isNum(es[i])) line[i] = ef[i] - es[i];
  }
  const valid = line.map((v) => (isNum(v) ? v : NaN));
  const sig = ema(valid, signal);
  const hist = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i++) {
    if (isNum(line[i]) && isNum(sig[i])) hist[i] = line[i] - sig[i];
  }
  return { line, signal: sig, hist };
}

/* ----------------------------------------------------------- Bollinger */

export function bollinger(closes, period = 20, mult = 2) {
  const mid = sma(closes, period);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i++) {
    if (!isNum(mid[i])) continue;
    const sd = stdevWindow(closes, i, period);
    if (!isNum(sd)) continue;
    upper[i] = mid[i] + mult * sd;
    lower[i] = mid[i] - mult * sd;
  }
  return { mid, upper, lower };
}

/* ----------------------------------------------------------------- ATR */

export function atr(candles, period = 14) {
  const out = new Array(candles.length).fill(null);
  let prevClose = null;
  let sum = 0;
  let n = 0;
  let avg = null;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c) continue;
    const tr = prevClose === null
      ? c.h - c.l
      : Math.max(c.h - c.l, Math.abs(c.h - prevClose), Math.abs(c.l - prevClose));
    prevClose = c.c;
    if (avg === null) {
      sum += tr;
      n++;
      if (n === period) { avg = sum / period; out[i] = avg; }
      continue;
    }
    avg = (avg * (period - 1) + tr) / period;
    out[i] = avg;
  }
  return out;
}

/* ----------------------------------------------------------- Stoch RSI */

export function stochRsi(closes, rsiP = 14, stochP = 14, kP = 3, dP = 3) {
  const r = rsi(closes, rsiP);
  const raw = new Array(closes.length).fill(null);
  for (let i = 0; i < r.length; i++) {
    if (!isNum(r[i])) continue;
    let lo = Infinity;
    let hi = -Infinity;
    let ok = true;
    for (let j = i - stochP + 1; j <= i; j++) {
      const v = r[j];
      if (!isNum(v)) { ok = false; break; }
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (!ok) continue;
    raw[i] = hi - lo === 0 ? 50 : ((r[i] - lo) / (hi - lo)) * 100;
  }
  const k = sma(raw, kP);
  const d = sma(k, dP);
  return { k, d };
}

/* ----------------------------------------------------------------- OBV */

export function obv(candles) {
  const out = new Array(candles.length).fill(null);
  let acc = 0;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c) continue;
    if (i === 0) { acc = 0; }
    else {
      const prev = candles[i - 1];
      if (c.c > prev.c) acc += c.v || 0;
      else if (c.c < prev.c) acc -= c.v || 0;
    }
    out[i] = acc;
  }
  return out;
}

/* ---------------------------------------------------------------- VWAP */

export function vwap(candles, anchoredMs = 86400000) {
  const out = new Array(candles.length).fill(null);
  let day = null;
  let pv = 0;
  let vol = 0;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c) continue;
    const d = Math.floor(c.t / anchoredMs);
    if (day === null || d !== day) { day = d; pv = 0; vol = 0; }
    const tp = (c.h + c.l + c.c) / 3;
    const v = c.v || 0;
    if (v > 0) { pv += tp * v; vol += v; }
    out[i] = vol > 0 ? pv / vol : null;
  }
  return out;
}

/* ------------------------------------------------------------- Ichimoku */

export function ichimoku(candles, conv = 9, base = 26, spanB = 52) {
  const n = candles.length;
  const tenkan = new Array(n).fill(null);
  const kijun = new Array(n).fill(null);
  const senkouA = new Array(n).fill(null);
  const senkouB = new Array(n).fill(null);
  const mid = (from, to) => {
    let hi = -Infinity;
    let lo = Infinity;
    for (let i = from; i <= to; i++) {
      const c = candles[i];
      if (!c) return NaN;
      if (c.h > hi) hi = c.h;
      if (c.l < lo) lo = c.l;
    }
    return (hi + lo) / 2;
  };
  for (let i = 0; i < n; i++) {
    if (i >= conv - 1) tenkan[i] = mid(i - conv + 1, i);
    if (i >= base - 1) kijun[i] = mid(i - base + 1, i);
    if (i >= spanB - 1) {
      const b = mid(i - spanB + 1, i);
      if (i + base < n) senkouB[i + base] = b;
      else senkouB[i] = b;
    }
    if (isNum(tenkan[i]) && isNum(kijun[i])) {
      const a = (tenkan[i] + kijun[i]) / 2;
      if (i + base < n) senkouA[i + base] = a;
      else senkouA[i] = a;
    }
  }
  return { tenkan, kijun, senkouA, senkouB };
}

/* ---------------------------------------------------------------- CVD */

/* cumulative volume delta from real trade prints */
export function cvdSeries(trades, bucketMs = 1000) {
  const buckets = new Map();
  for (const t of trades || []) {
    if (!t || !isNum(t.ts) || !isNum(t.qty)) continue;
    const b = Math.floor(t.ts / bucketMs) * bucketMs;
    const signed = t.side === 'buy' ? t.qty : -t.qty;
    buckets.set(b, (buckets.get(b) || 0) + signed);
  }
  const times = Array.from(buckets.keys()).sort((a, b) => a - b);
  let acc = 0;
  return times.map((t) => { acc += buckets.get(t); return { t, v: acc }; });
}

/* ------------------------------------------------------------- structure */

export function swingLevels(candles, lookback = 8) {
  const highs = [];
  const lows = [];
  const n = candles.length;
  for (let i = lookback; i < n - lookback; i++) {
    const c = candles[i];
    if (!c) continue;
    let isHigh = true;
    let isLow = true;
    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      const o = candles[j];
      if (!o) { isHigh = false; isLow = false; break; }
      if (o.h >= c.h) isHigh = false;
      if (o.l <= c.l) isLow = false;
    }
    if (isHigh) highs.push({ i, p: c.h });
    if (isLow) lows.push({ i, p: c.l });
  }
  return { highs, lows };
}

export function zscore(values, period = 60) {
  const out = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    let s = 0;
    let s2 = 0;
    let n = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const v = values[j];
      if (!isNum(v)) { n = 0; break; }
      s += v;
      s2 += v * v;
      n++;
    }
    if (!n) continue;
    const mean = s / n;
    const sd = Math.sqrt(Math.max(0, s2 / n - mean * mean));
    out[i] = sd > 0 ? (values[i] - mean) / sd : null;
  }
  return out;
}

/* ------------------------------------------------------------- catalog */

export const OVERLAYS = [
  { id: 'ema21', label: 'EMA 21', color: '#00f0ff', build: (c) => ({ ema: ema(c.map((x) => x.c), 21) }) },
  { id: 'ema50', label: 'EMA 50', color: '#7fe7ff', build: (c) => ({ ema: ema(c.map((x) => x.c), 50) }) },
  { id: 'sma20', label: 'SMA 20', color: '#a8bcc8', build: (c) => ({ sma: sma(c.map((x) => x.c), 20) }) },
  { id: 'bb20', label: 'BB 20', color: '#6e8493', build: (c) => bollinger(c.map((x) => x.c), 20, 2) },
  { id: 'vwap', label: 'VWAP', color: '#c0a0ff', build: (c) => ({ vwap: vwap(c) }) },
  { id: 'ichi', label: 'ICHIMOKU', color: '#ffb800', build: (c) => ichimoku(c) }
];

export const OSCILLATORS = [
  { id: 'rsi', label: 'RSI 14', build: (c) => ({ rsi: rsi(c.map((x) => x.c), 14) }) },
  { id: 'macd', label: 'MACD', build: (c) => macd(c.map((x) => x.c)) },
  { id: 'stoch', label: 'STOCH RSI', build: (c) => stochRsi(c.map((x) => x.c)) },
  { id: 'atr', label: 'ATR 14', build: (c) => ({ atr: atr(c, 14) }) },
  { id: 'obv', label: 'OBV', build: (c) => ({ obv: obv(c) }) }
];

export function buildOverlay(id, candles) {
  const def = OVERLAYS.find((o) => o.id === id);
  if (!def) return null;
  const raw = def.build(candles);
  const lines = [];
  const push = (label, values, color) => {
    if (Array.isArray(values)) lines.push({ label, values, color: color || def.color });
  };
  const sets = [
    ['ema', 'EMA'],
    ['sma', 'SMA'],
    ['mid', 'BB MID'],
    ['upper', 'BB UP'],
    ['lower', 'BB DN'],
    ['vwap', 'VWAP']
  ];
  for (const [key, label] of sets) if (raw[key]) push(label, raw[key]);
  if (raw.tenkan) {
    push('TENKAN', raw.tenkan, '#ffb800');
    push('KIJUN', raw.kijun, '#7fe7ff');
    push('SENKOU A', raw.senkouA, '#00e676');
    push('SENKOU B', raw.senkouB, '#ff3b5c');
  }
  for (const line of lines) line.width = 1;
  return { id: def.id, label: def.label, pane: 'price', lines };
}

export function buildOscillator(id, candles) {
  const def = OSCILLATORS.find((o) => o.id === id);
  if (!def) return null;
  const raw = def.build(candles);
  const lines = [];
  if (raw.rsi) lines.push({ label: 'RSI', values: raw.rsi, color: '#00f0ff', width: 1 });
  if (raw.line) {
    lines.push({ label: 'MACD', values: raw.line, color: '#7fe7ff', width: 1 });
    lines.push({ label: 'SIGNAL', values: raw.signal, color: '#ffb800', width: 1 });
    lines.push({ label: 'HIST', values: raw.hist, color: '#6e8493', width: 1, hist: true });
  }
  if (raw.k) {
    lines.push({ label: '%K', values: raw.k, color: '#00f0ff', width: 1 });
    lines.push({ label: '%D', values: raw.d, color: '#7fe7ff', width: 1 });
  }
  if (raw.atr) lines.push({ label: 'ATR', values: raw.atr, color: '#a8bcc8', width: 1 });
  if (raw.obv) lines.push({ label: 'OBV', values: raw.obv, color: '#00e676', width: 1 });
  return { id: def.id, label: def.label, pane: 'sub', lines };
}
