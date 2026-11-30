---
"@shopify/hydrogen": patch
---

A cart form submitted before the cart store connects now waits for the first cart load. Before, a click right after hydration, before `CartProvider` connected the store, sent the change at once and showed it on an empty cart until the server responded.
