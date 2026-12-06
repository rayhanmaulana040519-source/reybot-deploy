# Wave E evidence

No screenshots are stored here: the inspector's pictures stay in the chat and
cannot be written as project files, and `scripts/verify_slice.sh` needs a shell
this environment does not provide.

What ran: `publish_preview` — 35 modules parsed and every deterministic
assertion passed, including the Wave E cases:

* a registered strategy is frozen; a proposer cannot approve its own strategy;
  promotion advances one stage; independent validation needs independent evidence;
  paper eligibility needs out-of-sample verification; rollback removes a version;
* a sandbox job reports `WORKER`/`IN_PROCESS_BOUNDED` isolation with environment,
  network and write access denied; `tools.fetch` throws `SANDBOX_NETWORK_DENIED`;
  the cooperative CPU budget, wall-clock timeout and dead-letter queue stop a job;
* a signal never fills on the same bar's quote and uses the first quote at or after
  `t + latency`; size stays inside 5.10–6.00 USDT; trades carry fees, funding and
  P&L; a fixture replays bit-identically; purge/embargo gaps are proved and a
  label horizon longer than the gap is reported overlapping; the 1000-path block
  bootstrap fan is ordered and seed-deterministic; an isolated parameter spike is
  flagged;
* the fixture model's holdout Brier/log loss/pinball/coverage are computed from a
  fitted, temperature-calibrated model; probabilities sum to 1 within 1e-6;
  quantiles are ordered; stale, low-coverage and OOD inputs abstain; a ModelCard
  without metrics is rejected.

What did not run: no browser E2E automation, no screenshots saved into this
folder, and no live order path exists. Read-only inspection evidence:

* LAB rendered: fixture banner, strategy registry (`DEMO_RV_REVERSION v1 ·
  PROPOSAL`), sandbox `ISOLATION WORKER` with env/network/write denied, purge 4 /
  embargo 2 folds, the 1000-path block-bootstrap fan, a sensitivity flag,
  baselines (`CASH_NO_TRADE +0.00%`, `BUY_AND_HOLD +0.10%`) and `REPLAY 4 TRADES
  · NET −0.22% · MAX DD +0.22% · FEES $0.018`, plus `RESULT OK · WORKER`.
* ORACLE rendered: fixture banner, model card, holdout Brier/log loss
  `0.7318 / 1.1322`, pinball/ECE `0.00079 / 0.5971`, coverage 50/90
  `50.0% / 87.5%`, `BEAR/NEUTRAL/BULL 14.4/43.7/42.0 %` summing to 1, ordered
  `p10 −0.34% … p90 +0.45%`, bands, the stale-input abstention and the
  quantile fan canvas.
* The inspection found two real defects: the forecast was called with one of three
  required features, and the model was fitted without train-only standardisation.
  Both were fixed and the forecast then rendered. Its metrics remain poor, so it is
  not a validated forecast and cannot be promoted.
* The console showed `ERR 1`, which is the single Bybit TONUSDT subscription
  line, not a script error; no uncaught error appeared.
