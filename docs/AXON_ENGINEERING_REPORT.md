# AXON Engineering Report — Wave F

## 1. Baseline
Waves A–E are only as verified as `docs/AXON_STATE.json` says: A4/A5/A7, B7,
C6/D4 and E4 remain partly blocked on a shell, a headless browser, screenshots,
a SQL store and the missing feeds. Wave F adds a risk gate, a double-entry paper
ledger, a 14-role agent orchestrator, an opportunity engine and four panels, all
exercised by `build/check.mjs` and by a read-only preview inspection. Execution
stays `PAPER_ONLY`; nothing in Wave F can place a live order.

## 2. Architecture
- `js/trade/risk.js` — `RiskGate.decide(intent, state)` returns a verdict with
  per-check detail and machine reason codes. It fails closed: a missing policy
  flag, a missing book, a missing quote or a non-paper mode rejects. The policy
  is read from `js/trade/policy.js` and is never writable by an agent.
- `js/trade/paper.js` — `PaperEngine` implements the monotonic lifecycle
  (`CANDIDATE → … → CLOSED`), walks displayed depth, charges a taker fee, writes
  a double-entry ledger (`PAPER_RECEIVABLE`, `CASH`, `FEE_EXPENSE`,
  `PAPER_PAYABLE`), values exposure and reconciles on restart instead of
  re-applying a fill. The ledger persists under `paper.ledger.v3` with its policy
  id; an account from another policy is not restored.
- `js/intel/orchestrator.js` — event-driven queue with leases, heartbeats,
  idempotency keys and a persistent hourly/daily token and USD budget. A breach
  trips `BUDGET_PAUSED` for optional synthesis only; ingestion, features and risk
  review keep working. 14 roles, a model router and scoped read-only tool sets.
- `js/intel/alpha.js` — candidates are ranked by a versioned linear score
  (`alpha-ranker.v1` over `alpha-weights.v1`) from a valid feature snapshot,
  executable cross-venue cost, evidence and regime compatibility. Every rejection
  is stored with a reason code so false negatives can be audited; the rank index
  is explicitly not a win probability and zero candidates is a valid answer.
- `js/ui/wavef.js` — ALPHA, AGENT, EXEC and RISK panels; `index.html`,
  `js/ui/panels.js` and `js/ui/palette.js` wire the four tabs and routes.

## 3. Status
- **F1 risk gate — verified** by `build/check.mjs`: a compliant 5.50 USDT
  BTCUSDT `PAPER_ONLY` intent passes; a duplicate `client_order_id`, a 6.50
  notional, a spoofed `LIVE` mode, a second position, a 9 bp spread, a 30 bp net
  edge and a missing/stale book are each rejected with their own reason code.
- **F2 paper ledger — verified** by `build/check.mjs`: an approved intent fills
  against displayed depth with a fee, the ledger keeps two entries, exposure is
  positive, and a filled order reconciles and closes.
- **F3 orchestrator — verified** by `build/check.mjs`: a job is queued, a leased
  job with a heartbeat survives a drain, a 5000-token charge trips
  `BUDGET_PAUSED`, optional synthesis is then refused while `RISK_REVIEWER` is
  still accepted.
- **F4 alpha — verified** by `build/check.mjs`: a paper-eligible candidate is
  ranked (rank index 63) and carries both the scorer and weights versions; an
  expired signal is rejected with `SIGNAL_TTL_EXPIRED`; a signalled instrument
  honours its cooldown and an un-signalled one does not start in cooldown.
- **F5 UI/gate — verified for rendering, blocked on layout.** 51 modules parse.
  A read-only inspection opened ALPHA, AGENT, EXEC and RISK from both the tab
  strip and the ⌘K palette: each showed its meta line, amber notice, cells and
  sections, with no blank panel and no uncaught error, and the palette lists 21
  routes with no disabled `COMING IN WAVE B–F` badge left. The 19-tab strip and
  the two-column cells overflow a phone viewport. A second inspection after the
  label fixes confirmed `ROLES 0/14` beside `AGENTS 8/9`, `POLICY LEDGER $18.50`,
  `AUTONOMOUS BROKER BOOK $18.37 · 3 TRADE(S)`, `TWO SEPARATE PAPER BOOKS`,
  `TWO NETWORKS` and no uncaught error.
- **F6 Gemini free-tier router — verified in the build, blocked on a real key.**
  `js/intel/gemini_router.js` reads `.env` and
  `config/model_router_gemini_free.json` at boot, sends the key in the
  `x-goog-api-key` header only, marks a slot `INVALID` on 400/401/403 and moves
  to the next one, cools the router for `Retry-After` (60 s by default) on
  429/503 and answers from `deterministic_local` after exactly one request.
  Empty keys report `GEMINI_KEYS_EMPTY` with no request at all, so the boot never
  blocks. `build/check.mjs` exercises all of it against a stubbed fetch; no key
  was entered here, no real request was made, and the status-bar/AGENT label was
  not read on screen. The preview never receives `.env`, so there the terminal
  reports `GEMINI_KEYS_EMPTY` unless the host injects `window.AXON_ENV`.
- **F7 market-data fallback — verified in the build, blocked live.**
  `server/runtime.mjs` reads real Kraken `Ticker` bid/ask and
  `OHLC?interval=5` rows when Binance/Bybit answer 451/403 for the host, keeps
  each row's venue, drops an invalid row instead of inventing it, and reports
  `data_via`/`data_notes`; `server/telegram.mjs` adds `/model` and the
  `GEMINI n/4 KEY(S)` line. The build exercises it against a fixture; the
  07:55 chat showed the failure it answers (`FUNDING — HTTP 451`, `BYBIT
  TICKERS — HTTP 403`, `BTCUSDT — HTTP 451`, `ROLES 0/14`) and the preview
  was not re-inspected after this publish.

## 4. Defects found and fixed
1. **The gate rejected every compliant intent.** `POLICY` had no `live` flag and
   the gate required `live === false`, so `LIVE_ENABLED_REFUSED` fired on a valid
   paper order. Fixed by an explicit `live: false` in the policy instead of
   defaulting the gate open; found by the build, not by inspection.
2. **The alpha engine rejected every instrument on a small clock.** A missing
   cooldown was read as `0`, so `now − 0` looked like a cooldown in progress.
   Fixed by testing cooldown membership first; a new build assertion keeps an
   un-signalled instrument free of cooldown.
3. **The ranker reported the wrong version.** A candidate carried the weights
   version in `scorer_version`. It now carries `alpha-ranker.v1` in
   `scorer_version` plus `alpha-weights.v1` in `weights_version`.
4. **Two paper books were shown as one number.** The status bar read
   `EQUITY $18.37` (autonomous broker) while EXEC/RISK read `$18.50` (policy
   ledger). The books are now labelled — `POLICY LEDGER` cell, `AUTONOMOUS BROKER
   BOOK` line and a `TWO SEPARATE PAPER BOOKS` note — but they remain two books.
5. **Two agent networks looked like one.** The status bar read `AGENTS 9/9` (the
   original nine-agent grid) while the AGENT tab showed all 14 Wave F roles
   `IDLE`. A separate `ROLES n/14` counter, two tooltips and a `TWO NETWORKS`
   note now say they are different networks.

## 5. Limitations
No UI path submits to the Wave F gate or ledger: the order ticket still calls the
Wave A risk engine and paper broker, so `LAST DECISION` stays `NONE EVALUATED`,
ALPHA stays an explicit empty state and the two books are not unified. Every
orchestrator role is `IDLE` because nothing leases a job and no model provider
is called. The policy, ledger and ranker run on fixtures and browser storage; the
mode lock is a client-side policy check, not server-enforced isolation. There is
no shell for `scripts/verify_slice.sh`, no headless E2E and no screenshots. The
browser inspection could not press Escape (no key input), so only pointer paths
were exercised. The `ERR` count in the inspected sessions was public-feed fetch
failure, not a script error. No Wave F result is a profitability claim.

## 6. Run and rollback
Tap **Run** for the preview; `npm run build` is the gate and
`npm run verify` needs a shell. Roll back by deleting `js/trade/risk.js`,
`js/trade/paper.js`, `js/intel/orchestrator.js`, `js/intel/alpha.js` and
`js/ui/wavef.js`, then restoring `js/trade/policy.js`, `index.html`,
`js/ui/panels.js`, `js/ui/palette.js`, `build/check.mjs`,
`scripts/verify_slice.sh` and `docs/AXON_STATE.json`.

## 7. Next tasks
1. Route the manual and autonomous paper orders through the Wave F gate and
   ledger, then retire or merge the Wave A broker book so one account is shown.
2. Re-inspect the timeframe strip highlight and the in-canvas OHLC readout in a
   live (non-static) browser window; the source toggles the strip on the tf event
   but the static frames could not confirm either.
3. Lease real orchestrator jobs from the scanner and record spend, so roles stop
   being permanently `IDLE`.
4. Evaluate the alpha engine from the ALPHA panel on real feature snapshots.
5. A shell/CI for `verify_slice.sh` with headless E2E and screenshots.

## 8. UI rebrand and HUD theme (this slice)
This slice is presentation only: no calculation, clock, decimal, API schema,
agent permission or risk threshold changed, and every internal id is intact
(`docs/AXON_STATE.json`, `axon-micro-300k-idr-v1`, storage keys,
`window.AXON_API`).

- **Brand.** The tab title is `REYBOT // NEXT-GEN QUANT INTELLIGENCE HUD`, the
  top bar reads `REYBOT` with `QUANT INTELLIGENCE HUD`, the status bar starts
  with `REYBOT v1.0`, the palette header is `REYBOT // CMD`, and the header
  mode badge reads `REYBOT // LIVE_READONLY • PAPER [18.50 USDT]` (or `FIXTURE`
  while no public stream is open) from feed health.
- **HUD design system.** `css/terminal.css` now carries the void palette
  (`#04060a`, `#080d16`, `#0d1522`), 1px cyan hairlines, 2px technical
  corners, corner reticle ticks on every panel, a micro-grid behind the boot
  console and empty states only, glass (`blur(10px)`) on the palette, modal and
  toasts, geometric sans headings with tabular mono numerics, 150ms
  cubic-bezier transitions, a beacon only on verified open feed dots, and a full
  `prefers-reduced-motion: reduce` opt-out. Canvas colours follow the same
  system (`#00e676`, `#ff3b5c`, cyan EMA21, amber stale).
- **Boot HUD.** The console is a real readiness HUD: `DATABASE`,
  `INSTRUMENT_REGISTRY`, `MARKET_INGESTION`, `HISTORICAL_STORAGE`,
  `RISK_GATE` (policy id + `18.50 USDT`), `PAPER_ENGINE`, `LIVE_EXECUTION`
  (`DISABLED`), `INTELLIGENCE_NETWORK`, `QUANTITATIVE_ENGINE`,
  `CHARTING_ENGINE`, each with a READY/DEGRADED/OFFLINE/DISABLED badge and a
  four-segment signal glyph, plus a real `n/10 READY` progress track. Every
  state still comes from the same readiness checks; no timer or checkmark is
  canned.
- **Phone.** At ≤700px the workspace stacks, the brand/env rows wrap, the stat
  strip and tab strips scroll sideways instead of squeezing, two-column cells
  become one column, and the page no longer pans horizontally.
- **Verified** by two read-only inspections; the first found four defects (stat
  tile overlap, OHLC under the price axis, clipped boot block, `FIXTURE` badge on
  live data), all fixed. The second confirmed the cyan `LIVE_READONLY` badge, the
  readable stat tiles, the wrapping boot card and `REYBOT v1.0`, with no uncaught
  error. Still unconfirmed: the timeframe strip highlight and the in-canvas OHLC
  in a repainting window (the preview stayed static). No screenshots could be
  stored in `docs/evidence/reybot_ui/` and `scripts/verify_slice.sh` still needs
  a shell.
