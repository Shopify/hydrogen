---
name: hydrogen-routing
description: >
  Guide for Hydrogen route templates and Shopify storefront URL routing. Use when
  adding, modifying, or reviewing defineShopifyRouteTemplates, routeTemplates,
  getStandardRoute, links to Shopify resources, custom Shopify resource or
  utility-page paths, handleShopifyRoutes,
  standard route redirects, ShopifyScripts routes, predictive search result URLs,
  or localized path prefixes from defineShopifyI18n.
metadata:
  source: "@shopify/hydrogen"
  version: "2026.10.5"
  hash: "sha256:a2802b12426e19d695627457e08c61a0affe3cfef2f0292cf8202b339d7cb9f9"
---

# Hydrogen Routing

Hydrogen route templates describe the app's URL shape for Shopify standard storefront routes. They are shared configuration, not page handlers.

Create one route template manifest during app setup. It can be empty when the app uses Shopify's default storefront paths, but it should still be passed to Hydrogen primitives so there is one app-owned routing manifest to update if routes change later.

Routing is owned by the host framework and the app's router. Before deciding whether a template is needed, identify the framework, inspect how it declares routes, and verify which resolved path pattern actually renders each Shopify resource or utility page. Do not infer route support from filenames alone when the framework uses route config, middleware, rewrites, catch-all routes, or localized route groups.

Only add template keys for Shopify standard routes the app actually handles or intentionally canonicalizes. If the app does not render Shopify pages, does not have a blog, or does not support another route type, leave that key undefined so the route can remain a normal 404.

## Core Primitive

Create one `routeTemplates` object and pass the same object to every Hydrogen primitive that builds, redirects, or exposes Shopify storefront URLs:

```ts
import { defineShopifyRouteTemplates } from "@shopify/hydrogen";

export const routeTemplates = defineShopifyRouteTemplates({
  product: "/p/:productHandle",
  collection: "/c/:collectionHandle",
  article: "/journal/:blogHandle/:articleHandle",
  cart: "/basket",
  policy: "/legal/:policyHandle",
  search: "/find",
});
```

If the app currently uses Shopify's default resource paths, create an empty manifest with an explanatory comment:

```ts
// Shopify standard storefront routes are currently handled at their default paths.
// Add entries here if the app changes to custom Shopify resource or utility-page paths.
export const routeTemplates = defineShopifyRouteTemplates({});
```

Each key is a Shopify standard route identity. Each value is the app's custom pathname template for that identity. Templates must start with `/` and include the required named placeholders for that key. Add a key only when the app handles that route at a non-standard pathname, or when the app intentionally canonicalizes a standard Shopify variant such as `productInCollection`.

`defineShopifyRouteTemplates` returns a new object with every standard route key. A key that you set keeps your template, with its literal type. A key that you leave out holds Shopify's default template, so `routeTemplates.product` is always a string:

```ts
const routeTemplates = defineShopifyRouteTemplates({ collection: "/c/:collectionHandle" });

routeTemplates.collection; // "/c/:collectionHandle"
routeTemplates.product; // "/products/:productHandle", Shopify's default
```

Each value is a pathname template, not a URL. To build a link, pass `routeTemplates` to `getStandardRoute()` (see "Links To Shopify Resources" below).

Hydrogen treats a route whose template is Shopify's default as not customized. So a key that you leave out adds no redirect, and Shopify's default path of that route stays a normal 404 when the app does not serve it.

## Shopify Standard Storefront Routes

Before adding a template key, inspect the app's router and compare its resolved paths to Shopify's standard storefront paths. For file-system routers, translate the framework's filename syntax into URL patterns. For config-based routers, read the route config. For middleware, rewrites, catch-all routes, and localized route groups, trace how the request path is normalized before it reaches the route.

- `product`: Shopify standard path `/products/:productHandle`. Add this key only when the app renders product detail pages at a different path, such as `/p/:productHandle` or `/shop/:productHandle`. Leave it undefined when the app already handles `/products/:productHandle`.
- `productInCollection`: Shopify standard path `/collections/:collectionHandle/products/:productHandle`. Add this key when the app should canonicalize collection-scoped product URLs to a product page it handles, such as `/products/:productHandle`, or to a custom collection-scoped product path, such as `/c/:collectionHandle/p/:productHandle`. Leave it undefined if collection-scoped product URLs should 404.
- `collection`: Shopify standard path `/collections/:collectionHandle`. Add this key only when the app renders collection detail pages at a different path, such as `/c/:collectionHandle` or `/shop/collections/:collectionHandle`. Leave it undefined when the app does not render collections.
- `collectionList`: Shopify standard paths `/collections` and legacy `/products`. Add this key only when the app renders the collection listing at a different path, such as `/catalog`. Leave it undefined when the app handles `/collections` or does not render a collection listing.
- `page`: Shopify standard path `/pages/:pageHandle`. Add this key only when the app renders Shopify Online Store pages at a different path, such as `/content/:pageHandle` or `/info/:pageHandle`. Leave it undefined when the app does not render Shopify pages.
- `policy`: Shopify standard path `/policies/:policyHandle`. Add this key only when the app renders Shopify policies at a different path, such as `/legal/:policyHandle`. Leave it undefined when the app handles `/policies/:policyHandle` or does not render policy pages.
- `blog`: Shopify standard path `/blogs/:blogHandle`. Add this key only when the app renders blog landing/listing pages at a different path, such as `/journal/:blogHandle` or `/articles/:blogHandle`. Leave it undefined when the app does not render blogs.
- `article`: Shopify standard path `/blogs/:blogHandle/:articleHandle`. Add this key only when the app renders blog articles at a different path, such as `/journal/:blogHandle/:articleHandle` or `/articles/:blogHandle/:articleHandle`. Leave it undefined when the app does not render articles.
- `cart`: Shopify standard path `/cart`. Add this key only when the app renders the full cart page at a different path, such as `/basket`. Leave it undefined when the app handles `/cart` or has no full cart page.
- `search`: Shopify standard path `/search`. Add this key only when the app renders full search results at a different path, such as `/find`. Leave it undefined when the app handles `/search` or has no full search page.

Supported placeholders are `:productHandle`, `:collectionHandle`, `:pageHandle`, `:policyHandle`, `:blogHandle`, and `:articleHandle`. Do not use extra dynamic placeholders such as `:selectedOptions`; Hydrogen cannot infer or pass values for placeholders outside the supported handle set.

## Required Consumers

Pass the same `routeTemplates` object to all relevant Hydrogen primitives, even when it is empty.

### Shopify Routes

Pass `routeTemplates` to `handleShopifyRoutes()` before framework routing so Liquid-style `?variant=<id>` product URLs are recognized at the app's product path:

```ts
const shopifyRoute = handleShopifyRoutes({
  request,
  requestContext,
  storefrontClient,
  routeTemplates,
  handlers: [cartHandlers],
});
```

### Links To Shopify Resources

Build each link to a Shopify resource or utility page with `getStandardRoute(routeTemplates, route, params, options?)`, such as the links of product and collection cards, sitemaps, and canonical URLs. It fills each placeholder of the route's template with the URL-encoded handle, uses Shopify's default template for a key that you left out, and adds the locale path prefix that you pass:

```ts
import { getStandardRoute } from "@shopify/hydrogen";

getStandardRoute(routeTemplates, "product", { productHandle: product.handle });
getStandardRoute(routeTemplates, "collection", { collectionHandle: collection.handle });
getStandardRoute(routeTemplates, "cart", {}, { pathPrefix: requestContext.locale.pathPrefix });
```

TypeScript requires the handles of the route's placeholders, such as both `blogHandle` and `articleHandle` for `article`. Pass `{}` for a route without placeholders. When the route is chosen at runtime, such as `isCollection ? "collection" : "product"`, pass the handles of each route. The result is a pathname: join it to the request's origin, such as `new URL(path, request.url)`, when you need an absolute URL. Do not fill a template yourself with `.replace(":productHandle", ...)`: a handle that you forget to encode can change the shape of the path.

### Redirects

Pass `routeTemplates` to `handleShopifyRedirects()` so Shopify's default storefront paths redirect to the app's custom paths after the framework returns a 404:

```ts
const redirect = await handleShopifyRedirects({
  request,
  storefrontClient,
  routeTemplates,
});
```

Only run `handleShopifyRedirects()` after framework routing has produced a 404. Do not use route templates to preempt normal app routes.

### ShopifyScripts

Pass route templates to `ShopifyScripts` so browser-side Shopify modules and agent tools can resolve Shopify storefront URLs through the app's URL shape after hydration:

```tsx
<ShopifyScripts
  shop={shop}
  i18n={requestContext.locale}
  routes={routeTemplates}
/>
```

For non-component integrations, render `getShopifyScriptTags()` or `renderShopifyScriptTags()` during SSR, then pass the same `routes: routeTemplates` option to `initializeShopifyScripts()` during browser hydration.

### Predictive Search

Pass route templates to `getPredictiveSearchItemUrl()` so predictive result links match the app's custom resource paths while preserving Shopify tracking parameters:

```ts
const href = getPredictiveSearchItemUrl(item, {
  term,
  routes: routeTemplates,
  pathPrefix: requestContext.locale.pathPrefix,
});
```

Predictive search falls back to Shopify's default routes when a template key is omitted from the manifest.

For query suggestions, pass the same route templates so a custom `search` route is used. Pass `searchPath` only when that link intentionally differs from the shared search route; an explicit `searchPath` takes precedence.

## Markets And Path Prefixes

Do not include locale or market prefixes in route template values. Keep templates resource-relative:

```ts
defineShopifyRouteTemplates({
  product: "/p/:productHandle",
});
```

not:

```ts
defineShopifyRouteTemplates({
  product: "/en-us/p/:productHandle",
});
```

Hydrogen applies `requestContext.locale.pathPrefix` separately:

- `handleShopifyRoutes()` reads it from `requestContext.locale.pathPrefix` for product `?variant=` redirects, and matches registered handler groups with the prefix stripped, so `/fr-ca/api/cart` reaches the `/api/cart` handler.
- `handleShopifyRedirects()` reads it from `storefrontClient.locale.pathPrefix`.
- `ShopifyScripts` receives it through the `i18n` prop or option; pass `requestContext.locale` there.
- `getPredictiveSearchItemUrl()` receives it through `pathPrefix`.
- `getStandardRoute()` receives it through the `pathPrefix` option.

### Localized routing

The prefix comes from the storefront's i18n definition, not from app code. Declare locales once with `defineShopifyI18n` and pass the definition to `createShopifyRequestContext({ request, i18n })`; the request context resolves `locale` from `request.url`:

```ts
import { defineShopifyI18n } from "@shopify/hydrogen";

export const i18n = defineShopifyI18n({
  defaultLocale: { language: "EN", country: "US" },
  routing: {
    type: "pathname",
    locales: [{ language: "FR", country: "CA" }],
  },
});
```

- `type: "pathname"` serves each listed locale under `/{language}-{country}` (lowercased, or a custom `pathSegment`); the default locale is served unprefixed and must not be listed.
- `type: "domain"` serves each locale from its own `hostname`; the default locale must be listed so it has a canonical host. `pathPrefix` is always `""`.
- Omit `routing` for a single-locale storefront.

Build locale switchers and `hreflang` links with `getLocalizedHref(href, { i18n, locale })`; it swaps the path prefix or hostname according to the routing type and throws for locales the definition does not contain. Enumerate locales with `getSupportedLocales(i18n)`. Naming follows the package convention: `define*` returns module-scope serializable configuration, `create*` returns stateful objects. Read the local `hydrogen-markets` skill for the full definition contract.

## Rules

- Identify the framework and router before deciding which Shopify standard routes are handled.
- Inspect the app's actual route files before adding a template key.
- Create one `routeTemplates` manifest, even when it is empty.
- Add only keys whose Shopify route is rendered at a non-standard pathname.
- Reuse one `routeTemplates` object across Shopify routes, redirects, ShopifyScripts, predictive search, and links.
- Build links to Shopify resources with `getStandardRoute()`, not by filling templates by hand.
- Keep route templates serializable. Use strings, not callback functions.
- Do not query Shopify to verify resource existence before redirecting a standard route. Redirect to the app route and let that route handle missing resources.
- Do not include query strings or hashes in route templates. Consumers preserve or append query parameters separately.
- Do not include i18n path prefixes in templates.

## Anti-patterns

- Passing route templates to `handleShopifyRedirects()` but not `ShopifyScripts`.
- Passing route templates to `handleShopifyRedirects()` but not `handleShopifyRoutes()`.
- Hard-coding predictive search links separately from `routeTemplates`.
- Filling a template with `.replace()` or string concatenation instead of `getStandardRoute()`.
- Creating different template objects for different Hydrogen routing consumers.
- Using callback URL builders for standard Shopify resources when a route template can describe the URL shape.
- Adding templates for default paths just to be explicit; keep the manifest empty or omit those keys instead.
