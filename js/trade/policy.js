// AXON — micro paper policy, policy_id `axon-micro-300k-idr-v1`.
// PAPER ONLY. No live execution path exists in this browser; the risk engine
// enforces every limit below before a paper order can be accepted. Equity is a
// USDT book of account; the IDR figure is an approximate reference only.

export const POLICY = Object.freeze({
  id: 'axon-micro-300k-idr-v1',
  version: 2,
  mode: 'PAPER',
  /* hard lock: the gate refuses anything that is not an explicitly paper policy */
  live: false,
  base: 'USDT',
  initialEquity: 18.50,
  approxIdr: 300000,
  sizing: {
    minNotional: 5.10,
    maxNotional: 6.00,
    maxExposurePct: 35.0,
    maxPositions: 1,
    maxOpenOrders: 1
  },
  leverage: { default: 1.0, max: 2.0, mode: 'ISOLATED' },
  loss: {
    maxRiskPerTrade: 0.28,
    maxDailyLoss: 0.92,
    maxDrawdownPct: 15.0,
    cooldownMs: 5400000,
    maxTradesPerDay: 3
  },
  gates: {
    allowedInstruments: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
    maxSpreadBps: 8.0,
    maxSlippageBps: 5.0,
    minNetEdgeBps: 45.0,
    signalTtlMs: 180000,
    failClosedStale: true
  }
});

export const POLICY_ID = POLICY.id;

const norm = (symbol) => String(symbol || '').toUpperCase().replace(/[-_/ ]/g, '');

const DISPLAY = { BTCUSDT: 'BTC-USDT', ETHUSDT: 'ETH-USDT', SOLUSDT: 'SOL-USDT' };

/* the policy names instruments as BTC-USDT; the terminal uses BTCUSDT */
export const policyDisp = (symbol) => DISPLAY[norm(symbol)] || norm(symbol);

export const policyAllows = (symbol) => POLICY.gates.allowedInstruments.indexOf(norm(symbol)) >= 0;

export const policySummary = () => ({
  id: POLICY.id,
  mode: POLICY.mode,
  equity: POLICY.initialEquity,
  idr: POLICY.approxIdr,
  minNotional: POLICY.sizing.minNotional,
  maxNotional: POLICY.sizing.maxNotional,
  maxRiskPerTrade: POLICY.loss.maxRiskPerTrade,
  maxDailyLoss: POLICY.loss.maxDailyLoss,
  maxTradesPerDay: POLICY.loss.maxTradesPerDay,
  cooldownMs: POLICY.loss.cooldownMs,
  instruments: POLICY.gates.allowedInstruments.slice(),
  live: false
});
