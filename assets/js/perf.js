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
    this.sent = 0; this.arrived = 0;                         // bytes handed to dc.send / bytes delivered by the channel (before processing)
    this.bufMax = 0; this.bufSum = 0; this.bufN = 0; this.bufNow = 0; this.bufPeak = 0; // sender bufferedAmount, per-second window + overall peak
    this.lagMax = 0; this.lagPeak = 0; this.storage = null;  // event-loop lag (ms), storage estimate
    this.probe = null;                                       // () => current dc.bufferedAmount, registered by DcLink
  }
  /** Sender: record the DataChannel's bufferedAmount (a plain property read; called from send()). */
  buffered(b) { this.bufNow = b; this.bufSum += b; this.bufN++; if (b > this.bufMax) this.bufMax = b; if (b > this.bufPeak) this.bufPeak = b; }
  /** Event-loop lag sample (ms late a timer fired). */
  lag(ms) { if (ms > this.lagMax) this.lagMax = ms; if (ms > this.lagPeak) this.lagPeak = ms; }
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
    if (this.probe) { try { this.bufNow = this.probe(); } catch { /* channel gone */ } }
    entry.bufferedKB = Math.round(this.bufNow / 1024); entry.bufferedMaxKB = Math.round(Math.max(this.bufMax, this.bufNow) / 1024);
    entry.bufferedAvgKB = this.bufN ? Math.round(this.bufSum / this.bufN / 1024) : entry.bufferedKB;
    entry.lagMaxMs = +this.lagMax.toFixed(1); if (this.storage) entry.storageMB = this.storage.usageMB;
    this.bufMax = 0; this.bufSum = 0; this.bufN = 0; this.lagMax = 0;
    if (prev) {
      const dt = (now - prev.now) / 1000;
      entry.mbps = dt > 0 ? +((bytes - prev.bytes) / 1048576 / dt).toFixed(3) : 0;
      entry.sentMBps = dt > 0 ? +((this.sent - prev.sent) / 1048576 / dt).toFixed(3) : 0;
      entry.arrivedMBps = dt > 0 ? +((this.arrived - prev.arrived) / 1048576 / dt).toFixed(3) : 0;
      for (const k of Object.keys(sums)) { const d = sums[k] - (prev.sums[k] || 0); if (d > 0) entry.ms[k] = +d.toFixed(1); }
    }
    this._last = { now, bytes, sums, sent: this.sent, arrived: this.arrived };
    if (this.timeline.length < CAP) this.timeline.push(entry);
  }
  snapshot() {
    const r = v => +(+v).toFixed(2);
    return {
      sums: Object.fromEntries(Object.entries(this.sums).map(([k, v]) => [k, r(v)])),
      counts: { ...this.counts },
      maxes: Object.fromEntries(Object.entries(this.maxes).map(([k, v]) => [k, r(v)])),
      queue: { depthMax: this.depthMax, depthNow: this.depth },
      bufferedPeakKB: Math.round(this.bufPeak / 1024), lagPeakMs: +this.lagPeak.toFixed(1), storage: this.storage, sentBytes: this.sent, arrivedBytes: this.arrived,
      blocks: this.blocks.slice(),
      timeline: this.timeline.slice()
    };
  }
}

export const perf = new PerfLog();

const avg = (p, k) => { const n = p.counts[k]; return n ? +(p.sums[k] / n).toFixed(2) : 0; };
const per = (p, k) => ({ totalMs: p.sums[k] || 0, avgMs: avg(p, k), maxMs: p.maxes[k] || 0, count: p.counts[k] || 0 });

/**
 * Clearly named diagnostics block for the benchmark JSON. Pure function of a perf snapshot + the transfer stats
 * (+ connection/device info), so it is unit-testable. `snap` = perf.snapshot(); `st` = transfer stats row.
 */
export function diagnostics(snap, st, conn, device) {
  const tl = snap.timeline, col = k => tl.map(e => e[k]).filter(v => typeof v === 'number');
  const pk = a => a.length ? Math.max(...a) : 0, mean = a => a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(3) : 0;
  const role = st && st.role;
  const out = {
    version: 1, role,
    summary: { avgMBps: st ? st.avgMBps : 0, peakPerSecondMBps: pk(col('mbps')), secs: st ? st.secs : 0, bytes: st ? (role === 'sender' ? st.acked : st.received) : 0, slowSeconds: col('mbps').filter(v => v < 0.5).length },
    connection: conn, device,
    timelinePerSecond: tl.map(e => ({ t: e.t, MBps: e.mbps, sentMBps: e.sentMBps, arrivedMBps: e.arrivedMBps, bufferedKB: e.bufferedKB, bufferedMaxKB: e.bufferedMaxKB, bufferedAvgKB: e.bufferedAvgKB, queueDepth: e.queueDepth, eventLoopLagMaxMs: e.lagMaxMs, storageMB: e.storageMB, ms: e.ms }))
  };
  if (role === 'sender') out.sender = {
    fileReadMs: per(snap, 's.readMs'), sha256Ms: per(snap, 's.hashMs'), readStallMs: per(snap, 's.readStallMs'),
    drainWaitMs: per(snap, 's.drainMs'), ackWaitMs: per(snap, 's.ackMs'), sendCallsMs: per(snap, 's.sendMs'), ackRoundTripMs: per(snap, 's.ackRttMs'),
    bufferedAmount: { peakKB: snap.bufferedPeakKB, perSecondMaxKBPeak: pk(col('bufferedMaxKB')), perSecondAvgKBMean: mean(col('bufferedAvgKB')) },
    sendThroughputMBps: { avg: mean(col('sentMBps')), peak: pk(col('sentMBps')) }, ackedThroughputMBps: { avg: st.avgMBps, peak: pk(col('mbps')) },
    rootHashMs: snap.sums['s.rootHashMs'] || 0, finalAckWaitMs: snap.sums['s.finalAckWaitMs'] || 0, eventLoopLagPeakMs: snap.lagPeakMs
  };
  if (role === 'receiver') out.receiver = {
    dataMessageProcessMs: per(snap, 'r.dataMsgMs'), controlMessageProcessMs: per(snap, 'r.ctlMsgMs'), queueWaitMs: per(snap, 'r.queueWaitMs'),
    sha256VerifyMs: per(snap, 'r.shaMs'), sinkWriteMs: per(snap, 'r.writeMs'), blockToAckSentMs: per(snap, 'r.ackDelayMs'), ackSendCallMs: per(snap, 'r.ackSendMs'),
    queue: snap.queue, arrivalThroughputMBps: { avg: mean(col('arrivedMBps')), peak: pk(col('arrivedMBps')) }, verifiedThroughputMBps: { avg: st.avgMBps, peak: pk(col('mbps')) },
    sink: { parts: st.sinkParts, bytesHeld: st.sinkBytes, finishMs: snap.sums['r.finishMs'] || 0, rootHashMs: snap.sums['r.rootHashMs'] || 0 },
    storageEstimate: snap.storage, jsHeapPeakMB: st.jsHeapPeakMB, eventLoopLagPeakMs: snap.lagPeakMs,
    note: 'Safari clamps performance.now() to ~1 ms: per-message averages are quantised; trust totals and per-block numbers.'
  };
  return out;
}
