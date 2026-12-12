// Lintair transfer protocol over an ordered, reliable data channel.
//
//  sender                                     receiver
//  manifest{tid,files}  ───────────────────►  (user accepts / declines)
//                       ◄───────────────────  accept{resume} | decline
//  file{id,offset}, binary chunks…, block{index,sha256}   (1 MiB blocks)
//                       ◄───────────────────  ack{id,bytes}   (bytes verified so far)
//  file-end{size,root}  ───────────────────►  size + root hash check
//                       ◄───────────────────  file-ok | file-bad
//  done                 ───────────────────►
//                       ◄───────────────────  complete        (only now is the sender "completed")
//
// Integrity: every 1 MiB block is SHA-256 hashed by the sender and verified by the receiver before it is
// written. root = SHA-256(concat(block hashes)) is checked at the end together with the exact byte size.
// Progress on both sides counts verified/received bytes, never bytes merely queued.
// Resume: if the data channel is replaced while both pages stay open, the receiver reports its verified
// block-aligned offset (+ block hashes) and the sender continues from there. This is in-session only.
import { safeName, safePath, safeMime, sha256, hex, concat } from './util.js';
import { perf } from './perf.js';   // bench-only timings; no-op unless ?bench=1

export const CHUNK = 16 * 1024;
export const BLOCK = 1024 * 1024;
export const WINDOW = 4 * BLOCK;       // legacy / initial max un-acked bytes in flight
export const MAX_WINDOW = 32 * BLOCK;  // hard ceiling even if a peer advertises more
const MIB = 1024 * 1024;

/** How much un-acked data this device is willing to hold: smaller on phones / low-memory devices. */
export function receiverWindowBudget(env = globalThis) {
  const nav = (env && env.navigator) || {}; const ua = String(nav.userAgent || '');
  const mobile = /Android|iPhone|iPad|iPod/i.test(ua) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1); // iPadOS reports a Mac UA
  const mem = Number(nav.deviceMemory) || 0;                                                                      // Chrome only
  return (mobile || (mem && mem <= 4) ? 8 : 16) * BLOCK;
}

/**
 * Sender-side adaptive flow control. Starts at the legacy 4 MiB window and only grows when the sender is repeatedly
 * blocked waiting for acks (window-limited) AND a trial increase actually raises goodput; otherwise the increase is
 * reverted. Never exceeds `max` (the receiver's advertised budget; absent => no growth, i.e. legacy behaviour).
 * Also sizes the DataChannel send-buffer watermarks from measured goodput (~100 ms of data, 1–4 MiB).
 */
export class FlowControl {
  constructor({ now = () => performance.now(), interval = 2000 } = {}) {
    this.now = now; this.interval = interval;
    this.window = WINDOW; this.max = WINDOW; this.high = MIB; this.low = MIB / 4;
    this.goodput = 0; this.blockedMs = 0; this.t0 = null; this.b0 = 0; this.trial = null; this.holdUntil = 0; this.peakWindow = WINDOW;
  }
  setMax(adv) { this.max = Number.isFinite(adv) && adv >= WINDOW ? Math.min(Math.floor(adv / BLOCK) * BLOCK, MAX_WINDOW) : WINDOW; if (this.window > this.max) this.window = this.max; }
  blocked(ms) { if (ms > 0) this.blockedMs += ms; }
  /** Call on every ack with the total acknowledged bytes so far. */
  sample(totalAcked) {
    const now = this.now();
    if (this.t0 === null) { this.t0 = now; this.b0 = totalAcked; this.blockedMs = 0; return; }
    const dt = now - this.t0; if (dt < this.interval) return;
    const g = Math.max(0, totalAcked - this.b0) / (dt / 1000), frac = this.blockedMs / dt;
    this.goodput = this.goodput ? this.goodput * 0.5 + g * 0.5 : g;
    if (this.trial) {
      if (g < this.trial.prevGoodput * 1.05) { this.window = this.trial.prevWindow; this.holdUntil = now + 15000; } // growth did not help: undo it
      this.trial = null;
    } else if (now >= this.holdUntil && frac > 0.3 && this.window < this.max) {
      this.trial = { prevWindow: this.window, prevGoodput: g };
      this.window = Math.min(this.max, Math.ceil(this.window * 1.5 / BLOCK) * BLOCK);
    }
    this.peakWindow = Math.max(this.peakWindow, this.window);
    this.high = Math.min(4 * MIB, Math.max(MIB, Math.round(this.goodput * 0.1 / (64 * 1024)) * 64 * 1024)); this.low = Math.floor(this.high / 4);
    this.t0 = now; this.b0 = totalAcked; this.blockedMs = 0;
  }
}
export const PROGRESS_MS = 100;        // min interval between receiver per-chunk progress events
export const STALL_MS = 45000;         // no ack for this long while connected => fail with a clear error
const MAX_FILES = 2000;
const MAX_FILE_SIZE = 2 ** 50;

const fromHex = h => Uint8Array.from(h.match(/../g) || [], x => parseInt(x, 16));
const isHex64 = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

export class MemorySink {
  constructor() { this.parts = []; }
  async write(u8) { this.parts.push(new Blob([u8])); }
  async finish(type) { return new Blob(this.parts, { type }); }
  async abort() { this.parts = []; }
}

// ───────────────────────────────── sender ─────────────────────────────────
export class Sender {
  /** items: [{file: File, path?: string}] */
  constructor(items, tid, emit = () => {}) {
    this.items = items; this.tid = tid; this.emit = emit;
    this.link = null; this.state = 'idle'; this.runId = 0; this.cancelled = false;
    this.acked = items.map(() => 0); this.fileOk = items.map(() => false);
    this.waiters = new Set(); this.error = null; this.flow = new FlowControl(); this.pauses = 0; this.startedAt = 0; this.endedAt = 0;
    this.total = items.reduce((a, i) => a + i.file.size, 0);
  }
  meta() {
    return this.items.map((it, i) => ({
      id: i, name: safeName(it.file.name), path: safePath(it.path || it.file.webkitRelativePath || ''),
      size: it.file.size, type: safeMime(it.file.type)
    }));
  }
  setState(state, error = null) {
    if (this.state === state && !error) return;
    this.state = state; this.error = error; this.emit('state', { state, error });
  }
  get done() { return ['completed', 'failed', 'cancelled', 'declined'].includes(this.state); }
  progress() {
    const bytes = this.acked.reduce((a, b) => a + b, 0);
    this.emit('progress', { bytes, total: this.total, files: this.acked.slice() });
  }
  attach(link) {
    this.link = link; this.runId++; this.wake();
    if (this.done) return;
    this.setState('offered');
    this.sendJson({ k: 'manifest', v: 1, tid: this.tid, files: this.meta(), total: this.total });
  }
  detach(link) {
    if (link && this.link !== link) return;
    this.link = null; this.runId++; this.wake();
    if (!this.done && this.state !== 'idle') { this.pauses++; this.setState('paused'); }
  }
  /** Plain-object snapshot for the hidden benchmark readout. */
  stats() {
    return { role: 'sender', state: this.state, total: this.total, acked: this.acked.reduce((a, b) => a + b, 0), msg: this.link && this.link.chunkSize || CHUNK, window: this.flow.window, windowMax: this.flow.max, windowPeak: this.flow.peakWindow, high: this.flow.high, goodput: Math.round(this.flow.goodput), pauses: this.pauses, startedAt: this.startedAt, endedAt: this.endedAt };
  }
  cancel(reason = 'Cancelled by sender') {
    if (this.done) return;
    this.cancelled = true; this.sendJson({ k: 'cancel', reason }); this.runId++; this.wake();
    this.setState('cancelled', reason);
  }
  sendJson(o) { try { this.link && this.link.send(JSON.stringify(o)); } catch { /* channel closing */ } }
  wake() { for (const w of [...this.waiters]) w(); }
  wait() { // resolves on ack/state change; rejects if nothing happens for STALL_MS
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiters.delete(fn); reject(new Error('The receiver stopped responding.')); }, STALL_MS);
      const fn = () => { clearTimeout(t); this.waiters.delete(fn); resolve(); };
      this.waiters.add(fn);
    });
  }
  onMessage(link, data) {
    if (link !== this.link || typeof data !== 'string') return;
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!m || m.tid !== undefined && m.tid !== this.tid) return;
    switch (m.k) {
      case 'accept': if (!this.done) this.run(m.resume && typeof m.resume === 'object' ? m.resume : {}, m.caps); break;
      case 'decline': if (this.done) break; this.setState('declined', 'The receiver declined the transfer.'); this.wake(); break;
      case 'cancel': if (this.done) break; this.setState('cancelled', String(m.reason || 'Cancelled by receiver').slice(0, 200)); this.runId++; this.wake(); break;
      case 'ack': {
        const i = m.id;
        if (Number.isInteger(i) && this.acked[i] !== undefined && Number.isFinite(m.bytes) && m.bytes <= this.items[i].file.size) {
          if (perf.on && this.sentAt) { const t = performance.now(); for (const [k, v] of this.sentAt) if (k.i === i && k.end <= m.bytes) { perf.add('s.ackRttMs', t - v); this.sentAt.delete(k); } }
          this.acked[i] = Math.max(this.acked[i], m.bytes); this.flow.sample(this.acked.reduce((a, b) => a + b, 0)); this.progress(); this.wake();
        } break;
      }
      case 'file-ok': if (this.fileOk[m.id] !== undefined) { this.fileOk[m.id] = true; this.acked[m.id] = this.items[m.id].file.size; this.progress(); this.wake(); } break;
      case 'file-bad': this.fail(new Error(`Integrity check failed for "${this.items[m.id]?.file.name ?? 'file'}"${m.reason ? ' (' + String(m.reason).slice(0, 80) + ')' : ''}.`)); break;
      case 'complete': this.endedAt = Date.now(); this.setState('completed'); this.wake(); break;
    }
  }
  fail(e) {
    if (this.done) return;
    this.runId++; this.wake();
    this.sendJson({ k: 'cancel', reason: e.message });
    this.setState('failed', e.message);
  }
  async run(resume, caps) {
    const run = ++this.runId, link = this.link;
    if (!this.startedAt) this.startedAt = Date.now();
    this.flow.setMax(caps && Number(caps.win)); // receiver's advertised budget; absent (old receiver) => legacy fixed window
    const alive = () => this.runId === run && this.link === link && !this.done;
    const stop = () => { throw new Error('__aborted__'); };
    try {
      this.setState('sending');
      for (let i = 0; i < this.items.length; i++) {
        const file = this.items[i].file, size = file.size, r = resume[i];
        if (r && r.done) { this.acked[i] = size; this.fileOk[i] = true; continue; }
        const hashes = []; let start = 0;
        if (r && Number.isInteger(r.bytes) && r.bytes > 0 && r.bytes % BLOCK === 0 && r.bytes < size && Array.isArray(r.hashes) && r.hashes.length === r.bytes / BLOCK) {
          let ok = true; // only trust the receiver's offset if its block hashes match what we would have sent
          for (let b = 0; b < r.hashes.length && ok; b++) {
            const h = await sha256(await file.slice(b * BLOCK, (b + 1) * BLOCK).arrayBuffer());
            if (hex(h) !== r.hashes[b]) ok = false; else hashes.push(h);
            if (!alive()) stop();
          }
          if (ok) start = r.bytes; else hashes.length = 0;
        }
        this.acked[i] = start; this.fileOk[i] = false; this.progress();
        this.sendJson({ k: 'file', id: i, offset: start });
        let sent = start;
        // Read + hash one block ahead of the one being sent, so disk reads and hashing overlap with network sending.
        const readBlock = async off => {
          const end = Math.min(off + BLOCK, size);
          const t0 = perf.on ? performance.now() : 0;
          const buf = await file.slice(off, end).arrayBuffer();
          const t1 = perf.on ? performance.now() : 0;
          if (buf.byteLength !== end - off) throw new Error(`"${file.name}" changed or became unreadable while sending.`);
          const h = await sha256(buf);
          return { buf, h, end, readMs: t1 - t0, hashMs: perf.on ? performance.now() - t1 : 0 };
        };
        let next = start < size ? readBlock(start) : null;
        for (let off = start; off < size; off += BLOCK) {
          let ackMs = 0;
          while (sent - this.acked[i] >= this.flow.window) { const t = this.flow.now(); await this.wait(); this.flow.blocked(this.flow.now() - t); if (perf.on) ackMs += performance.now() - t; if (!alive()) stop(); }
          if (link.setWatermarks) link.setWatermarks(this.flow.high, this.flow.low);
          const cur = next; next = off + BLOCK < size ? readBlock(off + BLOCK) : null; if (next) next.catch(() => {}); // lookahead is exactly one block (bounded memory)
          const tw = perf.on ? performance.now() : 0;
          const { buf, h, end, readMs, hashMs } = await cur;
          const ts = perf.on ? performance.now() : 0;
          const step = Math.max(CHUNK, link.chunkSize || CHUNK);
          let drainMs = 0;
          for (let p = 0; p < buf.byteLength; p += step) {
            if (perf.on) { const td = performance.now(); await link.drain(); drainMs += performance.now() - td; } else await link.drain();
            if (!alive()) stop();
            link.send(new Uint8Array(buf, p, Math.min(step, buf.byteLength - p)));
          }
          this.sendJson({ k: 'block', id: i, index: off / BLOCK, hash: hex(h) });
          if (perf.on) { (this.sentAt || (this.sentAt = new Map())).set({ i, end }, performance.now()); }
          if (perf.on) perf.block('s', off / BLOCK, { readMs, hashMs, readStallMs: ts - tw, ackMs, drainMs, sendMs: performance.now() - ts });
          hashes.push(h); sent = end;
        }
        const tr = perf.on ? performance.now() : 0;
        const root = await sha256(concat(hashes));
        if (perf.on) perf.add('s.rootHashMs', performance.now() - tr);
        this.sendJson({ k: 'file-end', id: i, size, root: hex(root) });
        const tf = perf.on ? performance.now() : 0;
        while (!this.fileOk[i]) { await this.wait(); if (!alive()) stop(); }
        if (perf.on) perf.add('s.finalAckWaitMs', performance.now() - tf);
      }
      this.sendJson({ k: 'done' });
      while (this.state !== 'completed') { await this.wait(); if (!alive() && this.state !== 'completed') stop(); }
    } catch (e) {
      if (e.message === '__aborted__' || this.done) return;
      if (link && link.open === false) return; // channel died mid-send: stay paused, resume on the next channel
      this.fail(e);
    }
  }
}

// ───────────────────────────────── receiver ─────────────────────────────────
export class Receiver {
  constructor(emit = () => {}, { windowBudget } = {}) {
    this.emit = emit; this.link = null; this.state = 'idle'; this.q = Promise.resolve();
    this.windowBudget = windowBudget || receiverWindowBudget(); this.block = null; this.msgs = 0; this.msgBytes = 0; this.maxMsg = 0; this.pauses = 0; this.startedAt = 0; this.endedAt = 0;
    this.tid = null; this.files = []; this.total = 0; this.accepted = false; this.cur = null;
    this.chunkLen = 0; this.error = null; this.sinkFactory = null; this.epoch = 0; this.lastProgress = 0;
  }
  get done() { return ['completed', 'failed', 'cancelled'].includes(this.state); }
  setState(state, error = null) { this.state = state; this.error = error; this.emit('state', { state, error }); }
  attach(link) { this.link = link; this.epoch++; this.chunkLen = 0; this.cur = null; }
  detach(link) {
    if (link && this.link !== link) return;
    this.link = null; this.epoch++;
    if (this.accepted && !this.done) { this.pauses++; this.setState('paused'); }
  }
  /** Plain-object snapshot for the hidden benchmark readout. */
  stats() {
    return { role: 'receiver', state: this.state, total: this.total, received: this.receivedBytes(), msg: this.maxMsg, avgMsg: this.msgs ? Math.round(this.msgBytes / this.msgs) : 0, windowBudget: this.windowBudget, pauses: this.pauses, startedAt: this.startedAt, endedAt: this.endedAt, ...(perf.on ? this.sinkStats() : {}) };
  }
  /** Bench-only: how much the in-memory sink holds (Blob parts and bytes). */
  sinkStats() { let parts = 0, bytes = 0; for (const f of this.files) { if (f.sink && Array.isArray(f.sink.parts)) { parts += f.sink.parts.length; bytes += f.done ? f.meta.size : f.verified; } } return { sinkParts: parts, sinkBytes: bytes }; }
  sendJson(o) { try { this.link && this.link.send(JSON.stringify(o)); } catch { /* closing */ } }
  receivedBytes() { return this.files.reduce((a, f) => a + (f.done ? f.meta.size : f.verified), 0) + (this.cur != null && !this.files[this.cur]?.done ? this.chunkLen : 0); }
  /** Per-chunk progress is rate-limited (the UI does not need 1000+ updates/s); block, file and state boundaries pass force=true. */
  progress(force = false) {
    const now = Date.now();
    if (!force && now - this.lastProgress < PROGRESS_MS) return;
    this.lastProgress = now;
    this.emit('progress', { bytes: this.receivedBytes(), total: this.total, files: this.files.map(f => f.done ? f.meta.size : f.verified) });
  }
  onMessage(link, data) {
    if (link !== this.link) return;
    const epoch = this.epoch;
    if (perf.on) {
      perf.queue(+1); const tq = performance.now(); if (typeof data !== 'string') perf.arrived += data.byteLength;
      this.q = this.q.then(async () => {
        perf.queue(-1); const t = performance.now(); perf.add('r.queueWaitMs', t - tq);
        if (epoch !== this.epoch) return;
        try { await this.process(data); } finally { perf.add(typeof data === 'string' ? 'r.ctlMsgMs' : 'r.dataMsgMs', performance.now() - t); }
      }).catch(e => this.fail(e));
      return;
    }
    this.q = this.q.then(() => epoch === this.epoch ? this.process(data) : undefined).catch(e => this.fail(e));
  }
  async accept(sinkFactory) {
    if (!this.tid || this.done) return;
    if (!this.startedAt) this.startedAt = Date.now();
    this.sinkFactory = sinkFactory || (async () => new MemorySink());
    for (const f of this.files) if (!f.sink && !f.done) f.sink = await this.sinkFactory(f.meta, this.files);
    this.accepted = true; this.setState('receiving');
    this.sendAccept();
  }
  sendAccept() {
    const resume = {};
    for (const f of this.files) resume[f.meta.id] = f.done ? { done: true } : { bytes: f.verified, hashes: f.hashes.map(hex) };
    this.sendJson({ k: 'accept', tid: this.tid, resume, caps: { win: this.windowBudget } });
  }
  decline() { this.sendJson({ k: 'decline', tid: this.tid }); this.setState('cancelled', 'You declined the transfer.'); this.cleanup(); }
  cancel(reason = 'Cancelled by receiver') {
    if (this.done) return;
    this.sendJson({ k: 'cancel', tid: this.tid, reason }); this.setState('cancelled', reason); this.epoch++; this.cleanup();
  }
  cleanup() { this.block = null; for (const f of this.files) if (f.sink && !f.done) f.sink.abort?.().catch?.(() => {}); }
  fail(e, notify = true) {
    if (this.done) return;
    if (notify) this.sendJson({ k: 'file-bad', tid: this.tid, id: this.cur ?? 0, reason: e.message });
    this.setState('failed', e.message); this.epoch++; this.cleanup();
  }
  validateManifest(m) {
    if (!m || typeof m.tid !== 'string' || !/^[A-Za-z0-9_-]{6,40}$/.test(m.tid)) throw new Error('Invalid manifest');
    if (!Array.isArray(m.files) || !m.files.length || m.files.length > MAX_FILES) throw new Error('Invalid file list');
    let total = 0;
    const files = m.files.map((f, i) => {
      if (!f || f.id !== i || !Number.isSafeInteger(f.size) || f.size < 0 || f.size > MAX_FILE_SIZE) throw new Error('Invalid file entry');
      total += f.size;
      return { id: i, name: safeName(f.name), path: safePath(f.path), size: f.size, type: safeMime(f.type) };
    });
    return { tid: m.tid, files, total };
  }
  async process(data) {
    if (typeof data !== 'string') { // binary payload for the current file: copied once, straight into the reusable block buffer
      if (this.cur == null || !this.accepted) throw new Error('Unexpected data received');
      const u8 = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      if (this.chunkLen + u8.byteLength > BLOCK) throw new Error('Block larger than allowed');
      if (!this.block) this.block = new Uint8Array(BLOCK);
      this.block.set(u8, this.chunkLen); this.chunkLen += u8.byteLength;
      this.msgs++; this.msgBytes += u8.byteLength; if (u8.byteLength > this.maxMsg) this.maxMsg = u8.byteLength;
      this.progress(); return;
    }
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m.k !== 'string') return;
    if (m.k === 'manifest') {
      const mf = this.validateManifest(m);
      if (this.tid === mf.tid && this.accepted && !this.done) { // same transfer on a fresh channel: resume
        this.setState('receiving'); this.sendAccept(); return;
      }
      this.tid = mf.tid; this.total = mf.total; this.accepted = false; this.cur = null; this.error = null;
      this.files = mf.files.map(meta => ({ meta, verified: 0, hashes: [], sink: null, done: false, blob: null }));
      this.setState('offered');
      this.emit('manifest', { tid: mf.tid, files: mf.files, total: mf.total });
      return;
    }
    if (m.k === 'cancel') { if (this.done) return; this.setState('cancelled', String(m.reason || 'Cancelled by sender').slice(0, 200)); this.epoch++; this.cleanup(); return; }
    if (!this.accepted || this.done) return;
    const f = this.files[m.id];
    switch (m.k) {
      case 'file':
        if (!f || m.offset !== f.verified) throw new Error('Out-of-sync file offset');
        this.cur = m.id; this.chunkLen = 0; break;
      case 'block': {
        if (!f || this.cur !== m.id || !isHex64(m.hash)) throw new Error('Malformed block');
        const buf = this.block ? this.block.subarray(0, this.chunkLen) : new Uint8Array(0); this.chunkLen = 0; // view of the reusable buffer; sinks must not retain it past write()
        if (m.index * BLOCK !== f.verified) throw new Error('Missing or duplicated data block');
        if (buf.byteLength !== Math.min(BLOCK, f.meta.size - f.verified) || buf.byteLength === 0) throw new Error('Block has the wrong size');
        const t0 = perf.on ? performance.now() : 0;
        const h = await sha256(buf);
        const t1 = perf.on ? performance.now() : 0;
        if (hex(h) !== m.hash) throw new Error(`Corrupted data detected in "${f.meta.name}"`);
        const t2 = perf.on ? performance.now() : 0;
        await f.sink.write(buf);
        if (perf.on) perf.block('r', m.index, { shaMs: t1 - t0, writeMs: performance.now() - t2 }, { queueDepth: perf.depth });
        f.hashes.push(h); f.verified += buf.byteLength;
        const ta = perf.on ? performance.now() : 0;
        this.sendJson({ k: 'ack', tid: this.tid, id: m.id, bytes: f.verified });
        if (perf.on) { const tn = performance.now(); perf.add('r.ackSendMs', tn - ta); perf.add('r.ackDelayMs', tn - t0); }
        this.progress(true); break;
      }
      case 'file-end': {
        if (!f || m.size !== f.meta.size || f.verified !== f.meta.size) throw new Error(`Size mismatch for "${f?.meta.name}": expected ${f?.meta.size} bytes, received ${f?.verified}`);
        const tr = perf.on ? performance.now() : 0;
        const root = hex(await sha256(concat(f.hashes)));
        if (perf.on) perf.add('r.rootHashMs', performance.now() - tr);
        if (root !== m.root) throw new Error(`Checksum mismatch for "${f.meta.name}"`);
        const tf = perf.on ? performance.now() : 0;
        f.blob = await f.sink.finish(f.meta.type);
        if (perf.on) perf.add('r.finishMs', performance.now() - tf);
        if (f.blob && f.blob.size !== f.meta.size) throw new Error(`Saved size mismatch for "${f.meta.name}"`);
        f.done = true; this.cur = null;
        this.sendJson({ k: 'file-ok', tid: this.tid, id: f.meta.id }); this.progress(true);
        this.emit('file', { id: f.meta.id, meta: f.meta, blob: f.blob });
        break;
      }
      case 'done':
        if (!this.files.every(x => x.done)) throw new Error('Transfer ended before all files arrived');
        this.sendJson({ k: 'complete', tid: this.tid }); this.endedAt = Date.now(); this.block = null; this.setState('completed'); break;
    }
  }
}
