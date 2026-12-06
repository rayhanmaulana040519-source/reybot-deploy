# Wave D evidence

No screenshots are stored here: the inspector's pictures stay in the chat and
cannot be written as project files, and `scripts/verify_slice.sh` needs a shell
this environment does not provide.

What ran: `publish_preview` — 28 modules parsed, every deterministic assertion
passed, including the Wave D anti-leakage and causal-invariance cases:

* a contaminated future feature row inserted past the cutoff is excluded by
  `PointInTimeQueryGuard`, and an explicit future record throws
  `LOOKAHEAD_LEAKAGE_VIOLATION`;
* a feature reader cannot read outcomes; a scaler's parameters are invariant to
  later data and its centre comes only from the fit window;
* a future episode never appears among neighbours, and ranking is reproducible;
* `n < 15` raises `SMALL_SAMPLE_WARNING`, overlapping windows give `N_eff < n`
  and `OVERLAPPING_WINDOW_CAVEAT`;
* the forward-only HMM filtered posterior at bar 39 is bit-identical after 100
  further observations are appended;
* hysteresis suppresses a weak flip, a strong signal after the dwell switches, and
  missing inputs degrade to `UNKNOWN`;
* BOCPD raises its change probability after a synthetic shift.

What did not run: no browser E2E or console-error check, no headless render, no
screenshot, no populated episode store, no labelled regime train window, and no
chart regime shading layer.
