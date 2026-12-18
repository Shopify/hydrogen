---
"@shopify/mini-oxygen": patch
---

Forward the incoming `Sec-Fetch-Mode` request header through Miniflare instead of letting every dispatched request arrive as `cors`. In `vite dev`, `vite preview`, and `createMiniOxygen`, omit `Sec-Fetch-Mode` when the caller does not send it (`@shopify/mini-oxygen/node` still delivers `cors` when the header is absent). Workers running in MiniOxygen now see the browser's `Sec-Fetch-Mode` header, so Shopify discount links (`/discount/{code}`) apply codes and redirect in local `vite dev` and `vite preview`.
