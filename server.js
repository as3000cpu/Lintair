const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ROOT = __dirname;
const rooms = new Map();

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
  for (let i = 0; i < 8; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
  return code;
}
function send(ws, message) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(message));
}
function removeRoomIfEmpty(room) {
  if (room && room.peers.size === 0) rooms.delete(room.id);
}

wss.on('connection', ws => {
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); }
    catch { return send(ws, { type: 'error', message: 'Invalid message' }); }

    if (msg.type === 'create') {
      let id;
      do { id = makeCode(); } while (rooms.has(id));
      const room = { id, peers: new Set([ws]), sender: ws, created: Date.now() };
      rooms.set(id, room);
      ws.room = room;
      ws.role = 'sender';
      return send(ws, { type: 'created', room: id });
    }

    if (msg.type === 'join') {
      const room = rooms.get(String(msg.room || '').toUpperCase());
      if (!room || Date.now() - room.created > 60 * 60 * 1000) {
        return send(ws, { type: 'error', message: 'Room not found or expired' });
      }
      if (room.peers.size >= 2) {
        return send(ws, { type: 'error', message: 'This room already has a receiver' });
      }
      room.peers.add(ws);
      ws.room = room;
      ws.role = 'receiver';
      send(ws, { type: 'joined', room: room.id });
      send(room.sender, { type: 'peer-joined' });
      return;
    }

    if (msg.type === 'signal') {
      const room = ws.room;
      if (!room) return send(ws, { type: 'error', message: 'Join a room first' });
      for (const peer of room.peers) {
        if (peer !== ws) send(peer, { type: 'signal', data: msg.data });
      }
    }
  });

  ws.on('close', () => {
    const room = ws.room;
    if (!room) return;
    room.peers.delete(ws);
    for (const peer of room.peers) send(peer, { type: 'error', message: 'The other device disconnected' });
    removeRoomIfEmpty(room);
  });
});

setInterval(() => {
  for (const [id, room] of rooms) {
    if (Date.now() - room.created > 60 * 60 * 1000) {
      for (const peer of room.peers) {
        send(peer, { type: 'error', message: 'Room expired' });
        peer.close();
      }
      rooms.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`DropLink listening on port ${PORT}`);
});
