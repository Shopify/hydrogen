---
"@shopify/hydrogen": minor
---

`CollectionProvider` for React and Vue now sends Shopify's `shopify:collection:view` and `shopify:collection:update` events. Add the collection `id` (`null` on a page without a collection record, such as an all-products page) and `productsCount` to `data`, such as `data={{ id: collection.id, handle, productsCount: products.length, dataSearch }}`. `productsCount` is the number of products that the page shows. The update event's promise resolves with the `productsCount` of the new data. Back and forward navigation and links send no update event.

Inside `CollectionProvider`, the `collection` and `productsCount` props of `CollectionView` are now optional, and a standard collection page needs no `CollectionView`. Use it only for another `trigger`, such as `intersect`.

Frameworks without a binding can use the new `createCollectionController({ data, urlSearch, navigate })`. It returns `{ store, update, destroy }` and sends the same events. Its TSDoc tells when to call `update()` and `destroy()`.
