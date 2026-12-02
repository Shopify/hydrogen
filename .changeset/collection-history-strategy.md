---
"@shopify/hydrogen": minor
---

**Breaking:** `reset` from `useCollectionActions()` and the collection store is no longer assignable to a click handler, so `onClick={reset}` is now a TypeScript error. The click event would go to the new `options` argument. Call it in a function instead: `onClick={() => reset()}`.

The collection store's `toggleFilter` and `reset` actions now accept an optional last `{ history: "push" | "replace" }` argument, such as `toggleFilter(filter, { history: "push" })`. The store passes the options to its browse change callback, and the reconciler passes a history strategy as the second argument of `emitChange`. `CollectionProvider` for React (`onChange`) and Vue (the `change` event) now receives `(searchString, strategy)`: push a new history entry for `"push"` and replace the current entry for `"replace"`.

Without the `history` option, the strategy is `"replace"` when the URL already has search params and `"push"` when it has none. When the provider navigates again to the latest target after rapid changes, the strategy is always `"replace"`.
