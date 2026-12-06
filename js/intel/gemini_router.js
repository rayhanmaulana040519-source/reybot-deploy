// AXON — Gemini free-tier model router. A page served by this repo's own server
// holds the key in that server's environment and asks its same-origin proxy
// (`api/gemini/status`, `api/gemini/generate`); a host that serves the
// repository root is read for `.env` (GEMINI_API_KEY_1..4), the model from
// GEMINI_MODEL_LITE and the routing document from REYBOT_MODEL_ROUTER_CONFIG.
// A key travels in the `x-goog-api-key` header only, never in a URL query, and
// never in a log line. A slot that answers 400/401/403 is marked INVALID and the
// next slot takes over; 429/503 honours Retry-After and falls back to the
// deterministic provider instead of retrying. A model summary is context, never
// a trade and never a risk decision, so the risk gate stays independent.

import { bus, nowMs, log } from '../core.js';
import { assertEgressUrl } from '../contracts.js';

export const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_ROUTER_CONFIG = 'config/model_router_gemini_free.json';
export const DETERMINISTIC_PROVIDER = 'deterministic_local';

export const SLOT_ENV_NAMES = Object.freeze([
  'GEMINI_API_KEY_1', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4'
]);

export const ROUTER_LABEL = Object.freeze({
  ready: 'GEMINI_LITE_READY',
  cooldown: 'GEMINI_COOLDOWN -> DETERMINISTIC',
  empty: 'GEMINI_KEYS_EMPTY'
});

/* ------------------------------------------------------------- .env parse */

export function parseDotEnv(text) {
  const out = {};
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] === '#') continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = trimmed.slice(eq + 1).trim();
    const first = value[0];
    if ((first === '"' || first === "'") && value[value.length - 1] === first) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function normaliseRole(role) {
  return String(role || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/* ---------------------------------------------------- routing document */

export function validateRouterPolicy(raw) {
  const fail = (why) => { throw new Error('MODEL ROUTER DOCUMENT — ' + why); };
  if (!raw || typeof raw !== 'object') fail('a routing document is required');
  if (raw.router_policy_id !== 'reybot-gemini-4key-flash-lite-v1') fail('wrong router_policy_id');
  if (raw.enforce_free_tier_only !== true) fail('enforce_free_tier_only must be true');
  if (raw.mode !== 'FREE_TIER') fail('mode must be FREE_TIER');
  const budget = raw.budget || {};
  if (budget.enforced !== true) fail('the budget must be enforced');
  if (String(budget.monthly_usd) !== '0.00' || String(budget.per_call_usd) !== '0.00') {
    fail('a free-tier budget must stay at 0.00');
  }
  const providers = Array.isArray(raw.providers) ? raw.providers : fail('providers must be an array');
  const pool = providers.filter((p) => p && p.tier === 1)[0];
  if (!pool) fail('a tier 1 provider is required');
  if (pool.id !== 'gemini_flash_lite_pool') fail('the tier 1 provider must be gemini_flash_lite_pool');
  if (pool.base_url !== 'https://generativelanguage.googleapis.com/v1beta') fail('unexpected base_url');
  if ((pool.auth || {}).header !== 'x-goog-api-key') fail('the key must travel in the x-goog-api-key header');
  if ((pool.auth || {}).query_parameter !== null) fail('a key in a query parameter must be refused');
  const envs = Array.isArray(pool.api_key_envs) ? pool.api_key_envs : fail('api_key_envs must be an array');
  if (envs.length !== 4 || envs[0] !== SLOT_ENV_NAMES[0] || envs[3] !== SLOT_ENV_NAMES[3]) {
    fail('api_key_envs must list GEMINI_API_KEY_1..4');
  }
  if (pool.model_env !== 'GEMINI_MODEL_LITE') fail('the model must come from GEMINI_MODEL_LITE');
  if (pool.default_model !== DEFAULT_MODEL) fail('the default model must be ' + DEFAULT_MODEL);
  const failover = Array.isArray(pool.failover_status_codes) ? pool.failover_status_codes : [];
  const cooldown = Array.isArray(pool.cooldown_status_codes) ? pool.cooldown_status_codes : [];
  for (const code of [400, 401, 403]) if (failover.indexOf(code) < 0) fail('failover must cover HTTP ' + code);
  for (const code of [429, 503]) if (cooldown.indexOf(code) < 0) fail('cooldown must cover HTTP ' + code);
  const roles = Array.isArray(pool.roles) ? pool.roles : fail('the tier 1 provider must declare its roles');
  const wanted = ['NewsAnalyst', 'MarketScout', 'OpportunitySynthesizer'];
  for (const id of wanted) {
    if (!roles.some((r) => r && r.id === id)) fail('the tier 1 provider must declare the role ' + id);
  }
  const synth = roles.filter((r) => r && r.id === 'OpportunitySynthesizer')[0] || {};
  if (Number(synth.min_net_edge_bps) !== 45) fail('OpportunitySynthesizer must require 45.0 bp net edge');
  const local = providers.filter((p) => p && p.id === DETERMINISTIC_PROVIDER)[0];
  if (!local) fail('a ' + DETERMINISTIC_PROVIDER + ' fallback provider is required');
  if (local.tier !== 2 || local.always_available !== true || String(local.token_cost) !== '0') {
    fail('the fallback must be tier 2, always available and free');
  }
  const only = Array.isArray(raw.deterministic_only_roles) ? raw.deterministic_only_roles : [];
  if (only.length !== 11) fail('eleven roles must stay DETERMINISTIC_ONLY');
  const taken = roles.map((r) => normaliseRole(r && r.id));
  for (const id of only) {
    if (taken.indexOf(normaliseRole(id)) >= 0) fail('a deterministic-only role must not be routed to a model: ' + id);
  }
  return {
    ok: true,
    routerPolicyId: String(raw.router_policy_id),
    tier1: String(pool.id),
    deterministic: String(local.id),
    model: String(pool.default_model),
    modelEnv: String(pool.model_env),
    apiKeyEnvs: envs.slice(),
    roles: roles.map((r) => String(r && r.id)),
    deterministicOnlyRoles: only.slice(),
    failoverStatusCodes: failover.slice(),
    cooldownStatusCodes: cooldown.slice(),
    timeoutMs: Number((raw.request || {}).timeout_ms) || 0,
    defaultCooldownSeconds: Number((raw.request || {}).default_cooldown_seconds) || 0,
    maxOutputTokens: Number((raw.request || {}).default_max_output_tokens) || 0
  };
}

function completionText(data) {
  const candidates = data && Array.isArray(data.candidates) ? data.candidates : [];
  if (!candidates.length) return '';
  const parts = candidates[0] && candidates[0].content && Array.isArray(candidates[0].content.parts)
    ? candidates[0].content.parts : [];
  let out = '';
  for (const part of parts) if (part && typeof part.text === 'string') out += part.text;
  return out.replace(/\s+/g, ' ').trim().slice(0, 1200);
}

/* ------------------------------------------------------------- router */

export class GeminiRouter {
  constructor(opts) {
    const o = opts || {};
    this.fetchImpl = typeof o.fetch === 'function' ? o.fetch
      : (typeof fetch === 'function' ? (url, init) => fetch(url, init) : null);
    this.clock = o.clock || null;
    this.timeoutMs = Number(o.timeoutMs) || 12000;
    this.defaultCooldownMs = Number(o.defaultCooldownMs) || 60000;
    this.maxOutputTokens = Number(o.maxOutputTokens) || 800;
    this.policy = null;
    this.providerList = [];
    this.routerPolicyId = '';
    this.tier1Id = 'gemini_flash_lite_pool';
    this.fallbackId = DETERMINISTIC_PROVIDER;
    this.model = DEFAULT_MODEL;
    this.baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
    this.authHeader = 'x-goog-api-key';
    this.failoverCodes = [400, 401, 403];
    this.cooldownCodes = [429, 503];
    this.configPath = DEFAULT_ROUTER_CONFIG;
    this.envSource = 'not loaded';
    this.roleIds = [];
    /* when the page is served by this repo's own server, the key stays in that
       server's environment and the browser asks its proxy instead: `serverMode`
       keeps the request away from a key the browser does not have */
    this.serverMode = false;
    this.serverStatus = null;
    this.serverSlotRef = null;
    this.proxyPath = 'api/gemini/generate';
    this.proxyStatusPath = 'api/gemini/status';
    this.slots = SLOT_ENV_NAMES.map((env, i) => ({
      id: 'SLOT_' + (i + 1), env, key: '', state: 'EMPTY',
      cooldownUntil: 0, calls: 0, failures: 0
    }));
    this.cursor = 0;
    this.cooldownUntil = 0;
    this.state = 'UNINITIALIZED';
    this.lastError = '';
    this.calls = 0;
    this.failovers = 0;
    this.fallbacks = 0;
  }

  now() { return this.clock ? this.clock.nowMs() : nowMs(); }

  rootUrl(path) {
    const clean = String(path || '').replace(/^\/+/, '');
    return new URL('../../' + clean, import.meta.url);
  }

  async fetchText(path, timeoutMs) {
    if (!this.fetchImpl) throw new Error('NO FETCH IMPLEMENTATION');
    const url = this.rootUrl(path).toString();
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.timeoutMs;
    let timer = null;
    if (ctl) timer = setTimeout(() => { try { ctl.abort(); } catch (e) { /* ignore */ } }, ms);
    try {
      const res = await this.fetchImpl(url, {
        cache: 'no-store', signal: ctl ? ctl.signal : undefined
      });
      if (!res || !res.ok) throw new Error('HTTP ' + (res && res.status));
      return await res.text();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* operator-provided values for a host that does not serve dotfiles */
  injectedEnv() {
    const out = {};
    const holder = typeof window !== 'undefined' ? window.AXON_ENV : null;
    if (holder && typeof holder === 'object') {
      for (const key of Object.keys(holder)) out[key] = String(holder[key]);
    }
    return out;
  }

  /* a same-origin `/api/gemini/status` is this app's own server: when it holds a
     key the browser never needs one, and that server does the failover itself.
     A static host answers the path with a page, which simply leaves it off. */
  async detectProxy() {
    this.serverMode = false;
    this.serverStatus = null;
    this.serverSlotRef = null;
    let status = null;
    try {
      status = JSON.parse(await this.fetchText(this.proxyStatusPath, Math.min(this.timeoutMs, 3000)));
    } catch (e) {
      status = null;
    }
    if (!status || typeof status !== 'object') return false;
    const keys = Number(status.keys_present) || 0;
    this.serverStatus = status;
    this.serverMode = keys > 0;
    if (!this.serverMode) return false;
    this.serverSlotRef = {
      id: 'SERVER', env: 'SERVER_ENV', key: 'server', state: 'READY',
      cooldownUntil: 0, calls: 0, failures: 0
    };
    this.refreshState();
    return true;
  }

  /* never throws: no readable `.env` simply means the deterministic provider */
  async boot(opts) {
    const o = opts || {};
    let env = {};
    const sources = [];
    try {
      env = parseDotEnv(await this.fetchText('.env', Math.min(this.timeoutMs, 3000)));
      sources.push('.env');
    } catch (e) {
      this.envSource = 'dotenv unavailable (' + String((e && e.message) || e) + ')';
      sources.push(this.envSource);
    }
    const injected = this.injectedEnv();
    if (Object.keys(injected).length) sources.push('window.AXON_ENV');
    env = Object.assign({}, env, injected, o.env || {});
    this.configPath = String(env.REYBOT_MODEL_ROUTER_CONFIG || '').trim() || DEFAULT_ROUTER_CONFIG;
    let policy = null;
    try {
      policy = JSON.parse(await this.fetchText(this.configPath, Math.min(this.timeoutMs, 3000)));
    } catch (e) {
      this.lastError = 'ROUTER DOCUMENT — ' + String((e && e.message) || e);
      policy = null;
    }
    this.configure(env, policy);
    if (await this.detectProxy()) sources.push('server proxy');
    const st = this.status();
    this.envSource = sources.join(' + ') + ' + ' + this.configPath;
    st.env_source = this.envSource;
    log(st.state === 'READY' ? 'ok' : 'wa',
      'MODEL ROUTER ' + st.label + ' · ' + st.model + ' · ' +
      st.keys_present + '/' + st.slots.length + ' KEY(S) · ' + this.configPath);
    bus.emit('modelrouter', this.status());
    return this.status();
  }

  configure(env, policy) {
    const e = env || {};
    this.policy = policy && typeof policy === 'object' ? policy : null;
    const valid = this.policy ? (() => {
      try { return validateRouterPolicy(this.policy); } catch (err) {
        this.lastError = String((err && err.message) || err);
        return null;
      }
    })() : null;
    this.providerList = this.policy && Array.isArray(this.policy.providers) ? this.policy.providers : [];
    this.routerPolicyId = valid ? valid.routerPolicyId : '';
    const pool = this.providerList.filter((p) => p && p.tier === 1)[0] || null;
    this.tier1Id = pool ? String(pool.id) : 'gemini_flash_lite_pool';
    this.fallbackId = valid ? valid.deterministic : DETERMINISTIC_PROVIDER;
    this.baseUrl = String((pool && pool.base_url) || this.baseUrl).replace(/\/+$/, '');
    this.authHeader = String((pool && pool.auth && pool.auth.header) || 'x-goog-api-key');
    this.failoverCodes = pool && Array.isArray(pool.failover_status_codes)
      ? pool.failover_status_codes.slice() : this.failoverCodes;
    this.cooldownCodes = pool && Array.isArray(pool.cooldown_status_codes)
      ? pool.cooldown_status_codes.slice() : this.cooldownCodes;
    this.roleIds = valid ? valid.roles : [];
    this.timeoutMs = valid && valid.timeoutMs ? valid.timeoutMs : this.timeoutMs;
    this.maxOutputTokens = valid && valid.maxOutputTokens ? valid.maxOutputTokens : this.maxOutputTokens;
    this.defaultCooldownMs = valid && valid.defaultCooldownSeconds
      ? valid.defaultCooldownSeconds * 1000 : this.defaultCooldownMs;
    const modelEnv = String((pool && pool.model_env) || 'GEMINI_MODEL_LITE');
    const model = String(e[modelEnv] || '').trim();
    this.model = model || String((pool && pool.default_model) || DEFAULT_MODEL);
    const envs = pool && Array.isArray(pool.api_key_envs) && pool.api_key_envs.length
      ? pool.api_key_envs.slice() : SLOT_ENV_NAMES.slice();
    this.slots = envs.map((name, i) => {
      const key = String(e[name] || '').trim();
      return {
        id: 'SLOT_' + (i + 1), env: String(name), key,
        state: key ? 'READY' : 'EMPTY', cooldownUntil: 0, calls: 0, failures: 0
      };
    });
    this.cursor = 0;
    this.cooldownUntil = 0;
    this.calls = 0;
    this.failovers = 0;
    this.fallbacks = 0;
    this.lastError = valid ? '' : (this.lastError || 'ROUTER DOCUMENT INVALID');
    this.refreshState();
    return this.status();
  }

  activeSlot() {
    if (this.serverMode) return this.serverSlotRef;
    for (let i = 0; i < this.slots.length; i += 1) {
      const slot = this.slots[(this.cursor + i) % this.slots.length];
      if (slot.state === 'READY' && slot.key) return slot;
    }
    return null;
  }

  refreshState() {
    const now = this.now();
    if (this.cooldownUntil && now >= this.cooldownUntil) this.cooldownUntil = 0;
    if (this.serverMode) {
      const slot = this.serverSlotRef;
      if (!slot || slot.state === 'INVALID') { this.state = 'INVALID'; return this.state; }
      if (slot.state === 'COOLDOWN') {
        if (now >= slot.cooldownUntil) { slot.state = 'READY'; slot.cooldownUntil = 0; }
        else { this.state = 'COOLDOWN'; return this.state; }
      }
      this.state = 'READY';
      return this.state;
    }
    for (const slot of this.slots) {
      if (slot.state === 'COOLDOWN' && now >= slot.cooldownUntil) {
        slot.state = slot.key ? 'READY' : 'EMPTY';
        slot.cooldownUntil = 0;
      }
    }
    if (!this.slots.some((s) => !!s.key)) {
      this.state = 'EMPTY';
      return this.state;
    }
    if (this.cooldownUntil > now || this.slots.some((s) => s.state === 'COOLDOWN')) {
      this.state = 'COOLDOWN';
      return this.state;
    }
    const active = this.activeSlot();
    if (active) {
      this.cursor = this.slots.indexOf(active);
      this.state = 'READY';
    } else {
      this.state = 'INVALID';
    }
    return this.state;
  }

  label() {
    const state = this.refreshState();
    if (state === 'EMPTY') return ROUTER_LABEL.empty;
    if (state === 'READY') {
      const slot = this.activeSlot();
      return ROUTER_LABEL.ready + ' [' + (slot ? slot.id : 'SLOT_1') + ']';
    }
    return ROUTER_LABEL.cooldown;
  }

  /* the server's own key count and slots, still without a value in any of them */
  serverSlotRows() {
    const st = this.serverStatus || {};
    const list = Array.isArray(st.slots) ? st.slots : [];
    return this.slots.map((s, i) => {
      const row = list[i] || {};
      return {
        id: s.id, env: s.env, state: row.has_key ? 'READY' : 'EMPTY',
        has_key: !!row.has_key, cooldown_ms: Number(row.cooldown_ms) || 0
      };
    });
  }

  status() {
    const state = this.refreshState();
    const active = state === 'READY' ? this.activeSlot() : null;
    const serverSt = this.serverStatus || {};
    return {
      label: this.label(),
      state,
      ready: state === 'READY',
      deterministic: state !== 'READY',
      provider: active ? (this.serverMode ? 'server_proxy' : this.tier1Id) : this.fallbackId,
      fallback_provider: this.fallbackId,
      slot: active ? active.id : null,
      cooldown_ms: this.serverMode
        ? Math.max(0, (active && active.cooldownUntil ? active.cooldownUntil : this.cooldownUntil) - this.now())
        : Math.max(0, this.cooldownUntil - this.now()),
      model: this.model,
      router_policy_id: this.routerPolicyId,
      config_path: this.configPath,
      env_source: this.envSource,
      server_proxy: this.serverMode,
      keys_present: this.serverMode ? Number(serverSt.keys_present) || 0
        : this.slots.filter((s) => !!s.key).length,
      slots: this.serverMode ? this.serverSlotRows() : this.slots.map((s) => ({
        id: s.id, env: s.env, state: s.state, has_key: !!s.key,
        cooldown_ms: s.state === 'COOLDOWN' ? Math.max(0, s.cooldownUntil - this.now()) : 0
      })),
      roles: this.roleIds.slice(),
      calls: this.calls,
      failovers: this.failovers,
      fallbacks: this.fallbacks,
      last_error: this.lastError
    };
  }

  /* which provider a role may use; the edge floor gates synthesis */
  route(role, ctx) {
    const want = normaliseRole(role);
    const c = ctx || {};
    for (const provider of this.providerList) {
      if (!provider || !Array.isArray(provider.roles)) continue;
      for (const entry of provider.roles) {
        const item = typeof entry === 'string' ? { id: entry } : (entry || {});
        if (normaliseRole(item.id) !== want) continue;
        const floor = Number(item.min_net_edge_bps);
        if (Number.isFinite(floor)) {
          const edge = Number(c.netEdgeBps);
          if (!Number.isFinite(edge) || edge < floor) {
            return {
              provider: this.fallbackId, role: String(role), allowed: false,
              reason: 'NET_EDGE_BELOW_' + floor.toFixed(1), maxOutputTokens: 0
            };
          }
        }
        if (provider.tier !== 1) {
          return { provider: String(provider.id), role: String(role), allowed: false, reason: 'DETERMINISTIC_ONLY', maxOutputTokens: 0 };
        }
        return {
          provider: String(provider.id), role: String(role), allowed: true, reason: 'TIER_1',
          maxOutputTokens: Number(item.max_output_tokens) || 0
        };
      }
    }
    return { provider: this.fallbackId, role: String(role), allowed: false, reason: 'DETERMINISTIC_ONLY', maxOutputTokens: 0 };
  }

  retryAfterMs(res) {
    const headers = res && res.headers;
    const raw = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null;
    if (!raw) return this.defaultCooldownMs;
    const text = String(raw).trim();
    if (!/^\d+$/.test(text)) return this.defaultCooldownMs;
    const seconds = Number(text);
    if (!Number.isFinite(seconds)) return this.defaultCooldownMs;
    return Math.max(1000, seconds * 1000);
  }

  async request(slot, prompt, opts, route) {
    if (!this.fetchImpl) return { ok: false, kind: 'transport', reason: 'NO FETCH IMPLEMENTATION' };
    const proxy = !!this.serverMode;
    let url;
    try {
      url = proxy
        ? assertEgressUrl(this.rootUrl(this.proxyPath).toString())
        : assertEgressUrl(this.baseUrl + '/models/' + encodeURIComponent(this.model) + ':generateContent');
    } catch (e) {
      return { ok: false, kind: 'transport', reason: String((e && e.message) || e) };
    }
    const o = opts || {};
    const body = { contents: [{ parts: [{ text: String(prompt || '').slice(0, 4000) }] }] };
    const maxTokens = Number(o.maxOutputTokens) || Number(route && route.maxOutputTokens) || this.maxOutputTokens;
    if (Number.isFinite(maxTokens) && maxTokens > 0) {
      body.generationConfig = { maxOutputTokens: Math.round(maxTokens) };
    }
    const headers = { 'content-type': 'application/json' };
    /* the proxy holds the key; the browser never carries one */
    if (!proxy) headers[this.authHeader] = slot.key;
    const payload = proxy ? { model: this.model, body } : body;
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    if (ctl) timer = setTimeout(() => { try { ctl.abort(); } catch (e) { /* ignore */ } }, this.timeoutMs);
    try {
      const res = await this.fetchImpl(url.toString(), {
        method: 'POST', headers, body: JSON.stringify(payload), mode: 'cors',
        signal: ctl ? ctl.signal : undefined
      });
      const httpStatus = Number(res && res.status) || 0;
      if (res && res.ok) {
        const text = completionText(await res.json());
        if (!text) return { ok: false, kind: 'transport', reason: 'EMPTY COMPLETION' };
        return { ok: true, kind: 'ok', text, reason: 'OK' };
      }
      if (this.failoverCodes.indexOf(httpStatus) >= 0) {
        return { ok: false, kind: 'invalid', reason: 'HTTP ' + httpStatus };
      }
      if (this.cooldownCodes.indexOf(httpStatus) >= 0) {
        return { ok: false, kind: 'cooldown', reason: 'HTTP ' + httpStatus, cooldownMs: this.retryAfterMs(res) };
      }
      return { ok: false, kind: 'transport', reason: 'HTTP ' + httpStatus };
    } catch (e) {
      return { ok: false, kind: 'transport', reason: String((e && e.message) || e) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  fallback(role, reason) {
    this.fallbacks += 1;
    this.lastError = String(reason || '');
    const out = {
      ok: false,
      provider: this.fallbackId,
      model: 'deterministic',
      slot: null,
      status: this.label(),
      reason: String(reason || ''),
      text: '',
      fallback: true,
      deterministic: true,
      role: String(role || '')
    };
    bus.emit('modelrouter', this.status());
    return out;
  }

  /* one completion for one optional role; never throws, never retries a slot */
  async generate(role, prompt, opts) {
    const o = opts || {};
    const route = this.route(role, o);
    if (!route.allowed) return this.fallback(role, route.reason);
    const state = this.refreshState();
    if (state !== 'READY') {
      return this.fallback(role, state === 'EMPTY' ? ROUTER_LABEL.empty : 'GEMINI_UNAVAILABLE');
    }
    const pool = this.serverMode ? [this.serverSlotRef] : this.slots;
    const start = this.serverMode ? 0 : this.cursor;
    let last = '';
    for (let step = 0; step < pool.length; step += 1) {
      const index = (start + step) % pool.length;
      const slot = pool[index];
      if (slot.state !== 'READY' || !slot.key) continue;
      const res = await this.request(slot, prompt, o, route);
      last = res.reason;
      if (res.ok) {
        if (!this.serverMode) this.cursor = index;
        slot.calls += 1;
        this.calls += 1;
        this.lastError = '';
        const out = {
          ok: true, text: res.text, provider: route.provider, model: this.model,
          slot: slot.id, status: this.label(), reason: 'OK',
          fallback: false, deterministic: false, role: String(role || '')
        };
        bus.emit('modelrouter', this.status());
        return out;
      }
      if (res.kind === 'invalid') {
        slot.state = 'INVALID';
        slot.failures += 1;
        this.failovers += 1;
        log('wa', 'MODEL ROUTER ' + slot.id + ' INVALID — ' + res.reason);
        continue;
      }
      if (res.kind === 'cooldown') {
        slot.state = 'COOLDOWN';
        slot.cooldownUntil = this.now() + res.cooldownMs;
        slot.failures += 1;
        this.cooldownUntil = slot.cooldownUntil;
        if (!this.serverMode) this.cursor = index;
        log('wa', 'MODEL ROUTER ' + slot.id + ' COOLDOWN ' +
          Math.round(res.cooldownMs / 1000) + 's — ' + res.reason);
        return this.fallback(role, 'GEMINI_COOLDOWN');
      }
      return this.fallback(role, res.reason);
    }
    this.refreshState();
    return this.fallback(role, last ? 'ALL_SLOTS_INVALID — ' + last : 'ALL_SLOTS_INVALID');
  }
}

let singleton = null;

export function geminiRouter() {
  if (!singleton) singleton = new GeminiRouter({});
  return singleton;
}

export async function bootGeminiRouter(opts) {
  const router = geminiRouter();
  try {
    return await router.boot(opts || {});
  } catch (err) {
    log('er', 'MODEL ROUTER BOOT FAILED: ' + ((err && err.message) || err));
    return router.status();
  }
}
