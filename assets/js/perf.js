// Bench-only instrumentation. Inert unless the page was opened with ?bench=1 (or the flag remembered by bench.js).
// It only READS clocks and records numbers: it never changes what is sent, acknowledged, hashed or written.
// Output appears in the hidden readout (Copy JSON / window.__lintairBench) and in tests/bench.js results.

const flagOn = () => {
  try {
    if (typeof location === 'undefined' || typeof localStorage === 'undefined') return false; // node tests: off unless set
    const q = new URLSearchParams(location.search).get('bench');
    if (q === '1') return true;
    if (q === '0') return false;
    return localStorage.getItem('lintair.bench') === '1';
  } catch { return false; }
};

const CAP = 4000; // per-page cap on stored per-block records and timeline samples (bounded memory)

class PerfLog {
  constructor() { this.on = flagOn(); this.reset(); }
  reset() {
    this.sums = {}; this.counts = {}; this.maxes = {};
    this.blocks = []; this.timeline = [];
    this.depth = 0; this.depthMax = 0;   // receiver messages queued but not yet started
    this.t0 = null; this._last = null;
  }
  /** Accumulate one timing (ms) under `name`: total, count and maximum. */
  add(name, ms) {
    this.sums[name] = (this.sums[name] || 0) + ms;
    this.counts[name] = (this.counts[name] || 0) + 1;
    this.maxes[name] = Math.max(this.maxes[name] ?? 0, ms);
  }
  /** Per-block record. `role` is 's' (sender) or 'r' (receiver); numeric timings are summed as role.key. */
  block(role, index, timings, extra = {}) {
    const rec = { role, index };
    for (const [k, v] of Object.entries(timings)) { if (typeof v !== 'number') continue; this.add(role + '.' + k, v); rec[k] = +v.toFixed(2); }
    Object.assign(rec, extra);
    if (this.blocks.length < CAP) this.blocks.push(rec);
  }
  /** Receiver queue depth: +1 when a message is queued, -1 when its processing starts. */
  queue(delta) { this.depth += delta; if (this.depth > this.depthMax) this.depthMax = this.depth; }
  /** Called about once a second by the readout: per-second throughput plus the timing deltas since the previous sample. */
  sample(now, bytes) {
    if (this.t0 === null) this.t0 = now;
    const sums = { ...this.sums }, prev = this._last;
    const entry = { t: +((now - this.t0) / 1000).toFixed(1), bytes, queueDepth: this.depth, mbps: 0, ms: {} };
    if (prev) {
      const dt = (now - prev.now) / 1000;
      entry.mbps = dt > 0 ? +((bytes - prev.bytes) / 1048576 / dt).toFixed(3) : 0;
      for (const k of Object.keys(sums)) { const d = sums[k] - (prev.sums[k] || 0); if (d > 0) entry.ms[k] = +d.toFixed(1); }
    }
    this._last = { now, bytes, sums };
    if (this.timeline.length < CAP) this.timeline.push(entry);
  }
  snapshot() {
    const r = v => +(+v).toFixed(2);
    return {
      sums: Object.fromEntries(Object.entries(this.sums).map(([k, v]) => [k, r(v)])),
      counts: { ...this.counts },
      maxes: Object.fromEntries(Object.entries(this.maxes).map(([k, v]) => [k, r(v)])),
      queue: { depthMax: this.depthMax, depthNow: this.depth },
      blocks: this.blocks.slice(),
      timeline: this.timeline.slice()
    };
  }
}

export const perf = new PerfLog();
