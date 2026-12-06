# AXON Project Handover

## Historical status
This handover captures findings from before the latest AXON master directive. Work has resumed under that directive; most roadmap items remain unimplemented.

## Product and safety decisions
- AXON is the requested product identity. Existing browser data used the `reybot.terminal.v1.` namespace; the migration copies legacy values into the AXON namespace without deleting the originals.
- The terminal is crypto-only, institutional-style, and defaults to paper trading.
- Live execution remains disabled: there is no exchange-credential path or live-order route. No live order was placed or attempted. Keep it disabled unless separately authorized and all required safety controls are verified.
- Never promise profitability. Missing, stale, or unsupported provider data must remain clearly unavailable rather than being fabricated.

## Current implementation
Uncommitted project files: `index.html`, `css/terminal.css`, `js/core.js`,
`js/contracts.js`, `js/data/sources.js`, `js/data/feed.js`, `js/data/registry.js`,
`js/chart/engine.js`, `js/intel/external.js`, `js/intel/agents.js`,
`js/trade/engine.js`, `js/trade/policy.js`, `js/ui/panels.js`, `js/ui/palette.js`,
`js/api/service.js`, `js/app.js`, `build/check.mjs`, `config/risk_policy_micro.json`,
`scripts/verify_slice.sh`, `AGENTS.md`, `CLAUDE.md`, `package.json`, `README.md`
and `docs/`.

The terminal has exchange/public-data adapters, feed validation and freshness, a
canvas chart, deterministic agent orchestration, paper brokerage and independent risk
checks, backtesting, UI panels and parser/build smoke. Wave A added the shared
contracts (clock, exact decimals, event envelope, adapter capabilities), the SSRF
egress guard, the canonical registry, the browser read APIs, the policy document
validation, the readiness console and the command palette. The project still has no
SQL database, server, exchange credential flow or live execution infrastructure;
server-side migrations are blocked and storage is browser localStorage.

The last preview build succeeded at https://axon-67fy--preview.freemilk.app. A prior `js/app.js` parse failure caused by a missing comma was fixed before that successful build.

## Wave A slice (Bybit capability, derivative freshness, log consistency)
- Bybit spot subscriptions are now gated by the exchange instrument catalog (`/v5/market/instruments-info?category=spot`, polled every 5 minutes). A delisted pair is excluded from the subscription arguments, named in `coverage()`, shown in the status bar (`BYBIT CAT n/universe`, tooltip lists it) and labelled `NOT LISTED ON BYBIT` in FLOW. A rejected subscription also drops the offending symbol and retries the remaining arguments.
- Provider evidence: `TONUSDT` is no longer a Bybit spot pair. It was delisted on 2026-06-16 and now trades as `GRAMUSDT`; the Bybit linear `TONUSDT` perpetual remains listed with status `Closed`. This was a symbol-mapping failure, not a network failure.
- Funding and open interest now expire after 90 s: `feed.funding()` and `feed.openInterest()` return an explicit `age` and `stale`, stale records are excluded from live counts and from the FUNDING average, and FLOW shows `DERIV FRESHNESS` plus a stale warning box.
- Source errors are logged as errors, so the `ERR n` counter equals the number of ER lines in LOG; a repeated identical error only refreshes its record timestamp (shown in the ERR tooltip) instead of adding a count or a line. Chart resize is coalesced into one animation frame and skipped when the size is unchanged.
- `build/check.mjs` adds deterministic checks for all of the above; `publish_preview` passed with them. A live Bybit socket could not be opened from this browser, so batch isolation on a real socket remains unobserved.
- A read-only preview inspection after the fixes confirmed `BYBIT CAT 13/14 · 1 UNLISTED`, `NOT LISTED ON BYBIT` for TON/USDT, `ERR 2` with exactly two ER lines (one is `binance · FUNDING RATE — Fetch is aborted`), no `Invalid symbol` line and no `UNCAUGHT ERROR` line, `DEPTH BID/ASK 5` showing `—` instead of `$0.000`, and one stale warning box instead of two. The catalog count had printed the venue's whole 493-instrument catalog against this 14-pair universe; it now counts only this universe.
- Still unverified: the BYBIT CAT tooltip popup (no hover), keyed timeframe labels are only weakly distinguishable on screen (`1m` vs `1M`), and the chart canvas was blank in the background paint mode used by the inspector.

## Micro paper policy (axon-micro-300k-idr-v1)
- `js/trade/policy.js` is the active paper policy: $18.50 opening equity (≈Rp300,000 reference, not a converted balance), $5.10–$6.00 order notional, 35% maximum portfolio exposure, one open position and one working order, 2x isolated maximum with no borrow modelled, $0.28 risk per trade, $0.92 maximum daily loss, 15% maximum drawdown, a 90-minute post-loss cooldown, three entries per UTC day, BTC/ETH/SOL only, spread ≤8 bp, modelled slippage ≤5 bp, expected net edge ≥45 bp, 180 s signal TTL, and fail closed on stale quote or book.
- `js/trade/engine.js` enforces the policy in the risk engine and paper broker. The broker tracks entries per day and the last loss time, and the account persists with a policy id and version. An account stored under another policy or the legacy $100,000 book is copied to `paper.account.archive.v1` and a new $18.50 book starts; the previous state is not deleted.
- `js/intel/agents.js` no longer gates on a five-per-hour activity window: it caps entries at the policy's three per day and respects the 90-minute post-loss cooldown, and only resolves candidates for allowed instruments.
- `build/check.mjs` covers every gate above, the auto notional band, working-order reservation, the archive path and the policy id; `publish_preview` passed with it. A read-only preview inspection confirmed the status bar (`EQUITY $18.50`, `POLICY axon-micro-300k-idr-v1`), the PORTFOLIO policy cells, the allowlist-only ticket, the policy note and the NET EDGE row after scrolling. That inspection left no browser E2E automation behind.
- The inspection also showed the ticket blocked on `NET EDGE — est 31.97bp ≥ 45.0bp` while every other gate read OK, so no order was submitted. With an automatic 2R target and a quiet-market ATR stop, the estimated gross edge is below the 45 bp floor minus costs; a strategy must supply a wider expected move before any paper order qualifies. Zero trades is valid under this policy, and no gate was relaxed to force one.
- A second inspection, with a BTC/USDT book a few seconds old, read `BLOCKED: SPREAD — no fresh book — fail closed · BOOK FRESHNESS — order book is stale` and showed `LIQUIDITY — stale book; depth excluded`. That is the `fail_closed_on_stale_data` rule working, not a substitute mark. The PORTFOLIO POLICY tile reads `MICRO-300K` with `axon-micro-300k-idr-v1 · $18.50 START` beneath, and the status bar carries the full id.
- No live execution path was added. The 2x leverage figure is a limit, not a modelled borrow: the paper broker pays for positions from cash, so effective leverage is 1.0x.

## Profitability analysis completed
The built-in BTC/USDT 1H backtest used Binance data and 900 bars (about 37.5 days), testing an EMA 9/21 crossover with an RSI filter and ATR stops/2R targets. It reported:
- All sample: 22 trades, net −0.76%, 36% win rate, profit factor 0.95, expectancy about −$34.67, max drawdown 6.95%.
- In-sample: 15 trades, net +0.76%, 40% win rate, profit factor 1.07, expectancy about +$50.92, max drawdown 6.95%.
- Out-of-sample: 7 trades, net −1.53%, 29% win rate, profit factor 0.72, expectancy about −$218.09, max drawdown 4.23%.

A repeat returned the same trade counts and percentages, but dollar expectancy differed by a few cents. The reason was not established; the inspector's suggestion that sizing used paper equity conflicts with `js/trade/engine.js`, where backtest sizing appears to use fixed `START_EQUITY` (around line 770).

This is negative, very limited evidence and does not support a profitability claim. Only seven OOS trades is far too small for a reliable conclusion. The backtest does not test the separate deterministic multi-agent signal aggregation used for autonomous paper trading, and neither result predicts live performance. Displayed limitations include 4 bp fees and 2 bp slippage, with no funding, order-book liquidity, or partial-fill modeling. The UI did not show sample dates, trade timestamps, or fold boundaries.

## Outstanding issues and observations
- The preview showed `UNCAUGHT ERROR: ResizeObserver loop completed with undelivered notifications.` (`ERR 1`). The chart resize path is now coalesced into one animation frame and that notification is classified as a browser layout warning instead of an application error; the original warning was not reproduced to confirm.
- `ERR n` used to count source errors that were only logged as warnings, so the LOG panel showed no matching error lines. Source errors are now logged as errors (once per distinct message) and the ERR counter has a tooltip naming the last failure.
- Bybit rejected `tickers.TONUSDT` as `Invalid symbol`; the pair had been delisted on 2026-06-16 in favour of `GRAMUSDT`, and the whole 10-argument subscription batch was affected. The catalog gate now prevents the subscription.
- During the inspected paper session, the terminal showed about $99.3k equity, 1.31% drawdown, two open shorts (OP/USDT and ETH/USDT) around −0.15% to −1.36%, and 113 rejections. One rejection was `A06 VETO BTC/USDT · LIQUIDITY — $28796 of $1673 cap`.
- An earlier build failed on a missing comma in `js/app.js`; fixed, and the subsequent preview build passed.

## Master-directive artifacts
The implementation plan, data catalog, risk policy, and acceptance matrix now exist under `docs/AXON_*.md`. The repository audit found no visual pack or repository-level instruction documents. The implementation ledger records the current partial coverage, dependencies and unverified gates.

## Repository state
- Branch: `main`.
- No commits, remotes, pushes, or pull requests.
- Project files remain uncommitted/untracked: `.gitignore`, `README.md`, `build/`, `css/`, `index.html`, `js/`, and `package.json`.

## Next dependency-ordered work
1. Finish Wave A provenance: event IDs, `schema_version`, `received_at`/`available_at`, per-instrument freshness and sequence-gap handling; the Bybit catalog gate and derivative expiry are done.
2. Finish provider endpoint, rate-limit, regional availability, licensing and redistribution review before expanding feeds; CoinGecko attribution is shown beside its global market-cap metric and a linked 10 px note.
3. Implement and verify book sequence-gap/resync fixtures and bucket reconciliation before building the LIQ heatmap and FLOW footprint slices on authorized data.
4. Build point-in-time storage and leakage-safe evaluation before expanding memory, regime, strategy research or forecast claims.
5. Keep paper mode isolated and live execution disabled. Current backtest evidence is negative/limited and does not test the agent-ensemble paper strategy.
6. Investigate the small repeat-run backtest expectancy variation; the cause is still not established. Re-run the ResizeObserver warning in a browser to confirm the resize coalescing fix.
7. Publish a preview after every resumed web-app change; commit only when asked.


## Wave A contracts, console and gate (this slice)
- `js/contracts.js`: `SystemClock`/`VirtualClock` behind `setClock` (core
  re-exports them; chart IDs and every `as_of` use it); exact 8 dp decimal
  strings; `makeEnvelope`; `ADAPTER_CAPABILITIES`/`assertAdapter`;
  `validateRiskPolicy`/`riskConfigFromPolicy`; `assertEgressUrl`.
- `config/risk_policy_micro.json` is the authoritative policy document; the
  build validates it and rejects live-enabled/changed-limit variants.
- `js/data/registry.js`: 14 canonical spot instruments, 3 verified chains
  (bitcoin/ethereum/solana), 11 `UNVERIFIED`, tick/lot `null`, duplicate rejected.
- `js/api/service.js`: browser read APIs (instruments, candles, trades, risk
  policy, system health) returning `data` + standard `meta`; no HTTP server.
- `js/ui/palette.js`: `⌘K`/`Ctrl+K` and the top-bar `⌘K` button open a
  searchable palette. `MKT` and `CHART` run; every Wave B–F route is labelled
  `COMING IN WAVE B–F` and disabled.
- Loading console: real per-step READY/DEGRADED/WAIT, `RISK GATE READY ·
  config/risk_policy_micro.json`, `PAPER ACCOUNT RESTORED · $18.50`,
  `LIVE EXECUTION READY · DISABLED BY POLICY`, and a visible
  `MODE: PAPER · LIVE EXECUTION: DISABLED` line.
- `scripts/verify_slice.sh` (`npm run verify`) wraps the build with policy,
  ledger and agent-rule checks and a raw-clock scan. It **could not be run here**
  (no shell), so its exit status is unverified. `publish_preview` (16 modules)
  passed and a read-only inspection verified A6, found six layout defects (clipped
  MODE line and policy id, duplicated READY, truncated watch symbols, 0 dp A06
  equity, no clickable palette) and fixed them. A re-inspection then confirmed all
  six fixes plus the scrolling ticket verdict and the backdrop-closing palette.
  With no quote/book the ticket stops at ENTRY PRICE, so no NET EDGE row is shown
  rather than an invented edge.
- Still blocked: a SQL database/migrations (none exists; storage is localStorage),
  sequence-gap/resync in A5, the exact event store, and screenshot files in
  `docs/evidence/wave_a/` (the inspector's pictures are not project files).



## Wave F — governed paper execution (this slice)
- `js/trade/risk.js`: `RiskGate.decide(intent, state)` fails closed with one
  machine reason code per veto (mode, live lock, instrument, notional band,
  exposure, positions, orders, leverage, risk/trade, daily loss, drawdown,
  cooldown, entries/day, spread, slippage, net edge, signal TTL, duplicate and
  missing `client_order_id`, feed freshness). `js/trade/policy.js` now carries
  `live: false`; the gate refuses any policy that is not `PAPER` with `live ===
  false`.
- `js/trade/paper.js`: monotonic lifecycle, displayed-depth fill, taker fee,
  `PAPER_RECEIVABLE`/`CASH`/`FEE_EXPENSE`/`PAPER_PAYABLE` ledger, exposure and
  reconciliation on restart under `paper.ledger.v3`.
- `js/intel/orchestrator.js`: 14 roles on feature snapshots, leases,
  heartbeats, idempotency keys and a persistent token/USD budget that pauses
  optional synthesis only (`BUDGET_PAUSED`).
- `js/intel/alpha.js`: versioned ranker (`alpha-ranker.v1` over
  `alpha-weights.v1`), audited rejections with codes, TTL and per-instrument
  cooldown, and an explicit "rank index is not a win probability" note.
- `js/ui/wavef.js` + `index.html` + `js/ui/panels.js` + `js/ui/palette.js`:
  ALPHA, AGENT, EXEC and RISK tabs and routes; the status bar shows
  `AGENTS 9/9` (original grid) beside `ROLES n/14` (Wave F network).
- `js/intel/gemini_router.js` + `config/model_router_gemini_free.json`: the
  free-tier Gemini router. Four key slots from `.env`
  (`GEMINI_API_KEY_1..4`), the model from `GEMINI_MODEL_LITE`
  (`gemini-3.5-flash-lite`) and the document from `REYBOT_MODEL_ROUTER_CONFIG`.
  The key travels only in the `x-goog-api-key` header; 400/401/403 marks a slot
  `INVALID` and the next slot takes over; 429/503 cools the router for
  `Retry-After` (60 s by default) and `deterministic_local` answers after one
  request. Three roles may use it (`NewsAnalyst`, `MarketScout`,
  `OpportunitySynthesizer` at ≥ 45.0 bp net edge); the other eleven stay
  `DETERMINISTIC_ONLY`. The status bar and the AGENT panel show
  `GEMINI_LITE_READY [SLOT_n]`, `GEMINI_COOLDOWN -> DETERMINISTIC` or
  `GEMINI_KEYS_EMPTY`, and `api.getSystemHealth` carries `model_router`.
- **Not wired:** the order ticket still submits to the Wave A risk engine and
  broker, so the Wave F gate and ledger are exercised by the build only; the
  two paper books ($18.50 policy ledger, $18.37 autonomous broker) are labelled
  but not unified.
- `publish_preview` passed with 44 modules; the Wave F build found three
  defects (missing `live` flag, cooldown read on an absent entry, scorer
  version replaced by the weights version) and the inspection found two more
  (unlabelled books, two networks looking like one). The label fixes were
  republished and a re-inspection confirmed `ROLES 0/14` beside `AGENTS 8/9`,
  `POLICY LEDGER $18.50`, `AUTONOMOUS BROKER BOOK $18.37 · 3 TRADE(S)`,
  `TWO SEPARATE PAPER BOOKS` and `TWO NETWORKS` with no uncaught error.
  Still blocked: no phone layout (the desktop grid is about 1,414–1,464 px inside
  a 390 pt viewport, so the market bar, tab strip and status bar are cut and the
  page pans horizontally), no shell for `scripts/verify_slice.sh`, no screenshots
  in `docs/evidence/wave_f/`, and no live execution path.
