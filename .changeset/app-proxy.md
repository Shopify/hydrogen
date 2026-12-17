---
"@shopify/hydrogen": minor
---

Add `createAppProxyServerHandlers()`. Shopify apps such as Digital Downloads, reviews, wishlists, and loyalty programs serve pages and endpoints through app proxy URLs (`/apps/*`, `/a/*`, `/community/*`, `/tools/*`). Those links, including ones already in customers' inboxes, 404 on a headless storefront unless something forwards them to the store.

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
