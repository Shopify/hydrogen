---
"@shopify/hydrogen": patch
---

The default Content Security Policy now allows `https://cdn.shopify.com/storefront/standard-events.js` in `default-src`. Hydrogen prefetches Shopify's Standard Events module with `<link rel="prefetch">`, and Firefox checks a prefetch against `default-src`. Scoping the source to that single file stops the Firefox CSP violation on each page without granting the whole Shopify CDN to directives that fall back to `default-src`. `createContentSecurityPolicy()` and `getShopifyCspDirectives()` both include the new source, and a custom `defaultSrc` still adds its sources to it.

If you write your own policy without `getShopifyCspDirectives()`, add `https://cdn.shopify.com/storefront/standard-events.js` to `default-src` to stop the same Firefox error.
