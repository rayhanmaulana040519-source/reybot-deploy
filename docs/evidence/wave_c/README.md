# Wave C evidence

No screenshots are stored here. The inspector's images stay in the chat, this
session cannot write them as project files, and `scripts/verify_slice.sh` needs a
shell this environment does not provide.

What ran: `publish_preview` — 25 modules parsed, all deterministic assertions
passed, including the Wave C cases (reorg rollback, bridge dedupe, cost-basis
guard, Black-76 IV round-trip, `IV_UNSOLVABLE`, finite-difference Greeks, quote
rejection, prompt-injection neutralisation, append-only revision, ticker
ambiguity, flow identity, bridge fee conservation, unknown max supply).

What did not run: no browser E2E or console-error check, no headless render, no
screenshot, no live wallet/option/news/flow/fundamentals feed. The WHALE, OPT,
RADAR, CAP and FUND/CAL panels are readiness views that state their missing
feeds; they are not populated intelligence screens.
