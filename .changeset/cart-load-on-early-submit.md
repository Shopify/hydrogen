---
"@shopify/hydrogen": patch
---

A cart form submitted before the cart provider connects its store now starts the first cart load and waits for it, like a change made during the load. Before, an add submitted between hydration and the provider's effect skipped the load and built on an empty cart, so adding 1 to a line of 48 showed a new line of 1 until the server answered.
