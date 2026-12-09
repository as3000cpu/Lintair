// WebSocket client with automatic reconnect, stale-socket detection and generation guards,
// so only one live socket exists at a time and old sockets can never act on new state.
export class Signal {
  constructor({ path = '/ws', onOpen = () => {}, onMessage = () => {}, onStatus = () => {} } = {}) {
    Object.assign(this, { path, onOpen, onMessage, onStatus });
    this.ws = null; this.gen = 0; this.wanted = false; this.attempt = 0; this.timer = null;
    this.lastRx = 0; this.hb = null; this.status = 'closed';
  }
  url() { return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${this.path}`; }
  setStatus(s) { if (this.status !== s) { this.status = s; this.onStatus(s); } }
  get isOpen() { return !!this.ws && this.ws.readyState === 1; }
  start() {
    this.wanted = true; this.open();
    if (!this.hb) this.hb = setInterval(() => this.tick(), 10000);
  }
  stop() {
    this.wanted = false; this.gen++; clearTimeout(this.timer); this.timer = null; clearInterval(this.hb); this.hb = null;
    const ws = this.ws; this.ws = null; try { ws && ws.close(1000, 'bye'); } catch { /* ignore */ }
    this.setStatus('closed');
  }
  open() {
    if (!this.wanted || (this.ws && this.ws.readyState <= 1)) return;
    clearTimeout(this.timer); this.timer = null;
    const gen = ++this.gen; let ws;
    try { ws = new WebSocket(this.url()); } catch { this.schedule(); return; }
    this.ws = ws; this.setStatus('connecting');
    const guard = setTimeout(() => { if (ws.readyState === 0) try { ws.close(); } catch { /* ignore */ } }, 10000);
    ws.onopen = () => {
      clearTimeout(guard);
      if (gen !== this.gen) { try { ws.close(); } catch { /* ignore */ } return; }
      this.attempt = 0; this.lastRx = Date.now(); this.setStatus('open'); this.onOpen();
    };
    ws.onmessage = ev => {
      if (gen !== this.gen) return;
      this.lastRx = Date.now();
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m && m.type !== 'pong') this.onMessage(m);
    };
    ws.onclose = () => {
      clearTimeout(guard);
      if (gen !== this.gen) return;
      this.ws = null; this.setStatus('closed'); this.schedule();
    };
    ws.onerror = () => { /* onclose follows */ };
  }
  schedule() {
    if (!this.wanted || this.timer) return;
    const d = Math.min(10000, 500 * 2 ** Math.min(this.attempt++, 5)) + Math.random() * 300;
    this.timer = setTimeout(() => { this.timer = null; this.open(); }, d);
  }
  send(o) { if (this.isOpen) { try { this.ws.send(JSON.stringify(o)); return true; } catch { return false; } } return false; }
  /** Throw away the current socket (it may be a zombie after app switching) and connect afresh. */
  kick() {
    if (!this.wanted) return;
    this.gen++; const old = this.ws; this.ws = null; try { old && old.close(); } catch { /* ignore */ }
    clearTimeout(this.timer); this.timer = null; this.attempt = 0; this.open();
  }
  /** Check the socket is really alive; replace it if the server does not answer. */
  probe(ms = 2500) {
    if (!this.wanted) return;
    if (!this.isOpen) return this.kick();
    const t0 = this.lastRx; this.send({ type: 'ping', t: Date.now() });
    setTimeout(() => { if (this.wanted && this.lastRx === t0) this.kick(); }, ms);
  }
  tick() {
    if (!this.wanted) return;
    if (this.isOpen) { if (Date.now() - this.lastRx > 35000) this.kick(); else this.send({ type: 'ping', t: Date.now() }); }
    else if (!this.ws && !this.timer) this.open();
  }
}
