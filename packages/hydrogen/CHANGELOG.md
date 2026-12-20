# @shopify/hydrogen

## 2026.10.5

### Minor Changes

- Add `createAppProxyServerHandlers()`. Shopify apps such as Digital Downloads, reviews, wishlists, and loyalty programs serve pages and endpoints through app proxy URLs (`/apps/*`, `/a/*`, `/community/*`, `/tools/*`). Those links, including ones already in customers' inboxes, 404 on a headless storefront unless something forwards them to the store.
  
  ```ts
  import { createAppProxyServerHandlers } from "@shopify/hydrogen";
  
  const appProxyHandlers = createAppProxyServerHandlers({ prefixes: ["a"] }); // omit prefixes for all four
  
  const shopifyRoute = handleShopifyRoutes({
    request,
    requestContext,
    storefrontClient,
    handlers: [cartHandlers, appProxyHandlers],
  });
  if (shopifyRoute) return shopifyRoute;
  ```
  
  Hydrogen forwards every HTTP method and preserves the app's status, body, `content-type` and `content-disposition`. It translates non-default storefront locales to Shopify's primary-host route prefix upstream (pass `storeDefaultLanguage` when the upstream store's primary language differs from `defaultLocale.language`, and `storeLocalePrefix` to override per-locale upstream prefixes for non-primary hosts, market subfolders, or storefront-only locales) and sends `_fd=0` to avoid redirect loops. Redirects that resolve to the store origin go to the storefront instead, translating explicit upstream route prefixes to the matching storefront locale. External redirects, including signed downloads, pass through unchanged.
  
  The handlers are opt-in and don't require `sessionManager`. Like other Hydrogen proxies, they reject `callback` (JSONP) requests and follow the request context's cookie and cache rules. Responses that set cookies become private even when the app sends a public cache policy. Pass `personalized: true` to make all proxied responses private and uncacheable when an app renders customer-specific pages. Proxied app documents run on the storefront origin, matching Shopify Online Store, so limit `prefixes` to trusted installed apps.
  
  To support it, registered route handlers gain two declarative options and one result kind: a pathname ending in `/*` matches as a prefix (literal pathnames win), a `method` of `"*"` matches every HTTP method, and handlers may return `{ type: "response", response }` to pass a `Response` through unchanged.
- The collection store's `toggleFilter` and `reset` actions now accept an optional last `{ history: "push" | "replace" }` argument, such as `toggleFilter(filter, { history: "push" })`. The store passes the options to its browse change callback, and the reconciler passes a history strategy as the second argument of `emitChange`. `CollectionProvider` for React (`onChange`) and Vue (the `change` event) now receives `(searchString, strategy)`: push a new history entry for `"push"` and replace the current entry for `"replace"`.
  
  Without the `history` option, the strategy is `"replace"` when the URL already has search params and `"push"` when it has none. A change back to the current URL, such as a filter turned on and off before the URL changes, and a navigation again to the latest target after rapid changes, always use `"replace"`, also with `history: "push"`. This avoids duplicate history entries.
- `CollectionProvider` for React and Vue now sends Shopify's `shopify:collection:view` and `shopify:collection:update` events. Add the collection `id` (`null` on a page without a collection record, such as an all-products page) and `productsCount` to `data`, such as `data={{ id: collection.id, handle, productsCount: products.length, dataSearch }}`. `productsCount` is the number of products that the page shows. The update event's promise resolves with the `productsCount` of the new data. Back and forward navigation and links send no update event.
  
  Inside `CollectionProvider`, the `collection` and `productsCount` props of `CollectionView` are now optional, and a standard collection page needs no `CollectionView`. Use it only for another `trigger`, such as `intersect`.
  
  Frameworks without a binding can use the new `createCollectionController({ data, urlSearch, navigate })`. It returns `{ store, update, destroy }` and sends the same events. Its TSDoc tells when to call `update()` and `destroy()`.
- `defineShopifyRouteTemplates` now returns every standard route: `article`, `blog`, `cart`, `collection`, `collectionList`, `page`, `policy`, `product`, `productInCollection`, and `search`. A key that you set keeps your template, and a key that you leave out holds Shopify's default template. The return type makes every key required, and a key that you set keeps its literal type, so `routeTemplates.product` is always a string:
  
  ```ts
  const routeTemplates = defineShopifyRouteTemplates({ collection: "/c/:collectionHandle" });
  
  routeTemplates.collection; // "/c/:collectionHandle"
  routeTemplates.product; // "/products/:productHandle"
  ```
  
  The deprecated `createShopifyRouteTemplates` returns the same object. Hydrogen now treats a route whose template is Shopify's default as not customized, so a route that you leave out still adds no redirect, and route matching and the Hydrogen manifest don't change. Redirects change in one case: a `collectionList` template of `/collections` no longer redirects the legacy `/products` path to `/collections`. This applies to any route templates that you pass to Hydrogen, not only the result of `defineShopifyRouteTemplates`. If your app needs that redirect, add it in your app's router.
- Apply Shopify discount links (`/discount/{code}`) from `handleShopifyRoutes` when the cart handlers from `createCartServerHandlers()` are registered. The code is added to the shopper's cart, or a new cart is created with it and attached to the logged-in customer when the cart handlers have a `customerSession`. The shopper is then redirected with a 303 to the same-origin `redirect` or `return_to` path (default `/`), also when the path has no leading slash, such as `collections/sale`, keeping the link's other query params such as `utm_*`. A cart permalink target also gets the code as its `discount` param, because the checkout that a permalink builds never reads the cart. Links under a locale path prefix, such as `/fr-ca/discount/{code}`, apply the code in that locale, and a target without a locale stays in it. `/checkout` and buy permalinks stay without a prefix, because Hydrogen answers them only there. `HEAD` requests get the redirect without changing the cart. Prefetches (`Sec-Purpose: prefetch` or `prerender`, and Next.js router prefetches) get a 503 without changing the cart, because browsers and Next.js reuse a prefetched redirect for the click and discard a failed prefetch. The click then requests the link again and applies the code. A client router's data request for a discount link, such as React Router's `/discount/{code}.data` or a Next.js RSC request (`Sec-Fetch-Mode` other than `navigate`), gets a 204 without changing the cart. Its `X-Remix-Redirect` and `X-Remix-Reload-Document` headers make React Router load the link as a document, and Next.js loads it as a document because the response isn't an RSC payload. The document load then applies the code. In-app navigation to a discount link through `Shopify.routes.navigate`, also under another locale's prefix, becomes a document navigation so the handler can run.
  
  Hydrogen now handles `/discount/{code}` before framework routing, as the Online Store does. If your app has its own `/discount/$code` route, such as the one the previous skeleton template shipped, you can delete it. In-app links to a discount link, such as a menu link, keep working: the router loads them as a document.
- New public API: `@shopify/hydrogen` now exports the `getStandardRoute` function and the `StandardRouteName`, `StandardRouteHandles`, and `StandardRouteOptions` types. Before this release, Hydrogen used them only internally. From this release, they are supported public API, so a later removal or an incompatible change of them is a breaking change.
  
  `getStandardRoute` builds the path of a Shopify standard route, such as a product or a collection, from your app's route templates. It fills each placeholder with the URL-encoded handle, uses Shopify's default template for a route that you leave out, and adds the locale path prefix that you pass:
  
  ```ts
  import { defineShopifyRouteTemplates, getStandardRoute } from "@shopify/hydrogen";
  
  const routeTemplates = defineShopifyRouteTemplates({ product: "/p/:productHandle" });
  
  getStandardRoute(routeTemplates, "product", { productHandle: "snow board" }); // "/p/snow%20board"
  getStandardRoute(routeTemplates, "collection", { collectionHandle: "winter" }); // "/collections/winter"
  getStandardRoute(routeTemplates, "cart", {}, { pathPrefix: "/fr-ca" }); // "/fr-ca/cart"
  ```
  
  Use it in place of `routeTemplates.product.replace(":productHandle", encodeURIComponent(handle))`. TypeScript requires the handles of the route's placeholders, and the handles of each route when the route is chosen at runtime, such as `isCollection ? "collection" : "product"`. The three types type the parameters of `getStandardRoute`: `StandardRouteName` is a route's name, `StandardRouteHandles` holds the handles that its template needs, and `StandardRouteOptions` holds the locale path prefix. Use them to type your own route helpers.
- The Storefront API client now streams `@defer`. `graphql()` resolves as soon as the first part of the response arrives, and each deferred field holds a promise that resolves when its part arrives. Return the promise from a loader to stream it to the page:
  
  ```ts
  const result = await storefront.graphql(
    gql(`mutation Discounts($cartId: ID!, $codes: [String!]!) {
      cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $codes) {
        userErrors { message }
        ... @defer { asyncCart: cart { cost { totalAmount { amount currencyCode } } } }
      }
    }`),
    { variables: { cartId, codes } },
  );
  
  // Promise<StorefrontDeferredResult<{ cost: … } | null>>
  const asyncCart = result.data?.cartDiscountCodesUpdate?.asyncCart;
  ```
  
  A deferred field resolves to a `StorefrontDeferredResult`, `{ data, errors? }`, like the result of `graphql()`. When the Storefront API fails the deferred fragment, `data` is `null` and `errors` holds the fragment's errors. When the request fails or times out before the part arrives, the promise rejects with the error that `graphql()` throws, such as `StorefrontTimeoutError`. When the Storefront API answers a deferred fragment inline, the promise is already settled. A promise that the app never awaits doesn't report an unhandled rejection.
  
  Each deferred fragment selects exactly one field, as in `... @defer { cart { id } }`, which then holds the promise. TypeScript rejects a `@defer` on a fragment spread, with a type condition, with `if`, `@include`, or `@skip`, or with more than one field, and `graphql()` throws for one before it sends the request. A typed fragment that holds a `@defer` at any depth, such as `... on Product { __typename ... @defer { title } }`, must select `__typename` and be on an object type, and only objects of that type get the promise. No selection around a `@defer`, a field, fragment, or spread, can use `@include` or `@skip`. A query with `@defer` can't pass a `cache` strategy. `@defer` streams only through the app's own `graphql()` calls: `createCartServerHandlers` and `createPredictiveSearchServerHandlers` throw for fragments with `@defer`, because their routes answer with JSON. [Discount Functions with network access](https://shopify.dev/docs/apps/build/discounts/network-access-in-cart) need `@defer` on the cart of each mutation that changes prices.
  
  Before this change, the client failed to parse the streamed (`multipart/mixed`) response that the Storefront API sends for a query with `@defer`. The client loads its streaming code and GraphQL parser only for documents that contain `@defer`.
- `initializeShopifyScripts()` now sends a `shopify:page:view` event only when the buyer moves to another page. On a path that `window.Shopify.routes` matches, the path names the page, and on the search route also the `q` term. A query change on that path, such as a selected variant, a collection filter, a sort or a pagination cursor, no longer sends an event, whether the storefront pushes or replaces the history entry. On a path that matches no route, each change of the path or the query still sends one.
- Search forms and links outside the search page, such as a header search, can now send Shopify's `shopify:search:update` event. Pass `onNavigate` to `formProps()` of `usePredictiveSearchForm()` in React and Vue, such as `formProps({ onNavigate: (url) => navigate(url) })`, and spread the new `getSearchLinkProps(url, { onNavigate })` on "View all results" and query suggestion links. Use `getSearchLinkProps` only for links to the search page. The search page's `CollectionProvider` or `createCollectionController` resolves the event's promise with `{ totalCount }`. Forms without `onNavigate` work as before.
- `CollectionProvider` for React and Vue, and `createCollectionController`, now support search pages. Pass the new `SearchCollectionData` with no handle, such as `data={{ totalCount, dataSearch }}` (`totalCount: undefined` when the loader ran no search). The store then owns the `q` term: a submitted `formProps()` form with `<input name="q">` changes it, and the new `CollectionState.query` holds it. The provider sends Shopify's `shopify:search:update` event for each customer change of the term, the filters, or the sort, except to an empty term. Its promise resolves with the new `totalCount`.
  
  `CollectionState` now has a required `query` field: add it to code that implements the type, such as a test mock. `CollectionProviderProps.data` is now `CollectionData | SearchCollectionData`, and TypeScript rejects `totalCount` next to `handle`. Pages that pass a `search:` handle work as before and send no search events.

### Patch Changes

- Keep rejected cart line removals in sync when responses return canonical line IDs.
- Fix `createCustomerAccountServerHandlers` rejecting cart handlers from `createCartServerHandlers` during `vite dev`.
- The `hydrogen-cart-drawer` skill now teaches both ways to open the drawer from add-to-cart: `beforeSubmit` opens it immediately with the optimistic line, and `afterSubmit` with `useProductForm` opens it once the cart store settles and keeps it closed when the request fails.
- When the Storefront API refuses a first add to cart, for example for a variant that doesn't exist, the user errors now reach the cart store's `errors` and the product form's `errors.userErrors`. The cart endpoint answers with `cart: null` and the user errors, and Hydrogen's Standard Actions handler passed that result on. Standard Actions results need a cart, so `Shopify.actions.updateCart` rejected with `TypeError: Cannot read properties of null (reading 'lines')`, and the product form showed that message. The handler now rejects with the user errors as the error's cause.
- Clarified how to display a `formatMoney()` price or range in the Shopify.dev Money reference, its TypeScript source comments, and the bundled `hydrogen-money` skill. Documented how to get display text with `.localizedString` or `.toString()` and when to keep the result object for a custom layout. Added a warning to display the cart totals from Shopify instead of calculating them from `numericAmount`. The formatter behavior did not change.
- When a customer changes filters or submits searches in quick succession, the collection store now retries the latest change if the router stops at an earlier URL the store requested. This keeps the latest `shopify:collection:update` or `shopify:search:update` promise pending until the results arrive. If the customer goes Back to a different page of results with the same filters, the store respects that history entry instead of replacing it.
- The default Content Security Policy now allows `https://cdn.shopify.com/storefront/standard-events.js` in `default-src`. Hydrogen prefetches Shopify's Standard Events module with `<link rel="prefetch">`, and Firefox checks a prefetch against `default-src`. Scoping the source to that single file stops the Firefox CSP violation on each page without granting the whole Shopify CDN to directives that fall back to `default-src`. `createContentSecurityPolicy()` and `getShopifyCspDirectives()` both include the new source, and a custom `defaultSrc` still adds its sources to it.
  
  If you write your own policy without `getShopifyCspDirectives()`, add `https://cdn.shopify.com/storefront/standard-events.js` to `default-src` to stop the same Firefox error.
- Cart and predictive search responses no longer copy `Set-Cookie` headers from the Storefront API. Those cookies now reach the browser the same way as every other Storefront API cookie: `requestContext.applyResponseHeaders()` adds them only to a response that isn't `GET`, `HEAD`, or a document, and only for a buyer who already has a Shopify session, for the consent request, or for a response marked as starting a session. Before, a cart write from a buyer without a Shopify session, a cart read, or a predictive search could pass a Storefront API cookie to the browser around that check. Cart reads and predictive search responses now never carry Storefront API cookies. The `cart` cookie and the customer session cookies are unchanged.
  
  If your code calls a cart or predictive search handler directly instead of through `handleShopifyRoutes`, call `requestContext.applyResponseHeaders()` on the response you build so buyers with a Shopify session still get their Storefront API cookies.
- Fix `hydrogen gql check` failing on Windows with `[Network] fetch failed`. On Windows, gql.tada read an absolute schema path such as `C:\...` as a URL and tried to fetch it. Hydrogen now passes the schema paths in their namespaced form (`\\?\C:\...`), which gql.tada reads from disk, also when the project and the Hydrogen package are on different drives.
- Adopt updated cart line data from successful quantity changes when no other cart work is pending.
- Bump `cross-spawn` to 7.1.2 to pick up the upstream Windows command injection fixes (GHSA-ghv9-86vm-4v8m, GHSA-w3gc-668g-rf8f, GHSA-m6qr-m48x-3xhh).
- Retry the mkcert download up to three times with a short backoff when GitHub answers with a server error or the network fails. The pinned SHA-256 check still runs on the downloaded file.
- Update the Hydrogen setup and storefront client skills to find mock.shop catalogs with directory search.
- Keep attributed cart additions when Standard Actions omits line identity details.
- On write requests (not `GET` or `HEAD`; a form posted to a page without JavaScript is a write), the request context now owns the buyer's `_shopify_essential` session for every Storefront API client:
  
  - A `_shopify_essential` returned by one call is sent on later Storefront API calls in the same request, including for a buyer without a Shopify session.
  - `_shopify_essential` comes from the call sent last that sets it, and the other Shopify cookies come from that same call, so one call's session is never paired with another call's cookies. Before, the first response's cookies won.
  - `applyResponseHeaders()` returns that cookie once, and removes an older `_shopify_essential` forwarded from an earlier call's `result.headers`.
- `createRunWithCache`, and the Storefront client's `cache`, now start one background refresh per cache key at a time in each isolate. Before, every request that hit a stale entry started its own refresh, so origin reads grew with traffic while a refresh was still in flight. The lock is kept in memory at module scope per isolate, so runners created per request share it within the same isolate while refreshes in different isolates are not deduplicated. A lock is released when its refresh finishes, fails, or is skipped, and expires after 30 seconds so a cancelled `waitUntil` cannot hold a key forever.
- Redirect targets such as `return_to` and the cart form's referrer now fall back to the home page when they are a `blob:` URL, or a same-origin URL with a user name or password. A `blob:` URL reports the origin of the URL it wraps, so it passed the same-origin check and was returned as a full URL instead of a path.
- The `hydrogen-setup` skill now checks `/graphiql`, the route Hydrogen serves in development, instead of `/api/graphiql`, which doesn't exist. It also explains that development mode comes from the `development` export condition. A Vite app whose SSR leaves Hydrogen external must add `@shopify/hydrogen` to `ssr.noExternal`, and a Node server without a bundler must set the condition with `--conditions=development` in its development scripts only, or with `NODE_OPTIONS` when a script starts the server in a child process. Its framework table lists Remix 3.
- `window.Shopify.locale` now has the format that Liquid storefronts use for regional language codes: `PT_BR` is `pt-BR`, `PT_PT` is `pt-PT`, `ZH_CN` is `zh-CN` and `ZH_TW` is `zh-TW`. Before, `ShopifyScripts` wrote them in lowercase with an underscore, such as `pt_br`, which is not a valid BCP 47 tag, so `Intl` APIs threw on it. Other codes do not change: `EN` is still `en`. The `locale` type of `ShopifyGlobal` lists the new tags.
  
  `window.Shopify.components.config.language` does not change: it keeps the lowercase code with an underscore, such as `pt_br`, which Shopify's storefront web components read.
- Update the storefront analytics CDN script URL to `shopifycloud/hydrogen/storefront-analytics/shopify.js`.
- Send the `Hydrogen <version>` `User-Agent` header on `/.well-known/ucp` profile proxy requests, preventing empty `User-Agent` requests on Oxygen/workerd from being rejected with `403` at Shopify's edge.

## 2026.10.4

### Minor Changes

- 284b960: `createCustomerAccountServerHandlers` now also serves `GET /account/widget-data`, the JSON that Shopify's `<shopify-account>` component reads from its `account-data-url` attribute. The route returns the signed-in customer's name and email, or `customer: null` for signed-out visitors, plus the shop's sign-in providers and account sheet translations for the request's locale. The customer's access token stays on the server.
  
  Render the component with the new `ShopifyAccount` component from `@shopify/hydrogen/react` or `@shopify/hydrogen/vue`, and load its script with `<ShopifyScripts account />`:
  
  ```tsx
  <ShopifyAccount signedOutAvatar="Sign in" />
  ```
  
  `ShopifyAccount` points `account-data-url` and `sign-in-url` at the widget data and login routes, and renders `signedOutAvatar` in the component's `signed-out-avatar` slot (a named `signedOutAvatar` slot in Vue). Inside `LocaleProvider`, both carry the locale's path prefix, such as `/fr-ca/account/widget-data`, so the account sheet shows in the page's language and sign-in starts in the locale's country.
  
  The route refreshes expired access tokens and commits the session, and its responses are private and uncacheable. When the Customer Account API rejects the access token with a `401` status, the route refreshes the token once and retries, and clears the tokens and returns `customer: null` only when the refresh or the retried request is rejected too, or when it rejects a token the route just refreshed; other Storefront API or Customer Account API failures return a `502` error instead of partial data. The refresh and API requests share an 8-second deadline, within the component's 10-second timeout. With `cartServerHandlers`, a refresh or sign-out on this route attaches or detaches the cart's customer, like the refresh route. The route needs a customer session from `createCustomerSession`. The path is exported as `CUSTOMER_ACCOUNT_WIDGET_DATA_PATH`.
- dd37a4e: The `<shopify-account>` sign-in form can now collect marketing consent. `GET /account/widget-data` returns the shop's `marketingConsentSigninEnabled` and `marketingConsentPreselected` settings, so the form shows the marketing consent checkbox when the shop collects consent at sign-in. The login route at `/account/login` forwards the customer's choice to Shopify as the `marketing_consent` search param when the value is `true` or `false`.
  
  The two settings exist only in the `unstable` Storefront API version, so the widget data route sends one extra request to that version. When that request fails or takes longer than 2 seconds, the route logs a warning and returns both settings as `false`. `marketingConsentPreselected` is also `false` whenever `marketingConsentSigninEnabled` is `false`.
  
  The `unstable` version has no stability guarantee. If Shopify renames or removes these fields there, every widget data request still sends the extra request, uncached, and logs the warning until you upgrade Hydrogen.
  
  `prepareLoginUrl` accepts the same choice as a `marketingConsent` boolean:
  
  ```ts
  await customerSession.prepareLoginUrl(sessionManager, requestContext, {
    marketingConsent: true,
  });
  ```
- 611bc3a: Add the `CollectionView` component for React and Vue. It renders the `shopify-view-event` element, which sends Shopify's `shopify:collection:view` event when the collection page renders. The element sends the event again when the collection handle changes, but not when `productsCount` changes. Hydrogen doesn't send the event on its own: wrap the product grid of the collection page in `CollectionView`, and pass the `collection` and `productsCount`. The Storefront API has no product total for a collection, so pass the number of products that the page loaded.
  
  `ShopifyScripts` and `initializeShopifyScripts()` register the element. The React `CollectionView` sends the view from an effect, so it also sends again each time a React `<Activity>` shows the page. The Vue `CollectionView` remounts the element when the collection handle changes. Set the optional `trigger` prop when the page needs a trigger other than the default `"connect"`, such as `"intersect"`, or `"manual"` to send the event yourself with the element's `dispatchViewEvent()`. In React, `trigger="manual"` requires an `elementRef` prop: call `elementRef.current.dispatchViewEvent()`. In Vue, call it through the component's `$el`. Frameworks without a Hydrogen binding can render `VIEW_EVENT_TAG_NAME` with the `view-event-trigger` and `view-event-payload` attributes from `getCollectionViewAttributes()`. The element sends once each time it connects. To send again for a new collection, key the element on the collection handle, such as with `{#key collection.handle}` in Svelte or `<Show when={collection.handle} keyed>` in Solid. In Solid, set the attributes with `attr:`.
  
  `@shopify/hydrogen` also exports the `CollectionViewCollection` type: the collection fields that the event needs (`id`, or `null` for a page without a collection record, and `handle`).
- 96a5529: Add `getHtmlLang`, which converts a Shopify language code into the BCP 47 tag for the `<html lang>` attribute. Shopify's regional codes no longer produce invalid tags such as `pt_br`.
  
  ```tsx
  import { getHtmlLang } from "@shopify/hydrogen";
  
  <html lang={getHtmlLang(requestContext.locale.language)}>;
  // EN -> "en", PT_BR -> "pt-BR", ZH_TW -> "zh-Hant"
  ```
  
  It takes the language only: `<html lang>` names the language the page is written in, not the market country.
- 6bcd256: Serve a Hydrogen manifest at `/__shopify/hydrogen/manifest.json` from `handleShopifyRoutes`, so Shopify services can build URLs for a headless storefront. The route is always on and needs no new options: it reads the `routeTemplates` you already pass and the `defineShopifyI18n` definition in the request context.
  
  ```json
  {
    "version": 1,
    "routes": { "product": "/p/:productHandle", "cart": "/basket", "...": "..." },
    "i18n": {
      "type": "pathname",
      "defaultLocale": { "language": "EN", "country": "US" },
      "locales": [
        { "language": "EN", "country": "US", "pathPrefix": "" },
        { "language": "FR", "country": "CA", "pathPrefix": "/fr-ca" }
      ]
    }
  }
  ```
  
  `routes` lists every standard route, filling in Shopify's default path for each one you don't override, and is `null` when `handleShopifyRoutes` receives no `routeTemplates`. `i18n` lists every supported locale, default first, with its `pathPrefix` under pathname routing or its `hostname` under domain routing, and is `null` when the request context uses the deprecated fixed-locale `i18n` input. Only those fields are published: extra keys on route templates or locale entries stay private. Every hostname in a domain-routed definition is published, so keep staging or unreleased hostnames out of it. The route answers `GET` and `HEAD` with a short public cache, and other methods with `405`.
- ec8d17d: Fix carts and predictive search using the default locale on storefronts that serve locales under a path prefix. The browser sent cart and predictive search requests to `/api/cart` and `/api/predictive-search` from every page, so a cart created from `/fr-ca` was created and priced in the default market.
  
  Add `LocaleProvider` and `useLocale` to `@shopify/hydrogen/react` and `@shopify/hydrogen/vue`. Pass the request's locale through your loader data and wrap your app in `LocaleProvider`, above the cart and predictive search providers:
  
  ```tsx
  // root loader: return { locale: requestContext.locale, cartData }
  <LocaleProvider locale={loaderData.locale}>
    <CartProvider initialData={loaderData.cartData}>
      <App />
    </CartProvider>
  </LocaleProvider>
  ```
  
  - Inside `LocaleProvider`, the cart provider sends its requests to `/fr-ca/api/cart`, and cart and product forms post there. `PredictiveSearchProvider` requests `/fr-ca/api/predictive-search`, and its form submits to `/fr-ca/search`. A custom cart endpoint, `predictiveSearchEndpoint`, or `searchAction` that starts with `/` gets the prefix too. Absolute URLs are used as they are.
  - `useLocale()` returns the request's `{language, country, pathPrefix}` for your own links and requests.
  - The cart and predictive search routes have to answer under the locale prefix. Handlers registered with `handleShopifyRoutes` already do. Path-based rules for `/api/cart` and `/api/predictive-search`, such as rate limits, need the prefixed paths too.
  - Storefronts with one locale, or with one domain per locale, need no changes.
  - Hydrogen keeps one locale per page load. Change locale with a full page load, such as a plain link built with `getLocalizedHref`. In development, Hydrogen logs a warning when a page under a locale prefix has no `LocaleProvider`, when `LocaleProvider` and `ShopifyScripts` receive different locales, and when a client-side navigation leaves the page's locale prefix.
  - `configureCartEndpoint` now works with the React and Vue cart providers, which used to reset the endpoint to `/api/cart` when they mounted. Call it at module scope in code that runs on the server and in the browser, and pass the path without a locale prefix.
  - Fix server rendering hanging when `configureCartEndpoint` ran on the server and the cart streamed in through `initialData`.
  - Without the React or Vue bindings, add the prefix yourself in the browser: ``configureCartEndpoint(`${locale.pathPrefix}/api/cart`)`` and ``createPredictiveSearchStore({ predictiveSearchEndpoint: `${locale.pathPrefix}/api/predictive-search` })``.
- 870e4f6: Add the `ProductView` component for React and Vue. It renders the `shopify-view-event` element, which sends Shopify's `shopify:product:view` event for the product that it wraps, and sends it again when the product ID changes, but not when the variant changes. Set `context` to `"page"` on the product page, to `"collection"`, `"search"`, or `"recommendation"` on product cards, or to `"dialog"` for products in a dialog. Hydrogen doesn't send the event on its own: add `ProductView` where the storefront shows products, on the product page and on each product card.
  
  `ShopifyScripts` and `initializeShopifyScripts()` now register the element. The element registers after `DOMContentLoaded`, so listeners from deferred scripts get the first view events. The React `ProductView` sends the page view from an effect, so it sends again each time a React `<Activity>` shows the page. Card and dialog contexts remount the element when the product ID changes. The Vue `ProductView` remounts the element when the product ID changes. Set the optional `trigger` prop when CSS stops the default trigger of the context, such as `"connect"` for a card with no box, or `"manual"` to send the event yourself with the element's `dispatchViewEvent()`. In React, `trigger="manual"` requires an `elementRef` prop: call `elementRef.current.dispatchViewEvent()`. In Vue, call it through the component's `$el`.
  
  Frameworks without a Hydrogen binding can render `VIEW_EVENT_TAG_NAME` with the `view-event-trigger` and `view-event-payload` attributes from `getProductViewAttributes()`. The element sends once each time it connects. To send again for a new product, key the element on the product ID, such as with `{#key product.id}` in Svelte or `<Show when={product.id} keyed>` in Solid. In Solid, set the attributes with `attr:`.
- 752bf4d: Add optional `rateLimitHandling: "response"` to `createCartServerHandlers`, `createPredictiveSearchServerHandlers`, and `handleShopifyRoutes`. Each API keeps its previous rate-limit handling when the option is absent. With the option, a Storefront API HTTP `429` produces a caller `429`, a constant message, `Cache-Control: no-store`, and a validated `Retry-After` header. Each mapped failure is logged once through Hydrogen's logger.
  
  Cart mutations keep the existing `cart_mutation_failed` code. Predictive search keeps `invalid_predictive_search_request`. Neither error-code union changes, so exhaustive switches and `Record` mappings remain valid. A rate-limited native cart form receives a plain-text `429` page. The router option maps thrown registered-handler errors, including cart reads, to a JSON error with generic code `rate_limited`. Set the option on the cart handlers as well to keep `cart_mutation_failed` and the plain-text form response; otherwise a rate-limited native cart form gets a JSON page. A direct `cartHandlers.get()` still throws. A route handler that throws synchronously now rejects the returned promise, as `handleShopifyRoutes` already documents.
  
  This change doesn't change any default: without the option, every API keeps its previous behavior.
  
  A route error result accepts optional `format: "text"` to send only its message as plain text. Results without it stay JSON. Predictive search logs failed Storefront API queries and no longer exposes their upstream diagnostic body in error messages.
- 752bf4d: `StorefrontApiError` now exposes `retryAfter`, the raw `retry-after` header value from a Storefront API error response, mirroring `CustomerAccountApiError`. Read it on a `429` response to schedule a retry. The value is unvalidated: validate it before you send it as a header. `withStorefrontRateLimit` does this for React Router loaders. Responses without the header, redirect responses, and network failures leave `retryAfter` undefined.
- 752bf4d: Add `withStorefrontRateLimit`. Wrap a React Router loader or action with it to return HTTP `429` instead of `500` when the Storefront API rate limits the request. The `429` response has a fixed body, `Cache-Control: no-store`, and the Storefront API's `Retry-After` value when the value is valid. Other errors pass through unchanged. React Router doesn't report thrown responses to `handleError`, so the wrapper logs the original `StorefrontApiError` at `error` level through Hydrogen's logger. Loaders that you don't wrap still return `500`.
  
  `requestContext.applyResponseHeaders()` accepts the response status as an optional second argument. React Router drops the headers of a thrown response, so pass `response.status` from your root middleware, and call the method on the request context of the Storefront API client that your loaders use. For a `429` after a Storefront API rate limit, the method then restores `Cache-Control: no-store` and `Retry-After`; see the method's documentation for the exact rules. If you omit the status after a rate limit, the method logs one warning. Without a rate limit, and for other statuses, the method works as before.

### Patch Changes

- 27c81b2: Product form stores no longer notify subscribers when cart updates leave their derived errors and warnings unchanged.
- 3e72ac9: `parseCollectionParams` now reads `filter.v.price.gte` and `filter.v.price.lte` the same way on the server and in the browser. Before, a locale-formatted value such as `12,50` was read through `window.Shopify.locale` in the browser and as English on the server, so under a German shop locale the loader queried a minimum of 1250 while the collection store showed 12.5, and the page failed to hydrate. Shop locales such as `pt_br` threw inside `Intl.NumberFormat` and fell back to stripping every non-digit, so `1.234,50` became 1.2345. A price bound must now be a non-negative number as `<input type="number">` submits it, such as `12.5` or `1e3`; any other value, including `12,50`, negatives, and `Infinity`, sets no bound. Values that `serializeCollectionParams` writes, including exponent forms such as `1e21`, still read back unchanged. The `hydrogen-collection-browser` skill now explains why price inputs stay `type="number"`, and says that a custom `type="text"` price input must parse the shopper's text in the customer's market locale and submit a plain number.
- b846983: Cart changes made while the cart is still loading in the browser now apply to the loaded cart. Before, adding 1 to a cart of 3 during the load showed 1 until a second cart fetch brought back the rest, and applying a discount code removed the cart's existing codes. The change still shows at once, but its request waits for the load. `hydrate()` during the load works the same way. A promise `initialData` that hasn't settled after 30 seconds counts as a failed load. While `loading` is `true`, `lines` can now hold the changes made so far, so show them with a loading note instead of a skeleton, and disable the controls of lines whose ID starts with `optimistic:`. The `hydrogen-cart-ui` and `hydrogen-setup` skills now read the cart in the React Router cart route's loader instead of the root loader, so other routes' responses are no longer private.
- 96867ee: A `Shopify.actions.updateCart` call that changes several lines now keeps each line at its new quantity when the response returns the lines under different IDs, unless the response reports an error or warning for that line. Before, the lines kept their old quantities next to the new cart totals until the follow-up refresh, and lost the update if that refresh failed. The store also stops waiting for a cart request it doesn't own after `STANDARD_ACTION_TIMEOUT_IN_MS`, so a request that never settles can't block cart revalidation after a reconnect.
- e290fd0: The cart GET handler now resets a cart's buyer country to the request's country when the two differ. Checkout changes the cart's country when the buyer enters a shipping address, and the Storefront API keeps pricing the cart in that country's currency on every later read because a cart is priced from its persisted buyer identity, not from `@inContext`. A buyer who entered a Canadian address at checkout and returned to the US storefront kept seeing CAD. The handler now runs `cartBuyerIdentityUpdate` with the request's country and echoes the cart's email and phone, which the mutation clears when they're omitted. The customer attached to the cart stays attached. B2B carts, which are priced by their company location, are left unchanged.
  
  The default cart fragment now selects `buyerIdentity { countryCode email phone purchasingCompany { location { id } } }`, `CartData` gains an optional `buyerIdentity` field typed as the new `CartBuyerIdentity`, and `cartQueries` includes a `cartBuyerIdentityUpdate` document. With a custom `fragment`, the handlers' `cartBuyerIdentityUpdate` returns the cart with your `CartFragment`.
- 1d8f2e3: `cartHandlers.get()` now marks the request's response as personalized on every call, so `applyResponseHeaders()` makes a page or React Router `.data` response that renders the cart private and uncacheable. Before, a loader that kept only the handler's `data` threw away its private cache headers, and a shared cache could serve one buyer's cart ID and key to other visitors. The handler marks the response before it fetches the cart, so a loader that streams the cart promise is covered too. The mark is unconditional because a page cached for a visitor with no cart carries `{cart: null}`, which tells `CartProvider` not to fetch `/api/cart`, so a buyer with a cart would get an empty cart. A `cart` cookie for an expired or completed cart still makes the response private. In Next.js, `proxy.ts` marks every page response personalized because `AppShell` reads the cart on every page. The Next.js references in the `hydrogen-cart-ui` and `hydrogen-request-handlers` skills show the call.
- 8aeb372: `getCartId()` now reads the cart ID only from the `cart` cookie and no longer reads a `cartId` search parameter. To load a specific cart, pass its ID to `getCart()`.
- c7019f0: A cart form submitted before the cart provider connects its store now starts the first cart load and waits for it, like a change made during the load. Before, an add submitted between hydration and the provider's effect skipped the load and built on an empty cart, so adding 1 to a line of 48 showed a new line of 1 until the server answered.
- cf69345: A `sort_by` value that Hydrogen does not recognize, such as `foo-descending`, now reads `reverse: false` in `parseSortByValue` and `parseCollectionParams`. Before, it read `reverse: true` with no sort key, so a loader that passed the result to the Storefront API reversed the default product order for an invalid URL. The parsed state now matches the collection store state. `reverse` reads `true` only for descending price, title, created, and ID sorts.
  
  The `hydrogen-collection-browser` skill now labels active filter chips with the matching Storefront API filter value label, so category chips show the category name instead of a taxonomy ID.
- 5268726: Fix collection category filters and some sorts that the URL sync dropped. On shops with the Category filter turned on in Search & Discovery, ticking a category did nothing: the products did not change and the checkbox did not stay checked. Hand-written or serialized `collection-default`, `id-ascending`, `id-descending`, and `relevance` sorts were also dropped.
  
  `parseCollectionParams` now reads every value that `serializeCollectionParams` writes, including `filter.p.category`. It reads `sort_by` with `parseSortByValue`, so short forms such as `price` also work. `Object.prototype` keys, such as `constructor`, are no longer sort keys. A `-descending` value for a sort key that has no direction, such as `best-selling-descending`, now reads `reverse: false`, so it matches the collection store state.
- 9e358a2: Cart `set` submissions no longer clamp against a non-positive `quantityAvailable`. When the cart fragment selects `ProductVariant.quantityAvailable` and the Storefront API returns `0` (untracked inventory) or a negative number (oversold under the CONTINUE policy), the store used that as the upper bound, so typing a positive quantity removed the line or sent a negative quantity. Those values now set no cap and the requested quantity goes to Shopify, which validates stock and returns the line error. `sanitizeQuantity` now also returns `min` instead of `Infinity` for non-finite input such as `"1e400"` when there's no `max`, and `min` wins when `max` is below it.
- 2b4d9a7: `gql()` now deduplicates shared fragments across Storefront and Customer Account documents, preventing duplicate-fragment errors. Conflicting definitions with the same name throw when the module that composes them loads.
- 07abf40: The Customer Account authorize route now redirects to the failed-login path when the OAuth token request times out, can't reach Shopify, or gets a response body that isn't JSON. These failures used to reject `handleShopifyRoutes()`, so the customer saw the app's error page instead. The authorize route now also logs a `sign-in failed` warning with the error code whenever it redirects to the failed-login path.
  
  `customerSession.handleOAuthCallback()` now throws `CustomerAccountOAuthError` for these failures, with the original error as `cause`. The code is `token_exchange_failed` when the token request fails or times out, and `invalid_token_response` when the response body isn't JSON. If you call `handleOAuthCallback()` directly and catch `CustomerAccountApiError` to handle token request timeouts, catch `CustomerAccountOAuthError` instead.
- b163811: On a combined-listing child, option values for an option that only a sibling child has now report `exists: false` and `available: false` when the query loads no variant for them, and `selectOption` returns `invalid` for them instead of `unresolved`. Before, if that option came before an option the child does have (for example `Color, Strap, Size` on a child with only `Color` and `Size`), a value could be reported as existing and in stock. If the query didn't load `encodedVariantExistence` and `encodedVariantAvailability`, these values reported as existing in any option order.
- a179cbd: Product option values now resolve `exists` and `available` from `encodedVariantExistence` and `encodedVariantAvailability` even when no loaded variant carries the value. Before, a value with no `firstSelectableVariant`, or any value on a query that omitted `firstSelectableVariant` and `adjacentVariants`, was reported as existing and in stock whenever the other selected options matched a variant.
- b22b7ed: The `hydrogen-setup` skill now links the framework example storefronts on GitHub, and tells agents to read the matching one before improvising when a `hydrogen-*` skill has no reference file for the app's framework.
- f27a442: Fix the cart store skipping `updateCart` configuration when the app hydrates before the Standard Actions script has run. Direct `window.Shopify.actions.updateCart` calls now reach the endpoint set with `configureCartEndpoint()` instead of Shopify's default handler. The cart store now logs an error when it can't set up Standard Actions, instead of failing silently.
- af55496: Storefront responses now include a `Link: </.well-known/ucp>; rel="ucp"` header, so AI agents can discover your store's Universal Commerce Protocol (UCP) profile from any URL, as they already can on Online Store themes. `requestContext.applyResponseHeaders()` adds it to every response. Any existing `Link` header is kept, and the UCP link isn't added again if the response already has a `rel="ucp"` link. The header is left off Oxygen deployment URLs on `myshopify.dev`, because the profile isn't served there. The `<link rel="ucp">` tag rendered by `ShopifyScripts` ([#4154](https://github.com/Shopify/hydrogen/pull/4154)) still renders on those preview domains, because its descriptors are often built without request context.
  
  On Oxygen custom domains, Shopify serves `/.well-known/ucp` before the request reaches your app. Everywhere else, `handleShopifyRoutes` serves it, starting with [#3976](https://github.com/Shopify/hydrogen/pull/3976). This header ships together with or after that change.
  
  **Behavior change for Next.js apps:** if your `proxy.ts` (or `middleware.ts`) calls `applyResponseHeaders()` directly on the `NextResponse.next()` response, your route handlers' `Link` headers will be dropped after upgrading. Next.js copies the proxy's headers onto the final response first, then drops any route handler header with the same name. To fix it, adopt the save-and-restore pattern in the updated `examples/nextjs` proxy helper, `applyProxyResponseHeaders()`: save the `Link` header of the `NextResponse.next()` response before calling `applyResponseHeaders()`, then restore it afterwards. Any `Link` your proxy sets itself is kept. Next.js pages then don't send the UCP header. Instead, they advertise UCP through the `<link rel="ucp">` tag rendered by `ShopifyScripts` ([#4154](https://github.com/Shopify/hydrogen/pull/4154)).
- 0cc9ebd: Forward the document's CSP nonce to the dynamically loaded Shopify WebMCP script. React and Vue pass the existing `ShopifyScripts` nonce automatically; custom framework integrations can pass it to `initializeShopifyScripts`.

## 2026.10.3

### Minor Changes

- f337fc2: Add framework-independent `createContentSecurityPolicy` and `getShopifyCspDirectives` utilities. The returned policy applies its own response headers and exposes `header` for explicit forwarding to a separate renderer, such as Next.js. CSP is independent of Shopify request contexts. Nonce policies prevent document caching; `nonce: false` supports cached HTML and prerendered shells without changing cache headers.
  
  Directive arrays extend defaults, preserving the familiar customization behavior. The development build automatically allows common local HTTP and WebSocket connections. Inline-script and framework-specific evaluation allowances remain explicit. Nonces use Web Crypto, and React nonce context remains app-owned.
- be8ef44: Rename `createShopifyRouteTemplates` to `defineShopifyRouteTemplates`. Module-scope configuration definitions now use the `define*` prefix, while `create*` is reserved for factories that produce stateful objects or behavior (`createStorefrontClient`, `createShopifyRequestContext`, `createCartServerHandlers`). `createShopifyRouteTemplates` remains as a deprecated alias and will be removed in the next major release.
- be8ef44: Add `defineShopifyI18n`, a module-scope, serializable internationalization definition that resolves the request locale on the app's behalf.
  
  ```ts
  export const i18n = defineShopifyI18n({
    defaultLocale: { language: "EN", country: "US" },
    routing: {
      type: "pathname", // or "domain" with a `hostname` per locale
      locales: [
        { language: "FR", country: "CA" }, // served at /fr-ca
        { language: "PT_BR", country: "BR", pathSegment: "br" },
      ],
    },
  });
  ```
  
  - `createShopifyRequestContext({request, i18n, locale?})` now accepts the definition and matches the locale from the request URL (or the forwarded `x-storefront-url` header). Pass `locale` to pin one explicitly, for example in static rendering; it is validated against the definition and throws when unsupported.
  - The resolved `{language, country, pathPrefix}` is now `requestContext.locale` and `storefrontClient.locale` (type `ShopifyMatchedLocale`).
  - **Deprecated**, to be removed in the next major release:
    - Passing a fixed `{language, country, pathPrefix}` as `i18n`. It keeps working as before: that locale is used for every request, with no URL matching. Pass a `defineShopifyI18n` definition instead.
    - `requestContext.i18n` and `storefrontClient.i18n`. They still hold the resolved locale, the same object as `.locale`. Read `.locale` instead. The definition is not exposed on the context: import it from the module where you define it.
    - The `I18nConfig` type. Use `ShopifyLocale` for `{language, country}`, `ShopifyMatchedLocale` for the resolved locale, and `ShopifyI18n` for the definition.
  - Pathname routing: the default locale is served unprefixed only; prefixes derive as `/{language}-{country}` unless `pathSegment` overrides them. Domain routing: exact hostname match, one hostname per locale, and the default locale must be listed so it has a canonical host. Unknown prefixes and hostnames (localhost, preview URLs) resolve to `defaultLocale`. Definitions are validated when defined so misconfiguration fails at startup.
  - New helpers: `matchLocale` (accepts a `Request`, `URL`, URL string, or pathname, and throws for a string that is neither), `resolveSupportedLocale` (validates an explicitly chosen locale, or its path segment, against the definition and throws `UnsupportedLocaleError` otherwise), `getSupportedLocales`, `getLocalePathSegment` (the segment that identifies a locale in a URL or route param, defined for every locale regardless of routing type), `getLocalizedHref` (rewrites an href into another locale; a path under pathname routing, an absolute URL under domain routing), and `isSameLocale`.
  - Static rendering with per-locale routes: put the locale in a `[locale]` route segment, generate its params from `getSupportedLocales(i18n).map(getLocalePathSegment)`, resolve the param with `resolveSupportedLocale(param, i18n)`, and pass the result as `locale` to `createShopifyRequestContext`. A request handler rewrites incoming URLs into that internal shape (domain routing: hostname → segment; pathname routing: unprefixed default → default segment).
  - `handleShopifyRoutes` registered handlers now match with the request's locale prefix stripped, so `/fr-ca/api/cart` reaches the `/api/cart` handler. This also applies to a `pathPrefix` passed the deprecated way: localized handler paths that used to fall through to your app now reach the handler.
- 6bd7464: Export `PredictiveSearchDataFromHandlers` and `SearchResultUrlOptions` from `@shopify/hydrogen`. `PredictiveSearchDataFromHandlers` types `usePredictiveSearch()` state from the same custom fragments as the server handlers: `usePredictiveSearch<PredictiveSearchDataFromHandlers<typeof predictiveSearchHandlers>>()`. `SearchResultUrlOptions` is the options type of `getSearchResultUrl()`.
- 721727f: `requestContext.markResponseAsPersonalized(reason)` is now public. Call it when a response holds customer data that Hydrogen can't see, such as a page that server-renders the buyer's cart. `requestContext.applyResponseHeaders()` then makes that response private and uncacheable, and removes `Surrogate-Control` and vendor `*-Cache-Control` headers. Responses that you don't mark stay cacheable.
- 9b81fff: `ShopifyRouteHandler` accepts an optional third type parameter for the handler's context, defaulting to `ShopifyRouteHandlerContext`, and `createShopifyRouteHandler` now returns `ShopifyRouteHandler<TPathname, TMethod, TContext>`. Use it to type a handler whose context omits `sessionManager`, for example `ShopifyRouteHandler<"/api/cart", "POST", Omit<ShopifyRouteHandlerContext, "sessionManager">>`. Existing uses are unchanged.
- 713b47b: Render Shopify's inline bootstraps as static JavaScript with dynamic configuration in escaped data attributes. Export `getShopifyScriptHashes()`, returning hashes generated by the inline-script build plugin, so applications can authorize those bootstraps with CSP hashes without per-request hashing or a shared framework nonce.

### Patch Changes

- b408ce1: Stop analytics destinations from receiving retained events again when they are removed and re-added under the same name, so a destination registered in a component effect no longer re-sends earlier events on remount or under React Strict Mode. A re-added name resumes where it left off; a new name still receives the full retained history.
  
  Destinations now also receive retained events in order when events are published from a callback or before a pending replay has run. Previously, either case could skip retained events or deliver the current event twice. This holds while the backlog fits in the 500-event buffer. Replay now stops as soon as tracking is no longer allowed, and a callback that keeps publishing during delivery now logs an error instead of hanging the page.
- 7e0980d: Requests to the bare `/__shopify` API proxy prefix (`/__shopify` or `/__shopify/`) now return `404` instead of proxying the Online Store home page, which redirected buyers to the Online Store or the checkout domain. Paths under the prefix, such as `/__shopify/cart.js`, are still proxied.
- 105c0ab: `register("remove")` now returns `formNoValidate: true`, typed as the new `RemoveButtonAttributes`. Before, invalid text in a cart line's quantity input, such as letters, made the browser cancel the Remove button's submit, so the customer couldn't remove the line until they fixed the quantity. Removing a line reads only the line ID, so the button now skips form validation. If you spread `register("remove")` onto a component whose props don't accept `formNoValidate`, add the prop to the component.
- 4e7fdeb: `/checkout` and `/cart/<permalink>` redirects now send `Cache-Control: private, no-store, max-age=0, must-revalidate`, so shared caches can't store a buyer-specific checkout URL. The checkout redirect also no longer intercepts `/account/login`, `/account/authorize`, `/account/refresh`, or `/account/logout`, so apps that serve these routes with their own handlers now receive the requests.
- 27c467a: The Customer Account client now fills an omitted `$language` only when the document declares it as `$language: LanguageCode`, matching the Storefront client. A same-named variable of any other type, such as `$language: String!`, is left to the caller and keeps its declared requiredness in the variables type. A value you pass still wins over the request context.
  
  If a nullable `$language` of another type relied on the autofill, the client now leaves it out of the request when you omit it, so its GraphQL default or `null` applies. Declare it as `LanguageCode` or pass the value explicitly.
- 8cc32d8: Fix price filter parsing for shops whose locale uses a dot as the group separator (e.g. de, nl, tr). Canonical decimal values like `12.5` from serialized URLs and number inputs now parse correctly regardless of shop locale.
- ddb7aa5: Give a collection-scoped product match without a collection handle the product's standard path. A `productInCollection` template that leaves out `:collectionHandle` used to match with a `standardPathname` of `/collections/:collectionHandle/products/<handle>`, placeholder included. It is now `/products/<handle>`, and `templates.standard` is the product template to match.
- c876b6b: Add `window.Shopify.application`, a global that identifies the application that rendered the page: `name` is `"hydrogen"` and `version` is the `@shopify/hydrogen` release in use.
- 9a67908: Request paths with long runs of slashes no longer slow down standard route matching and URL redirect lookups. Trailing slashes are now trimmed in linear time.
- 1d99e40: A malformed `cart` cookie is treated as a missing cart, and malformed percent sequences in collection filter keys stay literal, instead of failing the request.
- b2d0356: Responses that Hydrogen makes private, such as personalized, session, and checkout redirect responses, now also drop `Oxygen-Cache-Control` and any other vendor `*-Cache-Control` header. Oxygen's full-page cache prefers `Oxygen-Cache-Control` over `Cache-Control`, so before this change a route that opted into the full-page cache could still store a page with customer data and serve it to other visitors.
- ce4a721: The `/__shopify` proxy, the `.well-known` proxy, and the UCP MCP proxy at `/api/ucp/mcp` no longer forward client IP and forwarding headers from the incoming request: `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Port`, `X-Forwarded-Proto`, `X-Forwarded-Scheme`, `X-Forwarded-Ssl`, `X-Real-IP`, `True-Client-IP`, `X-Client-IP`, `X-Shopify-Client-IP`, `Oxygen-Buyer-IP`, and `Shopify-Storefront-Buyer-IP`. Callers can set these headers to any value. The Storefront API proxy still sends `Shopify-Storefront-Buyer-IP` from `requestContext.buyerIp`.
- 8fe4e23: `hydrogen setup` now downloads the React Router template from the `dist` branch instead of `dist-preview`.
- d88469c: The Shop Pay button no longer renders two links when it streams in through a `<Suspense>` boundary. When Hydrogen's client code had already loaded, the button built its own shadow root before the browser read the server's markup, and then copied the server's markup in as well, so the button showed a duplicate link and style. The button now discards the server's markup when it already has a shadow root.
- f1b9b22: The `hydrogen-setup` account-page step and the `hydrogen-smoke-test` account checks now point at the `hydrogen-local-https` skill when a real login needs a registered HTTPS origin. Because agent shells usually run with `CI` set and no TTY, they tell agents to ask the user to run `dev:https` in a real terminal on Vite-based frameworks, which serves trusted HTTPS and registers the Customer Account URLs, and note that Next.js uses its own HTTPS command with manual URL configuration. They note that `npx hydrogen certs install` only provisions certificate files. If the user can't provide a registered HTTPS local origin, agents fall back to the signed-out checks and say so.
- 93c0ccc: The `hydrogen-request-handlers`, `hydrogen-storefront-client`, `hydrogen-oxygen`, and `migrate-to-hydrogen-2026-10` skills no longer hardcode the `future.v8_middleware` flag. They now tell agents to make sure middleware is enabled for the app's version of React Router. The migration skill also checks that the root middleware actually runs: `GET /api/cart` must return JSON from the cart handler.
- 7e0980d: Adds the `hydrogen-robots-txt` skill, which tells agents how to serve `/robots.txt` from a headless storefront. It gives a default rule set with the reason for each rule, explains how to adjust the rules for markets and custom routes, and lists the route to add in each framework. The `hydrogen-setup` scaffold step now has agents serve `/robots.txt`, and `hydrogen-smoke-test` checks it. `hydrogen-request-handlers` points to the skill, and the `migrate-to-hydrogen-2026-10` skill keeps a storefront's existing rules and adds the request handler paths.
- 5c72110: Fix webpack builds, the Next.js 15 default, failing with `UnhandledSchemeError` in apps that import `@shopify/hydrogen`. This also fixes `shopify:page:view` events never firing in Next.js apps built with Turbopack. `ShopifyScripts` now marks its Standard Events CDN import with `webpackIgnore`, so both bundlers leave it to the browser.
- 7eecd1c: Since 2026.10.2, the Storefront client injects the request's market only into variables declared as `$country: CountryCode` or `$language: LanguageCode`. If your query declared a nullable `$country` or `$language` with another type, such as `$country: String`, and relied on the client filling in the market, the client no longer injects it and leaves it out of the request unless you pass it, so its GraphQL default or `null` applies. The variables type doesn't flag this because the variable is optional. Declare it as `$country: CountryCode` or `$language: LanguageCode` to keep injection, or pass `client.locale.country` / `client.locale.language` explicitly.
- a16b67b: The Storefront API client no longer caches a response whose `Cache-Control` header contains `private` or `no-store`, even when the query passes a `cache` strategy such as `Cache.long()`. Such a response also makes the final response private when you call `applyResponseHeaders()`, so a CDN doesn't cache the page built from it. Before, the client stored the response and could serve it to other buyers whose requests built the same cache key.
- c4d7b05: The Storefront API client no longer follows redirects. Runtimes forward custom Shopify headers such as `Shopify-Storefront-Private-Token` across origins when they follow a redirect, so a `3xx` response from the Storefront API now throws a `StorefrontApiError` instead. Rejected redirects no longer contribute `Set-Cookie` headers to the response.
  
  `createFetchWithCache()` now returns opaque responses, such as a browser `redirect: "manual"` response, unchanged instead of failing with a `RangeError` while serializing their `0` status.
- 4dd0abd: The Storefront API client sends `User-Agent: Hydrogen <version>` again when it runs on a server, like the Customer Account client and Hydrogen 2026.4. Since 2026.10.0 the client set no User-Agent, so Node sent `node`, workerd (the runtime under Oxygen) sent none, and Shopify couldn't tell these requests came from Hydrogen. In a browser, the client still leaves the User-Agent to the browser. The API proxies still forward the buyer's User-Agent.
- c23444d: Resolve `@shopify/hydrogen/react`, `/vue`, `/customer-account`, and `/vite` for `require`-based resolvers, such as Jest in its default CommonJS mode, the same way the root entry point already resolves. They still point at the ESM build, so those tools load them through `require(esm)` or a transform, as with the root.

## 2026.10.2

### Patch Changes

- 449b274: A cart change made while a cart load is still in flight no longer hides the shopper's other lines or leaves `loading` stuck on `true`. The store revalidates the cart once the change settles, including when the store is destroyed and reconnected before then.
- ff8d38a: The cart store now applies `updateCart` calls that update or remove several lines at once. Each line is projected, marked pending, rolled back on failure and settled from the response, where before the event was ignored and the UI kept the old lines.
- 2204575: `@shopify/hydrogen/vite` exports a deprecated `hydrogen()` again. It throws an error that names the installed version, the `~2026.4.0` pin that keeps a project on the version it was built for, and the migration guide for moving to 2026.10. Projects on 2026.4 whose `^2026.4.0` range resolved to 2026.10 previously failed at ESM link time with "does not provide an export named 'hydrogen'" and no hint about the cause.
- 332ce9d: Apply script attributes before DOM insertion in `loadScript` utility
- d88fd0d: `handleShopifyRoutes` only requires `sessionManager` when a registered handler's context includes it, such as Customer Account handlers or cart handlers created with `customerSession`, so cart-only apps can omit it. Custom handlers from `createShopifyRouteHandler` can opt out by annotating their context, for example `Omit<ShopifyRouteHandlerContext, "sessionManager">`.
- f081d6a: Update the PerfKit script configuration rendered by `ShopifyScripts` in production builds.
- 21b079e: `hydrogen setup` now ends a fresh install with `Setup is ready. Next: ask your agent to use the hydrogen-setup skill.` so the console points at the agent skill that finishes scaffolding. Runs that only resync skills on an existing install print no extra message.
- 4254454: The Storefront client now injects the request's market only into variables declared as `$country: CountryCode` or `$language: LanguageCode`. Same-named variables of any other type, such as `$country: String!`, keep the caller's value and retain their declared requiredness in the `graphql()` variables type.
- fea0f31: Prevent cart hydration mismatches when asynchronous initial cart data resolves before a `useCart` consumer hydrates.

## 2026.10.1

### Patch Changes

- ee937aa: Add the `migrate-to-hydrogen-2026-10` packaged skill. The skill guides an AI agent through the migration of a classic Hydrogen storefront (Remix or React Router) to Hydrogen 2026-10 (`@shopify/hydrogen@^2026.10.0`). Run `hydrogen skills sync` to copy it into your project.

## 2026.10.0

### Minor Changes

- 661e015: Accept Liquid-style `?variant=<numeric id>` links on product pages.
  
  - `handleShopifyRoutes({routeTemplates})` now 302-redirects `?variant=` product URLs to the canonical option-params URL (`/products/x?variant=123` → `/products/x?Color=Red&Size=M`), resolving the variant through the Storefront API with `Cache.long()` when the client has a cache adapter, following combined-listing variants to their own product page, and stripping unknown or deleted variant ids. When both `variant` and option params are present, the variant wins.
  - `buildProductSelectionSearchParams({style?, selectedOptions, variant?, optionNames, base?})` builds selection link search params, scrubbing stale option and `variant` params while preserving unrelated ones. `style: "variant"` emits a shareable `?variant=<numeric id>` link, falling back to option params when no variant is resolved.
  - `getSelectedProductOptions` now treats the `variant` search param as reserved and never returns it as an option.
  - Registered route redirects can now set an explicit `status` restricted to `301 | 302 | 303 | 307 | 308`.
- 9051cba: Add an `account` option to `getShopifyScriptTags()` and the React/Vue `ShopifyScripts` components. When enabled, Hydrogen loads the Shopify customer account web component (`https://cdn.shopify.com/storefront/web-components/account.js`) with the same nonce and `crossorigin` handling as the other Shopify runtime scripts. Render `<shopify-account>` where you want the account UI to appear. The script URL is also exported as `SHOPIFY_ACCOUNT_SCRIPT`.
- c15c91f: Add `getTrackingValues()` to analytics destination callback context. Destinations can read current `uniqueToken` and `visitToken` values from Shopify's consent API without accessing its internal globals. Each read requests fallback generation with the tag `hydrogen:<destination name>`; token generation is provided by the consent API when supported. Unavailable values are returned as empty strings, and the getter returns empty strings whenever analytics tracking is not currently allowed, even if a destination retained it and calls it after consent was revoked.
  
  ```ts
  analytics.addDestination({
    name: "my-destination",
    setup({ subscribe }) {
      subscribe("page_viewed", (payload, { getTrackingValues }) => {
        const { uniqueToken, visitToken } = getTrackingValues();
        // Forward the event and tokens to your destination.
      });
    },
  });
  ```
- fc54f44: `ProductPayload.price` is now `{ amount, currencyCode }`, the Storefront API `MoneyV2` shape, instead of a bare amount string. The hosted Shopify analytics script reads `currencyCode` as the event's currency, so `product_viewed` events no longer depend on `window.Shopify.currency.active` being set. Pass the variant's `price` object where you used to pass `price.amount`:
  
  ```ts
  // before
  price: variant.price.amount,
  // after
  price: variant.price,
  ```
  
  This is a breaking type change for anyone publishing `product_viewed` with a string `price`. `price` is the generated `MoneyV2` type, so `currencyCode` is the Storefront API `CurrencyCode` union rather than any string. Import `MoneyV2` or `CurrencyCode` from `@shopify/hydrogen/storefront-api-types` when you type a payload by hand.
- f03a6f8: Forward UCP `/buy/{items}` permalinks to the configured Shopify store from `handleShopifyRoutes`, alongside the existing `/cart/{items}` handoff. The forward keeps the path and query untouched and uses the UCP redirect-resolution shape (303 with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`). In-app navigation to a buy permalink through `Shopify.routes.navigate` becomes a document navigation so the forward can run.
- 5afc3b1: Add `CartStore.refresh()` and React/Vue `useCartActions()` APIs for reconciling the current cart after an out-of-band mutation. Refreshes use the configured cart transport, wait for active optimistic mutations, update custom cart fragment fields, and report progress and failures through cart state. When the store has no cart yet, refresh loads one so a cart created server-side (e.g. via `cartCreate`) is picked up.
- 0c5888b: Return the standard pathname and the standard and custom route templates from `Shopify.routes.match()`.
- 769cbb8: Synchronize cart buyer identity with Customer Account sessions. Pass `customerSession` to `createCartServerHandlers` to create new carts with the current customer's buyer identity when the session has a usable access token or successfully refreshed access token, and mark checkout URLs in authenticated cart reads with `logged_in=true`. Pass those cart handlers as `cartServerHandlers` to `createCustomerAccountServerHandlers` to keep existing carts in step: authorization and refresh attach the customer to the browser cart, a definitive refresh rejection and logout detach it. Sync is best-effort and never blocks the route's redirect; a failed detach during logout or definitive refresh rejection expires the cart cookie instead.
- cbef4bc: Require an asynchronous `setup()` callback for `consent.mode: "custom-banner"` to connect third-party consent providers. Setup must synchronize the provider's consent through `window.Shopify.customerPrivacy` before resolving. Hydrogen buffers destination events until then, replays them when analytics consent is allowed, and discards them when denied. Setup failures keep delivery blocked.
  
  Migration from earlier previews: replace `consent={{mode: "custom-banner"}}` with `consent={{mode: "custom-banner", setup}}`. The callback is now required by TypeScript. JavaScript integrations without it log a warning during browser initialization and keep analytics delivery blocked.
- 75916f8: Return `null` synchronously from `handleShopifyRoutes()` when no Shopify route matches, allowing framework routing to continue without an unnecessary async hop. Matched routes continue to return a `Promise<Response>`.
- 05f1ae8: Emit `shopify:page:view` from `ShopifyScripts` on the initial page and SPA navigations, and synchronize the page template with PerfKit.
  
  Optionally load the standard events inspector in development builds.
- e37a425: Add `configureLogging` / `HydrogenLogger` logging contract.
  
  Default console log prefixes are standardized to `[hydrogen:<level>:<scope>]` via a central logging module; ad-hoc `console.*` call sites are migrated to scoped loggers. Apps can configure a `HydrogenLogger`-compatible sink once with `configureLogging({logger, level})`; the logger receives `(message, context?)` for `trace`, `debug`, `info`, `warn`, `error`, and `fatal`. The built-in console sink remains the default, and serialized inline-script import chains continue to write to the console because they run outside the app bundle. `no-console` lint now enforces the policy across `packages/hydrogen/src`.
- b5e3264: Add `localHttps()` under `@shopify/hydrogen/vite` for portable local HTTPS development with Customer Account API flows. Frameworks that terminate HTTPS outside Vite can use `localHttps(...).api.getDevServerConfig()`.
  
  Certificates can be provisioned by the plugin (after confirmation on `vite dev`), the `provisionLocalHttps()` helper, or the `hydrogen certs install` CLI command. Each path downloads a pinned, checksum-verified mkcert release for macOS, Linux, or Windows, installs the local certificate authority, and generates the certificate files. The plugin skips automatic provisioning in CI environments; the explicit paths remain available there. The paired `hydrogen certs uninstall` command removes Hydrogen's files and can remove the shared mkcert CA when passed `--remove-ca`.
  
  When a local HTTPS server starts outside CI, the plugin uses Shopify CLI to link an unlinked project and push the callback, portless JavaScript origin, and logout URLs to the Customer Account API configuration. Shopify CLI must include `@shopify/cli-hydrogen` 13.0.4 or later. CI, missing CLI support, cancelled linking, and push failures fall back to printing the values for manual configuration without stopping the development server.
  
  Framework templates and examples expose local HTTPS through the `dev:https` package script, which the Vite configuration detects through `npm_lifecycle_event`.
- 4e5b4a2: Fix `formatMoney().amount` dropping the minus sign for negative amounts, so `-19.99` no longer renders as `19.99`.
- 5824ade: Add standard route templates for cart, search, policy, and collection-listing pages so custom storefront routes can be matched, resolved, and redirected consistently.
  
  Predictive search query suggestions now honor the configured `search` route.
- a9c4cc5: Add `register("attributeValue", { key, value })` to `ProductFormRegister` for attaching line-item attributes (engraving text, gift messages, custom options) through the form-based add-to-cart path. Both client-side (`getAddPayload`) and server-side (`parseAddIntent`) now extract `attributes.*` entries from FormData. Exports two new types: `ProductAttributeValueProps` and `ProductAttributeDefaultValueProps`.
- 3eddd29: **Breaking:** Remove the top-level `analytics.subscribe()` method. Register event consumers with `analytics.addDestination()` and use the `subscribe` function provided to its setup callback. All event consumers now receive consent-gated delivery and buffered replay.
  
  Register each destination once during browser app initialization, after ShopifyScripts has created the bus.
  
  ```ts
  analytics.addDestination({
    name: "my-destination",
    setup({ subscribe }) {
      subscribe("page_viewed", (payload, { getTrackingValues }) => {
        // Send the event to your destination.
      });
    },
  });
  ```
  
  New destinations receive retained history when analytics consent allows, including events published while consent was already allowed. The buffer holds up to 500 events and is cleared when analytics consent is explicitly denied. Consumers migrating from the live-only API should account for this replay.
  
  The function returned by `addDestination()` removes the destination; each setup subscription also returns an unsubscribe function. Removing and re-adding a destination, even with the same name, replays retained history again and can duplicate deliveries. Keep registration outside component mount/unmount cycles.
  
  Also remove `analytics.destroy()`. Hydrogen owns the shared bus for the page's lifetime. Use the cleanup function returned by `addDestination()` when intentionally removing a destination.
- 43c0ee8: `hydrogen setup` now works without a `package.json`. When run in a directory with no project, it prompts to either scaffold the React Router template from the `dist-preview` branch or install AI coding skills only. Existing behavior (install Hydrogen + sync skills) is preserved when a `package.json` is present.
- fb35e5d: Add `hydrogen skills check`, which exits non-zero when the project's synced skills do not match the installed `@shopify/hydrogen`, or were never synced. It prints the summary `skills sync` would act on and writes nothing. The default `--mode=error` gates CI; `--mode=warn` prints the same message and exits zero for dev scripts.
- c06735e: Add `hydrogen skills sync` to keep packaged agent skills aligned with the installed `@shopify/hydrogen` version. Skills are always written to both `.claude/skills` and `.agents/skills`, covering Claude Code, Codex, Cursor, and OpenCode without configuration. Each copied `SKILL.md` records the package version and a content hash under frontmatter `metadata`. Rerunning the command after an upgrade overwrites unmodified skills, adds new ones, removes skills the package no longer ships, and leaves locally modified skills alone unless `--force` is passed. If you edited a skill the package no longer ships, you are asked before it is removed; without a terminal (for example in CI) it is kept and a warning is printed. `hydrogen setup` runs the same sync after installing the package and accepts the same `--force`, so rerunning it over previously synced skills now updates them instead of failing. Preview templates ship their skills with the same metadata, so `skills sync` works on deployed templates too.
  
  Projects that ran `hydrogen setup` before this version have skills without the metadata block. Run `npx @shopify/hydrogen skills sync --force` once to adopt them; later syncs then manage them normally. Skills from those earlier copies whose names are no longer shipped are not recognised and should be deleted by hand.
- fe72d05: Storefront API stale-while-revalidate refreshes are no longer cancelled when the request or caller aborts, and are bounded by `defaultTimeoutInMs` instead (30 seconds when it is `0`). Custom `createFetchWithCache` runners can call `run({ background: true })` to use the new `backgroundSignal` cache option, and runners that call `run()` keep working.
  
  The `hydrogen-storefront-client` and `hydrogen-customer-account` skills now note that the Next.js edge sandbox lacks `AbortSignal.any`, so edge routes and middleware that call those clients need a polyfill. The `hydrogen-cart-ui` skill notes that Safari 16.0 through 17.3 lacks it too, so the browser cart store needs the polyfill there.
- 6d03781: Add an optional `storefrontId` to `createStorefrontClient` so direct and proxied Storefront API requests include the trusted `Shopify-Storefront-Id` header for cart analytics attribution.
- 1c5de10: Proxy caller-authenticated UCP MCP requests from `/api/ucp/mcp` to the configured Shopify store.

### Patch Changes

- dcbf46a: `hydrogen setup` now installs `@shopify/hydrogen` from the `latest` dist-tag instead of `preview`, and the `hydrogen-setup` skill asks for `@shopify/hydrogen` 2026.10.0 or later instead of the `preview` tag. If you synced skills from a preview release, run `npx @shopify/hydrogen skills sync` after upgrading to pick up the updated skill.
- a9bf729: **Breaking:** Use version `2026-10` of the Storefront API and Customer Account API, up from `2026-04`. Changes from both the [2026-07](https://shopify.dev/changelog/release-notes/2026-07) and [2026-10](https://shopify.dev/changelog/release-notes/2026-10) releases apply. The ones most likely to affect your code:
  
  - Customer Account API: `CustomerAddress.territoryCode` and `CustomerAddressInput.territoryCode` are deprecated in favor of `countryCode`, which takes an upper-case, two-letter `CountryCode` such as `US` (not `USA` or `840`). The API still accepts `territoryCode`, but it no longer appears in Hydrogen's generated `CustomerAddressInput` type because the Customer Account schema omits deprecated input fields, so typed address mutations must send `countryCode`. An unknown `countryCode` fails the whole request with a GraphQL error before the mutation runs.
  - Customer Account API: `Order.shippingTitle` is removed. `Order.shippingLine` still has a `title`.
  - Customer Account API: `Customer.lastIncompleteCheckout` and the `Checkout` types are removed.
  - Storefront API: the replacements for the deprecated `Cart.discountAllocations` and `CartDiscountAllocation.discountApplication` are now available: `Cart.discountApplications`, `CartDeliveryGroup.discountAllocations`, `CartDiscountAllocation.sourceDiscountApplication`, and a `lineLevelOnly` argument on cart line `discountAllocations`. `lineLevelOnly` defaults to `true`, so existing queries are unaffected; pass `false` to include order-level discounts.
  - Storefront API: `ShopPayPaymentRequestSession.paymentRequest` is deprecated and can now be `null`. The `paymentRequest` argument of the `shopPayPaymentRequestSessionCreate` mutation is deprecated too, and is now optional (`MutationShopPayPaymentRequestSessionCreateArgs.paymentRequest` is `InputMaybe<ShopPayPaymentRequestInput>`).
  - `hydrogen gql check --fail-on-warn` fails when a query selects a deprecated field, and Hydrogen's schemas now mark more fields as deprecated, including `CustomerAddress.territoryCode`, `CustomerPhoneNumber.marketingState`, and the Shop Pay payment request `deliveryMethods`.
- fc18689: Fix editor autocomplete on `createStorefrontClient`: the `type` discriminant now suggests all client types and `config` completions narrow to the selected type, instead of resolving against the first overload only.
- 5a02ecb: Storefront Agent requests now route through the generic `/__shopify/*` Shopify API proxy. Unprefixed `/agent/buyer-claims` and `/agent/handoff` requests are no longer intercepted and fall through to app routing, where they may return a 404 or catch-all HTML response.
- 81747de: Source private Storefront API buyer IP exclusively from `requestContext`. Remove `buyerIp` from private client config and require a buyer-bearing context created with `createShopifyRequestContext({buyerIp})`.
- 8e84ade: Stop manually forwarding analytics events to PerfKit's SPA navigation methods. PerfKit will consume the standard `shopify:page:view` event directly.
- 02b2df2: Enable Shopify runtime modules initialized by `ShopifyScripts` to send same-origin API requests through `handleShopifyRoutes`, forwarding them to the Shopify's backend while filtering hop-by-hop request headers.
- d3b8639: Redirect cart form submissions to `/` when the same-origin `Referer` path starts with `//`, instead of returning a path that resolves to another host.
- 009d77f: The built-in cart queries now select `Cart.updatedAt`, so cart analytics deduplication works without a custom `CartFragment`.
- 55ba5b9: The cart route now keeps `merchandiseId` on line updates, so `{ id, merchandiseId, quantity }` swaps an existing line to another variant, as the Storefront API allows. `CartLineUpdateInput` has the new optional `merchandiseId` field, and the store shows the swapped variant once Shopify responds, without keeping fields from the old variant. When Shopify returns the line under a new line ID while other changes are in flight, the swapped line appears after the cart refresh that follows them.
- 46be6e2: Add the `hydrogen-cart-metafields` skill: a behavioral guide for reading and writing cart metafields (custom cart data such as delivery instructions) through a custom `CartFragment`, an app-owned mutation route, and `useCartActions().refresh()`.
- 55ba5b9: A settled cart mutation now replaces every non-line field its response returns, including discount codes and fields a custom `CartFragment` selects, such as `appliedGiftCards` or `buyerIdentity`. Before, the store only took the id, checkout URL, totals and cost, so other fields stayed stale and a cart created by the first add had none of them until a refresh.
- 55ba5b9: The cart route now rejects a JSON body that combines `lines`, `discountCodes`, `attributes` or `note` with an `invalid_cart_request` error, instead of running one of them and silently dropping the rest. Send one kind of change per request, for example one `Shopify.actions.updateCart` call per kind; the store rolls back the projections of a rejected call.
- d37b900: Replace cart optimistic update internals with keyed transaction and error projections, including reliable cancellation, request settlement, pending state updates, accurate partial-connection quantities, and coalesced authoritative reconciliation after overlapping mutations. Add `CartState.revalidating`, `CartState.pending.cost`, and default cart line identity fields for selling plans and attributes so totals, analytics, and optimistic add reconciliation remain accurate while cost-affecting mutations settle.
- 55ba5b9: The `hydrogen-cart-ui` skill now lists the Standard Actions runtime as a prerequisite and explains how to change the cart from code with `Shopify.actions.updateCart`.
- e1e80c2: Reset `before` and `after` pagination cursors when collection filters or sorting change.
- 0fc3dda: Prevent the Shopify API proxy from forwarding Cloudflare's client IP header to Shopify.
- c15c91f: Apply private, no-store cache directives to any response containing `Set-Cookie`, including application-owned cookies, instead of checking specific Shopify cookie names. Remove conflicting CDN cache directives from these responses.
- 8aba49b: Clarify collection filter guidance and examples for price ranges.
- 66a34c0: Allowlist the Frontend Event Collector ingress path (`/.well-known/shopify/fec/produce`) in the well-known proxy. This forwards the first-party path to the Online Store origin so WebMCP analytics reach the collector on headless storefronts, matching how Online Store storefronts route it through the myshopify.com edge.
- a95fc6f: Finalize responses returned by `handleShopifyRoutes` and `handleShopifyRedirects` with the storefront headers required by Hydrogen, including the `powered-by` response identity. Framework integrations can now return these responses directly without applying storefront headers again.
- 99ff202: Render the Shop Pay button locally instead of loading Shopify's hosted shop-js web component. `createShopPayButton` now creates a self-contained `<hydrogen-shop-pay-button>` with protected shadow-root styles; add `renderShopPayButton` for server HTML, `defineShopPayButton` for custom-element registration, and `getShopPayButtonUrl` for checkout URL construction. The button works before JavaScript runs, supports `accessibilityLabel`, accepts a `nonce` for the shadow-root stylesheet, preserves optional explicit channel attribution, and limits styling to `width` and `borderRadius`. Strict Content Security Policies must still allow inline style attributes for custom width and border radius values. Remove `loadShopJs`, `getShopPayButtonAttributes`, the React and Vue `loadScript` prop, and the dev-only click interception.
- 8af213c: Expose package metadata listing the Hydrogen classic CLI commands disabled for this package.
- 9d523ee: Declare all library GraphQL documents with `gql()` so the gql.tada plugin validates them, and add a `gql(document, fragments)` overload that composes additional fragments onto an already-declared document while preserving inferred types.
- b48d2d2: Use document navigation for Shopify checkout, cart permalink, and Customer Account handoff routes so Hydrogen can complete its server redirects.
- d849c53: Cart permalinks now hand off to the mock.shop demo store for every mock.shop host, not only `mock.shop` itself, so a storefront built against a per-store host such as `pets.mock.shop` behaves the same in mock mode. The `hydrogen-storefront-client` and `hydrogen-setup` skills now explain that mock.shop is a catalog of stores and how to pick one from https://mock.shop/llms.txt.
- 3bf3959: Fix `formatMoney().amount` keeping the space that separates the number from the currency symbol, so `19,99 €` in `fr-FR` yields `19,99` instead of `19,99 `. Right-to-left locales such as `he-IL` and `ar-EG` keep the marks that bind the minus sign to the digits and lose the trailing space and mark.
- 3bf3959: Fix `formatMoney([min, max], { withoutTrailingZeros: true })` rounding the maximum when only the minimum is a whole number, so `$10.00` to `$19.99` renders as `$10.00 – $19.99` instead of `$10 – $20`. Whole-number detection now looks only at the rendered minimum and maximum, so values in between no longer affect the output.
- cf85673: Reduce reordering when optimistic cart additions resolve, and include selected options and product handles in pending product form additions.
- c8d75a8: `makePredictiveSearchQueries()` and `createPredictiveSearchServerHandlers({ fragments })` now reject custom fragments that target a type whose name only starts with the expected one, such as `fragment PredictiveSearchProductFragment on ProductVariant`. These previously passed the local check and only failed once the Storefront API rejected the query.
- c8d75a8: Fix `createPredictiveSearchServerHandlers()` ignoring its configured `limit` when a request sends an empty, whitespace-only, or non-numeric `limit` query parameter. Previously `?limit=` searched with a limit of 1 and `?limit=abc` used Hydrogen's default of 5.
- c8d75a8: Fix React `usePredictiveSearchActions()` returning `search` and `clear` functions that silently stopped working after a `PredictiveSearchProvider` prop change recreated the store. The actions now keep a stable identity and always target the provider's current store, matching the Vue bindings. Handlers returned by `usePredictiveSearchForm()`'s `register` and `formProps` also keep searching the current store when captured before a provider prop change.
- 50b846f: Update the collection browser skill with currency-aware price inputs that use narrow currency symbols and accessible currency labels, and submit price inputs on change with a 350 ms debounce instead of on blur. Filter controls stay mounted and enabled while results load, checked and selected values bind to browse state instead of remounting on filter state, and native keyboard behavior is kept.
- a4f48b9: Fix product form store losing its cart subscription after React StrictMode effect replay in development. The store now exposes a `connect()` method that re-subscribes to the cart store, and `ProductProvider` calls it on every effect mount so the subscription survives StrictMode's mount → cleanup → remount cycle.
- a6be4b6: Rename local HTTPS development scripts from `https:dev` to `dev:https` and rely on the Vite plugin to provision certificates automatically.
- 01d1dc6: Prevent superseded cart mutations from producing unhandled `AbortError` console errors.
- db3efd5: Remove unused header passed to SFAPI.
- b7f2dfd: Log Storefront API errors from the URL redirect lookup in `handleShopifyRedirects`, such as `THROTTLED`, through the Hydrogen logger, as network failures already are. Before, these errors were dropped silently and the request fell through to the 404 as if no redirect existed.
- d3b8639: Redirect `return_to` and `redirect` query params in `handleShopifyRedirects` to the normalized same-origin path instead of the raw value, so values like `https:other.example/p` or paths that normalize to `//other.example` no longer send shoppers to another host. Values without a leading `/` or a scheme are now ignored.
- 0154e56: `handleShopifyRedirects` now accepts any Storefront client instead of requiring a private one. The redirect lookup only queries `urlRedirects`, which needs no token, so public — including tokenless — clients work. A token-backed client is still recommended for real stores.
- 0847f9b: Reject JSONP `callback` requests before forwarding them through any Shopify proxy.
- 9f490a7: **Breaking:** Remove the unused `EventPayloads` type export. To type a payload for any supported analytics event, use `AnalyticsEventMap[AnalyticsEventName]`. For a single event, use `PayloadFor<"product_viewed">`.
- c15c91f: Stop creating and refreshing the deprecated JavaScript-visible `_shopify_y` and `_shopify_s` cookies from `ShopifyScripts`. Shopify's consent API and Storefront API manage visitor tracking state through the backend cookies.
  
  Forward incoming cookies unchanged so Shopify can resolve tracking state and migrate legacy identifiers. Stop converting legacy cookies into tracking headers or inferring tracking state from the presence of specific analytics cookies. The SFAPI proxy continues forwarding explicit token headers directly from the incoming request, without storing tokens in the request context.
  
  Expire existing legacy cookies on successful HTTP responses to consent-management requests, after forwarding them upstream. Cleanup covers host-only and parent-domain cookies, including after consent denial or revocation.
- f9ff975: **Breaking:** Remove the `locations`, `path`, and `extensions` fields from `StorefrontApiError` and its `toJSON()` output. `createStorefrontClient` never populated them. `StorefrontApiError` is only thrown for HTTP, network, timeout, and response-parsing failures. GraphQL errors, including `THROTTLED`, are returned in `result.errors`, so read `extensions.code` there:
  
  ```ts
  const result = await storefront.graphql(QUERY);
  if (result.errors?.some((error) => error.extensions?.code === "THROTTLED")) {
    // retry
  }
  ```
- c15c91f: Visitor tokens are now read through Shopify's consent API instead of the `Server-Timing` header.
- d3b8639: Reject Customer Account redirect targets whose normalized path starts with `//`, which resolved to another host. This covers `return_to` on the login, refresh, and logout handlers, `prepareLoginUrl({returnTo})`, and the `defaultPostLoginRedirectPathname` and `loginFailedRedirectPath` options. Same-origin paths and absolute URLs still work. Values without a leading `/` or a scheme, such as `account/orders`, now fall back to the default redirect.
- bfc1a6a: Preserve the incoming `Sec-GPC` header on Storefront API requests and Shopify storefront proxies, independently of consent cookies.
- b4b49f4: The skills now describe where Shopify analytics reads the event currency. Product events take it from the event price's `currencyCode` and fall back to `window.Shopify.currency.active`, which `ShopifyScripts` `i18n.currency` sets. Page, collection, and search views take only the global. When it is unset, Shopify analytics sends them without a currency.
- dc0bef3: Remove incorrect skill guidance about `StorefrontApiError` carrying GraphQL error details, and clarify that analytics `customData` isn't added to published events.
- 1500b70: Update the Next.js markets skill to explain how `proxy.ts` forwards Hydrogen request context to Server Components.
- 9f8a7c5: Fix malformed URLs when a locale path prefix has surrounding whitespace.
  
  Before: a prefix like `" /fr-ca/ "` leaked into resolved paths, producing `/ /fr-ca/ /products`.
  After: the prefix normalizes to `/fr-ca`, producing `/fr-ca/products`.
  
  Also removes internal dead code; no public API changes.
- 111b0ea: Fix `@shopify/hydrogen/ts-plugin` not loading in editors. tsserver resolves `compilerOptions.plugins` with TypeScript's legacy JS resolver, which ignores package `exports`, so the plugin was silently skipped and GraphQL hover docs and completions inside `gql()` documents were missing. The package now ships a `ts-plugin/package.json` that the legacy resolver can find. Type errors for invalid fields were unaffected since those come from `gql()` types, not the plugin.
- dd40f3d: Serve Shopify's managed UCP business profile from headless storefront origins through `handleShopifyRoutes`.
- 6d58203: **Breaking:** Remove the standalone `CartProvider`, `useCart`, `useCartActions`, and `useCartForm` exports from `@shopify/hydrogen/react`. They dropped custom `CartFragment` types. Use the typed versions from `createCartComponents()` instead:
  
  ```ts
  import { createCartComponents } from "@shopify/hydrogen/react";
  
  import type { cartHandlers } from "./cart-handlers";
  
  export const { CartProvider, useCart, useCartActions, useCartForm } =
    createCartComponents<typeof cartHandlers>();
  ```
  
  `useCartAnalytics` is still exported.
- cebd16d: **Breaking:** Remove the standalone `useCartActions` export from `@shopify/hydrogen/vue`, matching the React entry after #4056. It dropped custom `CartFragment` types. Use the typed version from `createCartComponents()` instead:
  
  ```ts
  import { createCartComponents } from "@shopify/hydrogen/vue";
  
  import type { cartHandlers } from "./cart-handlers";
  
  export const { CartProvider, useCart, useCartActions, useCartForm } =
    createCartComponents<typeof cartHandlers>();
  ```
  
  `useCartAnalytics` is still exported.
- daca404: Correct the `hydrogen-variant-form` skill's guidance for same-product option links. The skill said a hydrated click could run the registered handler and the link's own navigation together, and that the second navigation was a harmless no-op. It is not: the link's navigation refetches the loader that a resolved selection skipped, and a modifier click (new tab) also changes the current page. The skill and its React and Next.js references now run the registered handler only for a plain click and cancel the link's own navigation, so the provider's `onSelect` performs the only navigation. The skill also now requires focus to stay on the activated value across a combined-listing switch, and the React and Next.js references show how each framework keeps it.
- dfb3e95: Update the `hydrogen-variant-form` skill so that progressive option links make one client navigation after hydration. Option links keep a real `href` for no-JS shoppers. A guarded click handler calls the registered handler, and the provider `onSelect` is the only navigation. Modifier-key and new-tab clicks stay native. The link `href` and `onSelect` use the same current-query base. The skill now shows the React Router, Next.js (`onNavigate`), and Nuxt (`NuxtLink` `custom`) patterns, and the same guarded-anchor pattern for SolidStart and SvelteKit apps that use the core store directly. The `hydrogen-setup` product detail page step now follows the same guidance.
- 7762af6: Vue `useCollectionForm().formProps()` now passes a `SubmitEvent` to `beforeSubmit` and `afterSubmit`, matching the React binding. You can read `e.submitter` without casting. Existing callbacks typed as `(e: Event) => void` still work.
  
  `CollectionActions` is now also exported from `@shopify/hydrogen` for custom framework bindings. The React and Vue entries still export the same type.
- 14fd56a: Vue `useCartForm().formProps()` and `useProductForm().formProps()` now pass a `SubmitEvent` to `beforeSubmit` and `afterSubmit`, matching the React bindings. You can read `e.submitter` without casting. Existing callbacks typed as `(e: Event) => void` still work.
  
  `CartActions` and `PredictiveSearchActions` are now also exported from `@shopify/hydrogen` for custom framework bindings. The React and Vue entries still export the same types.
- 31125f8: Fix the Vue `ShopifyScripts` component to match core and the React binding: the `routes` prop is now optional at runtime (previously Vue logged a missing-prop warning when it was omitted) and is included in the exported `ShopifyScriptsProps` type.
- c5293e9: Fix the Vue `ShopifyScripts` component to declare and forward all core script options, including `shopifyAnalytics`, and align Inbox runtime prop validation with its boolean API.
- 31125f8: Add a `useCartAnalytics()` composable to the Vue binding (`@shopify/hydrogen/vue`), mirroring the React binding's hook. Call it in a component inside `CartProvider` to subscribe the cart store to analytics tracking on mount and unsubscribe on dispose.
- 251c428: Update WebMCP CDN script URL to `shopifycloud/storefront/webmcp/webmcp.js`.
- 53af176: Proxy allowlisted Shopify well-known resources through `handleShopifyRoutes`.

## 2026.10.0-preview.5

### Minor Changes

- 1891913: `ProductPayload.price` is now `{ amount, currencyCode }`, the Storefront API `MoneyV2` shape, instead of a bare amount string. The hosted Shopify analytics script reads `currencyCode` as the event's currency, so `product_viewed` events no longer depend on `window.Shopify.currency.active` being set. Pass the variant's `price` object where you used to pass `price.amount`:
  
  ```ts
  // before
  price: variant.price.amount,
  // after
  price: variant.price,
  ```
  
  This is a breaking type change for anyone publishing `product_viewed` with a string `price`. `price` is the generated `MoneyV2` type, so `currencyCode` is the Storefront API `CurrencyCode` union rather than any string. Import `MoneyV2` or `CurrencyCode` from `@shopify/hydrogen/storefront-api-types` when you type a payload by hand.
- 94159a8: Storefront API stale-while-revalidate refreshes are no longer cancelled when the request or caller aborts, and are bounded by `defaultTimeoutInMs` instead (30 seconds when it is `0`). Custom `createFetchWithCache` runners can call `run({ background: true })` to use the new `backgroundSignal` cache option, and runners that call `run()` keep working.
  
  The `hydrogen-storefront-client` and `hydrogen-customer-account` skills now note that the Next.js edge sandbox lacks `AbortSignal.any`, so edge routes and middleware that call those clients need a polyfill. The `hydrogen-cart-ui` skill notes that Safari 16.0 through 17.3 lacks it too, so the browser cart store needs the polyfill there.

### Patch Changes

- 7094944: The cart route now keeps `merchandiseId` on line updates, so `{ id, merchandiseId, quantity }` swaps an existing line to another variant, as the Storefront API allows. `CartLineUpdateInput` has the new optional `merchandiseId` field, and the store shows the swapped variant once Shopify responds, without keeping fields from the old variant. When Shopify returns the line under a new line ID while other changes are in flight, the swapped line appears after the cart refresh that follows them.
- 7094944: A settled cart mutation now replaces every non-line field its response returns, including discount codes and fields a custom `CartFragment` selects, such as `appliedGiftCards` or `buyerIdentity`. Before, the store only took the id, checkout URL, totals and cost, so other fields stayed stale and a cart created by the first add had none of them until a refresh.
- 7094944: The cart route now rejects a JSON body that combines `lines`, `discountCodes`, `attributes` or `note` with an `invalid_cart_request` error, instead of running one of them and silently dropping the rest. Send one kind of change per request, for example one `Shopify.actions.updateCart` call per kind; the store rolls back the projections of a rejected call.
- 7094944: The `hydrogen-cart-ui` skill now lists the Standard Actions runtime as a prerequisite and explains how to change the cart from code with `Shopify.actions.updateCart`.
- e1cbafd: Fix `formatMoney().amount` keeping the space that separates the number from the currency symbol, so `19,99 €` in `fr-FR` yields `19,99` instead of `19,99 `. Right-to-left locales such as `he-IL` and `ar-EG` keep the marks that bind the minus sign to the digits and lose the trailing space and mark.
- e1cbafd: Fix `formatMoney([min, max], { withoutTrailingZeros: true })` rounding the maximum when only the minimum is a whole number, so `$10.00` to `$19.99` renders as `$10.00 – $19.99` instead of `$10 – $20`. Whole-number detection now looks only at the rendered minimum and maximum, so values in between no longer affect the output.
- 53c405f: Update the collection browser skill with currency-aware price inputs that use narrow currency symbols and accessible currency labels, and submit price inputs on change with a 350 ms debounce instead of on blur. Filter controls stay mounted and enabled while results load, checked and selected values bind to browse state instead of remounting on filter state, and native keyboard behavior is kept.
- 980f4a4: Log Storefront API errors from the URL redirect lookup in `handleShopifyRedirects`, such as `THROTTLED`, through the Hydrogen logger, as network failures already are. Before, these errors were dropped silently and the request fell through to the 404 as if no redirect existed.
- 8d2bfd1: The skills now describe where Shopify analytics reads the event currency. Product events take it from the event price's `currencyCode` and fall back to `window.Shopify.currency.active`, which `ShopifyScripts` `i18n.currency` sets. Page, collection, and search views take only the global. When it is unset, Shopify analytics sends them without a currency.
- c0f7dbd: Serve Shopify's managed UCP business profile from headless storefront origins through `handleShopifyRoutes`.
- bf16509: **Breaking:** Remove the standalone `useCartActions` export from `@shopify/hydrogen/vue`, matching the React entry after #4056. It dropped custom `CartFragment` types. Use the typed version from `createCartComponents()` instead:
  
  ```ts
  import { createCartComponents } from "@shopify/hydrogen/vue";
  
  import type { cartHandlers } from "./cart-handlers";
  
  export const { CartProvider, useCart, useCartActions, useCartForm } =
    createCartComponents<typeof cartHandlers>();
  ```
  
  `useCartAnalytics` is still exported.
- f43dace: Correct the `hydrogen-variant-form` skill's guidance for same-product option links. The skill said a hydrated click could run the registered handler and the link's own navigation together, and that the second navigation was a harmless no-op. It is not: the link's navigation refetches the loader that a resolved selection skipped, and a modifier click (new tab) also changes the current page. The skill and its React and Next.js references now run the registered handler only for a plain click and cancel the link's own navigation, so the provider's `onSelect` performs the only navigation. The skill also now requires focus to stay on the activated value across a combined-listing switch, and the React and Next.js references show how each framework keeps it.
- b826e25: Update the `hydrogen-variant-form` skill so that progressive option links make one client navigation after hydration. Option links keep a real `href` for no-JS shoppers. A guarded click handler calls the registered handler, and the provider `onSelect` is the only navigation. Modifier-key and new-tab clicks stay native. The link `href` and `onSelect` use the same current-query base. The skill now shows the React Router, Next.js (`onNavigate`), and Nuxt (`NuxtLink` `custom`) patterns, and the same guarded-anchor pattern for SolidStart and SvelteKit apps that use the core store directly. The `hydrogen-setup` product detail page step now follows the same guidance.

## 2026.10.0-preview.4

### Minor Changes

- b202925: Add `getTrackingValues()` to analytics destination callback context. Destinations can read current `uniqueToken` and `visitToken` values from Shopify's consent API without accessing its internal globals. Each read requests fallback generation with the tag `hydrogen:<destination name>`; token generation is provided by the consent API when supported. Unavailable values are returned as empty strings, and the getter returns empty strings whenever analytics tracking is not currently allowed, even if a destination retained it and calls it after consent was revoked.
  
  ```ts
  analytics.addDestination({
    name: "my-destination",
    setup({ subscribe }) {
      subscribe("page_viewed", (payload, { getTrackingValues }) => {
        const { uniqueToken, visitToken } = getTrackingValues();
        // Forward the event and tokens to your destination.
      });
    },
  });
  ```
- d81ff58: Forward UCP `/buy/{items}` permalinks to the configured Shopify store from `handleShopifyRoutes`, alongside the existing `/cart/{items}` handoff. The forward keeps the path and query untouched and uses the UCP redirect-resolution shape (303 with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`). In-app navigation to a buy permalink through `Shopify.routes.navigate` becomes a document navigation so the forward can run.
- d75a710: Require an asynchronous `setup()` callback for `consent.mode: "custom-banner"` to connect third-party consent providers. Setup must synchronize the provider's consent through `window.Shopify.customerPrivacy` before resolving. Hydrogen buffers destination events until then, replays them when analytics consent is allowed, and discards them when denied. Setup failures keep delivery blocked.
  
  Migration from earlier previews: replace `consent={{mode: "custom-banner"}}` with `consent={{mode: "custom-banner", setup}}`. The callback is now required by TypeScript. JavaScript integrations without it log a warning during browser initialization and keep analytics delivery blocked.
- e7df017: Fix `formatMoney().amount` dropping the minus sign for negative amounts, so `-19.99` no longer renders as `19.99`.
- 36902dd: **Breaking:** Remove the top-level `analytics.subscribe()` method. Register event consumers with `analytics.addDestination()` and use the `subscribe` function provided to its setup callback. All event consumers now receive consent-gated delivery and buffered replay.
  
  Register each destination once during browser app initialization, after ShopifyScripts has created the bus.
  
  ```ts
  analytics.addDestination({
    name: "my-destination",
    setup({ subscribe }) {
      subscribe("page_viewed", (payload, { getTrackingValues }) => {
        // Send the event to your destination.
      });
    },
  });
  ```
  
  New destinations receive retained history when analytics consent allows, including events published while consent was already allowed. The buffer holds up to 500 events and is cleared when analytics consent is explicitly denied. Consumers migrating from the live-only API should account for this replay.
  
  The function returned by `addDestination()` removes the destination; each setup subscription also returns an unsubscribe function. Removing and re-adding a destination, even with the same name, replays retained history again and can duplicate deliveries. Keep registration outside component mount/unmount cycles.
  
  Also remove `analytics.destroy()`. Hydrogen owns the shared bus for the page's lifetime. Use the cleanup function returned by `addDestination()` when intentionally removing a destination.
- c40b38e: `hydrogen setup` now works without a `package.json`. When run in a directory with no project, it prompts to either scaffold the React Router template from the `dist-preview` branch or install AI coding skills only. Existing behavior (install Hydrogen + sync skills) is preserved when a `package.json` is present.

### Patch Changes

- 928cd61: **Breaking:** Use version `2026-10` of the Storefront API and Customer Account API, up from `2026-04`. Changes from both the [2026-07](https://shopify.dev/changelog/release-notes/2026-07) and [2026-10](https://shopify.dev/changelog/release-notes/2026-10) releases apply. The ones most likely to affect your code:
  
  - Customer Account API: `CustomerAddress.territoryCode` and `CustomerAddressInput.territoryCode` are deprecated in favor of `countryCode`, which takes an upper-case, two-letter `CountryCode` such as `US` (not `USA` or `840`). The API still accepts `territoryCode`, but it no longer appears in Hydrogen's generated `CustomerAddressInput` type because the Customer Account schema omits deprecated input fields, so typed address mutations must send `countryCode`. An unknown `countryCode` fails the whole request with a GraphQL error before the mutation runs.
  - Customer Account API: `Order.shippingTitle` is removed. `Order.shippingLine` still has a `title`.
  - Customer Account API: `Customer.lastIncompleteCheckout` and the `Checkout` types are removed.
  - Storefront API: the replacements for the deprecated `Cart.discountAllocations` and `CartDiscountAllocation.discountApplication` are now available: `Cart.discountApplications`, `CartDeliveryGroup.discountAllocations`, `CartDiscountAllocation.sourceDiscountApplication`, and a `lineLevelOnly` argument on cart line `discountAllocations`. `lineLevelOnly` defaults to `true`, so existing queries are unaffected; pass `false` to include order-level discounts.
  - Storefront API: `ShopPayPaymentRequestSession.paymentRequest` is deprecated and can now be `null`. The `paymentRequest` argument of the `shopPayPaymentRequestSessionCreate` mutation is deprecated too, and is now optional (`MutationShopPayPaymentRequestSessionCreateArgs.paymentRequest` is `InputMaybe<ShopPayPaymentRequestInput>`).
  - `hydrogen gql check --fail-on-warn` fails when a query selects a deprecated field, and Hydrogen's schemas now mark more fields as deprecated, including `CustomerAddress.territoryCode`, `CustomerPhoneNumber.marketingState`, and the Shop Pay payment request `deliveryMethods`.
- f047611: Redirect cart form submissions to `/` when the same-origin `Referer` path starts with `//`, instead of returning a path that resolves to another host.
- e695643: The built-in cart queries now select `Cart.updatedAt`, so cart analytics deduplication works without a custom `CartFragment`.
- b202925: Apply private, no-store cache directives to any response containing `Set-Cookie`, including application-owned cookies, instead of checking specific Shopify cookie names. Remove conflicting CDN cache directives from these responses.
- ecefec2: `makePredictiveSearchQueries()` and `createPredictiveSearchServerHandlers({ fragments })` now reject custom fragments that target a type whose name only starts with the expected one, such as `fragment PredictiveSearchProductFragment on ProductVariant`. These previously passed the local check and only failed once the Storefront API rejected the query.
- ecefec2: Fix `createPredictiveSearchServerHandlers()` ignoring its configured `limit` when a request sends an empty, whitespace-only, or non-numeric `limit` query parameter. Previously `?limit=` searched with a limit of 1 and `?limit=abc` used Hydrogen's default of 5.
- ecefec2: Fix React `usePredictiveSearchActions()` returning `search` and `clear` functions that silently stopped working after a `PredictiveSearchProvider` prop change recreated the store. The actions now keep a stable identity and always target the provider's current store, matching the Vue bindings. Handlers returned by `usePredictiveSearchForm()`'s `register` and `formProps` also keep searching the current store when captured before a provider prop change.
- b2c7791: Fix product form store losing its cart subscription after React StrictMode effect replay in development. The store now exposes a `connect()` method that re-subscribes to the cart store, and `ProductProvider` calls it on every effect mount so the subscription survives StrictMode's mount → cleanup → remount cycle.
- f047611: Redirect `return_to` and `redirect` query params in `handleShopifyRedirects` to the normalized same-origin path instead of the raw value, so values like `https:other.example/p` or paths that normalize to `//other.example` no longer send shoppers to another host. Values without a leading `/` or a scheme are now ignored.
- f368205: Reject JSONP `callback` requests before forwarding them through any Shopify proxy.
- 56b37c7: **Breaking:** Remove the unused `EventPayloads` type export. To type a payload for any supported analytics event, use `AnalyticsEventMap[AnalyticsEventName]`. For a single event, use `PayloadFor<"product_viewed">`.
- b202925: Stop creating and refreshing the deprecated JavaScript-visible `_shopify_y` and `_shopify_s` cookies from `ShopifyScripts`. Shopify's consent API and Storefront API manage visitor tracking state through the backend cookies.
  
  Forward incoming cookies unchanged so Shopify can resolve tracking state and migrate legacy identifiers. Stop converting legacy cookies into tracking headers or inferring tracking state from the presence of specific analytics cookies. The SFAPI proxy continues forwarding explicit token headers directly from the incoming request, without storing tokens in the request context.
  
  Expire existing legacy cookies on successful HTTP responses to consent-management requests, after forwarding them upstream. Cleanup covers host-only and parent-domain cookies, including after consent denial or revocation.
- dd4a24c: **Breaking:** Remove the `locations`, `path`, and `extensions` fields from `StorefrontApiError` and its `toJSON()` output. `createStorefrontClient` never populated them. `StorefrontApiError` is only thrown for HTTP, network, timeout, and response-parsing failures. GraphQL errors, including `THROTTLED`, are returned in `result.errors`, so read `extensions.code` there:
  
  ```ts
  const result = await storefront.graphql(QUERY);
  if (result.errors?.some((error) => error.extensions?.code === "THROTTLED")) {
    // retry
  }
  ```
- b202925: Visitor tokens are now read through Shopify's consent API instead of the `Server-Timing` header.
- f047611: Reject Customer Account redirect targets whose normalized path starts with `//`, which resolved to another host. This covers `return_to` on the login, refresh, and logout handlers, `prepareLoginUrl({returnTo})`, and the `defaultPostLoginRedirectPathname` and `loginFailedRedirectPath` options. Same-origin paths and absolute URLs still work. Values without a leading `/` or a scheme, such as `account/orders`, now fall back to the default redirect.
- e02d5be: Preserve the incoming `Sec-GPC` header on Storefront API requests and Shopify storefront proxies, independently of consent cookies.
- e48c0c3: Remove incorrect skill guidance about `StorefrontApiError` carrying GraphQL error details, and clarify that analytics `customData` isn't added to published events.
- 38b8576: Fix `@shopify/hydrogen/ts-plugin` not loading in editors. tsserver resolves `compilerOptions.plugins` with TypeScript's legacy JS resolver, which ignores package `exports`, so the plugin was silently skipped and GraphQL hover docs and completions inside `gql()` documents were missing. The package now ships a `ts-plugin/package.json` that the legacy resolver can find. Type errors for invalid fields were unaffected since those come from `gql()` types, not the plugin.
- 167a514: **Breaking:** Remove the standalone `CartProvider`, `useCart`, `useCartActions`, and `useCartForm` exports from `@shopify/hydrogen/react`. They dropped custom `CartFragment` types. Use the typed versions from `createCartComponents()` instead:
  
  ```ts
  import { createCartComponents } from "@shopify/hydrogen/react";
  
  import type { cartHandlers } from "./cart-handlers";
  
  export const { CartProvider, useCart, useCartActions, useCartForm } =
    createCartComponents<typeof cartHandlers>();
  ```
  
  `useCartAnalytics` is still exported.
- 33e3de7: Vue `useCollectionForm().formProps()` now passes a `SubmitEvent` to `beforeSubmit` and `afterSubmit`, matching the React binding. You can read `e.submitter` without casting. Existing callbacks typed as `(e: Event) => void` still work.
  
  `CollectionActions` is now also exported from `@shopify/hydrogen` for custom framework bindings. The React and Vue entries still export the same type.
- 4107db8: Vue `useCartForm().formProps()` and `useProductForm().formProps()` now pass a `SubmitEvent` to `beforeSubmit` and `afterSubmit`, matching the React bindings. You can read `e.submitter` without casting. Existing callbacks typed as `(e: Event) => void` still work.
  
  `CartActions` and `PredictiveSearchActions` are now also exported from `@shopify/hydrogen` for custom framework bindings. The React and Vue entries still export the same types.
- af36916: Update WebMCP CDN script URL to `shopifycloud/storefront/webmcp/webmcp.js`.

## 2026.10.0-preview.3

### Minor Changes

- 8827904: Add an `account` option to `getShopifyScriptTags()` and the React/Vue `ShopifyScripts` components. When enabled, Hydrogen loads the Shopify customer account web component (`https://cdn.shopify.com/storefront/web-components/account.js`) with the same nonce and `crossorigin` handling as the other Shopify runtime scripts. Render `<shopify-account>` where you want the account UI to appear. The script URL is also exported as `SHOPIFY_ACCOUNT_SCRIPT`.
- 96f9d2d: Add `register("attributeValue", { key, value })` to `ProductFormRegister` for attaching line-item attributes (engraving text, gift messages, custom options) through the form-based add-to-cart path. Both client-side (`getAddPayload`) and server-side (`parseAddIntent`) now extract `attributes.*` entries from FormData. Exports two new types: `ProductAttributeValueProps` and `ProductAttributeDefaultValueProps`.
- d92f398: Add `hydrogen skills check`, which exits non-zero when the project's synced skills do not match the installed `@shopify/hydrogen`, or were never synced. It prints the summary `skills sync` would act on and writes nothing. The default `--mode=error` gates CI; `--mode=warn` prints the same message and exits zero for dev scripts.
- 05e43e6: Add `hydrogen skills sync` to keep packaged agent skills aligned with the installed `@shopify/hydrogen` version. Skills are always written to both `.claude/skills` and `.agents/skills`, covering Claude Code, Codex, Cursor, and OpenCode without configuration. Each copied `SKILL.md` records the package version and a content hash under frontmatter `metadata`. Rerunning the command after an upgrade overwrites unmodified skills, adds new ones, removes skills the package no longer ships, and leaves locally modified skills alone unless `--force` is passed. If you edited a skill the package no longer ships, you are asked before it is removed; without a terminal (for example in CI) it is kept and a warning is printed. `hydrogen setup` runs the same sync after installing the package and accepts the same `--force`, so rerunning it over previously synced skills now updates them instead of failing. Preview templates ship their skills with the same metadata, so `skills sync` works on deployed templates too.
  
  Projects that ran `hydrogen setup` before this version have skills without the metadata block. Run `npx @shopify/hydrogen skills sync --force` once to adopt them; later syncs then manage them normally. Skills from those earlier copies whose names are no longer shipped are not recognised and should be deleted by hand.
- 54a1e7e: Proxy caller-authenticated UCP MCP requests from `/api/ucp/mcp` to the configured Shopify store.

### Patch Changes

- d8f8476: Add the `hydrogen-cart-metafields` skill: a behavioral guide for reading and writing cart metafields (custom cart data such as delivery instructions) through a custom `CartFragment`, an app-owned mutation route, and `useCartActions().refresh()`.
- a6e3a71: Cart permalinks now hand off to the mock.shop demo store for every mock.shop host, not only `mock.shop` itself, so a storefront built against a per-store host such as `pets.mock.shop` behaves the same in mock mode. The `hydrogen-storefront-client` and `hydrogen-setup` skills now explain that mock.shop is a catalog of stores and how to pick one from https://mock.shop/llms.txt.
- c35ee9d: Prevent superseded cart mutations from producing unhandled `AbortError` console errors.

## 2026.10.0-preview.2

### Minor Changes

- 78b94c5: Accept Liquid-style `?variant=<numeric id>` links on product pages.
  
  - `handleShopifyRoutes({routeTemplates})` now 302-redirects `?variant=` product URLs to the canonical option-params URL (`/products/x?variant=123` → `/products/x?Color=Red&Size=M`), resolving the variant through the Storefront API with `Cache.long()` when the client has a cache adapter, following combined-listing variants to their own product page, and stripping unknown or deleted variant ids. When both `variant` and option params are present, the variant wins.
  - `buildProductSelectionSearchParams({style?, selectedOptions, variant?, optionNames, base?})` builds selection link search params, scrubbing stale option and `variant` params while preserving unrelated ones. `style: "variant"` emits a shareable `?variant=<numeric id>` link, falling back to option params when no variant is resolved.
  - `getSelectedProductOptions` now treats the `variant` search param as reserved and never returns it as an option.
  - Registered route redirects can now set an explicit `status` restricted to `301 | 302 | 303 | 307 | 308`.
- 4767139: Add `CartStore.refresh()` and React/Vue `useCartActions()` APIs for reconciling the current cart after an out-of-band mutation. Refreshes use the configured cart transport, wait for active optimistic mutations, update custom cart fragment fields, and report progress and failures through cart state. When the store has no cart yet, refresh loads one so a cart created server-side (e.g. via `cartCreate`) is picked up.

### Patch Changes

- 1d2f7d9: Storefront Agent requests now route through the generic `/__shopify/*` Shopify API proxy. Unprefixed `/agent/buyer-claims` and `/agent/handoff` requests are no longer intercepted and fall through to app routing, where they may return a 404 or catch-all HTML response.
- 4ea228e: Reset `before` and `after` pagination cursors when collection filters or sorting change.
- 84f818e: Clarify collection filter guidance and examples for price ranges.
- 0289d74: Allowlist the Frontend Event Collector ingress path (`/.well-known/shopify/fec/produce`) in the well-known proxy. This forwards the first-party path to the Online Store origin so WebMCP analytics reach the collector on headless storefronts, matching how Online Store storefronts route it through the myshopify.com edge.
- 95ab890: Rename local HTTPS development scripts from `https:dev` to `dev:https` and rely on the Vite plugin to provision certificates automatically.

## 2026.10.0-preview.1

### Minor Changes

- c46f056: Return the standard pathname and the standard and custom route templates from `Shopify.routes.match()`.
- 2948455: Synchronize cart buyer identity with Customer Account sessions. Pass `customerSession` to `createCartServerHandlers` to create new carts with the current customer's buyer identity when the session has a usable access token or successfully refreshed access token, and mark checkout URLs in authenticated cart reads with `logged_in=true`. Pass those cart handlers as `cartServerHandlers` to `createCustomerAccountServerHandlers` to keep existing carts in step: authorization and refresh attach the customer to the browser cart, a definitive refresh rejection and logout detach it. Sync is best-effort and never blocks the route's redirect; a failed detach during logout or definitive refresh rejection expires the cart cookie instead.
- cc362b7: Return `null` synchronously from `handleShopifyRoutes()` when no Shopify route matches, allowing framework routing to continue without an unnecessary async hop. Matched routes continue to return a `Promise<Response>`.
- b70a016: Emit `shopify:page:view` from `ShopifyScripts` on the initial page and SPA navigations, and synchronize the page template with PerfKit.
  
  Optionally load the standard events inspector in development builds.
- 9771020: Add `configureLogging` / `HydrogenLogger` logging contract.
  
  Default console log prefixes are standardized to `[hydrogen:<level>:<scope>]` via a central logging module; ad-hoc `console.*` call sites are migrated to scoped loggers. Apps can configure a `HydrogenLogger`-compatible sink once with `configureLogging({logger, level})`; the logger receives `(message, context?)` for `trace`, `debug`, `info`, `warn`, `error`, and `fatal`. The built-in console sink remains the default, and serialized inline-script import chains continue to write to the console because they run outside the app bundle. `no-console` lint now enforces the policy across `packages/hydrogen/src`.
- cc67c25: Add `localHttps()` under `@shopify/hydrogen/vite` for portable local HTTPS development with Customer Account API flows. Frameworks that terminate HTTPS outside Vite can use `localHttps(...).api.getDevServerConfig()`.
- e21f9f4: Add standard route templates for cart, search, policy, and collection-listing pages so custom storefront routes can be matched, resolved, and redirected consistently.
  
  Predictive search query suggestions now honor the configured `search` route.
- 3a9b3de: Add an optional `storefrontId` to `createStorefrontClient` so direct and proxied Storefront API requests include the trusted `Shopify-Storefront-Id` header for cart analytics attribution.

### Patch Changes

- 45a9463: Fix editor autocomplete on `createStorefrontClient`: the `type` discriminant now suggests all client types and `config` completions narrow to the selected type, instead of resolving against the first overload only.
- 629abfa: Source private Storefront API buyer IP exclusively from `requestContext`. Remove `buyerIp` from private client config and require a buyer-bearing context created with `createShopifyRequestContext({buyerIp})`.
- 972b6df: Stop manually forwarding analytics events to PerfKit's SPA navigation methods. PerfKit will consume the standard `shopify:page:view` event directly.
- ec9ea1a: Enable Shopify runtime modules initialized by `ShopifyScripts` to send same-origin API requests through `handleShopifyRoutes`, forwarding them to the Shopify's backend while filtering hop-by-hop request headers.
- 94c4df5: Replace cart optimistic update internals with keyed transaction and error projections, including reliable cancellation, request settlement, pending state updates, accurate partial-connection quantities, and coalesced authoritative reconciliation after overlapping mutations. Add `CartState.revalidating`, `CartState.pending.cost`, and default cart line identity fields for selling plans and attributes so totals, analytics, and optimistic add reconciliation remain accurate while cost-affecting mutations settle.
- f5d1d8e: Prevent the Shopify API proxy from forwarding Cloudflare's client IP header to Shopify.
- b774b7c: Finalize responses returned by `handleShopifyRoutes` and `handleShopifyRedirects` with the storefront headers required by Hydrogen, including the `powered-by` response identity. Framework integrations can now return these responses directly without applying storefront headers again.
- 4b82db9: Render the Shop Pay button locally instead of loading Shopify's hosted shop-js web component. `createShopPayButton` now creates a self-contained `<hydrogen-shop-pay-button>` with protected shadow-root styles; add `renderShopPayButton` for server HTML, `defineShopPayButton` for custom-element registration, and `getShopPayButtonUrl` for checkout URL construction. The button works before JavaScript runs, supports `accessibilityLabel`, accepts a `nonce` for the shadow-root stylesheet, preserves optional explicit channel attribution, and limits styling to `width` and `borderRadius`. Strict Content Security Policies must still allow inline style attributes for custom width and border radius values. Remove `loadShopJs`, `getShopPayButtonAttributes`, the React and Vue `loadScript` prop, and the dev-only click interception.
- f216581: Expose package metadata listing the Hydrogen classic CLI commands disabled for this package.
- e959af3: Declare all library GraphQL documents with `gql()` so the gql.tada plugin validates them, and add a `gql(document, fragments)` overload that composes additional fragments onto an already-declared document while preserving inferred types.
- 401fc56: Use document navigation for Shopify checkout, cart permalink, and Customer Account handoff routes so Hydrogen can complete its server redirects.
- 50b7874: Reduce reordering when optimistic cart additions resolve, and include selected options and product handles in pending product form additions.
- d87f000: Remove unused header passed to SFAPI.
- c55c930: `handleShopifyRedirects` now accepts any Storefront client instead of requiring a private one. The redirect lookup only queries `urlRedirects`, which needs no token, so public — including tokenless — clients work. A token-backed client is still recommended for real stores.
- dcb87dd: Update the Next.js markets skill to explain how `proxy.ts` forwards Hydrogen request context to Server Components.
- bb16b24: Fix malformed URLs when a locale path prefix has surrounding whitespace.
  
  Before: a prefix like `" /fr-ca/ "` leaked into resolved paths, producing `/ /fr-ca/ /products`.
  After: the prefix normalizes to `/fr-ca`, producing `/fr-ca/products`.
  
  Also removes internal dead code; no public API changes.
- 08e935d: Fix the Vue `ShopifyScripts` component to match core and the React binding: the `routes` prop is now optional at runtime (previously Vue logged a missing-prop warning when it was omitted) and is included in the exported `ShopifyScriptsProps` type.
- 543b3bf: Fix the Vue `ShopifyScripts` component to declare and forward all core script options, including `shopifyAnalytics`, and align Inbox runtime prop validation with its boolean API.
- 08e935d: Add a `useCartAnalytics()` composable to the Vue binding (`@shopify/hydrogen/vue`), mirroring the React binding's hook. Call it in a component inside `CartProvider` to subscribe the cart store to analytics tracking on mount and unsubscribe on dispose.
- 146720a: Proxy allowlisted Shopify well-known resources through `handleShopifyRoutes`.

## 0.0.1

### Patch Changes

- 2bf291d: Prepare the package for dev-preview publishing under the Hydrogen package name.
  Includes the `npx @shopify/hydrogen setup` CLI flow.
