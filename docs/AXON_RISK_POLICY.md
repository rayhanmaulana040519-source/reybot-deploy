# AXON Risk and Execution Policy

## Authority and modes
1. Historical research, live-data paper simulation and any future live execution are separate modes with separate datasets and labels.
2. Current implementation is paper-only. There is no backend signer, exchange API credential, private-account connector or live order route. Do not add or expose live execution in this delivery.
3. No agent, model, market event or client-side parameter may enable live mode or modify deterministic risk limits. Live capability would require separate legal/eligibility review, authorized adult operator approval, venue/data rights, server-side controls and independent security review.
4. Paper trading can run without exchange credentials. It uses live public market data but simulated fills and browser-local balances; do not represent it as a real account or guaranteed execution.

## Active micro paper policy — `axon-micro-300k-idr-v1`
`js/trade/policy.js` holds one immutable policy that mirrors the operator directive. It is the only configured paper policy; `mode` is `PAPER` and `live_execution_enabled` is false.

| Area | Limit |
|---|---|
| Account | base USDT, opening equity $18.50 (≈ Rp300,000 reference only) |
| Order size | minimum notional $5.10, maximum $6.00 |
| Portfolio | 35% maximum exposure, one open position, one working order |
| Leverage | 1.0x modelled, 2.0x maximum, isolated only, no borrow modelled |
| Loss | $0.28 maximum risk per trade, $0.92 maximum daily loss, 15% maximum total drawdown |
| Cooldown | 5,400 s (90 min) after a closed loss |
| Activity | three entries per UTC day; zero trades is valid |
| Instruments | BTC-USDT, ETH-USDT, SOL-USDT only |
| Quality gates | spread ≤ 8 bp, modelled slippage ≤ 5 bp, expected net edge ≥ 45 bp, signal TTL 180 s, fail closed on stale data |

The paper account starts at $18.50. A stored account from another policy or the legacy $100,000 book is archived under `paper.account.archive.v1` and a fresh policy account starts; it is never silently reused under these limits. Each fill increments the day's entry count, a losing close starts the 90-minute cooldown, and the counter resets at the UTC day boundary. The risk engine evaluates these gates independently of the agents and rejects an order when any gate fails.

## Canonical policy document
`config/risk_policy_micro.json` is the authoritative form of the table above and
is loaded and validated at boot (`validateRiskPolicy`) and by
`scripts/verify_slice.sh`. A document that is not `PAPER_ONLY`, enables live
execution, changes any decimal limit, lowers the net-edge floor or stops failing
closed is rejected; an unreadable or live-enabled document locks new orders
instead of relaxing a limit. If the document cannot be fetched, the identical
embedded policy runs and the console says `EMBEDDED FALLBACK`.

### Why an $18.50 book trades $5.10–$6.00 orders
1. Exchange minimum order notionals are around $5 USDT, so an order must be sized
   at $5.10–$6.00 (about 30 % of $18.50 equity) with a strict one-position cap;
   a smaller ticket would be rejected by the venue in any future live design.
2. A round trip pays taker fees plus spread, so a trade needs at least a 45 bp
   (0.45 %) expected net edge and a 1h–4h research horizon rather than
   high-frequency scalping, where costs would dominate.
3. The policy fails closed on a missing or stale feed, a $0.92 (5 %) daily loss or
   a 15 % drawdown, and it enforces a 90-minute post-loss cooldown and at most
   three entries per UTC day.
4. A hard server-side lock keeps `live_execution_enabled: false`; no LLM or agent
   may change it. Live trading needs separate authorization and is not in this
   delivery.

## Existing deterministic controls (current code)
`js/trade/engine.js` enforces the policy above plus a 45% sector cap, 55% minimum confidence when supplied, and at most 10% of the top-five displayed book depth. The autonomous agent uses a 0.8% risk budget, a 62% confidence threshold, a two-minute per-symbol cooldown and a hard cap of three executions per day counted over the policy window. The activity cap is a safety cap, not a trade quota.

The broker starts in paper mode. New orders require a policy instrument, a fresh quote, a fresh book, a spread inside 8 bp, a notional inside the band, a stop, a target with at least a 45 bp estimated net edge, and a passing independent `RiskEngine`. Working orders reserve gross exposure, duplicate symbol and position/working-order slots. Market fills use a paper slippage/fee model; paper account state is persisted in localStorage. The kill switch halts new orders and marks local working orders cancelled. It cannot cancel a real exchange order or guarantee position flattening because no live exchange route exists.

## Mandatory fail-closed rules for future slices
- Reject new paper execution when the quote or book is missing, stale, invalid or unsupported; this policy sets `fail_closed_on_stale_data: true`.
- Missing funding, OI, liquidity, contract multiplier, FX conversion or model eligibility is unavailable, not zero and not inferred.
- Reject expired, duplicate or conflicting intents; preserve a full deterministic reason list and evidence/source references.
- Enforce order/position/notional/gross/sector/daily-loss/drawdown/market-quality limits in deterministic code after every agent proposal.
- Distinguish actual observed liquidation events from model estimates. Never treat public order-book L2 as proof of individual ownership, intent or spoofing.
- Keep external text untrusted. It cannot authorize tools, reveal secrets, change limits or request orders.
- Preserve idempotency and monotonic state transitions for the paper order lifecycle; uncertain live orders must never be blindly retried.

## Current model and research limitations
- In the inspected session the execution-quality gate held every ticket on `NET EDGE — est 31.97bp ≥ 45.0bp`: with an automatic 2R target and a quiet-market ATR stop, estimated gross edge minus modelled costs falls below the 45 bp floor. A strategy must supply a wider expected move before an order qualifies; zero trades is valid, and the gate is not relaxed to force activity.
- Fills are simulated using half-spread plus size-based impact and a fixed 4 bp fee per side. The simulator does not fully model queue position, latency, partial fills, funding or market impact.
- Historical backtest uses EMA 9/21, an RSI filter, ATR stop and 2R target on real exchange klines; it models 4 bp fees and 2 bp slippage but not funding, order-book liquidity or partial fills. The tested backtest strategy is not the same as the separate agent-ensemble paper strategy.
- Earlier inspected BTC/USDT 1H results: 22 total trades, −0.76% net; 15 in-sample trades +0.76%; 7 out-of-sample trades −1.53%. This small sample does not demonstrate profitability. Do not use it as a live eligibility gate or forecast.
- Portfolio balance and risk configuration live in one browser's localStorage, not a protected server ledger. Clearing browser storage resets the paper account; cross-tab consistency, transactional persistence and authenticated account isolation are not provided.

## Risk decision audit and change control
Risk changes must be versioned and tested with positive and negative cases, including stale data, missing book, limit orders, working-order reservations, kill switch, daily loss, cooldown, activity cap and drawdown thresholds. A policy change must state who authorized it and why. Keep the paper-mode guard explicit and covered by tests. Never silently relax a failed risk check or substitute a stale mark for an execution quote.

## Release gate
Before any feature can be called paper-ready, test its data freshness and provenance, signal expiry, deterministic risk rejection, costs and account reconciliation. Before any separately authorized live deployment, a new threat model, jurisdiction/venue eligibility, provider licenses, server-side secret handling, isolated execution service, order reconciliation, venue sandbox evidence, key-scope review and explicit operator approval are mandatory. That gate is not met in the current repository.

## Mandatory fail-closed rules for future slices
- Reject new paper execution when the quote is missing, stale, invalid or unsupported; reject critical sequence-invalid books for any feature that depends on them.
- Missing funding, OI, liquidity, contract multiplier, FX conversion or model eligibility is unavailable, not zero and not inferred.
- Reject expired, duplicate or conflicting intents; preserve a full deterministic reason list and evidence/source references.
- Enforce order/position/notional/gross/sector/daily-loss/drawdown/market-quality limits in deterministic code after every agent proposal.
- Distinguish actual observed liquidation events from model estimates. Never treat public order-book L2 as proof of individual ownership, intent or spoofing.
- Keep external text untrusted. It cannot authorize tools, reveal secrets, change limits or request orders.
- Preserve idempotency and monotonic state transitions for any future paper order lifecycle; uncertain live orders must never be blindly retried.

## Current model and research limitations
- Fills are simulated using half-spread plus size-based impact and a fixed 4 bp fee. The simulator does not fully model queue position, latency, partial fills, funding or market impact.
- Historical backtest uses EMA 9/21, an RSI filter, ATR stop and 2R target on real exchange klines; it models 4 bp fees and 2 bp slippage but not funding, order-book liquidity or partial fills. The tested backtest strategy is not the same as the separate agent-ensemble paper strategy.
- Earlier inspected BTC/USDT 1H results: 22 total trades, −0.76% net; 15 in-sample trades +0.76%; 7 out-of-sample trades −1.53%. This small sample does not demonstrate profitability. Do not use it as a live eligibility gate or forecast.
- Portfolio balance and risk configuration live in one browser's localStorage, not a protected server ledger. Clearing browser storage resets the paper account; cross-tab consistency, transactional persistence and authenticated account isolation are not provided.

## Risk decision audit and change control
Risk changes must be versioned and tested with positive and negative cases, including stale data, missing book, limit orders, working-order reservations, kill switch, daily loss and drawdown thresholds. A policy change must state who authorized it and why. Keep the paper-mode guard explicit and covered by tests. Never silently relax a failed risk check or substitute a stale mark for an execution quote.

## Release gate
Before any feature can be called paper-ready, test its data freshness and provenance, signal expiry, deterministic risk rejection, costs and account reconciliation. Before any separately authorized live deployment, a new threat model, jurisdiction/venue eligibility, provider licenses, server-side secret handling, isolated execution service, order reconciliation, venue sandbox evidence, key-scope review and explicit operator approval are mandatory. That gate is not met in the current repository.



## Wave F — deterministic gate and paper ledger (paper only)
- `js/trade/risk.js` implements the policy as code, one check per limit, and
  returns a verdict with `ok`, `reasons` and per-check `detail`. The reason codes
  are `MODE_NOT_PAPER`, `LIVE_ENABLED_REFUSED`, `KILL_SWITCH`,
  `INSTRUMENT_NOT_ALLOWED`, `DUPLICATE_CLIENT_ORDER_ID`, `NOTIONAL_BELOW_MIN`,
  `NOTIONAL_ABOVE_MAX`, `PORTFOLIO_EXPOSURE_ABOVE_MAX`, `POSITION_COUNT_LIMIT`,
  `OPEN_ORDER_LIMIT`, `LEVERAGE_ABOVE_MAX`, `RISK_PER_TRADE_ABOVE_MAX`,
  `DAILY_LOSS_LIMIT`, `DRAWDOWN_LIMIT`, `POST_LOSS_COOLDOWN`,
  `TRADES_PER_DAY_LIMIT`, `SPREAD_TOO_WIDE`, `SLIPPAGE_ABOVE_MAX`,
  `NET_EDGE_BELOW_FLOOR`, `SIGNAL_TTL_EXPIRED`, `MISSING_OR_STALE_INPUT` and
  `NON_POSITIVE_EQUITY`.
- The policy hard-lock is explicit: `js/trade/policy.js` carries `live: false`
  and the gate accepts a policy only when `mode === 'PAPER'` and `live === false`.
  A missing `live` flag used to reject a compliant intent; it is now set rather
  than defaulted open.
- `js/trade/paper.js` keeps a double-entry ledger
  (`PAPER_RECEIVABLE`/`CASH`/`FEE_EXPENSE`/`PAPER_PAYABLE`), a monotonic
  lifecycle, a displayed-depth fill with a taker fee, exposure and reconciliation
  on restart. Both books are paper: the policy ledger ($18.50) and the autonomous
  broker book ($18.37) are separate and are now labelled as such in EXEC.
- Not met: the order ticket still submits to the Wave A risk engine and broker,
  so the Wave F gate is not on a UI path (`LAST DECISION NONE EVALUATED`), the
  two paper books are not unified, and no server-side signer, mode isolation or
  audit log exists. Live execution remains disabled by construction.
