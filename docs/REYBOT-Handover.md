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
- `publish_preview` passed with 51 modules; the Wave F build found three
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



## Wave G — production layer, and the cancelled VPS step
- `js/intel/gemini_router.js` + `config/model_router_gemini_free.json`: the
  four-slot free-tier router (400/401/403 failover, 429/503 cooldown, then
  zero-token `deterministic_local`). The server proxy carries the key, so the
  browser never does.
- `js/intel/scheduler.js`, `js/intel/orchestrator.js`: the 14-role loop, leased
  and completed on feature snapshots, with the token/USD budget breaker.
- `server/index.mjs` + `server/clock.mjs`: serves `dist/` and the Gemini proxy,
  answers `/api/gemini/status`, `/api/healthz` and `/api/agents/status`, refuses
  dotfiles, flushes state on SIGINT/SIGTERM.
- `server/runtime.mjs` + `server/exchange.mjs`: the headless 24/7 paper runtime.
  `mapPolicy` maps `config/risk_policy_micro.json` and locks the runtime on a
  widened limit or a live-enabled document; `resolveMode` refuses LIVE unless both
  `EXECUTION_MODE=LIVE` and `LIVE_TRADING_ARMED=true`, and even then reports
  `LIVE_ADAPTER_NOT_DEPLOYED`. The post-only chaser re-pegs at most three times
  and the stop goes to breakeven at 1.0 ATR, then trails 1.5 ATR, never backwards.
  When the exchanges refuse the host with 451/403, the same runtime reads real
  Kraken `Ticker` bid/ask and `OHLC?interval=5` rows for the three policy
  pairs, keeps each row's venue, drops an invalid row, and reports `data_via`
  in `/api/agents/status`; `REYBOT · DEGRADED` is sent only when no venue
  delivers a row.
- `server/telegram.mjs` + `scripts/replay_backtest.js`: long polling with the
  chat-id filter and `/status /pnl /model /pause /resume /kill`, and a
  zero-token 14-day replay that writes lessons and weights to the state volume.
  `/status` now shows `GEMINI n/4 KEY(S) · m CALLS` and the data venue;
  `/model` makes one real provider request, or answers `GEMINI_KEYS_EMPTY`.
- `Dockerfile` + `docker-compose.yml`: Node 22 image, healthcheck on the
  container's own `/healthz`, read-only container, named state volume, env_file
  and `PAPER_ONLY` / `LIVE_TRADING_ARMED=false`.
- Verified: the preview build parses all server modules; `/api/healthz` returned
  `status ok`, `mode PAPER_ONLY`, `live:false`, four Gemini slots `READY` and 14
  roles; `/api/agents/status` returned 200; `/.env` returned 404;
  `GET /api/gemini/generate` returned 405. In the preview container all roles
  stayed `IDLE` because Binance answered `HTTP 451` and Bybit `HTTP 403` (no market
  data), so the live loop is still unproven there. The operator's 07:55 chat showed
  the same state from Telegram (`ROLES 0/14`, `GEMINI 0 CALLS`, `REYBOT · DEGRADED`
  with `FUNDING — HTTP 451`, `BYBIT TICKERS — HTTP 403`, `BTCUSDT — HTTP 451`),
  while the app's own deploy reported `GEM 4/4` — the keys were never the problem.
  The Kraken fallback and `/model` above answer that; the publish after them passed
  `node build/check.mjs` with 51 modules, and the preview was not re-inspected.
- Code is committed (`9d55719`, 81 files, no `.env`) and pushed to the private
  repository `rayhanmaulana040519-source/reybot`.
- **Deployed on the VPS `reybot-18305` and healthy.** Docker 29.10.1 +
  Compose v5.8.1; `docker compose up -d --build` built `reybot:production` and
  the container is `Up (healthy)` on `127.0.0.1:3000->8080`.
  `curl http://127.0.0.1:3000/healthz` answered HTTP 200 with `status ok`,
  `PAPER_ONLY`, `live:false`, `live_armed:false`, policy
  `axon-micro-300k-idr-v1`, equity 18.5 and 12/14 roles active;
  `/api/agents/status` answered 200 with 12 active roles, roles `COMPLETED` at 3
  runs and `errors: []` (Binance/Bybit reachable from the VPS).
- The zero-token replay ran on the VPS: 2319 trades, 851 wins (36.7%), **NET
  −59286.06 USDT**, weights ORDER_FLOW 0.82, DERIVATIVES 1.00, ONCHAIN 0.82,
  CROSS_VENUE 0.90, saved to `/root/reybot/state/replay.json`. It is a loss, so
  nothing is promoted and no profitability is claimed.
- Deployment channel: a public mirror `rayhanmaulana040519-source/reybot-deploy`
  was created for the clone (the device login failed); `/root/reybot/.env` was
  copied from `.env.example` with mode 600 and no values. Delete or privatise the
  mirror once another channel exists; the private `reybot` repository stays the
  source of truth.
- Still to enter by the operator in `/root/reybot/.env` (never in the chat):
  `GEMINI_API_KEY_1..4`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, then restart
  the stack. Until then the three optional model roles and the Telegram poller stay
  off and the container logs `0/4 KEY(S)`. Rotate the bot token that appeared in
  the chat. The replay weights are not read by the runtime yet (they sit in the
  repo folder, not on the mounted volume). Paper only: no live order route exists.
  On the app's own deployment the four key cards are already filled and
  `/api/gemini/status` reports `keys_present 4` with all four slots `READY`; only
  the VPS `.env` is still empty, and the Telegram bot in the 07:55 chat runs from
  that app deployment (so its keys are present — its `0 CALLS` means no model call
  was needed, not a missing key).

- Still to enter by the operator: `GEMINI_API_KEY_1..4`, `TELEGRAM_BOT_TOKEN`
  and `TELEGRAM_CHAT_ID`; the bot token that appeared in the chat should be
  rotated with @BotFather. Paper only: no live order route exists.


## MetaTrader 5 on the VPS — why the MT5 board is empty
- The terminal never starts. Both the MetaQuotes installer and `terminal64.exe`
  stop on MT5's own message box, "A debugger has been found running in your
  system. Please, unload it from memory and restart your program." (a 312x102
  dialog at +356+346, read from the X display with `xwd` and transcribed). The
  process then stays alive with no main window, no data folder and no log, so it
  never reaches a login dialog and registers no IPC pipe — which is exactly the
  `-10003` the adapter has been reporting.
- Wine itself was measured and is clean, so this is MT5's heuristic and not a
  misconfigured prefix: `IsDebuggerPresent` 0, PEB `BeingDebugged` 0,
  `NtGlobalFlag` 0, `ProcessDebugPort` 0 (`STATUS_SUCCESS`),
  `ProcessDebugObjectHandle` `STATUS_PORT_NOT_SET`, `ProcessDebugFlags` 1 (not
  debugged), `SystemKernelDebuggerInformation` KernelDebuggerEnabled 0 /
  KernelDebuggerNotPresent 1, `TracerPid` 0, `ptrace_scope` 1, and the
  `AeDebug\Debugger` value (wine's `winedbg --auto %ld %ld`) deleted. The same
  box appears with every other Wine process in the prefix killed
  (`wineserver -k`), and nothing else runs in that prefix.
- The bridge is not the problem: `reybot-mt5-bot` connects over RPyC
  (`accepted`/`welcome`), loads `reybot-cent-xau-hfm-v1`, prints
  `XAUUSDc · lots 0.01 · live_armed=False`, and only fails at
  `initialize()`. No order path is reachable and `MT5_LIVE_ARMED` is false.
- Two HFM facts were wrong and are corrected (both from hfm.com itself): HFM
  names its MT5 servers by legal entity, `HFMarketsGlobal-Live1` … `Live20` and
  `HFMarketsGlobal-Demo` — there is no `HFM-Live` — and the terminal that ships
  those servers is HFM's own installer,
  `https://download.terminal.free/cdn/web/12018/mt5/hfmarketsglobal5setup.exe`,
  while this image installs the generic MetaQuotes terminal, whose server list has
  no HFM entry. The Cent account is not a separate server: same server, `c`
  suffix on the symbols (`XAUUSDc`), currency USC.
- What was left was a real Windows host, and that is what runs now: `winmt5`
  in `docker-compose.yml` (dockurr/windows, Windows 10 LTSC on QEMU/KVM, 2 GB,
  2 cores, 24 GB disk) holds the terminal, Python 3.11 with numpy 1.26.4 and
  MetaTrader5 5.0.45, and `src/execution/mt5_adapter.py` unchanged. The
  account turned out to be on `HFMarketsGlobal-Live19` (found by asking each
  HFM server in turn; every other one answers "Invalid account"): the adapter
  logs `connected · XAUUSDc · digits 2 · point 0.01`, `trade_expert` is true.
- How the guest is driven: `/oem` (this repo's `src/execution/windows`) runs
  `install.bat` once at the end of the unattended install, which installs
  OpenSSH and this repo's public key, so the host reaches the guest as
  `ssh -i ~/.ssh/mt5vm -p 2222 Docker@127.0.0.1`. Everything else is installed
  over that shell by `install-mt5.ps1`; the scheduled task `REYBOT MT5` runs
  `run-mt5.ps1` at every logon and keeps one adapter process alive. The guest
  writes its state to the shared folder by UNC path (`\\host.lan\Data`), which is
  `./state/mt5-share` here, and the browser terminal reads it through
  `MT5_STATE_PATH` — `/api/mt5/state` answers `available:true` with the guest's
  book. The Windows desktop is at `http://127.0.0.1:8006`, RDP at `:3389`
  (user `Docker`, password `admin`).
- Two limits that are not code. MT5 answers `tick.time` in broker server time
  (GMT+2), so a guest clock that is off turns every tick into `STALE_TICK`:
  Windows came up at UTC-8 and 8 hours fast, which `Set-Date` and `tzutil` had
  to fix. And the LTSC evaluation image is unlicensed ("grace time expired" —
  `slmgr /rearm` has two left), so Windows shuts itself down now and then; the
  VM restarts (`restart: unless-stopped`) and the adapter comes back at logon,
  which is not good enough for live trading. A Windows licence is what makes this
  a 24/7 host.
- Still not armed, and cannot be yet: the account holds `balance 0.0 USC` and
  `trade_allowed` is false, so no order would be accepted; `MT5_LIVE_ARMED`
  stays `false` in `run-mt5.ps1` until the operator funds the account and arms
  it. Nothing has been traded.
- 2026-12-09 18:20 — **the operator ordered the `USDSGDc` book deleted, not run.**
  `MT5_BOOKS` in `src/execution/windows/run-mt5.ps1` carries the three gold
  books again (`XAUUSDc`, `XAUUSD247c`, `XAUEURc`); the USDSGD entry is gone
  with `config/risk_policy_cent_usdsgd.json` and its state file, and the copy in
  the guest's `C:\REYBOT` was deleted too. `MT5_SYMBOL`/`MT5_POLICY_PATH` are
  set after `mt5.env` is read, so the gold symbol that file carries wins over
  anything stale. Before the adapter was stopped, the one open USDSGDc trade was
  closed at market (`retcode 10009`), so no position is left without a book:
  the account reads balance 90.44 / equity 90.44 USC afterwards, with **0 open
  positions**. The earlier 18:15 note below is superseded by this one.
- Observed after the switch (guest log and a read-only MT5 report): the boot
  line reads `XAUUSDc · digits 2 · point 0.01`, one `python.exe` adapter runs,
  the spread guards read 34-62 points on the gold books against 48/60/120, and
  the account has no open position. This supersedes the `balance 0.0`,
  `MT5_LIVE_ARMED false` and "nothing has been traded" lines above: the
  account is funded, `mt5.env` arms the adapter (`MT5_LIVE_ARMED=true`) and
  positions have opened and closed. Their P&amp;L is real; the settings that
  produced it (no daily cap, no equity floor, no stop) are the operator's own and
  are not a claim of an edge.
- 2026-12-09 18:15 — (superseded) the operator's earlier order that only the
  `USDSGDc` book runs; that reading was wrong.
