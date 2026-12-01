---
"@shopify/hydrogen": minor
---

**Breaking:** `CollectionView` for React and Vue must now be inside `CollectionProvider`. It throws outside `CollectionProvider`. Wrap the filter and sort controls, the results, and the empty state in `CollectionView`, not only the product grid. On a page without filters and without `CollectionProvider`, render `VIEW_EVENT_TAG_NAME` with the attributes from `getCollectionViewAttributes()` instead.

`CollectionView` now also sends Shopify's `shopify:collection:update` event for each filter or sort change that the customer makes. The event has the products count before the change. Its promise resolves with the new `productsCount` when the new results render, and rejects with an `AbortError` when the collection changes, back or forward navigation leaves the change, or the component unmounts first. Back and forward navigation send no update event. The `trigger` prop changes only the view event.

Frameworks without a binding can use the new `connectCollectionUpdates(store, { target, getView })` function. Call `notify()` in the store's browse change callback, before you navigate, and `disconnect()` on cleanup. When the view element is keyed on the collection handle, connect to the new element after each collection change.
