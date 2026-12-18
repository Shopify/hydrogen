# Technical debt

## Locale and market

### Decision

Ship the basic tests using the default locale that the Storefront API reports. Defer locale edge cases. In a follow-up, first check whether the storefront has more than one locale before adding extra locale resolution.

### Current behavior

- [`storefront.ts`](./src/shopify/storefront.ts) sends one `localization` query without `@inContext`. It reads the country and language codes, the country name, the language's own name (`endonymName`, such as `Français`), and the currency that the API makes active by default. It sends no buyer-IP header, but a proxy at the origin can add one. The command uses the returned context as the run's target; it does not establish that this is the shop's primary market.
- [`catalog.ts`](./src/shopify/catalog.ts) pins the variant with `@inContext` set to that country code and language code.
- The CLI accepts only the storefront root URL, so locale routes such as `/en-ca` are not supported. It opens `<origin>/products/<handle>` (or `<origin>/collections/<handle>` for `browse-from-collection` and `filter-collection`) in a fresh browser profile. It sets no locale cookie, no `--lang` flag, and no market.
- [`objective.ts`](./src/agent/objective.ts) names the target country name, language name (not the code), and currency in the task. It tells the agent to switch if the store shows another country, language, or currency. The [system prompt](./src/agent/stagehand-agent.ts) tells it to keep the store's country, language, and currency unless the task asks for a change.
- The status comes from Standard Events (in `hand-off-to-checkout`, from the checkout navigation and the lines of its cart), not from the agent's report. Nothing checks the market or the language in the browser, and no test reads the cart's market.

The language prompt, with the language's own name, is done (PR review: [target language](https://github.com/Shopify/hydrogen/pull/4357#discussion_r4551172891)). Independent verification of the browser locale is not done.

### Open issues

1. **API and browser can differ.** Geo-IP, locale routes, and browser request settings can make the page show another market than the API context. The effect of a buyer-IP header from a proxy is not confirmed ([review](https://github.com/Shopify/hydrogen/pull/4357#discussion_r4551172909)).
2. **Translated labels.** The product title and option names and values come from the pinned context. The country name is in the API's language. The language name is its own name, but a selector can show another label, such as a code. The visible page can use other strings, so the agent may not find a match. `browse-from-collection` also compares the collection handle and the product handle of the events with the pinned handles: if the page shows another market or language with translated handles, a correct run can give `fail`. `filter-collection` also compares the collection handle and the filter value's `input` with the pinned values, and the agent finds the filter and the value by their pinned labels, with the same risk.
3. **No usable selector.** A store can have no locale or country selector, or one that the agent cannot use. The agent can then add the item in another market, and the add event can still give `pass` ([review](https://github.com/Shopify/hydrogen/pull/4357#discussion_r4551172927)).
4. **Reliable browser locale evidence.** There is no chosen source for the locale that the browser shows. Candidates to investigate, not confirmed to work:
   - Read the locale from the HTML response, without JavaScript.
   - Read it from a storefront manifest endpoint.
5. **Align the pin to the browser.** If the browser locale differs from the API context, it is not decided whether to repin the variant in the browser locale, switch the browser, or report a mismatch.
6. **Single-locale fast path.** If a storefront has only one locale, no extra resolution should be needed. How to detect this reliably is not decided. Storefronts with more than one locale need a follow-up.

### Future verification cases

| Case                                | What to check                                                  |
| ----------------------------------- | -------------------------------------------------------------- |
| Same locale                         | The browser shows the API context. No switch is needed.         |
| Different language, same country    | The agent switches the language, or the run reports a mismatch. |
| Different market                    | The agent switches the country and currency.                   |
| No selector                         | The run does not give `pass` for an add in another market.      |
| Switch changes variant availability | The pinned variant is still eligible after the switch.         |

### Undecided

- The status to report when the browser locale cannot be confirmed or does not match.
- Whether a mismatch stops the run before the agent starts.
- This document adds no new stop rule and no new status guarantee.

## Theme add errors

### Problem

The add check trusts the add event's promise result: `cart`, `userErrors`, and stock or availability `warnings`. On a declined add, Horizon's product form dispatches `shopify:cart:error`, fetches the unchanged cart, and resolves the add promise with that cart and `detail.didError: true`, but with no `userErrors` ([product-form.js](https://github.com/Shopify/horizon/blob/c531fd5bb8904e7f871c308b15c64a7cb0de8e20/assets/product-form.js#L430-L490)). The command then gives a false `pass`. Hydrogen's standard cart flow is not affected, because its result comes from the Storefront API mutation.

### Possible approaches

1. Fail when `shopify:cart:error` is dispatched between the add event and its result. It is a standard event. Risk: an error from another app's cart change during the add gives a false `fail`.
2. Ask Horizon to report declined adds in `userErrors`, as the [`shopify:cart:lines-update` contract](https://shopify.dev/docs/api/storefront-events-and-actions/events/cart-lines-update) describes.
3. Read the session cart after the add (the dropped approach of #4351).

### Done when

A decision on whether themes are in scope is recorded here, and either a rule fails this case or the README states that themes that resolve declined adds without `userErrors` are not supported.

## Custom routes

### Current behavior

The command opens Shopify's standard routes: `/products/<handle>` for the cart tests and `/collections/<handle>` for `browse-from-collection` and `filter-collection` ([`catalog.ts`](./src/shopify/catalog.ts)). A storefront with a custom collection or product route and no redirect from the standard route usually ends `indeterminate` (an HTTP error, or a page that cannot be observed).

### Decision

Recorded by the team: in the future, read the storefront's route templates from the Hydrogen manifest (`<origin>/__shopify/hydrogen/manifest.json`, `routes.collection` and `routes.product`) and build the start URLs from them.

Not every Hydrogen storefront serves the manifest today. Seen: `skeleton.hydrogen.shop` serves it; `react-router.hydrogen.shop` returned 404.

### Done when

The start URLs come from the manifest when it exists, with the standard routes as the fallback.

## Filter result count

### Decision

`filter-collection` checks an upper bound on the result count: `1 <= productsCount <= count`. `productsCount` is the value that the `shopify:collection:update` promise resolves with. `count` is the `count` of the pinned filter value in the Storefront API. We want a stronger check in the end: the exact number of products that match the filter.

### Current behavior

- The `promise` of `shopify:collection:update` resolves with `{ productsCount }`: the number of **loaded** products after the change, not the total. On a storefront with paging, this is at most one page. The React Router template loads 9 products for each page. The other examples load 24.
- The Storefront API `ProductConnection` has no total count. Only `FilterValue.count` tells how many products of the collection match a filter value.
- Exact equality (`productsCount === count`) would give a false `fail` for a correct storefront each time that more products match than one page holds.
- The upper bound catches a filter that was not applied when the unfiltered page loads more products than `count`. It is weak when `count` is equal to or larger than the page size: then a page without the filter can also load `count` products or fewer. [`catalog.ts`](./src/shopify/catalog.ts) decreases this risk: it pins the value with the smallest `count` that removes products from the collection.
- That `FilterValue.count` equals the number of products that the filtered query returns was seen on a store, but it is not documented. The pin therefore checks each candidate with `products(first: count + 1, filters: [input])` before it uses it.
- `taxonomyMetafield` filter values are not pinned: Hydrogen sends another filter shape for them than the Storefront API `input` (Shopify/hydrogen#4242).
- The mock.shop stores have no filters, so the test is `skipped` there.

### Open issues

1. **No total in the event.** Possible approaches:
   - Standard Events and Hydrogen expose a real total in the result of `shopify:collection:update`. This is a product and contract change. It is not done only for a test.
   - Pin only values with `count` equal to or less than the page size of the storefront, if the command can know the page size (for example from the Hydrogen manifest). Then the check can be exact.
   - Compare with the set of products that the page renders or loads.

### Done when

The check asserts the exact number of products that match the pinned filter value.
