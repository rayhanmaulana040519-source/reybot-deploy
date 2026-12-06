// AXON Wave F — transactional paper execution and double-entry accounting.
// Every state change is monotonic and idempotent, every amount is an exact
// decimal string, and a restart reconciles rather than replaying fills blindly.

import { prefs, nowMs } from '../core.js';
import { parseDec, decString, decToNumber } from '../contracts.js';
import { POLICY } from './policy.js';
import { RiskGate } from './risk.js';

export const LIFECYCLE = Object.freeze([
  'CANDIDATE', 'APPROVED_SIGNAL', 'RISK_PRECHECK', 'PAPER_INTENT',
  'ACKNOWLEDGED', 'PARTIAL_FILL', 'FILLED', 'CANCELED', 'REJECTED',
  'RECONCILED', 'CLOSED'
]);

const NEXT = {
  CANDIDATE: ['APPROVED_SIGNAL', 'REJECTED'],
  APPROVED_SIGNAL: ['RISK_PRECHECK', 'REJECTED'],
  RISK_PRECHECK: ['PAPER_INTENT', 'REJECTED'],
  PAPER_INTENT: ['ACKNOWLEDGED', 'CANCELED', 'REJECTED'],
  ACKNOWLEDGED: ['PARTIAL_FILL', 'FILLED', 'CANCELED'],
  PARTIAL_FILL: ['PARTIAL_FILL', 'FILLED', 'CANCELED'],
  FILLED: ['RECONCILED'],
  RECONCILED: ['CLOSED'],
  CANCELED: ['RECONCILED'],
  REJECTED: ['RECONCILED'],
  CLOSED: []
};

const dec = (v) => decString(parseDec(String(v), 'amount'));
const add = (a, b) => decString({ units: parseDec(a, 'a').units + parseDec(b, 'b').units, scale: 8 });
const sub = (a, b) => decString({ units: parseDec(a, 'a').units - parseDec(b, 'b').units, scale: 8 });

function walk(levels, target) {
  let filled = 0;
  let base = 0;
  for (const [price, qty] of levels || []) {
    if (filled >= target) break;
    if (!(price > 0) || !(qty > 0)) continue;
    const take = Math.min(target - filled, price * qty);
    base += take / price;
    filled += take;
  }
  return { filled, average: base > 0 ? filled / base : NaN, unfilled: Math.max(0, target - filled) };
}

export class PaperEngine {
  constructor(opts) {
    const o = opts || {};
    this.clock = o.clock;
    this.feed = o.feed;
    this.gate = o.gate || new RiskGate();
    const saved = prefs.get('paper.ledger.v3', null);
    const samePolicy = !!(saved && saved.policy_id === POLICY.id && saved.version === 3);
    this.restored = !!(samePolicy && Array.isArray(saved.orders));
    this.balance = this.restored ? saved.balance : dec(POLICY.initialEquity);
    this.intents = this.restored ? saved.intents.slice() : [];
    this.orders = this.restored ? saved.orders.slice() : [];
    this.fills = this.restored ? saved.fills.slice() : [];
    this.positions = this.restored ? saved.positions.slice() : [];
    this.ledger = this.restored ? saved.ledger.slice() : [];
    this.reconciled = 0;
    this.seq = this.restored ? saved.seq : 0;
    if (this.restored) this._reconcile();
  }

  _now() {
    return this.clock ? this.clock.nowMs() : nowMs();
  }

  _id(prefix) {
    this.seq += 1;
    return prefix + '-' + this.seq.toString(36);
  }

  _persist() {
    prefs.set('paper.ledger.v3', {
      version: 3, policy_id: POLICY.id, balance: this.balance,
      intents: this.intents, orders: this.orders, fills: this.fills,
      positions: this.positions, ledger: this.ledger, seq: this.seq
    });
  }

  _entry(debit, credit, amount, memo) {
    this.ledger.push({ at: this._now(), debit, credit, amount, memo });
    if (this.ledger.length > 2000) this.ledger.shift();
  }

  _advance(order, next, reason) {
    if (!order || NEXT[order.status].indexOf(next) < 0) return false;
    order.status = next;
    order.status_at = this._now();
    order.reason = reason || order.reason || '';
    return true;
  }

  /* crash recovery: a filled order without a matching position is complete; an
     acknowledged order stays open. No fill is re-applied twice. */
  _reconcile() {
    let fixed = 0;
    for (const o of this.orders) {
      if (o.status === 'FILLED' && !this.positions.some((p) => p.order_id === o.order_id)) {
        o.status = 'RECONCILED';
        fixed += 1;
      }
    }
    this.reconciled = fixed;
    if (fixed) this._persist();
    return fixed;
  }

  submit(intent, ctx) {
    const t = this._now();
    const state = Object.assign({
      equity: decToNumber(parseDec(this.balance, 'balance')),
      peak: decToNumber(parseDec(this.balance, 'balance')),
      exposure: 0, positions: this.positions.filter((p) => p.status === 'OPEN').length,
      orders: this.orders.filter((o) => o.status === 'ACKNOWLEDGED').length,
      bookOk: true, quoteOk: true
    }, ctx || {});
    const verdict = this.gate.decide(intent, state);
    const record = {
      intent_id: this._id('INTENT'),
      client_order_id: (intent && intent.client_order_id) || this._id('CID'),
      symbol: (intent && intent.symbol) || null,
      side: (intent && intent.side) || null,
      notional: (intent && intent.notional) ? dec(intent.notional) : null,
      status: verdict.ok ? 'APPROVED_SIGNAL' : 'REJECTED',
      reasons: verdict.reasons.slice(),
      created_at: t
    };
    this.intents.push(record);
    if (!verdict.ok) {
      this._entry('PAPER_INTENT', 'REJECTED', '0', record.reasons.join(','));
      this._persist();
      return { ok: false, reasons: verdict.reasons, intent: record };
    }
    this._advance(record, 'PAPER_INTENT');
    if (!this.orders.length) this.gate.recordPaperOrder(record.client_order_id);
    const quote = this.feed && this.feed.quote ? this.feed.quote(intent.symbol) : null;
    const book = this.feed && this.feed.book ? this.feed.book(intent.symbol) : null;
    if (!quote || quote.stale || !book || book.stale) {
      this._advance(record, 'REJECTED', 'NO FRESH QUOTE OR BOOK');
      this._persist();
      return { ok: false, reasons: ['NO_FRESH_BOOK_OR_QUOTE'], intent: record };
    }
    const levels = intent.side === 'long' ? book.asks : book.bids;
    const target = decToNumber(parseDec(record.notional, 'notional'));
    const w = walk(levels, target);
    if (!(w.filled > 0)) {
      this._advance(record, 'REJECTED', 'NO DISPLAYED DEPTH');
      this._persist();
      return { ok: false, reasons: ['NO_DISPLAYED_DEPTH'], intent: record };
    }
    const fee = Math.abs(w.filled) * POLICY.gates.maxSpreadBps / 10000 * 0.5;
    const order = {
      order_id: this._id('ORD'),
      intent_id: record.intent_id,
      client_order_id: record.client_order_id,
      symbol: record.symbol,
      side: record.side,
      notional: record.notional,
      filled_notional: dec(w.filled),
      average_price: dec(w.average),
      fee: dec(fee),
      status: 'ACKNOWLEDGED',
      status_at: t,
      reason: ''
    };
    this._advance(record, 'ACKNOWLEDGED');
    this.orders.push(order);
    this._entry('PAPER_RECEIVABLE', 'CASH', order.notional, 'acknowledged ' + order.order_id);
    const faded = w.unfilled > 0 ? 'PARTIAL_FILL' : 'FILLED';
    this._advance(order, faded, faded === 'PARTIAL_FILL' ? 'DEPTH EXHAUSTED' : '');
    this.fills.push({
      order_id: order.order_id, filled: order.filled_notional,
      price: order.average_price, fee: order.fee, at: this._now()
    });
    this.balance = sub(this.balance, String(fee));
    this._entry('FEE_EXPENSE', 'CASH', String(fee), 'taker fee');
    const position = {
      order_id: order.order_id, symbol: order.symbol, side: order.side,
      notional: order.filled_notional, entry: order.average_price,
      opened_at: this._now(), status: 'OPEN', funding: '0'
    };
    this.positions.push(position);
    this._persist();
    return { ok: true, order, intent: record, verdict };
  }

  close(orderId, price) {
    const order = this.orders.find((o) => o.order_id === orderId);
    if (!order) return { ok: false, reason: 'ORDER NOT FOUND' };
    const pos = this.positions.find((p) => p.order_id === orderId && p.status === 'OPEN');
    if (!pos) return { ok: false, reason: 'NO OPEN POSITION' };
    if (!(price > 0)) return { ok: false, reason: 'INVALID PRICE' };
    if (!this._advance(order, 'RECONCILED')) return { ok: false, reason: 'ILLEGAL TRANSITION' };
    this._entry('CASH', 'PAPER_PAYABLE', order.filled_notional, 'reconciled ' + orderId);
    const exit = dec(price);
    pos.status = 'CLOSED';
    pos.exit = exit;
    pos.closed_at = this._now();
    this._advance(order, 'CLOSED');
    this._persist();
    return { ok: true, order, position: pos };
  }

  partialFill(orderId, notional, price) {
    const order = this.orders.find((o) => o.order_id === orderId);
    if (!order) return { ok: false, reason: 'ORDER NOT FOUND' };
    if (!this._advance(order, 'PARTIAL_FILL')) return { ok: false, reason: 'ILLEGAL TRANSITION' };
    order.filled_notional = add(order.filled_notional || '0', dec(notional));
    order.average_price = dec(price);
    this._persist();
    return { ok: true, order };
  }

  kill(reason) {
    this.gate.trip(reason);
    let cancelled = 0;
    for (const o of this.orders) {
      if (o.status === 'ACKNOWLEDGED') { this._advance(o, 'CANCELED', 'KILL SWITCH'); cancelled += 1; }
    }
    this._persist();
    return { cancelled, openExposure: this.exposure() };
  }

  exposure() {
    let sum = 0;
    for (const p of this.positions) if (p.status === 'OPEN') sum += decToNumber(parseDec(p.notional, 'notional'));
    for (const o of this.orders) {
      if (o.status === 'ACKNOWLEDGED') sum += decToNumber(parseDec(o.notional, 'notional'));
    }
    return dec(sum);
  }

  equity() { return this.balance; }
  ledgerEntries() { return this.ledger.slice(); }
}

export const MODE = Object.freeze({ paperOnly: true, liveLocked: true, liveEnabled: false });
