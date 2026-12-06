# AXON Implementation Plan — Wave A

## Scope and working rules
This is the Wave A ledger for the AXON institutional terminal. Scope is frozen
to A1–A7: repository/agent rules and engineering docs, shared contracts and the
injectable clock, SSRF egress guard, canonical instrument registry, validated
ingestion/storage/candles, the core workspace with a real loading console, and the
Slice gate. Wave B–F modules are deliberately unbuilt. Work is paper-only; no live
order route, credential, paid provider or server was added. No secrets were read or
written. `AGENTS.md` and `CLAUDE.md` now bind future sessions.

## Repository audit baseline
- Stack: static browser application — native ES modules, HTML, CSS, vanilla
  JavaScript and a canvas chart engine. No server, SQL database, ORM, migration
  tooling, auth, CI workflow, lockfile or runtime dependency exists.
- Build: `npm run build` → `node build/check.mjs`; it parses 16 modules, runs
  deterministic smoke checks, writes `dist/`, and now publishes `config/`,
  `scripts/`, `AGENTS.md` and `CLAUDE.md`.
- Data: Binance spot/futures public streams and REST, Bybit spot streams/REST and
  its instrument catalog, CoinGecko, Binance/Bybit announcements, GDELT,
  DefiLlama and mempool.space. All calls are public GET/wss through the guard.
- Storage: browser localStorage only — versioned paper account v2 (with an archive
  of foreign/legacy books), preferences and drawings. No shared history DB.
- Execution: paper only. `config/risk_policy_micro.json` is validated at boot;
  an invalid or live-enabled document locks new orders. No signer or live route.
- Repository state: branch `main`, no commits, all files untracked, no remotes,
  no pull requests, no visual-pack images and no `docs/evidence/` screenshots.

## Visual pack audit
**Status: missing.** No `01`–`13` reference images or visual-pack files exist in
the workspace. The inspector screenshots attached to the chat are not project files
and could not be saved into `docs/evidence/wave_a/`. No visual claim is made from
them. Wave A therefore uses the existing near-black AXON design system only; the
Wave B–F visual structures remain unbuilt.

## Stack and process topology decisions
1. Keep the static ES-module browser app; no server, database, paid vendor or
   framework is introduced for Wave A.
2. Introduce three cross-cutting contracts: `js/contracts.js` (clock, exact
   decimals, event envelope, adapter capabilities, policy validation, egress
   guard), `js/data/registry.js` (canonical instruments) and
   `js/api/service.js` (typed read APIs with standard meta).
3. Keep provider calls direct from the browser through `assertEgressUrl`, with the
   provider allowlist frozen in `js/contracts.js`.
4. The micro paper policy lives in `config/risk_policy_micro.json` and is
   validated both at boot and in the build gate.

## Ledger
Statuses: **Verified** = the listed test passed; **Implemented** = code exists but
the listed acceptance test is incomplete; **Blocked** = needs a prerequisite.

| Task | Status | Evidence / exit condition | Blockers |
|---|---|---|---|
| A1 audit, `AGENTS.md`/`CLAUDE.md`, docs, policy config | Verified | Files exist; build validates and publishes them; the policy document parses and validates | Visual pack images absent from the workspace |
| A2 shared contracts & injectable clock | Verified | Virtual/system clock, exact decimals, envelope and policy validation tests pass in `build/check.mjs` | — |
| A3 SSRF egress guard | Verified | Allowlist/private/loopback/IP-literal/http tests pass; every fetch and WebSocket goes through it | Live socket not exercised here |
| A4 canonical registry & adapter contracts | Implemented | 14 spot rows, 3 verified chains, duplicate rejected; adapter capabilities tested | 11 rows UNVERIFIED; tick/lot sizes null; no PERP/OPTION adapter |
| A5 ingestion, storage, UTC candles, read APIs | Implemented | Feed/staleness/volume smoke and read-API meta tests pass | No SQL database or migrations (browser localStorage); sequence-gap/resync and exact event store missing; APIs are browser functions |
| A6 core workspace & loading console | Implemented | Console shows READY/DEGRADED/WAIT, risk gate policy, $18.50 book, DISABLED live; palette, SPOT headers and status bar render | Final visual re-inspection of the fixed console/palette/status bar was stopped |
| A7 Slice gate and screenshots | Blocked | `npm run build` passes with A2–A5 checks; `scripts/verify_slice.sh` written | No shell here to run `verify_slice.sh`; `docs/evidence/wave_a/` has no screenshots |

## Dependency order and rollback
1. A1 docs and policy config → 2. A2 contracts/clock → 3. A3 egress guard →
4. A4 registry/adapters → 5. A5 ingestion/storage/read APIs → 6. A6 UI/loader →
7. A7 gate.
No schema or server migration was made. To roll back this slice, restore
`js/app.js`, `js/core.js`, `js/data/sources.js`, `js/intel/external.js`,
`js/trade/engine.js`, `js/ui/panels.js`, `css/terminal.css` and `index.html`;
remove `js/contracts.js`, `js/data/registry.js`, `js/api/service.js`,
`js/ui/palette.js`, `config/`, `scripts/`, `AGENTS.md` and `CLAUDE.md`. Browser
storage is unaffected: the paper account remains version 2 under
`axon.terminal.v1.paper.account`, and any account from another policy stays
archived at `paper.account.archive.v1`.
