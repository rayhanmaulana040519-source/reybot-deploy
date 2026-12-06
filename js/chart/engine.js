// REYBOT — charting engine. Canvas 2D, professional price/volume layout,
// overlays, oscillators, drawings, crosshair and pan/zoom.
// The chart never resets its view when new data arrives.

import { clamp, fmt, nowMs, isNum } from '../core.js';
import { TF } from '../data/sources.js';
import { buildOverlay, buildOscillator } from './indicators.js';
import {
  DRAW_TOOLS, DRAW_COLOR, fibLadder, distToSegment, inRect, nextDrawingId
} from './drawings.js';

const AXIS_W = 64;
const TIME_H = 20;
const TOP_PAD = 26;
const SUB_PANE_MIN = 54;

export class ChartEngine {
  constructor(canvas, hooks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.hooks = hooks || {};
    this.data = null;
    this.overlays = [];
    this.oscillators = [];
    this.drawings = [];
    this.opts = { type: 'candles', log: false, volume: true };
    this.view = { bars: 150, offset: 0 };
    this.cross = null;
    this.activeTool = null;
    this.draft = null;
    this.selected = null;
    this.gesture = null;
    this.grab = null;
    this.colors = {
      bg: '#04060a',
      grid: 'rgba(0, 240, 255, 0.055)',
      axis: '#26343f',
      text: '#a8bcc8',
      up: '#00e676',
      dn: '#ff3b5c',
      volUp: 'rgba(0,230,118,0.22)',
      volDn: 'rgba(255,59,92,0.22)',
      cross: 'rgba(0, 240, 255, 0.34)',
      drawing: DRAW_COLOR
    };
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this._raf = 0;
    this._resizeRaf = 0;
    this._pointers = new Map();
    this._lastDraw = 0;
    this._dirty = true;
    this._m = null;
    this._yr = null;
    this._bind();
    this.resize();
    this._loop();
  }

  /* ------------------------------------------------------------- inputs */

  _bind() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => this._down(e));
    c.addEventListener('pointermove', (e) => this._move(e));
    c.addEventListener('pointerup', (e) => this._up(e));
    c.addEventListener('pointercancel', (e) => this._up(e));
    c.addEventListener('pointerleave', () => { this.cross = null; this.invalidate(); });
    c.addEventListener('wheel', (e) => this._wheel(e), { passive: false });
    c.addEventListener('dblclick', () => this.reset());
    c.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      this.activeTool = null;
      this.draft = null;
      this.invalidate();
    });
    if (typeof ResizeObserver !== 'undefined') {
      /* a resize callback that writes layout can loop: coalesce to one frame and
         skip when the size did not actually change */
      this.observer = new ResizeObserver(() => this._scheduleResize());
      this.observer.observe(this.canvas.parentElement || this.canvas);
    }
    window.addEventListener('resize', () => this._scheduleResize());
  }

  _scheduleResize() {
    if (this._resizeRaf || this._destroyed) return;
    this._resizeRaf = requestAnimationFrame(() => {
      this._resizeRaf = 0;
      this.resize();
    });
  }

  destroy() {
    this._destroyed = true;
    cancelAnimationFrame(this._raf);
    cancelAnimationFrame(this._resizeRaf);
    if (this._timer) clearTimeout(this._timer);
    if (this.observer) this.observer.disconnect();
  }

  resize() {
    const host = this.canvas.parentElement;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    const w = Math.max(240, Math.round(rect.width));
    const h = Math.max(180, Math.round(rect.height));
    if (w === this.w && h === this.h && dpr === this.dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(this.w * dpr);
    this.canvas.height = Math.round(this.h * dpr);
    this.canvas.style.width = this.w + 'px';
    this.canvas.style.height = this.h + 'px';
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.invalidate();
  }

  invalidate() {
    this._dirty = true;
    if (this._destroyed || this._raf || !this._frame) return;
    if (this._timer) { clearTimeout(this._timer); this._timer = 0; }
    this._raf = requestAnimationFrame(this._frame);
  }

  /* -------------------------------------------------------------- state */

  setData(series) {
    this.data = series ? {
      symbol: series.symbol,
      tf: series.tf,
      candles: series.candles || [],
      source: series.source || '—',
      state: series.state || 'ready',
      updated: series.updated || 0
    } : null;
    this.invalidate();
  }

  setOptions(opts) {
    this.opts = Object.assign({}, this.opts, opts || {});
    this.invalidate();
  }

  setOverlays(ids) {
    const candles = this.data ? this.data.candles : [];
    this.overlays = (ids || []).map((id) => buildOverlay(id, candles)).filter(Boolean);
    this.invalidate();
  }

  setOscillators(ids) {
    const candles = this.data ? this.data.candles : [];
    this.oscillators = (ids || []).slice(0, 3).map((id) => buildOscillator(id, candles)).filter(Boolean);
    this.invalidate();
  }

  setDrawings(list) {
    this.drawings = list || [];
    this.invalidate();
  }

  setActiveTool(id) {
    this.activeTool = id || null;
    this.draft = null;
    this.selected = null;
    const host = this.canvas.parentElement;
    if (host) host.classList.toggle('is-drawing', !!this.activeTool);
    this.invalidate();
  }

  reset() {
    this.view = { bars: 150, offset: 0 };
    this.cross = null;
    this.invalidate();
  }

  /* ----------------------------------------------------------- geometry */

  _layout() {
    const w = this.w;
    const h = this.h;
    const left = 0;
    const right = w - AXIS_W;
    const top = TOP_PAD;
    const bottom = h - TIME_H;
    const subCount = this.oscillators.length;
    const subH = subCount ? Math.max(SUB_PANE_MIN, Math.round((bottom - top) * 0.16)) : 0;
    const volH = this.opts.volume ? Math.round((bottom - top) * 0.15) : 0;
    const priceBottom = Math.max(top + 40, bottom - volH - subH * subCount);
    const price = { x: left, y: top, w: Math.max(60, right - left), h: priceBottom - top };
    const volume = volH ? { x: left, y: priceBottom, w: price.w, h: volH } : null;
    const subs = [];
    for (let i = 0; i < subCount; i++) {
      subs.push({ x: left, y: priceBottom + volH + i * subH, w: price.w, h: subH });
    }
    return { price, volume, subs, right, bottom, top };
  }

  _metrics() {
    const L = this._layout();
    const n = this.data ? this.data.candles.length : 0;
    const bars = clamp(Math.round(this.view.bars), 24, 600);
    const barW = Math.max(1, L.price.w / bars);
    const endIdx = n - 1 - this.view.offset;
    const startIdx = endIdx - bars + 1;
    return { L, n, bars, barW, endIdx, startIdx };
  }

  _x(i) {
    const m = this._m;
    return m.L.price.x + (i - m.startIdx + 0.5) * m.barW;
  }

  _yPrice(p) {
    const m = this._m;
    const r = this._yr;
    const pane = m.L.price;
    if (!r || !isNum(p)) return pane.y + pane.h / 2;
    const t = clamp(this._scale(p, r), 0, 1);
    return pane.y + pane.h - t * pane.h;
  }

  _scale(p, r) {
    if (this.opts.log) {
      const lo = Math.log(Math.max(1e-9, r.lo));
      const hi = Math.log(Math.max(1e-9, r.hi));
      return (Math.log(Math.max(1e-9, p)) - lo) / Math.max(1e-9, hi - lo);
    }
    return (p - r.lo) / Math.max(1e-9, r.hi - r.lo);
  }

  _priceAt(y) {
    const m = this._m;
    const r = this._yr;
    if (!r) return NaN;
    const pane = m.L.price;
    const t = clamp((pane.y + pane.h - y) / Math.max(1e-9, pane.h), 0, 1);
    if (this.opts.log) {
      const lo = Math.log(Math.max(1e-9, r.lo));
      const hi = Math.log(Math.max(1e-9, r.hi));
      return Math.exp(lo + t * (hi - lo));
    }
    return r.lo + t * (r.hi - r.lo);
  }

  _indexAt(x) {
    const m = this._m;
    if (!m.n) return -1;
    const i = Math.round((x - m.L.price.x) / m.barW + m.startIdx - 0.5);
    return clamp(i, 0, m.n - 1);
  }

  _visibleRange() {
    const m = this._m;
    const n = m.n;
    if (!n) return null;
    const from = Math.max(0, Math.floor(m.startIdx) - 2);
    const to = Math.min(n - 1, Math.ceil(m.endIdx) + 2);
    if (to < from) return null;
    return { from, to };
  }

  _priceRange() {
    const m = this._m;
    const vis = this._visibleRange();
    if (!vis) return null;
    const candles = this.data.candles;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = vis.from; i <= vis.to; i++) {
      const c = candles[i];
      if (!c) continue;
      if (c.l < lo) lo = c.l;
      if (c.h > hi) hi = c.h;
    }
    for (const ov of this.overlays) {
      for (const line of ov.lines) {
        for (let i = vis.from; i <= vis.to; i++) {
          const v = line.values[i];
          if (!isNum(v)) continue;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
    if (this.opts.log && lo <= 0) lo = Math.min.apply(null, candles.slice(vis.from, vis.to + 1).map((c) => (c ? c.l : Infinity)).filter((v) => v > 0));
    if (hi <= lo) { const d = Math.max(Math.abs(lo) * 0.01, 1e-8); hi += d; lo -= d; }
    const pad = (hi - lo) * 0.07;
    return { lo: lo - pad, hi: hi + pad };
  }

  _indexForTime(t) {
    const c = this.data ? this.data.candles : null;
    if (!c || !c.length) return 0;
    let lo = 0;
    let hi = c.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (c[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(c[lo - 1].t - t) < Math.abs(c[lo].t - t)) return lo - 1;
    return lo;
  }

  _timeLabel(ts, tf) {
    const t = tf || (this.data && this.data.tf) || '1m';
    if (t === '1d' || t === '1w' || t === '1M') return fmt.date(ts);
    return fmt.hhmm(ts);
  }

  /* ------------------------------------------------------------ pointer */

  _pt(e) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  _down(e) {
    const p = this._pt(e);
    this._pointers.set(e.pointerId, p);
    try { this.canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }

    if (this._pointers.size === 2) {
      const pts = Array.from(this._pointers.values());
      this.gesture = {
        kind: 'pinch',
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
        bars: this.view.bars
      };
      return;
    }

    if (this.activeTool) {
      const point = this._drawPoint(p);
      if (!this.draft) {
        this.draft = { tool: this.activeTool, points: [point] };
      } else {
        this.draft.points.push(point);
      }
      const def = DRAW_TOOLS.find((d) => d.id === this.activeTool);
      const need = def ? def.points : 2;
      if (this.draft.points.length >= need) this._commitDraft();
      this.invalidate();
      return;
    }

    const hit = this._hitAt(p.x, p.y);
    if (hit) {
      this.selected = hit.drawing;
      this.grab = hit;
      this.invalidate();
      return;
    }
    this.selected = null;
    this.gesture = { kind: 'pan', x: p.x, bars: this.view.bars, offset: this.view.offset };
    this.view.bars = this.view.bars;
    this.invalidate();
  }

  _move(e) {
    const p = this._pt(e);
    if (this._pointers.has(e.pointerId)) this._pointers.set(e.pointerId, p);

    const m = this._m;
    if (m && m.n) {
      const inside = p.x < m.L.right && p.y < m.L.bottom + 4;
      this.cross = inside ? { x: p.x, y: p.y, index: this._indexAt(p.x), price: this._priceAt(p.y) } : null;
      this.invalidate();
    }

    if (this.gesture && this.gesture.kind === 'pinch' && this._pointers.size === 2) {
      const pts = Array.from(this._pointers.values());
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (d > 0 && this.gesture.dist > 0) {
        this._zoom(this.gesture.bars * (this.gesture.dist / d));
      }
      return;
    }

    if (this.gesture && this.gesture.kind === 'pan' && this._pointers.size === 1) {
      if (!m) return;
      const moved = p.x - this.gesture.x;
      if (Math.abs(moved) > 2) {
        const barsMoved = moved / m.barW;
        this.view.offset = Math.round(this.gesture.offset + barsMoved);
        this._clampView();
        this.invalidate();
      }
      return;
    }

    if (this.grab && this._pointers.size === 1) {
      this._dragDrawing(p);
      return;
    }
  }

  _up(e) {
    this._pointers.delete(e.pointerId);
    if (this.gesture && this.gesture.kind === 'pinch' && this._pointers.size < 2) {
      this.gesture = null;
    }
    if (this.gesture && this.gesture.kind === 'pan') {
      this.gesture = null;
      this._emitDrawings();
    }
    if (this.grab) {
      this.grab = null;
      this._emitDrawings();
    }
  }

  _wheel(e) {
    if (!this._m) return;
    e.preventDefault();
    const m = this._m;
    const p = this._pt(e);
    const anchorIdx = this._indexAt(p.x);
    const dir = e.deltaY > 0 ? 1.12 : 1 / 1.12;
    const target = this.view.bars * dir;
    this._zoom(target);
    const after = this._indexAt(p.x);
    if (isNum(anchorIdx) && isNum(after)) {
      this.view.offset = clamp(this.view.offset + (after - anchorIdx), -12, Math.max(0, m.n - 24));
      this._clampView();
    }
    this.invalidate();
  }

  _zoom(targetBars) {
    const m = this._m;
    if (!m) return;
    const maxBars = Math.max(24, Math.min(600, m.n + 60));
    this.view.bars = clamp(targetBars, 24, maxBars);
    this._clampView();
    this.invalidate();
  }

  _clampView() {
    const m = this._m;
    if (!m) return;
    const maxOffset = Math.max(0, m.n - 24);
    this.view.offset = clamp(this.view.offset, -12, maxOffset);
  }

  /* ------------------------------------------------------------ drawings */

  _drawPoint(p) {
    return { t: this._timeAt(p.x), p: this._priceAt(p.y) };
  }

  _timeAt(x) {
    const m = this._m;
    if (!m || !m.n) return nowMs();
    const i = this._indexAt(x);
    const c = this.data.candles[i];
    if (c) return c.t;
    const last = this.data.candles[m.n - 1];
    return last ? last.t : nowMs();
  }

  _commitDraft() {
    const d = this.draft;
    if (!d) return;
    const def = DRAW_TOOLS.find((t) => t.id === d.tool);
    let text = '';
    if (d.tool === 'text') {
      try { text = window.prompt('Annotation text', '') || ''; } catch (e) { text = ''; }
      if (!text) { this.draft = null; return; }
    }
    const drawing = {
      id: nextDrawingId(),
      tool: d.tool,
      label: def ? def.label : d.tool,
      color: this.colors.drawing,
      points: d.points.slice(0),
      text
    };
    this.drawings.push(drawing);
    this.draft = null;
    this.selected = drawing;
    this._emitDrawings();
    this.invalidate();
  }

  addDrawing(drawing) {
    this.drawings.push(drawing);
    this._emitDrawings();
    this.invalidate();
  }

  removeSelected() {
    if (!this.selected) return false;
    const id = this.selected.id;
    this.drawings = this.drawings.filter((d) => d.id !== id);
    this.selected = null;
    this._emitDrawings();
    this.invalidate();
    return true;
  }

  clearDrawings() {
    if (!this.drawings.length) return;
    this.drawings = [];
    this.selected = null;
    this._emitDrawings();
    this.invalidate();
  }

  _emitDrawings() {
    if (this.hooks.onDrawings) this.hooks.onDrawings(this.drawings);
  }

  _drawingPoints(d) {
    return d.points.map((pt) => {
      const i = this._indexForTime(pt.t);
      return { x: this._x(i), y: this._yPrice(pt.p), p: pt.p, t: pt.t, i };
    });
  }

  _hitAt(x, y) {
    for (let k = this.drawings.length - 1; k >= 0; k--) {
      const d = this.drawings[k];
      const pts = this._drawingPoints(d);
      if (pts.length === 1) {
        const pt = pts[0];
        if (d.tool === 'hline') { if (Math.abs(y - pt.y) < 5) return { drawing: d, index: 0 }; }
        else if (d.tool === 'vline') { if (Math.abs(x - pt.x) < 5) return { drawing: d, index: 0 }; }
        else if (Math.hypot(x - pt.x, y - pt.y) < 9) return { drawing: d, index: 0 };
        continue;
      }
      if (pts.length < 2) continue;
      const a = pts[0];
      const b = pts[1];
      const t = d.tool;
      if (t === 'rect') {
        if (inRect(x, y, a.x, a.y, b.x, b.y)) {
          if (Math.hypot(x - a.x, y - a.y) < 8) return { drawing: d, index: 0 };
          if (Math.hypot(x - b.x, y - b.y) < 8) return { drawing: d, index: 1 };
          return { drawing: d, index: -1 };
        }
        continue;
      }
      if (t === 'hline') {
        if (Math.abs(y - a.y) < 5) return { drawing: d, index: 0 };
        continue;
      }
      if (t === 'fib' || t === 'long' || t === 'short') {
        if (Math.abs(y - a.y) < 6) return { drawing: d, index: 0 };
        if (Math.abs(y - b.y) < 6) return { drawing: d, index: 1 };
        if (distToSegment(x, y, a.x, a.y, b.x, b.y) < 6) return { drawing: d, index: -1 };
        continue;
      }
      if (Math.hypot(x - a.x, y - a.y) < 8) return { drawing: d, index: 0 };
      if (Math.hypot(x - b.x, y - b.y) < 8) return { drawing: d, index: 1 };
      if (distToSegment(x, y, a.x, a.y, b.x, b.y) < 6) return { drawing: d, index: -1 };
    }
    return null;
  }

  _dragDrawing(p) {
    const d = this.grab.drawing;
    const index = this.grab.index;
    const point = this._drawPoint(p);
    if (index >= 0) {
      if (d.points[index]) {
        d.points[index] = point;
      } else {
        d.points[0] = point;
      }
    } else {
      // move the whole shape by the price delta of the first point
      const first = d.points[0];
      if (!first) return;
      const dp = point.p - first.p;
      d.points = d.points.map((q) => ({ t: q.t, p: q.p + dp }));
    }
    this.invalidate();
  }

  /* -------------------------------------------------------------- render */

  _loop() {
    this._frame = () => {
      this._raf = 0;
      if (this._destroyed) return;
      const now = nowMs();
      if (this._dirty || now - this._lastDraw >= 500) {
        this._dirty = false;
        this._lastDraw = now;
        try { this.render(); } catch (err) { console.error('[chart]', err); }
      }
      this._timer = setTimeout(() => {
        this._timer = 0;
        if (!this._destroyed) this._raf = requestAnimationFrame(this._frame);
      }, 500);
    };
    this._raf = requestAnimationFrame(this._frame);
  }

  render() {
    const ctx = this.ctx;
    const W = this.w;
    const H = this.h;
    ctx.fillStyle = this.colors.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'middle';

    const m = this._metrics();
    this._m = m;
    this._yr = this._priceRange();

    this._drawGrid(m);
    this._drawAxes(m);

    if (!this.data || !m.n) {
      ctx.fillStyle = this.colors.text;
      ctx.font = '10px ui-monospace, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.fillText('NO MARKET DATA', W / 2, H / 2);
      ctx.textAlign = 'left';
      return;
    }

    this._drawVolume(m);
    this._drawPrice(m);
    this._drawOverlays(m);
    this._drawOscillators(m);
    this._drawDrawings(m);
    this._drawLegend(m);
    this._drawCross(m);
  }

  _drawGrid(m) {
    const ctx = this.ctx;
    const L = m.L;
    ctx.strokeStyle = this.colors.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const rows = 5;
    for (let i = 0; i <= rows; i++) {
      const y = Math.round(L.price.y + (L.price.h / rows) * i) + 0.5;
      ctx.moveTo(L.price.x, y);
      ctx.lineTo(L.price.x + L.price.w, y);
    }
    if (L.volume) {
      for (let i = 0; i <= 2; i++) {
        const y = Math.round(L.volume.y + (L.volume.h / 2) * i) + 0.5;
        ctx.moveTo(L.volume.x, y);
        ctx.lineTo(L.volume.x + L.volume.w, y);
      }
    }
    for (const sub of L.subs) {
      for (let i = 0; i <= 2; i++) {
        const y = Math.round(sub.y + (sub.h / 2) * i) + 0.5;
        ctx.moveTo(sub.x, y);
        ctx.lineTo(sub.x + sub.w, y);
      }
    }
    ctx.stroke();
  }

  _drawAxes(m) {
    const ctx = this.ctx;
    const L = m.L;
    const r = this._yr;
    ctx.font = '9px ui-monospace, Menlo, monospace';
    ctx.fillStyle = this.colors.axis;
    ctx.textBaseline = 'middle';

    if (r) {
      const rows = 5;
      for (let i = 0; i <= rows; i++) {
        const p = r.lo + ((r.hi - r.lo) * (rows - i)) / rows;
        const y = L.price.y + (L.price.h / rows) * i;
        ctx.textAlign = 'left';
        ctx.fillText(fmt.price(p), L.right + 5, y);
      }
      ctx.strokeStyle = this.colors.grid;
      ctx.beginPath();
      ctx.moveTo(L.right + 0.5, L.price.y);
      ctx.lineTo(L.right + 0.5, L.bottom + 0.5);
      ctx.moveTo(L.price.x, L.bottom + 0.5);
      ctx.lineTo(L.right, L.bottom + 0.5);
      ctx.stroke();
    }

    // time labels
    if (m.n && m.barW > 0) {
      const minGap = 74;
      const stepBars = Math.max(1, Math.ceil(minGap / m.barW));
      const nice = [1, 2, 3, 5, 10, 15, 20, 30, 60, 120, 240, 480, 960];
      let step = nice[nice.length - 1];
      for (const s of nice) { if (s >= stepBars) { step = s; break; } }
      const first = Math.ceil(m.startIdx / step) * step;
      ctx.textAlign = 'center';
      const candles = this.data.candles;
      for (let i = first; i <= m.endIdx; i += step) {
        if (i < 0 || i >= m.n) continue;
        const c = candles[i];
        if (!c) continue;
        const x = this._x(i);
        if (x < L.price.x - 40 || x > L.right + 40) continue;
        ctx.fillStyle = this.colors.grid;
        ctx.strokeStyle = this.colors.grid;
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, L.price.y);
        ctx.lineTo(Math.round(x) + 0.5, L.bottom);
        ctx.stroke();
        ctx.fillStyle = this.colors.axis;
        ctx.fillText(this._timeLabel(c.t), x, L.bottom + 10);
      }
      ctx.textAlign = 'left';
    }

    // pane labels for oscillators
    ctx.textAlign = 'left';
    let k = 0;
    for (const osc of this.oscillators) {
      const sub = L.subs[k++];
      if (!sub) continue;
      ctx.fillStyle = this.colors.text;
      ctx.font = '9px ui-monospace, Menlo, monospace';
      ctx.fillText(osc.label, sub.x + 4, sub.y + 8);
    }
  }

  _drawVolume(m) {
    const L = m.L;
    if (!L.volume) return;
    const ctx = this.ctx;
    const vis = this._visibleRange();
    if (!vis) return;
    const candles = this.data.candles;
    let maxV = 0;
    for (let i = vis.from; i <= vis.to; i++) {
      const c = candles[i];
      if (c && c.v > maxV) maxV = c.v;
    }
    if (maxV <= 0) return;
    const vp = L.volume;
    const bodyW = Math.max(1, Math.min(m.barW - 0.6, 14));
    for (let i = vis.from; i <= vis.to; i++) {
      const c = candles[i];
      if (!c) continue;
      const h = (c.v / maxV) * (vp.h - 6);
      const x = this._x(i);
      ctx.fillStyle = c.c >= c.o ? this.colors.volUp : this.colors.volDn;
      ctx.fillRect(x - bodyW / 2, vp.y + vp.h - h, bodyW, h);
    }
  }

  _drawPrice(m) {
    const ctx = this.ctx;
    const vis = this._visibleRange();
    if (!vis) return;
    if (this.opts.type === 'line') { this._drawLineChart(m, vis); return; }
    if (this.opts.type === 'area') { this._drawAreaChart(m, vis); return; }
    if (this.opts.type === 'ohlc') { this._drawOhlc(m, vis); return; }
    this._drawCandles(m, vis, this.opts.type === 'ha');
  }

  _haCandles() {
    const candles = this.data.candles;
    const out = new Array(candles.length);
    let prev = null;
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      if (!c) continue;
      const close = (c.o + c.h + c.l + c.c) / 4;
      const open = prev ? (prev.o + prev.c) / 2 : (c.o + c.c) / 2;
      out[i] = { t: c.t, o: open, h: Math.max(c.h, open, close), l: Math.min(c.l, open, close), c: close, v: c.v };
      prev = out[i];
    }
    return out;
  }

  _drawCandles(m, vis, heikin) {
    const ctx = this.ctx;
    const candles = heikin ? this._haCandles() : this.data.candles;
    const bodyW = Math.max(1, Math.min(m.barW - 0.6, 20));
    ctx.lineWidth = 1;
    for (let i = vis.from; i <= vis.to; i++) {
      const c = candles[i];
      if (!c) continue;
      const x = this._x(i);
      const yH = this._yPrice(c.h);
      const yL = this._yPrice(c.l);
      const yO = this._yPrice(c.o);
      const yC = this._yPrice(c.c);
      const up = c.c >= c.o;
      ctx.strokeStyle = up ? this.colors.up : this.colors.dn;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, yH);
      ctx.lineTo(Math.round(x) + 0.5, yL);
      ctx.stroke();
      const top = Math.min(yO, yC);
      const bh = Math.max(1, Math.abs(yC - yO));
      ctx.fillStyle = up ? this.colors.up : this.colors.dn;
      ctx.fillRect(x - bodyW / 2, top, bodyW, bh);
    }
  }

  _drawOhlc(m, vis) {
    const ctx = this.ctx;
    const candles = this.data.candles;
    const tick = Math.max(2, Math.min(m.barW * 0.4, 6));
    ctx.lineWidth = 1;
    for (let i = vis.from; i <= vis.to; i++) {
      const c = candles[i];
      if (!c) continue;
      const x = this._x(i);
      const yH = this._yPrice(c.h);
      const yL = this._yPrice(c.l);
      const yO = this._yPrice(c.o);
      const yC = this._yPrice(c.c);
      const up = c.c >= c.o;
      ctx.strokeStyle = up ? this.colors.up : this.colors.dn;
      ctx.beginPath();
      ctx.moveTo(x, yH);
      ctx.lineTo(x, yL);
      ctx.moveTo(x - tick, yO);
      ctx.lineTo(x, yO);
      ctx.moveTo(x, yC);
      ctx.lineTo(x + tick, yC);
      ctx.stroke();
    }
  }

  _drawLineChart(m, vis) {
    const ctx = this.ctx;
    const candles = this.data.candles;
    ctx.strokeStyle = this.colors.up;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    let started = false;
    for (let i = vis.from; i <= vis.to; i++) {
      const c = candles[i];
      if (!c) continue;
      const x = this._x(i);
      const y = this._yPrice(c.c);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  _drawAreaChart(m, vis) {
    const ctx = this.ctx;
    const candles = this.data.candles;
    const L = m.L;
    ctx.beginPath();
    let started = false;
    let firstX = 0;
    let lastX = 0;
    for (let i = vis.from; i <= vis.to; i++) {
      const c = candles[i];
      if (!c) continue;
      const x = this._x(i);
      const y = this._yPrice(c.c);
      if (!started) { ctx.moveTo(x, y); firstX = x; started = true; }
      else ctx.lineTo(x, y);
      lastX = x;
    }
    if (!started) return;
    const grad = ctx.createLinearGradient(0, L.price.y, 0, L.price.y + L.price.h);
    grad.addColorStop(0, 'rgba(31,191,117,0.20)');
    grad.addColorStop(1, 'rgba(31,191,117,0.02)');
    ctx.lineTo(lastX, L.price.y + L.price.h);
    ctx.lineTo(firstX, L.price.y + L.price.h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    this._drawLineChart(m, vis);
  }

  _drawOverlays(m) {
    const ctx = this.ctx;
    const vis = this._visibleRange();
    if (!vis) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(m.L.price.x, m.L.price.y, m.L.price.w, m.L.price.h);
    ctx.clip();
    for (const ov of this.overlays) {
      for (const line of ov.lines) {
        ctx.strokeStyle = line.color;
        ctx.globalAlpha = line.hist ? 0.5 : 1;
        ctx.lineWidth = line.width || 1;
        ctx.beginPath();
        let started = false;
        for (let i = vis.from; i <= vis.to; i++) {
          const v = line.values[i];
          if (!isNum(v)) { started = false; continue; }
          const x = this._x(i);
          const y = this._yPrice(v);
          if (!started) { ctx.moveTo(x, y); started = true; }
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }
    ctx.restore();
  }

  _drawOscillators(m) {
    const ctx = this.ctx;
    const vis = this._visibleRange();
    if (!vis) return;
    const L = m.L;
    for (let k = 0; k < this.oscillators.length; k++) {
      const osc = this.oscillators[k];
      const sub = L.subs[k];
      if (!sub) continue;
      let lo = Infinity;
      let hi = -Infinity;
      for (const line of osc.lines) {
        for (let i = vis.from; i <= vis.to; i++) {
          const v = line.values[i];
          if (!isNum(v)) continue;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
      if (lo === hi) { lo -= 1; hi += 1; }
      const pad = (hi - lo) * 0.08;
      lo -= pad;
      hi += pad;
      const yOf = (v) => sub.y + sub.h - ((v - lo) / (hi - lo)) * sub.h;

      // reference lines
      ctx.strokeStyle = this.colors.grid;
      if (osc.id === 'rsi' || osc.id === 'stoch') {
        for (const level of [30, 50, 70]) {
          if (level < lo || level > hi) continue;
          const y = yOf(level);
          ctx.beginPath();
          ctx.moveTo(sub.x, y);
          ctx.lineTo(sub.x + sub.w, y);
          ctx.stroke();
        }
      }
      if (osc.id === 'macd' && 0 >= lo && 0 <= hi) {
        const y = yOf(0);
        ctx.beginPath();
        ctx.moveTo(sub.x, y);
        ctx.lineTo(sub.x + sub.w, y);
        ctx.stroke();
      }

      // right axis values
      ctx.fillStyle = this.colors.axis;
      ctx.font = '9px ui-monospace, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(fmt.price(hi), sub.x + sub.w + 5, sub.y + 8);
      ctx.fillText(fmt.price(lo), sub.x + sub.w + 5, sub.y + sub.h - 8);

      ctx.save();
      ctx.beginPath();
      ctx.rect(sub.x, sub.y, sub.w, sub.h);
      ctx.clip();

      for (const line of osc.lines) {
        if (line.hist) {
          for (let i = vis.from; i <= vis.to; i++) {
            const v = line.values[i];
            if (!isNum(v)) continue;
            const y0 = yOf(0);
            const y1 = yOf(v);
            const x = this._x(i);
            ctx.fillStyle = v >= 0 ? 'rgba(31,191,117,0.30)' : 'rgba(224,74,78,0.30)';
            ctx.fillRect(x - Math.max(1, m.barW / 2), Math.min(y0, y1), Math.max(1, m.barW - 0.6), Math.abs(y1 - y0));
          }
          continue;
        }
        ctx.strokeStyle = line.color;
        ctx.lineWidth = line.width || 1;
        ctx.beginPath();
        let started = false;
        for (let i = vis.from; i <= vis.to; i++) {
          const v = line.values[i];
          if (!isNum(v)) { started = false; continue; }
          const x = this._x(i);
          const y = yOf(v);
          if (!started) { ctx.moveTo(x, y); started = true; }
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.restore();

      // pane boundary
      ctx.strokeStyle = this.colors.grid;
      ctx.beginPath();
      ctx.moveTo(sub.x, sub.y + 0.5);
      ctx.lineTo(sub.x + sub.w, sub.y + 0.5);
      ctx.stroke();
    }
  }

  _drawDrawings(m) {
    const ctx = this.ctx;
    const price = m.L.price;
    ctx.save();
    ctx.beginPath();
    ctx.rect(price.x, price.y, price.w, price.h);
    ctx.clip();
    ctx.font = '9px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'middle';

    const all = this.drawings.slice();
    if (this.draft) {
      const def = DRAW_TOOLS.find((t) => t.id === this.draft.tool);
      all.push({
        id: '__draft',
        tool: this.draft.tool,
        color: '#00f0ff',
        points: this.draft.points,
        draft: true
      });
    }

    for (const d of all) {
      const pts = this._drawingPoints(d);
      if (!pts.length) continue;
      const isSel = this.selected && this.selected.id === d.id;
      const color = isSel ? '#00f0ff' : (d.color || this.colors.drawing);
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 1;

      if (d.tool === 'hline' || (d.tool === 'text' && pts.length === 1)) {
        const a = pts[0];
        if (d.tool === 'hline') {
          ctx.setLineDash(d.draft ? [4, 3] : []);
          ctx.beginPath();
          ctx.moveTo(price.x, a.y);
          ctx.lineTo(price.x + price.w, a.y);
          ctx.stroke();
          ctx.setLineDash([]);
          const label = fmt.price(a.p);
          ctx.fillStyle = color;
          ctx.fillText(label, price.x + 4, a.y - 7);
        } else {
          ctx.fillStyle = color;
          ctx.fillText(d.text || 'TEXT', a.x + 3, a.y - 8);
          ctx.strokeRect(a.x, a.y - 4, Math.max(10, (d.text || 'TEXT').length * 5.6), 8);
        }
        this._handles(pts, isSel);
        continue;
      }

      if (d.tool === 'vline') {
        const a = pts[0];
        ctx.setLineDash(d.draft ? [4, 3] : []);
        ctx.beginPath();
        ctx.moveTo(a.x, price.y);
        ctx.lineTo(a.x, price.y + price.h);
        ctx.stroke();
        ctx.setLineDash([]);
        this._handles(pts, isSel);
        continue;
      }

      if (pts.length < 2) { this._handles(pts, isSel); continue; }
      const a = pts[0];
      const b = pts[1];

      if (d.tool === 'trend') {
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      } else if (d.tool === 'rect') {
        ctx.globalAlpha = 0.07;
        ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
        ctx.globalAlpha = 1;
        ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      } else if (d.tool === 'fib') {
        const levels = fibLadder(a.p, b.p);
        for (const lvl of levels) {
          const y = this._yPrice(lvl.p);
          ctx.setLineDash(lvl.ratio === 0 || lvl.ratio === 1 ? [] : [3, 3]);
          ctx.strokeStyle = color;
          ctx.beginPath();
          ctx.moveTo(Math.min(a.x, b.x), y);
          ctx.lineTo(Math.max(a.x, b.x), y);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = color;
          const ratio = (lvl.ratio * 100).toFixed(1).replace('.0', '');
          ctx.fillText(ratio + '% ' + fmt.price(lvl.p), Math.min(a.x, b.x) + 3, y - 6);
        }
      } else if (d.tool === 'measure') {
        const dp = b.p - a.p;
        const pct = a.p !== 0 ? (dp / a.p) * 100 : 0;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        const text = fmt.price(dp) + ' (' + fmt.pct(pct) + ')';
        ctx.fillStyle = '#080d16';
        ctx.fillRect(midX - 2, midY - 8, text.length * 5.6 + 6, 14);
        ctx.fillStyle = color;
        ctx.fillText(text, midX + 1, midY - 1);
      } else if (d.tool === 'long' || d.tool === 'short') {
        const isLong = d.tool === 'long';
        const entry = a.p;
        const stop = b.p;
        const risk = Math.abs(entry - stop);
        const target = isLong ? entry + risk * 2 : entry - risk * 2;
        const yE = this._yPrice(entry);
        const yS = this._yPrice(stop);
        const yT = this._yPrice(target);
        const xL = Math.min(a.x, b.x);
        const xR = Math.max(a.x, b.x);
        ctx.fillStyle = 'rgba(31,191,117,0.10)';
        ctx.fillRect(xL, Math.min(yE, yT), xR - xL, Math.abs(yT - yE));
        ctx.fillStyle = 'rgba(224,74,78,0.12)';
        ctx.fillRect(xL, Math.min(yE, yS), xR - xL, Math.abs(yS - yE));
        ctx.strokeStyle = color;
        ctx.beginPath();
        ctx.moveTo(xL, yE); ctx.lineTo(xR, yE);
        ctx.moveTo(xL, yS); ctx.lineTo(xR, yS);
        ctx.moveTo(xL, yT); ctx.lineTo(xR, yT);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.fillText((isLong ? 'LONG' : 'SHORT') + ' E ' + fmt.price(entry) + ' / R ' + fmt.price(risk), xL + 3, Math.min(yE, yT) + 8);
        ctx.fillText('TARGET ' + fmt.price(target), xL + 3, yT - 6);
        ctx.fillText('STOP ' + fmt.price(stop), xL + 3, yS + 9);
      }

      this._handles(pts, isSel);
    }

    ctx.restore();
  }

  _handles(pts, isSel) {
    if (!isSel) return;
    const ctx = this.ctx;
    for (const p of pts) {
      ctx.fillStyle = '#080d16';
      ctx.strokeStyle = '#00f0ff';
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  _drawLegend(m) {
    const ctx = this.ctx;
    const d = this.data;
    if (!d) return;
    const L = m.L;
    const candles = d.candles;
    const idx = this.cross && this.cross.index >= 0 ? this.cross.index : m.n - 1;
    const c = candles[idx];
    const stale = nowMs() - (d.updated || 0) > 20000;
    const stateLabel = d.state === 'ready' ? 'LIVE' : stale ? 'STALE' : String(d.state || '').toUpperCase();
    const color = stale ? '#ffb800' : '#8b97a5';

    ctx.font = '9.5px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    /* keep the readout inside the plot area so it never runs under the price axis */
    const narrow = L.right < 470;
    const title = d.symbol.replace('USDT', '/USDT') + '  ' + d.tf + '  ·  ' +
      (d.source || '—').toUpperCase() + (narrow ? '' : '  ·  ' + stateLabel);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, Math.max(0, L.right - 2), Math.max(0, L.price.y - 1));
    ctx.clip();
    ctx.fillStyle = '#e6f1f7';
    ctx.fillText(title, 6, 10);

    if (c) {
      const chg = c.o ? ((c.c - c.o) / c.o) * 100 : NaN;
      ctx.fillStyle = this.colors.text;
      ctx.fillText(narrow
        ? 'O ' + fmt.price(c.o) + '  C ' + fmt.price(c.c) + '  ' + fmt.pct(chg)
        : 'O ' + fmt.price(c.o) + '  H ' + fmt.price(c.h) + '  L ' + fmt.price(c.l) +
          '  C ' + fmt.price(c.c) + '  ' + fmt.pct(chg) + '  V ' + fmt.compact(c.v),
      6, 21);
      if (stale) {
        ctx.fillStyle = color;
        ctx.fillText('LAST UPDATE ' + fmt.ago(d.updated) + ' — NOT LIVE', 6, 32);
      }
    }
    ctx.restore();
    ctx.textAlign = 'left';
  }

  _drawCross(m) {
    const cr = this.cross;
    if (!cr) return;
    const ctx = this.ctx;
    const L = m.L;
    if (cr.x > L.right) return;
    ctx.strokeStyle = this.colors.cross;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(Math.round(cr.x) + 0.5, L.price.y);
    ctx.lineTo(Math.round(cr.x) + 0.5, L.bottom);
    if (cr.y >= L.price.y && cr.y <= L.price.y + L.price.h) {
      ctx.moveTo(L.price.x, Math.round(cr.y) + 0.5);
      ctx.lineTo(L.right, Math.round(cr.y) + 0.5);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.font = '9px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'middle';
    const label = fmt.price(cr.price);
    const w = label.length * 5.8 + 8;
    ctx.fillStyle = '#0d1522';
    ctx.fillRect(L.right + 1, cr.y - 7, Math.min(AXIS_W - 2, w), 14);
    ctx.strokeStyle = '#1b2a38';
    ctx.strokeRect(L.right + 1, cr.y - 7, Math.min(AXIS_W - 2, w), 14);
    ctx.fillStyle = '#e6f1f7';
    ctx.textAlign = 'left';
    ctx.fillText(label, L.right + 5, cr.y);

    const c = this.data ? this.data.candles[cr.index] : null;
    if (c) {
      const tLabel = fmt.clock(c.t);
      const tw = tLabel.length * 5.8 + 8;
      const tx = clamp(cr.x - tw / 2, 0, L.right - tw);
      ctx.fillStyle = '#0d1522';
      ctx.fillRect(tx, L.bottom + 1, tw, 15);
      ctx.strokeStyle = '#1b2a38';
      ctx.strokeRect(tx, L.bottom + 1, tw, 15);
      ctx.fillStyle = '#e6f1f7';
      ctx.textAlign = 'center';
      ctx.fillText(tLabel, tx + tw / 2, L.bottom + 9);
      ctx.textAlign = 'left';
    }
  }
}
