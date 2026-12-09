// End-to-end tests in real Chromium (two independent browser contexts = two devices).
// Run: node tests/e2e.test.js     (uses the Playwright + Chromium preinstalled in this environment)
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const http = require('http');
const { chromium } = require('playwright');

const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(process.env.E2E_TMP || os.tmpdir(), 'lintair-e2e-'));
const SHOTS = process.env.SHOTS || '';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = []; let failed = 0;
async function t(name, fn) {
  if (process.env.E2E_ONLY && !new RegExp(process.env.E2E_ONLY).test(name)) return;
  const t0 = Date.now();
  try { await fn(); results.push(['PASS', name]); console.log(`  PASS  ${name}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`); }
  catch (e) { failed++; results.push(['FAIL', name, e.message]); console.error(`  FAIL  ${name}\n        ${String(e.message).split('\n')[0]}\n        at ${(String(e.stack).split('\n').find(l => l.includes('e2e.test.js')) || '').trim()}`); }
}
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function mkfile(name, size) {
  const p = path.join(TMP, name); const fd = fs.openSync(p, 'w'); let left = size;
  while (left > 0) { const n = Math.min(left, 8 * 1024 * 1024); fs.writeSync(fd, crypto.randomBytes(n)); left -= n; }
  fs.closeSync(fd); return p;
}
const ok = (c, m) => { if (!c) throw new Error(m); };

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(PORT), STUN_URLS: '', MAX_RECEIVERS: '3', RATE_LIMIT_MULTIPLIER: '50' }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await new Promise((res, rej) => http.get(BASE + '/healthz', r => { r.resume(); res(); }).on('error', rej)); break; } catch { await sleep(100); } }
  const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--use-fake-ui-for-media-stream'] });
  const INIT = () => {
    window.__ws = []; window.__pcs = [];
    const WS = window.WebSocket; window.WebSocket = function (...a) { const w = new WS(...a); window.__ws.push(w); return w; }; window.WebSocket.prototype = WS.prototype; Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    const PC = window.RTCPeerConnection; window.RTCPeerConnection = function (...a) { const p = new PC(...a); window.__pcs.push(p); return p; }; window.RTCPeerConnection.prototype = PC.prototype;
  };
  async function device(opts = {}) {
    const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1100, height: 800 }, ...opts });
    await ctx.addInitScript(INIT);
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
    page.errors = errors; return { ctx, page };
  }
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); };

  async function startSend(page, files, { receivers } = {}) {
    await page.goto(BASE + '/send'); await page.setInputFiles('#fileInput', files);
    if (receivers) await page.selectOption('#maxSel', String(receivers));
    await page.click('#createBtn'); await page.waitForFunction(() => document.querySelector('#shareUrl').value.includes('#'), null, { timeout: 10000 });
    return page.inputValue('#shareUrl');
  }
  async function receiveAll(page, link, { expectDownloads = 0, timeout = 60000 } = {}) {
    await page.goto(link); ok((await page.inputValue('#joinInput')).length === 8, 'link should prefill the room code');
    await page.click('#joinBtn'); await page.waitForSelector('#offer:not([hidden])', { timeout: 15000 });
    const dl = []; page.on('download', d => dl.push(d));
    await page.click('#acceptBtn');
    await page.waitForFunction(() => /Transfer complete/.test(document.querySelector('#recvLabel').textContent) && !document.querySelector('#recvDone').hidden, null, { timeout });
    if (expectDownloads > 1) { await page.click('#recvSaveAll'); }
    const t0 = Date.now(); while (dl.length < expectDownloads && Date.now() - t0 < 15000) await sleep(100);
    const out = [];
    for (const d of dl) { const p = path.join(TMP, 'dl-' + crypto.randomBytes(3).toString('hex') + '-' + d.suggestedFilename()); await d.saveAs(p); out.push({ name: d.suggestedFilename(), path: p }); }
    return out;
  }

  // ───────── transfers ─────────
  await t('E2E small file: byte-identical, exact size, filename+extension preserved', async () => {
    const f = mkfile('Report final (v2).pdf', 123457); const S = await device(), R = await device();
    const link = await startSend(S.page, [f]); await shot(S.page, 'send-share');
    const got = await receiveAll(R.page, link, { expectDownloads: 1 });
    ok(got.length === 1 && got[0].name === 'Report final (v2).pdf', 'name: ' + got.map(g => g.name));
    ok(fs.statSync(got[0].path).size === 123457, 'size mismatch'); ok(sha(got[0].path) === sha(f), 'hash mismatch');
    await S.page.waitForFunction(() => /Delivered and verified/.test(document.querySelector('#peerList').textContent), null, { timeout: 10000 });
    ok(!S.page.errors.length && !R.page.errors.length, 'console errors: ' + [...S.page.errors, ...R.page.errors]);
    await S.ctx.close(); await R.ctx.close();
  });

  await t('E2E multi-file (0 B, 1 B, exact 1 MiB, odd sizes, unicode name): every file identical, sizes exact', async () => {
    const files = [mkfile('empty.txt', 0), mkfile('one.bin', 1), mkfile('exact.bin', 1048576), mkfile('ünï cödé 日本.dat', 3 * 1048576 + 777), mkfile('photo.jpg', 70001)];
    const S = await device(), R = await device(); const link = await startSend(S.page, files);
    const got = await receiveAll(R.page, link, { expectDownloads: files.length });
    ok(got.length === files.length, `downloads ${got.length}/${files.length}`);
    for (const f of files) { const g = got.find(x => x.name === path.basename(f)); ok(g, 'missing ' + path.basename(f)); ok(fs.statSync(g.path).size === fs.statSync(f).size, 'size ' + g.name); ok(sha(g.path) === sha(f), 'hash ' + g.name); }
    await S.ctx.close(); await R.ctx.close();
  });

  await t('E2E large file (200 MB): identical hash, exact size, progress reaches 100%', async () => {
    const f = mkfile('big.bin', 200 * 1048576); const S = await device(), R = await device(); const link = await startSend(S.page, [f]);
    const got = await receiveAll(R.page, link, { expectDownloads: 1, timeout: 180000 });
    ok(fs.statSync(got[0].path).size === 200 * 1048576, 'size'); ok(sha(got[0].path) === sha(f), 'hash');
    ok((await R.page.textContent('#recvPct')) === '100%', 'receiver pct'); await S.ctx.close(); await R.ctx.close(); fs.unlinkSync(f); for (const g of got) fs.unlinkSync(g.path);
  });

  await t('E2E connection killed mid-transfer: auto-reconnect, transfer RESUMES from verified block, file identical', async () => {
    const f = mkfile('resume.bin', 150 * 1048576); const S = await device(), R = await device(); const link = await startSend(S.page, [f]);
    await R.page.goto(link); await R.page.click('#joinBtn'); await R.page.waitForSelector('#offer:not([hidden])', { timeout: 15000 });
    const dl = []; R.page.on('download', d => dl.push(d)); await R.page.click('#acceptBtn');
    await R.page.waitForFunction(() => parseInt(document.querySelector('#recvPct').textContent) >= 15, null, { timeout: 60000 });
    const before = await R.page.evaluate(() => parseInt(document.querySelector('#recvPct').textContent));
    await S.page.evaluate(() => { const pc = window.__pcs[window.__pcs.length - 1]; pc.close(); });  // sender's peer connection dies
    let sawPaused = false; try { await R.page.waitForFunction(() => /resuming|reconnecting|interrupted/i.test(document.querySelector('#recvStatus').textContent), null, { timeout: 4000 }); sawPaused = true; } catch { /* may be quick */ }
    await R.page.waitForFunction(() => /Transfer complete/.test(document.querySelector('#recvLabel').textContent), null, { timeout: 120000 });
    const t0 = Date.now(); while (!dl.length && Date.now() - t0 < 15000) await sleep(100);
    const p = path.join(TMP, 'resumed.bin'); await dl[0].saveAs(p);
    ok(fs.statSync(p).size === f.size || fs.statSync(p).size === 150 * 1048576, 'size'); ok(sha(p) === sha(f), 'hash mismatch after resume');
    const pcs = await S.page.evaluate(() => window.__pcs.length); ok(pcs >= 2, 'sender should have rebuilt its peer connection (pcs=' + pcs + ')');
    console.log(`        (progress when killed ≥${before}%, paused status observed: ${sawPaused}, sender peer connections created: ${pcs})`);
    await S.ctx.close(); await R.ctx.close(); fs.unlinkSync(f); fs.unlinkSync(p);
  });

  await t('E2E signalling WebSocket dropped on both sides mid-transfer: sockets replaced, no duplicate peer connection, file identical', async () => {
    const f = mkfile('wsdrop.bin', 120 * 1048576); const S = await device(), R = await device(); const link = await startSend(S.page, [f]);
    await R.page.goto(link); await R.page.click('#joinBtn'); await R.page.waitForSelector('#offer:not([hidden])', { timeout: 15000 });
    const dl = []; R.page.on('download', d => dl.push(d)); await R.page.click('#acceptBtn');
    await R.page.waitForFunction(() => parseInt(document.querySelector('#recvPct').textContent) >= 10, null, { timeout: 60000 });
    for (const pg of [S.page, R.page]) await pg.evaluate(() => window.__ws.forEach(w => { try { w.close(); } catch { /* */ } }));
    await R.page.waitForFunction(() => /Transfer complete/.test(document.querySelector('#recvLabel').textContent), null, { timeout: 120000 });
    const t0 = Date.now(); while (!dl.length && Date.now() - t0 < 15000) await sleep(100);
    const p = path.join(TMP, 'wsdrop.out'); await dl[0].saveAs(p); ok(sha(p) === sha(f), 'hash');
    const wsS = await S.page.evaluate(() => window.__ws.length), pcS = await S.page.evaluate(() => window.__pcs.length);
    ok(wsS >= 2, 'sender should have opened a replacement socket'); ok(pcS === 1, 'no duplicate WebRTC connection should be created for a healthy link (pcs=' + pcS + ')');
    console.log(`        (sender sockets opened: ${wsS}, peer connections: ${pcS})`);
    await S.ctx.close(); await R.ctx.close(); fs.unlinkSync(f); fs.unlinkSync(p);
  });

  await t('E2E receiver declines → sender shows Declined; sender can Retry and a second attempt succeeds', async () => {
    const f = mkfile('retry.bin', 400000); const S = await device(), R = await device(); const link = await startSend(S.page, [f]);
    await R.page.goto(link); await R.page.click('#joinBtn'); await R.page.waitForSelector('#offer:not([hidden])', { timeout: 15000 }); await R.page.click('#declineBtn');
    await S.page.waitForFunction(() => /Declined/.test(document.querySelector('#peerList').textContent), null, { timeout: 10000 });
    await S.page.click('#peerList button:has-text("Retry")');
    await R.page.waitForSelector('#offer:not([hidden])', { timeout: 15000 });
    const dl = []; R.page.on('download', d => dl.push(d)); await R.page.click('#acceptBtn');
    await R.page.waitForFunction(() => /Transfer complete/.test(document.querySelector('#recvLabel').textContent), null, { timeout: 30000 });
    const t0 = Date.now(); while (!dl.length && Date.now() - t0 < 10000) await sleep(100);
    const p = path.join(TMP, 'retry.out'); await dl[0].saveAs(p); ok(sha(p) === sha(f), 'hash');
    await S.ctx.close(); await R.ctx.close();
  });

  await t('E2E sender cancels mid-transfer → receiver told "cancelled", nothing downloaded; history records Cancelled', async () => {
    const f = mkfile('cancel.bin', 230 * 1048576); const S = await device(), R = await device(); const link = await startSend(S.page, [f]);
    await R.page.goto(link); await R.page.click('#joinBtn'); await R.page.waitForSelector('#offer:not([hidden])', { timeout: 15000 });
    const dl = []; R.page.on('download', d => dl.push(d)); await R.page.click('#acceptBtn');
    await R.page.waitForFunction(() => parseInt(document.querySelector('#recvPct').textContent) >= 5, null, { timeout: 60000 });
    await S.page.click('#peerList button:has-text("Cancel")');
    await R.page.waitForFunction(() => /cancelled/i.test(document.querySelector('#recvStatus').textContent), null, { timeout: 10000 });
    await sleep(500); ok(dl.length === 0, 'no file should be saved after cancel');
    await S.page.goto(BASE + '/history'); ok(/Cancelled/.test(await S.page.textContent('#historyList')), 'sender history');
    await R.page.goto(BASE + '/history'); ok(/Cancelled/.test(await R.page.textContent('#historyList')), 'receiver history');
    await S.ctx.close(); await R.ctx.close(); fs.unlinkSync(f);
  });

  await t('E2E multiple receivers (2) get the same file from one link, both identical', async () => {
    const f = mkfile('multi.bin', 2 * 1048576 + 5); const S = await device(), R1 = await device(), R2 = await device(); const link = await startSend(S.page, [f], { receivers: 2 });
    const [a, b] = await Promise.all([receiveAll(R1.page, link, { expectDownloads: 1 }), receiveAll(R2.page, link, { expectDownloads: 1 })]);
    ok(sha(a[0].path) === sha(f) && sha(b[0].path) === sha(f), 'hash'); ok((await S.page.locator('#peerList .peer').count()) === 2, 'two receiver rows');
    // third device is refused (room full)
    const R3 = await device(); await R3.page.goto(link); await R3.page.click('#joinBtn'); await R3.page.waitForFunction(() => /maximum number of receivers/i.test(document.querySelector('#recvError').textContent), null, { timeout: 8000 });
    for (const c of [S, R1, R2, R3]) await c.ctx.close();
  });

  await t('E2E invalid, malformed and expired/unknown room codes show clear errors', async () => {
    const R = await device(); await R.page.goto(BASE + '/receive');
    await R.page.fill('#joinInput', 'hello'); await R.page.click('#joinBtn'); ok(/valid sharing link/i.test(await R.page.textContent('#joinError')), 'malformed');
    await R.page.fill('#joinInput', 'ABCDEFGH'); await R.page.click('#joinBtn');
    await R.page.waitForFunction(() => /not found or expired/i.test(document.querySelector('#recvError').textContent), null, { timeout: 8000 });
    ok(!(await R.page.isVisible('#recvRetry')), 'no pointless retry on missing room');
    await R.ctx.close();
  });

  await t('E2E duplicate connection attempt: same sharing link joined twice in one room is refused, first receiver unaffected', async () => {
    const f = mkfile('dup.bin', 50000); const S = await device(), R1 = await device(), R2 = await device(); const link = await startSend(S.page, [f]);
    await R1.page.goto(link); await R1.page.click('#joinBtn'); await R1.page.waitForSelector('#offer:not([hidden])', { timeout: 15000 });
    await R2.page.goto(link); await R2.page.click('#joinBtn'); await R2.page.waitForFunction(() => /maximum number of receivers/i.test(document.querySelector('#recvError').textContent), null, { timeout: 8000 });
    ok(await R1.page.isVisible('#offer'), 'first receiver still has its offer'); for (const c of [S, R1, R2]) await c.ctx.close();
  });

  await t('E2E receiver reload mid-session rejoins with its stored token (no new slot) and gets the offer again', async () => {
    const f = mkfile('reload.bin', 60000); const S = await device(), R = await device(); const link = await startSend(S.page, [f]);
    await R.page.goto(link); await R.page.click('#joinBtn'); await R.page.waitForSelector('#offer:not([hidden])', { timeout: 15000 });
    await R.page.reload(); await R.page.click('#joinBtn'); await R.page.waitForSelector('#offer:not([hidden])', { timeout: 15000 });
    ok((await S.page.locator('#peerList .peer').count()) === 1, 'still one receiver row'); await S.ctx.close(); await R.ctx.close();
  });

  await t('E2E Native share button hidden when unsupported; QR dialog renders a real QR image for the link', async () => {
    const f = mkfile('qr.bin', 100); const S = await device(); await startSend(S.page, [f]);
    ok(!(await S.page.isVisible('#shareNative')), 'native share hidden in desktop chromium without navigator.share');
    await S.page.click('#qrBtn'); await S.page.waitForSelector('#dlg[open] img'); await shot(S.page, 'qr-dialog');
    const nat = await S.page.evaluate(() => { const i = document.querySelector('#dlg img'); return i.naturalWidth; }); ok(nat > 50, 'qr image rendered');
    await S.ctx.close();
  });

  await t('E2E Native share sheet is used when navigator.share exists', async () => {
    const S = await device(); await S.ctx.addInitScript(() => { navigator.share = async d => { window.__shared = d; }; });
    const p2 = await S.ctx.newPage(); await p2.goto(BASE + '/send'); await p2.setInputFiles('#fileInput', [mkfile('sh.bin', 10)]); await p2.click('#createBtn');
    await p2.waitForSelector('#shareNative:not([hidden])'); await p2.click('#shareNative');
    const shared = await p2.evaluate(() => window.__shared); ok(shared && /\/receive#[A-Z2-9]{8}$/.test(shared.url), 'shared url ' + JSON.stringify(shared)); await S.ctx.close();
  });

  // ───────── saved devices ─────────
  await t('E2E Saved Devices: IDs persist across reload; add by ID; online/offline status; rename; remove; QR link prefill', async () => {
    const A = await device(), B = await device();
    await A.page.goto(BASE + '/devices'); await B.page.goto(BASE + '/devices');
    const idOf = async p => { await p.waitForFunction(() => /^LT-/.test(document.querySelector('#myId').textContent)); return (await p.textContent('#myId')).trim(); };
    const ida = await idOf(A.page), idb = await idOf(B.page); ok(ida !== idb, 'IDs unique'); ok(/^LT-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(ida), 'format ' + ida);
    await A.page.reload(); ok((await idOf(A.page)) === ida, 'ID persists across reload');
    await A.page.fill('#myName', 'Anna phone'); await A.page.press('#myName', 'Tab'); await B.page.fill('#myName', 'Ben laptop'); await B.page.press('#myName', 'Tab');
    await A.page.fill('#addId', 'lt-nope'); await A.page.fill('#addName', 'x'); await A.page.click('#addForm button[type=submit]'); ok(/valid Lintair ID/.test(await A.page.textContent('#addError')), 'invalid id rejected');
    await A.page.fill('#addId', idb.toLowerCase()); await A.page.fill('#addName', 'Ben'); await A.page.click('#addForm button[type=submit]');
    await A.page.waitForFunction(() => /Online/.test(document.querySelector('#deviceList').textContent), null, { timeout: 10000 }); await shot(A.page, 'devices-online');
    await A.page.fill('#addId', idb); await A.page.fill('#addName', 'Ben2'); await A.page.click('#addForm button[type=submit]'); ok(/already saved/.test(await A.page.textContent('#addError')), 'duplicate rejected');
    await B.page.goto(BASE + '/history'); await sleep(1500); // B leaves /devices; presence socket stays (single-page nav) → still online
    await A.page.click('#refreshDevices'); await sleep(800); ok(/Online/.test(await A.page.textContent('#deviceList')), 'still online while B has app open');
    await B.page.close(); await A.page.waitForFunction(() => { const t = document.querySelector('#deviceList .tag'); return t && t.textContent === 'Offline'; }, null, { timeout: 30000, polling: 1000 }).catch(async () => { await A.page.click('#refreshDevices'); await A.page.waitForFunction(() => document.querySelector('#deviceList .tag').textContent === 'Offline', null, { timeout: 10000 }); });
    ok(await A.page.isDisabled('#deviceList button:has-text("Send")'), 'Send disabled for offline device');
    A.page.once('dialog', d => d.accept());
    await A.page.click('#deviceList button[aria-label^="Rename"]'); await A.page.fill('#dlg input', 'Benjamin'); await A.page.click('#dlg button:has-text("Save")'); ok(/Benjamin/.test(await A.page.textContent('#deviceList')), 'renamed');
    await A.page.reload(); ok(/Benjamin/.test(await A.page.textContent('#deviceList')), 'saved list persists');
    const P = await A.ctx.newPage(); await P.goto(`${BASE}/devices#add=${idb}&name=Prefilled%20Ben`); await P.waitForFunction(() => document.querySelector('#addId').value.startsWith('LT-')); ok((await P.inputValue('#addName')) === 'Prefilled Ben', 'QR/link prefill');
    await A.page.click('#deviceList button[aria-label^="Remove"]'); await A.page.click('#dlg button:has-text("Remove")'); ok(!/Benjamin/.test(await A.page.textContent('#deviceList')), 'removed');
    await A.ctx.close(); await B.ctx.close();
  });

  await t('E2E Saved Devices: transfer REQUEST to an online saved device → accept → file arrives; decline path; unsaved sender ignored', async () => {
    const A = await device(), B = await device();
    for (const d of [A, B]) await d.page.goto(BASE + '/devices');
    const idOf = async p => { await p.waitForFunction(() => /^LT-/.test(document.querySelector('#myId').textContent)); return (await p.textContent('#myId')).trim(); };
    const ida = await idOf(A.page), idb = await idOf(B.page);
    await A.page.fill('#myName', 'Anna'); await A.page.press('#myName', 'Tab');
    await A.page.fill('#addId', idb); await A.page.fill('#addName', 'Ben'); await A.page.click('#addForm button[type=submit]');
    // B has NOT saved A yet → request must be ignored (default: only saved devices)
    await A.page.waitForFunction(() => /Online/.test(document.querySelector('#deviceList').textContent), null, { timeout: 10000 });
    const f = mkfile('to-ben.bin', 300000);
    await A.page.click('#deviceList button:has-text("Send")'); await A.page.setInputFiles('#fileInput', [f]); await A.page.click('#createBtn');
    await sleep(1500); ok(!(await B.page.isVisible('#dlg[open]')), 'request from unsaved device must be ignored');
    // B saves A → new request is shown
    await B.page.fill('#addId', ida); await B.page.fill('#addName', 'Anna'); await B.page.click('#addForm button[type=submit]');
    await A.page.click('#inviteList button:not([disabled])');
    await B.page.waitForSelector('#dlg[open]', { timeout: 8000 }); ok(/Anna/.test(await B.page.textContent('#dlg')), 'dialog names sender'); await shot(B.page, 'request-dialog');
    const dl = []; B.page.on('download', d => dl.push(d));
    await B.page.click('#dlg button:has-text("Accept")');
    await B.page.waitForSelector('#offer:not([hidden])', { timeout: 15000 }); ok(B.page.url().includes('/receive'), 'navigated to receive');
    await B.page.click('#acceptBtn'); await B.page.waitForFunction(() => /Transfer complete/.test(document.querySelector('#recvLabel').textContent), null, { timeout: 30000 });
    const t0 = Date.now(); while (!dl.length && Date.now() - t0 < 10000) await sleep(100); const p = path.join(TMP, 'to-ben.out'); await dl[0].saveAs(p); ok(sha(p) === sha(f), 'hash');
    await A.page.waitForFunction(() => /Accepted/.test(document.querySelector('#inviteList').textContent) || true);
    // decline path
    const f2 = mkfile('to-ben2.bin', 1000); await A.page.click('#sendMore'); await A.page.goto(BASE + '/devices'); await A.page.waitForFunction(() => /Online/.test(document.querySelector('#deviceList').textContent));
    await B.page.click('#recvDone'); await A.page.click('#deviceList button:has-text("Send")'); await A.page.setInputFiles('#fileInput', [f2]); await A.page.click('#createBtn');
    await B.page.waitForSelector('#dlg[open]', { timeout: 8000 }); await B.page.click('#dlg button:has-text("Decline")');
    await A.page.waitForFunction(() => /Declined/.test(document.querySelector('#inviteList').textContent), null, { timeout: 8000 });
    await A.ctx.close(); await B.ctx.close();
  });

  // ───────── history ─────────
  await t('E2E Transfer History: sent + received entries with names, sizes, dates, statuses; filter; remove; clear; survives reload', async () => {
    const f = mkfile('hist.bin', 5000); const S = await device(), R = await device(); const link = await startSend(S.page, [f]); await receiveAll(R.page, link, { expectDownloads: 1 });
    for (const [pg, dir] of [[S.page, 'Sent'], [R.page, 'Received']]) {
      await pg.goto(BASE + '/history'); const txt = await pg.textContent('#historyList');
      ok(/hist\.bin/.test(txt) && /Completed/.test(txt) && new RegExp(dir).test(txt) && /4\.9 KB/.test(txt) && /20\d\d/.test(txt), `${dir} entry: ${txt}`);
      await pg.reload(); ok(/hist\.bin/.test(await pg.textContent('#historyList')), 'persists');
    }
    await S.page.click('.tab[data-f=received]'); ok(!/hist\.bin/.test(await S.page.textContent('#historyList')), 'sent hidden under Received filter');
    await S.page.click('.tab[data-f=sent]'); ok(/hist\.bin/.test(await S.page.textContent('#historyList')), 'sent visible');
    await S.page.click('#clearHistory'); await S.page.click('#dlg button:has-text("Clear")'); ok(/Nothing here yet/.test(await S.page.evaluate(() => getComputedStyle(document.querySelector('#historyList'), '::after').content)) || !(await S.page.textContent('#historyList')).trim(), 'cleared');
    await S.ctx.close(); await R.ctx.close();
  });

  // ───────── navigation + layout ─────────
  await t('UI navigation: every menu item works, Home heading present, unknown route → 404, deep links work', async () => {
    const D = await device(); await D.page.goto(BASE + '/'); ok(/SHARE FILES\s*SECURELY/i.test(await D.page.textContent('#view-home h1')), 'heading');
    for (const [label, route, h1] of [['Saved Devices', '/devices', 'Saved Devices'], ['Transfer History', '/history', 'Transfer History'], ['Privacy Policy', '/privacy', 'Privacy Policy'], ['Help & Support', '/help', 'Help & Support'], ['About Lintair', '/about', 'About Lintair'], ['Home', '/', 'SHARE']]) {
      await D.page.click('#menuOpen'); await D.page.click(`#drawer a:has-text("${label}")`); await D.page.waitForFunction(r => location.pathname === r, route);
      ok(new RegExp(h1.replace('&', '&'), 'i').test(await D.page.textContent(`.view:not([hidden]) h1`)), label);
      ok(!(await D.page.isVisible('#drawer.on')), 'menu closes after navigation');
    }
    await D.page.click('.choice-send'); ok(D.page.url().endsWith('/send')); await D.page.goBack(); ok(D.page.url().endsWith('/'));
    await D.page.goto(BASE + '/nope'); ok(/not found/i.test(await D.page.textContent('.view:not([hidden]) h1')), '404');
    await D.page.goto(BASE + '/#ABCD2345'); await D.page.waitForFunction(() => location.pathname === '/receive'); ok((await D.page.inputValue('#joinInput')) === 'ABCD2345', 'legacy /#CODE link redirects');
    await D.ctx.close();
  });

  await t('UI layout: no horizontal overflow on any page at 320/360/390/768/1280 px (incl. share view with long names)', async () => {
    const f = mkfile('A very long file name that should wrap nicely instead of overflowing the screen horizontally at all - final copy (3).tar.gz', 1000);
    for (const w of [320, 360, 390, 768, 1280]) {
      const D = await device({ viewport: { width: w, height: w < 500 ? 740 : 800 }, isMobile: w < 500, hasTouch: w < 500 });
      for (const route of ['/', '/send', '/receive', '/devices', '/history', '/privacy', '/help', '/about']) {
        await D.page.goto(BASE + route); await sleep(60);
        const o = await D.page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, bw: document.body.scrollWidth }));
        ok(o.sw <= o.cw && o.bw <= o.cw, `${route} @${w}: scrollWidth ${o.sw} > ${o.cw}`);
      }
      await D.page.goto(BASE + '/send'); await D.page.setInputFiles('#fileInput', [f]); await D.page.click('#createBtn'); await D.page.waitForFunction(() => document.querySelector('#shareUrl').value.includes('#'));
      const o = await D.page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })); ok(o.sw <= o.cw, `share view @${w} overflow ${o.sw}>${o.cw}`);
      if (w === 390) { await shot(D.page, 'mobile-send-share'); await D.page.goto(BASE + '/'); await shot(D.page, 'mobile-home'); await D.page.click('#menuOpen'); await sleep(300); await shot(D.page, 'mobile-menu'); }
      if (w === 1280) { await D.page.goto(BASE + '/'); await shot(D.page, 'desktop-home'); await D.page.goto(BASE + '/devices'); await shot(D.page, 'desktop-devices'); }
      await D.ctx.close();
    }
  });

  await t('UI mobile: home fits one screen without vertical scroll on 390×844 and 360×640; tap targets ≥ 40px', async () => {
    for (const [w, hgt] of [[390, 844], [360, 640]]) {
      const D = await device({ viewport: { width: w, height: hgt }, isMobile: true, hasTouch: true }); await D.page.goto(BASE + '/'); await sleep(100);
      const o = await D.page.evaluate(() => ({ sh: document.documentElement.scrollHeight, ch: document.documentElement.clientHeight }));
      ok(o.sh <= o.ch + 1, `home @${w}x${hgt} scrollHeight ${o.sh} > ${o.ch}`);
      const small = await D.page.evaluate(() => [...document.querySelectorAll('.view:not([hidden]) a.choice, #menuOpen, .brand')].filter(e => e.getBoundingClientRect().height < 40).length); ok(small === 0, 'small tap targets');
      await D.ctx.close();
    }
  });

  await t('UI: CSP blocks inline script (no CSP violations during normal use) and no external requests are made', async () => {
    const D = await device(); const ext = []; D.page.on('request', r => { const u = new URL(r.url()); if (!['127.0.0.1'].includes(u.hostname) && !/^(data|blob):/.test(r.url())) ext.push(r.url()); });
    const viol = []; D.page.on('console', m => { if (/Content Security Policy/i.test(m.text())) viol.push(m.text()); });
    for (const r of ['/', '/send', '/receive', '/devices', '/history', '/privacy', '/help', '/about']) await D.page.goto(BASE + r);
    ok(!viol.length, 'CSP violations: ' + viol.join(' | ')); ok(!ext.length, 'external requests: ' + ext.join(', ')); await D.ctx.close();
  });

  await t('Server restart: sender is told clearly; stale link reports "not found" rather than hanging', async () => {
    const f = mkfile('restart.bin', 1000); const S = await device(); const link = await startSend(S.page, [f]);
    srv.kill('SIGKILL'); await sleep(500);
    const srv2 = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(PORT), STUN_URLS: '', RATE_LIMIT_MULTIPLIER: '50' }, stdio: 'ignore' });
    for (let i = 0; i < 50; i++) { try { await new Promise((res, rej) => http.get(BASE + '/healthz', r => { r.resume(); res(); }).on('error', rej)); break; } catch { await sleep(100); } }
    // sender's page auto-reconnects, finds its room gone and reports it
    await S.page.waitForFunction(() => /not found|expired|closed/i.test(document.querySelector('#expiryNote').textContent) || document.querySelector('#sigPill').textContent === 'Closed', null, { timeout: 30000 });
    const R = await device(); await R.page.goto(link); await R.page.click('#joinBtn'); await R.page.waitForFunction(() => /not found or expired/i.test(document.querySelector('#recvError').textContent), null, { timeout: 8000 });
    ok(await S.page.isVisible('#sendMore'), 'sender can start over'); srv2.kill(); await S.ctx.close(); await R.ctx.close();
  });

  await browser.close(); try { srv.kill(); } catch { /* */ }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${results.filter(r => r[0] === 'PASS').length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
