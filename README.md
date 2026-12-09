# Lintair

Free, private, peer-to-peer file sharing. Files travel directly between browsers over WebRTC; the Node.js
server only introduces the two devices (signalling) and serves the web app. No accounts, no cloud storage.

## Run
```
npm install
npm start          # http://localhost:8080  (PORT env var respected)
npm test           # unit + server protocol tests (no browser needed)
npm run test:e2e   # real-browser two-device tests (needs Playwright + Chromium)
```
**Render:** no change needed — Build `npm install`, Start `npm start` (health check path `/healthz` is optional).
Render terminates TLS, so the app is served over HTTPS/WSS automatically (WebRTC, clipboard, wake lock and
Web Share all require HTTPS). Only dependency: `ws`. QR generation uses the vendored `qrcode-generator` (MIT).

## Configuration (all optional environment variables)
| Variable | Default | Purpose |
|---|---|---|
| `PORT` | 8080 | listen port |
| `ROOM_TTL_SECONDS` / `MAX_ROOM_TTL_SECONDS` | 3600 / 86400 | default / maximum link lifetime (sender picks 15 min–24 h) |
| `MAX_RECEIVERS` | 5 | max devices per room |
| `DISCONNECT_GRACE_SECONDS` | 600 | how long a dropped sender/receiver may reconnect |
| `MAX_ROOMS`, `MAX_ROOMS_PER_IP`, `MAX_CONNECTIONS_PER_IP` | 5000 / 20 / 40 | abuse limits |
| `ALLOWED_ORIGINS` | same-origin only | extra allowed WebSocket origins (comma separated) |
| `TRUST_PROXY`, `TRUST_PROXY_HOPS` | on when `RENDER` is set / 1 | read client IP from `X-Forwarded-For` |
| `STUN_URLS` | Google public STUN | comma list; empty string = none |
| `TURN_URLS` + (`TURN_SECRET` **or** `TURN_USERNAME`+`TURN_CREDENTIAL`) | off | TURN relay for networks that block direct connections. `TURN_SECRET` = coturn `use-auth-secret` (short-lived credentials generated per page load) |
| `RATE_LIMIT_MULTIPLIER` | 1 | scales all rate limits (used by the e2e tests) |

TURN is **not** bundled or required. Run your own coturn (free) or use any provider; without it, some
strict corporate/mobile networks cannot connect directly.

## What the server sees / doesn't
Sees: IP (memory, rate limiting), room code + secret tokens + expiry (memory), SDP/ICE set-up messages, and for
Saved Devices the public Lintair ID, online flag, optional display name and transfer *requests*.
Never sees or stores: file bytes, names, sizes, types, history. Everything is in memory; a restart drops all rooms.

## Signalling protocol (WebSocket `/ws`, JSON)
Kept from the original (`create`, `join`, `reconnect`, `reconnect-receiver`, `signal`) with additions:
rooms now hold several receivers (`peerId` per receiver, `to`/`from` on `signal`), `resync`, `kick`, `leave`,
`ping/pong`, and `presence-*` / `device-*` messages for Saved Devices. The frontend and server are updated together.

## Transfer protocol (over the WebRTC data channel)
1 MiB blocks, each SHA-256 hashed by the sender and verified by the receiver before it is written; per-file
size + root hash (SHA-256 of the block hashes) verified at the end; sender reports "completed" only after the
receiver confirms. Progress = receiver-verified bytes. Backpressure via `bufferedAmount` + a 4 MiB ack window.
**Resume** (implemented and browser-tested): if the connection drops while both pages stay open, the transfer
continues from the last verified block on a new channel. It does **not** survive closing/reloading the page.

## Saved Devices
Each browser holds an ECDSA P-256 key (IndexedDB, private key non-extractable). The Lintair ID is derived from
the public key and the server verifies a signed challenge before listing a device as online, so an ID can't be
impersonated by merely knowing it. Requests only work while the target has Lintair open (no push notifications).
By default requests from devices you haven't saved are ignored.

## Layout
`server.js` · `index.html` · `assets/css/app.css` · `assets/js/{app,session,transfer,signal,presence,identity,storage,util}.js` ·
`assets/vendor/qrcode-generator.js` · `tests/`
