---
name: hydrogen-request-handlers
description: >
  Guide for wiring Hydrogen request handlers in server frameworks. Use when
  adding, modifying, or reviewing handleShopifyRoutes, handleShopifyRedirects,
  SFAPI proxy routes, cart, predictive search, and Customer Account server handlers,
  UCP business profiles, checkout redirects, cart and UCP buy permalinks, AJAX cart proxy routes,
  /admin redirects, Storefront URL redirects,
  requestContext response-header propagation, or framework middleware,
  not-found, and catch-all integration.
metadata:
  source: "@shopify/hydrogen"
  version: "2026.10.5"
  hash: "sha256:820adac96bbaacff3819155c0ab05dcaefc3603200a83cbb49baa8856ded602c"
---

# Hydrogen Request Handlers

Hydrogen request handlers are framework-neutral, but the framework wiring is not. Always choose the reference for the host framework and preserve its routing gate.

## Framework References

Before wiring middleware or route handlers, check whether this skill has a reference file for the app's framework in `references/`. If one exists, read it and preserve that framework's routing gate. If there is no matching reference, use `references/frameworks.md` as the generic adaptation guide and map its pre-routing and post-404 phases onto the app's server lifecycle.

For CSP header application, nonce propagation, and the Next proxy-to-renderer handoff, read [Content Security Policy](./references/content-security-policy.md).

## Core Gate

```
Request
  -> handleShopifyRoutes() before framework routing
  -> framework router
  -> handleShopifyRedirects() only after a 404
  -> framework 404 page
```

`handleShopifyRoutes` owns Hydrogen routes the framework should never see: SFAPI proxy URLs, the generic `/__shopify/*` API proxy, `/.well-known/ucp`, `/checkout`, cart permalinks like `/cart/{variantId}:{quantity}`, UCP buy permalinks like `/buy/{itemId}:{quantity}`, discount links like `/discount/{code}` (once `createCartServerHandlers()` is registered), AJAX cart URLs like `/cart.js` and `/cart/add.js`, `/api/mcp`, `/api/ucp/mcp`, `/graphiql` in development, Liquid-style `?variant=<numeric id>` product URLs, and app-registered handler groups such as `createCartServerHandlers()`, `createCustomerAccountServerHandlers()`, or `createAppProxyServerHandlers()`.

Handler groups may register a wildcard pathname such as `/a/*` (matches `/a` and everything under it; literal pathnames win) and the any-method marker `"*"`. Handlers that pass through or serve non-JSON bodies return `{ type: "response", response }`.

Most of these paths aren't pages, so they need a crawler policy in the app's `robots.txt`. Disallow the checkout, cart, proxy, and agent endpoints, and keep discovery paths such as `/.well-known/ucp` reachable. Invoke the `hydrogen-robots-txt` skill for the rules.

## UCP Business Profile

`GET /.well-known/ucp` serves Shopify's managed UCP business profile from the headless storefront origin; `HEAD` returns the response headers without a body. Hydrogen forwards `If-None-Match` and `If-Modified-Since`, but not shopper cookies or authorization, and preserves `304 Not Modified` responses. Response headers are filtered through the small `UCP_RESPONSE_HEADERS` allowlist in the profile interceptor; upstream `Vary` is omitted because Hydrogen always requests JSON.

Successful profiles and `304` responses use public caching with a 60-second freshness lifetime and a 300-second stale-if-error window. Unpublished profiles return a JSON `404`, and other non-JSON upstream errors become JSON errors with the upstream status. Redirects and non-JSON successes return `502`; fetch timeouts return `504`. All errors use `Cache-Control: no-store`. Methods other than `GET` and `HEAD` continue to framework routing.

Serve the storefront over HTTPS and wire `handleShopifyRoutes` before framework routing so the profile is available without an app-owned route. Return the matched response directly without adding session headers or applying request-context headers again.

## App Proxies

Shopify apps that render pages or endpoints on the storefront (Digital Downloads, reviews, wishlists, loyalty, subscriptions portals) do it through app proxy URLs (`/apps/*`, `/a/*`, `/community/*`, `/tools/*`). Register the app proxy handlers when the store has such apps installed:

```ts
import { createAppProxyServerHandlers } from "@shopify/hydrogen";

// Limit `prefixes` to the ones the store's apps use; omit it to proxy all four.
const appProxyHandlers = createAppProxyServerHandlers({ prefixes: ["a"] });

const shopifyRoute = handleShopifyRoutes({
  request,
  requestContext,
  storefrontClient,
  routeTemplates,
  handlers: [cartHandlers, appProxyHandlers],
});
if (shopifyRoute) return shopifyRoute;
```

Use a plain `<a href>` for app proxy pages so navigation reaches the server. Registered literal paths win over the proxy. Other paths under the selected prefixes reach the proxy before framework routing.

- Hydrogen forwards every method, translates non-default storefront locales to Shopify's primary-host route prefix upstream (for example `/canada-french/apps/...` or domain-routed French to `/fr/apps/...`, `/br/apps/...` for `PT_BR` to `/pt/apps/...`, `/zh/apps/...` for a single Chinese locale or `/zh-hans` and `/zh-hant` when both `ZH_CN` and `ZH_TW` are configured, and `/en-gb/apps/...` on an English-default store to `/apps/...`), and adds `_fd=0` upstream to prevent a redirect loop. Pass `storeDefaultLanguage` when the upstream store's primary language differs from your storefront's `defaultLocale.language`, and pass `storeLocalePrefix` to override per-locale upstream prefixes for non-primary hosts (such as `"/pt-br"`), market subfolders (such as `"/fr-ca"` or `"/en-ca"`), mismatched Chinese script sets, or storefront-only locales (`""`). The app's status, body, `content-type` and `content-disposition` pass through.
- Hydrogen resolves `Location` against the upstream URL. Redirects to the store origin go to the storefront with explicit upstream route prefixes translated to the matching storefront path prefix or hostname. External targets such as signed download URLs stay unchanged.
- Like other Hydrogen proxies, the group rejects `callback` (JSONP) requests with `400`. The request context restricts `Set-Cookie` on reads, HTML pages and cold sessions, so apps that rely on their own cookies may not work.
- The app's `Cache-Control` applies unless the request context requires private caching, for example when returning cookies. Visitor cookies are forwarded upstream. For customer-specific pages, pass `personalized: true` to make every proxied response private and uncacheable.
- Proxied app documents run on the storefront origin, matching Shopify Online Store. Limit `prefixes` to the prefixes used by trusted installed apps.

## Variant Id Redirects

```ts
const shopifyRoute = handleShopifyRoutes({
  request,
  requestContext,
  storefrontClient,
  routeTemplates,
  handlers: [cartHandlers],
});
```

Pass `routeTemplates` to `handleShopifyRoutes` so product `?variant=` links can be recognized before framework routing. `pathPrefix` is inferred from `requestContext.locale.pathPrefix`, so localized product URLs stay in the localized tree. Registered handler groups are matched with that prefix stripped, so `/fr-ca/api/cart` reaches the `/api/cart` handler without per-locale registration.

`handleShopifyRedirects` is a post-routing 404 check for `/admin`, configured standard route redirects, Storefront URL redirects, and same-origin `return_to`/`redirect` query params. Do not run it on every request.

## Standard Route Redirects

Use the local `hydrogen-routing` skill to create the shared `routeTemplates` manifest. Wire that object into both `handleShopifyRoutes` before routing and `handleShopifyRedirects` after the app router returns a 404.

```ts
const redirect = await handleShopifyRedirects({
  request,
  storefrontClient,
  routeTemplates,
});
```

## Rules

- Default to one request-scoped public Storefront client per request; `publicStorefrontToken` may be undefined for tokenless access (all mock.shop supports). Recommend a token-backed client once the app targets a real store, and upgrade to a private client when a private token and trusted buyer context exist.
- Route handlers, cart server handlers, and `handleShopifyRedirects` accept any provided Storefront client.
- When creating a private client, resolve trusted `buyerIp` first and pass it to `createShopifyRequestContext`. Use the `hydrogen-storefront-client` buyer-IP guidance for the app's deployment.
- Create `requestContext` with `createShopifyRequestContext({ request, i18n, buyerIp })` where buyer context exists and the framework exposes a real `Request`; use `request: { headers }` only when no `Request` exists. `i18n` is the module-scope `defineShopifyI18n` definition; the locale is matched from `request.url` (or the forwarded `x-storefront-url` header with headers-only requests). Pass `locale` only for contexts with no meaningful URL.
- Pass the same request-scoped `requestContext` and `storefrontClient` into `handleShopifyRoutes` and registered handler groups, plus the same request-scoped `sessionManager` when a handler needs one.
- `handleShopifyRoutes` requires `sessionManager` only when a registered handler reads the session: Customer Account handlers, cart handlers created with `customerSession`, or custom handlers whose context includes it. Apps whose handlers never read the session, such as cart, predictive search, and app proxy handlers only, can omit it. The requirement comes from the handler types, so a handler list that conditionally includes Customer Account handlers still needs a session manager on every request; when the account handlers are not registered, an in-memory session manager is enough, as in the starter templates. Annotate custom `createShopifyRouteHandler` contexts as `Omit<ShopifyRouteHandlerContext, "sessionManager">` when they do not use the session. Hydrogen infers the context only from an annotated parameter: a handler with no parameter or an unannotated destructured parameter gets the full context and still requires `sessionManager`. A context that declares `sessionManager`, even as optional, requires one. Optional gives no runtime fallback: when an untyped caller omits it, the handler receives a stand-in that throws on use, so `if (sessionManager)` is always true.
- Call `handleShopifyRoutes` without awaiting it immediately. It returns `null` synchronously when no route matches; only return or await the promise after checking that it is truthy.
- If the app has a request-level `try/catch` that converts errors into a `Response`, use `return await shopifyRoute` inside that boundary so rejected route promises reach the same error handling as synchronous setup failures. If the framework owns request error handling, return `shopifyRoute` directly. Do not add an inline `.catch()` unless the matched route intentionally needs different error handling.
- Pass `request` and `storefrontClient` into `handleShopifyRedirects`; it does not receive a session manager.
- Pass registered handler groups explicitly, for example `handlers: [cartHandlers, appProxyHandlers, customerAccountHandlers]`.
- To return HTTP `429` for Storefront API rate limits, opt in with `rateLimitHandling: "response"` on the cart and predictive search factories. Add the same option to `handleShopifyRoutes` for thrown registered-handler errors, including cart reads. The cart option covers mutations only; set both options to keep `cart_mutation_failed` and the plain-text form response, because the router alone returns a JSON `rate_limited` error. Each API keeps its previous rate-limit handling without the option. Predictive search keeps `invalid_predictive_search_request`. See `hydrogen-storefront-client` for loader mapping and retry headers.
- Pass `routeTemplates` into `handleShopifyRoutes` so Liquid-parity `?variant=` product links resolve to canonical option params instead of passing through as ordinary product-page requests.
- `handleShopifyRoutes` and `handleShopifyRedirects` apply request-context response headers before returning matched Shopify responses. Return those responses directly without calling `requestContext.applyResponseHeaders()` again.
- Link and submit to Customer Account routes (`/account/login`, `/account/authorize`, `/account/refresh`, `/account/logout`) with plain HTML `<a>`/`<form>`, never the framework's client-side navigation component (`<Form>`/`<Link>` in React Router, `next/link` in Next.js, `NuxtLink` in Nuxt). The login and logout handlers return raw HTTP redirects to external Shopify URLs, which client-nav cannot process.
- Apps authoring Customer Account API documents use the same packed Hydrogen TypeScript plugin as Storefront API documents. Add `@shopify/hydrogen/ts-plugin` to `tsconfig.json` `compilerOptions.plugins` and chain `hydrogen gql check` into a package script. Applies to every framework.
- For custom or framework-routed responses, commit session headers once at the final response boundary, append those headers, then call `requestContext.applyResponseHeaders(response.headers, response.status)` so eligible SFAPI cookies, personalized-response cache safety, and the UCP discovery `Link` header are applied. The status lets a `429` from `withStorefrontRateLimit` keep `Cache-Control: no-store` and `Retry-After`, which React Router drops from thrown responses. Hydrogen appends to an existing `Link` header. In a Next.js `proxy.ts`, save the `NextResponse.next()` `Link` header before applying headers and restore it afterwards; see `references/nextjs.md`.
- Wire this in production runtime code, not dev-only hooks. Only GraphiQL is dev-only.

## Imports

Use public package exports:

```ts
import {
  createAppProxyServerHandlers,
  createCartServerHandlers,
  createPredictiveSearchServerHandlers,
  createShopifyRequestContext,
  createStorefrontClient,
  defineShopifyI18n,
  handleShopifyRedirects,
  handleShopifyRoutes,
} from "@shopify/hydrogen";
import { createCustomerAccountServerHandlers } from "@shopify/hydrogen/customer-account";
```

`define*` exports (`defineShopifyI18n`, `defineShopifyRouteTemplates`) return module-scope, serializable configuration. `create*` exports return stateful objects or handler groups; the request-scoped ones (`createShopifyRequestContext`, `createStorefrontClient`) belong inside the request lifecycle.

The examples in `references/` assume an app-owned `lib/i18n.ts`:

```ts
import { defineShopifyI18n } from "@shopify/hydrogen";

export const i18n = defineShopifyI18n({
  defaultLocale: { language: "EN", country: "US" },
});
```

## Verify

Run the app in dev and production modes, then check:

1. `GET /.well-known/ucp` returns Shopify's UCP business profile with a public cache policy and no shopper cookies. `HEAD` returns headers without a body. A conditional request with a matching `If-None-Match` returns `304`; an unpublished profile returns an uncached JSON `404`.
2. `POST /api/{api-version}/graphql.json` returns Storefront API JSON, not the app 404.
3. `GET /api/cart` returns cart handler JSON when cart handlers are registered. With no cart id, the body is `{cart: null}` and no Storefront API cart lookup is made.
4. `GET /api/predictive-search?q=snow` returns predictive search JSON when predictive search handlers are registered.
5. `GET /account/login`, `GET /account/authorize`, `GET /account/refresh`, and `POST /account/logout` are handled before the app router when Customer Account handlers are registered.
6. `GET /admin` returns a redirect to the shop admin URL.
7. An unknown path returns the framework 404 when no Shopify redirect exists.
8. `GET /products/{handle}?variant={numeric id}` returns a 302 to the option-params URL when `routeTemplates` is passed to `handleShopifyRoutes`; `?variant=garbage` falls through to the product page.
9. With pathname routing in `defineShopifyI18n`, `GET /{prefix}/api/cart` returns the same cart handler JSON as `GET /api/cart`.
10. Cart, Customer Account, and consent responses preserve eligible `Set-Cookie` headers. Consent responses remain private and non-cacheable even when personal state is returned only in the body.
11. Authenticated Customer Account responses do not preserve public or CDN cache-control headers.
12. With `createAppProxyServerHandlers()` registered, `GET /a/<app-subpath>` returns the app's response. Check that relative and store-origin redirects land on the storefront, and external downloads keep their signed URLs. Without the handlers, the same path reaches the framework router.
