# AXON Data Catalog

## Ground rules
All timestamps are UTC milliseconds unless the provider payload says otherwise. Current code is browser-memory based; it does not persist raw or normalized market history in a database. Values must retain provider/source identity and units. `—`/unavailable is preferable to a guessed value. Floating-point math is used broadly today; exact decimal accounting is not implemented.

## Instruments and coverage
`js/data/sources.js` has a hard-coded 14-symbol universe: BTC, ETH, SOL, BNB, XRP, DOGE, ADA, AVAX, LINK, TON, SUI, ARB, OP and NEAR, each represented by a `...USDT` symbol. This is sufficient to route current provider calls, but is not a canonical instrument registry: no chain+contract identity, listing history, tick/lot sizes, settlement/multiplier or option metadata is present. Spot symbols are used for price feeds; Binance USD-M endpoints reuse symbol strings for derivative observations without a shared typed instrument model. No conversion from USDT/USDC to USD is performed for pair prices.

## Sources currently present

| Source / current endpoint family | Data currently consumed | Transport and time | Quality/limitations |
|---|---|---|---|
| Binance spot | 24h tickers, 1m klines, focused aggregate trades and partial depth-20 snapshots | Spot WebSocket; REST `/api/v3/klines`; event fields `E`/`T` | One focused pair for trades/depth. No stored book history or common event envelope. REST history has a capped recent window; no documented historical pagination in app. |
| Binance USD-M futures public market data | Mark/funding stream, force-order liquidation events, premium index and per-symbol open interest | `fstream` WebSocket; REST `/fapi/v1/premiumIndex` and `/fapi/v1/openInterest`; app polls every 60 s | OI units/contract conversion are not normalized; funding interval/history not stored. Observed liquidation feed only; not a position map or liquidation-cluster model. |
| Bybit V5 spot | Tickers, 1m klines, focused public trades, orderbook depth-50, and the spot instrument catalog (`/v5/market/instruments-info?category=spot`) | Public spot WebSocket; V5 ticker REST poll every 5 s; V5 kline REST; instrument catalog every 300 s | The catalog is authoritative: only `status: Trading` symbols are subscribed, so a delisted pair (TONUSDT, delisted 2026-06-16 and replaced by GRAMUSDT) can never take a subscription batch down. Local book merges snapshots/deltas but no sequence-gap invalidation/resnapshot policy is implemented. Source IDs are kept on quotes/books/trades. |
| CoinGecko global | Market capitalization, global volume, BTC/ETH dominance and active-asset count | REST `/api/v3/global`, polled every 120 s | Global aggregate only; no asset metadata mapping in the terminal. Use is plan/terms dependent; see licensing notes. |
| Kraken (server fallback only) | Real bid/ask for the three policy pairs and their 5-minute OHLC | REST `/0/public/Ticker` and `/0/public/OHLC?interval=5`, polled by the 24/7 runtime every 60 s | Used only when Binance/Bybit answer HTTP 451/403 for the server's host. The rows keep venue `kraken`, the aggressor side stays UNKNOWN, and no row is invented. |
| Binance and Bybit announcements | Recent exchange notices | Public REST through `js/intel/external.js` | Not a licensed general-news corpus; current title classification is deterministic keyword scoring. |
| GDELT DOC | Recent English crypto-related article titles and source URLs | Public REST | Coverage, licensing/redistribution and rate limits need confirmation before redistribution; duplicates are not clustered. |
| DefiLlama | Current chain TVL and stablecoin circulating supply | Public REST | Not wallet-level transfer data; current snapshot not point-in-time historical flow. Terms and attribution review outstanding. |
| mempool.space | BTC recommended fee rates and mempool count/virtual size | Public REST | Bitcoin-only network activity; not ETH gas or token activity. Terms/retention review outstanding. |

No provider key names or credential configuration are present. There is no private account or exchange execution API integration. There are no verified provider contract snapshots/fixtures that establish current external availability from this session.

## In-memory normalized records

| Record | Current fields / source | Validation and retention |
|---|---|---|
| Quote | symbol, price, percent, high/low, base/quote volume, source, event timestamp | Rejects unknown symbols, non-positive prices, invalid/far-future timestamps and older timestamps per source. Latest record per source+symbol in a Map; stale after 20 s. |
| Order book | symbol, bids/asks, source, timestamp, snapshot flag | Positive levels sorted and capped to 20; crossed/empty books rejected. Latest book per source+symbol in memory; stale after 6 s. Bybit sequence-gap recovery is absent. |
| Trade print | symbol, price, quantity, inferred aggressor side, source, timestamp | Validated positive price/size and known side; bounded per-symbol ring of 800, rejects out-of-order timestamp. Provider trade IDs/sequence are currently discarded; deduplication is not guaranteed. |
| Candle | symbol, timeframe, open timestamp, OHLC, base volume, source/state | OHLC/positive-price/nonnegative-volume checks; 1m history seeds the series; higher frames aggregate 1m. Sub-minute bars use real focused trade prints. Gaps are not represented as first-class coverage records. |
| Funding / OI | symbol, rate or OI, timestamp, source | Basic numeric/timestamp validation. Both expire after 90 s: a stale record is flagged with its explicit age, is excluded from live counts and from the FUNDING average, and is labelled in the FLOW panel. No retention history. |
| Liquidation | symbol, long/short side, price, quantity, derived notional, timestamp, source | Derived notional validates price×quantity; bounded list of 400 in memory. No source event ID or deduplication. |
| News item | provider ID, source, type, title, URL, publication timestamp | HTML stripped from title; URLs limited to HTTPS/HTTP patterns. No revision/rights metadata or clustering. Headlines are inserted as text, not HTML. |
| Paper account | policy id, starting equity, balance, positions, orders, trades, audit, equity curve, daily entry count, last loss time, kill switch | Browser localStorage, version 2, `axon.terminal.v1.paper.account`; bounded arrays, no multi-user isolation, server backup or cross-device recovery. An account from another policy or the legacy version-1 $100,000 book is copied to `paper.account.archive.v1`, and a new `axon-micro-300k-idr-v1` book starts at $18.50; Rp300,000 is an approximate reference, not a converted balance. |

## Provenance and health gaps
Current records generally carry `source` and provider timestamp, but not `event_id`, `schema_version`, `received_at`, `available_at`, source sequence, quality, provider version or immutable source-event references. `Feed.health()` reports connection states, aggregate last-event age and error count; `Feed.coverage()` adds per-venue instrument coverage (Bybit catalog state, supported/universe counts for this universe, the venue catalog size and the unsupported symbol list) plus live/stale funding and OI counts. Each distinct source error is written to the system log as an error and produces exactly one `ERR`; a repeat of the same message only refreshes that record's timestamp, so the status-bar count equals the number of ER lines. The current UI labels stale quotes, books and derivatives and keeps exchange identity for several records, but event provenance and queue/sequence coverage remain incomplete.

## Wave A contracts for the records above

- **Clock.** `js/contracts.js` supplies `SystemClock`/`VirtualClock`; ingestion,
  candle buckets and API `as_of` read it. There is no raw `Date.now()` in the
  governed layers.
- **Exact decimals.** Every financial quantity is an exact 8 dp decimal string on
  the wire and in stored state (policy `18.50`, `5.10`, `6.00`, `0.28`, `0.92`);
  a non-string, non-decimal or >8 dp value is rejected by a contract, not rounded.
- **Event envelope.** `makeEnvelope`/`EventEnvelope` adds `event_id`,
  `schema_version`, `event_type`, `source_id`, `venue_id`, `instrument_id`,
  `event_time`, `received_at`, `available_at`, `sequence`, `quality`
  (`VALID|STALE|GAP_SUSPECT|QUARANTINED`), `payload` and `provenance`; it rejects
  an unknown quality, `available_at < event_time` and a non-integer sequence.
- **Canonical instruments.** `js/data/registry.js`: 14 spot rows, unique canonical
  id/symbol, chain identity verified for BTC (bitcoin), ETH (ethereum) and SOL
  (solana); unverified rows carry `chain: null` and `UNVERIFIED`, and a duplicate
  row is rejected. Tick/lot sizes are `null` (unknown) and no PERP/FUTURE/OPTION
  adapter exists in Wave A.
- **Adapter capabilities.** `ADAPTER_CAPABILITIES` declares every required flag per
  adapter kind; a missing flag is refused and a live-capable execution adapter is
  refused outright.
- **Risk policy document.** `config/risk_policy_micro.json` is authoritative and
  validated at boot and in the build; it is `PAPER_ONLY`, `live_execution_enabled
  false`, and any changed limit or live flag rejects the document and locks orders.
- **Read APIs.** `js/api/service.js` returns `data` plus `meta`
  (`as_of`, `source_ids`, `coverage`, `freshness_ms`, `quality`, `mode`,
  `schema_version`, `next_cursor`). They are browser functions, not HTTP routes; a
  missing series returns empty `STALE` data rather than an invented candle.
- **Storage blocker.** There is no SQL database, ORM or migration tooling in this
  repository. Stored state is browser localStorage (paper account v2, preferences,
  drawings), so `raw_events`/`ohlcv_candles`/`source_health` tables and reversible
  migrations do not exist here. This is blocked, not mocked.

## Documentation and licensing review
- Bybit V5 introduction: https://bybit-exchange.github.io/docs/v5/intro — fetched successfully; describes V5 product families and the spot/derivatives/options categories. The application currently uses public spot endpoints, not the full V5 capability surface.
- CoinGecko API documentation: https://docs.coingecko.com/ — fetched; current docs advertise REST, WebSocket and Webhooks. Existing code uses the public REST global endpoint.
- CoinGecko API terms: https://www.coingecko.com/en/api_terms — fetched page identifies a 5 September 2025 version and states plan-dependent scope/rate limits, attribution (“Powered by CoinGecko”), and restrictions around caching/storage and redistribution. AXON must not imply commercial/redistribution rights without confirming the applicable plan/agreement. A linked, 10 px attribution is now wired beside MKT CAP; its browser rendering was not visually inspected.
- Binance official WebSocket-doc URL fetch failed with TLS in this review. Bybit legal-terms URL fetch also failed with TLS. Endpoint correctness, current terms, regional availability and commercial redistribution permissions for those sources remain open. Do not treat a successful public request as a data license.
- Existing GDELT, DefiLlama and mempool.space endpoint/terms review is incomplete. No new data vendor is approved by this catalog.
