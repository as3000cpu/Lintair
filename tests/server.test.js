// Spawns the real server and exercises HTTP + WebSocket behaviour. Run: node tests/server.test.js
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const assert = require('assert');

const PORT = 20000 + Math.floor(Math.random() * 20000);
const HOST = `127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let passed = 0, failed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log('  ok  ' + name); } catch (e) { failed++; console.error('FAIL  ' + name + '\n  ', e.message); } }

function get(p, headers = {}) {
  return new Promise((res, rej) => http.get({ host: '127.0.0.1', port: PORT, path: p, headers }, r => { let b = []; r.on('data', c => b.push(c)); r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: Buffer.concat(b) })); }).on('error', rej));
}
function client(opts = {}) {
  const ws = new WebSocket(`ws://${HOST}/ws`, { headers: { Origin: `http://${HOST}`, ...(opts.headers || {}) } });
  ws.q = []; ws.waiters = [];
  ws.on('message', d => { const m = JSON.parse(d); const i = ws.waiters.findIndex(w => w.pred(m)); if (i >= 0) { const [w] = ws.waiters.splice(i, 1); w.res(m); } else ws.q.push(m); });
  ws.next = (pred = () => true, ms = 3000) => new Promise((res, rej) => {
    const i = ws.q.findIndex(pred); if (i >= 0) return res(ws.q.splice(i, 1)[0]);
    const w = { pred, res }; ws.waiters.push(w); setTimeout(() => { const k = ws.waiters.indexOf(w); if (k >= 0) { ws.waiters.splice(k, 1); rej(new Error('timeout waiting for message')); } }, ms);
  });
  ws.json = o => ws.send(JSON.stringify(o));
  return new Promise((res, rej) => { ws.on('open', () => res(ws)); ws.on('error', rej); ws.on('unexpected-response', (_, r) => rej(new Error('HTTP ' + r.statusCode))); });
}
const type = ty => m => m.type === ty;

async function identity(srv) {
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = kp.publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  return { raw, pub: raw.toString('base64url'), id: srv.deviceIdFromPub(raw), priv: kp.privateKey };
}

(async () => {
  const srvLib = require('../server.js'); // only for deviceIdFromPub (does not listen when imported)
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(PORT), ROOM_TTL_SECONDS: '2', DISCONNECT_GRACE_SECONDS: '600', MAX_RECEIVERS: '3' }, stdio: 'inherit' });
  for (let i = 0; i < 50; i++) { try { await get('/healthz'); break; } catch { await sleep(100); } }

  await t('HTTP: index served with security headers + CSP', async () => {
    const r = await get('/'); assert.strictEqual(r.status, 200);
    assert(/Lintair/.test(r.body.toString())); assert(r.headers['content-security-policy'].includes("default-src 'self'"));
    assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
    for (const p of ['/receive', '/devices', '/history', '/privacy', '/help', '/about', '/send']) assert.strictEqual((await get(p)).status, 200, p);
  });
  await t('HTTP: server source, package files, dotfiles and traversal are NOT served', async () => {
    for (const p of ['/server.js', '/package.json', '/package-lock.json', '/node_modules/ws/package.json', '/tests/unit.test.js', '/assets/../server.js', '/assets/%2e%2e/server.js', '/assets/.gitkeep', '/%2e%2e/%2e%2e/etc/passwd', '/assets/..%2fserver.js'])
      assert([400, 403, 404].includes((await get(p)).status), p + ' leaked');
    assert((await get('/server.js')).body.toString().includes('createServer') === false);
  });
  await t('HTTP: assets served with correct types; gzip + ETag 304', async () => {
    const r = await get('/assets/js/app.js', { 'Accept-Encoding': 'gzip' }); assert.strictEqual(r.status, 200);
    assert(/javascript/.test(r.headers['content-type'])); assert.strictEqual(r.headers['content-encoding'], 'gzip');
    assert.strictEqual((await get('/assets/js/app.js', { 'If-None-Match': r.headers.etag })).status, 304);
    assert.strictEqual((await get('/assets/lintair-logo-128.png')).headers['content-type'], 'image/png');
  });
  await t('HTTP: /api/config and /healthz; POST rejected', async () => {
    const c = JSON.parse((await get('/api/config')).body); assert(Array.isArray(c.iceServers) && c.maxReceivers === 3 && c.turnConfigured === false);
    assert.strictEqual(JSON.parse((await get('/healthz')).body).ok, true);
    await new Promise((res, rej) => { const rq = http.request({ host: '127.0.0.1', port: PORT, path: '/', method: 'POST' }, r => { assert.strictEqual(r.statusCode, 405); r.resume(); res(); }); rq.on('error', rej); rq.end(); });
  });
  await t('WS: foreign Origin rejected; same-origin and no-Origin accepted', async () => {
    await assert.rejects(client({ headers: { Origin: 'https://evil.example' } }), /403/);
    (await client()).close();
    const ws = new WebSocket(`ws://${HOST}/ws`); await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); }); ws.close();
    await assert.rejects(new Promise((res, rej) => { const w = new WebSocket(`ws://${HOST}/other`, { headers: { Origin: `http://${HOST}` } }); w.on('open', res); w.on('error', rej); }));
  });

  let room, token, rToken, peerId, A, B;
  await t('room: create → join → signalling relayed both ways', async () => {
    A = await client(); B = await client();
    A.json({ type: 'create', ttl: 3600, maxReceivers: 1 });
    const c = await A.next(type('created')); room = c.room; token = c.resumeToken;
    assert(/^[A-HJ-NP-Z2-9]{8}$/.test(room)); assert(/^[0-9a-f]{64}$/.test(token));
    B.json({ type: 'join', room: room.toLowerCase() });
    const j = await B.next(type('joined')); rToken = j.receiverToken; peerId = j.peerId; assert.strictEqual(j.senderOnline, true);
    assert.strictEqual((await A.next(type('peer-joined'))).peerId, peerId);
    A.json({ type: 'signal', to: peerId, data: { type: 'offer', sdp: 'x' } });
    assert.strictEqual((await B.next(type('signal'))).data.sdp, 'x');
    B.json({ type: 'signal', data: { candidate: 'c' } });
    const s = await A.next(type('signal')); assert.strictEqual(s.from, peerId); assert.strictEqual(s.data.candidate, 'c');
  });
  await t('room: file metadata never needed by server — oversize/invalid signals rejected', async () => {
    A.json({ type: 'signal', to: peerId, data: 'string' }); assert.strictEqual((await A.next(type('error'))).code, 'BAD_REQUEST');
    A.json({ type: 'signal', to: peerId, data: { sdp: 'x'.repeat(20000) } }); assert.strictEqual((await A.next(type('error'))).code, 'BAD_REQUEST');
  });
  await t('room: full room refuses a second receiver (maxReceivers=1)', async () => {
    const C = await client(); C.json({ type: 'join', room }); assert.strictEqual((await C.next(type('error'))).code, 'ROOM_FULL'); C.close();
  });
  await t('room: invalid / unknown codes rejected', async () => {
    const C = await client(); for (const bad of ['ZZZZZZZZ', 'abc', '', 'AAAAAAA0', null, { a: 1 }]) { C.json({ type: 'join', room: bad }); assert.strictEqual((await C.next(type('error'))).code, 'ROOM_NOT_FOUND'); } C.close();
  });
  await t('reconnect: wrong token refused; correct token replaces the stale socket; receiver is told', async () => {
    const X = await client(); X.json({ type: 'reconnect', room, token: 'f'.repeat(64) }); const e = await X.next(type('error')); assert.strictEqual(e.code, 'BAD_TOKEN'); assert.strictEqual(e.fatal, true); X.close();
    const A2 = await client(); A2.json({ type: 'reconnect', room, token });
    const r = await A2.next(type('reconnected')); assert.strictEqual(r.peers.length, 1);
    await new Promise(res => A.on('close', res)); // old socket was closed by the server
    assert.strictEqual((await B.next(type('sender-reconnected'))).type, 'sender-reconnected');
    assert.strictEqual((await A2.next(type('peer-joined'))).peerId, peerId);
    A = A2;
  });
  await t('reconnect-receiver: only with its own peerId+token; replaces stale socket; no duplicate slot', async () => {
    const Y = await client(); Y.json({ type: 'reconnect-receiver', room, peerId, token: token }); assert.strictEqual((await Y.next(type('error'))).code, 'BAD_TOKEN'); Y.close();
    const B2 = await client(); B2.json({ type: 'reconnect-receiver', room, peerId, token: rToken });
    assert.strictEqual((await B2.next(type('receiver-reconnected'))).peerId, peerId);
    assert.strictEqual((await A.next(type('peer-joined'))).peerId, peerId);
    const C = await client(); C.json({ type: 'join', room }); assert.strictEqual((await C.next(type('error'))).code, 'ROOM_FULL'); C.close(); // still 1 slot used, not 2
    B = B2;
  });
  await t('sender offline/online is announced to the receiver', async () => {
    A.close(); const m = await B.next(type('sender-offline')); assert(m.gracePeriod > 0);
    A = await client(); A.json({ type: 'reconnect', room, token }); await A.next(type('reconnected'));
  });
  await t('kick removes a receiver; leave by receiver frees the slot', async () => {
    A.json({ type: 'kick', peerId }); const e = await B.next(type('error')); assert.strictEqual(e.code, 'KICKED');
    const C = await client(); C.json({ type: 'join', room }); const j = await C.next(type('joined')); assert(j.peerId !== peerId);
    C.json({ type: 'leave' }); assert.strictEqual((await A.next(m => m.type === 'peer-left' && m.peerId === j.peerId, 3000)).peerId, j.peerId);
  });
  await t('expiry: room created with default 2s TTL stops accepting joins and reconnects', async () => {
    const S1 = await client(); S1.json({ type: 'create' }); const c = await S1.next(type('created'));
    assert(c.expiresAt - Date.now() <= 2100);
    await sleep(2300);
    const J = await client(); J.json({ type: 'join', room: c.room }); assert.strictEqual((await J.next(type('error'))).code, 'ROOM_NOT_FOUND');
    const R = await client(); R.json({ type: 'reconnect', room: c.room, token: c.resumeToken }); assert.strictEqual((await R.next(type('error'))).code, 'ROOM_NOT_FOUND');
    [S1, J, R].forEach(w => w.close());
  });
  await t('rate limiting: rapid join attempts are throttled', async () => {
    const C = await client(); let limited = false;
    for (let i = 0; i < 40 && !limited; i++) { C.json({ type: 'join', room: 'ABCDEFGH' }); const e = await C.next(type('error')); if (e.code === 'RATE_LIMITED') limited = true; }
    assert(limited, 'no RATE_LIMITED after 40 joins'); C.close();
  });
  await t('malformed frames do not crash the server', async () => {
    const C = await client(); C.send('not json'); assert.strictEqual((await C.next(type('error'))).code, 'BAD_REQUEST');
    C.send('[]'); C.send('{"type":5}'); C.json({ type: 'nonsense' }); C.json({ type: 'ping', t: 1 }); assert.strictEqual((await C.next(type('pong'))).t, 1); C.close();
    assert.strictEqual((await get('/healthz')).status, 200);
  });

  // presence / saved devices
  const sign = (id, nonce) => crypto.sign('sha256', Buffer.from('lintair-presence-v1:' + nonce), { key: id.priv, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  async function login(id, visible = true, forgedWith) {
    const w = await client(); w.json({ type: 'presence-hello', pub: id.pub }); const ch = await w.next(type('presence-challenge'));
    w.json({ type: 'presence-auth', sig: sign(forgedWith || id, ch.nonce), visible, name: 'Test <b>' }); return w;
  }
  const D1 = await identity(srvLib), D2 = await identity(srvLib), EVIL = await identity(srvLib);
  await t('presence: valid signature → online, ID derived from key', async () => {
    const w = await login(D1); const ok = await w.next(type('presence-ok')); assert.strictEqual(ok.id, D1.id); w.close();
  });
  await t('presence: forged signature (claiming someone else\'s key) is rejected', async () => {
    const w = await login(D1, true, EVIL); assert.strictEqual((await w.next(type('error'))).code, 'AUTH_FAILED');
    w.json({ type: 'presence-query', ids: [D1.id] }); assert.strictEqual((await w.next(type('error'))).code, 'AUTH_REQUIRED'); w.close();
  });
  await t('presence: online query, hidden devices, and a full request → accept flow', async () => {
    const w1 = await login(D1); await w1.next(type('presence-ok'));
    const w2 = await login(D2); await w2.next(type('presence-ok'));
    w1.json({ type: 'presence-query', ids: [D2.id, 'LT-AAAA-AAAA-AAAA'] }); assert.deepStrictEqual((await w1.next(type('presence-status'))).online, [D2.id]);
    w2.json({ type: 'presence-set', visible: false }); await w2.next(type('presence-set-ok')); await sleep(30);
    w1.json({ type: 'presence-query', ids: [D2.id] }); assert.deepStrictEqual((await w1.next(type('presence-status'))).online, []);
    w2.json({ type: 'presence-set', visible: true }); await w2.next(type('presence-set-ok'));
    const S2 = await client(); S2.json({ type: 'create' }); const c = await S2.next(type('created'));
    // a request with the wrong room token is refused (can't invite devices into someone else's room)
    w1.json({ type: 'device-request', reqId: 'req-bad-01', to: D2.id, room: c.room, roomToken: 'a'.repeat(64), name: 'x' }); assert.strictEqual((await w1.next(type('error'))).code, 'BAD_REQUEST');
    w1.json({ type: 'device-request', reqId: 'req-good-01', to: D2.id, room: c.room, roomToken: c.resumeToken, name: 'Anna <script>' });
    assert.strictEqual((await w1.next(type('device-request-status'))).status, 'delivered');
    const req = await w2.next(type('device-request')); assert.strictEqual(req.from, D1.id); assert.strictEqual(req.room, c.room); assert(!/[<>]/.test(req.fromName));
    w2.json({ type: 'device-response', reqId: 'req-good-01', accept: true });
    const res = await w1.next(type('device-request-result')); assert.strictEqual(res.status, 'accepted');
    w2.json({ type: 'device-response', reqId: 'req-good-01', accept: false }); // replay ignored
    w1.json({ type: 'device-request', reqId: 'req-off-0001', to: 'LT-AAAA-AAAA-AAAA', room: c.room, roomToken: c.resumeToken });
    assert.strictEqual((await w1.next(type('device-request-status'))).status, 'offline');
    [w1, w2, S2].forEach(w => w.close());
  });
  await t('presence: a third device cannot answer someone else\'s request', async () => {
    const w1 = await login(D1), w2 = await login(D2), w3 = await login(EVIL); for (const w of [w1, w2, w3]) await w.next(type('presence-ok'));
    const S3 = await client(); S3.json({ type: 'create' }); const c = await S3.next(type('created'));
    w1.json({ type: 'device-request', reqId: 'req-steal-01', to: D2.id, room: c.room, roomToken: c.resumeToken }); await w1.next(type('device-request-status')); await w2.next(type('device-request'));
    w3.json({ type: 'device-response', reqId: 'req-steal-01', accept: true });
    await assert.rejects(w1.next(type('device-request-result'), 400)); [w1, w2, w3, S3].forEach(w => w.close());
  });

  child.kill('SIGTERM'); await sleep(200);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
