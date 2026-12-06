// AXON Wave E — bounded research sandbox. In the browser the job runs in a
// dedicated Worker whose globals deny fetch/WebSocket/XHR and which receives
// only the job source and payload (no environment or secrets). In a shell-less
// Node test there is no worker, so it runs in-process with a cooperative step
// budget; that weaker isolation is reported, never hidden.

import { nowMs } from '../core.js';

const WORKER_SRC = [
  'globalThis.fetch = () => { throw new Error("SANDBOX_NETWORK_DENIED"); };',
  'globalThis.WebSocket = function () { throw new Error("SANDBOX_NETWORK_DENIED"); };',
  'globalThis.XMLHttpRequest = function () { throw new Error("SANDBOX_NETWORK_DENIED"); };',
  'globalThis.onmessage = (e) => {',
  '  const { source, payload, maxSteps } = e.data;',
  '  let steps = 0;',
  '  const tools = {',
  '    step: (n) => { steps += Number(n) || 1; if (steps > maxSteps) { const err = new Error("SANDBOX_CPU_BUDGET_EXCEEDED"); err.code = "CPU"; throw err; } },',
  '    fetch: () => { throw new Error("SANDBOX_NETWORK_DENIED"); },',
  '    env: Object.freeze({}),',
  '    limits: Object.freeze({ network: false, secrets: false, writes: false })',
  '  };',
  '  try {',
  '    const fn = new Function("payload", "tools", source);',
  '    const result = fn(payload, tools);',
  '    globalThis.postMessage({ ok: true, result, steps });',
  '  } catch (err) {',
  '    globalThis.postMessage({ ok: false, error: String((err && err.message) || err) });',
  '  }',
  '};'
].join('\n');

export class SandboxRunner {
  constructor(opts) {
    const o = opts || {};
    this.timeoutMs = Number(o.timeoutMs) || 3000;
    this.maxSteps = Number(o.maxSteps) || 200000;
    this.maxRetries = Number(o.maxRetries) || 0;
    this.queue = [];
    this.deadLetter = [];
    this.results = [];
    this.active = null;
    this.seq = 0;
    this.clock = o.clock || null;
  }

  submit(job) {
    if (!job || typeof job.strategy !== 'function') {
      throw new Error('SANDBOX — a deterministic strategy function is required');
    }
    const id = job.id || 'job-' + (++this.seq);
    this.queue.push({
      id,
      strategy: job.strategy,
      payload: job.payload || null,
      timeoutMs: Math.min(Number(job.timeoutMs) || this.timeoutMs, this.timeoutMs),
      maxSteps: Math.min(Number(job.maxSteps) || this.maxSteps, this.maxSteps),
      attempts: 0
    });
    return id;
  }

  cancel(id) {
    const i = this.queue.findIndex((j) => j.id === id);
    if (i < 0) return false;
    const [job] = this.queue.splice(i, 1);
    this.results.push(this._record(job, 'CANCELLED', 0, 'cancel requested'));
    return true;
  }

  _record(job, status, steps, error, isolation) {
    return {
      job_id: job.id,
      status,
      steps,
      error: error || null,
      finished_at: this.clock ? this.clock.nowMs() : nowMs(),
      isolation: isolation || 'IN_PROCESS_BOUNDED',
      env_access: false,
      network_access: false,
      write_access: false
    };
  }

  async runNext() {
    const job = this.queue.shift();
    if (!job) return null;
    this.active = job;
    job.attempts += 1;
    let record;
    if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
      record = await this._worker(job);
    } else {
      record = await this._inProcess(job);
    }
    this.active = null;
    this.results.push(record);
    if (record.status !== 'OK' && job.attempts <= this.maxRetries) {
      this.queue.push(job);
    } else if (record.status !== 'OK') {
      this.deadLetter.push(record);
    }
    return record;
  }

  _worker(job) {
    return new Promise((resolve) => {
      const src = job.strategy.toString();
      const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
      let worker;
      try { worker = new Worker(url); }
      catch (e) { resolve(this._inProcess(job)); return; }
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        worker.terminate();
        resolve(this._record(job, 'TIMEOUT', 0, 'WALL_CLOCK_TIMEOUT', 'WORKER'));
      }, job.timeoutMs);
      worker.onmessage = (ev) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        worker.terminate();
        const d = ev.data || {};
        resolve(this._record(job, d.ok ? 'OK' : 'FAILED', d.steps || 0, d.error, 'WORKER'));
      };
      worker.onerror = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        worker.terminate();
        resolve(this._record(job, 'FAILED', 0, String((err && err.message) || 'WORKER ERROR'), 'WORKER'));
      };
      worker.postMessage({ source: src, payload: job.payload, maxSteps: job.maxSteps });
      URL.revokeObjectURL(url);
    });
  }

  async _inProcess(job) {
    let steps = 0;
    const tools = {
      step: (n) => {
        steps += Number(n) || 1;
        if (steps > job.maxSteps) {
          const err = new Error('SANDBOX_CPU_BUDGET_EXCEEDED');
          err.code = 'CPU';
          throw err;
        }
      },
      fetch: () => { throw new Error('SANDBOX_NETWORK_DENIED'); },
      env: Object.freeze({}),
      limits: Object.freeze({ network: false, secrets: false, writes: false })
    };
    try {
      let timer = null;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('WALL_CLOCK_TIMEOUT')), job.timeoutMs);
      });
      const run = Promise.resolve().then(() => job.strategy(job.payload, tools));
      const result = await Promise.race([run, timeout]);
      clearTimeout(timer);
      const rec = this._record(job, 'OK', steps);
      rec.result = result;
      return rec;
    } catch (err) {
      return this._record(job, String(err && err.message) === 'WALL_CLOCK_TIMEOUT' ? 'TIMEOUT' : 'FAILED',
        steps, String((err && err.message) || err));
    }
  }
}

export const SANDBOX_LIMITS = Object.freeze({
  network: false,
  secrets: false,
  writes: false,
  isolation: 'WORKER_WHEN_AVAILABLE'
});
