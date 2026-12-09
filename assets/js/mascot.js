// Lint — Lintair's bird mascot. Pure DOM + CSS + Web Animations: no dependencies, no images, no network.
// Lives on the home page ONLY: on every other route it is hidden immediately and none of its bubbles, reactions or fly-bys run.
// Never intercepts taps outside its own small hit area and never touches transfers or scrolling.
import { MESSAGES, POOLS, makePicker } from './messages.js';

const reduced = () => !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const anim = (el, frames, opts) => { try { return el.animate(frames, opts).finished.catch(() => {}); } catch { return Promise.resolve(); } };
const MUTE_KEY = 'lintair.lint.dismissed';
let uid = 0;

export function birdSvg(cls = 'lint-svg') {
  const u = ++uid;
  return `<svg class="${cls}" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
<defs>
<linearGradient id="lb${u}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9150f6"/><stop offset="1" stop-color="#6322d6"/></linearGradient>
<linearGradient id="lw${u}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7b2ff2"/><stop offset="1" stop-color="#4f17b5"/></linearGradient>
</defs>
<ellipse cx="60" cy="112" rx="27" ry="4.5" fill="#000" opacity=".14"/>
<g class="lint-tail"><path d="M50 98 L42 114 L57 106Z" fill="#b4e900"/><path d="M64 99 L68 116 L75 103Z" fill="#7b2ff2"/></g>
<g stroke="#8db300" stroke-width="3" stroke-linecap="round" fill="none"><path d="M51 103v7M46 110h10"/><path d="M69 103v7M64 110h10"/></g>
<path d="M54 27C50 17 54 9 61 6c-1 7 1 14-1 21Z" fill="#b4e900"/>
<path d="M45 30C39 23 40 15 45 11c1 6 4 11 7 16Z" fill="#9150f6"/>
<path d="M66 28c2-8 7-13 14-13-3 5-4 10-5 16Z" fill="#9150f6"/>
<ellipse cx="60" cy="67" rx="37" ry="38" fill="url(#lb${u})"/>
<ellipse cx="60" cy="82" rx="23" ry="20" fill="#f3ecff"/>
<path d="M52 80l3 4 3-4M62 86l3 4 3-4M44 88l3 4 3-4" fill="none" stroke="#d6c4fb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
<ellipse cx="60" cy="58" rx="28" ry="19" fill="#f3ecff"/>
<g class="lint-wing lint-wing-l"><path d="M31 60C14 64 9 86 21 96c9-4 16-14 17-27Z" fill="url(#lw${u})"/><path d="M15 85c1 6 4 9 6 11 4-2 6-4 8-7-6 1-11 0-14-4Z" fill="#b4e900"/></g>
<g class="lint-wing lint-wing-r"><path d="M89 60c17 4 22 26 10 36-9-4-16-14-17-27Z" fill="url(#lw${u})"/><path d="M105 85c-1 6-4 9-6 11-4-2-6-4-8-7 6 1 11 0 14-4Z" fill="#b4e900"/></g>
<circle cx="39" cy="67" r="4.6" fill="#e5cfff"/><circle cx="81" cy="67" r="4.6" fill="#e5cfff"/>
<g class="lint-eyes"><ellipse cx="48" cy="57" rx="5" ry="6.4" fill="#1f1040"/><ellipse cx="72" cy="57" rx="5" ry="6.4" fill="#1f1040"/><circle cx="49.9" cy="54.5" r="1.9" fill="#fff"/><circle cx="73.9" cy="54.5" r="1.9" fill="#fff"/></g>
<path d="M53 65q7-5 14 0-1 8-7 9-6-1-7-9Z" fill="#b4e900" stroke="#8db300" stroke-width=".9" stroke-linejoin="round"/>
</svg>`;
}
const envSvg = (check) => `<svg viewBox="0 0 48 34" aria-hidden="true" focusable="false"><rect x="2" y="5" width="40" height="26" rx="4.5" fill="#fff" stroke="#7b2ff2" stroke-width="2"/><path d="M4.5 8.5 22 21 39.5 8.5" fill="none" stroke="#7b2ff2" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>${check ? '<circle cx="38" cy="9" r="9" fill="#3f9d00" stroke="#fff" stroke-width="1.6"/><path d="m33.6 9.2 3 3 5.4-6" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>' : ''}</svg>`;
const xSvg = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';

export class Lint {
  constructor({ enabled = true } = {}) {
    this.pick = makePicker(MESSAGES); this.enabled = enabled; this.route = '/'; this.state = 'away';
    this.busy = false; this.bubbleOpen = false; this.bubbleAuto = false; this.bubbleTimer = null; this.leaveTimer = null;
    this.lastAutoAt = 0; this.once = new Set(); this.flyers = new Set();
    try { this.dismissals = Number(sessionStorage.getItem(MUTE_KEY)) || 0; } catch { this.dismissals = 0; }
    this.build();
    window.addEventListener('resize', () => this.queueLayout(), { passive: true });
    window.addEventListener('scroll', () => this.queueLayout(), { passive: true });
  }
  get muted() { return this.dismissals >= 2; }

  build() {
    const el = this.el = document.createElement('div');
    el.id = 'lint'; el.className = 'lint'; el.dataset.state = 'away';
    el.innerHTML = `<div class="lint-bubble" role="status" aria-live="polite" hidden><p class="lint-text"></p><button type="button" class="lint-x" aria-label="Dismiss message">${xSvg}</button></div>
<div class="lint-stage"><span class="lint-tag" aria-hidden="true">lint</span><div class="lint-hop"><div class="lint-float">${birdSvg()}</div><div class="lint-env">${envSvg(false)}</div></div><button type="button" class="lint-btn" aria-label="Lint, the Lintair bird. Tap for a message"></button></div>`;
    document.body.append(el);
    this.stage = el.querySelector('.lint-stage'); this.hop = el.querySelector('.lint-hop'); this.env = el.querySelector('.lint-env');
    this.bubble = el.querySelector('.lint-bubble'); this.textEl = el.querySelector('.lint-text');
    el.querySelector('.lint-btn').addEventListener('click', () => this.tap());
    el.querySelector('.lint-x').addEventListener('click', e => { e.stopPropagation(); this.hideBubble(true); });
    this.bubble.addEventListener('click', e => { if (this.state === 'docked' && !e.target.closest('.lint-x')) this.hideBubble(true); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && this.bubbleOpen) this.hideBubble(true); });
  }

  // ───── presence ─────
  setEnabled(on) {
    this.enabled = !!on;
    if (!on) { this.retire(); } else this.setRoute(this.route);
  }
  get onHome() { return this.route === '/'; }
  /** Hide everything right now (no exit animation): used whenever Lint must not be on screen. */
  retire() {
    clearTimeout(this.bubbleTimer); clearTimeout(this.leaveTimer); this.leaveToken = (this.leaveToken || 0) + 1;
    this.bubbleOpen = false; this.bubble.hidden = true; this.el.classList.remove('flapping', 'alert', 'compact', 'tucked');
    this.clearFlyers(); this.setState('away');
  }
  setRoute(p) {
    this.route = p;
    if (!this.enabled) return;
    if (p === '/') this.dock(); else this.retire();
  }
  setState(s) { this.state = s; this.el.dataset.state = s; if (s !== 'away') this.queueLayout(); }
  async dock() {
    clearTimeout(this.leaveTimer);
    if (this.state === 'docked') return;
    const was = this.state; this.setState('docked');
    if (was === 'away' && !reduced()) await anim(this.stage, [{ opacity: 0, transform: 'translateX(28px)' }, { opacity: 1, transform: 'none' }], { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
  async leave() {
    if (this.state === 'away') return;
    const token = ++this.leaveToken || (this.leaveToken = 1);
    if (!reduced()) await anim(this.stage, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(28px)' }], { duration: 260, easing: 'ease-in' });
    if (token === this.leaveToken && !(this.route === '/' && this.enabled)) this.setState('away');
  }
  /** Appear small (non-interactive) on a non-home page for a moment. */
  guest(ms) {
    if (!this.enabled || !this.onHome) return false;
    clearTimeout(this.leaveTimer); this.leaveToken = (this.leaveToken || 0) + 1;
    if (this.state === 'away') { this.setState('guest'); if (!reduced()) anim(this.stage, [{ opacity: 0, transform: 'translateX(24px)' }, { opacity: 1, transform: 'none' }], { duration: 300, easing: 'cubic-bezier(.2,.8,.2,1)' }); }
    if (this.state === 'guest') this.leaveTimer = setTimeout(() => { if (!this.bubbleOpen) this.leave(); }, ms);
    return true;
  }

  // ───── messages ─────
  /** say('success') → next line from that category. opts: { auto, once, index, text, ttl } */
  say(cat, opts = {}) {
    if (!this.enabled || !this.onHome) return false;
    if (opts.auto) {
      if (this.muted) return false;
      if (opts.once) { if (this.once.has(opts.once)) return false; }
      if (!opts.urgent && Date.now() - this.lastAutoAt < 8000) return false;
    }
    if (opts.once) this.once.add(opts.once);
    const text = opts.text || (opts.index != null ? MESSAGES[cat]?.[opts.index] : this.pick(cat));
    if (!text) return false;
    if (opts.auto) this.lastAutoAt = Date.now();
    this.showBubble(text, { auto: !!opts.auto, ttl: opts.ttl });
    return true;
  }
  showBubble(text, { auto = false, ttl } = {}) {
    if (!this.enabled || !this.onHome) return;
    if (this.state === 'away') this.guest(ttl || 7000);
    clearTimeout(this.bubbleTimer); clearTimeout(this.leaveTimer);
    this.textEl.textContent = text; this.bubbleAuto = auto; this.bubbleOpen = true;
    const fresh = this.bubble.hidden; this.bubble.hidden = false;
    if (fresh && !reduced()) anim(this.bubble, [{ opacity: 0, transform: 'translateY(6px) scale(.92)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
    this.queueLayout();
    this.bubbleTimer = setTimeout(() => this.hideBubble(false), ttl || (auto ? 7000 : 12000));
  }
  hideBubble(byUser) {
    clearTimeout(this.bubbleTimer);
    if (!this.bubbleOpen) return;
    this.bubbleOpen = false;
    if (byUser && this.bubbleAuto) { this.dismissals++; try { sessionStorage.setItem(MUTE_KEY, String(this.dismissals)); } catch { /* ignore */ } }
    const done = () => { if (!this.bubbleOpen) this.bubble.hidden = true; };
    if (reduced()) done(); else anim(this.bubble, [{ opacity: 1 }, { opacity: 0, transform: 'translateY(4px) scale(.96)' }], { duration: 150, easing: 'ease-in' }).then(done);
    if (this.state === 'guest') { clearTimeout(this.leaveTimer); this.leaveTimer = setTimeout(() => { if (!this.bubbleOpen) this.leave(); }, 400); }
  }

  // ───── interactions ─────
  async tap() {
    if (this.busy || this.state !== 'docked') return;
    if (this.bubbleOpen) { this.hideBubble(true); return; }
    this.busy = true;
    try {
      const pool = POOLS[this.route] || POOLS['/'];
      const text = this.pick(pool);
      if (reduced()) { this.showBubble(text); return; }
      this.el.classList.add('flapping');
      await anim(this.hop, [{ transform: 'translateY(0) scaleY(1)' }, { transform: 'translateY(2px) scaleY(.94)', offset: .2 }, { transform: 'translateY(-14px) scaleY(1.04)', offset: .55 }, { transform: 'translateY(0) scaleY(1)' }], { duration: 380, easing: 'ease-out' });
      const W = window.innerWidth, H = window.innerHeight;
      await anim(this.stage, [{ transform: 'none', opacity: 1 }, { transform: `translate(${W * .35}px,${-H * .22}px) rotate(10deg)`, opacity: 0 }], { duration: 420, easing: 'cubic-bezier(.5,0,1,.6)' });
      this.stage.style.visibility = 'hidden';
      await sleep(140);
      this.env.style.opacity = '1'; this.stage.style.visibility = '';
      await anim(this.stage, [
        { transform: `translate(${W * .5}px,${-H * .5}px) rotate(-8deg)`, opacity: 0 },
        { transform: `translate(${W * .22}px,${-H * .34}px) rotate(-4deg)`, opacity: 1, offset: .35 },
        { transform: `translate(${W * .06}px,${-H * .1}px) rotate(3deg)`, opacity: 1, offset: .75 },
        { transform: 'none', opacity: 1 }], { duration: 900, easing: 'cubic-bezier(.25,.7,.3,1)' });
      this.el.classList.remove('flapping');
      await Promise.all([
        anim(this.hop, [{ transform: 'scaleY(.92)' }, { transform: 'translateY(-3px)' }, { transform: 'none' }], { duration: 260, easing: 'ease-out' }),
        anim(this.env, [{ opacity: 1, transform: 'translateX(-50%) translateY(0) scale(1)' }, { opacity: 1, transform: 'translateX(-50%) translateY(-18px) scale(1.15)', offset: .55 }, { opacity: 0, transform: 'translateX(-50%) translateY(-30px) scale(.4)' }], { duration: 380, easing: 'ease-out' })
      ]);
      this.env.style.opacity = '';
      if (this.onHome) this.showBubble(text);
    } finally { this.el.classList.remove('flapping'); this.stage.style.visibility = ''; this.env.style.opacity = ''; this.busy = false; }
  }
  /** Small context reactions: 'alert' (incoming request), 'happy' (connected). Silent, brief, never blocks. */
  react(kind) {
    if (!this.enabled || !this.onHome || this.muted || reduced()) return;
    if (this.state === 'away' && !this.guest(1900)) return;
    if (this.state === 'away') return;
    this.el.classList.add('flapping'); setTimeout(() => this.el.classList.remove('flapping'), 700);
    const h = kind === 'alert' ? -16 : -10;
    anim(this.hop, [{ transform: 'none' }, { transform: `translateY(${h}px)`, offset: .4 }, { transform: 'none' }, { transform: `translateY(${h / 2}px)`, offset: .75 }, { transform: 'none' }], { duration: kind === 'alert' ? 640 : 480, easing: 'ease-out' });
    if (kind === 'alert') { this.el.classList.add('alert'); setTimeout(() => this.el.classList.remove('alert'), 1800); }
  }
  /** Transfer finished and verified: Lint carries an envelope with a green check across the screen. */
  deliver() {
    if (!this.enabled || !this.onHome || this.muted || reduced()) return;
    const W = window.innerWidth, H = window.innerHeight; const top = Math.max(96, Math.round(H * .2));
    const f = document.createElement('div'); f.className = 'lint-flyby flapping';
    f.innerHTML = `${birdSvg('lint-svg')}<div class="lint-env on">${envSvg(true)}</div>`;
    f.style.top = top + 'px'; document.body.append(f); this.flyers.add(f);
    const size = f.offsetWidth || 72;
    const p = (x, y) => `translate(${x}px,${y}px)`;
    anim(f, [{ transform: p(W + 20, 0), opacity: 0 }, { transform: p(W * .85, -8), opacity: 1, offset: .08 }, { transform: p(W * .6, 12), offset: .35 }, { transform: p(W * .3, -10), offset: .65 }, { transform: p(-size * .3, 6), opacity: 1, offset: .93 }, { transform: p(-size - 20, 0), opacity: 0 }],
      { duration: 2600, easing: 'ease-in-out' }).then(() => { f.remove(); this.flyers.delete(f); });
  }
  clearFlyers() { for (const f of this.flyers) f.remove(); this.flyers.clear(); }

  // ───── never cover controls ─────
  queueLayout() { if (this._raf) return; this._raf = requestAnimationFrame(() => { this._raf = 0; this.layout(); }); }
  layout() {
    if (this.state !== 'docked') return;
    const cls = this.el.classList; cls.remove('compact', 'tucked');
    const hit = () => { const r = this.stage.getBoundingClientRect(); return [...document.querySelectorAll('#view-home .choice, #view-home .home-foot')].some(n => { const b = n.getBoundingClientRect(); return b.width && !(r.right < b.left + 4 || r.left > b.right - 4 || r.bottom < b.top + 4 || r.top > b.bottom - 4); }); };
    if (this.route !== '/') return;
    if (hit()) { cls.add('compact'); if (hit()) cls.add('tucked'); }
  }
}
