// Hidden benchmark readout. Only loaded when the page is opened with ?bench=1 (remembered until ?bench=0).
// Shows connection path, message size, flow-control window, live/average speed and memory, with a "Copy JSON" button
// so results from real devices (iPad, Android) can be pasted back. Never touches transfer behaviour.
import { connInfo } from './session.js';
import { perf, diagnostics } from './perf.js';

const MB = 1048576;
export function benchEnabled() {
  try {
    const q = new URLSearchParams(location.search).get('bench');
    const msg = Number(new URLSearchParams(location.search).get('msg')); if (msg >= 16384) globalThis.__lintairMsgSize = msg; // message-size override for A/B runs
    if (q === '1') localStorage.setItem('lintair.bench', '1'); else if (q === '0') localStorage.removeItem('lintair.bench');
    return localStorage.getItem('lintair.bench') === '1';
  } catch { return new URLSearchParams(location.search).get('bench') === '1'; }
}

/** Device / browser facts for the JSON (iPadOS reports a Mac UA, so platform + touch points identify it). */
function deviceInfo() {
  const n = navigator, c = n.connection || {};
  return { ua: n.userAgent, platform: n.platform, maxTouchPoints: n.maxTouchPoints, deviceMemoryGB: n.deviceMemory, cores: n.hardwareConcurrency, devicePixelRatio: globalThis.devicePixelRatio, visibility: document.visibilityState, netType: c.effectiveType, netDownlinkMbps: c.downlink, netRttMs: c.rtt, saveData: c.saveData };
}

/** targets(): () => [{ stats, pc }] for every active sender peer / the receiver. */
export function start(targets) {
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99999;max-width:min(94vw,420px);background:#000d;color:#9f9;font:11px/1.35 ui-monospace,Menlo,monospace;padding:8px;border-radius:8px;white-space:pre-wrap;word-break:break-all';
  const pre = document.createElement('div'); const btn = document.createElement('button'); btn.textContent = 'Copy JSON'; btn.style.cssText = 'margin-top:6px;font:inherit;padding:2px 8px';
  box.append(pre, btn); document.body.append(box);
  const track = new Map(); let latest = null;
  btn.onclick = async () => { const txt = JSON.stringify(latest, null, 1); try { await navigator.clipboard.writeText(txt); btn.textContent = 'Copied'; } catch { const ta = document.createElement('textarea'); ta.value = txt; ta.style.cssText = 'width:100%;height:120px'; box.append(ta); ta.select(); btn.textContent = 'Select + copy'; } setTimeout(() => (btn.textContent = 'Copy JSON'), 2000); };
  let conn = new Map(), lastConn = 0;
  setInterval(async () => {
    const now = performance.now(); const list = targets(); const out = [];
    if (now - lastConn > 2000) { lastConn = now; for (const t of list) if (t.pc) conn.set(t.pc, await connInfo(t.pc)); }
    for (const t of list) {
      const st = t.stats, bytes = st.role === 'sender' ? st.acked : st.received; let k = track.get(t.pc || st);
      if (!k) track.set(t.pc || st, k = { last: bytes, lastT: now, speed: 0, peak: 0, maxHeap: 0 });
      if (now - k.lastT >= 1000) { k.speed = (bytes - k.last) / MB / ((now - k.lastT) / 1000); k.last = bytes; k.lastT = now; k.peak = Math.max(k.peak, k.speed); }
      const heap = performance.memory ? Math.round(performance.memory.usedJSHeapSize / MB) : undefined; if (heap) k.maxHeap = Math.max(k.maxHeap, heap);
      const secs = st.startedAt ? ((st.endedAt || Date.now()) - st.startedAt) / 1000 : 0;
      out.push({ ...st, secs: +secs.toFixed(1), avgMBps: secs > 0 ? +(bytes / MB / secs).toFixed(2) : 0, liveMBps: +k.speed.toFixed(2), peakMBps: +k.peak.toFixed(2), conn: conn.get(t.pc) || { path: 'unknown' }, jsHeapMB: heap, jsHeapPeakMB: k.maxHeap || undefined });
    }
    const snap = perf.on ? perf.snapshot() : null;
    latest = { app: 'lintair-bench', at: new Date().toISOString(), ua: navigator.userAgent, deviceMemoryGB: navigator.deviceMemory, cores: navigator.hardwareConcurrency, transfers: out, perf: snap, diagnostics: snap && out.length ? diagnostics(snap, out[0], out[0].conn, deviceInfo()) : null }; window.__lintairBench = latest;
    pre.textContent = out.length ? out.map(o => `${o.role} ${o.state}\n${o.conn.path} ${o.conn.local || ''}/${o.conn.remote || ''} ${o.conn.protocol || ''}${o.conn.relayProtocol ? '/' + o.conn.relayProtocol : ''} rtt ${o.conn.rttMs ?? '?'}ms\nmsg ${Math.round((o.msg || 0) / 1024)}K  ${o.role === 'sender' ? `win ${(o.window / MB).toFixed(0)}/${(o.windowMax / MB).toFixed(0)}M hi ${(o.high / MB).toFixed(2)}M` : `budget ${(o.windowBudget / MB).toFixed(0)}M`}\n${o.liveMBps} MB/s now · ${o.avgMBps} avg · ${o.secs}s · pauses ${o.pauses}${o.jsHeapMB ? ` · heap ${o.jsHeapMB}M` : ''}`).join('\n— — —\n') : 'bench: waiting for a transfer…';
  }, 500);
  // once a second: per-second throughput and timing deltas for the instrumentation timeline (bench-only)
  setInterval(() => { if (!perf.on) return; const bytes = targets().reduce((a, t) => a + (t.stats.role === 'sender' ? t.stats.acked : t.stats.received), 0); perf.sample(performance.now(), bytes); }, 1000);
  if (!perf.on) return;
  // event-loop lag: how late a 100 ms timer fires (busy main thread => stalled receive/ack on phones); max kept per second
  let exp = performance.now() + 100; setInterval(() => { const n = performance.now(); perf.lag(Math.max(0, n - exp)); exp = n + 100; }, 100);
  // storage/quota estimate every 5 s where the browser has it (Safari/Chrome); the only memory-ish signal Safari exposes
  const est = async () => { try { if (navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); perf.storage = { usageMB: +((e.usage || 0) / MB).toFixed(1), quotaMB: +((e.quota || 0) / MB).toFixed(0) }; } } catch { /* unsupported */ } };
  est(); setInterval(est, 5000);
}
