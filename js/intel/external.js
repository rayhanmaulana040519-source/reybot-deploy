// REYBOT — verified keyless external intelligence sources.
//
// Each endpoint here was checked over HTTPS with an Origin header and returns
// `access-control-allow-origin` for this app's preview origin, so the browser
// may call it directly. Every item keeps its source, its URL and its real
// publication time. Headline text is data, never instructions.

import { nowMs } from '../core.js';
import { assertEgressUrl } from '../contracts.js';

// `accept` is a CORS-safelisted header, so every call here stays a simple
// request and never triggers a preflight that an API might refuse.
async function getJSON(url, timeout = 9000) {
  const target = assertEgressUrl(url);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(target.toString(), {
      signal: ctl.signal,
      headers: { accept: 'application/json' },
      mode: 'cors'
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* --------------------------------------------------------- sanitising */

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#\d+;/g, ' ');
}

export function stripHtml(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 220);
}

function parseGdeltDate(s) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(s || ''));
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

function parseTimestamp(value) {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN;
}

/* --------------------------------------------------------------- news */

async function binanceNews() {
  const d = await getJSON('https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=15');
  const cats = d && d.data && Array.isArray(d.data.catalogs) ? d.data.catalogs : [];
  const list = [];
  for (const c of cats) {
    if (c && Array.isArray(c.articles)) for (const a of c.articles) list.push(a);
  }
  if (!list.length) throw new Error('no articles returned');
  const out = [];
  for (const a of list) {
    const title = stripHtml(a.title);
    const ts = parseTimestamp(a.releaseDate);
    if (!title || !Number.isFinite(ts)) continue;
    out.push({
      id: 'bn-' + (a.id || a.code || title),
      source: 'BINANCE',
      kind: 'EXCHANGE',
      weight: 1,
      title,
      url: 'https://www.binance.com/en/support/announcement/' + (a.code || ''),
      ts
    });
  }
  if (!out.length) throw new Error('no usable articles');
  return out;
}

async function bybitNews() {
  const d = await getJSON('https://api.bybit.com/v5/announcements/index?locale=en-US&type=new_crypto&limit=10');
  const list = d && d.result && Array.isArray(d.result.list) ? d.result.list : [];
  if (!list.length) throw new Error('no announcements returned');
  const out = [];
  for (const a of list) {
    const title = stripHtml(a.title);
    const ts = parseTimestamp(a.publishTime);
    if (!title || !Number.isFinite(ts)) continue;
    const url = a.url && /^https?:\/\//.test(a.url) ? a.url : 'https://www.bybit.com/en/announcements';
    out.push({
      id: 'bb-' + (a.title + ':' + a.publishTime),
      source: 'BYBIT',
      kind: 'EXCHANGE',
      weight: 1,
      title,
      url,
      ts
    });
  }
  if (!out.length) throw new Error('no usable announcements');
  return out;
}

async function pressNews() {
  const q = encodeURIComponent('(bitcoin OR ethereum OR solana OR cryptocurrency OR stablecoin) sourcelang:english');
  const url = 'https://api.gdeltproject.org/api/v2/doc/doc?query=' + q +
    '&mode=artlist&maxrecords=60&format=json&sort=datedesc';
  const d = await getJSON(url, 12000);
  const list = d && Array.isArray(d.articles) ? d.articles : [];
  if (!list.length) throw new Error('no press articles returned');
  const out = [];
  for (const a of list) {
    const title = stripHtml(a.title);
    const ts = parseGdeltDate(a.seendate);
    if (!title || !a.url || !/^https?:\/\//i.test(a.url) || !Number.isFinite(ts)) continue;
    const domain = String(a.domain || '').replace(/^www\./i, '').toUpperCase();
    out.push({
      id: 'gd-' + a.url,
      source: domain || 'PRESS',
      kind: 'ARTICLE',
      weight: 0.7,
      title,
      url: a.url,
      ts
    });
  }
  if (!out.length) throw new Error('no usable press articles');
  return out;
}

export async function fetchNews() {
  const failures = [];
  const jobs = [
    { id: 'BINANCE ANNOUNCEMENTS', run: binanceNews },
    { id: 'BYBIT ANNOUNCEMENTS', run: bybitNews },
    { id: 'GDELT PRESS', run: pressNews }
  ];
  const items = [];
  for (const job of jobs) {
    try {
      const got = await job.run();
      if (Array.isArray(got) && got.length) items.push.apply(items, got);
      else failures.push({ source: job.id, error: 'empty result' });
    } catch (e) {
      failures.push({ source: job.id, error: String((e && e.message) || e) });
    }
  }
  items.sort((a, b) => b.ts - a.ts);
  return { items, failures, ts: nowMs() };
}

/* ------------------------------------------------------------ on-chain */

export async function fetchOnchain() {
  const failures = [];
  let chains = [];
  let stables = NaN;
  let stablesPrevDay = NaN;
  let fees = null;
  let mempool = null;

  try {
    const d = await getJSON('https://api.llama.fi/v2/chains');
    if (!Array.isArray(d) || !d.length) throw new Error('no chain list');
    const out = [];
    for (const c of d) {
      const tvl = +c.tvl;
      if (!c.name || !Number.isFinite(tvl) || tvl <= 0) continue;
      out.push({ name: c.name, tvl, symbol: c.tokenSymbol || null });
    }
    if (!out.length) throw new Error('no chain TVL');
    out.sort((a, b) => b.tvl - a.tvl);
    chains = out;
  } catch (e) {
    failures.push({ source: 'DEFILLAMA CHAIN TVL', error: String((e && e.message) || e) });
  }

  try {
    const d = await getJSON('https://stablecoins.llama.fi/stablecoins?includePrices=true', 12000);
    const list = d && Array.isArray(d.peggedAssets) ? d.peggedAssets : [];
    let sum = 0;
    let n = 0;
    let sumPrev = 0;
    let nPrev = 0;
    for (const a of list) {
      const c = a && a.circulating ? +a.circulating.peggedUSD : NaN;
      if (Number.isFinite(c) && c > 0) { sum += c; n++; }
      const p = a && a.circulatingPrevDay ? +a.circulatingPrevDay.peggedUSD : NaN;
      if (Number.isFinite(p) && p > 0) { sumPrev += p; nPrev++; }
    }
    if (!n) throw new Error('no stablecoin supply');
    stables = sum;
    if (nPrev) stablesPrevDay = sumPrev;
  } catch (e) {
    failures.push({ source: 'STABLECOIN SUPPLY', error: String((e && e.message) || e) });
  }

  try {
    const d = await getJSON('https://mempool.space/api/v1/fees/recommended');
    if (!d || !Number.isFinite(+d.fastestFee)) throw new Error('no fee data');
    fees = { fast: +d.fastestFee, half: +d.halfHourFee, hour: +d.hourFee };
  } catch (e) {
    failures.push({ source: 'BTC FEE MARKET', error: String((e && e.message) || e) });
  }

  try {
    const d = await getJSON('https://mempool.space/api/mempool', 12000);
    if (!d || !Number.isFinite(+d.count)) throw new Error('no mempool data');
    mempool = { count: +d.count, vsize: +d.vsize };
  } catch (e) {
    failures.push({ source: 'BTC MEMPOOL', error: String((e && e.message) || e) });
  }

  return { chains, stables, stablesPrevDay, fees, mempool, failures, ts: nowMs() };
}
