---
name: hydrogen-analytics
description: >
  Guide for adding or reviewing Hydrogen storefront analytics. Use when working
  with ShopifyScripts analytics, AnalyticsEvent, consent mode, page/product/
  collection/search/cart view events, cart update tracking, custom analytics
  destinations, or framework route-change analytics wiring.
---

# Storefront Analytics

Hydrogen's analytics bus owns the event API, event normalization, and consent-gated destination replay. ShopifyScripts owns Shopify consent setup and analytics CDN loading. App code owns when to publish route/view events and when to call cart delta tracking.

## Framework References

Before wiring route events, check whether this skill has a reference file for the app's framework in `references/`. If one exists, read it and use that framework's route-change and lifecycle primitives. If there is no matching reference, keep the core singleton below and adapt page-view, product-view, collection-view, search-view, and cart tracking to the app's own route lifecycle.

Prerequisite: analytics depends on the same-origin SFAPI proxy (see `hydrogen-request-handlers`) so the browser can observe tracking values from Storefront API responses. The proxy establishes the backend session cookies needed for analytics and checkout continuity; treat analytics as incomplete until it is wired. Key consent setup: Shopify Customer Privacy controls destination delivery in production. Register event consumers with `addDestination()`; live delivery and replay require analytics consent. Do not bypass Customer Privacy consent gating in production.

## Core Pattern

Render Shopify runtime scripts once from the app root/document head with the same resolved locale used by Storefront API requests (`requestContext.locale`, also `storefrontClient.locale`). Use `ShopifyScripts` from your framework binding if it exports one, or `getShopifyScriptTags()` / `renderShopifyScriptTags()` from core in other framework heads. Pass the `shop` object matching the `ShopifyScriptsShop` type, and `i18n` matching the `ShopifyScriptsI18n` type and serialize them into ShopifyScripts. — declare them as constants with type annotations to keep errors located close to the source of writing. The analytics bus is created by default; pass `analytics` only for optional bus configuration such as `customData`. `customData` isn't added to events you publish; destinations read it via `getConfig().customData`. Do not pass market `country` or `language` through analytics consent config.

Read one browser-lazy singleton from the Shopify global created by `ShopifyScripts`:

```ts
import {
  AnalyticsEvent,
  type StorefrontAnalytics,
  trackCartAnalytics,
} from "@shopify/hydrogen";

export { AnalyticsEvent };

let bus: StorefrontAnalytics | null = null;

export function getAnalytics(): StorefrontAnalytics | null {
  if (typeof window === "undefined") return null;
  bus ??= window.Shopify?.analytics ?? null;
  return bus;
}

export { trackCartAnalytics };
```

Read `shop` and `i18n` values on the server and pass them to `ShopifyScripts`. Do not read env APIs in browser modules.

In the ShopifyScripts `analytics` config, `channel` is optional and defaults to `"hydrogen"`. The `"hydrogen"` channel is the one that requires `storefrontId` — it is pulled from the ShopifyScripts `shop` config into analytics payloads. Headless storefronts pass `channel: "headless"` in the ShopifyScripts `analytics` config; the analytics payload then omits `storefrontId`, but `shop.storefrontId` itself is still required (pass `"0"` when the app has no storefront ID).

## Reopening the Shopify banner

For headless storefronts using `consent: { mode: "default-banner" }`, pass the public Storefront API token and both root domains when calling `window.privacyBanner.showBanner()` or `showPreferences()`. Loading `ShopifyScripts` does not supply these options to the banner. Pass `locale` and `country` when overriding the banner's market. Use a public token; never expose a private Storefront API token in browser code.

```ts
await window.privacyBanner?.showPreferences({
  storefrontAccessToken: publicStorefrontToken,
  checkoutRootDomain: "checkout.example.com",
  storefrontRootDomain: "example.com",
  locale: "fr",
  country: "ca",
});
```

The same options apply to `showBanner()`.

## Publish Events

Publish these from route/page boundaries:

- `PAGE_VIEWED` on each page transition.
- `PRODUCT_VIEWED` when product data is resolved on a product page.
- `COLLECTION_VIEWED` when collection data is resolved.
- `SEARCH_VIEWED` when a non-empty search term has results metadata.
- `CART_VIEWED` when the full cart page or cart drawer is viewed.
- Wire cart tracking once per cart store lifecycle with `trackCartAnalytics(cartStore)` — React apps use the `useCartAnalytics()` hook from `@shopify/hydrogen/react` and Vue apps use the `useCartAnalytics()` composable from `@shopify/hydrogen/vue`; both call it with the provider's cart store and clean up on unmount. The tracker subscribes to the cart store itself, skips pending/revalidating/note updates, publishes cart delta events on confirmed cart changes, and returns an unsubscribe function. Call it from a client-only effect (`useEffect` / `onMounted`), never at cart-store creation time — it throws when `window.Shopify.analytics` is missing (SSR). Do not manually publish cart delta events.

The bus defaults `shop` from the top-level `shop` config passed to ShopifyScripts; pass `shop` in an event payload only when intentionally overriding that configured value. Shopify analytics reads its content language from `window.Shopify.locale`. It reads the currency of product events from the event price's `currencyCode` and falls back to `window.Shopify.currency.active`, which `i18n.currency` sets. Page, collection, and search views take only the global. When it is unset, Shopify analytics sends them without a currency.

Required product analytics fields include Shopify Product GID, ProductVariant GID when available, title, price, vendor, quantity, and variant title.

## Product and Collection View Elements

Shopify's Standard Events need a `shopify:product:view` event wherever the storefront shows a product, and a `shopify:collection:view` event on each collection page. Hydrogen sends nothing on its own: place the elements yourself, or let `CollectionProvider` send the collection events. `ShopifyScripts` (or `initializeShopifyScripts()`) registers them in the browser.

- Product page: wrap the product content in `<ProductView product={product} context="page">` from `@shopify/hydrogen/react` or `@shopify/hydrogen/vue`. The product needs `id`, `title`, `handle`, and `selectedOrFirstAvailableVariant`. The event fires once when the component mounts, and again when `product.id` changes, so the component needs no React or Vue `key`. Variant changes do not fire it. In React, the event fires again each time an `<Activity>` shows the page. In Vue, it fires again each time `<KeepAlive>` shows the page.
- Product cards: wrap each card root with the context that matches the list: `"collection"`, `"search"`, or `"recommendation"`. Use `"dialog"` for quick views inside a `<dialog>`. Card events fire once, when half of the element is visible, and again when the card shows a different `product.id`.
- The element is inline by default. Give card wrappers a box with a class (for example `display: block` or a grid item class), or the visibility check can't measure them.
- Optional `trigger` (`"connect"`, `"intersect"`, `"dialog"`, or `"manual"`) overrides the context's default when CSS stops it, such as `trigger="connect"` for a card with no box. With `trigger="manual"`, nothing fires on its own: in React, pass the required `elementRef` prop (a ref object or callback, not `ref`) and call `elementRef.current.dispatchViewEvent()`; in Vue, call `dispatchViewEvent()` on the component's `$el`.
- Frameworks without a binding (Solid, Svelte, others): render `VIEW_EVENT_TAG_NAME` with the attributes from `getProductViewAttributes({ product, context })` from `@shopify/hydrogen`. The element fires once each time it connects. To fire again for a new product, key the element on `product.id` with the framework's primitive, such as `{#key product.id}` in Svelte or `<Show when={product.id} keyed>` in Solid. Set the values as HTML attributes, not properties. In Solid, use `attr:view-event-trigger` and `attr:view-event-payload`, because Solid sets custom element properties in the browser. `initializeShopifyScripts()` registers the element.
- Collection page with `CollectionProvider`: the provider sends the events. Pass `data={{ id: collection.id, handle, productsCount, dataSearch }}` (`id: null` on an all-products page without a collection record). The Storefront API has no product total for a collection, so `productsCount` is the number of products that the page shows, from the same loader data as the results, computed during render. If the page keeps loaded products in state (for example for "load more"), reset that state during render when the loader data changes, not in an effect, or the update promise resolves with the old count. The provider sends `shopify:collection:view` on mount and for each new handle, and `shopify:collection:update` for each filter or sort change that the customer makes. Pass both `id` and `productsCount`, or neither: with only one, the provider sends no collection events and logs a warning in development.
- A standard collection page needs no `CollectionView`. Inside the provider, add `<CollectionView trigger="intersect">` (or `"dialog"` or `"manual"`) from `@shopify/hydrogen/react` or `@shopify/hydrogen/vue` only when the view event needs another trigger. Leave out `collection` and `productsCount`: it reads them from the provider, and the provider then doesn't send its own view event. The trigger changes only the view event. With `trigger="manual"`, in React pass the required `elementRef` prop (a ref object or callback, not `ref`) and call `elementRef.current.dispatchViewEvent()`; in Vue, call `dispatchViewEvent()` on the component's `$el`.
- Collection page without filters (no `CollectionProvider`): wrap the product grid in `<CollectionView collection={collection} productsCount={products.length}>`, like `ProductView`. The collection needs `handle` and `id`. It sends only the view event, once on mount and again when `collection.handle` changes, so it needs no React or Vue `key`. Keep the product card `ProductView` elements inside it.
- Search page: pass `data={{ totalCount, dataSearch }}` to the search page's `CollectionProvider`, with no handle. `totalCount` is the Storefront API `search` `totalCount` from the same loader data as the results, or `undefined` when the loader ran no search, such as for an empty term. The store then owns the `q` term: give the page's search box `formProps()` from `useCollectionForm()` and an `<input name="q">`. The provider sends `shopify:search:update` for each change of the term, the filters, or the sort, and resolves its promise with `{ totalCount }`, including `0`. The sort key is `PRICE` for price sorts and `RELEVANCE` for other sorts. An empty term sends no event.
- Search forms outside the search page's provider (the header or drawer search): pass `onNavigate` to `formProps()` from `usePredictiveSearchForm()`, such as `formProps({ onNavigate: (url) => { closeDrawer(); return navigate(url); } })`, with your router's client navigation. The form keeps its `action` and `method="get"`, so it still works without JavaScript. The event starts at the form when the Standard Events module is loaded, and otherwise after the module loads, from the document when the form is gone. For a link to the search page, such as "View all results" or a query suggestion, spread `getSearchLinkProps(url, { onNavigate })` from `@shopify/hydrogen` on an `<a>` element (or a router link that takes `href`), with `url` from `getSearchResultUrl()`, or from `getPredictiveSearchItemUrl()` for a query suggestion. Use it only for links to the search page: product, collection, page, and article result URLs also carry `q`, so they would send an incorrect event that times out. In Vue, use a plain `<a>`, not `RouterLink` or `NuxtLink`: their click handler navigates first.
- Frameworks without a binding: render `VIEW_EVENT_TAG_NAME` with the attributes from `getCollectionViewAttributes({ collection, productsCount })` from `@shopify/hydrogen` on a page without filters. Key the element on `collection.handle` (`{#key collection.handle}` in Svelte, `<Show when={collection.handle} keyed>` in Solid) and set the values as HTML attributes (in Solid, `attr:view-event-trigger` and `attr:view-event-payload`). On a page with filters or on the search page, use `createCollectionController` from `@shopify/hydrogen` in place of a provider. It takes the same `data` and sends the same events:

  ```ts
  const controller = createCollectionController({ data, urlSearch, navigate });
  // In the browser, on mount and for each new URL or loader data, outside a tracked scope:
  controller.update({ urlSearch, data });
  // When the page unmounts or is hidden:
  controller.destroy();
  ```

  Create it once per page. `update()` can call `navigate` before it returns, so with signals, call it outside a tracked scope, such as in Svelte `untrack` or Solid `on`. Don't call `destroy()` in the cleanup of the effect that calls `update()`: each rerun would reject the pending promises, and the next `update()` sends `shopify:collection:view` again. Read and change the state through `controller.store` (`subscribe`, `getState`, and the actions, such as `handleFormSubmit`).

## Rules

- Let Shopify Customer Privacy control destination delivery in production.
- Initialize one single bus per page lifetime through ShopifyScripts.
- Register event consumers with `addDestination()` and use the `subscribe` function provided to its setup callback.
- For third-party banners, use `consent: {mode: "custom-banner", setup}` and read [Custom consent providers](references/custom-consent.md) for readiness, synchronization, and framework integration.
- Render ShopifyScripts before route components publish events.
- Do not dispatch server-side analytics through this browser bus.
- Keep ShopifyScripts `i18n` aligned with `requestContext.locale` when the storefront serves several locales; pass the resolved locale, not the `defineShopifyI18n` definition.

## Verify

- Page view fires on initial load and client navigations.
- Product, collection, search, and cart view events fire once per relevant route data change.
- `shopify:product:view` fires once on the product page and once per visible product card.
- `shopify:collection:update` fires once per filter or sort change, not on back navigation or "load more", and its promise resolves with the new products count.
- `shopify:search:update` fires once per search form submission or search link click and once per filter or sort change on the search page, not on back navigation, other links, or "load more", and its promise resolves with the new `totalCount`, including `0`.
- Confirmed cart data changes flow through `trackCartAnalytics(cartStore)` (React/Vue bindings: `useCartAnalytics()`).
- Consent-denied visitors do not deliver destination events.
- No browser module reads private or server-only env variables.
