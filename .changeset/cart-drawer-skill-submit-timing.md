---
"@shopify/hydrogen": patch
---

The `hydrogen-cart-drawer` skill now teaches both ways to open the drawer from add-to-cart: `beforeSubmit` opens it immediately with the optimistic line, and `afterSubmit` with `useProductForm` opens it once the cart store settles and keeps it closed when the request fails.
