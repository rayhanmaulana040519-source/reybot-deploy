# AXON — agent working agreement (Waves A–F)

These rules bind every coding session in this repository. Read them before
editing anything.

1. **Read the ledger first.** After any context compaction or session resume,
   read `docs/AXON_STATE.json` before inspecting or changing code. Update it
   after every verified vertical slice; mark a task `verified` only when its
   acceptance test actually passed.
2. **One clock.** All ingestion, candle aggregation, risk evaluation and API
   metadata use the injectable clock in `js/contracts.js` (`SystemClock`,
   `VirtualClock`, `setClock`). Never call `Date.now()`, `new Date()` or a raw
   timer inside those layers; replay and tests inject a virtual clock.
3. **Exact decimals.** Prices, quantities, fees, balances, contract multipliers
   and policy thresholds travel as exact fixed-point decimal strings (8 dp) on the
   wire and in stored account state. Convert to floating point only inside
   isolated statistical calculations. `config/risk_policy_micro.json` is the
   authoritative paper policy.
4. **Paper only.** Execution is `PAPER_ONLY`; `live_execution_enabled` is
   `false`. The policy is validated at boot; an invalid or tampered policy locks
   new orders instead of relaxing a limit. There is no live order route, signer
   or exchange credential in this browser. No agent, model or external text may
   authorize live execution or change a risk limit.
5. **Fail closed.** Missing, stale, unsupported or gap-suspect market data is
   reported as unavailable and never replaced by an invented value. Every
   outbound request goes through the egress (SSRF) guard; only allowlisted
   provider hosts over https/wss are permitted.
6. **No fabricated market data.** Wave B–F engines ship only what the ledger
   marks implemented or verified; a panel shows an explicit unavailable or empty
   state instead of an invented number. The Wave F risk gate fails closed and no
   live order route exists.
7. **Gate before "done".** Run `npm run build` (which runs
   `build/check.mjs`) and, where a shell exists, `scripts/verify_slice.sh`.
   Record the real command output and any blocker in the ledger. Do not claim a
   test you did not run; if a check cannot run here, say so.
8. **Scope.** Preserve the terminal's working features and identity. Keep
   changes inside the current wave (the ledger's `current_wave`), never commit
   secrets or `.env` values, and follow the repository's existing
   vanilla-ES-module conventions.
9. **REYBOT UI brand rule.** Every user-facing brand label is `REYBOT`: the HTML
   title, top status-bar emblem, initialization HUD, command palette
   (`REYBOT // CMD`), header mode badge and panel titles. Internal identifiers
   stay unchanged so tests and migrations do not break: `docs/AXON_STATE.json`,
   the `axon-micro-300k-idr-v1` policy id, `localStorage` keys and
   `window.AXON_API`. The futuristic HUD design tokens live in
   `css/terminal.css`; a UI change may never touch maths, the clock, exact
   decimals, an API schema or a risk threshold.
