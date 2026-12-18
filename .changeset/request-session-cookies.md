---
"@shopify/hydrogen": patch
---

On write requests (not `GET` or `HEAD`; a form posted to a page without JavaScript is a write), the request context now owns the buyer's `_shopify_essential` session for every Storefront API client:

- A `_shopify_essential` returned by one call is sent on later Storefront API calls in the same request, including for a buyer without a Shopify session.
- `_shopify_essential` comes from the call sent last that sets it, and the other Shopify cookies come from that same call, so one call's session is never paired with another call's cookies. Before, the first response's cookies won.
- `applyResponseHeaders()` returns that cookie once, and removes an older `_shopify_essential` forwarded from an earlier call's `result.headers`.
