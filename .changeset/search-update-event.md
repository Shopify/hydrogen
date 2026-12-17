---
"@shopify/hydrogen": minor
---

`CollectionProvider` for React and Vue, and `createCollectionController`, now support search pages. Pass the new `SearchCollectionData` with no handle, such as `data={{ totalCount, dataSearch }}` (`totalCount: undefined` when the loader ran no search). The store then owns the `q` term: a submitted `formProps()` form with `<input name="q">` changes it, and the new `CollectionState.query` holds it. The provider sends Shopify's `shopify:search:update` event for each customer change of the term, the filters, or the sort, except to an empty term. Its promise resolves with the new `totalCount`.

`CollectionState` now has a required `query` field: add it to code that implements the type, such as a test mock. `CollectionProviderProps.data` is now `CollectionData | SearchCollectionData`, and TypeScript rejects `totalCount` next to `handle`. Pages that pass a `search:` handle work as before and send no search events.
