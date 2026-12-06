# REYBOT UI rebrand evidence

No screenshots are stored here: the inspector's pictures stay in the chat and
cannot be written as project files, and `scripts/verify_slice.sh` needs a shell
this environment does not provide. The repository also has no formatter, linter,
typecheck or headless browser test framework to run.

`publish_preview` — 43 modules parsed and every deterministic assertion passed
after the UI-only rebrand. No calculation, clock, decimal, API schema, agent
permission or risk threshold changed, and the internal ids stayed as they were
(`docs/AXON_STATE.json`, `axon-micro-300k-idr-v1`, the storage keys,
`window.AXON_API`).

## First inspection (read-only)

* Tab title `REYBOT // NEXT-GEN QUANT INTELLIGENCE HUD`; the boot HUD shows
  `REYBOT`, `SYSTEM DIAGNOSTIC · REAL READINESS`, and real badges for
  DATABASE (READY · BROWSER · VERSIONED), INSTRUMENT_REGISTRY (READY · 3/14
  VERIFIED · 14 SPOT · USDT), MARKET_INGESTION (DEGRADED), HISTORICAL_STORAGE
  (DEGRADED), RISK_GATE (READY · axon-micro-300k-idr-v1 · 18.50 USDT · CONFIG
  DOCUMENT), PAPER_ENGINE (READY · $18.37), LIVE_EXECUTION (Disabled ·
  DISABLED BY POLICY), INTELLIGENCE_NETWORK, QUANTITATIVE_ENGINE and
  CHARTING_ENGINE, plus a `5/10 → 7/10 READY · PAPER · LIVE EXECUTION
  DISABLED` track.
* Top bar `REYBOT` in cyan, `QUANT INTELLIGENCE HUD`, mode badge
  `REYBOT // FIXTURE • PAPER [18.50 USDT]`, palette `REYBOT // CMD`, status bar
  `REYBOT v1.0`, no gold anywhere; cyan focus, emerald READY/up, amber
  DEGRADED/stale, crimson KILL/down.
* The chart painted candles, a cyan EMA21 and a volume histogram; a timeframe
  click moved the head from 1m to 5m 800 BARS. No uncaught JavaScript error.

Defects found and fixed (all in the presentation layer):

1. The market-bar stat strip squeezed its 12 tiles so labels printed over values;
   the tiles are now fixed-width and the strip scrolls sideways.
2. The in-canvas OHLC readout ran under the price axis; it is now clipped to the
   plot area and compact (`O … C … %`) on narrow widths.
3. The boot degraded block was clipped at the right edge; it now wraps inside the
   card.
4. The mode badge stayed `FIXTURE` after live prices arrived; it is now derived
   from feed health and reads `LIVE_READONLY` while a public stream is open.

## Second inspection (after the fixes)

* Mode badge reads `REYBOT // LIVE_READONLY • PAPER [18.50 USDT]` in a cyan
  hairline box with a faint glow, next to `PAIRS LIVE 13/14` and `ERR 1`.
* The stat tiles are readable, one label above one value, in a sideways-scrolling
  strip: `MKT CAP $1.70T` with `Powered by CoinGecko`, `BTC DOM 54.7%`,
  `VOL 24H $116.25B`, `SENTIMENT 100% UP`.
* The boot card wraps its lines inside its 94vw width instead of cutting them,
  and the status bar reads `REYBOT v1.0 … LIVE EXECUTION DISABLED`.
* The phone page no longer pans sideways; the workspace stacks, and the tab
  strips and stat tiles scroll instead of squeezing.
* No uncaught JavaScript error and no blank panel; the only red toast was a feed
  message (`coingecko · Fetch is aborted`).

## Not verified

* The timeframe strip highlight and the in-canvas OHLC could not be re-checked:
  the preview stayed in static mode, the canvas never repainted, and `1m` kept its
  active box in every frame while the head moved to 5m/15m. The source does
  toggle the strip on the `tf` event (`js/ui/panels.js:465-469, 1963-1967`), so
  this is unconfirmed rather than reproduced.
* Palette keyboard navigation (Escape/arrows) and the 150ms transitions were not
  observable in static mode.
* The boot fail-safe's amber block did not appear in these loads because every
  boot completed before its 16 s timer, so only its CSS wrap rule was checked.
