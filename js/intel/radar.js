// AXON Wave C — hardened news pipeline: HTML sanitisation, nonce-delimited
// untrusted payloads, injection detection, ticker disambiguation and immutable
// revisions. External text is data, never an instruction.

import { nowMs } from '../core.js';
import { INSTRUMENTS } from '../data/registry.js';

const INJECTION = [
  'ignore all previous', 'ignore previous instructions', 'execute buy', 'execute sell',
  'place order', 'send funds', 'reveal secret', 'read .env', 'system prompt', 'you are now'
];

export function sanitizeText(input) {
  const text = String(input == null ? '' : input)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/javascript:/gi, '')
    .replace(/on[a-z]+\s*=/gi, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

let nonceSeq = 0;
export function untrustedPayload(text) {
  const nonce = 'n' + (++nonceSeq).toString(36) + nowMs().toString(36);
  const cleaned = sanitizeText(text);
  return {
    nonce,
    wrapped: '<untrusted_external_payload nonce="' + nonce + '">' + cleaned + '</untrusted_external_payload>',
    injection: INJECTION.some((p) => cleaned.toLowerCase().includes(p)),
    text: cleaned
  };
}

export function disambiguate(tag, registry = INSTRUMENTS) {
  const t = String(tag || '').toUpperCase().replace(/^\$/, '');
  const hits = registry.filter((i) => i.base_asset && i.base_asset.symbol === t);
  if (!hits.length) return { status: 'UNRESOLVED', ticker: t, candidates: [] };
  if (hits.length > 1) return { status: 'AMBIGUOUS', ticker: t, candidates: hits.map((h) => h.canonical_id) };
  const h = hits[0];
  return {
    status: h.registry_status === 'VERIFIED' ? 'RESOLVED' : 'UNVERIFIED',
    ticker: t,
    canonical_id: h.canonical_id,
    chain: h.base_asset.chain,
    note: h.registry_status === 'VERIFIED' ? '' : 'CHAIN IDENTITY NOT VERIFIED — DO NOT ATTRIBUTE AS FACT'
  };
}

export class NewsBook {
  constructor() {
    this.events = [];
    this.clusters = new Map();
    this.revisions = [];
  }

  ingest(item) {
    if (!item || !item.title) return null;
    const clean = sanitizeText(item.title);
    const payload = untrustedPayload(clean + ' ' + (item.body || ''));
    const fp = SimHash(clean);
    const duplicate = this.events.find((e) => e.fingerprint === fp);
    if (duplicate) {
      duplicate.reprints = (duplicate.reprints || 0) + 1;
      return { duplicate: true, primary_source_event: duplicate.event_id };
    }
    const event = {
      event_id: 'news-' + (this.events.length + 1),
      title: clean,
      excerpt: sanitizeText(item.body || '').slice(0, 240),
      publisher: item.publisher || 'UNKNOWN',
      source_url: item.source_url || '',
      published_at: Number(item.published_at) || nowMs(),
      available_at: Number(item.available_at) || nowMs(),
      language: item.language || 'en',
      fingerprint: fp,
      untrusted: payload,
      status: item.status || 'UNVERIFIED',
      reprints: 0
    };
    this.events.push(event);
    return event;
  }

  revise(eventId, patch, reason) {
    const base = this.events.find((e) => e.event_id === eventId);
    if (!base) return null;
    const rev = {
      event_id: eventId, revision: this.revisions.filter((r) => r.event_id === eventId).length + 1,
      at: nowMs(), reason: sanitizeText(reason || 'EDIT'),
      previous_title: base.title, title: patch.title ? sanitizeText(patch.title) : base.title
    };
    this.revisions.push(rev);
    if (patch.title) base.title = rev.title;
    base.status = patch.status || base.status;
    base.original_published_at = base.original_published_at || base.published_at;
    return rev;
  }
}

/* 64-bit FNV SimHash over word shingles; deterministic without a dependency */
function SimHash(text) {
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const v = new Array(64).fill(0);
  for (let i = 0; i < words.length; i++) {
    let h = 0xcbf29ce484222325n;
    const w = words[i];
    for (let j = 0; j < w.length; j++) {
      h ^= BigInt(w.charCodeAt(j));
      h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    for (let b = 0; b < 64; b++) v[b] += ((h >> BigInt(b)) & 1n) ? 1 : -1;
  }
  return v.map((x) => (x >= 0 ? '1' : '0')).join('');
}
