---
"@shopify/hydrogen": minor
---

New `submitSearch(event, navigate)` function sends Shopify's `shopify:search:update` event when the buyer submits a search form. Call it in the form's submit handler, with a function that navigates to the search results for the term with your router. It cancels the browser's form submission, sends the trimmed `q` value as `search.query`, and calls `navigate`. `SearchUpdates` and `connectSearchUpdates` resolve the event's promise with `{ totalCount }` when the results for that term render with no filters and the default sort. The promise rejects when the navigation fails, with an `AbortError` when a new search starts, when the results for another term render, or when the buyer goes back, goes forward, or leaves the page, and with a `TimeoutError` after 30 seconds. Forms that don't call `submitSearch` work as before.
