// AXON Wave F — independent, fail-closed deterministic risk gate. The policy is
// immutable to LLMs and any missing or stale input rejects the order with an
// explicit reason code instead of guessing.

import { isNum, nowMs } from '../core.js';
import { POLICY, policyDisp } from './policy.js';

export const REASONS = Object.freeze({
  MODE_NOT_PAPER: 'MODE_NOT_PAPER',
  LIVE_ENABLED: 'LIVE_ENABLED_REFUSED',
  KILL_SWITCH: 'KILL_SWITCH',
  INSTRUMENT: 'INSTRUMENT_NOT_ALLOWED',
  DUPLICATE_ORDER: 'DUPLICATE_CLIENT_ORDER_ID',
  NOTIONAL_BELOW: 'NOTIONAL_BELOW_MIN',
  NOTIONAL_ABOVE: 'NOTIONAL_ABOVE_MAX',
  EXPOSURE: 'PORTFOLIO_EXPOSURE_ABOVE_MAX',
  POSITIONS: 'POSITION_COUNT_LIMIT',
  ORDERS: 'OPEN_ORDER_LIMIT',
  LEVERAGE: 'LEVERAGE_ABOVE_MAX',
  RISK_PER_TRADE: 'RISK_PER_TRADE_ABOVE_MAX',
  DAILY_LOSS: 'DAILY_LOSS_LIMIT',
  DRAWDOWN: 'DRAWDOWN_LIMIT',
  COOLDOWN: 'POST_LOSS_COOLDOWN',
  TRADES_PER_DAY: 'TRADES_PER_DAY_LIMIT',
  SPREAD: 'SPREAD_TOO_WIDE',
  SLIPPAGE: 'SLIPPAGE_ABOVE_MAX',
  NET_EDGE: 'NET_EDGE_BELOW_FLOOR',
  SIGNAL_AGE: 'SIGNAL_TTL_EXPIRED',
  MISSING_INPUT: 'MISSING_OR_STALE_INPUT',
  NON_POSITIVE_EQUITY: 'NON_POSITIVE_EQUITY'
});

const dec = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

export class RiskGate {
  constructor(opts) {
    const o = opts || {};
    this.policy = POLICY;
    this.kill = !!o.kill;
    this.lastLossAt = Number(o.lastLossAt) || 0;
    this.tradesToday = Number(o.tradesToday) || 0;
    this.seenOrders = new Set(o.seenOrders || []);
    this.now = o.now || null;
    this.evaluations = [];
  }

  lock(reason) {
    this.locked = true;
    this.lockReason = String(reason || 'LOCKED');
  }

  /* state: { equity, peak, positions, orders, spreadBps, slippageBps,
     netEdgeBps, bookOk, quoteOk } */
  decide(intent, state) {
    const t = this.now ? this.now.nowMs() : nowMs();
    const s = state || {};
    const p = this.policy;
    const reasons = [];
    const checks = [];
    const add = (name, ok, detail, code) => {
      checks.push({ name, ok, detail, code: ok ? null : code || null });
      if (!ok) reasons.push(code || name);
    };

    if (this.locked) add('LOCK', false, this.lockReason, 'POLICY_LOCKED');
    if (!intent || !intent.symbol) add('INTENT', false, 'no intent', REASONS.MISSING_INPUT);
    const symbol = intent && intent.symbol;
    const mode = intent && intent.mode;
    add('MODE', mode === undefined || mode === 'PAPER_ONLY', 'PAPER_ONLY required', REASONS.MODE_NOT_PAPER);
    add('LIVE', p.mode !== 'PAPER' || p.live === false, 'live execution hard-locked', REASONS.LIVE_ENABLED);
    add('KILL SWITCH', !this.kill, this.kill ? 'engaged' : 'clear', REASONS.KILL_SWITCH);
    const allowed = p.gates.allowedInstruments.map(policyDisp);
    add('INSTRUMENT', allowed.indexOf(policyDisp(symbol)) >= 0, symbol || 'missing', REASONS.INSTRUMENT);

    const equity = dec(s.equity);
    add('EQUITY', isNum(equity) && equity > 0, equity, REASONS.NON_POSITIVE_EQUITY);
    const notional = dec(intent && intent.notional);
    add('NOTIONAL', isNum(notional) && notional >= p.sizing.minNotional &&
      notional <= p.sizing.maxNotional, notional, notional < p.sizing.minNotional ? REASONS.NOTIONAL_BELOW : REASONS.NOTIONAL_ABOVE);
    const exposurePct = isNum(equity) && equity > 0 && isNum(dec(s.exposure)) ? (dec(s.exposure) / equity) * 100 : NaN;
    add('EXPOSURE', isNum(exposurePct) && exposurePct <= p.sizing.maxExposurePct, exposurePct + '%', REASONS.EXPOSURE);

    const positions = s.positions;
    add('POSITIONS', Number.isInteger(positions) && positions < p.sizing.maxPositions, positions, REASONS.POSITIONS);
    const orders = s.orders;
    add('OPEN ORDERS', Number.isInteger(orders) && orders < p.sizing.maxOpenOrders, orders, REASONS.ORDERS);
    const leverage = dec(intent && intent.leverage);
    add('LEVERAGE', !isNum(leverage) || leverage <= p.leverage.max, leverage, REASONS.LEVERAGE);
    add('MARGIN MODE', p.leverage.mode === 'ISOLATED', p.leverage.mode, 'MARGIN_MODE_NOT_ISOLATED');

    const risk = dec(intent && intent.risk);
    add('RISK PER TRADE', !isNum(risk) || risk <= p.loss.maxRiskPerTrade, risk, REASONS.RISK_PER_TRADE);
    const dailyLoss = isNum(equity) && isNum(dec(s.dayStartEquity)) ? dec(s.dayStartEquity) - equity : NaN;
    add('DAILY LOSS', isNum(dailyLoss) && dailyLoss < p.loss.maxDailyLoss, dailyLoss, REASONS.DAILY_LOSS);
    const peak = dec(s.peak);
    const dd = isNum(peak) && peak > 0 && isNum(equity) ? ((peak - equity) / peak) * 100 : NaN;
    add('DRAWDOWN', isNum(dd) && dd < p.loss.maxDrawdownPct, dd, REASONS.DRAWDOWN);
    const sinceLoss = this.lastLossAt ? t - this.lastLossAt : NaN;
    add('COOLDOWN', !this.lastLossAt || (isNum(sinceLoss) && sinceLoss >= p.loss.cooldownMs), sinceLoss, REASONS.COOLDOWN);
    add('TRADES PER DAY', this.tradesToday < p.loss.maxTradesPerDay, this.tradesToday, REASONS.TRADES_PER_DAY);

    const spread = dec(s.spreadBps);
    add('SPREAD', isNum(spread) && spread <= p.gates.maxSpreadBps, spread, REASONS.SPREAD);
    const slip = dec(s.slippageBps);
    add('SLIPPAGE', isNum(slip) && slip <= p.gates.maxSlippageBps, slip, REASONS.SLIPPAGE);
    const edge = dec(s.netEdgeBps);
    add('NET EDGE', isNum(edge) && edge >= p.gates.minNetEdgeBps, edge, REASONS.NET_EDGE);
    const signalAge = isNum(intent && intent.signalAgeMs) ? intent.signalAgeMs : NaN;
    add('SIGNAL TTL', !isNum(signalAge) || signalAge <= p.gates.signalTtlMs, signalAge, REASONS.SIGNAL_AGE);
    const cid = intent && intent.client_order_id;
    add('CLIENT ORDER ID', !!cid && !this.seenOrders.has(cid), cid || 'missing',
      cid ? REASONS.DUPLICATE_ORDER : REASONS.MISSING_INPUT);
    add('FEED FRESH', s.bookOk === true && s.quoteOk === true,
      s.bookOk === true && s.quoteOk === true ? 'fresh' : 'missing or stale', REASONS.MISSING_INPUT);

    const ok = checks.every((c) => c.ok);
    const out = { ok, verdict: ok ? 'APPROVED' : 'REJECTED', reasons, checks, ts: t };
    this.evaluations.push(out);
    if (this.evaluations.length > 500) this.evaluations.shift();
    return out;
  }

  recordPaperOrder(clientOrderId) {
    if (clientOrderId) this.seenOrders.add(clientOrderId);
  }

  recordClose(t, pnl) {
    this.tradesToday += 1;
    if (Number(pnl) < 0) this.lastLossAt = t;
  }

  trip(reason) { this.kill = true; this.killReason = reason || 'TRIPPED'; }
}

export const deterministic = Object.freeze({ llmMayModify: false, operatorAuditRequired: true });
