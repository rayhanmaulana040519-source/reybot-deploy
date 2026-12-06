# Wave B evidence

No screenshots are stored here. The inspector's images stay in the chat; this
session could not write them as project files, and `scripts/verify_slice.sh` needs
a shell that this environment does not provide.

What ran:

* `publish_preview` — 22 modules parsed; all deterministic smoke tests passed,
  including contracts, book state, liquidity, liquidations, flow, derivatives,
  xven, the egress guard, the policy document and a pure 10,000-snapshot ingest
  benchmark. No canvas frame was rendered or measured.
* Read-only review of the code and state; no live Bybit sequence stream, MMR
  schedule, fee feed, FX feed or funding interval was available.

The LIQ/FLOW/DERIV/XVEN panels are text fallbacks, not canvas views. Do not
present this file as proof of a rendered heatmap, footprint or browser E2E.
