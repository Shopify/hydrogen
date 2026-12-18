---
"@shopify/hydrogen": patch
---

`createRunWithCache`, and the Storefront client's `cache`, now start one background refresh per cache key at a time in each isolate. Before, every request that hit a stale entry started its own refresh, so origin reads grew with traffic while a refresh was still in flight. The lock is kept in memory at module scope per isolate, so runners created per request share it within the same isolate while refreshes in different isolates are not deduplicated. A lock is released when its refresh finishes, fails, or is skipped, and expires after 30 seconds so a cancelled `waitUntil` cannot hold a key forever.
