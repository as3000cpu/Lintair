# DropLink — P2P file sharing prototype

## Architecture
- `public/index.html`: responsive sender/receiver UI and WebRTC client.
- `server.js`: small HTTP + WebSocket signalling server. It relays SDP/ICE signalling messages only; it does not accept file payloads.
- WebRTC DataChannel: encrypted browser-to-browser file data transfer.
- STUN: public Google STUN endpoints for basic NAT discovery.

## Run locally
Requires Node.js 18+.

```bash
npm install
npm start
```

Open http://localhost:8080 in two browser contexts/devices. For testing on another device on the same Wi-Fi, use the computer's LAN IP and make sure the port is reachable.

## Deploy
Deploy the Node app to a host that supports persistent WebSocket connections. Serve the frontend and signalling endpoint from the same HTTPS origin. HTTPS is required for normal browser access to WebRTC on public sites.

## Current prototype limitations
- STUN-only: some NAT/firewall combinations require a TURN relay. Add a TURN service for reliable global connectivity.
- The receiver currently assembles received files in memory before triggering downloads. Very large files may exceed browser memory limits. A production implementation should use the File System Access API where available and an IndexedDB/streaming fallback.
- The current room is single-sender/single-receiver, expires after one hour, and is not persistent.
- The sender and receiver must keep their tabs open.
- Add rate limiting, origin checks, abuse controls, room authentication, CSP, and operational monitoring before public launch.
- Public STUN servers are used for connectivity discovery; configure your own STUN/TURN services for production.

## Important
This is a prototype, not a security-audited production service. WebRTC encrypts the peer connection, but production systems still need careful signalling validation, authentication, resource limits, and a TURN fallback.
