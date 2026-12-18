---
"@shopify/hydrogen": patch
---

Clarified how to display a `formatMoney()` price or range in the Shopify.dev Money reference, its TypeScript source comments, and the bundled `hydrogen-money` skill. Documented how to get display text with `.localizedString` or `.toString()` and when to keep the result object for a custom layout. Added a warning to display the cart totals from Shopify instead of calculating them from `numericAmount`. The formatter behavior did not change.
