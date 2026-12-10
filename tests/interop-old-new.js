// Old vs new transfer.js in all four sender/receiver pairings, incl. resume.  node tests/interop-old-new.js <oldProjectDir> <newProjectDir>
const assert = require('assert'), crypto = require('crypto'), path = require('path'); const { pathToFileURL } = require('url');
const [OLD, NEW] = process.argv.slice(2); const imp = (d, f) => import(pathToFileURL(path.join(d, 'assets', 'js', f)).href);
class Link { constructor() { this.peer = null; this.open = true; this.onmessage = null; this.count = 0; this.dropAfter = Infinity; }
  async drain() { await new Promise(r => setImmediate(r)); }
  send(d) { if (!this.open) throw new Error('closed'); if (++this.count > this.dropAfter) { this.close(); throw new Error('closed'); } const data = typeof d === 'string' ? d : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength); const p = this.peer; setImmediate(() => { if (p.open && p.onmessage) p.onmessage(data); }); }
  close() { this.open = false; this.peer.open = false; } }
const pair = () => { const a = new Link(), b = new Link(); a.peer = b; b.peer = a; return [a, b]; };
const wait = (c, ms = 30000) => new Promise((res, rej) => { const t0 = Date.now(); const i = setInterval(() => { if (c()) { clearInterval(i); res(); } else if (Date.now() - t0 > ms) { clearInterval(i); rej(new Error('timeout')); } }, 5); });
const sha = async b => crypto.createHash('sha256').update(Buffer.from(await b.arrayBuffer())).digest('hex');
(async () => {
  const O = await imp(OLD, 'transfer.js'), N = await imp(NEW, 'transfer.js'); const files = [new File([crypto.randomBytes(0)], 'e'), new File([crypto.randomBytes(5 * 1048576 + 321)], 'a.bin'), new File([crypto.randomBytes(777)], 'b.bin')];
  for (const [sn, S, rn, R] of [['old', O, 'old', O], ['old', O, 'new', N], ['new', N, 'old', O], ['new', N, 'new', N]]) {
    for (const resume of [false, true]) {
      const sender = new S.Sender(files.map(f => ({ file: f })), 'tid' + Math.random().toString(36).slice(2, 10), () => {}); const recv = new R.Receiver(); const out = {}; recv.emit = (e, d) => { if (e === 'file') out[d.id] = d; };
      let [a, b] = pair(); a.chunkSize = 256 * 1024; // only a NEW sender looks at this; an old sender ignores it
      if (resume) a.dropAfter = sn === 'old' ? 3 * 65 + 10 : 22; // dies after ~2-3 verified blocks
      const wire = (a, b) => { a.onmessage = d => sender.onMessage(a, d); b.onmessage = d => recv.onMessage(b, d); recv.attach(b); sender.attach(a); };
      wire(a, b); await wait(() => recv.state === 'offered'); await recv.accept();
      let resumedFrom = 0; if (resume) { await wait(() => !a.open); sender.detach(a); recv.detach(b); resumedFrom = recv.files[1].verified + (recv.files[0].done ? 0 : 0); assert(recv.state === 'paused' && resumedFrom > 0, 'partial progress kept: ' + resumedFrom); const [c, d] = pair(); c.chunkSize = 256 * 1024; wire(c, d); }
      await wait(() => sender.state === 'completed' && recv.state === 'completed');
      for (let i = 0; i < files.length; i++) assert.strictEqual(await sha(out[i].blob), await sha(files[i]), `file ${i}`);
      console.log(`PASS  ${sn} sender → ${rn} receiver${resume ? ' (dropped mid-transfer, resumed on a new channel from a verified block)' : ''}: ${files.length} files byte-identical`);
    }
  }
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
