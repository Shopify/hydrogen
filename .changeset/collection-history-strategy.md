---
"@shopify/hydrogen": minor
---

The collection store's `toggleFilter` and `reset` actions now accept an optional last `{ history: "push" | "replace" }` argument, such as `toggleFilter(filter, { history: "push" })`. The store passes the options to its browse change callback, and the reconciler passes a history strategy as the second argument of `emitChange`. `CollectionProvider` for React (`onChange`) and Vue (the `change` event) now receives `(searchString, strategy)`: push a new history entry for `"push"` and replace the current entry for `"replace"`.

Without the `history` option, the strategy is `"replace"` when the URL already has search params and `"push"` when it has none. A change back to the current URL, such as a filter turned on and off before the URL changes, and a navigation again to the latest target after rapid changes, always use `"replace"`, also with `history: "push"`. This avoids duplicate history entries.
