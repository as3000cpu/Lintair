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

  console.log(`\n${passed} unit tests passed`);
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
