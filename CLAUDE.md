# CLAUDE.md — mirrors AGENTS.md

Read `AGENTS.md` in the repository root; it is the single source of the working
agreement for every agent and session. In short:

1. Read `docs/AXON_STATE.json` first after any compaction or resume, and keep it
   current; `verified` only when the acceptance test passed.
2. Use the injectable clock in `js/contracts.js` (never raw `Date.now()` in
   ingestion, aggregation, risk or API metadata).
3. Keep financial quantities as exact fixed-point decimal strings (8 dp).
4. `config/risk_policy_micro.json` is the authoritative micro paper policy:
   `PAPER_ONLY`, `live_execution_enabled: false`, $18.50 equity, $5.10–$6.00
   order notional, one position, one working order, $0.28 risk per trade, $0.92
   daily loss, 15% drawdown, 5,400 s cooldown, three entries per day,
   BTC/ETH/SOL only, spread ≤ 8 bp, slippage ≤ 5 bp, net edge ≥ 45 bp, 180 s
   signal TTL, fail closed on stale data.
5. Every outbound request passes the egress guard; missing or stale data is
   unavailable, never invented.
6. Wave B–F engines ship only what the ledger marks implemented or verified; a
   panel shows an explicit unavailable or empty state, never invented data or a
   dead button. The Wave F risk gate fails closed; no live route exists.
7. Run `npm run build` and, where available, `scripts/verify_slice.sh` before
   calling a slice verified; report exactly what did not run.
8. Preserve the terminal's working features and identity; keep changes inside the
   current wave.
9. REYBOT UI brand rule: user-facing labels are `REYBOT` (title, status bar,
   boot HUD, `REYBOT // CMD` palette, mode badge, panels). Internal paths and
   ids stay `axon-*` (`docs/AXON_STATE.json`, `axon-micro-300k-idr-v1`,
   `localStorage` keys, `window.AXON_API`) so tests and migrations keep
   working. HUD tokens live in `css/terminal.css`; UI work never touches maths,
   the clock, decimals, API schemas or risk thresholds.
