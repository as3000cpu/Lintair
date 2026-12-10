// Lintair end-to-end benchmark (real Chromium, two contexts, loopback; needs Playwright, like tests/e2e.test.js). Usage:
//   (optional) MSG=65536   forces the sender's DataChannel message size via the hidden ?bench=1&msg= override
//   PLAN='[[fileMB,count,reps],...]' LABEL=name node bench.js <projectDir>
// Reports total time, MB/s, CPU seconds (renderer task time via CDP), peak JS heap, connection type, integrity (single file).
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto'), http = require('http');
const { chromium } = require('playwright');
const DIR = process.argv[2]; const LABEL = process.env.LABEL || path.basename(DIR);
const PORT = 20000 + Math.floor(Math.random() * 20000); const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-bench-')); const MB = 1048576;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mkfile = (name, size) => { const p = path.join(TMP, name); const fd = fs.openSync(p, 'w'); let l = size; while (l > 0) { const n = Math.min(l, 8 * MB); fs.writeSync(fd, crypto.randomBytes(n)); l -= n; } fs.closeSync(fd); return p; };
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const INIT = () => {
  window.__pcs = [];
  const PC = window.RTCPeerConnection; window.RTCPeerConnection = function (...a) { const p = new PC(...a); window.__pcs.push(p); return p; }; window.RTCPeerConnection.prototype = PC.prototype;
};
const { execSync } = require('child_process');
const rssMB = () => { try { return execSync('ps -eo rss=,comm=').toString().split('\n').filter(l => /chrom|headless/i.test(l)).reduce((a, l) => a + (parseInt(l, 10) || 0), 0) / 1024; } catch { return 0; } };
const median = a => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

(async () => {
  const srv = spawn(process.execPath, [path.join(DIR, 'server.js')], { env: { ...process.env, PORT: String(PORT), STUN_URLS: '', MAX_RECEIVERS: '3', RATE_LIMIT_MULTIPLIER: '50' }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await new Promise((res, rej) => http.get(BASE + '/healthz', r => { r.resume(); res(); }).on('error', rej)); break; } catch { await sleep(100); } }
  const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
  const device = async () => { const ctx = await browser.newContext({ acceptDownloads: true }); await ctx.addInitScript(INIT); const page = await ctx.newPage(); const cdp = await ctx.newCDPSession(page); await cdp.send('Performance.enable'); return { ctx, page, cdp }; };
  const metrics = async d => { const { metrics } = await d.cdp.send('Performance.getMetrics'); const m = {}; for (const x of metrics) m[x.name] = x.value; return m; };
  const plan = process.env.PLAN ? JSON.parse(process.env.PLAN) : [[16, 1, 3], [64, 1, 3], [200, 1, 3]];
  const all = [];
  console.log(`\n### ${LABEL}\n| files | run | time s | MB/s | recv CPU s | send CPU s | peak JS heap R/S MB | peak RSS Δ MB | conn | integrity |\n|---|---|---|---|---|---|---|---|---|---|`);
  for (const [mb, count, reps] of plan) {
    const rows = [];
    for (let rep = 1; rep <= reps; rep++) {
      const fl = Array.from({ length: count }, (_, i) => mkfile(`b${mb}-${i}.bin`, Math.round(mb * MB))); const f = fl[0];
      const S = await device(), R = await device();
      await S.page.goto(BASE + '/send' + (process.env.MSG ? '?bench=1&msg=' + process.env.MSG : '')); await S.page.setInputFiles('#fileInput', fl); await S.page.click('#createBtn');
      await S.page.waitForFunction(() => document.querySelector('#shareUrl').value.includes('#'), null, { timeout: 15000 });
      const link = await S.page.inputValue('#shareUrl');
      await R.page.goto(link); await R.page.click('#joinBtn'); await R.page.waitForSelector('#offer:not([hidden])', { timeout: 20000 });
      const dl = []; R.page.on('download', d => dl.push(d));
      const m0r = await metrics(R), m0s = await metrics(S); let peakR = m0r.JSHeapUsedSize, peakS = m0s.JSHeapUsedSize; let polling = true; const rss0 = rssMB(); let peakRss = rss0;
      const poller = (async () => { while (polling) { peakRss = Math.max(peakRss, rssMB()); try { peakR = Math.max(peakR, (await metrics(R)).JSHeapUsedSize); peakS = Math.max(peakS, (await metrics(S)).JSHeapUsedSize); } catch { /* ignore */ } await sleep(150); } })();
      const t0 = Date.now(); await R.page.click('#acceptBtn');
      await R.page.waitForFunction(() => /Transfer complete/.test(document.querySelector('#recvLabel').textContent), null, { timeout: 400000, polling: 50 });
      const secs = (Date.now() - t0) / 1000; polling = false; await poller;
      const m1r = await metrics(R), m1s = await metrics(S); await sleep(700); const msgSeen = process.env.MSG ? await S.page.evaluate(() => window.__lintairBench && window.__lintairBench.transfers[0] && window.__lintairBench.transfers[0].msg) : null;
      const cpuR = m1r.TaskDuration - m0r.TaskDuration, cpuS = m1s.TaskDuration - m0s.TaskDuration;
      const ct = await R.page.evaluate(async () => { const pc = window.__pcs[window.__pcs.length - 1]; const st = await pc.getStats(); let t = '?'; const by = {}; st.forEach(r => by[r.id] = r); st.forEach(r => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') t = (by[r.localCandidateId]?.candidateType) + '/' + (by[r.remoteCandidateId]?.candidateType); }); return t; });
      let ok = count > 1 ? 'n/a (multi)' : '—';
      if (count === 1) { const t1 = Date.now(); while (!dl.length && Date.now() - t1 < 15000) await sleep(100); if (dl.length) { const p = path.join(TMP, 'out.bin'); await dl[0].saveAs(p); ok = sha(p) === sha(f) ? 'identical' : 'MISMATCH'; fs.unlinkSync(p); } }
      const row = { mb, count, rep, secs, mbs: mb * count / secs, cpuR, cpuS, heapR: peakR / MB, heapS: peakS / MB, rss: peakRss - rss0, ct, ok, msgSeen }; rows.push(row); all.push(row);
      console.log(`| ${count} × ${mb} MB | ${rep} | ${secs.toFixed(1)} | ${row.mbs.toFixed(1)} | ${cpuR.toFixed(2)} | ${cpuS.toFixed(2)} | ${row.heapR.toFixed(0)}/${row.heapS.toFixed(0)} | ${row.rss.toFixed(0)} | ${ct} | ${ok} |`);
      await S.ctx.close(); await R.ctx.close(); for (const x of fl) fs.unlinkSync(x);
    }
    if (rows.length > 1) console.log(`| **${count} × ${mb} MB median** | | ${median(rows.map(r => r.secs)).toFixed(1)} | **${median(rows.map(r => r.mbs)).toFixed(1)}** | ${median(rows.map(r => r.cpuR)).toFixed(2)} | ${median(rows.map(r => r.cpuS)).toFixed(2)} | ${median(rows.map(r => r.heapR)).toFixed(0)}/${median(rows.map(r => r.heapS)).toFixed(0)} | ${median(rows.map(r => r.rss)).toFixed(0)} | | |`);
  }
  fs.writeFileSync(process.env.OUT_JSON || path.join(os.tmpdir(), `lintair-bench-${LABEL}.json`), JSON.stringify(all, null, 1));
  await browser.close(); srv.kill(); fs.rmSync(TMP, { recursive: true, force: true });
})().catch(e => { console.error(e); process.exit(1); });
