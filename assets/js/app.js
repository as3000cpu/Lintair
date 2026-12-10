// Lintair UI: routing, Send / Receive flows, Saved Devices, History.
import { fmtBytes, fmtDuration, fmtDate, parseRoomInput, parseDeviceId, cleanLabel, safeName, safePath, randomId } from './util.js';
import { settings, devices, history, roomStore, receiverStore } from './storage.js';
import { SenderRoom, ReceiverRoom } from './session.js';
import { loadIdentity } from './identity.js';
import { Presence } from './presence.js';
import { Lint, birdSvg } from './mascot.js';
import { isIOS, isMp4Family, probeVideo, looksOptimized } from './videoinfo.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const MiB = 1024 * 1024;
const icon = n => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('class', 'ic'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#i-' + n); s.append(u); return s; };
const blank = v => v == null || v === 'null' || v === 'undefined' || (typeof v === 'number' && Number.isNaN(v));
const devName = d => (d && typeof d.name === 'string' && d.name.trim()) || 'Unnamed device';
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (blank(v) || v === false) continue;
    if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'text') e.textContent = v; else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (!blank(k) && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}
function toast(msg, kind = '') {
  if (blank(msg) || !String(msg).trim()) return;
  const t = h('div', { class: 'toast ' + kind, text: msg }); $('#toasts').append(t); setTimeout(() => t.remove(), 3500);
}
async function copyText(text, input) {
  try { await navigator.clipboard.writeText(text); toast('Copied to clipboard', 'ok'); return; } catch { /* fallback below */ }
  try {
    const el = input || h('textarea', { readonly: true }); if (!input) { el.value = text; document.body.append(el); }
    el.select(); el.setSelectionRange(0, 99999); const ok = document.execCommand('copy'); if (!input) el.remove();
    toast(ok ? 'Copied to clipboard' : 'Press and hold to copy', ok ? 'ok' : '');
  } catch { toast('Copy not available — select the text manually'); }
}
/** Modal helper. actions: [{label, value, primary, danger}] → resolves with the chosen value (or null).
 *  Dialogs are queued so a second call can never hit showModal() on an already-open <dialog>
 *  (which throws and used to leave the first promise, and the whole request queue, hanging). */
let dlgChain = Promise.resolve();
function dialog(opts) {
  const run = () => showDialog(opts).catch(() => { closeDialog(); return null; });
  const p = dlgChain.then(run, run);
  dlgChain = p.then(() => {}, () => {});
  return p;
}
function showDialog({ title, body, actions, cls }) {
  const dlg = $('#dlg'); dlg.className = 'dlg' + (cls ? ' ' + cls : '');
  return new Promise(resolve => {
    let settled = false;
    const finish = v => { if (settled) return; settled = true; dlg.onclose = null; dlg.oncancel = null; if (dlg.open) dlg.close(); dlg.className = 'dlg'; resolve(v); };
    $('#dlgTitle').textContent = title;
    $('#dlgBody').replaceChildren(...[].concat(body || []).filter(Boolean).map(x => x.nodeType ? x : h('p', { class: 'muted', text: x })));
    const a = $('#dlgActions'); a.replaceChildren();
    for (const act of actions) a.append(h('button', { type: 'button', class: 'btn' + (act.primary ? ' primary' : '') + (act.danger ? ' danger' : '') + (act.ghost ? ' ghost' : ''), text: act.label, onclick: () => finish(typeof act.value === 'function' ? act.value() : act.value) }));
    dlg.onclose = () => finish(null); dlg.oncancel = () => finish(null);
    if (dlg.open) dlg.close();
    try { dlg.showModal(); } catch { finish(null); }
  });
}
function closeDialog() { const d = $('#dlg'); if (d.open) d.close(); }
// Backdrop tap closes the dialog (so it can never trap the page).
$('#dlg').addEventListener('click', e => { if (e.target === e.currentTarget) closeDialog(); });
function showQr(title, url, caption) {
  let img;
  try { const q = window.qrcode(0, 'M'); q.addData(url); q.make(); img = h('img', { alt: 'QR code', src: q.createDataURL(8, 2), width: 260, height: 260 }); }
  catch { toast('Could not create the QR code (link too long?)', 'bad'); return; }
  return dialog({ title, body: [h('div', { class: 'qrbox' }, img, h('p', { class: 'muted small', text: caption || '' }))], actions: [{ label: 'Copy link', value: 'copy', ghost: true }, { label: 'Close', value: null, primary: true }] }).then(v => { if (v === 'copy') copyText(url); });
}

// ───────── config / environment ─────────
let CONFIG = { iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }], roomTtlOptions: [3600], defaultRoomTtl: 3600, maxReceivers: 5 };
const configReady = (() => {
  // Bounded: a stalled request must never leave Send (or Create link) waiting forever.
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => ctl?.abort(), 6000);
  return fetch('/api/config', { cache: 'no-store', signal: ctl?.signal }).then(r => r.ok ? r.json() : Promise.reject()).then(c => { CONFIG = { ...CONFIG, ...c }; }).catch(() => {}).finally(() => clearTimeout(timer));
})();
const ttlLabel = s => s < 3600 ? `${s / 60} minutes` : s === 3600 ? '1 hour' : `${s / 3600} hours`;

const lint = new Lint({ enabled: settings.get().lint !== false });
const paintLintFlag = on => { document.documentElement.dataset.lint = on ? 'on' : 'off'; };
paintLintFlag(settings.get().lint !== false);

// Lint rides along a progress bar: a small bird in its own lane above the bar (see .bar-track / .rider in app.css).
function makeRider() {
  const r = document.createElement('span'); r.className = 'rider flapping'; r.setAttribute('aria-hidden', '1');
  const b = document.createElement('span'); b.className = 'rider-bob'; b.innerHTML = birdSvg('lint-svg'); r.append(b); return r;
}
/** pct 0-100. mode: 'run' (flying), 'idle' (hovering, e.g. reconnecting), 'fin' (fly away once, then stay hidden). */
function setRider(track, pct, mode) {
  const r = track?.querySelector('.rider'); if (!r) return;
  r.style.setProperty('--p', String(Math.max(0, Math.min(1, pct / 100))));
  if (r.classList.contains('gone')) return;
  if (mode === 'fin') { if (!r.classList.contains('fin')) { r.classList.remove('idle'); r.classList.add('fin'); r.addEventListener('animationend', () => r.classList.add('gone'), { once: true }); if (matchMedia('(prefers-reduced-motion: reduce)').matches) r.classList.add('gone'); } return; }
  r.classList.toggle('idle', mode === 'idle'); r.classList.toggle('flapping', mode !== 'idle');
}

let wakeLock = null;
async function setWake(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); }
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* not supported / denied */ }
}
let activeCount = 0;
const bumpActive = d => { activeCount = Math.max(0, activeCount + d); setWake(activeCount > 0); };
window.addEventListener('beforeunload', e => { if (activeCount > 0) { e.preventDefault(); e.returnValue = ''; } });

class Rate { // smoothed bytes/second
  constructor() { this.t = 0; this.b = 0; this.v = 0; }
  push(bytes) { const now = performance.now(); if (this.t) { const dt = (now - this.t) / 1000; if (dt > 0.4) { const inst = Math.max(0, bytes - this.b) / dt; this.v = this.v ? this.v * 0.7 + inst * 0.3 : inst; this.t = now; this.b = bytes; } } else { this.t = now; this.b = bytes; } return this.v; }
}

// ───────── router ─────────
const ROUTES = ['/', '/send', '/receive', '/devices', '/history', '/privacy', '/help', '/about'];
const routeNorm = () => location.pathname.replace(/\/+$/, '') || '/';
function go(path, { replace = false } = {}) {
  const url = new URL(path, location.origin);
  if (url.pathname + url.search + url.hash !== location.pathname + location.search + location.hash) {
    const lt = history_.state?.lt || 0; // in-app depth: lets Back know whether there is an in-app page to return to
    if (replace) history_.replaceState({ lt }, '', url); else history_.pushState({ lt: lt + 1 }, '', url);
  }
  render();
}
const history_ = window.history;
window.addEventListener('popstate', () => { closeMenu(true); closeDialog(); render(); });
document.addEventListener('click', e => {
  const back = e.target.closest('[data-back]');
  if (back) { e.preventDefault(); if ((history_.state?.lt || 0) > 0) history_.back(); else go('/', { replace: true }); return; }
  const a = e.target.closest('a[data-nav]');
  if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  e.preventDefault(); closeMenu(true); go(a.getAttribute('data-nav'));
});
function render() {
  let p = routeNorm();
  if (p === '/' && parseRoomInput(location.hash)) { history_.replaceState(history_.state || {}, '', '/receive' + location.hash); p = '/receive'; } // legacy /#CODE links
  if (!ROUTES.includes(p)) p = '/404';
  for (const v of $$('.view')) v.hidden = v.dataset.view !== p;
  for (const a of $$('.nav-item')) a.classList.toggle('on', a.dataset.nav === p);
  document.title = p === '/' ? 'Lintair — Share files securely' : `${({ '/send': 'Send', '/receive': 'Receive', '/devices': 'Saved Devices', '/history': 'Transfer History', '/privacy': 'Privacy Policy', '/help': 'Help & Support', '/about': 'About', '/404': 'Not found' })[p]} · Lintair`;
  window.scrollTo(0, 0);
  lint.setRoute(p);
  // One failing page hook must never leave the app half-rendered or unresponsive.
  try {
    if (p === '/receive') onEnterReceive();
    if (p === '/devices') onEnterDevices();
    if (p === '/history') renderHistory();
    if (p === '/send') onEnterSend().catch(() => {});
  } catch (err) { console.error(err); }
}
let menuOpen = false, menuTimer = null;
function openMenu() {
  if (menuOpen) return; menuOpen = true; clearTimeout(menuTimer);
  const scrim = $('#scrim'), drawer = $('#drawer');
  scrim.hidden = false; drawer.removeAttribute('inert'); drawer.setAttribute('aria-hidden', 'false');
  void scrim.offsetWidth; // commit the un-hidden state so the fade runs, no rAF race with closeMenu()
  scrim.classList.add('on'); drawer.classList.add('on');
  $('#menuOpen').setAttribute('aria-expanded', 'true'); $('#menuClose').focus({ preventScroll: true });
}
function closeMenu(immediate = false) {
  clearTimeout(menuTimer);
  const scrim = $('#scrim'), drawer = $('#drawer');
  const wasOpen = menuOpen; menuOpen = false;
  drawer.classList.remove('on'); drawer.setAttribute('inert', ''); drawer.setAttribute('aria-hidden', 'true'); scrim.classList.remove('on');
  $('#menuOpen').setAttribute('aria-expanded', 'false');
  // The scrim covers the whole screen, so it must be removed even if transitionend never fires.
  if (immediate || !wasOpen) scrim.hidden = true; else menuTimer = setTimeout(() => { if (!menuOpen) scrim.hidden = true; }, 240);
  if (wasOpen && document.activeElement && drawer.contains(document.activeElement)) $('#menuOpen').focus({ preventScroll: true });
}
$('#menuOpen').onclick = openMenu; $('#menuClose').onclick = () => closeMenu(); $('#scrim').onclick = () => closeMenu();
document.addEventListener('keydown', e => { if (e.key === 'Escape' && menuOpen) closeMenu(); });
// Safety net: returning to the page (bfcache restore, app switch) must never leave the scrim up.
window.addEventListener('pageshow', () => { if (!menuOpen) { $('#scrim').hidden = true; $('#scrim').classList.remove('on'); } });

// ───────── theme ─────────
const themeBtn = $('#themeToggle');
const currentTheme = () => document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
function paintThemeBtn() { const d = currentTheme() === 'dark'; themeBtn.setAttribute('aria-pressed', String(d)); themeBtn.setAttribute('aria-label', d ? 'Switch to light theme' : 'Switch to dark theme'); }
let themeAnimTimer = 0;
function applyTheme(t) {
  const root = document.documentElement;
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) { // the class and the attribute change in the same frame, so the cross-fade starts immediately
    root.classList.add('theme-anim'); clearTimeout(themeAnimTimer); themeAnimTimer = setTimeout(() => root.classList.remove('theme-anim'), 420);
  }
  root.setAttribute('data-theme', t);
  $('meta[name="theme-color"]')?.setAttribute('content', t === 'dark' ? '#08080b' : '#f6f5f2');
  paintThemeBtn();
}
function setTheme(t) {
  applyTheme(t);
  try { localStorage.setItem('lintair.theme', t); } catch { /* storage blocked: applies for this visit only */ }
}
themeBtn.onclick = () => setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
window.addEventListener('storage', e => { if (e.key === 'lintair.theme' && (e.newValue === 'dark' || e.newValue === 'light') && e.newValue !== currentTheme()) applyTheme(e.newValue); }); // keep other open tabs in sync
paintThemeBtn();
const lintToggle = $('#lintToggle'); lintToggle.checked = settings.get().lint !== false;
lintToggle.onchange = () => { settings.patch({ lint: lintToggle.checked }); lint.setEnabled(lintToggle.checked); paintLintFlag(lintToggle.checked); };
let troubleAt = 0; // connection-trouble messages: at most one per 30 s
const lintTrouble = kind => { if (Date.now() - troubleAt < 30000) return; if (lint.say(kind, { auto: true, urgent: true })) troubleAt = Date.now(); };

// ───────── history helper ─────────
function recordHistory(id, dir, patch) {
  history.upsert({ id, dir, ts: Date.now(), ...patch });
  if (!$('#view-history').hidden) renderHistory();
}
const sessionFiles = new Map(); // history id -> items (only valid until reload)
const histTitle = e => { const n = e.files?.[0]?.name || 'Transfer'; return (e.count || 0) > 1 ? `${n} + ${e.count - 1} more` : n; };

// ═════════════════════════════ SEND ═════════════════════════════
const S = { items: [], room: null, peers: new Map(), order: 0, resume: null, target: null, requests: new Map(), expiryTimer: null, code: null };
const itemKey = i => `${i.path}|${i.file.name}|${i.file.size}|${i.file.lastModified}`;
const MAX_ITEMS = 2000;

function addItems(list) {
  const known = new Set(S.items.map(itemKey)); let skipped = 0;
  for (const it of list) {
    if (S.items.length >= MAX_ITEMS) { skipped++; continue; }
    if (!known.has(itemKey(it))) { S.items.push(it); known.add(itemKey(it)); checkVideo(it); }
  }
  if (skipped) toast(`Limit is ${MAX_ITEMS} files per transfer`, 'bad');
  renderItems();
}
// iOS only: a video picked from Photos may be an OS-optimised copy. Read-only look at its header (never modifies the file).
const ON_IOS = isIOS();
$('#iosHint').hidden = !ON_IOS;
function checkVideo(it) {
  if (!ON_IOS || it.vchecked || !isMp4Family(it.file)) return;
  it.vchecked = true;
  probeVideo(it.file).then(info => { if (looksOptimized(info)) { it.optimized = true; if (S.items.includes(it)) renderItems(); } }).catch(() => {});
}
function renderItems() {
  const ul = $('#fileList'); ul.replaceChildren();
  S.items.forEach((it, i) => ul.append(h('li', { class: 'item' },
    h('span', { class: 'ic-box' }, icon('file')),
    h('div', { class: 'info' }, h('div', { class: 'nm', text: it.path ? it.path : it.file.name }), h('div', { class: 'meta' }, it.optimized ? h('span', { class: 'tag warn', text: 'may be optimized' }) : null, h('span', { text: fmtBytes(it.file.size), style: null }))),
    h('button', { class: 'x', type: 'button', 'aria-label': `Remove ${it.file.name}`, onclick: () => { S.items.splice(i, 1); renderItems(); } }, icon('x')))));
  const total = S.items.reduce((a, i) => a + i.file.size, 0);
  $('#fileSummary').hidden = !S.items.length; $('#fileSummary').textContent = `${S.items.length} file${S.items.length === 1 ? '' : 's'} · ${fmtBytes(total)} total`;
  $('#sendOpts').hidden = !S.items.length; $('#createBtn').disabled = !S.items.length;
  $('#videoNotice').hidden = !S.items.some(i => i.optimized); // non-blocking: never disables or changes Create link
}
async function readEntries(entry, base = '') {
  if (entry.isFile) return new Promise(res => entry.file(f => res([{ file: f, path: base ? safePath(base + '/' + f.name) : '' }]), () => res([])));
  if (!entry.isDirectory) return [];
  const reader = entry.createReader(); const all = [];
  for (;;) { const batch = await new Promise(res => reader.readEntries(res, () => res([]))); if (!batch.length) break; all.push(...batch); }
  const out = []; for (const e of all) out.push(...await readEntries(e, (base ? base + '/' : '') + entry.name));
  return out;
}
const drop = $('#drop');
$('#chooseFiles').onclick = e => { e.stopPropagation(); $('#fileInput').click(); };
$('#chooseFolder').onclick = e => { e.stopPropagation(); $('#folderInput').click(); };
drop.onclick = e => { if (!e.target.closest('button')) $('#fileInput').click(); };
drop.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#fileInput').click(); } };
if ('webkitdirectory' in HTMLInputElement.prototype && !/Android|iPhone|iPad/i.test(navigator.userAgent)) $('#chooseFolder').hidden = false;
$('#fileInput').onchange = e => { addItems([...e.target.files].map(f => ({ file: f, path: '' }))); e.target.value = ''; onItemsChanged(); };
$('#folderInput').onchange = e => { addItems([...e.target.files].map(f => ({ file: f, path: safePath(f.webkitRelativePath) }))); e.target.value = ''; onItemsChanged(); };
['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', async e => {
  const dt = e.dataTransfer; if (!dt) return;
  const entries = [...(dt.items || [])].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (entries.length) { const out = []; for (const en of entries) out.push(...await readEntries(en)); addItems(out); }
  else addItems([...dt.files].map(f => ({ file: f, path: '' })));
  onItemsChanged();
});
window.addEventListener('dragover', e => e.preventDefault()); window.addEventListener('drop', e => e.preventDefault());
function onItemsChanged() { updateResumeNotice(); }

function fillSendOptions() {
  const ttl = $('#ttlSel'), max = $('#maxSel'); const want = settings.get().ttl;
  ttl.replaceChildren(...CONFIG.roomTtlOptions.map(s => h('option', { value: s, text: ttlLabel(s) })));
  ttl.value = String(CONFIG.roomTtlOptions.includes(want) ? want : CONFIG.defaultRoomTtl);
  max.replaceChildren(...Array.from({ length: CONFIG.maxReceivers }, (_, i) => h('option', { value: i + 1, text: i === 0 ? '1 device' : `Up to ${i + 1} devices` })));
  max.value = '1';
}
ttlSelChange();
function ttlSelChange() { $('#ttlSel').onchange = () => settings.patch({ ttl: Number($('#ttlSel').value) }); }
function updateResumeNotice() {
  const r = S.resume && !S.room;
  $('#resumeNotice').hidden = !r; $('#newLinkBtn').hidden = !r; if (r) $('#resumeCode').textContent = S.resume.room;
  $('#createBtn').textContent = r ? 'Continue with previous link' : 'Create sharing link';
}
async function onEnterSend() {
  await configReady; if (!$('#ttlSel').options.length) fillSendOptions();
  if (!S.room) { S.resume = roomStore.get(); updateResumeNotice(); }
  if (S.target) { const d = devices.find(S.target); if (d) { $('#sendError').hidden = false; $('#sendError').className = 'muted small'; $('#sendError').textContent = `Sending to ${devName(d)}: choose files and create the link — they'll get a request.`; } }
  if (S.room) { $('#sendPick').hidden = true; $('#sendShare').hidden = false; renderInvites(); }
}
$('#newLinkBtn').onclick = () => { roomStore.clear(); S.resume = null; updateResumeNotice(); };
$('#createBtn').onclick = async () => {
  if (!S.items.length) return;
  $('#createBtn').disabled = true; $('#sendError').hidden = true; await configReady;
  try { startRoom(S.resume); }
  catch (e) { $('#createBtn').disabled = !S.items.length; $('#sendError').hidden = false; $('#sendError').className = 'error'; $('#sendError').textContent = 'Could not start sharing: ' + (e.message || e); }
};
function startRoom(resume) {
  closeSendRoom(false);
  const room = new SenderRoom({
    items: S.items.slice(), ice: CONFIG.iceServers, resume,
    ttl: Number($('#ttlSel').value) || CONFIG.defaultRoomTtl, maxReceivers: Number($('#maxSel').value) || 1,
    onEvent: onRoomEvent
  });
  S.room = room; S.peers = new Map(); S.order = 0; S.requests.clear(); $('#peerList').replaceChildren(); updatePeersEmpty();
  $('#sendPick').hidden = true; $('#sendShare').hidden = false; $('#sendMore').hidden = true;
  $('#shareUrl').value = ''; $('#roomCode').textContent = ''; $('#expiryNote').textContent = 'Creating a private room…';
  if (resume) showLink(resume.room, resume.expiresAt);
  room.start();
}
function showLink(code, expiresAt) {
  S.code = code; $('#roomCode').textContent = code.slice(0, 4) + ' ' + code.slice(4);
  $('#shareUrl').value = `${location.origin}/receive#${code}`;
  $('#shareNative').hidden = !navigator.share;
  clearInterval(S.expiryTimer);
  const upd = () => { const left = (expiresAt - Date.now()) / 1000; $('#expiryNote').textContent = left > 0 ? `Link expires in ${fmtDuration(left)} (${new Date(expiresAt).toLocaleTimeString([], { timeStyle: 'short' })}). Keep this page open while receivers connect.` : 'This link has expired.'; };
  upd(); S.expiryTimer = setInterval(upd, 15000);
}
function closeSendRoom(clearStore = true) {
  if (S.room) { S.room.close(true); S.room = null; }
  for (const p of S.peers.values()) if (p.active) { p.active = false; bumpActive(-1); }
  S.peers.clear(); clearInterval(S.expiryTimer); syncSendWarn();
  if (clearStore) roomStore.clear();
}
const syncSendWarn = () => { $('#sendKeepOpen').hidden = ![...S.peers.values()].some(p => p.active); };
function resetSendView() {
  closeSendRoom(true); S.target = null; S.resume = null;
  $('#sendShare').hidden = true; $('#sendPick').hidden = false; $('#createBtn').disabled = !S.items.length; $('#sendError').hidden = true; updateResumeNotice();
}
$('#closeRoom').onclick = async () => {
  const busy = [...S.peers.values()].some(p => p.active);
  if (busy && await dialog({ title: 'Close this room?', body: 'Transfers in progress will be cancelled.', actions: [{ label: 'Keep open', value: false, ghost: true }, { label: 'Close room', value: true, danger: true }] }) !== true) return;
  resetSendView();
};
$('#sendMore').onclick = () => { S.items = []; renderItems(); resetSendView(); };
$('#copyLink').onclick = () => copyText($('#shareUrl').value, $('#shareUrl'));
$('#copyCode').onclick = () => copyText(S.code || '');
$('#qrBtn').onclick = () => S.code && showQr('Scan to receive', $('#shareUrl').value, 'Open the camera on the other device and scan this code.');
$('#shareNative').onclick = async () => {
  const url = $('#shareUrl').value; if (!url) return;
  try { await navigator.share({ title: 'Receive files with Lintair', text: 'Open this link to receive files with Lintair:', url }); }
  catch (e) { if (e.name !== 'AbortError') copyText(url); }
};

function onRoomEvent(type, d) {
  const room = S.room; if (!room) return;
  if (type === 'signal') {
    const map = { open: ['Online', 'ok'], connecting: ['Connecting…', 'warn'], closed: ['Reconnecting…', 'warn'], restarting: ['Server restarting…', 'warn'] };
    const [t, k] = map[d.status] || ['…', '']; const pill = $('#sigPill'); pill.textContent = t; pill.className = 'pill ' + k;
    if ((d.status === 'closed' || d.status === 'restarting') && activeCount > 0) lintTrouble('trouble');
  } else if (type === 'created') {
    roomStore.set({ room: d.room, token: d.token, expiresAt: d.expiresAt, maxReceivers: d.maxReceivers });
    showLink(d.room, d.expiresAt); renderInvites();
    if (S.target) { sendRequestTo(S.target); S.target = null; }
  } else if (type === 'reconnected') {
    S.resume = null; updateResumeNotice(); showLink(room.room, d.expiresAt);
  } else if (type === 'peer') { const p = peerRow(d.peerId); const was = p.conn; p.conn = d.state; paintPeer(p); if (d.state === 'connected' && was !== 'connected') lint.react('happy'); else if (d.state === 'failed') lintTrouble('lost'); }
  else if (type === 'peer-offline') { const p = peerRow(d.peerId); p.conn = 'offline'; paintPeer(p); }
  else if (type === 'peer-left') { const p = S.peers.get(d.peerId); if (p) { if (p.active) { p.active = false; bumpActive(-1); } p.node.remove(); S.peers.delete(d.peerId); updatePeersEmpty(); } }
  else if (type === 'sender') onSenderEvent(d);
  else if (type === 'error') {
    if (S.resume && ['ROOM_NOT_FOUND', 'BAD_TOKEN'].includes(d.code)) { roomStore.clear(); S.resume = null; toast('Your previous link expired — creating a new one'); startRoom(null); return; }
    toast(d.message || 'Connection error', 'bad');
    if (d.fatal || ['EXPIRED', 'ROOM_CLOSED'].includes(d.code)) {
      roomStore.clear(); $('#expiryNote').textContent = d.message || 'This room is closed.'; $('#sigPill').textContent = 'Closed'; $('#sigPill').className = 'pill bad';
      $('#sendMore').hidden = false; for (const p of S.peers.values()) if (p.active) { p.active = false; bumpActive(-1); }
    }
  }
}
function updatePeersEmpty() { $('#noPeers').hidden = S.peers.size > 0; }
function peerRow(id) {
  let p = S.peers.get(id); if (p) return p;
  p = { id, n: ++S.order, conn: 'connecting', state: 'idle', bytes: 0, total: S.items.reduce((a, i) => a + i.file.size, 0), files: [], rate: new Rate(), active: false, histId: null, err: '' };
  p.node = h('li', { class: 'peer' }); S.peers.set(id, p); $('#peerList').append(p.node); updatePeersEmpty(); paintPeer(p); return p;
}
function onSenderEvent(d) {
  const p = peerRow(d.peerId);
  if (d.ev === 'progress') { p.bytes = d.bytes; p.files = d.files; p.speed = p.rate.push(d.bytes); paintPeer(p, true); if (p.total && d.bytes / p.total >= 0.5 && d.bytes < p.total) lint.say('sending', { auto: true, once: 'mid:' + (p.histId || p.id) }); return; }
  if (d.ev === 'state') {
    p.state = d.state; p.err = d.error || '';
    if (d.state === 'paused') lintTrouble('trouble');
    const sender = S.room?.peers.get(p.id)?.sender;
    if (d.state === 'sending' && !p.active) { p.active = true; p.riderDone = false; bumpActive(1); lint.say('sending', { auto: true, once: 'start:' + (sender?.tid || p.id) }); if (sender) { p.histId = sender.tid; sessionFiles.set(p.histId, S.items.slice()); recordHistory(p.histId, 'sent', { status: 'active', files: S.items.slice(0, 50).map(i => ({ name: i.file.name, size: i.file.size })), count: S.items.length, total: p.total, peer: `Receiver ${p.n}` }); } }
    if (['completed', 'failed', 'cancelled', 'declined'].includes(d.state)) {
      if (p.active) { p.active = false; bumpActive(-1); }
      const hid = p.histId || sender?.tid;
      if (hid && (p.histId || d.state !== 'declined')) recordHistory(hid, 'sent', { status: d.state === 'completed' ? 'completed' : d.state === 'failed' ? 'failed' : 'cancelled', error: d.error || '', ts: Date.now() });
      else if (d.state === 'declined' && sender) { sessionFiles.set(sender.tid, S.items.slice()); recordHistory(sender.tid, 'sent', { status: 'cancelled', error: 'Declined by receiver', files: S.items.slice(0, 50).map(i => ({ name: i.file.name, size: i.file.size })), count: S.items.length, total: p.total, peer: `Receiver ${p.n}` }); }
      if (d.state === 'completed') { lint.deliver(); lint.say('success', { auto: true, urgent: true, once: 'done:' + (hid || p.id) }); }
      else if (d.state === 'failed') lintTrouble('lost');
      if (d.state === 'completed') { p.bytes = p.total; if (![...S.peers.values()].some(x => x.state !== 'completed')) $('#sendMore').hidden = false; }
      else $('#sendMore').hidden = false;
    }
    syncSendWarn();
  }
  paintPeer(p);
}
function paintPeer(p, light = false) {
  const sig = [p.conn, p.state, p.err, p.bytes > 0, S.items.length].join('|');
  if (light && p.sig === sig && p.node.firstChild) return paintPeerProgress(p);
  p.sig = sig;
  const connTxt = { connecting: 'Connecting…', new: 'Connecting…', connected: 'Connected', disconnected: 'Connection interrupted', failed: 'Connection failed', closed: 'Disconnected', offline: 'Offline — waiting for them to return' }[p.conn] || p.conn;
  const stTxt = { idle: connTxt, offered: 'Waiting for the receiver to accept…', sending: 'Sending…', paused: 'Connection lost — resuming automatically…', completed: 'Delivered and verified', failed: 'Failed', cancelled: 'Cancelled', declined: 'Declined' }[p.state] || connTxt;
  const kind = p.state === 'completed' ? 'ok' : ['failed', 'cancelled', 'declined'].includes(p.state) ? 'bad' : '';
  const pct = p.total ? Math.min(100, p.bytes / p.total * 100) : (p.state === 'completed' ? 100 : 0);
  const sender = S.room?.peers.get(p.id)?.sender;
  const terminal = ['failed', 'cancelled', 'declined'].includes(p.state);
  const live = ['offered', 'sending', 'paused'].includes(p.state);
  const eta = p.state === 'sending' && p.speed > 1000 ? ` · ${fmtDuration((p.total - p.bytes) / p.speed)} left` : '';
  const showBar = ['sending', 'paused', 'completed', 'failed', 'cancelled'].includes(p.state) && p.total > 0 || p.bytes > 0;
  const lane = p.state === 'sending' || p.state === 'paused' || (p.state === 'completed' && !!p.riderShown); // reserved row for Lint above the bar
  const riderOn = lane && !p.riderDone; // after Lint has flown away once he is not drawn again (the lane stays, so nothing shifts)
  p.node.replaceChildren(...[ // (nulls filtered: replaceChildren would print them as the text "null")
    h('div', { class: 'head' }, h('b', {}, h('span', { class: 'dot ' + (p.conn === 'connected' ? 'on' : p.conn === 'failed' ? 'bad' : 'warn') }), `Receiver ${p.n}`),
      h('div', { class: 'row' },
        live ? h('button', { class: 'btn sm ghost', type: 'button', onclick: () => S.room?.cancelPeer(p.id) }, 'Cancel') : null,
        terminal ? h('button', { class: 'btn sm', type: 'button', onclick: () => { p.state = 'idle'; p.bytes = 0; p.files = []; p.err = ''; p.riderShown = p.riderDone = false; S.room?.retryPeer(p.id); paintPeer(p); } }, icon('refresh'), 'Retry') : null,
        h('button', { class: 'btn sm ghost', type: 'button', 'aria-label': `Remove receiver ${p.n}`, onclick: () => S.room?.kick(p.id) }, icon('x')))),
    h('div', { class: 'st ' + kind, text: stTxt + (p.err && terminal ? ` — ${p.err}` : '') }),
    showBar ? h('div', {}, h('div', { class: 'bar-track' + (lane ? ' has-rider' : '') }, riderOn ? makeRider() : null, h('div', { class: 'bar ' + kind }, h('i', { style: null }))), h('div', { class: 'progress-head muted small' }, h('span', { class: 'pl', text: `${fmtBytes(p.bytes)} of ${fmtBytes(p.total)}${eta}` }), h('span', { class: 'pr', text: p.state === 'sending' && p.speed ? fmtBytes(p.speed) + '/s' : Math.round(pct) + '%' }))) : null,
    S.items.length > 1 && (p.state === 'sending' || p.state === 'paused' || p.state === 'completed') ? h('ul', { class: 'files' }, S.items.slice(0, 50).map((it, i) => {
      const fb = p.state === 'completed' ? it.file.size : (p.files[i] || 0);
      const row = h('li', { class: 'item' + (fb >= it.file.size ? ' done' : '') }, h('span', { class: 'ic-box' }, icon(fb >= it.file.size ? 'check' : 'file')),
        h('div', { class: 'info' }, h('div', { class: 'nm', text: it.path || it.file.name }), h('div', { class: 'meta', text: `${fmtBytes(fb)} / ${fmtBytes(it.file.size)}` }), h('div', { class: 'mini' }, h('i'))));
      row.querySelector('.mini i').style.width = (it.file.size ? Math.min(100, fb / it.file.size * 100) : 100) + '%'; return row;
    })) : null].filter(Boolean));
  paintPeerProgress(p);
}
function paintPeerProgress(p) {
  const pct = p.total ? Math.min(100, p.bytes / p.total * 100) : (p.state === 'completed' ? 100 : 0);
  const bar = p.node.querySelector('.bar i'); if (bar) bar.style.width = pct + '%';
  if (p.state === 'sending' || p.state === 'paused') p.riderShown = true;
  const track = p.node.querySelector('.bar-track');
  setRider(track, pct, p.state === 'completed' ? 'fin' : p.state === 'paused' ? 'idle' : 'run');
  if (p.state === 'completed' && track?.querySelector('.rider')) p.riderDone = true;
  const eta = p.state === 'sending' && p.speed > 1000 ? ` · ${fmtDuration((p.total - p.bytes) / p.speed)} left` : '';
  const l = p.node.querySelector('.pl'), r = p.node.querySelector('.pr');
  if (l) l.textContent = `${fmtBytes(p.bytes)} of ${fmtBytes(p.total)}${eta}`;
  if (r) r.textContent = p.state === 'sending' && p.speed ? fmtBytes(p.speed) + '/s' : Math.round(pct) + '%';
  p.node.querySelectorAll('.files .item').forEach((row, i) => {
    const it = S.items[i]; if (!it) return; const fb = p.state === 'completed' ? it.file.size : (p.files[i] || 0);
    const m = row.querySelector('.mini i'); if (m) m.style.width = (it.file.size ? Math.min(100, fb / it.file.size * 100) : 100) + '%';
    const meta = row.querySelector('.meta'); if (meta) meta.textContent = `${fmtBytes(fb)} / ${fmtBytes(it.file.size)}`;
    row.classList.toggle('done', fb >= it.file.size);
  });
}

// invite saved devices to the open room
function renderInvites() {
  const list = devices.list(); const ul = $('#inviteList'); $('#inviteCard').hidden = !list.length || !S.room;
  ul.replaceChildren(...list.map(d => {
    const on = presenceOnline.has(d.id); const rq = [...S.requests.values()].find(r => r.to === d.id);
    const st = rq ? ({ pending: 'Sending request…', delivered: 'Waiting for them to accept…', accepted: 'Accepted — they are joining', declined: 'Declined', offline: 'Offline', error: 'Failed' })[rq.status] || '' : '';
    return h('li', { class: 'item' }, h('span', { class: 'dot ' + (on ? 'on' : '') }),
      h('div', { class: 'info' }, h('div', { class: 'nm', text: devName(d) }), h('div', { class: 'meta', text: st || (on ? 'Online' : 'Offline') })),
      h('button', { class: 'btn sm primary', type: 'button', disabled: !on || (rq && rq.status === 'pending'), onclick: () => sendRequestTo(d.id) }, rq && rq.status !== 'offline' ? 'Send again' : 'Send request'));
  }));
}
function sendRequestTo(id) {
  if (!S.room?.room || !presence?.ready) { toast('Not connected to device service yet', 'bad'); return; }
  const reqId = presence.request(id, S.room.room, S.room.token, settings.get().deviceName || 'A Lintair device');
  if (!reqId) { toast('Could not send the request', 'bad'); return; }
  S.requests.set(reqId, { to: id, status: 'pending' }); renderInvites();
}

// ═════════════════════════════ RECEIVE ═════════════════════════════
const R = { room: null, code: null, files: [], rate: new Rate(), histId: null, blobs: new Map(), active: false, savedAny: false, sink: null };
function onEnterReceive() {
  const m = parseRoomInput(location.hash); if (m && !R.room) $('#joinInput').value = m;
  if (!R.room) { $('#recvConnect').hidden = false; $('#recvSession').hidden = true; }
}
$('#joinInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#joinBtn').click(); });
$('#joinBtn').onclick = () => {
  const code = parseRoomInput($('#joinInput').value);
  if (!code) { const e = $('#joinError'); e.hidden = false; e.textContent = 'That doesn’t look like a valid sharing link or 8-character room code.'; return; }
  $('#joinError').hidden = true; connectRoom(code);
};
async function connectRoom(code) {
  await configReady; closeRecvRoom(false);
  R.code = code; R.files = []; R.blobs.clear(); R.savedAny = false; R.rate = new Rate();
  $('#recvConnect').hidden = true; $('#recvSession').hidden = false;
  for (const id of ['offer', 'recvProgress', 'recvSaveAll', 'recvRetry', 'recvDone', 'recvError']) $('#' + id).hidden = true;
  $('#recvFiles').replaceChildren(); $('#recvCancel').hidden = false; rider('reset'); R.riderShown = false;
  setRecvStatus('Connecting…', 'warn');
  R.room = new ReceiverRoom({ code, ice: CONFIG.iceServers, restore: receiverStore.get(code), onEvent: onRecvEvent });
  R.room.start();
}
function setRecvStatus(text, kind = '') { $('#recvStatus').textContent = text; const p = $('#recvPill'); p.className = 'pill ' + kind; p.textContent = { ok: 'Connected', warn: 'Connecting', bad: 'Problem', '': 'Idle' }[kind]; }
function closeRecvRoom(leave = true) {
  if (R.room) { R.room.close(leave); R.room = null; }
  if (R.active) { R.active = false; bumpActive(-1); }
  syncRecvWarn();
}
function onRecvEvent(type, d) {
  const room = R.room; if (!room) return;
  if (type === 'signal') { if (d.status === 'closed' && !room.closed) setRecvStatus('Connection paused — reconnecting automatically…', 'warn'); else if (d.status === 'restarting') setRecvStatus('Server restarting — reconnecting…', 'warn'); }
  else if (type === 'joined') { receiverStore.set(R.code, { peerId: room.peerId, token: room.token }); clearTimeout(R.waitTimer); R.connected = false; R.waitTimer = setTimeout(() => { if (!R.connected && R.room === room) lint.say('receiving', { auto: true, index: 2, once: 'wait:' + R.code }); }, 3500); setRecvStatus(d.senderOnline === false ? 'Joined. The sender is offline — waiting for them to return.' : 'Joined. Connecting to the sender…', 'warn'); }
  else if (type === 'sender') { if (!d.online) setRecvStatus('The sender went offline — waiting for them to return.', 'warn'); }
  else if (type === 'peer') {
    if (d.state === 'connected') { if (!R.connected) { R.connected = true; clearTimeout(R.waitTimer); lint.react('happy'); } if (!['receiving', 'completed'].includes(room.rx.state)) setRecvStatus('Connected to sender. Waiting for the file offer…', 'ok'); }
    else if (['disconnected', 'failed'].includes(d.state) && !room.rx.done) { setRecvStatus('Connection interrupted — reconnecting…', 'warn'); lintTrouble(d.state === 'failed' ? 'lost' : 'trouble'); }
  }
  else if (type === 'error') {
    $('#recvError').hidden = false; $('#recvError').textContent = d.message || 'Connection error'; setRecvStatus('Could not connect', 'bad');
    if (d.fatal || ['ROOM_NOT_FOUND', 'ROOM_FULL', 'EXPIRED', 'ROOM_CLOSED', 'KICKED'].includes(d.code)) { receiverStore.clear(R.code); $('#recvRetry').hidden = d.code === 'ROOM_FULL' ? false : true; $('#recvCancel').hidden = true; $('#recvDone').hidden = false; if (R.active) { R.active = false; bumpActive(-1); } }
  }
  else if (type === 'rx') onRx(d);
  syncRecvWarn();
}
function onRx(d) {
  const rx = R.room.rx;
  if (d.ev === 'manifest') {
    R.files = d.files; R.blobs.clear(); R.rate = new Rate(); R.histId = null; $('#recvError').hidden = true;
    $('#offerFiles').replaceChildren(...d.files.map(f => h('li', { class: 'item' }, h('span', { class: 'ic-box' }, icon('file')), h('div', { class: 'info' }, h('div', { class: 'nm', text: f.path || f.name }), h('div', { class: 'meta', text: `${fmtBytes(f.size)}${f.type && f.type !== 'application/octet-stream' ? ' · ' + f.type : ''}` })))));
    $('#offerSummary').textContent = `${d.files.length} file${d.files.length === 1 ? '' : 's'} · ${fmtBytes(d.total)}. Check that you expect these before accepting.`;
    $('#offer').hidden = false; $('#recvProgress').hidden = true; $('#recvSaveAll').hidden = true; $('#recvRetry').hidden = true; $('#recvDone').hidden = true; $('#recvCancel').hidden = false;
    setRecvStatus('The sender is ready — review and accept.', 'ok');
    lint.say('receiving', { auto: true, urgent: true, index: 0, once: 'offer:' + (rx.tid || R.code) });
  } else if (d.ev === 'state') {
    const st = d.state;
    if (st === 'receiving') {
      $('#offer').hidden = true; $('#recvProgress').hidden = false; $('#recvError').hidden = true; $('#recvRetry').hidden = true; setRecvStatus('Receiving files…', 'ok');
      if (!R.active) { R.active = true; bumpActive(1); }
      rider('run');
    } else if (st === 'paused') { setRecvStatus('Connection lost — resuming automatically from the last verified data…', 'warn'); rider('idle'); }
    else if (['completed', 'failed', 'cancelled'].includes(st)) {
      if (R.active) { R.active = false; bumpActive(-1); }
      if (R.histId) recordHistory(R.histId, 'received', { status: st === 'completed' ? 'completed' : st === 'failed' ? 'failed' : 'cancelled', error: d.error || '', ts: Date.now() });
      else if (st === 'cancelled' && rx.tid) recordHistory(rx.tid, 'received', { status: 'cancelled', error: d.error || '', files: R.files.slice(0, 50).map(f => ({ name: f.name, size: f.size })), count: R.files.length, total: rx.total, peer: 'Sender' });
      $('#offer').hidden = true; $('#recvDone').hidden = false;
      if (st === 'completed') {
        lint.deliver(); lint.say('success', { auto: true, urgent: true, once: 'rdone:' + (rx.tid || R.code) });
        setRecvStatus('All files received and verified.', 'ok'); $('#recvCancel').hidden = true; $('#recvLabel').textContent = 'Transfer complete'; setBar(1, true);
        receiverStore.clear(R.code); $('#recvSaveAll').hidden = !R.blobs.size;
      } else {
        $('#recvError').hidden = false; $('#recvError').textContent = d.error || (st === 'cancelled' ? 'The transfer was cancelled.' : 'The transfer failed.');
        setRecvStatus(st === 'failed' ? 'Transfer failed' : 'Transfer cancelled', 'bad'); if (st === 'failed') lintTrouble('lost'); $('#recvRetry').hidden = false; $('#recvCancel').hidden = true; rider('fin');
      }
    }
  } else if (d.ev === 'progress') {
    const sp = R.rate.push(d.bytes); const pct = d.total ? Math.min(100, d.bytes / d.total * 100) : 100;
    setBar(pct / 100); $('#recvPct').textContent = Math.round(pct) + '%'; $('#recvLabel').textContent = 'Receiving';
    if (pct >= 50 && pct < 100) lint.say('sending', { auto: true, once: 'rmid:' + (R.room.rx.tid || R.code) });
    $('#recvDetail').textContent = `${fmtBytes(d.bytes)} of ${fmtBytes(d.total)}` + (sp > 1000 ? ` · ${fmtDuration((d.total - d.bytes) / sp)} left` : '');
    $('#recvSpeed').textContent = sp ? fmtBytes(sp) + '/s' : '';
    if (!R.histId && R.room.rx.accepted) { R.histId = R.room.rx.tid; recordHistory(R.histId, 'received', { status: 'active', files: R.files.slice(0, 50).map(f => ({ name: f.name, size: f.size })), count: R.files.length, total: d.total, peer: 'Sender' }); }
    paintRecvFiles(d.files);
  } else if (d.ev === 'file') {
    if (d.blob) R.blobs.set(d.id, d); paintRecvFiles();
    if (d.blob && R.files.length === 1) saveBlob(d.blob, d.meta.name);
  }
}
function setBar(frac, ok = false) { const b = $('#recvBar'); b.style.width = Math.round(frac * 1000) / 10 + '%'; b.parentElement.className = 'bar' + (ok ? ' ok' : ''); if (ok) $('#recvPct').textContent = '100%'; rider(ok ? 'fin' : 'run', frac * 100); }
// Receiver-side Lint: created once per transfer, flies along #recvBar, flutters away on completion / cancel / failure.
function rider(mode, pct) {
  const track = $('#recvTrack'); if (!track) return;
  if (mode === 'reset') { track.querySelector('.rider')?.remove(); track.classList.remove('has-rider'); return; }
  const old = track.querySelector('.rider'); if (old && mode !== 'fin' && (old.classList.contains('fin') || old.classList.contains('gone'))) old.remove(); // a retry brings Lint back
  if (!track.querySelector('.rider')) { if (mode === 'fin' && !R.riderShown) return; track.classList.add('has-rider'); track.prepend(makeRider()); }
  R.riderShown = true; setRider(track, pct ?? (parseFloat($('#recvBar').style.width) || 0), mode);
}
const syncRecvWarn = () => { $('#recvKeepOpen').hidden = !R.active; };
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob); const a = h('a', { href: url, download: safeName(name) }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 120000);
}
// Incremental: rows are created once and updated in place; unchanged values cause no DOM writes
// (was: every row rebuilt on each file completion and every row rewritten on each progress event, i.e. O(files) DOM work per event).
function paintRecvFiles(bytes) {
  const rx = R.room?.rx; if (!rx) return;
  const ul = $('#recvFiles'), n = R.files.length;
  if (!ul._rows || ul._rows.length !== n || ul.childNodes.length !== n) { ul._rows = new Array(n).fill(null); ul.replaceChildren(...Array.from({ length: n }, () => document.createComment(''))); }
  const rows = ul._rows, pct = (f, got) => (f.size ? Math.min(100, got / f.size * 100) : 100) + '%';
  const saveBtn = (entry, f) => h('button', { class: 'btn sm', type: 'button', onclick: () => saveBlob(entry.blob, f.name) }, icon('down'), 'Save');
  for (let i = 0; i < n; i++) {
    const f = R.files[i], done = !!rx.files[i]?.done, entry = R.blobs.get(i);
    const got = done ? f.size : ((bytes ? bytes[i] : rx.files[i]?.verified) || 0);
    let row = rows[i];
    if (!row || row.f !== f || (row.done && !done)) {
      const node = h('li', { class: 'item' + (done ? ' done' : '') }, h('span', { class: 'ic-box' }, icon(done ? 'check' : 'file')),
        h('div', { class: 'info' }, h('div', { class: 'nm', text: f.path || f.name }), h('div', { class: 'meta', text: done ? `${fmtBytes(f.size)} · verified${entry ? '' : ' · saved to disk'}` : `${fmtBytes(got)} / ${fmtBytes(f.size)}` }), h('div', { class: 'mini' }, h('i'))),
        done && entry ? saveBtn(entry, f) : null);
      const bar = node.querySelector('.mini i'); bar.style.width = pct(f, got);
      ul.childNodes[i].replaceWith(node);
      rows[i] = { f, done, entry: !!entry, got, node, meta: node.querySelector('.meta'), bar, btn: !!(done && entry) };
    } else if (done && (!row.done || (entry && !row.btn))) { // finished (or its Blob arrived): update this row in place
      if (!row.done) { row.node.classList.add('done'); row.node.querySelector('.ic-box').replaceChildren(icon('check')); row.bar.style.width = '100%'; }
      row.meta.textContent = `${fmtBytes(f.size)} · verified${entry ? '' : ' · saved to disk'}`;
      if (entry && !row.btn) { row.node.append(saveBtn(entry, f)); row.btn = true; }
      row.done = true; row.entry = !!entry; row.got = got;
    } else if (!done && row.got !== got) {
      row.got = got; row.bar.style.width = pct(f, got); row.meta.textContent = `${fmtBytes(got)} / ${fmtBytes(f.size)}`;
    }
  }
}
const fsSupported = () => typeof window.showSaveFilePicker === 'function';
async function pickSinkFactory() {
  const files = R.files, total = R.room.rx.total;
  if (!fsSupported() || total < 256 * MiB) return null;       // small transfers: in-memory Blob is fine
  const mk = async handle => { const w = await handle.createWritable(); return { write: u8 => w.write(u8), finish: async () => { await w.close(); return null; }, abort: async () => { try { await w.abort(); } catch { /* ignore */ } } }; };
  try {
    if (files.length === 1) { const hnd = await window.showSaveFilePicker({ suggestedName: files[0].name }); return async () => mk(hnd); }
    if (window.showDirectoryPicker) {
      const dir = await window.showDirectoryPicker({ mode: 'readwrite' }); const used = new Set();
      return async meta => { let n = meta.name, k = 1; while (used.has(n)) n = meta.name.replace(/(\.[^.]*)?$/, ` (${k++})$1`); used.add(n); return mk(await dir.getFileHandle(n, { create: true })); };
    }
  } catch (e) { if (e.name === 'AbortError') throw e; }
  return null;
}
$('#acceptBtn').onclick = async () => {
  const rx = R.room?.rx; if (!rx) return;
  $('#acceptBtn').disabled = true;
  try { const f = await pickSinkFactory(); await rx.accept(f); }
  catch (e) { if (e.name !== 'AbortError') { $('#recvError').hidden = false; $('#recvError').textContent = 'Could not prepare the download: ' + e.message; } }
  finally { $('#acceptBtn').disabled = false; }
};
$('#declineBtn').onclick = () => { R.room?.rx.decline(); };
$('#recvSaveAll').onclick = async () => { for (const [, e] of R.blobs) { saveBlob(e.blob, e.meta.name); await new Promise(r => setTimeout(r, 400)); } };
$('#recvCancel').onclick = () => { if (R.room && !R.room.rx.done && R.room.rx.tid) R.room.rx.cancel(); resetReceive(); };
$('#recvDone').onclick = () => resetReceive();
$('#recvRetry').onclick = () => {
  $('#recvError').hidden = true; setRecvStatus('Retrying…', 'warn');
  if (R.room && !R.room.closed) { R.room.sig.kick(); setTimeout(() => R.room?.resync(), 600); $('#recvCancel').hidden = false; $('#recvRetry').hidden = true; }
  else if (R.code) connectRoom(R.code);
};
function resetReceive() { closeRecvRoom(true); rider('reset'); R.riderShown = false; R.files = []; R.blobs.clear(); $('#recvSession').hidden = true; $('#recvConnect').hidden = false; $('#joinInput').value = ''; if (location.hash) history_.replaceState(history_.state || {}, '', '/receive'); }

// ═════════════════════════════ SAVED DEVICES ═════════════════════════════
let idNote = '', identity = null, presence = null, presenceOnline = new Set(), presenceTimer = null;
const myName = () => settings.get().deviceName || '';
function deviceLink() { return `${location.origin}/devices#add=${identity.id}${myName() ? '&name=' + encodeURIComponent(myName()) : ''}`; }
async function initIdentity() {
  try { identity = await loadIdentity(); } catch (e) { $('#myId').textContent = 'unavailable'; idNote = 'This browser doesn’t support the secure storage needed for Saved Devices' + (e?.message ? ' (' + e.message + ').' : '.'); return; }
  $('#myId').textContent = identity.id;
  idNote = identity.persistent ? 'Clearing this site’s data deletes the key and gives you a new ID. People who saved your old ID will need to add you again.' : 'Storage is blocked in this browser mode, so your ID will change when you reload.';
  const s = settings.get();
  presence = new Presence(identity, {
    onState: st => { const p = $('#presencePill'); p.textContent = { online: settings.get().discoverable ? 'Online' : 'Online (hidden)', connecting: 'Connecting…', offline: 'Offline' }[st] || 'Offline'; p.className = 'pill ' + (st === 'online' ? 'ok' : st === 'connecting' ? 'warn' : ''); if (st !== 'online' && presenceOnline.size) { presenceOnline = new Set(); paintDevices(); renderInvites(); } },
    onReady: () => queryPresence(),
    onStatus: set => { const same = set.size === presenceOnline.size && [...set].every(x => presenceOnline.has(x)); presenceOnline = set; if (!same) { paintDevices(); renderInvites(); } },
    onRequest: onDeviceRequest, onRequestClosed: id => { const i = reqQueue.findIndex(r => r.reqId === id); if (i >= 0) reqQueue.splice(i, 1); if (pendingReq && pendingReq.reqId === id) closeDialog(); },
    onResult: m => { const r = S.requests.get(m.reqId); if (r) { r.status = m.status; renderInvites(); if (m.status === 'declined') toast('The device declined your request'); if (m.status === 'offline') toast('That device is offline', 'bad'); if (m.status === 'error') toast(m.message || 'Request failed', 'bad'); } }
  });
  presence.start({ visible: s.discoverable, name: s.deviceName });
  clearInterval(presenceTimer); presenceTimer = setInterval(() => { if (!document.hidden) queryPresence(); }, 20000);
}
function queryPresence() { presence?.query(devices.list().map(d => d.id)); }
function onEnterDevices() {
  const s = settings.get(); $('#myName').value = s.deviceName; $('#optDiscoverable').checked = s.discoverable; $('#optOnlySaved').checked = s.onlyFromSaved;
  if (identity) $('#myId').textContent = identity.id;
  const m = /^#add=([^&]+)(?:&name=(.*))?$/.exec(location.hash);
  if (m) { const id = parseDeviceId(m[1]); if (id) { $('#addId').value = id; let n = ''; try { n = decodeURIComponent(m[2] || ''); } catch { /* ignore */ } $('#addName').value = cleanLabel(n); toast('Device details filled in — check them and press Save'); } history_.replaceState(history_.state || {}, '', '/devices'); }
  paintDevices(); queryPresence();
}
$('#myName').addEventListener('change', () => { const n = cleanLabel($('#myName').value); $('#myName').value = n; settings.patch({ deviceName: n }); presence?.update({ name: n }); });
$('#optDiscoverable').onchange = e => { settings.patch({ discoverable: e.target.checked }); presence?.update({ visible: e.target.checked }); };
$('#optOnlySaved').onchange = e => settings.patch({ onlyFromSaved: e.target.checked });
$('#idInfo').onclick = () => dialog({ title: 'About your Lintair ID', body: [
  'Your Lintair ID is made from a public key. The matching private key is created in this browser and kept in its storage. The browser doesn’t let Lintair export it, so it is never sent to the server or to other devices.',
  'Lintair only uses it to prove that this ID really belongs to you when you show as online to saved devices.',
  idNote], actions: [{ label: 'Got it', value: null, primary: true }] });
$('#addTip').onclick = () => dialog({ title: 'Tip', body: 'Ask them to show their QR code and scan it with your camera app. It opens this page with their ID already filled in.', actions: [{ label: 'Got it', value: null, primary: true }] });
$('#copyMyId').onclick = () => identity && copyText(identity.id);
$('#myQr').onclick = () => identity ? showQr('Your Lintair QR', deviceLink(), `Scanning opens Lintair with ${identity.id} ready to add.`) : toast('Device ID unavailable', 'bad');
$('#refreshDevices').onclick = () => { presence?.probe(); queryPresence(); toast('Checking devices…'); };
$('#addForm').onsubmit = e => {
  e.preventDefault(); const err = $('#addError'); err.hidden = true;
  const id = parseDeviceId($('#addId').value), name = cleanLabel($('#addName').value);
  if (!id) { err.hidden = false; err.textContent = 'Enter a valid Lintair ID (LT-XXXX-XXXX-XXXX).'; return; }
  if (identity && id === identity.id) { err.hidden = false; err.textContent = 'That is this device’s own ID.'; return; }
  if (!name) { err.hidden = false; err.textContent = 'Give the device a name.'; return; }
  if (!devices.add({ id, name })) { err.hidden = false; err.textContent = 'This device is already saved.'; return; }
  $('#addId').value = ''; $('#addName').value = ''; toast('Device saved', 'ok'); paintDevices(); queryPresence();
};
function paintDevices() {
  const ul = $('#deviceList'); ul.dataset.empty = 'No saved devices yet.';
  const list = devices.list();
  ul.replaceChildren(...list.map(d => {
    const on = presenceOnline.has(d.id);
    return h('li', { class: 'item' }, h('span', { class: 'dot ' + (on ? 'on' : ''), title: on ? 'Online' : 'Offline' }),
      h('div', { class: 'info' }, h('div', { class: 'nm' }, devName(d), h('span', { class: 'tag ' + (on ? 'ok' : ''), text: on ? 'Online' : 'Offline' })), h('div', { class: 'meta mono', text: d.id })),
      h('div', { class: 'acts' },
        h('button', { class: 'btn sm primary', type: 'button', disabled: !on, title: on ? '' : 'Offline devices can’t receive requests', onclick: () => { S.target = d.id; go('/send'); } }, icon('up'), 'Send'),
        h('button', { class: 'btn sm ghost', type: 'button', 'aria-label': `Rename ${devName(d)}`, onclick: () => renameDevice(d) }, icon('edit')),
        h('button', { class: 'btn sm ghost', type: 'button', 'aria-label': `Remove ${devName(d)}`, onclick: () => removeDevice(d) }, icon('trash'))));
  }));
}
async function renameDevice(d) {
  const input = h('input', { type: 'text', maxlength: 40, value: d.name || '', 'aria-label': 'Device name' });
  const v = await dialog({ title: 'Rename device', body: [input], actions: [{ label: 'Cancel', value: null, ghost: true }, { label: 'Save', value: () => cleanLabel(input.value), primary: true }] });
  if (v) { devices.rename(d.id, v); paintDevices(); renderInvites(); }
}
async function removeDevice(d) {
  if (await dialog({ title: `Remove ${devName(d)}?`, body: 'It will only be removed from this browser.', actions: [{ label: 'Cancel', value: false, ghost: true }, { label: 'Remove', value: true, danger: true }] })) { devices.remove(d.id); paintDevices(); renderInvites(); }
}
// incoming transfer requests from other devices
let pendingReq = null; const reqQueue = [];
function onDeviceRequest(m) {
  const saved = devices.find(m.from);
  if (settings.get().onlyFromSaved && !saved) return; // ignored silently
  lint.react('alert'); reqQueue.push(m); nextRequest();
}
async function nextRequest() {
  if (pendingReq || !reqQueue.length) return;
  const m = pendingReq = reqQueue.shift();
  if (m.expiresAt < Date.now()) { pendingReq = null; return nextRequest(); }
  const saved = devices.find(m.from);
  const who = saved ? devName(saved) : (cleanLabel(m.fromName) || 'Unknown device');
  const body = [h('p', {}, h('b', { text: who }), ' wants to send you files.'), h('p', { class: 'muted small mono', text: m.from }),
    saved ? null : h('p', { class: 'muted small', text: 'This device isn’t in your saved list and the name is chosen by the sender. Only accept if you expect it.' })];
  const timer = setTimeout(() => { if (pendingReq === m) closeDialog(); }, Math.max(1000, m.expiresAt - Date.now()));
  const v = await dialog({ title: 'Incoming transfer request', cls: 'incoming', body, actions: [{ label: 'Decline', value: false, ghost: true }, { label: 'Accept', value: true, primary: true }] });
  clearTimeout(timer); pendingReq = null;
  if (v === true) { presence.respond(m.reqId, true); go('/receive'); $('#joinInput').value = m.room; connectRoom(m.room); }
  else if (v === false) presence.respond(m.reqId, false);
  nextRequest();
}

// ═════════════════════════════ HISTORY ═════════════════════════════
let histFilter = 'all';
$$('.tab').forEach(t => t.onclick = () => { histFilter = t.dataset.f; $$('.tab').forEach(x => x.classList.toggle('on', x === t)); renderHistory(); });
function renderHistory() {
  const ul = $('#historyList'); ul.dataset.empty = 'Nothing here yet.';
  const list = history.list().filter(e => histFilter === 'all' || (histFilter === 'sent' ? e.dir === 'sent' : e.dir === 'received'));
  $('#clearHistory').disabled = !history.list().length;
  ul.replaceChildren(...list.map(e => {
    const kind = { completed: 'ok', failed: 'bad', cancelled: 'warn', active: '' }[e.status] || '';
    const label = { completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', active: 'In progress' }[e.status] || e.status;
    const retry = e.dir === 'sent' && ['failed', 'cancelled'].includes(e.status);
    const n = Math.max(1, e.count || 1);
    const names = (e.files || []).slice(0, 3).map(f => f && f.name).filter(Boolean).join(', ');
    const meta = [e.dir === 'sent' ? 'Sent' : 'Received', `${n} file${n > 1 ? 's' : ''}`, Number.isFinite(e.total) ? fmtBytes(e.total) : '', e.ts ? fmtDate(e.ts) : ''].filter(Boolean).join(' · ');
    return h('li', { class: 'item' + (e.status === 'completed' ? ' done' : '') }, h('span', { class: 'ic-box' }, icon(e.dir === 'sent' ? 'up' : 'down')),
      h('div', { class: 'info' }, h('div', { class: 'nm' }, histTitle(e), h('span', { class: 'tag ' + kind, text: label })),
        h('div', { class: 'meta', text: meta }),
        n > 1 && names ? h('div', { class: 'meta', text: names + (n > 3 ? '…' : '') }) : null, e.error && e.status !== 'completed' ? h('div', { class: 'meta', text: e.error }) : null),
      h('div', { class: 'acts' },
        retry ? h('button', { class: 'btn sm', type: 'button', onclick: () => retryHistory(e) }, icon('refresh'), 'Retry') : null,
        e.status === 'active' ? null : h('button', { class: 'btn sm ghost', type: 'button', 'aria-label': 'Remove entry', onclick: () => { history.remove(e.id); renderHistory(); } }, icon('trash'))));
  }));
}
function retryHistory(e) {
  const items = sessionFiles.get(e.id);
  if (!items) { toast('The original files are no longer available after a reload — select them again to resend.'); S.items = []; renderItems(); go('/send'); return; }
  closeSendRoom(true); S.items = items.slice(); renderItems(); $('#sendShare').hidden = true; $('#sendPick').hidden = false; go('/send'); toast('Files restored — create a new link to retry');
}
$('#clearHistory').onclick = async () => {
  if (await dialog({ title: 'Clear transfer history?', body: 'This removes the list on this device. It does not delete any files.', actions: [{ label: 'Cancel', value: false, ghost: true }, { label: 'Clear', value: true, danger: true }] })) { history.clear(); renderHistory(); }
};

// ═════════════════════════════ lifecycle ═════════════════════════════
function revive() { S.room?.probe(); R.room?.probe(); presence?.probe(); setWake(activeCount > 0); }
document.addEventListener('visibilitychange', () => { if (!document.hidden) revive(); });
window.addEventListener('pageshow', revive);
window.addEventListener('focus', revive);
window.addEventListener('online', () => { S.room?.sig.kick(); R.room?.sig.kick(); presence?.sig.kick(); toast('Back online', 'ok'); });
window.addEventListener('offline', () => toast('You are offline — Lintair will reconnect automatically', 'bad'));

history.sweepInterrupted();
render();
initIdentity();

// Hidden benchmark readout (only with ?bench=1 / remembered flag); loaded lazily so normal use is unaffected.
if (/[?&]bench=/.test(location.search) || (() => { try { return localStorage.getItem('lintair.bench') === '1'; } catch { return false; } })()) {
  import('./bench.js').then(m => { if (m.benchEnabled()) m.start(() => [
    ...(S.room ? [...S.room.peers.values()].map(p => ({ stats: p.sender.stats(), pc: p.pc })) : []),
    ...(R.room && R.room.rx ? [{ stats: R.room.rx.stats(), pc: R.room.pc }] : []),
  ].filter(t => t.stats.state !== 'idle')); }).catch(() => {});
}
