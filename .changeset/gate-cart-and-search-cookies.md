---
"@shopify/hydrogen": patch
---

Cart and predictive search responses no longer copy `Set-Cookie` headers from the Storefront API. Those cookies now reach the browser the same way as every other Storefront API cookie: `requestContext.applyResponseHeaders()` adds them only to a response that isn't `GET`, `HEAD`, or a document, and only for a buyer who already has a Shopify session, for the consent request, or for a response marked as starting a session. Before, a cart write from a buyer without a Shopify session, a cart read, or a predictive search could pass a Storefront API cookie to the browser around that check. Cart reads and predictive search responses now never carry Storefront API cookies. The `cart` cookie and the customer session cookies are unchanged.

If your code calls a cart or predictive search handler directly instead of through `handleShopifyRoutes`, call `requestContext.applyResponseHeaders()` on the response you build so buyers with a Shopify session still get their Storefront API cookies.
