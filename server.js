'use strict';
/*
 * Lintair signalling + static server.
 *
 * What this server does:
 *   - serves the static frontend (index.html + /assets) from an allow-list
 *   - relays WebRTC signalling (SDP / ICE) between a sender and its receivers
 *   - keeps short-lived, in-memory room records (code, tokens, expiry, who is online)
 *   - keeps an in-memory "presence" table so saved devices can see each other online
 *     and send transfer *requests* (device identity is proven with an ECDSA key)
 *
 * What it never does: receive, store or relay file bytes, file names or file sizes.
 * Everything is in memory; a restart drops all rooms (clients are told and can start again).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');

// ───────────────────────── configuration (all optional env vars) ─────────────────────────
const env = process.env;
const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };
const PORT = int(env.PORT, 8080);
const ROOT = __dirname;
const ASSETS = path.join(ROOT, 'assets');

const MAX_TTL = int(env.MAX_ROOM_TTL_SECONDS, 24 * 3600) * 1000;
const DEFAULT_TTL = Math.min(int(env.ROOM_TTL_SECONDS, 3600) * 1000, MAX_TTL);
const TTL_OPTIONS = [900, 3600, 6 * 3600, 24 * 3600].map(s => s * 1000).filter(ms => ms <= MAX_TTL);
if (!TTL_OPTIONS.includes(DEFAULT_TTL)) TTL_OPTIONS.push(DEFAULT_TTL);
TTL_OPTIONS.sort((a, b) => a - b);
const MAX_RECEIVERS_LIMIT = int(env.MAX_RECEIVERS, 5);
const DISCONNECT_GRACE = int(env.DISCONNECT_GRACE_SECONDS, 600) * 1000;
const MAX_ROOMS = int(env.MAX_ROOMS, 5000);
const MAX_ROOMS_PER_IP = int(env.MAX_ROOMS_PER_IP, 20);
const MAX_CONN_PER_IP = int(env.MAX_CONNECTIONS_PER_IP, 40);
const HEARTBEAT_INTERVAL = 25 * 1000;
const REQUEST_TTL = 2 * 60 * 1000;
// Proxy handling: behind Render (or any reverse proxy) the client IP comes from headers.
const TRUST_PROXY = env.TRUST_PROXY ? env.TRUST_PROXY !== '0' : !!env.RENDER;
const PROXY_HOPS = int(env.TRUST_PROXY_HOPS, 1);
const RATE_MULT = Math.max(1, Number(env.RATE_LIMIT_MULTIPLIER) || 1); // ops/test knob: scales every rate limit (default 1)
const ALLOWED_ORIGINS = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

const STUN_URLS = env.STUN_URLS !== undefined
  ? env.STUN_URLS.split(',').map(s => s.trim()).filter(Boolean)
  : ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'];
const TURN_URLS = (env.TURN_URLS || '').split(',').map(s => s.trim()).filter(Boolean);

function iceServers() {
  const list = [];
  if (STUN_URLS.length) list.push({ urls: STUN_URLS });
  if (TURN_URLS.length) {
    if (env.TURN_SECRET) {
      // coturn "use-auth-secret" style short-lived credentials
      const username = `${Math.floor(Date.now() / 1000) + 3600}:lintair`;
      const credential = crypto.createHmac('sha1', env.TURN_SECRET).update(username).digest('base64');
      list.push({ urls: TURN_URLS, username, credential });
    } else if (env.TURN_USERNAME && env.TURN_CREDENTIAL) {
      list.push({ urls: TURN_URLS, username: env.TURN_USERNAME, credential: env.TURN_CREDENTIAL });
    } else {
      list.push({ urls: TURN_URLS }); // TURN without auth (e.g. private network)
    }
  }
  return list;
}

// ───────────────────────── small helpers ─────────────────────────
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 symbols, no 0/O/1/I
const ROOM_RE = /^[A-HJ-NP-Z2-9]{8}$/;
const DEVICE_RE = /^LT-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const b64u = buf => Buffer.from(buf).toString('base64url');

function makeRoomCode() {
  let c = '';
  for (let i = 0; i < 8; i++) c += ROOM_ALPHABET[crypto.randomInt(ROOM_ALPHABET.length)];
  return c;
}
const makeToken = () => crypto.randomBytes(32).toString('hex');
const makePeerId = () => crypto.randomBytes(6).toString('hex');
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
// Device ID = first 60 bits of SHA-256(raw P-256 public key), written in the room alphabet.
function deviceIdFromPub(raw) {
  const h = crypto.createHash('sha256').update(raw).digest();
  let bits = 0n;
  for (let i = 0; i < 8; i++) bits = (bits << 8n) | BigInt(h[i]);
  bits >>= 4n; // 64 -> 60 bits
  let s = '';
  for (let i = 11; i >= 0; i--) s += ROOM_ALPHABET[Number((bits >> BigInt(i * 5)) & 31n)];
  return `LT-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}
function publicKeyFromRaw(raw) {
  return crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33, 65)) },
    format: 'jwk'
  });
}
const cleanLabel = (s, max = 40) =>
  String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

// token-bucket rate limiter
class Limiter {
  constructor() { this.map = new Map(); }
  take(key, cap, perSec, cost = 1) {
    cap *= RATE_MULT; perSec *= RATE_MULT;
    const now = Date.now();
    let b = this.map.get(key);
    if (!b) { b = { t: cap, at: now }; this.map.set(key, b); }
    b.t = Math.min(cap, b.t + (now - b.at) / 1000 * perSec);
    b.at = now;
    if (b.t < cost) return false;
    b.t -= cost;
    return true;
  }
  sweep() { const now = Date.now(); for (const [k, b] of this.map) if (now - b.at > 10 * 60 * 1000) this.map.delete(k); }
}
const limiter = new Limiter();

function clientIp(req) {
  if (TRUST_PROXY) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf.trim();
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (xff.length) return xff[Math.max(0, xff.length - PROXY_HOPS)];
  }
  return req.socket.remoteAddress || 'unknown';
}

// ───────────────────────── static files (allow-list) ─────────────────────────
const SPA_ROUTES = new Set(['/', '/send', '/receive', '/devices', '/history', '/privacy', '/help', '/about']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json'
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.json', '.webmanifest']);
const fileCache = new Map(); // abs path -> { mtimeMs, size, data, etag, gzip }

function securityHeaders(req) {
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
    'Content-Security-Policy': [
      "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: blob:",
      "connect-src 'self' ws: wss:", "font-src 'self'", "object-src 'none'", "base-uri 'none'",
      "form-action 'self'", "frame-ancestors 'none'", "worker-src 'self' blob:"
    ].join('; ')
  };
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto === 'https') h['Strict-Transport-Security'] = 'max-age=31536000';
  return h;
}

function sendJson(req, res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...securityHeaders(req), ...extra });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function serveFile(req, res, abs, status = 200) {
  fs.stat(abs, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, securityHeaders(req)); return res.end('Not found'); }
    const ext = path.extname(abs).toLowerCase();
    let entry = fileCache.get(abs);
    const finish = e => {
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache', // always revalidate (ETag) so JS modules never get out of sync
        ETag: e.etag, Vary: 'Accept-Encoding', ...securityHeaders(req)
      };
      if (req.headers['if-none-match'] === e.etag) { res.writeHead(304, headers); return res.end(); }
      let body = e.data;
      if (e.gzip && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) { body = e.gzip; headers['Content-Encoding'] = 'gzip'; }
      headers['Content-Length'] = body.length;
      res.writeHead(status, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (entry && entry.mtimeMs === st.mtimeMs && entry.size === st.size) return finish(entry);
    fs.readFile(abs, (e2, data) => {
      if (e2) { res.writeHead(404, securityHeaders(req)); return res.end('Not found'); }
      entry = {
        mtimeMs: st.mtimeMs, size: st.size, data,
        etag: '"' + crypto.createHash('sha1').update(data).digest('hex').slice(0, 20) + '"',
        gzip: COMPRESSIBLE.has(ext) && data.length > 1024 ? zlib.gzipSync(data) : null
      };
      if (data.length < 2 * 1024 * 1024) fileCache.set(abs, entry);
      finish(entry);
    });
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end(); }
  let pathname;
  try { pathname = decodeURIComponent((req.url || '/').split('?')[0]); }
  catch { res.writeHead(400); return res.end('Bad request'); }
  if (pathname.includes('\0')) { res.writeHead(400); return res.end('Bad request'); }

  if (pathname === '/healthz') return sendJson(req, res, 200, { ok: true, rooms: rooms.size });
  if (pathname === '/api/config') {
    if (!limiter.take('cfg:' + clientIp(req), 30, 0.5)) return sendJson(req, res, 429, { error: 'Too many requests' });
    return sendJson(req, res, 200, {
      iceServers: iceServers(),
      roomTtlOptions: TTL_OPTIONS.map(ms => ms / 1000),
      defaultRoomTtl: DEFAULT_TTL / 1000,
      maxReceivers: MAX_RECEIVERS_LIMIT,
      turnConfigured: TURN_URLS.length > 0
    });
  }
  if (pathname === '/favicon.ico') return serveFile(req, res, path.join(ASSETS, 'favicon-32.png'));
  if (SPA_ROUTES.has(pathname.replace(/\/+$/, '') || '/')) return serveFile(req, res, path.join(ROOT, 'index.html'));
  if (pathname.startsWith('/assets/')) {
    const abs = path.resolve(ASSETS, '.' + pathname.slice('/assets'.length));
    const rel = path.relative(ASSETS, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep).some(p => p.startsWith('.'))) {
      res.writeHead(403, securityHeaders(req)); return res.end('Forbidden');
    }
    return serveFile(req, res, abs);
  }
  // Unknown page URL: let the app render its own 404 view (still an HTTP 404). Anything with a file extension is a plain 404.
  if (!path.extname(pathname) && String(req.headers.accept || '').includes('text/html')) return serveFile(req, res, path.join(ROOT, 'index.html'), 404);
  res.writeHead(404, securityHeaders(req)); res.end('Not found');
});

// ───────────────────────── state ─────────────────────────
const rooms = new Map();          // code -> room
const presence = new Map();       // deviceId -> Set<ws>
const requests = new Map();       // reqId -> { from, to, room, created, sockets:Set<ws>, done }
const connsPerIp = new Map();

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const reject = (code, msg) => { socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
  const p = (req.url || '/').split('?')[0];
  if (p !== '/' && p !== '/ws') return reject(404, 'Not Found');
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host.toLowerCase() === String(req.headers.host || '').toLowerCase(); } catch { /* invalid */ }
    if (!ok && ALLOWED_ORIGINS.includes(origin.toLowerCase())) ok = true;
    if (!ok) return reject(403, 'Forbidden');
  }
  const ip = clientIp(req);
  if (!limiter.take('conn:' + ip, 30, 0.5)) return reject(429, 'Too Many Requests');
  if ((connsPerIp.get(ip) || 0) >= MAX_CONN_PER_IP) return reject(429, 'Too Many Requests');
  wss.handleUpgrade(req, socket, head, ws => { ws.ip = ip; wss.emit('connection', ws, req); });
});

function send(ws, msg) {
  if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(msg)); } catch { /* socket closing */ } }
}
const err = (ws, code, message, extra = {}) => send(ws, { type: 'error', code, message, ...extra });
const online = ws => !!ws && ws.readyState === 1;
const getRoom = code => { const r = rooms.get(String(code || '').toUpperCase()); return r && Date.now() < r.expiresAt ? r : null; };
const peerList = room => [...room.receivers.values()].map(p => ({ peerId: p.id, online: online(p.ws) }));

// ───────────────────────── room logic ─────────────────────────
function detach(ws) {
  const room = ws.room;
  if (!room) return;
  ws.room = null;
  if (ws.role === 'sender' && room.sender === ws) {
    room.sender = null; room.senderGoneAt = Date.now();
    for (const p of room.receivers.values()) send(p.ws, { type: 'sender-offline', gracePeriod: DISCONNECT_GRACE });
  } else if (ws.role === 'receiver') {
    const p = room.receivers.get(ws.peerId);
    if (p && p.ws === ws) { p.ws = null; p.goneAt = Date.now(); send(room.sender, { type: 'receiver-offline', peerId: p.id }); }
  }
}

function destroyRoom(room, code, message) {
  rooms.delete(room.id);
  const targets = [room.sender, ...[...room.receivers.values()].map(p => p.ws)];
  for (const ws of targets) {
    if (!ws) continue;
    send(ws, { type: 'error', code, message });
    ws.room = null;
    try { ws.close(4001, code); } catch { /* ignore */ }
  }
}

function handleRoomMessage(ws, msg) {
  const ip = ws.ip;
  switch (msg.type) {
    case 'create': {
      if (!limiter.take('create:' + ip, 8, 1 / 20)) return err(ws, 'RATE_LIMITED', 'Too many rooms created. Please wait a moment.');
      let mine = 0; for (const r of rooms.values()) if (r.ip === ip) mine++;
      if (mine >= MAX_ROOMS_PER_IP) return err(ws, 'RATE_LIMITED', 'Too many open rooms from your network.');
      if (rooms.size >= MAX_ROOMS) return err(ws, 'SERVER_BUSY', 'The server is busy. Try again shortly.');
      if (ws.room) detach(ws);
      let ttl = Number(msg.ttl) * 1000;
      if (!TTL_OPTIONS.includes(ttl)) ttl = DEFAULT_TTL;
      let maxReceivers = parseInt(msg.maxReceivers, 10);
      if (!(maxReceivers >= 1)) maxReceivers = 1;
      maxReceivers = Math.min(maxReceivers, MAX_RECEIVERS_LIMIT);
      let id; do { id = makeRoomCode(); } while (rooms.has(id));
      const now = Date.now();
      const room = { id, token: makeToken(), ip, created: now, expiresAt: now + ttl, ttl, maxReceivers, sender: null, senderGoneAt: null, receivers: new Map() };
      rooms.set(id, room);
      ws.room = room; ws.role = 'sender'; room.sender = ws;
      return send(ws, { type: 'created', room: id, resumeToken: room.token, expiresAt: room.expiresAt, maxReceivers });
    }

    case 'join': {
      if (!limiter.take('join:' + ip, 15, 0.2)) return err(ws, 'RATE_LIMITED', 'Too many attempts. Wait a few seconds and try again.');
      const code = String(msg.room || '').toUpperCase();
      const room = ROOM_RE.test(code) ? getRoom(code) : null;
      if (!room) return err(ws, 'ROOM_NOT_FOUND', 'Room not found or expired. Check the code or ask for a new link.');
      if (ws.room) detach(ws);
      // free slots held by receivers that have been gone for a while
      for (const [pid, p] of room.receivers) if (!online(p.ws) && p.goneAt && Date.now() - p.goneAt > DISCONNECT_GRACE) { room.receivers.delete(pid); send(room.sender, { type: 'peer-left', peerId: pid }); }
      if (room.receivers.size >= room.maxReceivers) return err(ws, 'ROOM_FULL', 'This room already has the maximum number of receivers.');
      const peer = { id: makePeerId(), token: makeToken(), ws, joinedAt: Date.now(), goneAt: null };
      room.receivers.set(peer.id, peer);
      ws.room = room; ws.role = 'receiver'; ws.peerId = peer.id;
      send(ws, { type: 'joined', room: room.id, peerId: peer.id, receiverToken: peer.token, senderOnline: online(room.sender), expiresAt: room.expiresAt });
      send(room.sender, { type: 'peer-joined', peerId: peer.id });
      return;
    }

    case 'reconnect': { // sender
      if (!limiter.take('rc:' + ip, 30, 0.5)) return err(ws, 'RATE_LIMITED', 'Too many attempts.');
      const room = getRoom(msg.room);
      if (!room) return err(ws, 'ROOM_NOT_FOUND', 'Room not found or expired. Create a new link.', { fatal: true });
      if (!safeEqual(msg.token, room.token)) return err(ws, 'BAD_TOKEN', 'Could not verify this sender session.', { fatal: true });
      if (!room.sender && room.senderGoneAt && Date.now() - room.senderGoneAt > DISCONNECT_GRACE)
        return err(ws, 'ROOM_NOT_FOUND', 'The sender reconnection period expired. Create a new link.', { fatal: true });
      const old = room.sender;
      if (old && old !== ws) { old.room = null; try { old.close(4000, 'replaced'); } catch { /* ignore */ } }
      if (ws.room && ws.room !== room) detach(ws);
      ws.room = room; ws.role = 'sender'; room.sender = ws; room.senderGoneAt = null;
      send(ws, { type: 'reconnected', room: room.id, expiresAt: room.expiresAt, maxReceivers: room.maxReceivers, peers: peerList(room) });
      for (const p of room.receivers.values()) if (online(p.ws)) {
        send(p.ws, { type: 'sender-reconnected' });
        send(ws, { type: 'peer-joined', peerId: p.id });
      }
      return;
    }

    case 'reconnect-receiver': {
      if (!limiter.take('rc:' + ip, 30, 0.5)) return err(ws, 'RATE_LIMITED', 'Too many attempts.');
      const room = getRoom(msg.room);
      if (!room) return err(ws, 'ROOM_NOT_FOUND', 'Room not found or expired.', { fatal: true });
      const peer = room.receivers.get(String(msg.peerId || ''));
      if (!peer || !safeEqual(msg.token, peer.token)) return err(ws, 'BAD_TOKEN', 'Could not verify this receiver session. Rejoin using the sharing link.', { fatal: true });
      const old = peer.ws;
      if (old && old !== ws) { old.room = null; try { old.close(4000, 'replaced'); } catch { /* ignore */ } }
      if (ws.room && ws.room !== room) detach(ws);
      peer.ws = ws; peer.goneAt = null;
      ws.room = room; ws.role = 'receiver'; ws.peerId = peer.id;
      send(ws, { type: 'receiver-reconnected', room: room.id, peerId: peer.id, senderOnline: online(room.sender), expiresAt: room.expiresAt });
      send(room.sender, { type: 'peer-joined', peerId: peer.id });
      return;
    }

    case 'resync': { // receiver asks the sender to rebuild the peer connection
      const room = ws.room;
      if (!room || ws.role !== 'receiver') return;
      if (!limiter.take('rs:' + ws.peerId, 6, 0.1)) return;
      send(room.sender, { type: 'peer-joined', peerId: ws.peerId, resync: true });
      return;
    }

    case 'kick': {
      const room = ws.room;
      if (!room || ws.role !== 'sender' || room.sender !== ws) return;
      const p = room.receivers.get(String(msg.peerId || ''));
      if (!p) return;
      room.receivers.delete(p.id);
      if (p.ws) { send(p.ws, { type: 'error', code: 'KICKED', message: 'The sender removed this device from the room.', fatal: true }); p.ws.room = null; }
      send(ws, { type: 'peer-left', peerId: p.id });
      return;
    }

    case 'leave': {
      const room = ws.room;
      if (!room) return;
      if (ws.role === 'receiver') {
        room.receivers.delete(ws.peerId);
        send(room.sender, { type: 'peer-left', peerId: ws.peerId });
        ws.room = null;
      } else if (ws.role === 'sender' && room.sender === ws) {
        destroyRoom(room, 'ROOM_CLOSED', 'The sender closed this room.');
      }
      return;
    }

    case 'signal': {
      const room = ws.room;
      if (!room) return err(ws, 'NO_ROOM', 'Join a room first');
      const d = msg.data;
      if (!d || typeof d !== 'object' || JSON.stringify(d).length > 16 * 1024) return err(ws, 'BAD_REQUEST', 'Invalid signal');
      if (!limiter.take('sig:' + (ws.peerId || room.id), 200, 50)) return;
      if (ws.role === 'sender') {
        const p = room.receivers.get(String(msg.to || ''));
        if (p) send(p.ws, { type: 'signal', from: p.id, data: d });
      } else {
        send(room.sender, { type: 'signal', from: ws.peerId, data: d });
      }
      return;
    }
  }
}

// ───────────────────────── presence / saved devices ─────────────────────────
function addPresence(ws) {
  let set = presence.get(ws.device.id);
  if (!set) presence.set(ws.device.id, set = new Set());
  set.add(ws);
}
function removePresence(ws) {
  if (!ws.device) return;
  const set = presence.get(ws.device.id);
  if (set) { set.delete(ws); if (!set.size) presence.delete(ws.device.id); }
}
const visibleSockets = id => [...(presence.get(id) || [])].filter(s => online(s) && s.device && s.device.visible);

function handlePresenceMessage(ws, msg) {
  if (msg.type === 'presence-hello') {
    if (!limiter.take('ph:' + ws.ip, 20, 0.3)) return err(ws, 'RATE_LIMITED', 'Too many attempts.');
    let raw;
    try { raw = Buffer.from(String(msg.pub || ''), 'base64url'); } catch { raw = null; }
    if (!raw || raw.length !== 65 || raw[0] !== 4) return err(ws, 'BAD_REQUEST', 'Invalid device key');
    try { ws.pending = { raw, key: publicKeyFromRaw(raw), nonce: crypto.randomBytes(16).toString('base64url') }; }
    catch { return err(ws, 'BAD_REQUEST', 'Invalid device key'); }
    return send(ws, { type: 'presence-challenge', nonce: ws.pending.nonce });
  }
  if (msg.type === 'presence-auth') {
    const p = ws.pending;
    if (!p) return err(ws, 'BAD_REQUEST', 'No challenge pending');
    ws.pending = null;
    let ok = false;
    try {
      ok = crypto.verify('sha256', Buffer.from('lintair-presence-v1:' + p.nonce), { key: p.key, dsaEncoding: 'ieee-p1363' }, Buffer.from(String(msg.sig || ''), 'base64url'));
    } catch { ok = false; }
    if (!ok) return err(ws, 'AUTH_FAILED', 'Device verification failed');
    removePresence(ws);
    ws.device = { id: deviceIdFromPub(p.raw), visible: msg.visible !== false, name: cleanLabel(msg.name) };
    addPresence(ws);
    return send(ws, { type: 'presence-ok', id: ws.device.id });
  }
  if (!ws.device) return err(ws, 'AUTH_REQUIRED', 'Verify this device first');

  switch (msg.type) {
    case 'presence-set':
      if (typeof msg.visible === 'boolean') ws.device.visible = msg.visible;
      if (msg.name !== undefined) ws.device.name = cleanLabel(msg.name);
      return send(ws, { type: 'presence-set-ok', visible: ws.device.visible });

    case 'presence-query': {
      if (!limiter.take('pq:' + ws.device.id, 12, 0.5)) return err(ws, 'RATE_LIMITED', 'Slow down.');
      const ids = Array.isArray(msg.ids) ? msg.ids.slice(0, 50).filter(i => typeof i === 'string' && DEVICE_RE.test(i)) : [];
      return send(ws, { type: 'presence-status', online: ids.filter(id => visibleSockets(id).length > 0) });
    }

    case 'device-request': {
      const reqId = String(msg.reqId || '').slice(0, 32);
      const to = String(msg.to || '');
      if (!/^[A-Za-z0-9_-]{8,32}$/.test(reqId) || !DEVICE_RE.test(to) || to === ws.device.id) return err(ws, 'BAD_REQUEST', 'Invalid request', { reqId });
      if (!limiter.take('dr:' + ws.device.id, 6, 1 / 20)) return err(ws, 'RATE_LIMITED', 'Too many transfer requests. Wait a moment.', { reqId });
      const room = getRoom(msg.room);
      // Only the real owner of the room (holder of its secret token) can invite devices into it.
      if (!room || !safeEqual(msg.roomToken, room.token)) return err(ws, 'BAD_REQUEST', 'Room not found or not yours', { reqId });
      const targets = visibleSockets(to);
      if (!targets.length) return send(ws, { type: 'device-request-status', reqId, status: 'offline' });
      for (const [oid, r] of requests) if (r.from === ws.device.id && r.to === to && !r.done && Date.now() - r.created < REQUEST_TTL) { // supersede older: withdraw it from the recipient's screen
        r.done = true; for (const s of r.sockets) send(s, { type: 'device-request-closed', reqId: oid });
      }
      requests.set(reqId, { from: ws.device.id, to, room: room.id, created: Date.now(), sockets: new Set(targets), done: false });
      for (const t of targets) send(t, { type: 'device-request', reqId, from: ws.device.id, fromName: cleanLabel(msg.name) || null, room: room.id, expiresAt: Date.now() + REQUEST_TTL });
      return send(ws, { type: 'device-request-status', reqId, status: 'delivered' });
    }

    case 'device-response': {
      const r = requests.get(String(msg.reqId || ''));
      if (!r || r.done || r.to !== ws.device.id || !r.sockets.has(ws)) return;
      r.done = true;
      for (const s of r.sockets) if (s !== ws) send(s, { type: 'device-request-closed', reqId: msg.reqId });
      for (const s of presence.get(r.from) || []) if (online(s)) send(s, { type: 'device-request-result', reqId: msg.reqId, status: msg.accept ? 'accepted' : 'declined', by: ws.device.id });
      return;
    }
  }
}

// ───────────────────────── connection handling ─────────────────────────
wss.on('connection', ws => {
  connsPerIp.set(ws.ip, (connsPerIp.get(ws.ip) || 0) + 1);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw, isBinary) => {
    ws.isAlive = true;
    if (isBinary) return;
    if (!limiter.take('msg:' + ws.ip + ':' + (ws._id || (ws._id = crypto.randomBytes(4).toString('hex'))), 120, 40)) {
      err(ws, 'RATE_LIMITED', 'Too many messages'); return ws.close(1008, 'rate limit');
    }
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return err(ws, 'BAD_REQUEST', 'Invalid message'); }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return err(ws, 'BAD_REQUEST', 'Invalid message');
    if (msg.type === 'ping') return send(ws, { type: 'pong', t: msg.t });
    if (msg.type.startsWith('presence-') || msg.type.startsWith('device-')) return handlePresenceMessage(ws, msg);
    return handleRoomMessage(ws, msg);
  });
  const gone = () => {
    const n = (connsPerIp.get(ws.ip) || 1) - 1;
    if (n <= 0) connsPerIp.delete(ws.ip); else connsPerIp.set(ws.ip, n);
    detach(ws); removePresence(ws);
  };
  ws.on('close', gone);
  ws.on('error', () => { try { ws.terminate(); } catch { /* ignore */ } });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { ws.terminate(); }
  }
}, HEARTBEAT_INTERVAL);
heartbeat.unref();

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    if (now >= room.expiresAt) { destroyRoom(room, 'EXPIRED', 'This room has expired.'); continue; }
    if (!room.sender && room.senderGoneAt && now - room.senderGoneAt > DISCONNECT_GRACE) { destroyRoom(room, 'ROOM_CLOSED', 'The sender did not come back in time.'); continue; }
    for (const [pid, p] of room.receivers) if (!online(p.ws) && p.goneAt && now - p.goneAt > DISCONNECT_GRACE) { room.receivers.delete(pid); send(room.sender, { type: 'peer-left', peerId: pid }); }
  }
  for (const [id, r] of requests) if (now - r.created > REQUEST_TTL * 2) requests.delete(id);
  limiter.sweep();
}, 15 * 1000);
sweeper.unref();

function shutdown() {
  for (const ws of wss.clients) { send(ws, { type: 'server-restarting' }); try { ws.close(1012, 'restart'); } catch { /* ignore */ } }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => console.log(`Lintair signalling server listening on port ${PORT}`));
}
module.exports = { server, rooms, deviceIdFromPub, DEVICE_RE, ROOM_RE };
