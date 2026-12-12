// Run: node tests/unit.test.js   (ES modules from assets/js are imported dynamically)
const assert = require('assert');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const imp = f => import(pathToFileURL(path.join(__dirname, '..', 'assets', 'js', f)).href);

class FakeLink {
  constructor() { this.peer = null; this.open = true; this.onmessage = null; this.tamper = null; this.sentBytes = 0; this.dropAfter = Infinity; this.count = 0; }
  async drain() { await new Promise(r => setImmediate(r)); }
  send(d) {
    if (!this.open) throw new Error('closed');
    if (++this.count > this.dropAfter) { this.close(); throw new Error('closed'); }
    let data = typeof d === 'string' ? d : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
    if (typeof data !== 'string') { this.sentBytes += data.byteLength; if (this.tamper) data = this.tamper(data); }
    const p = this.peer; setImmediate(() => { if (p.open && p.onmessage) p.onmessage(data); });
  }
  close() { this.open = false; this.peer.open = false; }
}
function pair() { const a = new FakeLink(), b = new FakeLink(); a.peer = b; b.peer = a; return [a, b]; }
const wait = (cond, ms = 20000) => new Promise((res, rej) => { const t0 = Date.now(); const i = setInterval(() => { if (cond()) { clearInterval(i); res(); } else if (Date.now() - t0 > ms) { clearInterval(i); rej(new Error('timeout')); } }, 5); });
const mk = (size, name = 'f.bin', type = 'application/octet-stream') => new File([crypto.randomBytes(size)], name, { type });
const sha = async b => crypto.createHash('sha256').update(Buffer.from(await b.arrayBuffer())).digest('hex');

let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log('  ok  ' + name); } catch (e) { console.error('FAIL  ' + name + '\n', e); process.exitCode = 1; } }

(async () => {
  const U = await imp('util.js'); const T = await imp('transfer.js');

  function setup(files) {
    const sender = new T.Sender(files.map(f => ({ file: f })), 'tid' + Math.random().toString(36).slice(2, 10), () => {});
    const recv = new T.Receiver(); const out = {};
    recv.emit = (ev, d) => { if (ev === 'file') out[d.id] = d; };
    return { sender, recv, out };
  }
  function connect(sender, recv, [a, b]) {
    a.onmessage = d => sender.onMessage(a, d); b.onmessage = d => recv.onMessage(b, d);
    recv.attach(b); sender.attach(a);
  }

  await t('util: safeName strips paths, controls, reserved names, keeps extension', () => {
    assert.strictEqual(U.safeName('../../etc/passwd'), 'passwd');
    assert.strictEqual(U.safeName('C:\\x\\evil<>.exe'), 'evil__.exe');
    assert.strictEqual(U.safeName('con.txt'), '_con.txt');
    assert.strictEqual(U.safeName('...'), 'file');
    assert.strictEqual(U.safeName('a'.repeat(300) + '.jpg').length, 180);
    assert(U.safeName('a'.repeat(300) + '.jpg').endsWith('.jpg'));
  });
  await t('util: room / device parsing', () => {
    assert.strictEqual(U.parseRoomInput('https://x.io/receive#abcd2345'), 'ABCD2345');
    assert.strictEqual(U.parseRoomInput('abcd-2345'), 'ABCD2345');
    assert.strictEqual(U.parseRoomInput('ABCD2340'), null); // contains 0
    assert.strictEqual(U.parseRoomInput('short'), null);
    assert.strictEqual(U.parseDeviceId('lt-abcd-efgh-jkmn'), 'LT-ABCD-EFGH-JKMN');
    assert.strictEqual(U.parseDeviceId('LT-ABCD'), null);
  });
  await t('util: client device id equals server device id for same key', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const srv = require('../server.js');
    assert.strictEqual(await U.deviceIdFromPub(raw), srv.deviceIdFromPub(Buffer.from(raw)));
    assert(U.DEVICE_RE.test(await U.deviceIdFromPub(raw)));
  });

  await t('transfer: multi-file (incl. zero-byte, odd sizes, >1 block) is byte-identical with exact sizes', async () => {
    const files = [mk(0, 'empty.txt', 'text/plain'), mk(1, 'one.bin'), mk(T.BLOCK, 'exact.bin'), mk(T.BLOCK * 3 + 12345, 'big.bin', 'video/mp4'), mk(T.CHUNK + 7, 'ünï cödé.pdf', 'application/pdf')];
    const { sender, recv, out } = setup(files);
    let manifest; const e = recv.emit; recv.emit = (ev, d) => { if (ev === 'manifest') manifest = d; e(ev, d); };
    connect(sender, recv, pair());
    await wait(() => recv.state === 'offered');
    assert.deepStrictEqual(manifest.files.map(f => f.size), files.map(f => f.size));
    assert.strictEqual(manifest.total, files.reduce((a, f) => a + f.size, 0));
    await recv.accept();
    await wait(() => sender.state === 'completed' && recv.state === 'completed');
    for (let i = 0; i < files.length; i++) {
      assert.strictEqual(out[i].blob.size, files[i].size, 'size ' + i);
      assert.strictEqual(await sha(out[i].blob), await sha(files[i]), 'hash ' + i);
      assert.strictEqual(out[i].meta.name, U.safeName(files[i].name));
    }
    assert.strictEqual(out[3].meta.type, 'video/mp4');
    assert.strictEqual(sender.progress && sender.acked.reduce((a, b) => a + b, 0), sender.total);
  });

  await t('transfer: corrupted byte in flight is DETECTED and never reported as success', async () => {
    const f = mk(T.BLOCK * 2 + 100); const { sender, recv, out } = setup([f]);
    const [a, b] = pair(); let n = 0;
    a.tamper = d => { if (++n === 20) { const u = new Uint8Array(d.slice(0)); u[5] ^= 0xff; return u.buffer; } return d; };
    connect(sender, recv, [a, b]);
    await wait(() => recv.state === 'offered'); await recv.accept();
    await wait(() => sender.state === 'failed' && recv.state === 'failed');
    assert.notStrictEqual(sender.state, 'completed'); assert(/Corrupted|Integrity/i.test(recv.error + sender.error));
    assert.strictEqual(Object.keys(out).length, 0);
  });

  await t('transfer: dropped chunk (missing data) is detected', async () => {
    const f = mk(T.BLOCK + 500); const { sender, recv } = setup([f]);
    const [a, b] = pair(); let n = 0; const orig = a.send.bind(a);
    a.send = d => { if (typeof d !== 'string' && ++n === 7) return; orig(d); };
    connect(sender, recv, [a, b]);
    await wait(() => recv.state === 'offered'); await recv.accept();
    await wait(() => recv.state === 'failed'); assert.notStrictEqual(sender.state, 'completed');
  });

  await t('transfer: decline and cancel propagate', async () => {
    let x = setup([mk(1000)]); connect(x.sender, x.recv, pair());
    await wait(() => x.recv.state === 'offered'); x.recv.decline();
    await wait(() => x.sender.state === 'declined');
    x = setup([mk(T.BLOCK * 6)]); connect(x.sender, x.recv, pair());
    await wait(() => x.recv.state === 'offered'); await x.recv.accept();
    await wait(() => x.recv.receivedBytes() > 0); x.sender.cancel();
    await wait(() => x.recv.state === 'cancelled'); assert.strictEqual(x.sender.state, 'cancelled');
  });

  await t('transfer: connection dropped mid-way, resumed on a NEW channel from verified block offset, byte-identical', async () => {
    const f = mk(T.BLOCK * 8 + 321, 'resume.bin'); const { sender, recv, out } = setup([f]);
    const [a, b] = pair(); a.dropAfter = 6 * 64 + 20; // dies part-way through
    connect(sender, recv, [a, b]);
    await wait(() => recv.state === 'offered'); await recv.accept();
    await wait(() => !a.open);
    sender.detach(a); recv.detach(b);
    assert.strictEqual(sender.state, 'paused'); assert.strictEqual(recv.state, 'paused');
    const verified = recv.files[0].verified; assert(verified > 0 && verified < f.size, 'partial progress kept: ' + verified);
    const [a2, b2] = pair(); connect(sender, recv, [a2, b2]);       // fresh channel, no user action needed
    await wait(() => sender.state === 'completed' && recv.state === 'completed');
    assert(a2.sentBytes <= f.size - verified + 1, `only remaining data resent (${a2.sentBytes} <= ${f.size - verified})`);
    assert.strictEqual(await sha(out[0].blob), await sha(f)); assert.strictEqual(out[0].blob.size, f.size);
  });

  await t('transfer: receiver rejects forged manifest values', async () => {
    const r = new T.Receiver(); const [a, b] = pair(); r.attach(b); b.onmessage = d => r.onMessage(b, d); let st;
    r.emit = (ev, d) => { if (ev === 'state') st = d; };
    a.onmessage = () => {}; a.send(JSON.stringify({ k: 'manifest', tid: 'abcdef', files: [{ id: 0, name: '../x', size: -5, type: 'x' }], total: 1 }));
    await wait(() => st && st.state === 'failed');
  });

  // ── iOS video guidance: read-only MP4/MOV header probe (never modifies files) ──
  await t('videoinfo: reads size, frames and exact video bytes from an MP4; moov after a large mdat and 64-bit boxes work', async () => {
    const V = await imp('videoinfo.js');
    const be32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
    const box = (type, ...kids) => { const body = Buffer.concat(kids); return Buffer.concat([be32(body.length + 8), Buffer.from(type), body]); };
    const stsz = sizes => box('stsz', Buffer.concat([be32(0), be32(0), be32(sizes.length), ...sizes.map(be32)]));
    const mdhd = (scale, dur) => box('mdhd', Buffer.concat([be32(0), be32(0), be32(0), be32(scale), be32(dur), be32(0)]));
    const tkhd = (w, h) => box('tkhd', Buffer.concat([be32(0), Buffer.alloc(72 - 8 - 8 + 0), be32(w << 16), be32(h << 16)]));
    const trak = (w, h, scale, dur, sizes) => box('trak', tkhd(w, h), box('mdia', mdhd(scale, dur), box('minf', box('stbl', stsz(sizes)))));
    const frames = Array.from({ length: 300 }, () => 12000);       // 300 frames, 12000 B each = 3.6 MB of video, 10 s @ 30 fps
    const moov = box('moov', box('mvhd', Buffer.alloc(100)), trak(0, 0, 44100, 441000, [100, 100]) /* audio-like: no picture size */, trak(1920, 1080, 30000, 300000, frames));
    const mp4 = n => new File([Buffer.concat([box('ftyp', Buffer.from('isom0000')), n])], 'a.mp4', { type: 'video/mp4' });
    const info = await V.probeVideo(mp4(Buffer.concat([box('mdat', Buffer.alloc(3_600_000)), moov])));
    assert.strictEqual(info.width, 1920); assert.strictEqual(info.height, 1080); assert.strictEqual(info.frames, 300);
    assert.strictEqual(info.videoBytes, 3_600_000); assert(Math.abs(info.seconds - 10) < 1e-9 && Math.abs(info.fps - 30) < 1e-9);
    assert(Math.abs(info.bpp - 3_600_000 * 8 / (1920 * 1080 * 300)) < 1e-12);
    // 64-bit "largesize" mdat header before the moov
    const big = Buffer.concat([be32(1), Buffer.from('mdat'), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(16 + 1000)); return b; })(), Buffer.alloc(1000)]);
    assert.strictEqual((await V.probeVideo(mp4(Buffer.concat([big, moov])))).frames, 300);
    // moov first (faststart) works too
    assert.strictEqual((await V.probeVideo(mp4(Buffer.concat([moov, box('mdat', Buffer.alloc(10))])))).width, 1920);
  });

  await t('videoinfo: hint only for low data-per-pixel; unreadable / non-MP4 / fragmented files give no hint', async () => {
    const V = await imp('videoinfo.js');
    assert.strictEqual(V.looksOptimized({ bpp: 0.02 }), true);
    assert.strictEqual(V.looksOptimized({ bpp: 0.031 }), false);
    assert.strictEqual(V.looksOptimized({ bpp: 0.2 }), false);
    assert.strictEqual(V.looksOptimized(null), false);
    assert.strictEqual(V.looksOptimized({ bpp: NaN }), false);
    for (const f of [new File([crypto.randomBytes(5000)], 'x.mp4', { type: 'video/mp4' }), new File([Buffer.alloc(0)], 'e.mov'), new File([crypto.randomBytes(5000)], 'x.webm', { type: 'video/webm' }), new File([Buffer.from('\0\0\0\x10moov\0\0\0\0\0\0\0\0')], 'trunc.mp4')])
      assert.strictEqual(await V.probeVideo(f), null);
    assert(V.isMp4Family({ name: 'IMG_1.MOV', type: '' }) && V.isMp4Family({ name: 'x', type: 'video/mp4' }) && !V.isMp4Family({ name: 'x.webm', type: 'video/webm' }) && !V.isMp4Family(null));
  });

  await t('videoinfo: iOS / iPadOS detection (incl. iPadOS reporting a Mac user agent)', async () => {
    const V = await imp('videoinfo.js');
    assert(V.isIOS({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)' }) && V.isIOS({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' }));
    assert(V.isIOS({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 }));
    assert(!V.isIOS({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 }));
    assert(!V.isIOS({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7)', platform: 'Linux armv81', maxTouchPoints: 5 }));
  });

  // ───────── transfer-speed work: negotiated message size, throttled progress, adaptive flow control, buffer reuse ─────────
  await t('transfer: 256 KiB messages are byte-identical, use ~16x fewer messages, and the receiver needs no change', async () => {
    const f = mk(T.BLOCK * 3 + 777, 'msg.bin'); const counts = {};
    for (const size of [16 * 1024, 256 * 1024]) {
      const { sender, recv, out } = setup([f]); const [a, b] = pair(); a.chunkSize = size; connect(sender, recv, [a, b]);
      await wait(() => recv.state === 'offered'); await recv.accept(); await wait(() => sender.state === 'completed' && recv.state === 'completed');
      assert.strictEqual(await sha(out[0].blob), await sha(f)); counts[size] = a.count;
      if (size > 16 * 1024) assert.strictEqual(recv.stats().msg, size);
    }
    assert(counts[256 * 1024] * 8 < counts[16 * 1024], `message counts ${JSON.stringify(counts)}`);
  });
  await t('transfer: receiver progress is throttled per chunk but exact at block/file boundaries', async () => {
    const f = mk(T.BLOCK * 8, 'p.bin'); const { sender, recv } = setup([f]); const ev = [];
    recv.emit = (e, d) => { if (e === 'progress') ev.push(d.bytes); };
    const [a, b] = pair(); connect(sender, recv, [a, b]);
    await wait(() => recv.state === 'offered'); await recv.accept(); await wait(() => sender.state === 'completed');
    assert(ev.length < 60, 'progress events: ' + ev.length + ' (512 chunks)'); assert.strictEqual(ev[ev.length - 1], f.size);
    assert(ev.every((v, i) => i === 0 || v >= ev[i - 1]), 'progress never goes backwards');
  });
  await t('transfer: receiver copies into ONE reusable block buffer (never > 1 MiB) and releases it when done', async () => {
    const f = mk(T.BLOCK * 4 + 5); const { sender, recv } = setup([f]); const bufs = new Set(); let max = 0;
    const [a, b] = pair(); connect(sender, recv, [a, b]);
    await wait(() => recv.state === 'offered');
    await recv.accept(async () => ({ write: async u8 => { bufs.add(u8.buffer); max = Math.max(max, u8.byteLength); }, finish: async () => null, abort: async () => {} }));
    await wait(() => recv.state === 'completed'); assert.strictEqual(bufs.size, 1); assert(max <= T.BLOCK); assert.strictEqual(recv.block, null);
  });
  await t('flow: receiver advertises a memory budget; sender never exceeds it; an old receiver (no caps) keeps the legacy 4 MiB window', async () => {
    const f = mk(T.BLOCK * 2); let x = setup([f]); x.recv = new T.Receiver(x.recv.emit, { windowBudget: 6 * T.BLOCK }); x.recv.emit = (e, d) => {};
    connect(x.sender, x.recv, pair()); await wait(() => x.recv.state === 'offered'); await x.recv.accept(); await wait(() => x.sender.state === 'completed');
    assert.strictEqual(x.sender.flow.max, 6 * T.BLOCK);
    x = setup([f]); x.recv.sendAccept = function () { this.sendJson({ k: 'accept', tid: this.tid, resume: {} }); }; // what a pre-update receiver sends
    connect(x.sender, x.recv, pair()); await wait(() => x.recv.state === 'offered'); await x.recv.accept(); await wait(() => x.sender.state === 'completed');
    assert.strictEqual(x.sender.flow.max, T.WINDOW); assert.strictEqual(x.sender.flow.window, T.WINDOW);
    assert(T.receiverWindowBudget({ navigator: { userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)' } }) === 8 * T.BLOCK);
    assert(T.receiverWindowBudget({ navigator: { userAgent: 'Mozilla/5.0 (Macintosh)', platform: 'MacIntel', maxTouchPoints: 5 } }) === 8 * T.BLOCK);
    assert(T.receiverWindowBudget({ navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7)' } }) === 8 * T.BLOCK);
    assert(T.receiverWindowBudget({ navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome', deviceMemory: 2 } }) === 8 * T.BLOCK);
    assert(T.receiverWindowBudget({ navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome', deviceMemory: 8 } }) === 16 * T.BLOCK);
  });
  await t('flow: window grows only while it helps (hill-climb), reverts when goodput does not improve, is capped by the budget', async () => {
    let now = 0; const fc = new T.FlowControl({ now: () => now, interval: 2000 }); fc.setMax(16 * T.BLOCK);
    let acked = 0; const step = (mbps, blockedFrac) => { now += 2000; acked += mbps * 2 * 1048576; fc.blocked(2000 * blockedFrac); fc.sample(acked); };
    fc.sample(0); step(10, 0.8); assert.strictEqual(fc.window, 6 * T.BLOCK, 'blocked => trial growth');
    step(20, 0.8); assert.strictEqual(fc.window, 6 * T.BLOCK, 'goodput doubled => keep (no new trial in the same interval)');
    step(20, 0.8); assert(fc.window > 6 * T.BLOCK, 'still blocked => grow again');
    const w = fc.window; step(20, 0.8); assert(fc.window < w, 'no goodput gain => reverted'); const reverted = fc.window;
    for (let i = 0; i < 5; i++) step(20, 0.9); assert.strictEqual(fc.window, reverted, 'held for 15 s after a failed trial');
    for (let i = 0; i < 40; i++) { step(20 + i * 3, 0.9); } assert(fc.window <= 16 * T.BLOCK && fc.peakWindow <= 16 * T.BLOCK, 'capped at advertised budget');
    assert(fc.high >= 1048576 && fc.high <= 4 * 1048576 && fc.low === Math.floor(fc.high / 4), 'watermarks stay in 1-4 MiB');
    const legacy = new T.FlowControl({ now: () => now }); legacy.setMax(undefined); legacy.sample(0); now += 2500; legacy.blocked(2400); legacy.sample(50 * 1048576); assert.strictEqual(legacy.window, T.WINDOW, 'no budget => never grows');
  });
  await t('transfer: corruption is still detected with 256 KiB messages and the reusable buffer', async () => {
    const f = mk(T.BLOCK * 2 + 100); const { sender, recv, out } = setup([f]); const [a, b] = pair(); a.chunkSize = 256 * 1024; let n = 0;
    a.tamper = d => { if (++n === 3) { const u = new Uint8Array(d.slice(0)); u[9] ^= 0x55; return u.buffer; } return d; };
    connect(sender, recv, [a, b]); await wait(() => recv.state === 'offered'); await recv.accept();
    await wait(() => sender.state === 'failed' && recv.state === 'failed'); assert(/Corrupted|Integrity/i.test(recv.error + sender.error)); assert.strictEqual(Object.keys(out).length, 0);
  });

  await t('bench instrumentation: off records nothing; on records per-block timings and queue depth; output stays byte-identical', async () => {
    const { perf } = await imp('perf.js');
    const f = mk(T.BLOCK * 3 + 9, 'perf.bin');
    const run = async () => { const { sender, recv, out } = setup([f]); const [a, b] = pair(); connect(sender, recv, [a, b]);
      await wait(() => recv.state === 'offered'); await recv.accept(); await wait(() => sender.state === 'completed' && recv.state === 'completed');
      assert.strictEqual(await sha(out[0].blob), await sha(f)); };
    perf.reset(); perf.on = false; await run();
    const off = perf.snapshot(); assert.strictEqual(off.blocks.length, 0); assert.deepStrictEqual(off.sums, {}); assert.strictEqual(off.queue.depthMax, 0);
    perf.reset(); perf.on = true; await run();
    const snap = perf.snapshot(); perf.on = false;
    const sb = snap.blocks.filter(b => b.role === 's'), rb = snap.blocks.filter(b => b.role === 'r');
    assert.strictEqual(sb.length, 4); assert.strictEqual(rb.length, 4);
    for (const k of ['readMs', 'hashMs', 'readStallMs', 'ackMs', 'drainMs', 'sendMs']) assert(typeof sb[0][k] === 'number' && sb[0][k] >= 0, 'sender ' + k);
    for (const k of ['shaMs', 'writeMs']) assert(typeof rb[0][k] === 'number' && rb[0][k] >= 0, 'receiver ' + k);
    assert.strictEqual(snap.counts['s.readMs'], 4); assert.strictEqual(snap.counts['r.writeMs'], 4); assert.strictEqual(snap.counts['r.shaMs'], 4);
    assert.strictEqual(snap.counts['s.finalAckWaitMs'], 1); assert.strictEqual(snap.counts['s.rootHashMs'], 1);
    assert.strictEqual(snap.counts['r.rootHashMs'], 1); assert.strictEqual(snap.counts['r.finishMs'], 1);
    assert(snap.queue.depthMax >= 1, 'receiver queue depth observed: ' + snap.queue.depthMax);
    assert.strictEqual(snap.queue.depthNow, 0, 'queue drains to zero at the end');
    perf.sample(0, 0); perf.sample(1000, 3 * 1048576);
    assert.strictEqual(perf.timeline.length, 2); assert.strictEqual(perf.timeline[1].mbps, 3);
    // Safari-focused additions: receiver message/queue/ACK timings are recorded
    for (const k of ['r.queueWaitMs', 'r.dataMsgMs', 'r.ctlMsgMs', 'r.ackSendMs', 'r.ackDelayMs']) assert(snap.counts[k] > 0, 'receiver ' + k);
    assert.strictEqual(snap.counts['r.ackDelayMs'], 4); assert(snap.arrivedBytes === f.size, 'arrived bytes ' + snap.arrivedBytes);
    assert(snap.counts['s.ackRttMs'] >= 1, 'sender ack round trip recorded');
    perf.reset();
  });

  await t('bench diagnostics: buffered/sent/arrived/lag per second and named sender/receiver blocks; inert when off', async () => {
    const { perf, diagnostics } = await imp('perf.js');
    perf.reset(); perf.on = true; let buf = 0; perf.probe = () => buf;
    perf.sample(0, 0);
    perf.sent += 2 * 1048576; perf.arrived += 1048576; perf.buffered(300 * 1024); perf.buffered(900 * 1024); perf.lag(42); buf = 512 * 1024;
    perf.add('s.readMs', 10); perf.add('r.shaMs', 5);
    perf.sample(1000, 1048576);
    const e = perf.timeline[1]; assert.strictEqual(e.sentMBps, 2); assert.strictEqual(e.arrivedMBps, 1); assert.strictEqual(e.mbps, 1);
    assert.strictEqual(e.bufferedMaxKB, 900); assert.strictEqual(e.bufferedAvgKB, 600); assert.strictEqual(e.bufferedKB, 512); assert.strictEqual(e.lagMaxMs, 42);
    perf.sample(2000, 1048576); assert.strictEqual(perf.timeline[2].lagMaxMs, 0, 'per-second maxima reset');
    const snap = perf.snapshot();
    const ds = diagnostics(snap, { role: 'sender', avgMBps: 1, secs: 2, acked: 1048576 }, { path: 'direct' }, { platform: 'x' });
    assert.strictEqual(ds.role, 'sender'); assert(ds.sender && !ds.receiver); assert.strictEqual(ds.sender.fileReadMs.totalMs, 10);
    assert.strictEqual(ds.sender.bufferedAmount.peakKB, 900); assert.strictEqual(ds.connection.path, 'direct'); assert.strictEqual(ds.timelinePerSecond.length, 3);
    const dr = diagnostics(snap, { role: 'receiver', avgMBps: 1, secs: 2, received: 1048576 }, {}, {});
    assert(dr.receiver && !dr.sender); assert.strictEqual(dr.receiver.sha256VerifyMs.totalMs, 5);
    perf.reset(); perf.on = false; perf.sample(0, 0); perf.sample(1000, 5);   // sampler is only ever called by bench.js; off => nothing else touched
    perf.reset();
  });
  console.log(`\n${passed} unit tests passed`);
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
