---
"@shopify/hydrogen": patch
---

The Shopify API proxy at `/__shopify` and the `.well-known` proxy no longer forward the caller's Web Bot Auth `Signature`, `Signature-Input`, and `Signature-Agent` headers to the store's `myshopify.com` domain. Those signatures cover the storefront domain the caller requested, so they could never verify on the rewritten request, and Shopify recorded a signature mismatch for signed bots. Standard route proxies also drop caller-set buyer signal headers (`Shopify-Storefront-Buyer-*` and `Shopify-Buyer-Signals-*`), which only the hosting platform may set.
