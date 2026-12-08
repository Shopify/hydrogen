---
"@shopify/hydrogen": patch
---

Send the `Hydrogen <version>` `User-Agent` header on `/.well-known/ucp` profile proxy requests, preventing empty `User-Agent` requests on Oxygen/workerd from being rejected with `403` at Shopify's edge.
