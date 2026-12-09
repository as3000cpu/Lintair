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

export const CHUNK = 16 * 1024;
export const BLOCK = 1024 * 1024;
export const WINDOW = 4 * BLOCK;       // max un-acked bytes in flight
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
    this.waiters = new Set(); this.error = null;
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
    if (!this.done && this.state !== 'idle') this.setState('paused');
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
      case 'accept': if (!this.done) this.run(m.resume && typeof m.resume === 'object' ? m.resume : {}); break;
      case 'decline': if (this.done) break; this.setState('declined', 'The receiver declined the transfer.'); this.wake(); break;
      case 'cancel': if (this.done) break; this.setState('cancelled', String(m.reason || 'Cancelled by receiver').slice(0, 200)); this.runId++; this.wake(); break;
      case 'ack': {
        const i = m.id;
        if (Number.isInteger(i) && this.acked[i] !== undefined && Number.isFinite(m.bytes) && m.bytes <= this.items[i].file.size) {
          this.acked[i] = Math.max(this.acked[i], m.bytes); this.progress(); this.wake();
        } break;
      }
      case 'file-ok': if (this.fileOk[m.id] !== undefined) { this.fileOk[m.id] = true; this.acked[m.id] = this.items[m.id].file.size; this.progress(); this.wake(); } break;
      case 'file-bad': this.fail(new Error(`Integrity check failed for "${this.items[m.id]?.file.name ?? 'file'}"${m.reason ? ' (' + String(m.reason).slice(0, 80) + ')' : ''}.`)); break;
      case 'complete': this.setState('completed'); this.wake(); break;
    }
  }
  fail(e) {
    if (this.done) return;
    this.runId++; this.wake();
    this.sendJson({ k: 'cancel', reason: e.message });
    this.setState('failed', e.message);
  }
  async run(resume) {
    const run = ++this.runId, link = this.link;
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
        for (let off = start; off < size; off += BLOCK) {
          while (sent - this.acked[i] >= WINDOW) { await this.wait(); if (!alive()) stop(); }
          const end = Math.min(off + BLOCK, size);
          const buf = await file.slice(off, end).arrayBuffer();
          if (buf.byteLength !== end - off) throw new Error(`"${file.name}" changed or became unreadable while sending.`);
          const h = await sha256(buf);
          for (let p = 0; p < buf.byteLength; p += CHUNK) {
            await link.drain(); if (!alive()) stop();
            link.send(new Uint8Array(buf, p, Math.min(CHUNK, buf.byteLength - p)));
          }
          this.sendJson({ k: 'block', id: i, index: off / BLOCK, hash: hex(h) });
          hashes.push(h); sent = end;
        }
        const root = await sha256(concat(hashes));
        this.sendJson({ k: 'file-end', id: i, size, root: hex(root) });
        while (!this.fileOk[i]) { await this.wait(); if (!alive()) stop(); }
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
  constructor(emit = () => {}) {
    this.emit = emit; this.link = null; this.state = 'idle'; this.q = Promise.resolve();
    this.tid = null; this.files = []; this.total = 0; this.accepted = false; this.cur = null;
    this.chunks = []; this.chunkLen = 0; this.error = null; this.sinkFactory = null; this.epoch = 0;
  }
  get done() { return ['completed', 'failed', 'cancelled'].includes(this.state); }
  setState(state, error = null) { this.state = state; this.error = error; this.emit('state', { state, error }); }
  attach(link) { this.link = link; this.epoch++; this.chunks = []; this.chunkLen = 0; this.cur = null; }
  detach(link) {
    if (link && this.link !== link) return;
    this.link = null; this.epoch++;
    if (this.accepted && !this.done) this.setState('paused');
  }
  sendJson(o) { try { this.link && this.link.send(JSON.stringify(o)); } catch { /* closing */ } }
  receivedBytes() { return this.files.reduce((a, f) => a + (f.done ? f.meta.size : f.verified), 0) + (this.cur != null && !this.files[this.cur]?.done ? this.chunkLen : 0); }
  progress() { this.emit('progress', { bytes: this.receivedBytes(), total: this.total, files: this.files.map(f => f.done ? f.meta.size : f.verified) }); }
  onMessage(link, data) {
    if (link !== this.link) return;
    const epoch = this.epoch;
    this.q = this.q.then(() => epoch === this.epoch ? this.process(data) : undefined).catch(e => this.fail(e));
  }
  async accept(sinkFactory) {
    if (!this.tid || this.done) return;
    this.sinkFactory = sinkFactory || (async () => new MemorySink());
    for (const f of this.files) if (!f.sink && !f.done) f.sink = await this.sinkFactory(f.meta, this.files);
    this.accepted = true; this.setState('receiving');
    this.sendAccept();
  }
  sendAccept() {
    const resume = {};
    for (const f of this.files) resume[f.meta.id] = f.done ? { done: true } : { bytes: f.verified, hashes: f.hashes.map(hex) };
    this.sendJson({ k: 'accept', tid: this.tid, resume });
  }
  decline() { this.sendJson({ k: 'decline', tid: this.tid }); this.setState('cancelled', 'You declined the transfer.'); this.cleanup(); }
  cancel(reason = 'Cancelled by receiver') {
    if (this.done) return;
    this.sendJson({ k: 'cancel', tid: this.tid, reason }); this.setState('cancelled', reason); this.epoch++; this.cleanup();
  }
  cleanup() { for (const f of this.files) if (f.sink && !f.done) f.sink.abort?.().catch?.(() => {}); }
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
    if (typeof data !== 'string') { // binary payload for the current file
      if (this.cur == null || !this.accepted) throw new Error('Unexpected data received');
      this.chunks.push(data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      this.chunkLen += data.byteLength;
      if (this.chunkLen > BLOCK) throw new Error('Block larger than allowed');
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
        this.cur = m.id; this.chunks = []; this.chunkLen = 0; break;
      case 'block': {
        if (!f || this.cur !== m.id || !isHex64(m.hash)) throw new Error('Malformed block');
        const buf = concat(this.chunks); this.chunks = []; this.chunkLen = 0;
        if (m.index * BLOCK !== f.verified) throw new Error('Missing or duplicated data block');
        if (buf.byteLength !== Math.min(BLOCK, f.meta.size - f.verified) || buf.byteLength === 0) throw new Error('Block has the wrong size');
        const h = await sha256(buf);
        if (hex(h) !== m.hash) throw new Error(`Corrupted data detected in "${f.meta.name}"`);
        await f.sink.write(buf);
        f.hashes.push(h); f.verified += buf.byteLength;
        this.sendJson({ k: 'ack', tid: this.tid, id: m.id, bytes: f.verified }); this.progress(); break;
      }
      case 'file-end': {
        if (!f || m.size !== f.meta.size || f.verified !== f.meta.size) throw new Error(`Size mismatch for "${f?.meta.name}": expected ${f?.meta.size} bytes, received ${f?.verified}`);
        const root = hex(await sha256(concat(f.hashes)));
        if (root !== m.root) throw new Error(`Checksum mismatch for "${f.meta.name}"`);
        f.blob = await f.sink.finish(f.meta.type);
        if (f.blob && f.blob.size !== f.meta.size) throw new Error(`Saved size mismatch for "${f.meta.name}"`);
        f.done = true; this.cur = null;
        this.sendJson({ k: 'file-ok', tid: this.tid, id: f.meta.id }); this.progress();
        this.emit('file', { id: f.meta.id, meta: f.meta, blob: f.blob });
        break;
      }
      case 'done':
        if (!this.files.every(x => x.done)) throw new Error('Transfer ended before all files arrived');
        this.sendJson({ k: 'complete', tid: this.tid }); this.setState('completed'); break;
    }
  }
}
