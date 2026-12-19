---
"@shopify/mini-oxygen": patch
---

Security fix: harden MiniOxygen's local inspector proxy when `debug: true` is enabled.

- Require a random per-session token on the WebSocket and proxied source map paths (verified in constant time) instead of static `/ws` and `/__index.js.map` routes.
- Restrict `Origin` checks to the proxy's own loopback port and `devtools://devtools`, require exact-port (or portless loopback) `Host` headers, and reject cross-site Fetch Metadata and non-`GET` requests on discovery endpoints.
- Stop advertising `workerd`'s internal inspector host in `/json` targets, add anti-framing and `no-referrer` headers on `/`, strip `Referer`/`Origin`/`Authorization` on proxied DevTools assets, and validate proxied asset URLs against the DevTools origin.

Existing debugger attach flows (VS Code `port: 9229`, `chrome://inspect`, and `http://127.0.0.1:9229`) continue to work without configuration changes.
