// Persistent device identity: an ECDSA P-256 key pair kept in IndexedDB (private key is non-extractable).
// The Lintair ID is derived from the public key, so an ID can't be claimed without its private key —
// the signalling server verifies a signed challenge before listing the device as online.
import { b64u, deviceIdFromPub } from './util.js';

const DB = 'lintair', STORE = 'kv', KEY = 'device-key-v1';
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
const idbGet = async k => { const db = await idb(); return new Promise((res, rej) => { const q = db.transaction(STORE).objectStore(STORE).get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); };
const idbSet = async (k, v) => { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).put(v, k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); };

export async function loadIdentity() {
  let rec = null, persistent = true;
  try { rec = await idbGet(KEY); } catch { persistent = false; }
  if (!rec) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    rec = { priv: kp.privateKey, pub };
    try { await idbSet(KEY, rec); } catch { persistent = false; }
  }
  const id = await deviceIdFromPub(rec.pub);
  return {
    id, persistent, pub: b64u(rec.pub),
    async sign(nonce) {
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, rec.priv, new TextEncoder().encode('lintair-presence-v1:' + nonce));
      return b64u(new Uint8Array(sig));
    }
  };
}
