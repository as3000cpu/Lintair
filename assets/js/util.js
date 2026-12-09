// Small shared helpers (no DOM access, so they can be unit-tested in Node).
export const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_RE = /^[A-HJ-NP-Z2-9]{8}$/;
export const DEVICE_RE = /^LT-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;

export function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i === 0 ? n : n.toFixed(n >= 100 ? 0 : 1)} ${u[i]}`;
}
export function fmtDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  sec = Math.round(sec);
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}
export function fmtDate(ts) {
  try { return new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); } catch { return ''; }
}

/** Make a file name safe to hand to the OS / <a download>. Keeps the extension. */
export function safeName(name, fallback = 'file') {
  let n = String(name == null ? '' : name).normalize('NFC');
  n = n.split(/[\\/]/).pop();                                   // no directories
  n = n.replace(/[\u0000-\u001f\u007f<>:"|?*‪-‮⁦-⁩]/g, '_'); // control, reserved, bidi overrides
  n = n.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n;
  if (n.length > 180) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 && n.length - dot <= 16 ? n.slice(dot) : '';
    n = n.slice(0, 180 - ext.length) + ext;
  }
  return n || fallback;
}
/** Display-only relative path (folder transfers). Never used as a real path. */
export function safePath(p) {
  return String(p || '').split(/[\\/]/).filter(s => s && s !== '.' && s !== '..').map(s => safeName(s, '_')).join('/').slice(0, 300);
}
export function safeMime(t) {
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(String(t || '')) && t.length < 100 ? t : 'application/octet-stream';
}

export const hex = u8 => Array.from(u8, b => b.toString(16).padStart(2, '0')).join('');
export function b64u(u8) {
  let s = ''; for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64u(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  const bin = atob(s); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export async function sha256(data) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}
export function concat(arrays) {
  let len = 0; for (const a of arrays) len += a.byteLength;
  const out = new Uint8Array(len); let o = 0;
  for (const a of arrays) { out.set(a instanceof Uint8Array ? a : new Uint8Array(a), o); o += a.byteLength; }
  return out;
}
export function randomId(bytes = 9) { return b64u(crypto.getRandomValues(new Uint8Array(bytes))); }

/** Same algorithm as server.js: 60 bits of SHA-256(raw P-256 public key) in the room alphabet. */
export async function deviceIdFromPub(raw) {
  const h = await sha256(raw);
  let bits = 0n;
  for (let i = 0; i < 8; i++) bits = (bits << 8n) | BigInt(h[i]);
  bits >>= 4n;
  let s = '';
  for (let i = 11; i >= 0; i--) s += ROOM_ALPHABET[Number((bits >> BigInt(i * 5)) & 31n)];
  return `LT-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

/** Accepts a full link, "/receive#CODE", "#CODE", or a bare code (spaces/dashes allowed). */
export function parseRoomInput(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  if (s.includes('#')) s = s.split('#').pop();
  else if (/^https?:\/\//i.test(s) || s.includes('/')) s = s.split('/').filter(Boolean).pop() || '';
  s = s.replace(/[\s-]/g, '').toUpperCase();
  return ROOM_RE.test(s) ? s : null;
}
export function parseDeviceId(input) {
  const s = String(input || '').trim().toUpperCase().replace(/\s+/g, '');
  const m = s.replace(/^LT-?/, '').replace(/-/g, '');
  if (m.length !== 12) return null;
  const id = `LT-${m.slice(0, 4)}-${m.slice(4, 8)}-${m.slice(8, 12)}`;
  return DEVICE_RE.test(id) ? id : null;
}
export function cleanLabel(s, max = 40) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
