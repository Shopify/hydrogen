---
"@shopify/hydrogen": minor
---

`initializeShopifyScripts()` now sends a `shopify:page:view` event only when the buyer moves to another page. On a path that `window.Shopify.routes` matches, the path names the page, and on the search route also the `q` term. A query change on that path, such as a selected variant, a collection filter, a sort or a pagination cursor, no longer sends an event, whether the storefront pushes or replaces the history entry. On a path that matches no route, each change of the path or the query still sends one.
