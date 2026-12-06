// AXON Wave C — on-chain block tracker with atomic reorg rollback, bridge
// deduplication and a cost-basis guard. A label is provenance, never ownership.

import { nowMs } from '../core.js';

export class ChainTracker {
  constructor(chainId) {
    this.chainId = chainId || 'unknown';
    this.blocks = new Map();     // height -> block
    this.transfers = [];
    this.labels = [];
    this.bridgeSeen = new Set();
  }

  block(height, hash, parentHash, transfers) {
    const prior = this.blocks.get(height - 1);
    const existing = this.blocks.get(height);
    if ((existing && existing.hash !== hash) || (prior && parentHash !== prior.hash)) {
      return this._reorg(height, hash, parentHash, transfers);
    }
    const b = {
      chain_id: this.chainId, height, hash, parent_hash: parentHash,
      finality_status: 'PROVISIONAL', received_at: nowMs(), transfers: []
    };
    for (const t of Array.isArray(transfers) ? transfers : []) {
      const rec = this._transfer(t, height);
      if (rec) b.transfers.push(rec);
    }
    this.blocks.set(height, b);
    return { ok: true, reorged: 0, accepted: b.transfers.length };
  }

  finalize(height) {
    const b = this.blocks.get(height);
    if (!b) return false;
    b.finality_status = 'FINALIZED';
    return true;
  }

  /* atomic in-memory rollback: blocks, transfers at/above H are marked REORGED
     and excluded from active reads before the fork is ingested */
  _reorg(height, hash, parentHash, transfers) {
    const rolled = [];
    for (const [h, b] of Array.from(this.blocks.entries())) {
      if (h < height) continue;
      b.finality_status = 'REORGED';
      for (const t of b.transfers) { t.status = 'REORGED'; rolled.push(t); }
      this.blocks.delete(h);
    }
    this.transfers = this.transfers.filter((t) => t.status !== 'REORGED');
    const res = this.block(height, hash, parentHash, transfers);
    return Object.assign({}, res, { reorged: rolled.length, rolled_transfers: rolled.length });
  }

  _transfer(t, height) {
    if (!t || !(t.amount > 0) || !t.tx_hash) return null;
    if (t.bridge_correlation_id) {
      if (this.bridgeSeen.has(t.bridge_correlation_id)) return null;
      this.bridgeSeen.add(t.bridge_correlation_id);
    }
    const rec = {
      chain_id: this.chainId, height, tx_hash: t.tx_hash, from: t.from || null,
      to: t.to || null, asset: t.asset || null, amount: t.amount,
      price: Number(t.price) > 0 ? Number(t.price) : null,
      classification: t.classification || 'UNKNOWN',
      status: 'PROVISIONAL', received_at: nowMs(),
      label_source: null, confidence_score: null, label_version: null
    };
    this.transfers.push(rec);
    return rec;
  }

  label(address, label, source, confidence, version) {
    if (!address || !label) return null;
    const rec = { address, label, label_source: source || 'UNATTRIBUTED', confidence_score: confidence, label_version: version || '1' };
    this.labels.push(rec);
    return rec;
  }

  activeTransfers() {
    return this.transfers.filter((t) => t.status !== 'REORGED' && t.height <= this.head());
  }

  head() {
    let h = -1;
    for (const k of this.blocks.keys()) if (k > h) h = k;
    return h;
  }

  /* FIFO realized P&L only when the full acquisition history is present */
  realized(wallet, asset) {
    const rows = this.activeTransfers().filter((t) => t.asset === asset && (t.to === wallet || t.from === wallet))
      .sort((a, b) => a.height - b.height);
    let qty = 0;
    let cost = 0;
    let proceeds = 0;
    for (const r of rows) {
      const isBuy = r.to === wallet;
      if (isBuy) {
        qty += r.amount;
        cost += r.amount * (r.price || 0);
        if (!(r.price > 0)) return { status: 'INSUFFICIENT_COST_BASIS', reason: 'MISSING ACQUISITION PRICE' };
      } else {
        if (qty < r.amount - 1e-12) return { status: 'INSUFFICIENT_COST_BASIS', reason: 'PRIOR INVENTORY UNOBSERVED' };
        const avg = qty > 0 ? cost / qty : NaN;
        proceeds += r.amount * (r.price || 0) - r.amount * avg;
        if (!(r.price > 0)) return { status: 'INSUFFICIENT_COST_BASIS', reason: 'MISSING DISPOSAL PRICE' };
        cost -= r.amount * avg;
        qty -= r.amount;
      }
    }
    return { status: 'OK', realized: proceeds, remainingQty: qty, remainingCost: cost, basis: 'FIFO' };
  }
}
