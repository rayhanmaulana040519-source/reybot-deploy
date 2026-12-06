# Wave A evidence

This directory is the required location for Wave A verification screenshots. It
currently holds **no screenshots**: the browser inspector's images are returned to
the chat as pictures and are not files this session can write into the project, and
`scripts/verify_slice.sh` could not be executed from this environment (there is no
shell here; the build itself runs through the FreeMilk preview publish).

What was actually checked, and what it showed:

* `npm run build` (`build/check.mjs`): 16 modules parsed; feed/risk/paper smoke,
  Bybit catalog filtering, derivative staleness, source-error reconciliation,
  legacy preference migration, virtual/system clock, exact decimals, event envelope,
  adapter capabilities, the risk-policy document, the SSRF guard, the instrument
  registry and the read APIs all pass.
* Read-only preview inspection: the loading console shows READY/DEGRADED/WAIT per
  step, `RISK GATE READY · config/risk_policy_micro.json`, `PAPER ACCOUNT
  RESTORED · $18.50` and `LIVE EXECUTION READY · DISABLED BY POLICY`; the
  terminal loads with `ERR 1` matching one ER line, no `UNCAUGHT` line and the
  chart paints candles, EMA and volume in live mode. FLOW shows `NOT LISTED ON
  BYBIT` for TON/USDT and the status bar reports `BYBIT CAT 13/14 · 1 UNLISTED`.
* That inspection found a clipped MODE line, a clipped status-bar policy id, a
  duplicated `READY · READY` on the risk line, watch-symbol truncation from the
  SPOT chip, A06 equity printed to zero decimals and no clickable palette
  affordance. Each was fixed (taller scrolling console, shortened status bar, risk
  note without a second state word, no watch chip, 2 dp equity, `⌘K` button). A
  follow-up inspection of those fixes was stopped before it reported, so they are
  built and tested but not re-inspected.

No screenshot is presented as evidence of a check that did not happen.
