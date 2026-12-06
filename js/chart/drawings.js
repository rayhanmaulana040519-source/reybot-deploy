// REYBOT — chart annotation model and persistence.

import { prefs, nowMs } from '../core.js';

export const DRAW_TOOLS = [
  { id: 'trend', label: 'TREND', points: 2 },
  { id: 'hline', label: 'H-LINE', points: 1 },
  { id: 'vline', label: 'V-LINE', points: 1 },
  { id: 'rect', label: 'RECT', points: 2 },
  { id: 'fib', label: 'FIB', points: 2 },
  { id: 'measure', label: 'MEAS', points: 2 },
  { id: 'long', label: 'LONG', points: 2 },
  { id: 'short', label: 'SHORT', points: 2 },
  { id: 'text', label: 'TEXT', points: 1 }
];

export const DRAW_COLOR = '#00f0ff';

let seq = 1;
export function nextDrawingId() {
  seq += 1;
  return 'd' + nowMs().toString(36) + '-' + seq;
}

export function loadDrawings(symbol) {
  const raw = prefs.get('drawings.' + symbol, []);
  return Array.isArray(raw) ? raw : [];
}

export function saveDrawings(symbol, list) {
  const cut = (list || []).slice(-400);
  prefs.set('drawings.' + symbol, cut);
}

/* classic Fibonacci retracement ladder between two prices */
export function fibLadder(p1, p2) {
  const ratios = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
  const a = p2 - p1;
  return ratios.map((r) => ({ ratio: r, p: p1 + a * r }));
}

/* ------------------------------------------------------------------ */

export function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return Math.hypot(px - cx, py - cy);
}

export function inRect(px, py, x1, y1, x2, y2) {
  const lo = Math.min(x1, x2);
  const hi = Math.max(x1, x2);
  const top = Math.min(y1, y2);
  const bot = Math.max(y1, y2);
  return px >= lo && px <= hi && py >= top && py <= bot;
}
