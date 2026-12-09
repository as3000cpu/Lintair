// localStorage wrapper that never throws (private mode / blocked storage falls back to memory).
const mem = new Map();
export const store = {
  get(key, def = null) {
    try { const v = localStorage.getItem(key); if (v !== null) return JSON.parse(v); } catch { /* fall through */ }
    return mem.has(key) ? mem.get(key) : def;
  },
  set(key, val) { mem.set(key, val); try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* memory only */ } },
  del(key) { mem.delete(key); try { localStorage.removeItem(key); } catch { /* ignore */ } }
};
const K = { settings: 'lintair.settings.v1', devices: 'lintair.devices.v1', history: 'lintair.history.v1', room: 'lintair.sendRoom.v1' };
export const settings = {
  get() { return { deviceName: '', discoverable: true, onlyFromSaved: true, ttl: 3600, ...(store.get(K.settings, {}) || {}) }; },
  patch(p) { const s = { ...this.get(), ...p }; store.set(K.settings, s); return s; }
};
export const devices = {
  list() { const l = store.get(K.devices, []); return Array.isArray(l) ? l : []; },
  save(l) { store.set(K.devices, l.slice(0, 200)); },
  has(id) { return this.list().some(d => d.id === id); },
  find(id) { return this.list().find(d => d.id === id); },
  add(d) { const l = this.list(); if (l.some(x => x.id === d.id)) return false; l.push({ id: d.id, name: d.name, addedAt: Date.now() }); this.save(l); return true; },
  rename(id, name) { this.save(this.list().map(d => d.id === id ? { ...d, name } : d)); },
  remove(id) { this.save(this.list().filter(d => d.id !== id)); }
};
export const history = {
  list() { const l = store.get(K.history, []); return Array.isArray(l) ? l : []; },
  upsert(entry) {
    const l = this.list(); const i = l.findIndex(e => e.id === entry.id);
    if (i >= 0) l[i] = { ...l[i], ...entry }; else l.unshift(entry);
    store.set(K.history, l.slice(0, 200));
  },
  remove(id) { store.set(K.history, this.list().filter(e => e.id !== id)); },
  clear() { store.set(K.history, []); },
  /** Entries still marked active after a reload were interrupted. */
  sweepInterrupted() {
    let changed = false;
    const l = this.list().map(e => { if (e.status === 'active') { changed = true; return { ...e, status: 'failed', error: 'Interrupted (page was closed or reloaded)' }; } return e; });
    if (changed) store.set(K.history, l);
  }
};
export const roomStore = {
  get() { const r = store.get(K.room, null); return r && r.expiresAt > Date.now() ? r : null; },
  set(r) { store.set(K.room, r); },
  clear() { store.del(K.room); }
};
export const receiverStore = {
  get(code) { const r = store.get('lintair.rx.' + code, null); return r && Date.now() - r.ts < 24 * 3600 * 1000 ? r : null; },
  set(code, v) { store.set('lintair.rx.' + code, { ...v, ts: Date.now() }); },
  clear(code) { store.del('lintair.rx.' + code); }
};
