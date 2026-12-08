# REYBOT — Next-Gen Quantitative Intelligence HUD Terminal

> **Execution focus (operator decision, 2026-12-08):** the only execution host
> is the **live MT5 cent account on HFM (XAUUSDc)**, driven by
> `src/execution/mt5_adapter.py` in the Windows guest with the AI candle brain
> (`server/brain.mjs`). The Binance Spot testnet path is switched off
> (`EXECUTION_MODE=PAPER_ONLY`, no `EXCHANGE_VENUE`; the `/api/exchange/*`
> endpoints answer 410 `TESTNET_DISABLED`), and the 24/7 paper runtime runs
> parked (`REYBOT_RUNTIME=READ_ONLY`) — it serves telemetry only and places
> no trades.

REYBOT is the terminal's user-facing brand. Its internal identifiers keep their
historical `axon-*` names (`docs/AXON_STATE.json`, the
`axon-micro-300k-idr-v1` policy id, the storage keys and `window.AXON_API`) so
existing tests and state do not break; only the visible brand and HUD changed.

REYBOT is a browser terminal for cryptocurrency markets: real exchange data, a
professional canvas chart engine, deterministic market intelligence agents, an
independent risk engine and an autonomous **paper** trading loop.

It is **not** a retail exchange UI and it is **not** a mockup: every price,
candle, order book level, liquidation and statistic shown is computed from a
live or historical exchange feed. When a feed is down the terminal says so and
marks the affected data stale — it never invents a number to fill the gap.

---

## Data infrastructure (what is real)

| Source | Transport | Data |
|---|---|---|
| Binance spot | WebSocket `stream.binance.com:9443` | 24h tickers, 1m klines, aggTrades (focus), partial depth (focus), liquidations (`fstream`) |
| Binance futures | WebSocket `fstream.binance.com` | mark price / funding rate, `!forceOrder@arr` liquidation feed |
| Binance / Bybit REST | `api.binance.com`, `api.bybit.com` | OHLCV history (1m … 1M) |
| Bybit spot REST | `api.bybit.com/v5/market/tickers?category=spot` | cross-exchange quotes when the ticker stream is silent (5 s) |
| Bybit instruments | `api.bybit.com/v5/market/instruments-info?category=spot` | the authoritative spot pair catalog (5 min) |
| CoinGecko | REST `/api/v3/global` | total market cap, 24h volume, BTC/ETH dominance |
| Kraken (server fallback) | REST `api.kraken.com/0/public` | real bid/ask (`Ticker`) and 5-minute OHLC for the three policy pairs when Binance and Bybit refuse this host |

The MKT CAP statistic displays a linked “Powered by CoinGecko” attribution. API use remains subject to the selected plan, rate limits, storage and redistribution terms; review the applicable terms before public or commercial distribution.

A **Bybit** WebSocket (`stream.bybit.com/v5/public/spot`) runs in parallel as
failover and for cross-exchange comparison.

* Reconnect with exponential backoff and jitter, per-stream connection status.
* Exchange quotes, klines and trade prints retain their venue identity; the selected venue is used consistently for candles and sub-minute charts rather than mixing exchange volumes.
* Timeframe series are seeded from exchange REST history and extended live:
  `1m–1h` from the live 1m stream, `4h/1d/1w/1M` from REST polling + 1m
  aggregation (a seeded bucket only receives deltas — no double counting).
* `1s/5s/15s` candles are constructed from **real aggregated trade prints**
  for the focused pair when the exchange publishes no native candles.
* Quote freshness: 20 s for ticks, 6 s for depth, 90 s for funding and open
  interest. A stale series is labelled `STALE DATA — DO NOT TREAT AS LIVE`, and a
  stale derivative is excluded from the FUNDING average instead of being averaged
  as if it were current.
* A venue that has delisted a pair is excluded from its subscriptions using that
  venue's instrument catalog: TON/USDT was delisted on Bybit on 2026-06-16 (the
  asset trades there as GRAM/USDT), so the pair is shown as `NOT LISTED ON BYBIT`
  rather than subscribed. The status bar reports `BYBIT CAT n/universe` and names
  any unlisted symbol in its tooltip.

### News and on-chain sources (keyless, CORS-checked)

| Source | Endpoint | Data |
|---|---|---|
| Binance announcements | `www.binance.com/bapi/composite/...` | exchange announcements (CORS `*`) |
| Bybit announcements | `api.bybit.com/v5/announcements/index` | new listings and product notices (CORS echoes origin) |
| GDELT DOC 2.0 | `api.gdeltproject.org/api/v2/doc/doc` | global press articles about crypto (CORS `*`) |
| DefiLlama | `api.llama.fi/v2/chains` | chain TVL and liquidity (CORS `*`) |
| DefiLlama stablecoins | `stablecoins.llama.fi/stablecoins` | circulating stablecoin supply (CORS `*`) |
| mempool.space | `api/v1/fees/recommended`, `api/mempool` | BTC fee market and mempool activity (CORS `*`) |
| Binance futures REST | `fapi.binance.com/fapi/v1/premiumIndex`, `openInterest` | funding rate for the universe, open interest per pair (CORS `*`) |

Each source keeps its own name, URL, real publication time and failure state.
Headline text is treated strictly as data: it is sanitised, never rendered as
HTML and never treated as an instruction to an agent. GDELT allows one request
every five seconds and sometimes refuses with a plain-text notice; a refusal is
reported as a degraded source, never as a headline.

## Secrets (API keys)

A provider key lives in this app's own server's environment and nowhere else.

* `server/index.mjs` is the terminal's small server. It serves the built site
  from `dist/` and proxies the one call that needs a secret: it reads
  `GEMINI_API_KEY_1..4` and `GEMINI_MODEL_LITE` from its environment, sends a
  key only in the `x-goog-api-key` header (never a URL query), returns the
  provider's JSON answer unchanged, and logs a slot id and an HTTP status — never
  a value and never a prompt. 400/401/403 marks a slot `INVALID` and the next one
  takes over; 429/503 cools the slot for its `Retry-After` window (60 s by
  default) and the deterministic provider answers, so a missing key never blocks
  the terminal.
* The browser carries no key: `js/intel/gemini_router.js` asks the same-origin
  `/api/gemini/status`, and when the server reports a key every completion goes
  to `/api/gemini/generate` with no `x-goog-api-key` header. The egress guard
  allows exactly one same-origin host, this app's own server; every other host
  still needs the provider allowlist. On a static host the status path answers
  with a page, so the router reports `GEMINI_KEYS_EMPTY` and the deterministic
  provider answers. The status bar and the AGENT panel show
  `GEMINI_LITE_READY [SERVER]`, `GEMINI_COOLDOWN -> DETERMINISTIC` or
  `GEMINI_KEYS_EMPTY`.
* `Dockerfile` builds the image: `node build/check.mjs` parses every module,
  runs the smoke tests and writes `dist/`, then `node server/index.mjs` serves it
  on `0.0.0.0:$PORT`. `.dockerignore` keeps `.env`, `.git`, `node_modules` and
  `dist` out of the image. `build/check.mjs` fails when a published source file
  holds a key pattern (a Google `AIza…` key, a `GEMINI_API_KEY_n=` assignment or
  a private key block), when `.gitignore` stops ignoring `.env`, or when `dist/`
  receives `.env`; `scripts/verify_slice.sh` refuses a key in a URL query.
* The four slots are registered as `GEMINI_API_KEY_1..4` in the app, so their
  values are entered there once and reach the container as environment
  variables; they are never written into the repository and never passed through
  the chat. `.env` is only for a host that serves the repository root (a local
  run): it is gitignored, never published, and `.env.example` lists the four
  slots and the model name for reference.
* Telegram commands: `/status` (mode, policy, equity and day start, roles,
  trades, the `GEMINI n/4 KEY(S) · m CALLS` line and the data venue), `/pnl`,
  `/model` (one real provider request that proves the four slots, or
  `GEMINI_KEYS_EMPTY` without a key), `/pause`, `/resume` and `/kill`.
  `REYBOT · DEGRADED` is a market-data alert (`FUNDING — HTTP 451`,
  `BYBIT TICKERS — HTTP 403`, `BTCUSDT — HTTP 451` on a blocked region), not a
  code error: the runtime keeps answering, falls back to Kraken, and stays paper
  only — zero trades is a valid state.

### Still blocked on purpose (no fake substitutes)

* **Exchange wallet flows** (deposits / withdrawals, labelled whale wallets) —
  they require a paid provider; A05 states this in its own output rather than
  inventing a flow.
* **ETH gas** — no keyless CORS endpoint was verified; only BTC fees are shown.
* **Funding history** — only the latest funding rate is kept, not a time series.
* **Live trading** — disabled. There is no exchange credential path in the
  browser, no withdrawal-capable key, and no live order route. The execution
  engine is paper-only by construction.

Funding rate and open interest are polled from the Binance futures REST API
(CORS `*`) every 60 s and appear in the top bar and the FLOW tab.

If an exchange is geo-blocked or CORS-refused, the boot screen names the exact
failure and offers to continue with degraded data. Nothing is simulated.

### Server-side market-data fallback

The server's 24/7 paper runtime survives a region block: when Binance and Bybit
answer `HTTP 451` (Unavailable For Legal Reasons) or `HTTP 403` (Forbidden) for
its host, `server/runtime.mjs` reads the same instruments from
`api.kraken.com/0/public` — real bid/ask from `Ticker` and the real 5-minute
`OHLC` series (`BTCUSDT → XBTUSDT`). Every row keeps its venue (`data_via`), a
row whose OHLC is invalid or shorter than 60 bars is dropped rather than filled
in, and a paper order still needs a real quoted bid/ask with an ATR-sized stop,
so the loop degrades honestly instead of inventing a price. `/api/agents/status`
reports `data_via` and `data_notes`, and `/status` in Telegram shows
`DATA KRAKEN`; `REYBOT · DEGRADED` is sent only when no venue (primary or
fallback) delivers a row.

---

## Terminal

* **Top market bar** — BTC/ETH/SOL, market cap, BTC dominance, 24h volume,
  breadth sentiment, aggregate funding, 1h liquidations, realized volatility,
  live pair count, data latency, UTC clock, kill switch, environment.
* **Market watch** (left) — sortable, filterable, pinnable watchlist with live
  price, 24h change, volume, sparkline from real 1m closes and the agent bias.
* **Charting terminal** (centre) — custom canvas engine: candles, line, area,
  OHLC, Heikin-Ashi, volume, 13 timeframes, zoom/pan/fullscreen, log or linear
  scale, crosshair with OHLC readout, drawing tools (trend, horizontal,
  vertical, rectangle, Fibonacci retracement, measure, long/short position,
  text), overlays (EMA 21/50, SMA 20, Bollinger, VWAP, Ichimoku) and panes
  (RSI, MACD, Stochastic RSI, ATR, OBV). Drawings persist per pair.
* **Intelligence** (right) — STREAM (real liquidations, scanner hits, agent
  signals), SCANNER (deterministic 1m anomalies), FLOW (book imbalance,
  aggressor ratio, spread, CVD, live depth, cross-exchange comparison).
* **Execution & portfolio** (bottom) — positions, orders, trades, portfolio
  metrics, agent grid, system log.
* Panels are resizable (drag the gutters) and collapsible; the chart can go
  fullscreen.

### Keyboard

`Cmd/Ctrl+K` command palette · `/` search · `Esc` cancel drawing /
clear search / close modal or palette · `Delete` remove selected drawing ·
`Alt+1…7` bottom tabs · `Alt+W/I/E` collapse watch, intelligence, execution ·
`Alt+F` chart fullscreen · `Alt+P` paper order ticket.

---

## Intelligence network

Nine agents run deterministic, reproducible analysis over real market data:

| Agent | Responsibility |
|---|---|
| A01 Market | Breadth, trend, regime, per-pair bias |
| A02 News | Exchange announcements + global press, impact classified |
| A03 Quantitative | Return z-scores, correlations, realized volatility |
| A04 Technical | Structure, S/R, breakouts, invalidation levels |
| A05 On-chain | Chain TVL, stablecoin supply, BTC fee market, mempool |
| A06 Risk | Exposure, drawdown, concentration, veto authority |
| A07 Execution | Fills, modelled slippage, rejections |
| A08 Strategy research | Paper performance, proposals (no auto-apply) |
| A09 Orchestrator | Aggregates, resolves conflicts, drives paper execution |

The orchestrator gates autonomous trading at 62 % confidence, one position per
pair, a two-minute cooldown, and a hard ceiling of five paper trades per hour.
It never forces trades to hit an activity target. The risk engine can veto any
order independently of every other agent.

---

## Risk and execution

The active paper policy is `axon-micro-300k-idr-v1` (`js/trade/policy.js`):

* Paper account: $18.50 USDT opening equity (≈ Rp300,000 reference only), base
  USDT. Order notional $5.10–$6.00, 35 % maximum portfolio exposure, one open
  position, one working order.
* Leverage 1.0x modelled, 2.0x maximum, isolated only; no borrow is modelled.
* Risk $0.28 maximum per trade, $0.92 maximum daily loss, 15 % maximum total
  drawdown, a 5,400 s (90 min) cooldown after a closed loss and at most three
  entries per UTC day. Zero trades is valid; the activity cap is a safety cap, not
  a trade quota.
* Allowed instruments are BTC-USDT, ETH-USDT and SOL-USDT only. Execution quality
  gates: spread ≤ 8 bp, modelled slippage ≤ 5 bp, expected net edge ≥ 45 bp,
  signal TTL 180 s, and fail closed on stale data (a fresh order book is
  required, so a pair with no fresh depth is not tradeable).
* The risk engine also keeps a 45 % sector cap, 55 % minimum confidence when
  supplied, and at most 10 % of top-five displayed depth. The autonomous
  orchestrator gates at 62 % confidence, one position per pair, a two-minute
  per-symbol cooldown and three entries per day.
* A stored account from another policy or the legacy $100,000 book is archived
  under `paper.account.archive.v1` and never silently reused; the new policy
  account starts at $18.50. Working orders reserve exposure, sector capacity,
  duplicate symbols and position/working-order slots before they can fill.
* Stale positions use their last saved fresh mark for portfolio valuation; manual
  closes are disabled and rejected by the broker until a fresh quote returns.
* Paper account balance, positions, orders, trades, equity samples, the daily entry
  counter, the last loss time and kill-switch state persist in this browser's local
  storage. Clearing site data resets this local paper account.
* Fills are modelled with half-spread plus a size-dependent impact, fees at
  4 bp per side, and every fill is written to an audit trail.
* Positions carry entry, stop, target, rationale, evidence, strategy and agent
  attribution. Stops and targets are monitored on every tick.

## Backtesting

`BT` runs a walk-forward backtest on real exchange klines (EMA 9/21 cross with
an RSI filter, ATR stops, 2R targets, 70/30 in/out of sample). Fees and
slippage are modelled; funding, order-book depth and partial fills are not.
Results are labelled `in-sample`, `out-of-sample` and `ALL` and never presented
as evidence of future performance.

---

## Wave A contracts, clock and read APIs

* **One clock.** `js/contracts.js` owns the clock: `SystemClock` (live/paper) and
  `VirtualClock` (deterministic replay/tests) behind `setClock`. Ingestion,
  candle aggregation, risk metadata and the API `as_of` read it; the governed
  layers do not call `Date.now()`. Chart IDs use the same clock.
* **Exact decimals.** Prices, quantities, fees, notional, contract multipliers and
  policy thresholds are exact 8 dp fixed-point decimal strings in stored state and
  on the wire. Floats are rejected when a decimal is required; conversion happens
  only inside isolated calculations.
* **Canonical instruments.** `js/data/registry.js` holds 14 spot instruments with
  canonical id, chain (verified only for BTC/ETH/SOL), quote/settlement currency,
  type, provider symbol mappings, tick/lot sizes (unknown = `null`) and status.
  Unverified chain identities stay `UNVERIFIED` instead of being invented.
* **Normalized events and adapters.** `makeEnvelope` requires event id, type,
  source/venue/instrument ids, event/received/available times, a non-negative
  sequence, a known quality and schema version. Typed adapter contracts declare
  every capability flag; a live-capable execution adapter is refused.
* **Risk policy validation.** `config/risk_policy_micro.json` is the authoritative
  document. It is validated at boot and in the build; a document that enables live
  execution, widens a limit, lowers the net-edge floor or stops failing closed
  locks new orders (`RISK GATE REJECTED`). If the document cannot be fetched the
  identical embedded policy runs and the console says so.
* **SSRF egress guard.** Every `fetch` and `WebSocket` URL passes
  `assertEgressUrl`: https/wss only, provider domain allowlist, and no loopback,
  link-local, RFC1918 or IP-literal host.
* **Read APIs with meta.** `js/api/service.js` serves instruments, candles,
  trades, risk policy and system health in the browser. Each response carries
  `as_of`, `source_ids`, `coverage`, `freshness_ms`, `quality`, `mode`
  (`FIXTURE`/`LIVE_READONLY`/`PAPER`), `schema_version` and `next_cursor`.
  There is no HTTP server: these are typed browser reads, exposed read-only as
  `window.AXON_API` for audit.
* **Loading console.** The boot screen is a readiness console fed by the real
  registry, feed, policy and paper engine, showing `READY`, `DEGRADED`, `WAIT` and
  the explicit `MODE: PAPER · LIVE EXECUTION: DISABLED` line. Degraded entry is
  still available from the console button.
* **Command palette.** `⌘K` / `Ctrl+K` or the `⌘K` button in the top bar opens a
  searchable palette: `MKT` and `CHART` plus 19 Wave B–F views (LIQ, FLOW,
  WHALE, DERIV, OPT, RADAR, CAP, FUND, CAL, MEM, REGIME, XVEN, LAB, ORACLE,
  ALPHA, AGENT, EXEC, RISK). Every route is enabled; selecting one runs it and
  closes the palette.

## Layout

```
index.html            terminal shell, boot sequence, panels
css/terminal.css      the design system (near-black, dense, monospaced numerics)
js/core.js             bus, formatting, math, storage, DOM helpers
js/data/sources.js     exchange adapters (Binance, Bybit, CoinGecko)
js/data/feed.js        feed orchestration, series aggregation, staleness
js/chart/indicators.js indicator math
js/chart/engine.js     canvas chart engine (panes, drawings, crosshair)
js/chart/drawings.js   annotation model and persistence
js/intel/agents.js     nine deterministic agents + orchestrator + scanner
js/trade/engine.js     risk engine, paper broker, performance, backtester
js/trade/policy.js      the axon-micro-300k-idr-v1 paper policy
js/trade/risk.js        fail-closed risk gate with machine reason codes
js/trade/paper.js       double-entry paper ledger, lifecycle and reconciliation
js/intel/alpha.js       versioned opportunity ranker with audited rejections
js/intel/orchestrator.js 14-role queue, leases and token/USD budget breaker
js/intel/gemini_router.js free-tier Gemini router, four key slots, fallback
js/ui/waveb.js…wavef.js  Wave B–F panels
js/contracts.js         clock, exact decimals, event envelope, adapters, SSRF guard
js/data/registry.js     canonical instrument registry
js/api/service.js       typed read APIs with standard meta
js/ui/palette.js        command palette (Cmd/Ctrl+K)
js/ui/panels.js        terminal panels and wiring
js/app.js              boot sequence and application wiring
build/check.mjs        parses every module, then emits dist/
scripts/verify_slice.sh Wave A gate (needs Node and a shell)
config/                 authoritative paper policy document
AGENTS.md, CLAUDE.md    agent working agreement and its mirror
docs/                   implementation, data, risk, acceptance and evidence records
```

`npm run build` parses 51 modules with the real ESM parser, runs smoke checks
for candle deltas, source attribution, malformed feed rejection, the injected
clock and exact decimals, the normalized event envelope, adapter capabilities, the
risk-policy document, the SSRF guard, the instrument registry and the read APIs,
plus every paper-policy limit (notional band, allowlist, spread, slippage, net
edge, signal TTL, cooldown, daily-loss, drawdown and daily entry cap),
working-order reservations, stale-price valuation, close-price safety, account P&L
reconciliation, legacy account archiving and paper-state restoration, publishes
`config/`, `scripts/`, `AGENTS.md` and `CLAUDE.md`, and only then writes
`dist/`. A syntax or smoke-test failure stops the build. `npm run verify`
(`scripts/verify_slice.sh`) wraps that build with policy/ledger/agent-rule checks
and a raw-clock scan; it needs a shell and Node.

---

## Honest status of this delivery

* The build parser and smoke tests validate module syntax, exchange source routing, candle volume deltas, paper-order target handling, local account restoration, Bybit instrument-catalog filtering, derivative staleness, source-error logging and every limit of `axon-micro-300k-idr-v1`. External feeds remain dependent on provider availability, browser CORS and the user's network.
* The micro policy is a paper policy, not a profitability claim: $0.28 risk per trade on an $18.50 book is a capital-preservation setting. Nothing in the terminal shows projected profit, and the earlier backtest remains negative and too small to infer an edge.
* The paper policy is enforced by `js/trade/engine.js`; a stored account from another policy or the legacy $100,000 book is archived, never silently reused, and the new account starts at $18.50. If a pair has no fresh order book, orders fail closed rather than fill on modelled depth.
* Every distinct source error is written to the LOG panel as an error and counted in the status bar, so `ERR n` equals the number of ER lines; a repeat of the same message only refreshes its timestamp. Chart resize is coalesced into one animation frame, so the browser's `ResizeObserver loop` notification is no longer classified as an uncaught application error.
* The Bybit catalog is a read-only public GET; a live socket rejection was not observed here, so the "one bad argument rejects the whole batch" behavior is handled by the catalog plus a rejection fallback, not proven on a live socket.
* Exchange payload formats and CORS policies can change independently of this application; source errors are surfaced in the terminal and never replaced with invented values.
* News and on-chain agents fall to `ERROR` (with the failing source and its
  message) only when every endpoint fails; they never fabricate an item.
  Live trading remains disabled.
* Exchange availability depends on geography and CORS; the terminal degrades
  visibly (status bar, stale badges, boot diagnostics) rather than silently.
* To add a paid news or on-chain provider (exchange wallet flows, labelled
  whales), wire it in `js/intel/external.js` and keep the same
  `ACTIVE → DEGRADED` contract; no other layer needs to change.
* To enable live execution, that requires a server-side signer with a
  withdrawal-disabled API key, order-level risk checks and audit logging —
  deliberately not implemented in the browser.
* **Wave A has no SQL database.** There is no server and no migration tooling, so
  the `raw_events`/`ohlcv_candles`/`source_health` tables named in the directive
  do not exist. Persistence is browser localStorage: the versioned paper account,
  preferences and drawings. Server-side migrations are blocked, not faked.
* **The read APIs are browser functions, not HTTP routes.** `/api/market/…` maps to
  `js/api/service.js`, which returns `data` plus the standard `meta`; it never
  invents a response if the feed has nothing.
* `scripts/verify_slice.sh` (also `npm run verify`) was written and packaged but
  could not be executed here: this environment has no shell. Its exit status is
  unverified; `npm run build` is the gate that did run.
* Wave A is **not fully verified**: A2/A3 pass in the build; A4/A5 are implemented
  with the blockers above; A6 is verified by inspection and re-inspection after six
  layout defects were fixed; A7 is blocked on the shell and on screenshots.
  `docs/AXON_STATE.json` records exactly this and must be read first after any
  context compaction.
* No screenshots are stored in `docs/evidence/wave_a/`; the inspector's pictures
  stay in the chat and are not project files.


## Wave B (microstructure engines)

* `LIQ` — L2 depth, microprice, OBI and delivered-depth bands; missing/stale
  books are unavailable. Wall candidates are statistical observations, not proof
  of intent.
* `LIQ-EXT` — observed forced liquidations (deduplicated, synthetic content key
  when no provider id) are separate from leverage/MMR-modelled clusters; without
  a verified MMR schedule estimation stays `UNAVAILABLE`.
* `FLOW` — footprint, delta, CVD, POC/value area, VWAP, unknown-side volume and
  absorption candidates, grouped at 1 bp of mid (no native tick size delivered).
* `DERIV` — USDT-M funding rate, perpetual basis and OI contract/valuation
  decomposition; APR, inverse, dated futures and long/short positioning stay
  unavailable.
* `XVEN` — volume-weighted reference mid, both venues, size-aware 5.50 USDT /
  10K / 100K book walks and user-supplied-fee net cost; FX is unavailable and
  lead-lag is approximate, not causal.
* These panels are **text tables**: no WebGL/OffscreenCanvas heatmap, footprint
  canvas or headless render benchmark was verified. `publish_preview` passes with
  22 modules; `npm run verify` needs a shell, and no screenshot file exists under
  `docs/evidence/wave_b/`.


## Wave C (on-chain, options, news, flows, fundamentals)

Six more tabs (WHALE, OPT, RADAR, CAP, FUND/CAL) expose engines, not populated
feeds. Each panel says so; no number is invented.

* `WHALE` — block tracker with atomic reorg rollback (provisional blocks and
  transfers at/above the fork are marked `REORGED`), `bridge_correlation_id`
  dedupe, and FIFO realized P&L only with full cost basis, else
  `INSUFFICIENT_COST_BASIS`. Labels carry source/confidence/version and never
  assert ownership. **No chain feed is connected.**
* `OPT` — Black-76 pricing, a deterministic IV solver (`IV_UNSOLVABLE` rather than
  a clamped value), analytical Greeks verified against finite differences, and
  stale/intrinsic-violating quote rejection. GEX is `MODELED` only. **No option
  chain feed; no 3D surface UI.**
* `RADAR` — HTML/script sanitisation, nonce-delimited untrusted payloads,
  injection flagging, SimHash dedupe, append-only revisions and ticker
  disambiguation via the registry. **No news adapter is wired into it yet.**
* `CAP` — `Δ market cap = net flow + valuation effect + supply issuance`, so a
  price pump is `VALUATION_CHANGE` with zero flow; bridge value is conserved after
  fees. **No flow feed.**
* `FUND/CAL` — unknown max supply stays `UNKNOWN` (no FDV), unlocks in % of
  circulating and × ADV, append-only catalyst revisions. **No fundamentals feed.**

`publish_preview` passes with 25 modules and every Wave C security/numerical
assertion. There is still no shell for `npm run verify`, no headless E2E, and no
screenshot under `docs/evidence/wave_c/`.


## Wave D (point-in-time memory and causal regime)

* `MEM` — `js/intel/pit.js` keeps decision-time features and post-event outcomes
  physically apart; `PointInTimeQueryGuard` filters every read by
  `available_at <= clock.asOfCutoff()` and throws `LOOKAHEAD_LEAKAGE_VIOLATION`
  for a future record. `js/intel/memory.js` ranks pre-registered episodes
  (including `NEGATIVE_CONTROL`) by weighted distance with a missingness budget,
  and reports `n`, `N_eff`, `SMALL_SAMPLE_WARNING` and
  `OVERLAPPING_WINDOW_CAVEAT`. **No episode store is populated; the panel runs on
  a deterministic fixture.**
* `REGIME` — `js/intel/regime.js` classifies four orthogonal dimensions from an
  interpretable baseline, a **forward-only** Gaussian HMM (the smoother is
  prohibited in inference) and BOCPD, with hysteresis (enter 0.70 / exit 0.45 /
  dwell 3) and `UNKNOWN` when an input is missing.
  `config/regime_strategy_matrix.json` maps eligible combinations to strategies
  and lists blocked ones. **No labelled train window, so no walk-forward metric,
  and no chart shading layer yet.**

`build/check.mjs` proves the anti-leakage and causal properties: a poisoned future
feature is excluded, a future record throws, outcomes are unreadable to a feature
reader, scaler parameters are invariant to later data, a future episode never
appears among neighbours, ranking is reproducible, small/overlapping samples warn,
and the filtered regime posterior is bit-identical after 100 appended
observations. `npm run verify` still needs a shell, and there is no screenshot
under `docs/evidence/wave_d/`.


## Wave E (research lab and calibrated forecasts)

* `LAB` — `js/research/registry.js` holds frozen, versioned strategies and a
  one-stage promotion gate that refuses self-approval and requires independent and
  out-of-sample evidence. `js/research/sandbox.js` runs jobs with no secrets, no
  network and no writes; in the browser they run in a Worker, in this shell-less
  Node build in-process with a cooperative step budget, timeout and dead letter.
* `js/research/backtest.js` — a signal at `t` can only fill at a quote at or
  after `t + latency` (never a same-bar high/low), with fees, size-aware depth
  walk and funding; purged/embargoed walk-forward folds and a 1000-path
  deterministic block bootstrap for drawdown and guardrail-breach risk.
* `ORACLE` — `js/intel/oracle.js` and `js/research/fixture.js` fit a
  deterministic fixture model, calibrate temperature on a validation slice, and
  report a ModelCard with holdout Brier/log loss/pinball/coverage/ECE. Probabilities
  are normalised, quantiles isotonically ordered, and stale, low-coverage or OOD
  inputs `ABSTAIN` instead of guessing.
* Both views are `FIXTURE`: no real market dataset, funding series or labelled
  outcome corpus is connected, so nothing here is a forecast or a profitability
  claim. `npm run verify` still needs a shell, and there is no screenshot under
  `docs/evidence/wave_e/`.


## Wave F (risk gate, paper ledger, agent network, opportunity queue)

Four more tabs (ALPHA, AGENT, EXEC, RISK) expose the governed execution layer.
Nothing here is a profitability claim, and no live order can be placed.

* `RISK` — `js/trade/risk.js` decides every paper intent against
  `axon-micro-300k-idr-v1` and fails closed: a notional outside $5.10–$6.00, an
  instrument outside BTC/ETH/SOL, a spread above 8 bp, a net edge below 45 bp, a
  signal older than 180 s, a duplicate `client_order_id`, a second position, a
  second working order, a cooldown, the daily-loss or drawdown limit, a non-paper
  mode and a missing or stale book all reject with their own reason code. The
  gate only accepts a policy whose `live` flag is `false`.
* `EXEC` — `js/trade/paper.js` is a double-entry paper ledger with a monotonic
  lifecycle (`CANDIDATE → … → CLOSED`), a displayed-depth fill, a taker fee,
  `PAPER_RECEIVABLE`/`CASH`/`FEE_EXPENSE`/`PAPER_PAYABLE` entries, exposure and
  reconciliation on restart. It is a **separate book** from the autonomous
  broker account in the status bar ($18.50 policy ledger vs $18.37 broker), and
  the panel now says so instead of showing one number for two accounts.
* `AGENT` — `js/intel/orchestrator.js` runs a 14-role network on feature
  snapshots with leases, heartbeats, idempotency keys and a persistent token/USD
  budget. A budget breach pauses optional synthesis only; ingestion, features and
  risk review continue. It is a different network from the original nine-agent
  grid in the AGENTS tab, and the status bar shows `AGENTS 9/9` and `ROLES n/14`
  as two counters.
* `js/intel/scheduler.js` leases all fourteen roles on live data every 20 s
  (accepted range 15–30 s): the eleven deterministic roles compute order flow,
  derivatives, liquidations, regime, cross-venue cost, strategy count, risk,
  the paper book and feed health and cost zero tokens, so the panel moves
  `RUNNING → COMPLETED` with `ROLES 14/14`; nothing there can place an order.
  The three model roles (`MARKET_SCOUT`, `NEWS_ANALYST`,
  `OPPORTUNITY_SYNTHESIZER`) may borrow the free-tier router at most once per
  180 s and only for material that was not read yet, and synthesis needs a
  candidate at or above the 45.0 bp net-edge floor. On a cooldown, a budget
  pause, an empty key or no new material they answer `deterministic_local` with
  no request, so a free-tier `429` is never retried.
* `ALPHA` — `js/intel/alpha.js` ranks paper-eligible candidates with a
  versioned score (`alpha-ranker.v1` over `alpha-weights.v1`), reports the rank
  index as *not* a win probability and stores every rejection with its code so
  false negatives can be audited. Zero candidates is a valid answer.
* **What is not wired.** No UI path submits to this gate or ledger: the order
  ticket still uses the Wave A risk engine and broker, so `LAST DECISION` reads
  `NONE EVALUATED`, ALPHA is an explicit empty state and the two paper books are
  not unified. Every orchestrator role is `IDLE` because nothing leases a job.
* A read-only inspection found the status bar and the new panels disagreeing
  (two accounts, two agent networks); both are now labelled, the pages
  republished, and a second inspection confirmed `ROLES 0/14` beside
  `AGENTS 8/9`, `POLICY LEDGER $18.50`, `AUTONOMOUS BROKER BOOK $18.37 · 3
  TRADE(S)` and `TWO NETWORKS`. It also found the 19-tab strip and the
  two-column cells running past a phone viewport; the workspace now stacks at
  ≤700 px with scrolling tab strips and one-column cells, and the page no longer
  pans sideways.
* `npm run build` passes with 51 modules and every Wave F assertion;
  `npm run verify` still needs a shell, and there is no screenshot under
  `docs/evidence/wave_f/`.



## REYBOT UI brand and next-gen HUD theme

UI-only slice: no calculation, clock, decimal, API schema, agent permission or
risk threshold moved, and every internal id (`docs/AXON_STATE.json`,
`axon-micro-300k-idr-v1`, the storage keys, `window.AXON_API`) is unchanged.

* **Brand.** Title `REYBOT // NEXT-GEN QUANT INTELLIGENCE HUD`, top bar `REYBOT`
  with `QUANT INTELLIGENCE HUD`, status bar `REYBOT v1.0`, palette header
  `REYBOT // CMD`, and a health-derived mode badge
  `REYBOT // LIVE_READONLY • PAPER [18.50 USDT]` (`FIXTURE` while no public
  stream is open).
* **Theme.** Void surfaces `#04060a` / `#080d16` / `#0d1522`, 1px cyan
  hairlines, 2px corners and panel corner reticles, a micro-grid behind the boot
  HUD and empty states only, glass blur on the palette/modal/toasts, geometric
  sans headings with tabular mono numerics, 150ms easing, a beacon only on open
  feed dots, and `prefers-reduced-motion: reduce` turns all motion off. Electric
  cyan `#00f0ff` for focus and active routes, emerald `#00e676` for up, amber
  `#ffb800` for warnings and stale data, crimson `#ff3b5c` for down and KILL.
* **Boot HUD.** DATABASE, INSTRUMENT_REGISTRY, MARKET_INGESTION,
  HISTORICAL_STORAGE, RISK_GATE (policy id + `18.50 USDT`), PAPER_ENGINE,
  LIVE_EXECUTION (`DISABLED`), INTELLIGENCE_NETWORK, QUANTITATIVE_ENGINE and
  CHARTING_ENGINE, each with its real READY/DEGRADED/OFFLINE/DISABLED badge and
  a real `n/10 READY` progress track — no canned timer or checkmark.
* **Verified** by two read-only inspections: the first found four layout defects
  (overlapping stat tiles, OHLC under the price axis, a clipped boot block and a
  `FIXTURE` badge on live data), all fixed; the second confirmed the fixes.
  Not confirmed: the timeframe strip highlight and the in-canvas OHLC in a
  repainting window. No screenshots could be stored in
  `docs/evidence/reybot_ui/`, and `npm run verify` still needs a shell.
