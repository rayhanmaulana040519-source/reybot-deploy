#!/usr/bin/env bash
# AXON — Wave A–F slice gate. Run from anywhere; exits 0 only when the whole
# slice holds. This script needs Node and a shell: the FreeMilk preview build
# runs `npm run build` itself, and this gate re-runs it with the state checks.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== AXON Wave A–F verify =="

echo "-- 1/7 parse + deterministic smoke (npm run build)"
npm run build

echo "-- 2/7 policy document is committed and parseable"
node -e '
const fs = require("fs");
const p = JSON.parse(fs.readFileSync("config/risk_policy_micro.json", "utf8"));
if (p.policy_id !== "axon-micro-300k-idr-v1") throw new Error("wrong policy_id");
if (p.live_execution_enabled !== false || p.mode !== "PAPER_ONLY") throw new Error("live execution must stay disabled");
'

echo "-- 3/7 ledger is valid JSON and on Wave F with every Wave F task"
node -e '
const fs = require("fs");
const s = JSON.parse(fs.readFileSync("docs/AXON_STATE.json", "utf8"));
if (s.current_wave !== "F") throw new Error("wave ledger is not on F");
for (const w of ["wave_a", "wave_b", "wave_c", "wave_d", "wave_e", "wave_f"]) {
  if (!s[w]) throw new Error("ledger wave missing: " + w);
}
for (const k of Object.keys(s.wave_f)) if (!s.wave_f[k].status) throw new Error("wave F task missing status: " + k);
if (s.active_risk_policy !== "axon-micro-300k-idr-v1") throw new Error("ledger policy mismatch");
'

echo "-- 4/7 agent rules are present"
test -f AGENTS.md
test -f CLAUDE.md
grep -q "docs/AXON_STATE.json" AGENTS.md
grep -q "config/risk_policy_micro.json" AGENTS.md

echo "-- 5/7 Wave B–F modules are present"
for f in js/intel/liquidity.js js/intel/liquidations.js js/intel/flow.js js/intel/derivatives.js \
         js/intel/xven.js js/intel/options.js js/intel/wallets.js js/intel/radar.js \
         js/intel/capital.js js/intel/fundamentals.js js/intel/pit.js js/intel/memory.js \
         js/intel/regime.js js/intel/oracle.js js/intel/alpha.js js/intel/orchestrator.js \
         js/intel/gemini_router.js js/intel/scheduler.js \
         js/research/registry.js js/research/sandbox.js js/research/backtest.js js/research/fixture.js \
         js/trade/risk.js js/trade/paper.js \
         js/ui/waveb.js js/ui/wavec.js js/ui/waved.js js/ui/wavee.js js/ui/wavef.js; do
  test -f "$f"
done
node -e '
const fs = require("fs");
const s = JSON.parse(fs.readFileSync("docs/AXON_STATE.json", "utf8"));
for (const k of ["F1_independent_risk_gate", "F2_paper_ledger_and_reconciliation",
  "F3_agent_orchestrator", "F4_alpha_opportunity_engine", "F5_wave_f_ui_and_gate",
  "F6_gemini_model_router"]) {
  if (!s.wave_f[k]) throw new Error("wave F task missing: " + k);
}
const m = JSON.parse(fs.readFileSync("config/regime_strategy_matrix.json", "utf8"));
if (m.policy_id !== "axon-micro-300k-idr-v1") throw new Error("regime matrix policy mismatch");
const policy = fs.readFileSync("js/trade/policy.js", "utf8");
if (policy.indexOf("live: false") < 0) throw new Error("the paper policy must hard-lock live execution");
'

echo "-- 6/7 Gemini free-tier router: document, header-only key and .env hygiene"
node -e '
const fs = require("fs");
const r = JSON.parse(fs.readFileSync("config/model_router_gemini_free.json", "utf8"));
if (r.router_policy_id !== "reybot-gemini-4key-flash-lite-v1") throw new Error("wrong router_policy_id");
if (r.enforce_free_tier_only !== true) throw new Error("the router must stay on the free tier");
if (String(r.budget.monthly_usd) !== "0.00" || String(r.budget.per_call_usd) !== "0.00") {
  throw new Error("the free-tier budget must stay at 0.00");
}
const pool = r.providers.filter((p) => p.tier === 1)[0];
const keys = pool.api_key_envs.join(",");
if (keys !== "GEMINI_API_KEY_1,GEMINI_API_KEY_2,GEMINI_API_KEY_3,GEMINI_API_KEY_4") {
  throw new Error("the four key slots must stay registered");
}
if (pool.auth.header !== "x-goog-api-key" || pool.auth.query_parameter !== null) {
  throw new Error("the key must travel in the x-goog-api-key header only");
}
if (pool.model_env !== "GEMINI_MODEL_LITE" || pool.default_model !== "gemini-3.5-flash-lite") {
  throw new Error("the flash-lite model binding moved");
}
const roles = pool.roles.map((x) => x.id).join(",");
if (roles !== "NewsAnalyst,MarketScout,OpportunitySynthesizer") throw new Error("the model roles moved");
if (Number(pool.roles[2].min_net_edge_bps) !== 45) throw new Error("synthesis must need 45.0 bp net edge");
if (r.deterministic_only_roles.length !== 11) throw new Error("eleven roles must stay deterministic only");
const local = r.providers.filter((p) => p.id === "deterministic_local")[0];
if (!local || local.always_available !== true || String(local.token_cost) !== "0") {
  throw new Error("the deterministic fallback must stay available and free");
}
const p = JSON.parse(fs.readFileSync("config/risk_policy_micro.json", "utf8"));
if (String(p.account.initial_equity) !== "18.50" || p.mode !== "PAPER_ONLY") {
  throw new Error("the micro risk policy must stay untouched");
}
'
grep -q "x-goog-api-key" js/intel/gemini_router.js
grep -q "generativelanguage.googleapis.com" js/intel/gemini_router.js
if grep -n "?key=\|&key=" js/intel/gemini_router.js; then
  echo "THE GEMINI KEY MUST NEVER TRAVEL IN A URL QUERY" >&2
  exit 1
fi
grep -Fqx '.env' .gitignore
grep -Fqx '.env.*' .gitignore
grep -Fqx '!.env.example' .gitignore
test -f .env.example
grep -q "GEMINI_API_KEY_1" .env.example
if [ -f .env ] && git ls-files --error-unmatch .env >/dev/null 2>&1; then
  echo "THE SECRETS FILE IS TRACKED BY GIT" >&2
  exit 1
fi
test -f server/index.mjs
test -f Dockerfile
test -f .dockerignore
grep -q "x-goog-api-key" server/index.mjs
grep -Fqx '.env' .dockerignore
if grep -n "?key=\|&key=" server/index.mjs; then
  echo "THE GEMINI KEY MUST NEVER TRAVEL IN A URL QUERY" >&2
  exit 1
fi
test -f server/runtime.mjs
test -f server/telegram.mjs
grep -q "api.kraken.com" server/runtime.mjs
grep -q "KRAKEN_PAIRS" server/runtime.mjs
grep -q "candlesFromSeries" server/runtime.mjs
grep -q "/model" server/telegram.mjs
grep -q "GEMINI_KEYS_EMPTY" server/telegram.mjs

echo "-- 7/7 portability guard: no raw Date.now in the governed layers"
if grep -R "Date\.now()" js/data js/trade js/api js/chart/engine.js | grep -v "contracts.js"; then
  echo "RAW CLOCK CALL IN A GOVERNED LAYER" >&2
  exit 1
fi

echo "WAVE A–F SLICE VERIFIED"
