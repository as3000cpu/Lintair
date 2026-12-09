// Saved-device presence over a dedicated signalling socket (separate from room sockets).
import { Signal } from './signal.js';
import { randomId } from './util.js';

export class Presence {
  constructor(identity, handlers = {}) {
    this.id = identity; this.h = handlers; this.ready = false; this.opts = { visible: true, name: '' };
    this.sig = new Signal({
      onOpen: () => { this.ready = false; this.sig.send({ type: 'presence-hello', pub: this.id.pub }); },
      onMessage: m => this.onMsg(m),
      onStatus: s => { if (s !== 'open') { this.ready = false; this.h.onState?.('offline'); } else this.h.onState?.('connecting'); }
    });
  }
  start(opts) { this.opts = { ...this.opts, ...opts }; this.sig.start(); }
  stop() { this.sig.stop(); this.ready = false; this.h.onState?.('offline'); }
  update(opts) { this.opts = { ...this.opts, ...opts }; if (this.ready) this.sig.send({ type: 'presence-set', visible: this.opts.visible, name: this.opts.name }); }
  probe() { this.sig.probe(); }
  async onMsg(m) {
    switch (m.type) {
      case 'presence-challenge':
        try { this.sig.send({ type: 'presence-auth', sig: await this.id.sign(m.nonce), visible: this.opts.visible, name: this.opts.name }); } catch { /* ignore */ }
        break;
      case 'presence-ok': this.ready = true; this.h.onState?.('online'); this.h.onReady?.(); break;
      case 'presence-status': this.h.onStatus?.(new Set(m.online || [])); break;
      case 'device-request': this.h.onRequest?.(m); break;
      case 'device-request-closed': this.h.onRequestClosed?.(m.reqId); break;
      case 'device-request-status': case 'device-request-result': this.h.onResult?.(m); break;
      case 'error': if (m.reqId) this.h.onResult?.({ reqId: m.reqId, status: 'error', message: m.message }); break;
    }
  }
  query(ids) { if (this.ready && ids.length) this.sig.send({ type: 'presence-query', ids }); }
  request(to, room, roomToken, name) {
    const reqId = randomId(9);
    if (!this.ready || !this.sig.send({ type: 'device-request', reqId, to, room, roomToken, name })) return null;
    return reqId;
  }
  respond(reqId, accept) { this.sig.send({ type: 'device-response', reqId, accept: !!accept }); }
}
