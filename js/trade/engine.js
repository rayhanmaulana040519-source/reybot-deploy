// REYBOT — risk, paper execution, portfolio analytics and backtesting.
// Paper trading is the default and only enabled environment. Live execution
// is refused unless authorised exchange credentials exist, and no live order
// path is exposed to the browser at all.

import {
  bus, nowMs, isNum, clamp, fmt, avg, stdev, median, pctChange, log, prefs
} from '../core.js';
import { disp } from '../data/sources.js';
import { POLICY, policyDisp } from './policy.js';
import { ema, rsi, atr } from '../chart/indicators.js';

const START_EQUITY = 100000;   // historical backtest sizing only, not the paper account

function modelSlipBps(feed, symbol, qty, price) {
  const book = feed.book(symbol);
  let spreadBps = 0;
  if (book && !book.stale && book.bids.length && book.asks.length) {
    const bid = book.bids[0][0];
    const ask = book.asks[0][0];
    if (bid > 0 && ask > 0) spreadBps = ((ask - bid) / ((ask + bid) / 2)) * 10000;
  }
  const notional = Math.abs(qty * price);
  const impact = Math.min(18, notional / 2500);
  return Math.max(0, spreadBps / 2 + impact);
}

/* ============================================================ RISK ==== */

export class RiskEngine {
  constructor(broker) {
    this.broker = broker;
    this.policy = POLICY;
    this.policyId = POLICY.id;
    this.locked = false;
    this.lockReason = '';
    /* every limit comes from policy_id axon-micro-300k-idr-v1; app.js replaces
       this config with the validated config/risk_policy_micro.json document */
    this.cfg = {
      riskPerTrade: POLICY.loss.maxRiskPerTrade / POLICY.initialEquity,   // 1.51% of the $18.50 book
      maxRiskPerTrade: POLICY.loss.maxRiskPerTrade,
      minNotional: POLICY.sizing.minNotional,
      maxNotional: POLICY.sizing.maxNotional,
      maxNotionalPct: POLICY.sizing.maxExposurePct / 100,
      maxGrossExposurePct: POLICY.sizing.maxExposurePct / 100,
      maxPositions: POLICY.sizing.maxPositions,
      maxOpenOrders: POLICY.sizing.maxOpenOrders,
      maxSectorPct: 0.45,
      maxDailyLoss: POLICY.loss.maxDailyLoss,
      maxDrawdownPct: POLICY.loss.maxDrawdownPct / 100,
      minConfidence: 0.55,
      maxSlipBps: POLICY.gates.maxSlippageBps,
      maxSpreadBps: POLICY.gates.maxSpreadBps,
      maxBookShare: 0.10,
      minNetEdgeBps: POLICY.gates.minNetEdgeBps,
      signalTtlMs: POLICY.gates.signalTtlMs,
      cooldownMs: POLICY.loss.cooldownMs,
      maxTradesPerDay: POLICY.loss.maxTradesPerDay,
      maxLeverage: POLICY.leverage.max,
      failClosedStale: POLICY.gates.failClosedStale
    };
  }

  /* validated policy document (exact decimals already parsed by contracts) */
  applyPolicy(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    this.cfg = Object.assign({}, this.cfg, cfg);
    this.policyId = cfg.id || this.policyId || POLICY.id;
    this.locked = false;
    this.lockReason = '';
    if (this.broker) {
      this.broker.policyId = this.policyId;
      if (isNum(cfg.startEquity) && cfg.startEquity > 0) this.broker.startEquity = cfg.startEquity;
    }
    return true;
  }

  /* fail closed: an unreadable or tampered policy document blocks new orders */
  lockPolicy(reason) {
    this.locked = true;
    this.lockReason = String(reason || 'policy unavailable');
  }

  atrPct(symbol) {
    const s = this.broker.feed.series1m(symbol);
    if (!s || s.candles.length < 20) return NaN;
    const a = atr(s.candles, 14);
    const last = a[a.length - 1];
    const px = s.candles[s.candles.length - 1].c;
    if (!isNum(last) || !isNum(px) || px <= 0) return NaN;
    return (last / px) * 100;
  }

  correlatedExposure(bySector) {
    const out = {};
    for (const key of Object.keys(bySector || {})) out[key] = bySector[key];
    return out;
  }

  vetoReason(broker) {
    const b = broker || this.broker;
    if (!b) return 'BROKER UNAVAILABLE';
    if (b.kill) return 'KILL SWITCH ENGAGED';
    const eq = b.equity();
    if (!isNum(eq) || eq <= 0) return 'NON-POSITIVE EQUITY';
    if (b.dayStart > 0) {
      const loss = b.dayStart - eq;
      if (loss >= this.cfg.maxDailyLoss) {
        return 'DAILY LOSS LIMIT ($' + loss.toFixed(2) + ' ≥ $' + this.cfg.maxDailyLoss.toFixed(2) + ')';
      }
    }
    if (b.peak > 0) {
      const dd = ((b.peak - eq) / b.peak) * 100;
      if (dd >= this.cfg.maxDrawdownPct * 100) return 'MAX DRAWDOWN LIMIT (' + dd.toFixed(2) + '%)';
    }
    return '';
  }

  checks() {
    const b = this.broker;
    if (!b) return [{ name: 'BROKER', ok: false, detail: 'unavailable' }];
    const eq = b.equity();
    const dayLoss = b.dayStart > 0 && isNum(eq) ? Math.max(0, b.dayStart - eq) : 0;
    const dd = b.peak > 0 && isNum(eq) ? Math.max(0, ((b.peak - eq) / b.peak) * 100) : 0;
    const working = b.orders.filter((o) => o && o.status === 'working').length;
    return [
      { name: 'POLICY LOCK', ok: !this.locked, detail: this.locked ? this.lockReason : 'PAPER_ONLY · ' + (this.policyId || POLICY.id) },
      { name: 'POLICY', ok: true, detail: POLICY.id + ' · PAPER · $' + POLICY.initialEquity.toFixed(2) },
      { name: 'KILL SWITCH', ok: !b.kill, detail: b.kill ? 'ENGAGED' : 'CLEAR' },
      { name: 'DAILY LOSS', ok: dayLoss < this.cfg.maxDailyLoss, detail: '$' + dayLoss.toFixed(2) + ' / $' + this.cfg.maxDailyLoss.toFixed(2) },
      { name: 'DRAWDOWN', ok: dd < this.cfg.maxDrawdownPct * 100, detail: dd.toFixed(2) + '% / ' + (this.cfg.maxDrawdownPct * 100).toFixed(0) + '%' },
      { name: 'POSITIONS', ok: b.positions.length < this.cfg.maxPositions, detail: b.positions.length + ' / ' + this.cfg.maxPositions + ' open' },
      { name: 'WORKING ORDERS', ok: working < this.cfg.maxOpenOrders, detail: working + ' / ' + this.cfg.maxOpenOrders + ' working' },
      { name: 'DAILY TRADES', ok: (b.tradesToday || 0) < this.cfg.maxTradesPerDay, detail: (b.tradesToday || 0) + ' / ' + this.cfg.maxTradesPerDay + ' entries' },
      { name: 'EXECUTION', ok: b.env === 'paper', detail: b.env === 'paper' ? 'PAPER' : 'LIVE BLOCKED' }
    ];
  }

  evaluate(intent, broker) {
    const checks = [];
    const reasons = [];
    const b = broker || this.broker;
    const f = b.feed;
    const symbol = intent.symbol;
    const quote = f.quote(symbol);

    const push = (name, ok, detail) => {
      checks.push({ name, ok, detail });
      if (!ok) reasons.push(name + ': ' + detail);
    };

    const book = f.book(symbol);
    let spreadBps = NaN;
    if (book && !book.stale && book.bids.length && book.asks.length) {
      const bid = book.bids[0][0];
      const ask = book.asks[0][0];
      if (isNum(bid) && isNum(ask) && bid > 0 && ask > bid) {
        spreadBps = ((ask - bid) / ((ask + bid) / 2)) * 10000;
      }
    }

    push('SYMBOL', Array.isArray(f.symbols) && f.symbols.includes(symbol), f.symbols && f.symbols.includes(symbol) ? disp(symbol) : 'unsupported symbol');
    const allowed = Array.isArray(this.cfg.allowedInstruments) && this.cfg.allowedInstruments.length
      ? this.cfg.allowedInstruments : POLICY.gates.allowedInstruments.map(policyDisp);
    const policySymbol = policyDisp(symbol);
    push('POLICY INSTRUMENT', allowed.indexOf(policySymbol) >= 0,
      allowed.indexOf(policySymbol) >= 0 ? policySymbol + ' is in the policy allowlist' : 'not one of ' + allowed.join(' / '));
    push('POLICY LOCK', !this.locked, this.locked ? this.lockReason : this.policyId + ' · PAPER_ONLY');
    push('SIDE', intent.side === 'long' || intent.side === 'short', intent.side === 'long' || intent.side === 'short' ? intent.side : 'must be long or short');
    push('KILL SWITCH', !b.kill, b.kill ? 'engaged' : 'clear');
    push('EXECUTION ENV', b.env === 'paper', b.env === 'paper' ? 'paper' : 'live execution is not enabled');
    push('DATA FRESHNESS', !!quote && !quote.stale && isNum(quote.price) && quote.price > 0,
      quote ? (quote.stale ? 'stale ' + fmt.ago(quote.ts) : 'fresh') : 'no quote');

    const signalTs = isNum(intent.signalTs) ? intent.signalTs : isNum(intent.ts) ? intent.ts : NaN;
    push('SIGNAL TTL', !isNum(signalTs) || nowMs() - signalTs <= this.cfg.signalTtlMs,
      isNum(signalTs) ? fmt.dur(nowMs() - signalTs) + ' / ' + fmt.dur(this.cfg.signalTtlMs) : 'manual order — not applicable');

    const isLimit = intent.type === 'limit';
    const limitPriceValid = !isLimit || (isNum(intent.price) && intent.price > 0);
    push('LIMIT PRICE', limitPriceValid, !isLimit ? 'not applicable' : (limitPriceValid ? fmt.price(intent.price) : 'positive price required'));

    if (intent.confidence !== undefined) {
      push('CONFIDENCE', isNum(intent.confidence) && intent.confidence >= this.cfg.minConfidence,
        isNum(intent.confidence) ? (intent.confidence * 100).toFixed(0) + '% ≥ ' + (this.cfg.minConfidence * 100).toFixed(0) + '%' : 'not supplied or invalid');
    }

    const workingOrders = (b.orders || []).filter((o) => o && o.status === 'working');
    const occupiedSymbols = new Set(b.positions.map((p) => p.symbol));
    for (const order of workingOrders) occupiedSymbols.add(order.symbol);
    const duplicate = occupiedSymbols.has(symbol);
    push('DUPLICATE', !duplicate, duplicate ? 'position or working order already exists on ' + disp(symbol) : 'none');
    push('POSITION COUNT', b.positions.length < this.cfg.maxPositions,
      b.positions.length + ' / ' + this.cfg.maxPositions + ' open positions');
    push('WORKING ORDERS', workingOrders.length < this.cfg.maxOpenOrders,
      workingOrders.length + ' / ' + this.cfg.maxOpenOrders + ' working orders');

    const sinceLoss = b.lastLossAt ? nowMs() - b.lastLossAt : NaN;
    const cooled = !b.lastLossAt || sinceLoss >= this.cfg.cooldownMs;
    push('POST-LOSS COOLDOWN', cooled,
      b.lastLossAt
        ? (cooled ? 'elapsed ' + fmt.dur(sinceLoss) : 'wait ' + fmt.dur(this.cfg.cooldownMs - sinceLoss))
        : 'no closed loss this session');
    push('DAILY TRADES', (b.tradesToday || 0) < this.cfg.maxTradesPerDay,
      (b.tradesToday || 0) + ' / ' + this.cfg.maxTradesPerDay + ' entries today');

    const veto = this.vetoReason(b);
    push('RISK POSTURE', !veto, veto || 'nominal');

    const spreadOk = isNum(spreadBps) && spreadBps <= this.cfg.maxSpreadBps;
    push('SPREAD', spreadOk,
      isNum(spreadBps) ? spreadBps.toFixed(2) + 'bp ≤ ' + this.cfg.maxSpreadBps.toFixed(1) + 'bp'
        : this.cfg.failClosedStale ? 'no fresh book — fail closed' : 'not measurable');

    const entry = isLimit && limitPriceValid ? intent.price : (quote && isNum(quote.price) ? quote.price : NaN);
    if (!isNum(entry)) {
      push('ENTRY PRICE', false, 'no live price');
      return { ok: false, reasons, checks, qty: 0, notional: 0, entry, stop: NaN };
    }

    const eq = b.equity();
    const atrPct = this.atrPct(symbol);
    const autoStopPct = isNum(atrPct) ? clamp(atrPct * 1.5 / 100, 0.002, 0.05) : 0.008;
    const longSide = intent.side === 'long';
    const stopProvided = intent.stop !== undefined && intent.stop !== null && intent.stop !== '';
    const stopValueValid = !stopProvided || (isNum(intent.stop) && intent.stop > 0);
    push('STOP PRICE', stopValueValid, stopValueValid ? 'valid' : 'must be a positive number');
    const stop = stopProvided && stopValueValid ? intent.stop
      : longSide ? entry * (1 - autoStopPct) : entry * (1 + autoStopPct);
    const stopOk = longSide ? stop < entry : stop > entry;
    push('STOP DISTANCE', stopOk, stopOk ? fmt.price(Math.abs(entry - stop)) + ' (' + (Math.abs(entry - stop) / entry * 100).toFixed(2) + '%)' : 'stop on the wrong side of entry');

    const riskUnit = Math.abs(entry - stop);
    const qtyProvided = intent.qty !== undefined && intent.qty !== null && intent.qty !== '' && !Number.isNaN(intent.qty);
    const qtyValid = !qtyProvided || (isNum(intent.qty) && intent.qty > 0);
    push('QUANTITY', qtyValid, qtyValid ? (qtyProvided ? 'positive quantity' : 'risk-sized') : 'must be a positive number');
    const riskPct = intent.riskPct === undefined ? this.cfg.riskPerTrade : intent.riskPct;
    const riskPctValid = isNum(riskPct) && riskPct > 0 && riskPct <= this.cfg.riskPerTrade;
    push('RISK BUDGET', riskPctValid, riskPctValid ? (riskPct * 100).toFixed(2) + '% of equity' : 'must be > 0 and ≤ ' + (this.cfg.riskPerTrade * 100).toFixed(2) + '%');

    const usedGross = b.exposure();
    const maxNotional = isNum(eq) && eq > 0 ? Math.min(eq * this.cfg.maxNotionalPct, this.cfg.maxNotional) : 0;
    const maxGross = isNum(eq) && eq > 0 ? eq * this.cfg.maxGrossExposurePct : 0;
    const grossRoom = isNum(usedGross) ? Math.max(0, maxGross - usedGross) : 0;
    const riskBudget = isNum(eq) && eq > 0 && riskPctValid
      ? Math.min(eq * riskPct, this.cfg.maxRiskPerTrade) : 0;
    const riskQty = riskUnit > 0 ? riskBudget / riskUnit : 0;
    const capacityQty = entry > 0 ? Math.min(maxNotional, grossRoom) / entry : 0;
    const qty = qtyProvided ? (qtyValid ? intent.qty : 0) : Math.min(riskQty, capacityQty);
    const notional = qty * entry;
    const riskAmount = qty * riskUnit;
    const riskWithinBudget = isNum(riskAmount) && riskUnit > 0 && qty > 0 && riskPctValid && isNum(eq) && eq > 0 && riskAmount <= riskBudget + 1e-9;
    push('RISK PER TRADE', riskWithinBudget,
      isNum(riskAmount) && isNum(riskBudget) ? '$' + riskAmount.toFixed(2) + ' ≤ $' + riskBudget.toFixed(2) : 'valid stop, equity and quantity required');
    push('MIN NOTIONAL', isNum(notional) && notional >= this.cfg.minNotional,
      isNum(notional) ? '$' + notional.toFixed(2) + ' ≥ $' + this.cfg.minNotional.toFixed(2) : 'invalid notional');
    push('MAX NOTIONAL', isNum(notional) && notional <= maxNotional + 1e-6,
      isNum(notional) ? '$' + notional.toFixed(2) + ' ≤ $' + maxNotional.toFixed(2) : 'invalid notional');
    const grossOk = isNum(usedGross) && isNum(notional) && isNum(eq) && eq > 0 && usedGross + notional <= maxGross + 1e-6;
    push('GROSS EXPOSURE', grossOk,
      isNum(usedGross) && isNum(notional) ? '$' + (usedGross + notional).toFixed(2) + ' ≤ $' + maxGross.toFixed(2) : 'invalid exposure');

    if (book && book.stale) push('BOOK FRESHNESS', false, 'order book is stale');
    else if (book) push('BOOK FRESHNESS', true, 'fresh');
    else push('BOOK FRESHNESS', !this.cfg.failClosedStale, 'no book received — fail closed by policy');

    if (book && !book.stale) {
      const sideDepth = intent.side === 'long' ? book.asks : book.bids;
      const levels = Array.isArray(sideDepth) ? sideDepth.slice(0, 5) : [];
      const depth = levels.reduce((sum, level) => Array.isArray(level) && isNum(level[0]) && isNum(level[1]) && level[0] > 0 && level[1] > 0
        ? sum + level[0] * level[1] : sum, 0);
      push('LIQUIDITY', depth > 0 && notional <= depth * this.cfg.maxBookShare,
        depth > 0 ? '$' + notional.toFixed(2) + ' of $' + (depth * this.cfg.maxBookShare).toFixed(2) + ' cap' : 'book has no valid side depth');
    } else {
      push('LIQUIDITY', true, book ? 'stale book; depth excluded' : 'no book available');
    }
    const slipBps = modelSlipBps(f, symbol, qty, entry);
    push('SLIPPAGE', isNum(slipBps) && slipBps <= this.cfg.maxSlipBps,
      slipBps.toFixed(2) + 'bp ≤ ' + this.cfg.maxSlipBps.toFixed(1) + 'bp');

    const sector = f.meta(symbol).sector || '—';
    const sectorExposure = b.exposureBySector();
    const sectorNotional = sectorExposure[sector] || 0;
    const maxSector = isNum(eq) && eq > 0 ? eq * this.cfg.maxSectorPct : 0;
    push('CONCENTRATION', isNum(sectorNotional) && sectorNotional + notional <= maxSector + 1e-6,
      '$' + (sectorNotional + notional).toFixed(2) + ' ' + sector + ' ≤ $' + maxSector.toFixed(2));

    const impliedLeverage = isNum(eq) && eq > 0 ? (usedGross + notional) / eq : NaN;
    const leverageOk = (!isNum(intent.leverage) || intent.leverage <= this.cfg.maxLeverage) &&
      (!isNum(impliedLeverage) || impliedLeverage <= this.cfg.maxLeverage + 1e-9);
    push('MAX LEVERAGE', leverageOk,
      isNum(impliedLeverage)
        ? impliedLeverage.toFixed(2) + 'x ≤ ' + this.cfg.maxLeverage.toFixed(1) + 'x · ' + POLICY.leverage.mode + ' · no borrow modelled'
        : 'invalid exposure');

    const autoTarget = riskUnit > 0
      ? (longSide ? entry + riskUnit * 2 : entry - riskUnit * 2)
      : NaN;
    const targetProvided = intent.target !== undefined && intent.target !== null && intent.target !== '';
    const target = targetProvided ? intent.target : autoTarget;
    const targetOk = isNum(target) && target > 0 && (longSide ? target > entry : target < entry);
    push('TARGET', targetOk, targetOk ? fmt.price(target) : 'must be beyond entry in the trade direction');

    const grossEdgeBps = targetOk ? (Math.abs(target - entry) / entry) * 10000 : NaN;
    const feeBps = 8;   // 4 bp entry + 4 bp exit
    const costBps = isNum(grossEdgeBps)
      ? feeBps + (isNum(slipBps) ? slipBps : NaN) + (isNum(spreadBps) ? spreadBps / 2 : 0)
      : NaN;
    const netEdgeBps = isNum(grossEdgeBps) && isNum(costBps) ? grossEdgeBps - costBps : NaN;
    push('NET EDGE', isNum(netEdgeBps) && netEdgeBps >= this.cfg.minNetEdgeBps,
      isNum(netEdgeBps)
        ? 'est ' + netEdgeBps.toFixed(2) + 'bp ≥ ' + this.cfg.minNetEdgeBps.toFixed(1) + 'bp'
        : 'not estimable');

    const ok = checks.every((c) => c.ok);
    if (!ok) {
      return {
        ok: false,
        reasons: checks.filter((c) => !c.ok).map((c) => c.name + ' — ' + c.detail),
        checks, qty, notional, entry, stop, atrPct
      };
    }
    return {
      ok: true,
      reasons: [],
      checks,
      qty,
      notional,
      entry,
      stop,
      target,
      atrPct,
      netEdgeBps,
      spreadBps,
      slipBps
    };
  }
}

/* ========================================================== BROKER ==== */

export class PaperBroker {
  constructor(feed, risk, opts) {
    this.feed = feed;
    this.risk = risk;
    this.env = 'paper';
    this.policyId = POLICY.id;
    this.startEquity = isNum(opts && opts.startEquity) ? opts.startEquity : POLICY.initialEquity;
    let saved = prefs.get('paper.account', null);
    /* an account from another policy or the legacy $100,000 book is archived,
       never silently reused with these limits */
    const compatible = !!(saved && saved.version === 2 && saved.policyId === POLICY.id &&
      isNum(saved.balance) && saved.balance > 0);
    if (saved && !compatible) {
      prefs.set('paper.account.archive.v1', saved);
      log('wa', 'PAPER ACCOUNT ARCHIVED (' + (saved.policyId || 'legacy') + ') — NEW ACCOUNT ' + POLICY.id);
      saved = null;
    }
    this.restored = !!compatible;
    this.kill = this.restored && saved.kill === true;
    this.balance = this.restored ? saved.balance : this.startEquity;
    this.positions = this.restored && Array.isArray(saved.positions) ? saved.positions.slice(-20) : [];
    this.orders = this.restored && Array.isArray(saved.orders) ? saved.orders.slice(-400) : [];
    this.trades = this.restored && Array.isArray(saved.trades) ? saved.trades.slice(-600) : [];
    this.audit = this.restored && Array.isArray(saved.audit) ? saved.audit.slice(-300) : [];
    this.equityCurve = this.restored && Array.isArray(saved.equityCurve) ? saved.equityCurve.slice(-2400) : [];
    this.peak = this.restored && isNum(saved.peak) && saved.peak > 0 ? saved.peak : this.startEquity;
    this.dayStart = this.restored && isNum(saved.dayStart) && saved.dayStart > 0 ? saved.dayStart : this.balance;
    this.day = this.restored && Number.isInteger(saved.day) ? saved.day : Math.floor(nowMs() / 86400000);
    this.tradesToday = this.restored && Number.isInteger(saved.tradesToday) && saved.tradesToday >= 0 ? saved.tradesToday : 0;
    this.lastLossAt = this.restored && isNum(saved.lastLossAt) && saved.lastLossAt > 0 ? saved.lastLossAt : 0;
    this.rejections = this.restored && isNum(saved.rejections) ? saved.rejections : 0;
    this.seq = this.restored && Number.isInteger(saved.seq) && saved.seq >= 0 ? saved.seq : 0;
    this.timer = null;
    this._sampleAt = 0;
    this.feeRate = 0.0004;
    this._recordEquity();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this._tick(), 700);
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  setKill(on) {
    this.kill = !!on;
    this._audit(on ? 'kill-switch engaged' : 'kill-switch released');
    if (on) {
      for (const o of this.orders) if (o.status === 'working') o.status = 'cancelled';
      bus.emit('kill', this.kill);
    }
    log(on ? 'wa' : 'ok', 'KILL SWITCH ' + (on ? 'ENGAGED — NO NEW ORDERS' : 'RELEASED'));
    this._persist();
    bus.emit('portfolio', null);
  }

  _persist() {
    prefs.set('paper.account', {
      version: 2,
      policyId: this.policyId,
      kill: this.kill,
      balance: this.balance,
      positions: this.positions,
      orders: this.orders,
      trades: this.trades,
      audit: this.audit,
      equityCurve: this.equityCurve,
      peak: this.peak,
      dayStart: this.dayStart,
      day: this.day,
      tradesToday: this.tradesToday,
      lastLossAt: this.lastLossAt,
      rejections: this.rejections,
      seq: this.seq
    });
  }

  policy() {
    const cool = this.lastLossAt ? Math.max(0, POLICY.loss.cooldownMs - (nowMs() - this.lastLossAt)) : 0;
    return {
      id: this.policyId,
      mode: POLICY.mode,
      startEquity: this.startEquity,
      balance: this.balance,
      equity: this.equity(),
      tradesToday: this.tradesToday,
      maxTradesPerDay: POLICY.loss.maxTradesPerDay,
      lastLossAt: this.lastLossAt,
      cooldownRemaining: cool,
      live: false
    };
  }

  _audit(text) {
    this.audit.push({ t: nowMs(), text });
    if (this.audit.length > 300) this.audit.shift();
  }

  _id(prefix) {
    this.seq += 1;
    return prefix + '-' + this.seq.toString(36) + '-' + Math.floor(Math.random() * 1296).toString(36);
  }

  /* -------------------------------------------------------- accounting */

  markPrice(position) {
    if (!position) return NaN;
    const q = this.feed.quote(position.symbol);
    if (q && !q.stale && isNum(q.price) && q.price > 0) return q.price;
    if (isNum(position.mark) && position.mark > 0) return position.mark;
    return isNum(position.entry) && position.entry > 0 ? position.entry : NaN;
  }

  unrealized() {
    let u = 0;
    for (const p of this.positions) {
      const px = this.markPrice(p);
      if (!isNum(px) || !isNum(p.entry) || !isNum(p.qty) || p.qty <= 0) continue;
      const dir = p.side === 'long' ? 1 : -1;
      u += (px - p.entry) * p.qty * dir;
    }
    return u;
  }

  equity() { return this.balance + this.unrealized(); }

  exposure() {
    let sum = 0;
    for (const p of this.positions) {
      const px = this.markPrice(p);
      if (isNum(px) && isNum(p.qty) && p.qty > 0) sum += Math.abs(p.qty * px);
    }
    for (const o of this.orders) {
      if (o.status === 'working' && isNum(o.qty) && o.qty > 0 && isNum(o.price) && o.price > 0) sum += Math.abs(o.qty * o.price);
    }
    return sum;
  }

  exposureBySector() {
    const out = {};
    for (const p of this.positions) {
      const px = this.markPrice(p);
      if (!isNum(px) || !isNum(p.qty) || p.qty <= 0) continue;
      const sector = this.feed.meta(p.symbol).sector || '—';
      out[sector] = (out[sector] || 0) + Math.abs(p.qty * px);
    }
    for (const o of this.orders) {
      if (o.status !== 'working' || !isNum(o.qty) || o.qty <= 0 || !isNum(o.price) || o.price <= 0) continue;
      const sector = this.feed.meta(o.symbol).sector || '—';
      out[sector] = (out[sector] || 0) + Math.abs(o.qty * o.price);
    }
    return out;
  }

  drawdownPct() {
    const eq = this.equity();
    if (this.peak <= 0) return NaN;
    return Math.max(0, ((this.peak - eq) / this.peak) * 100);
  }

  _recordEquity() {
    const now = nowMs();
    const eq = this.equity();
    if (!isNum(eq)) return;
    if (eq > this.peak) this.peak = eq;
    if (now - this._sampleAt < 4000) return;
    this._sampleAt = now;
    this.equityCurve.push({ t: now, v: eq });
    if (this.equityCurve.length > 2400) this.equityCurve.shift();
    this._persist();
  }

  /* ---------------------------------------------------------- ordering */

  submit(intent) {
    if (!intent || !intent.symbol) return { ok: false, reason: 'INVALID ORDER' };
    if (this.kill) {
      this.rejections += 1;
      this._audit('rejected (kill switch) ' + intent.side + ' ' + disp(intent.symbol));
      log('wa', 'ORDER REJECTED — KILL SWITCH ENGAGED');
      return { ok: false, reason: 'KILL SWITCH ENGAGED' };
    }
    if (this.env !== 'paper') {
      this.rejections += 1;
      log('er', 'LIVE EXECUTION IS NOT ENABLED: NO AUTHORIZED EXCHANGE CREDENTIALS');
      return { ok: false, reason: 'LIVE EXECUTION IS NOT ENABLED' };
    }
    const q = this.feed.quote(intent.symbol);
    if (!q || !isNum(q.price) || q.stale) {
      this.rejections += 1;
      this._audit('rejected (no fresh quote) ' + intent.side + ' ' + disp(intent.symbol));
      return { ok: false, reason: 'NO FRESH QUOTE FOR ' + disp(intent.symbol) };
    }

    const verdict = this.risk.evaluate(intent, this);
    if (!verdict.ok) {
      this.rejections += 1;
      for (const r of verdict.reasons) log('wa', 'RISK VETO ' + disp(intent.symbol) + ' — ' + r);
      this._audit('rejected ' + intent.side + ' ' + disp(intent.symbol) + ': ' + verdict.reasons.join('; '));
      bus.emit('risk-veto', { symbol: intent.symbol, reasons: verdict.reasons, checks: verdict.checks });
      return { ok: false, reason: verdict.reasons.join('; '), checks: verdict.checks };
    }

    const type = intent.type === 'limit' ? 'limit' : 'market';
    const price = type === 'limit' ? verdict.entry : q.price;
    const order = {
      id: this._id('ORD'),
      symbol: intent.symbol,
      side: intent.side === 'short' ? 'short' : 'long',
      type,
      qty: verdict.qty,
      price,
      stop: verdict.stop,
      target: verdict.target,
      status: 'working',
      created: nowMs(),
      filledAt: 0,
      fillPrice: NaN,
      agent: intent.agent || 'MANUAL',
      strategy: intent.strategy || 'DISCRETIONARY',
      confidence: isNum(intent.confidence) ? intent.confidence : NaN,
      rationale: intent.rationale || 'Manual order — no written rationale supplied.',
      evidence: intent.evidence || [],
      slipBps: NaN,
      fee: 0
    };
    this.orders.push(order);
    if (this.orders.length > 400) this.orders.shift();
    this._audit('accepted ' + type + ' ' + order.side + ' ' + disp(order.symbol) + ' qty ' + order.qty.toFixed(6));
    this._persist();
    log('ok', 'PAPER ORDER ' + type.toUpperCase() + ' ' + order.side.toUpperCase() + ' ' + disp(order.symbol) +
      ' · $' + (order.qty * price).toFixed(2) + ' · EST NET EDGE ' + (isNum(verdict.netEdgeBps) ? verdict.netEdgeBps.toFixed(0) + 'bp' : '—'));

    if (type === 'market') {
      this._fill(order, verdict.entry, 'market');
    } else {
      bus.emit('orders', null);
    }
    return { ok: true, order, checks: verdict.checks };
  }

  _slipBps(order, price) {
    return modelSlipBps(this.feed, order.symbol, order.qty, price);
  }

  _fill(order, price, reason) {
    if (!order || order.status !== 'working' || !isNum(price) || price <= 0 ||
        !isNum(order.qty) || order.qty <= 0 || this.positions.some((p) => p.id === order.id)) return false;
    const slipBps = this._slipBps(order, price);
    const dir = order.side === 'long' ? 1 : -1;
    const fill = price * (1 + (dir * slipBps) / 10000);
    const fee = Math.abs(order.qty * fill) * this.feeRate;
    order.status = 'filled';
    order.filledAt = nowMs();
    order.fillPrice = fill;
    order.slipBps = slipBps;
    order.fee = fee;
    this.balance -= fee;

    const position = {
      id: order.id,
      symbol: order.symbol,
      side: order.side,
      qty: order.qty,
      entry: fill,
      stop: order.stop,
      target: order.target,
      openedAt: order.filledAt,
      mark: fill,
      pnl: 0,
      pnlPct: 0,
      agent: order.agent,
      strategy: order.strategy,
      confidence: order.confidence,
      rationale: order.rationale,
      evidence: order.evidence,
      fees: fee,
      reason: ''
    };
    this.positions.push(position);
    this.tradesToday += 1;
    this._audit('filled ' + order.side + ' ' + disp(order.symbol) + ' @ ' + fmt.price(fill) + ' · ' + slipBps.toFixed(1) + 'bp');
    log('tr', 'FILL ' + order.side.toUpperCase() + ' ' + disp(order.symbol) + ' qty ' + order.qty.toFixed(6) + ' @ ' + fmt.price(fill));
    this._persist();
    bus.emit('positions', null);
    bus.emit('orders', null);
  }

  closePosition(pos, price, reason) {
    const open = pos && this.positions.find((p) => p.id === pos.id);
    if (!open) return false;
    const q = this.feed.quote(open.symbol);
    if (!q || q.stale || !isNum(q.price) || q.price <= 0) return false;
    pos = open;
    if (reason === 'MANUAL CLOSE') price = q.price;
    if (!isNum(price) || price <= 0) return false;
    const dir = pos.side === 'long' ? 1 : -1;
    const slipBps = this._slipBps({ symbol: pos.symbol, qty: pos.qty, side: pos.side }, price);
    const exit = price * (1 - (dir * slipBps) / 10000);
    const gross = (exit - pos.entry) * pos.qty * dir;
    const fee = Math.abs(pos.qty * exit) * this.feeRate;
    const entryFee = isNum(pos.fees) ? pos.fees : 0;
    const pnl = gross - fee - entryFee;
    this.balance += gross - fee;

    const trade = Object.assign({}, pos, {
      status: 'closed',
      exit,
      mark: exit,
      pnl,
      pnlPct: pos.entry > 0 ? (pnl / (pos.entry * pos.qty)) * 100 : 0,
      closedAt: nowMs(),
      duration: nowMs() - pos.openedAt,
      fees: (pos.fees || 0) + fee,
      slipBps,
      reason
    });
    this.trades.push(trade);
    if (this.trades.length > 600) this.trades.shift();
    this.positions = this.positions.filter((p) => p.id !== pos.id);
    if (pnl < 0) this.lastLossAt = nowMs();
    this._audit('closed ' + pos.side + ' ' + disp(pos.symbol) + ' @ ' + fmt.price(exit) + ' · P&L ' + pnl.toFixed(2) + ' · ' + reason);
    log(pnl >= 0 ? 'ok' : 'wa', 'CLOSE ' + pos.side.toUpperCase() + ' ' + disp(pos.symbol) + ' @ ' +
      fmt.price(exit) + ' · ' + (pnl >= 0 ? '+' : '') + pnl.toFixed(2) + ' USDT · ' + reason);
    this._recordEquity();
    this._persist();
    bus.emit('positions', null);
    bus.emit('trades', null);
    bus.emit('portfolio', null);
    return true;
  }

  cancel(orderId) {
    const o = this.orders.find((x) => x.id === orderId);
    if (!o || o.status !== 'working') return false;
    o.status = 'cancelled';
    this._audit('cancelled order ' + o.id);
    this._persist();
    bus.emit('orders', null);
    return true;
  }

  /* ------------------------------------------------------------ ticking */

  _tick() {
    const now = nowMs();
    const day = Math.floor(now / 86400000);
    if (day !== this.day) {
      this.day = day;
      this.dayStart = this.equity();
      this.tradesToday = 0;
      this._audit('session reset · day start equity ' + this.dayStart.toFixed(2) + ' · trade counter reset');
    }

    for (const o of this.orders) {
      if (o.status !== 'working') continue;
      const q = this.feed.quote(o.symbol);
      if (!q || !isNum(q.price) || q.stale) continue;
      const crossed = o.side === 'long' ? q.price <= o.price : q.price >= o.price;
      if (crossed) this._fill(o, q.price, 'limit');
    }

    for (const p of this.positions.slice()) {
      const q = this.feed.quote(p.symbol);
      if (!q || !isNum(q.price) || q.stale) continue;
      p.mark = q.price;
      const dir = p.side === 'long' ? 1 : -1;
      p.pnl = (q.price - p.entry) * p.qty * dir;
      p.pnlPct = p.entry > 0 ? (p.pnl / (p.entry * p.qty)) * 100 : 0;

      if (isNum(p.stop)) {
        if ((p.side === 'long' && q.price <= p.stop) || (p.side === 'short' && q.price >= p.stop)) {
          const stopFill = p.side === 'long' ? Math.min(p.stop, q.price) : Math.max(p.stop, q.price);
          this.closePosition(p, stopFill, 'STOP');
          continue;
        }
      }
      if (isNum(p.target)) {
        if ((p.side === 'long' && q.price >= p.target) || (p.side === 'short' && q.price <= p.target)) {
          this.closePosition(p, p.target, 'TARGET');
          continue;
        }
      }
    }

    this._recordEquity();
    bus.emit('positions', null);
    bus.emit('portfolio', null);
  }

  /* -------------------------------------------------------- performance */

  performance() {
    const closed = this.trades.slice();
    const wins = closed.filter((t) => t.pnl > 0);
    const losses = closed.filter((t) => t.pnl <= 0);
    const realized = closed.reduce((s, t) => s + t.pnl, 0);
    const unrealizedGross = this.unrealized();
    const openEntryFees = this.positions.reduce((sum, p) => sum + (isNum(p.fees) ? p.fees : 0), 0);
    const unrealized = unrealizedGross - openEntryFees;
    const gw = wins.reduce((s, t) => s + t.pnl, 0);
    const gl = losses.reduce((s, t) => s + Math.abs(t.pnl), 0);
    const avgWin = wins.length ? gw / wins.length : NaN;
    const avgLoss = losses.length ? gl / losses.length : NaN;
    const pf = gl > 0 ? gw / gl : (gw > 0 ? Infinity : NaN);
    const winRate = closed.length ? (wins.length / closed.length) * 100 : NaN;
    const expectancy = closed.length ? realized / closed.length : NaN;

    let maxDD = 0;
    let peak = this.startEquity;
    for (const s of this.equityCurve) {
      if (s.v > peak) peak = s.v;
      const dd = peak > 0 ? ((peak - s.v) / peak) * 100 : 0;
      if (dd > maxDD) maxDD = dd;
    }

    const rets = [];
    for (let i = 1; i < this.equityCurve.length; i++) {
      const a = this.equityCurve[i - 1].v;
      const b = this.equityCurve[i].v;
      if (a > 0) rets.push(b / a - 1);
    }
    const meanRet = avg(rets);
    const sdRet = stdev(rets);
    const down = rets.filter((r) => r < 0);
    const sdDown = down.length > 1 ? Math.sqrt(down.reduce((s, r) => s + r * r, 0) / down.length) : NaN;
    const sampleMs = this.equityCurve.length > 1
      ? (this.equityCurve[this.equityCurve.length - 1].t - this.equityCurve[0].t) / (this.equityCurve.length - 1)
      : NaN;
    const sharpe = isNum(sdRet) && sdRet > 0 && rets.length >= 20 ? meanRet / sdRet : NaN;
    const sortino = isNum(sdDown) && sdDown > 0 && rets.length >= 20 ? meanRet / sdDown : NaN;

    const byAgent = new Map();
    const bySymbol = new Map();
    const byStrategy = new Map();
    const add = (map, key, pnl) => {
      const cur = map.get(key) || { pnl: 0, n: 0 };
      cur.pnl += pnl;
      cur.n += 1;
      map.set(key, cur);
    };
    for (const t of closed) {
      add(byAgent, t.agent || 'MANUAL', t.pnl);
      add(bySymbol, t.symbol, t.pnl);
      add(byStrategy, t.strategy || 'DISCRETIONARY', t.pnl);
    }
    const toList = (map) => Array.from(map.entries())
      .map((e) => ({ key: e[0], pnl: e[1].pnl, n: e[1].n }))
      .sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl));

    return {
      equity: this.equity(),
      balance: this.balance,
      realized,
      unrealized,
      total: realized + unrealized,
      winRate,
      profitFactor: pf,
      expectancy,
      avgWin,
      avgLoss,
      maxDD,
      sharpe,
      sortino,
      samples: rets.length,
      sampleMs,
      trades: closed.length,
      wins: wins.length,
      losses: losses.length,
      exposure: this.exposure(),
      positions: this.positions.length,
      workingOrders: this.orders.filter((o) => o.status === 'working').length,
      curve: this.equityCurve.slice(-400),
      byAgent: toList(byAgent),
      bySymbol: toList(bySymbol),
      byStrategy: toList(byStrategy),
      env: this.env,
      dayStart: this.dayStart,
      policyId: this.policyId,
      startEquity: this.startEquity,
      tradesToday: this.tradesToday,
      maxTradesPerDay: POLICY.loss.maxTradesPerDay,
      cooldownRemaining: this.lastLossAt
        ? Math.max(0, POLICY.loss.cooldownMs - (nowMs() - this.lastLossAt))
        : 0
    };
  }
}

/* ====================================================== BACKTESTER ==== */

export class Backtester {
  constructor(feed) {
    this.feed = feed;
    this.running = false;
    this.result = null;
  }

  async _history(symbol, tf, limit) {
    for (const id of ['binance', 'bybit']) {
      try {
        const src = id === 'binance' ? this.feed.binance : this.feed.bybit;
        const candles = await src.klines(symbol, tf, limit);
        if (candles && candles.length > 30) return { candles, source: id };
      } catch (e) {
        log('wa', 'backtest history ' + id + ' failed: ' + ((e && e.message) || e));
      }
    }
    return null;
  }

  async run(opts) {
    if (this.running) return null;
    const o = opts || {};
    const symbol = o.symbol || this.feed.focus;
    const tf = o.tf || '1h';
    this.running = true;
    try {
      const hist = await this._history(symbol, tf, 900);
      if (!hist) {
        this.result = { error: 'NO HISTORICAL DATA AVAILABLE FOR ' + disp(symbol) + ' ' + tf };
        return this.result;
      }
      const candles = hist.candles;
      const closes = candles.map((c) => c.c);
      const fast = ema(closes, 9);
      const slow = ema(closes, 21);
      const r = rsi(closes, 14);
      const a = atr(candles, 14);
      const feeBps = 4;
      const slipBps = 2;
      const split = isNum(o.split) ? clamp(o.split, 0.5, 0.9) : 0.7;

      const trades = [];
      let pos = null;
      const warm = 30;

      for (let i = warm; i < candles.length - 1; i++) {
        const c = candles[i];
        if (!c) continue;
        const px = c.c;
        if (pos) {
          const stopHit = pos.side === 'long' ? c.l <= pos.stop : c.h >= pos.stop;
          const tgtHit = pos.side === 'long' ? c.h >= pos.target : c.l <= pos.target;
          if (stopHit || tgtHit) {
            const exit = stopHit ? pos.stop : pos.target;
            const dir = pos.side === 'long' ? 1 : -1;
            const gross = (exit - pos.entry) * dir * pos.qty;
            const fees = (pos.entry + exit) * pos.qty * (feeBps / 10000);
            const slip = (pos.entry + exit) * pos.qty * (slipBps / 10000);
            const pnl = gross - fees - slip;
            pos.exit = exit;
            pos.pnl = pnl;
            pos.pnlPct = (pnl / (pos.entry * pos.qty)) * 100;
            pos.closedAt = c.t;
            pos.reason = stopHit ? 'STOP' : 'TARGET';
            trades.push(pos);
            pos = null;
          }
          continue;
        }
        const i2 = i;
        if (!isNum(fast[i2]) || !isNum(slow[i2]) || !isNum(fast[i2 - 1]) || !isNum(slow[i2 - 1])) continue;
        if (!isNum(a[i2]) || !isNum(r[i2])) continue;
        const crossUp = fast[i2 - 1] <= slow[i2 - 1] && fast[i2] > slow[i2] && r[i2] < 72;
        const crossDn = fast[i2 - 1] >= slow[i2 - 1] && fast[i2] < slow[i2] && r[i2] > 28;
        if (!crossUp && !crossDn) continue;
        const entry = candles[i2 + 1] ? candles[i2 + 1].o : px;
        const riskDist = a[i2] * 1.6;
        if (riskDist <= 0) continue;
        const side = crossUp ? 'long' : 'short';
        const dir = side === 'long' ? 1 : -1;
        const stop = entry - dir * riskDist;
        const target = entry + dir * riskDist * 2;
        const qty = (START_EQUITY * 0.01) / riskDist;
        pos = {
          id: 'bt-' + trades.length,
          symbol,
          side,
          qty,
          entry,
          stop,
          target,
          openedAt: candles[i2 + 1] ? candles[i2 + 1].t : c.t,
          strategy: 'EMA9/21 + RSI filter',
          agent: 'BACKTEST'
        };
      }

      if (pos && candles.length) {
        const last = candles[candles.length - 1];
        const dir = pos.side === 'long' ? 1 : -1;
        const exit = last.c;
        const gross = (exit - pos.entry) * dir * pos.qty;
        const fees = (pos.entry + exit) * pos.qty * (feeBps / 10000);
        const slip = (pos.entry + exit) * pos.qty * (slipBps / 10000);
        pos.exit = exit;
        pos.pnl = gross - fees - slip;
        pos.pnlPct = (pos.pnl / (pos.entry * pos.qty)) * 100;
        pos.closedAt = last.t;
        pos.reason = 'END OF DATA';
        trades.push(pos);
      }

      const statsOf = (list) => {
        const wins = list.filter((t) => t.pnl > 0);
        const losses = list.filter((t) => t.pnl <= 0);
        const net = list.reduce((s, t) => s + t.pnl, 0);
        const gw = wins.reduce((s, t) => s + t.pnl, 0);
        const gl = losses.reduce((s, t) => s + Math.abs(t.pnl), 0);
        let peak = START_EQUITY;
        let maxDD = 0;
        let eq = START_EQUITY;
        for (const t of list) {
          eq += t.pnl;
          if (eq > peak) peak = eq;
          const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
          if (dd > maxDD) maxDD = dd;
        }
        return {
          trades: list.length,
          netPct: (net / START_EQUITY) * 100,
          winRate: list.length ? (wins.length / list.length) * 100 : NaN,
          profitFactor: gl > 0 ? gw / gl : NaN,
          expectancy: list.length ? net / list.length : NaN,
          maxDD
        };
      };

      const cut = Math.floor(trades.length * split);
      const inSample = trades.slice(0, cut);
      const outSample = trades.slice(cut);

      this.result = {
        symbol,
        tf,
        source: hist.source,
        bars: candles.length,
        span: candles.length > 1 ? (candles[candles.length - 1].t - candles[0].t) : 0,
        all: statsOf(trades),
        inSample: statsOf(inSample),
        outSample: statsOf(outSample),
        params: { fast: 9, slow: 21, rsi: 14, atrMult: 1.6, reward: 2, riskPct: 1, feeBps, slipBps, split },
        notes: [
          'Fees ' + feeBps + 'bp and slippage ' + slipBps + 'bp are modelled on every fill.',
          'Funding, order book liquidity and partial fills are NOT modelled — results are optimistic.',
          'Walk-forward ' + Math.round(split * 100) + '/' + Math.round((1 - split) * 100) + ' in/out of sample.',
          'Historical profitability is not evidence of future performance.'
        ],
        ts: nowMs()
      };
      log('ok', 'BACKTEST ' + disp(symbol) + ' ' + tf + ' · ' + trades.length + ' trades · net ' + this.result.all.netPct.toFixed(2) + '%');
      bus.emit('backtest', this.result);
      return this.result;
    } catch (e) {
      this.result = { error: 'BACKTEST FAILED — ' + String((e && e.message) || e) };
      log('er', this.result.error);
      return this.result;
    } finally {
      this.running = false;
    }
  }
}
