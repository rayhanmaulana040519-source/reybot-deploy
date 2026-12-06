# AXON Acceptance Matrix

## Evidence rules
A passing syntax/build smoke is not a live provider integration, a UI E2E result, a licensing decision or a profitability result. A feature is **Verified** only for the exact test listed and only after it passes. Current suite is `build/check.mjs`; it parses 44 modules and runs deterministic smoke assertions. No unit/E2E framework, screenshots or provider credentials were found. The latest `publish_preview` succeeded: the build verified module parsing, feed/risk/account smoke cases, legacy preference migration, Bybit instrument-catalog filtering, derivative staleness, source-error logging, every Wave B–E engine case and every Wave F case (risk gate, paper ledger, orchestrator budget, opportunity ranker), and copied the required AXON documents plus the handover into `dist/`. The rendered page was inspected read-only in the Wave B–F panels; it was not re-inspected after the Wave F label fixes.

## Fifteen intelligence systems

| # | System | Existing implementation | Status | Next acceptance gate |
|---|---|---|---|---|
| 01 | LIQ order-book heatmap | Current focused depth-20/50 snapshots and a basic live depth/imbalance panel; no historical heatmap, replay, sequence-safe aggregate or tile renderer | Partial; heatmap acceptance not verified | Known snapshot/delta replay, gap invalidation/resync, venue isolation, stale exclusion, bucket reconciliation and pan/zoom test |
| 02 | Liquidation intelligence | Binance public force-order events and notional sum; no separate estimated clusters | Partial; only observed-event smoke verified | Deduplicate provider IDs, hand-reconciled event totals, observed/estimated schema/UI separation and point-in-time tests |
| 03 | FLOW footprint/tape | Focused trades, inferred aggressor side, basic CVD/depth metrics | Partial; core feed validation smoke verified | Hand-calculated buy/sell/delta/CVD/POC fixtures, unknown-side and dedup tests, benchmark |
| 04 | WHALE wallets | DefiLlama chain TVL/stablecoin snapshots and BTC mempool; no wallet/entity transfer feed | Blocked for wallet analytics | Authorized licensed chain provider; reorg, bridge, labels, unknown cost-basis and provenance tests |
| 05 | DERIV | Current Binance funding and OI observations, now with explicit 90 s expiry and a stale label in FLOW | Partial; staleness verified in build smoke | Linear/inverse unit, interval normalization and incompatible-ratio tests |
| 06 | OPT | No option feed, chain or IV/Greece engine | Blocked | Licensed option source plus IV/Greek numerical fixtures and stale/sparse-surface tests |
| 07 | RADAR | Exchange announcements + GDELT titles, deterministic keyword classification | Partial; provider result not smoke-tested here | Duplicate/revision/ambiguous-ticker and prompt-injection tests; terms/redistribution audit |
| 08 | CAP | Current stablecoin supply snapshot, no decomposition of actual capital flows | Partial/unverified | Bridge conservation, price-change-vs-flow and taxonomy reconciliation fixtures |
| 09 | MEM historical memory | No point-in-time event store or comparable-event distribution | Blocked | Availability-time replay, deterministic neighbors, small-sample and leakage tests |
| 10 | REGIME | Existing deterministic heuristics/agent observations, no validated causal classifier | Partial/unverified | Future-feature leakage test, baseline comparison, missing-input abstention and walk-forward report |
| 11 | XVEN cross-venue | Binance/Bybit spot quotes, comparison panel and a Bybit instrument-coverage status item | Partial; catalog filtering verified by fixture and provider probe | Execution-cost fixture, venue fee/unit normalization and no-guaranteed-profit UI check |
| 12 | FUND/CAL fundamentals and calendar | No asset dossier or catalyst calendar | Blocked | Primary-source citations, revision history/timezone tests, unknown-value handling |
| 13 | LAB quantitative research | Simple EMA/RSI/ATR klines backtest and portfolio metrics | Partial; engine smoke only | Same-bar/leakage/cost/funding/fill tests, reproducibility, holdout and independent metric verification |
| 14 | ORACLE forecasts | No trained/calibrated forecast model or forecast UI | Blocked | Baseline, calibration, interval coverage, probability sum, stale/OOD abstention and leakage tests |
| 15 | ALPHA opportunity queue | Deterministic scanner and agent aggregation; not a structured evidence-ranked queue | Partial; rank/cooldown/TTL/version smoke verified in Wave F | Fixed-input ranking, missing-data rejection, expiry/dedup, conflict display and cost/risk traceability on real snapshots |

## Platform, security and execution gates

| Acceptance area | Current evidence | Status |
|---|---|---|
| Build/parser | `publish_preview` succeeded after this slice; `build/check.mjs` parses 44 ESM modules and passed every smoke check, including the injected clock, exact decimals, event envelope, adapter capabilities, policy document, SSRF guard, registry, read APIs, the Wave B–E engines, the Wave F gate, ledger, budget, ranker and the Gemini router | Verified for this build; a re-inspection confirmed the Wave F labels |
| Paper policy | Smoke checks cover the $18.50 start, $5.10–$6.00 notional band, allowlist, spread/slippage/net-edge/TTL gates, one-position and one-working-order caps, cooldown, daily entry cap, daily-loss and drawdown veto, fail-closed staleness and account archiving; the policy now carries an explicit `live: false` | Verified by deterministic smoke assertions only |
| Fail-closed risk gate | Smoke checks reject a duplicate `client_order_id`, a 6.50 notional, a spoofed `LIVE` mode, a second position, a 9 bp spread, a 30 bp net edge and a missing/stale book, each with its own reason code; the gate accepts only a policy that is `PAPER` with `live === false` | Verified by deterministic smoke assertions only; no UI submits to it |
| Paper ledger and reconciliation | Smoke checks fill an approved intent against displayed depth with a fee, keep a two-entry double-entry ledger, value exposure and reconcile/close a filled order; the lifecycle table refuses an illegal transition | Verified by deterministic smoke assertions only; a separate book from the autonomous broker |
| Agent budget breaker | Smoke checks queue a job, keep a leased job with a heartbeat through a drain, trip `BUDGET_PAUSED` on a 5000-token charge, refuse optional synthesis and still accept `RISK_REVIEWER` | Verified by deterministic smoke assertions only; every role is `IDLE` in the UI |
| Opportunity ranker | Smoke checks rank a paper-eligible candidate (rank index 63) with both versions, reject an expired signal with `SIGNAL_TTL_EXPIRED`, honour a cooldown and leave an un-signalled instrument free of cooldown | Verified by deterministic smoke assertions only; the panel is an explicit empty state |
| Feed validation | Smoke checks reject invalid quotes, crossed books and invalid trades; Binance/Bybit source identity retained; a delisted Bybit spot symbol is excluded from subscriptions | Verified by smoke assertions and a provider probe; live socket batch isolation unobserved |
| Paper risk | Smoke checks cover the full micro policy: auto target, $5.10–$6.00 notional band, $0.28 risk/trade, allowlist, spread/slippage/net-edge/TTL gates, one-position and one-working-order caps, 90-minute cooldown, three entries/day, $0.92 daily-loss and 15% drawdown veto, stale valuation and close-quote safety | Verified by deterministic smoke assertions only |
| Account persistence | Current localStorage restore is covered by a deterministic smoke assertion, and an account from another policy is archived before a fresh $18.50 book starts | Verified for same browser storage only; no server or multi-account guarantee |
| Provider live connectivity | Bybit V5 instruments-info was queried successfully from the browser; TLS still prevented retrieval of Binance docs and Bybit legal terms | Partly verified for read-only public GETs; socket connectivity unobserved |
| Data licensing | CoinGecko terms read; no redistribution/commercial rights confirmed for current provider set | Blocked pending intended deployment/use and provider review; `axon-micro-300k-idr-v1` is paper-only and makes no live-trading claim |
| Security | Public browser-only calls; no secrets found; no auth/server/private account surface exists | Basic surface observed; threat-model tests and XSS/authorization review incomplete |
| UI accessibility/navigation | Alt shortcuts and collapsible/resizable panels exist; HANDOVER is reachable by Alt+7; provider attribution and the HUD controls have a cyan `:focus-visible` outline; the order ticket scrolls clear of its sticky footer; at ≤700px the workspace stacks, the tab strips and stat tiles scroll sideways, two-column cells become one column and the page no longer pans sideways | Partial; phone layout added and inspected (tab strips/stat tiles still need a sideways swipe), reduced motion is honoured in CSS but not observed and there is no keyboard E2E |
| REYBOT HUD brand and theme | Read-only inspection: title `REYBOT // NEXT-GEN QUANT INTELLIGENCE HUD`, boot HUD badges `READY`/`DEGRADED`/`WAIT`/`Disabled` for the ten diagnostic steps with a real `n/10 READY` track, `REYBOT // LIVE_READONLY • PAPER [18.50 USDT]` mode badge, `REYBOT // CMD` palette and `REYBOT v1.0` status bar; cyan accents, emerald deltas, amber stale, crimson KILL and no gold | Verified by inspection; the in-canvas OHLC and the timeframe strip highlight were not re-confirmed in a repainting window, and no screenshots could be stored |
| Paper policy UI | Read-only inspection: status bar `EQUITY $18.37` and `POLICY axon-micro-300k-idr-v1`; PORTFOLIO shows `POLICY MICRO-300K`, `$0.28` risk per trade, `MAX $0.92` daily loss, `0 / 3` trades today and `CLEAR` cooldown; the ticket offers BTC/USDT, ETH/USDT and SOL/USDT only | Verified by manual inspection only; no submitted order |
| Visual benchmark | No visual pack assets or screenshots found in repository | Blocked on pack access; no screenshot evidence |
| Live execution | No credential path or live-order route; `PaperBroker` hard-codes paper mode | Disabled by construction; no live order placed |

## Required test matrix for the next gates

| Test family | Required fixture or procedure | Current result |
|---|---|---|
| Malformed, duplicate, out-of-order feed data | Invalid quote/book/trade assertions exist; source IDs and trade-ID dedup are not fully tested | Partial existing smoke only |
| Book sequence gap and resync | Bybit snapshot/delta fixture with sequence jump and recovery | Not implemented/not tested |
| Time bucket and missing data | UTC boundaries, incomplete candles, no-trade vs feed-gap behavior | Not implemented/not tested |
| Decimal/inverse contract conversion | Exact quantity, multiplier, quote and settlement fixtures | Not implemented/not tested |
| Chain reorg/bridge accounting | Provisional event rollback and no-double-count fixture | No chain event adapter |
| News revision/adversarial content | Revision ordering, ambiguous token names, hostile instruction text | Not tested |
| Point-in-time leakage | Future news/outcome injection must fail evaluation | No point-in-time store |
| Forecast calibration | Holdout Brier/log-loss, interval coverage and abstention | No forecast model |
| Paper order idempotency/restart | Duplicate intent, partial fill, monotonic lifecycle and reconciliation | **Verified in the build for the Wave F ledger; the Wave A broker remains a separate book** |
| Risk and mode isolation | Kill switch, stale quote, max loss/exposure, no live route | **Verified in the build for the Wave F gate and the Wave A engine; no UI submits to the Wave F gate** |
| Load and long-session memory | Representative live feed and bounded-buffer measurement | Not measured |
| Workspace, chart, keyboard | Persist layout/zoom/drawings; resize and shortcut accessibility | Partial code exists; automated E2E absent |

## Wave A acceptance gate (A1–A7)

| Task | Acceptance test | Result |
|---|---|---|
| A1 audit, agent rules, docs, policy config | `AGENTS.md`/`CLAUDE.md` exist and bind the session; `config/risk_policy_micro.json` parses and publishes; ledger is valid JSON with A1–A7 | Verified in the build |
| A2 clock, decimals, envelope, adapters, policy validation | Virtual clock drives `nowMs`/`as_of` and advances; float/9-dp text rejected; envelope field/quality/time/sequence rejects; live-enabled, widened, cheaper and non-fail-closed policies rejected | Verified in the build |
| A3 SSRF egress guard | Allowlisted https/wss pass; loopback, link-local, RFC1918, plain http and unknown hosts are blocked | Verified in the build |
| A4 canonical registry and adapters | 14 spot rows, 3 verified chains, duplicate rejected, adapters must declare every flag | Verified in the build; 11 rows UNVERIFIED (no invented chain), tick/lot `null`, no perp/option adapter |
| A5 ingestion, candles, read APIs | Malformed/duplicate/out-of-order rejection, source identity, 1m volume deltas, UTC buckets, staleness | Partial: aggregator/candle smoke passes; `FEED_GAP` vs `NO_TRADE`, sequence-gap/resync and an exact event store are not implemented; no SQL DB or migrations (browser localStorage); APIs are browser functions and their meta is tested |
| A6 workspace and loading console | Real per-step readiness, risk-gate policy, `$18.50` paper book, DISABLED live, SPOT headers, palette, status bar | **Verified** by read-only inspection: console/MODE line, status bar wrap, scrolling ticket verdict, ⌘K palette and backdrop close all confirmed after the six defects were fixed |
| A7 Slice gate and screenshots | `npm run verify`, saved screenshots | **Blocked**: `scripts/verify_slice.sh` needs a shell (none here); no screenshot files could be written, though the build passed and the inspector's images were reviewed in-chat |

## Wave F acceptance gate (F1–F5)

| Task | Acceptance test | Result |
|---|---|---|
| F1 independent risk gate | Every limit vetoes with its reason code and a non-paper or non-`live:false` policy is refused | **Verified in the build**; no UI submits to it, so `LAST DECISION` reads `NONE EVALUATED` |
| F2 paper ledger and reconciliation | Approved intent fills on displayed depth with a fee, two-entry ledger, positive exposure, reconcile and close | **Verified in the build**; a separate book from the autonomous broker ($18.50 vs $18.37), now labelled |
| F3 orchestrator and budget breaker | Lease + heartbeat survives a drain, 5000-token charge trips `BUDGET_PAUSED`, optional synthesis refused while risk review continues | **Verified in the build**; every role is `IDLE` in the UI |
| F4 opportunity ranker | Rank a paper-eligible candidate with both versions, expire a signal, honour a cooldown, no cooldown without a signal | **Verified in the build**; the ALPHA panel is an explicit empty state |
| F5 Wave F UI and gate | 44 modules parse, four tabs and palette routes render without an uncaught error | **Verified for rendering; blocked:** no phone layout (19-tab strip and two-column cells overflow), no shell for `verify_slice.sh`, no screenshots |
| F6 Gemini free-tier router | Four key slots fail over on 400/401/403, 429/503 cools to the deterministic provider after one request, empty keys send nothing and the key never travels in a query | **Verified in the build:** the document, the header-only key, the slot failover, the Retry-After cooldown and the deterministic fallback pass; **blocked:** no real key or request, and the label was not read on screen |

## Current release decision
Continue research and paper mode only. Do not claim the current backtest is profitable or representative of the agent ensemble. Do not promote any intelligence module beyond its listed evidence. Wave F is a governed paper layer whose gate and ledger are exercised by the build and inspection only: no live route, no UI submission path and no profitability claim.

Latest Wave F slice added `js/trade/risk.js`, `js/trade/paper.js`, `js/intel/orchestrator.js`, `js/intel/alpha.js`, `js/ui/wavef.js` and `docs/evidence/wave_f/README.md`, and changed `js/trade/policy.js` (explicit `live: false`), `index.html` (ALPHA/AGENT/EXEC/RISK tabs), `js/ui/panels.js` (Wave F mounting, `ROLES n/14` counter, two tooltips), `build/check.mjs` (Wave F smoke plus ranker-version and cooldown assertions), `scripts/verify_slice.sh` (Wave A–F gate), `docs/AXON_STATE.json` (Wave F ledger), the engineering report, this matrix and `README.md`. `publish_preview` passed with 43 modules. The build found and fixed three defects (a policy without a `live` flag, an absent cooldown read as a running cooldown, the weights version reported as the scorer version); the inspection found two more (two unlabelled paper books, two agent networks that looked like one) which are now labelled; a re-inspection confirmed `ROLES 0/14` beside `AGENTS 8/9`, `POLICY LEDGER $18.50`, `AUTONOMOUS BROKER BOOK $18.37 · 3 TRADE(S)`, `TWO SEPARATE PAPER BOOKS` and `TWO NETWORKS` with no uncaught error. The top blocker is the missing phone layout: at 390 pt the desktop grid is scaled to about 1,414–1,464 px, so the market bar, tab strip and status bar are cut and the page pans horizontally.

Latest slice (F6) added `js/intel/gemini_router.js` and `config/model_router_gemini_free.json`, and changed `js/app.js` (the boot reads `.env` and the routing document), `js/intel/agents.js` (one optional model note for the news agent), `js/api/service.js` (`model_router` in the health response), `js/ui/panels.js` and `js/ui/wavef.js` (the router's own label), `js/contracts.js` (the Gemini host on the egress allowlist), `build/check.mjs` (router smoke cases), `scripts/verify_slice.sh` (a 7-step gate adding the router document, the header-only key and `.env` hygiene), `docs/AXON_STATE.json`, this matrix, `README.md` and the Wave F evidence. `publish_preview` passed with 44 modules. The four key slots are read at boot; with every slot empty the terminal reports `GEMINI_KEYS_EMPTY` and the deterministic provider answers, which is what the preview does because `dist/` never receives `.env`. No key was entered here and no real Gemini request was made.
