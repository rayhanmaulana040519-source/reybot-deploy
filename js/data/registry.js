// AXON — canonical instrument registry. A ticker alone is never an identity:
// each verified row carries its chain (and contract address where one exists),
// quote and settlement currency, instrument/contract type and provider symbol
// mappings. Rows whose chain cannot be confirmed are marked UNVERIFIED instead
// of inventing one. Only spot instruments are ingested today; no options or
// perpetual contracts are subscribed in Wave A.

const row = (symbol, name, sector, chain, verified) => ({
  canonical_id: verified
    ? 'crypto:' + chain + ':' + symbol.replace(/USDT$/, '') + '/USDT'
    : 'unverified:' + symbol,
  symbol,
  name,
  sector,
  base_asset: {
    symbol: symbol.replace(/USDT$/, ''),
    chain: verified ? chain : null,
    contract_address: null
  },
  quote_currency: 'USDT',
  settlement_currency: 'USDT',
  instrument_type: 'SPOT',
  contract_type: 'NA',
  tick_size: null,
  lot_size: null,
  venues: { binance: symbol, bybit: symbol },
  provider_mappings: [
    { venue_id: 'binance', provider_symbol: symbol, venue_instrument_type: 'SPOT' },
    { venue_id: 'bybit', provider_symbol: symbol, venue_instrument_type: 'SPOT' }
  ],
  status: 'TRADING',
  registry_status: verified ? 'VERIFIED' : 'UNVERIFIED'
});

export const INSTRUMENTS = Object.freeze([
  row('BTCUSDT', 'Bitcoin', 'STA', 'bitcoin', true),
  row('ETHUSDT', 'Ethereum', 'L1', 'ethereum', true),
  row('SOLUSDT', 'Solana', 'L1', 'solana', true),
  row('BNBUSDT', 'BNB', 'L1', null, false),
  row('XRPUSDT', 'XRP', 'PAY', null, false),
  row('DOGEUSDT', 'Dogecoin', 'MEM', null, false),
  row('ADAUSDT', 'Cardano', 'L1', null, false),
  row('AVAXUSDT', 'Avalanche', 'L1', null, false),
  row('LINKUSDT', 'Chainlink', 'ORA', null, false),
  row('TONUSDT', 'Toncoin', 'L1', null, false),
  row('SUIUSDT', 'Sui', 'L1', null, false),
  row('ARBUSDT', 'Arbitrum', 'L2', null, false),
  row('OPUSDT', 'Optimism', 'L2', null, false),
  row('NEARUSDT', 'NEAR', 'L1', null, false)
]);

const BY_SYMBOL = new Map(INSTRUMENTS.map((i) => [i.symbol, i]));

export const registryFor = (symbol) => BY_SYMBOL.get(String(symbol || '').toUpperCase()) || null;

export const instrumentLabel = (symbol) => {
  const i = registryFor(symbol);
  if (!i) return String(symbol || '—');
  return i.base_asset.symbol + '/' + i.quote_currency + ' · ' + i.instrument_type;
};

export const registryCoverage = () => ({
  total: INSTRUMENTS.length,
  verified: INSTRUMENTS.filter((i) => i.registry_status === 'VERIFIED').length,
  spot: INSTRUMENTS.filter((i) => i.instrument_type === 'SPOT').length,
  perpetual: INSTRUMENTS.filter((i) => i.instrument_type === 'PERP').length,
  option: INSTRUMENTS.filter((i) => i.instrument_type === 'OPTION').length,
  quotes: Array.from(new Set(INSTRUMENTS.map((i) => i.quote_currency)))
});

/* Reject a registry that merges unrelated same-ticker assets, loses the venue
   mapping or claims a type it cannot route. */
export function assertRegistry(list) {
  const rows = Array.isArray(list) ? list : INSTRUMENTS;
  const ids = new Set();
  const symbols = new Set();
  for (const i of rows) {
    if (!i || !i.canonical_id || !i.symbol) throw new Error('REGISTRY — incomplete instrument');
    if (ids.has(i.canonical_id)) throw new Error('REGISTRY — duplicate canonical_id ' + i.canonical_id);
    if (symbols.has(i.symbol)) throw new Error('REGISTRY — duplicate symbol ' + i.symbol);
    ids.add(i.canonical_id);
    symbols.add(i.symbol);
    if (['SPOT', 'PERP', 'FUTURE', 'OPTION'].indexOf(i.instrument_type) < 0) {
      throw new Error('REGISTRY — unknown instrument_type on ' + i.symbol);
    }
    if (i.registry_status === 'VERIFIED' && (!i.base_asset || !i.base_asset.chain)) {
      throw new Error('REGISTRY — a verified instrument needs a chain identity: ' + i.symbol);
    }
    if (!i.venues || !i.venues.binance) throw new Error('REGISTRY — missing venue mapping on ' + i.symbol);
    if (i.instrument_type !== 'SPOT') throw new Error('REGISTRY — Wave A only routes spot instruments');
  }
  return rows;
}
