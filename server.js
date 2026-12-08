const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ROOT = __dirname;
const rooms = new Map();
const ROOM_LIFETIME = 60 * 60 * 1000;
const DISCONNECT_GRACE = 10 * 60 * 1000;
const HEARTBEAT_INTERVAL = 25 * 1000;

const server = http.createServer((req, res) => {
  let pathname = decodeURIComponent((req.url || '/').split('?')[0]);
  if (pathname === '/') pathname = '/index.html';
  const file = path.resolve(ROOT, '.' + pathname);
  if (!file.startsWith(ROOT + path.sep) && file !== ROOT) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(file);
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml'
    };
    res.writeHead(200, {
      'Content-Type': types[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeCode() {
  let code = '';
  for (let i = 0; i < 8; i++) code += alphabet[crypto.randomInt(alphabet.length)];
  return code;
}
function send(ws, message) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(message));
}
function attach(ws, room, role) {
  ws.room = room;
  ws.role = role;
  if (role === 'sender') {
    room.sender = ws;
    room.senderDisconnectedAt = null;
  } else {
    room.receiver = ws;
  }
}
function detach(ws) {
  const room = ws.room;
  if (!room) return;
  if (ws.role === 'sender' && room.sender === ws) {
    room.sender = null;
    room.senderDisconnectedAt = Date.now();
    send(room.receiver, { type: 'sender-offline', gracePeriod: DISCONNECT_GRACE });
  } else if (ws.role === 'receiver' && room.receiver === ws) {
    room.receiver = null;
    send(room.sender, { type: 'receiver-offline' });
  }
  ws.room = null;
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); }
    catch { return send(ws, { type: 'error', message: 'Invalid message' }); }

    if (msg.type === 'create') {
      let id;
      do { id = makeCode(); } while (rooms.has(id));
      const room = {
        id,
        token: crypto.randomBytes(32).toString('hex'),
        sender: null,
        receiver: null,
        receiverToken: null,
        created: Date.now(),
        senderDisconnectedAt: null
      };
      rooms.set(id, room);
      attach(ws, room, 'sender');
      return send(ws, { type: 'created', room: id, resumeToken: room.token });
    }

    if (msg.type === 'join') {
      const room = rooms.get(String(msg.room || '').toUpperCase());
      if (!room || Date.now() - room.created > ROOM_LIFETIME) {
        return send(ws, { type: 'error', message: 'Room not found or expired' });
      }
      if (room.receiver && room.receiver.readyState === 1) {
        return send(ws, { type: 'error', message: 'This room already has a receiver' });
      }
      room.receiverToken = crypto.randomBytes(32).toString('hex');
      attach(ws, room, 'receiver');
      send(ws, { type: 'joined', room: room.id, receiverToken: room.receiverToken, senderOnline: !!(room.sender && room.sender.readyState === 1) });
      if (room.sender) send(room.sender, { type: 'peer-joined' });
      return;
    }

    // Only the original sender, using its secret resume token, can reclaim a room.
    if (msg.type === 'reconnect') {
      const room = rooms.get(String(msg.room || '').toUpperCase());
      if (!room || Date.now() - room.created > ROOM_LIFETIME) {
        return send(ws, { type: 'error', message: 'Room not found or expired. Create a new link.' });
      }
      if (typeof msg.token !== 'string' || msg.token !== room.token) {
        return send(ws, { type: 'error', message: 'Could not verify this sender session.' });
      }
      if (room.sender && room.sender !== ws) {
        // A mobile browser may retain a stale OPEN socket after app switching.
        const oldSender = room.sender;
        oldSender.room = null;
        oldSender.close();
      }
      if (room.senderDisconnectedAt && Date.now() - room.senderDisconnectedAt > DISCONNECT_GRACE) {
        return send(ws, { type: 'error', message: 'The sender reconnection period expired. Create a new link.' });
      }
      attach(ws, room, 'sender');
      send(ws, { type: 'reconnected', room: room.id });
      if (room.receiver && room.receiver.readyState === 1) {
        send(room.receiver, { type: 'sender-reconnected' });
        send(ws, { type: 'peer-joined' });
      }
      return;
    }

    // Allow the same receiver to reclaim its room after mobile browser suspension/reload.
    if (msg.type === 'reconnect-receiver') {
      const room = rooms.get(String(msg.room || '').toUpperCase());
      if (!room || Date.now() - room.created > ROOM_LIFETIME) {
        return send(ws, { type: 'error', message: 'Room not found or expired' });
      }
      if (typeof msg.token !== 'string' || !room.receiverToken || msg.token !== room.receiverToken) {
        return send(ws, { type: 'error', message: 'Could not verify this receiver session. Rejoin using the sharing link.' });
      }
      const oldReceiver = room.receiver;
      if (oldReceiver && oldReceiver !== ws) {
        oldReceiver.room = null;
        oldReceiver.close();
      }
      attach(ws, room, 'receiver');
      send(ws, { type: 'receiver-reconnected', room: room.id, senderOnline: !!(room.sender && room.sender.readyState === 1) });
      if (room.sender) send(room.sender, { type: 'peer-joined' });
      return;
    }

    if (msg.type === 'signal') {
      const room = ws.room;
      if (!room) return send(ws, { type: 'error', message: 'Join a room first' });
      const peer = ws.role === 'sender' ? room.receiver : room.sender;
      send(peer, { type: 'signal', data: msg.data });
    }
  });

  ws.on('close', () => detach(ws));
  ws.on('error', () => detach(ws));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { ws.terminate(); }
  }
}, HEARTBEAT_INTERVAL);
heartbeat.unref();

setInterval(() => {
  for (const [id, room] of rooms) {
    const expired = Date.now() - room.created > ROOM_LIFETIME;
    const graceExpired = !room.sender && room.senderDisconnectedAt &&
      Date.now() - room.senderDisconnectedAt > DISCONNECT_GRACE;
    if (expired || graceExpired) {
      send(room.sender, { type: 'error', message: 'Room expired' });
      send(room.receiver, { type: 'error', message: 'Room expired' });
      if (room.sender) room.sender.close();
      if (room.receiver) room.receiver.close();
      rooms.delete(id);
    }
  }
}, 30 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Lintair signalling server listening on port ${PORT}`);
});
