// WebRTC sessions on top of the signalling socket.
//   SenderRoom   – owns a room, one RTCPeerConnection + Sender per receiver
//   ReceiverRoom – joins a room, one RTCPeerConnection, one persistent Receiver
// Rebuilds are guarded so a reconnect never leaves two live connections for the same peer.
import { Signal } from './signal.js';
import { Sender, Receiver } from './transfer.js';
import { randomId } from './util.js';

const HIGH = 1024 * 1024, LOW = 256 * 1024;

export class DcLink {
  constructor(dc) { this.dc = dc; dc.binaryType = 'arraybuffer'; dc.bufferedAmountLowThreshold = LOW; }
  get open() { return this.dc.readyState === 'open'; }
  send(d) { this.dc.send(d); }
  drain() { // backpressure: wait until the channel's send buffer has emptied below LOW
    const dc = this.dc;
    if (dc.bufferedAmount < HIGH) return Promise.resolve();
    return new Promise(res => {
      let poll;
      const done = () => { clearInterval(poll); dc.removeEventListener('bufferedamountlow', done); dc.removeEventListener('close', done); res(); };
      dc.addEventListener('bufferedamountlow', done); dc.addEventListener('close', done);
      poll = setInterval(() => { if (dc.readyState !== 'open' || dc.bufferedAmount < LOW) done(); }, 250); // Safari safety net
    });
  }
}

const closePc = pc => { if (!pc) return; pc.onicecandidate = pc.onconnectionstatechange = pc.ondatachannel = null; try { pc.close(); } catch { /* ignore */ } };

export class SenderRoom {
  constructor({ items, ice, ttl, maxReceivers, resume, onEvent }) {
    this.items = items; this.ice = ice; this.ttl = ttl; this.maxReceivers = maxReceivers; this.emit = onEvent || (() => {});
    this.room = resume?.room || null; this.token = resume?.token || null; this.expiresAt = resume?.expiresAt || 0;
    this.base = randomId(8); this.peers = new Map(); this.closed = false;
    this.sig = new Signal({
      onOpen: () => this.hello(), onMessage: m => this.onSig(m),
      onStatus: s => this.emit('signal', { status: s })
    });
  }
  start() { this.sig.start(); }
  hello() {
    if (this.room && this.token) this.sig.send({ type: 'reconnect', room: this.room, token: this.token });
    else this.sig.send({ type: 'create', ttl: this.ttl, maxReceivers: this.maxReceivers });
  }
  probe() { this.sig.probe(); }
  close(destroy = true) {
    if (this.closed) return; this.closed = true;
    if (destroy) this.sig.send({ type: 'leave' });
    for (const p of this.peers.values()) { p.sender.cancel('The sender closed the room'); closePc(p.pc); }
    this.peers.clear(); this.sig.stop();
  }
  cancelPeer(id) { this.peers.get(id)?.sender.cancel(); }
  kick(id) { this.sig.send({ type: 'kick', peerId: id }); const p = this.peers.get(id); if (p) { p.sender.cancel('Removed by sender'); closePc(p.pc); this.peers.delete(id); } }
  onSig(m) {
    switch (m.type) {
      case 'created': this.room = m.room; this.token = m.resumeToken; this.expiresAt = m.expiresAt; this.maxReceivers = m.maxReceivers; this.emit('created', { room: m.room, token: m.resumeToken, expiresAt: m.expiresAt, maxReceivers: m.maxReceivers }); break;
      case 'reconnected': this.expiresAt = m.expiresAt; this.emit('reconnected', m); break;
      case 'peer-joined': this.connectPeer(m.peerId, !!m.resync); break;
      case 'peer-left': { const p = this.peers.get(m.peerId); if (p) { p.sender.cancel('Receiver left'); closePc(p.pc); this.peers.delete(m.peerId); } this.emit('peer-left', { peerId: m.peerId }); break; }
      case 'receiver-offline': this.emit('peer-offline', { peerId: m.peerId }); break;
      case 'signal': this.peers.get(m.from)?.onSignal(m.data); break;
      case 'server-restarting': this.emit('signal', { status: 'restarting' }); break;
      case 'error':
        if (m.fatal || ['EXPIRED', 'ROOM_CLOSED'].includes(m.code)) { this.closed = true; this.sig.stop(); }
        this.emit('error', m); break;
    }
  }
  connectPeer(id, resync) {
    let p = this.peers.get(id);
    if (p && !resync) {
      const st = p.pc && p.pc.connectionState;
      if (st === 'connected' && p.link && p.link.open) { this.emit('peer', { peerId: id, state: 'connected' }); return; } // live link already exists
      if (st === 'connecting' || st === 'new') { if (Date.now() - p.startedAt < 15000) return; }          // negotiation in flight
    }
    if (!p) {
      p = { id, n: 0, sender: this.mkSender(id, 0), pc: null, link: null, ice: [], remote: false, timer: null, startedAt: 0 };
      this.peers.set(id, p);
    }
    this.build(p);
  }
  mkSender(id, n) { return new Sender(this.items, this.base + id + (n ? 'r' + n : ''), (ev, d) => this.emit('sender', { peerId: id, ev, ...d })); }
  /** Start a fresh transfer to a receiver after a failed/cancelled/declined one. */
  retryPeer(id) {
    const p = this.peers.get(id); if (!p) return;
    p.n++; if (p.link) p.sender.detach(p.link);
    p.sender = this.mkSender(id, p.n); this.build(p);
  }
  async build(p) {
    this.emit('peer', { peerId: p.id, state: 'connecting' });
    clearTimeout(p.timer);
    if (p.link) p.sender.detach(p.link);
    closePc(p.pc); p.link = null; p.ice = []; p.remote = false; p.startedAt = Date.now();
    const pc = new RTCPeerConnection({ iceServers: this.ice }); p.pc = pc;
    const alive = () => p.pc === pc && !this.closed;
    const rebuildLater = ms => { clearTimeout(p.timer); p.timer = setTimeout(() => { if (alive() && pc.connectionState !== 'connected' && this.peers.has(p.id)) this.build(p); }, ms); };
    pc.onicecandidate = e => { if (e.candidate && alive()) this.sig.send({ type: 'signal', to: p.id, data: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => {
      if (!alive()) return;
      this.emit('peer', { peerId: p.id, state: pc.connectionState });
      if (pc.connectionState === 'failed') rebuildLater(500);
      else if (pc.connectionState === 'disconnected') rebuildLater(6000);
      else clearTimeout(p.timer);
    };
    const dc = pc.createDataChannel('files', { ordered: true }); const link = new DcLink(dc);
    dc.onopen = () => { if (!alive()) return; p.link = link; p.sender.attach(link); };
    dc.onmessage = e => { if (alive()) p.sender.onMessage(link, e.data); };
    dc.onclose = () => { p.sender.detach(link); if (alive() && pc.connectionState !== 'closed') rebuildLater(1500); };
    p.onSignal = async data => {
      if (!alive() || !data) return;
      try {
        if (data.type === 'answer') { await pc.setRemoteDescription(data); p.remote = true; for (const c of p.ice) await pc.addIceCandidate(c).catch(() => {}); p.ice = []; }
        else if (data.candidate !== undefined) { if (p.remote) await pc.addIceCandidate(data).catch(() => {}); else p.ice.push(data); }
      } catch (e) { this.emit('peer', { peerId: p.id, state: 'failed', error: e.message }); }
    };
    try {
      const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
      if (alive()) this.sig.send({ type: 'signal', to: p.id, data: pc.localDescription.toJSON() });
      rebuildLater(25000); // never stay stuck in "connecting"
    } catch (e) { this.emit('peer', { peerId: p.id, state: 'failed', error: e.message }); }
  }
}

export class ReceiverRoom {
  constructor({ code, ice, restore, onEvent }) {
    this.code = code; this.ice = ice; this.emit = onEvent || (() => {});
    this.peerId = restore?.peerId || null; this.token = restore?.token || null; this.closed = false;
    this.pc = null; this.link = null; this.pending = []; this.remote = false; this.timer = null; this.senderOnline = false;
    this.rx = new Receiver((ev, d) => this.emit('rx', { ev, ...d }));
    this.sig = new Signal({ onOpen: () => this.hello(), onMessage: m => this.onSig(m), onStatus: s => this.emit('signal', { status: s }) });
  }
  start() { this.sig.start(); }
  probe() { this.sig.probe(); }
  hello() {
    if (this.peerId && this.token) this.sig.send({ type: 'reconnect-receiver', room: this.code, peerId: this.peerId, token: this.token });
    else this.sig.send({ type: 'join', room: this.code });
  }
  close(leave = true) {
    if (this.closed) return; this.closed = true;
    if (leave) this.sig.send({ type: 'leave' });
    this.rx.cancel('Receiver left'); closePc(this.pc); clearTimeout(this.timer); this.sig.stop();
  }
  /** Ask the sender to rebuild the connection (used by the Retry button). */
  resync() { this.sig.send({ type: 'resync' }); }
  onSig(m) {
    switch (m.type) {
      case 'joined': this.peerId = m.peerId; this.token = m.receiverToken; this.senderOnline = m.senderOnline; this.emit('joined', m); break;
      case 'receiver-reconnected': this.senderOnline = m.senderOnline; this.emit('joined', { ...m, reconnected: true }); break;
      case 'sender-offline': this.senderOnline = false; this.emit('sender', { online: false }); break;
      case 'sender-reconnected': this.senderOnline = true; this.emit('sender', { online: true }); break;
      case 'signal': this.onSignal(m.data); break;
      case 'server-restarting': this.emit('signal', { status: 'restarting' }); break;
      case 'error':
        if (m.fatal || ['EXPIRED', 'ROOM_CLOSED', 'ROOM_FULL', 'ROOM_NOT_FOUND', 'KICKED'].includes(m.code)) { this.closed = true; this.sig.stop(); }
        this.emit('error', m); break;
    }
  }
  async onSignal(data) {
    if (!data || this.closed) return;
    try {
      if (data.type === 'offer') {
        this.senderOnline = true; this.emit('sender', { online: true });
        closePc(this.pc); clearTimeout(this.timer);
        if (this.link) this.rx.detach(this.link);
        this.link = null; this.pending = []; this.remote = false;
        const pc = new RTCPeerConnection({ iceServers: this.ice }); this.pc = pc;
        const alive = () => this.pc === pc && !this.closed;
        pc.onicecandidate = e => { if (e.candidate && alive()) this.sig.send({ type: 'signal', data: e.candidate.toJSON() }); };
        pc.onconnectionstatechange = () => {
          if (!alive()) return;
          this.emit('peer', { state: pc.connectionState });
          clearTimeout(this.timer);
          if (pc.connectionState === 'failed') this.timer = setTimeout(() => alive() && this.resync(), 800);
          else if (pc.connectionState === 'disconnected') this.timer = setTimeout(() => alive() && pc.connectionState !== 'connected' && this.resync(), 7000);
        };
        pc.ondatachannel = e => {
          if (!alive()) return;
          const link = new DcLink(e.channel); this.link = link;
          const attach = () => { if (alive() && this.link === link) this.rx.attach(link); };
          e.channel.onmessage = ev => { if (alive() && this.link === link) this.rx.onMessage(link, ev.data); };
          e.channel.onclose = () => this.rx.detach(link);
          // Attach before open so the manifest (first message) can never be missed.
          attach();
        };
        const pre = this.pc;
        await pc.setRemoteDescription(data); this.remote = true;
        for (const c of this.pending) await pc.addIceCandidate(c).catch(() => {}); this.pending = [];
        const ans = await pc.createAnswer(); await pc.setLocalDescription(ans);
        if (this.pc === pre) this.sig.send({ type: 'signal', data: pc.localDescription.toJSON() });
        this.timer = setTimeout(() => { if (this.pc === pc && pc.connectionState !== 'connected' && !this.closed) this.resync(); }, 25000);
      } else if (data.candidate !== undefined) {
        if (this.pc && this.remote) await this.pc.addIceCandidate(data).catch(() => {}); else this.pending.push(data);
      }
    } catch (e) { this.emit('peer', { state: 'failed', error: e.message }); }
  }
}
