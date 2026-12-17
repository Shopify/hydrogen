---
"@shopify/hydrogen": minor
---

Search forms and links outside the search page, such as a header search, can now send Shopify's `shopify:search:update` event. Pass `onNavigate` to `formProps()` of `usePredictiveSearchForm()` in React and Vue, such as `formProps({ onNavigate: (url) => navigate(url) })`, and spread the new `getSearchLinkProps(url, { onNavigate })` on "View all results" and query suggestion links. Use `getSearchLinkProps` only for links to the search page. The search page's `CollectionProvider` or `createCollectionController` resolves the event's promise with `{ totalCount }`. Forms without `onNavigate` work as before.
