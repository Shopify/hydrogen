# Scaffold

## Use Storefront Route Conventions

Preserve the app's existing route shape when present. When there is no established convention, use the standard paths:

- `/collections` for collection listing.
- `/collections/{handle}` for collection detail.
- `/search` for search results.
- `/products/{handle}` for product detail. Use plural `products`, not `/product`.
- `/cart` for the full cart page.

Hydrogen-owned handlers are not page routes: `/api/cart`, `/api/{api-version}/graphql.json`, the generic `/__shopify/*` API proxy, `/checkout`, cart permalinks like `/cart/{variantId}:{quantity}`, UCP buy permalinks like `/buy/{itemId}:{quantity}`, discount links like `/discount/{code}` (once `createCartServerHandlers()` is registered), AJAX cart URLs like `/cart.js` and `/cart/add.js`, `/api/mcp`, `/graphiql` in development, Liquid-style `?variant=<numeric id>` product redirects, `/admin` redirects, and Storefront URL redirects belong in the `hydrogen-request-handlers` wiring.

Invoke the `hydrogen-routing` skill and create the shared route template manifest for Shopify resources such as products, collections, pages, blogs, or articles.

### Continue when

- [ ] Route templates are set up

## Keep Skills In Sync

The packaged skills describe the installed Hydrogen version. Chain `hydrogen skills check --mode=warn` in front of the app's `dev` script so a later `@shopify/hydrogen` bump prints the resync command the next time the dev server starts, without blocking it:

```json
{
  "scripts": {
    "dev": "hydrogen skills check --mode=warn && <framework dev command>"
  }
}
```

Keep the framework's own dev command exactly as it was; only prefix it. Apply the same prefix to any sibling dev script such as `dev:https`. Do not add the plain `hydrogen skills check` (error mode) to `dev`; that belongs in CI, where a stale skill copy should fail the build.

### Continue when

- [ ] `dev` runs `hydrogen skills check --mode=warn` before the framework dev command
- [ ] Running the `dev` script prints no skills warning (skills were synced by `hydrogen setup`)

## Use Standard Environment Names

Use these canonical environment variable names throughout the app (kept in sync with `hydrogen-storefront-client`):

- `PUBLIC_STORE_DOMAIN` for the Shopify store domain.
- `PUBLIC_STOREFRONT_API_TOKEN` for the public Storefront API token.
- `PRIVATE_STOREFRONT_API_TOKEN` for the private Storefront API token.
- `PUBLIC_STOREFRONT_ID` for analytics `storefrontId`; use `"0"` when the app does not have a storefront ID.
- `PUBLIC_CHECKOUT_DOMAIN` for app-level checkout-domain configuration such as CSP setup. Checkout links should come from cart data, usually `cart.checkoutUrl`.
- `SHOP_ID` for the numeric Shopify shop ID string. Required by Shopify runtime scripts (`ShopifyScripts`) for every storefront, and by Customer Account API.
- `PUBLIC_CUSTOMER_ACCOUNT_API_CLIENT_ID` for Customer Account OAuth.
- `CUSTOMER_ACCOUNT_SESSION_SECRET` for encrypted cookie examples. Prefer opaque server-side sessions in production apps.

If the framework requires a prefix to expose client-side variables, preserve the canonical suffix and add only the required framework prefix. Never expose `PRIVATE_STOREFRONT_API_TOKEN` to the client.

List `PUBLIC_STOREFRONT_API_TOKEN` in the app's env example file as a commented-out entry (`# PUBLIC_STOREFRONT_API_TOKEN=`). The Storefront client accepts `undefined` as tokenless access, which is all mock.shop supports, so the scaffold works before the user has tokens and upgrades in place when they add one. Do not write an uncommented empty assignment (`PUBLIC_STOREFRONT_API_TOKEN=`): env loaders parse that as an empty string, and the client rejects empty tokens. Recommend filling it in (or switching to a private client) once the app targets a real store.

When the user has no store yet, point `PUBLIC_STORE_DOMAIN` at a mock.shop store. `mock.shop` is the default apparel catalog; run the search at https://mock.shop/llms.txt to find stores by what they sell and get their hosts (for example `pets.mock.shop`). Pick the store closest to what the user is building, and see the `hydrogen-storefront-client` skill for the details.

### Continue when

- [ ] Env vars follow the canonical names (plus any required framework prefix)
- [ ] `PUBLIC_STOREFRONT_API_TOKEN` is listed commented-out in the env example until the user provides a token
- [ ] `PRIVATE_STOREFRONT_API_TOKEN` is not exposed to the client

## Keep Environment Access Server-Side

Never read `process.env`, `import.meta.env`, or framework environment modules from client components, browser singletons, or modules imported by client components. Environment access belongs in server-only modules, route loaders, route handlers, middleware, server functions, or the framework's server environment API.

Prefer resolving and formatting values on the server and passing them to client UI as serialized data. Any object or property derived from env or server config — such as the `shop` object passed to `ShopifyScripts` — should be assembled in the framework's server boundary (RSC, route loaders, server functions, worker request handlers) and flow down as props or loader data, never assembled in client code.

Client code should use same-origin Hydrogen endpoints/handlers for Shopify work. Private tokens and server-only config must never cross the server boundary.

### Continue when

- [ ] No client component or browser-imported module reads `process.env`, `import.meta.env`, or framework env modules
- [ ] Values derived from env are resolved in server boundaries and reach client UI only as serialized props or loader data

## Set Up The Storefront API Client

Invoke the `hydrogen-storefront-client` skill to wire the Storefront API client or client factory for the detected framework.

### Continue when

- [ ] Storefront client is initialised with a shopify request context
- [ ] A test graphql query can be ran on the home page and returns the correct type
- [ ] `hydrogen gql check` is chained into the `typecheck` script (per the `hydrogen-storefront-client` skill) and passes


## Install API Route Handlers

Invoke the `hydrogen-request-handlers` skill to wire `handleShopifyRoutes` before routing, `handleShopifyRedirects` after a 404 or in the framework's catch-all route, and request-context response-header propagation for custom and framework responses.

Then invoke the `hydrogen-robots-txt` skill to serve `/robots.txt`, so crawlers stay off the cart, account, checkout, and Hydrogen handler paths.

Development mode means Hydrogen's development build, which loads through the `development` export condition. Vite sets the condition when its dev server bundles `@shopify/hydrogen`. In Node-hosted SSR, Vite leaves a package installed from npm external and resolves it without the condition, so add `@shopify/hydrogen` to `ssr.noExternal` in the app's Vite config. Production builds then bundle Hydrogen's production build. A server that runs on Node without a bundler does not set the condition either, so add `--conditions=development` to the Node command, before the entry file, in each development script, and keep it out of build and start scripts. When a script starts the server in a child process, such as Remix 3's `hmr` script, the child does not inherit that flag, so set `NODE_OPTIONS=--conditions=development` or pass the flag through the runner's Node arguments. Without the condition, `/graphiql` falls through to the app and development warnings stay off.

### Continue when

- [ ] `/graphiql` returns 200 in development mode
- [ ] `/admin` redirects to the Shopify Admin in development mode
- [ ] `/robots.txt` returns 200 `text/plain` with the `hydrogen-robots-txt` rules adjusted to the app's routes

## Set Up The Customer Account API

Invoke the `hydrogen-customer-account` skill to create the `customerSession` module and register the account route handlers through the `handleShopifyRoutes` setup from the previous section.

### Continue when

- [ ] `customerSession` is created at module scope
- [ ] customer account handlers (result of calling `createCustomerAccountServerHandlers`) is registered through `handleShopifyRoutes`
- [ ] `/account/login` does not 404
- [ ] `hydrogen gql check` passes when any page renders Customer Account API data
