# Wave F evidence

No screenshots are stored here: the inspector's pictures stay in the chat and
cannot be written as project files, and `scripts/verify_slice.sh` needs a shell
this environment does not provide.

What ran: `publish_preview` — 51 modules parsed and every deterministic
assertion passed, including the Wave F cases:

* a 5.50 USDT BTCUSDT `PAPER_ONLY` intent passes the risk gate; a duplicate
  `client_order_id`, a 6.50 notional, a spoofed `LIVE` mode, a second position,
  a 9 bp spread, a 30 bp net edge and a missing/stale book each reject with
  their own reason code;
* an approved intent fills against displayed depth with a fee, the double-entry
  ledger keeps two entries, exposure is positive, and a filled order reconciles
  and closes;
* a job is queued, a leased job with a heartbeat survives a drain, a 5000-token
  charge trips `BUDGET_PAUSED`, optional synthesis is then refused while
  `RISK_REVIEWER` is still accepted;
* a paper-eligible candidate is ranked (rank index 63) with
  `scorer_version alpha-ranker.v1` and `weights_version alpha-weights.v1`; an
  expired signal is rejected with `SIGNAL_TTL_EXPIRED`; a signalled instrument
  honours its cooldown and an un-signalled one does not start in cooldown;
* the routing document carries four `GEMINI_API_KEY_n` slots, the three model
  roles (`NewsAnalyst`, `MarketScout`, `OpportunitySynthesizer` with its 45.0 bp
  net-edge floor) and eleven `DETERMINISTIC_ONLY` roles; a free-tier opt-out, a
  key in a query parameter and a lowered synthesis floor are refused;
* an HTTP 401 marks `SLOT_1 INVALID` and the next call succeeds on `SLOT_2`; the
  key travels only in the `x-goog-api-key` header and never in a URL query; an
  HTTP 429 with `Retry-After: 120` cools the router, answers from
  `deterministic_local` after exactly one request and recovers at 120 s; empty
  keys report `GEMINI_KEYS_EMPTY` with no request at all; the router status
  carries no key value;
* when Binance and Bybit answer `451`/`403` for the server's host, real Kraken
  `Ticker` bid/ask and `OHLC?interval=5` rows still fill the three policy
  pairs, an invalid row is dropped rather than filled in, every row keeps its
  venue, and `REYBOT · DEGRADED` is sent only when no venue delivers a row;
  `/status` shows `GEMINI n/4 KEY(S) · m CALLS` and `DATA KRAKEN · FALLBACK
  VENUE IN USE`, and `/model` with no key answers `GEMINI_KEYS_EMPTY` and sends
  no request.

What did not run: no browser E2E automation, no screenshots saved into this
folder, and no live order path exists. Read-only inspection evidence:

* RISK rendered: `POLICY axon-micro-300k-idr-v1`, `ORDER BAND $5.10 – $6.00`,
  `KILL CLEAR`, `LOCK OPEN`, `TRADES TODAY 0`, `COOLDOWN NONE`,
  `SPREAD / SLIP / EDGE 8bp / 5bp / 45bp`, all 22 reason codes and
  `LAST DECISION NONE EVALUATED`.
* EXEC rendered: `PAPER LEDGER $18.50`, `EXPOSURE $0.000`, `MODE PAPER_ONLY`,
  `LIVE LOCKED`, empty OPEN POSITIONS / ORDERS / DOUBLE-ENTRY LEDGER sections
  and `RECONCILED ON RESTART 0 ORDER(S)`.
* AGENT rendered: `CIRCUIT CLOSED`, `QUEUE 0`, `DEAD LETTER 0`,
  `TOKENS TODAY 0`, `USD TODAY $0.00`, `PAUSED REASON —`, 14 roles listed
  `IDLE` with `RUNS 0 · TOKENS 0 · $0.0000`, the scoped tools line
  `ALPHA 4 · AGENT 3 · RISK 2 · EXEC 1` and the model-router line.
* ALPHA rendered its notice, `NO CANDIDATE RIGHT NOW — NO SYNTHETIC
  OPPORTUNITY` and `NO REJECTION IN THE LAST EVALUATION`.
* The ⌘K palette listed 21 routes with no `COMING IN WAVE B–F` badge, and
  ALPHA, AGENT, EXEC and RISK all ran from it.

Defects found and fixed: the gate rejected a compliant intent because the policy
carried no `live` flag (now `live: false`); the alpha engine read a missing
cooldown as `0` and so rejected every instrument (now a cooldown-membership
test); a candidate reported the weights version as its scorer version (now both
versions are carried); the status bar's `EQUITY $18.37` and `AGENTS 9/9` were
labelled against the $18.50 policy ledger and the 14 roles (`POLICY LEDGER`,
`AUTONOMOUS BROKER BOOK`, `TWO SEPARATE PAPER BOOKS`, `ROLES n/14`,
`TWO NETWORKS`).

Not verified: there is no phone layout (the 19-tab strip and the two-column cells
run past a phone viewport and the page scrolls horizontally), the status bar's
`EQUITY $18.37` is still unlabelled as the broker book, no Escape/arrow-key path
was exercised in the palette, and the new router label was not read on screen: the
status bar and the AGENT panel take it from the router's own `label()`, but no
inspection opened the page after this slice. No key was entered here, so
`GEMINI_KEYS_EMPTY` is what that label would say. `ERR 32` in an earlier
inspected session was a public-feed fetch failure (`coingecko · Fetch is aborted`),
not a script error.

Re-inspection after the label fixes (43 modules, republished) confirmed all of
them, with no uncaught error and no blank panel: `AGENTS 8/9` beside
`ROLES 0/14`, EXEC's `POLICY LEDGER $18.50`, `AUTONOMOUS BROKER BOOK $18.37 ·
3 TRADE(S)`, `TWO SEPARATE PAPER BOOKS … NOT YET UNIFIED`, AGENT's `TWO
NETWORKS …`, `CIRCUIT CLOSED` and `QUEUE 0`.
