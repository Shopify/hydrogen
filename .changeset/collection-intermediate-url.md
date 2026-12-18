---
"@shopify/hydrogen": patch
---

When a customer changes filters or submits searches in quick succession, the collection store now retries the latest change if the router stops at an earlier URL the store requested. This keeps the latest `shopify:collection:update` or `shopify:search:update` promise pending until the results arrive. If the customer goes Back to a different page of results with the same filters, the store respects that history entry instead of replacing it.
