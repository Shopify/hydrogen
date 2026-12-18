# Astro example

> Development example for exercising Hydrogen APIs in Astro. This is not a starter template.
> See [`../README.md`](../README.md) for context.

Port of the canonical `examples/core` design to [Astro](https://astro.build/) running on the Node SSR adapter.

## What this demonstrates

- Astro's `.astro` component model — frontmatter (`---`) for server-side data fetching, template body for markup.
- File-based routing under `src/pages/` (`index.astro`, `collections/[handle].astro`, `products/[handle].astro`, `cart.astro`, `search.astro`, `blogs/news/[handle].astro`).
- On-demand SSR via `@astrojs/node` (`output: "server"`), matching the data path of the React Router and Next.js examples.
- Colocated GraphQL queries (each page owns its query and types in its frontmatter). The product query lives in `src/lib/product.ts`, because the product components read its type.
- Shared chrome (`Header`, `Footer`) lives in `src/layouts/BaseLayout.astro`, not per-page.
- Tailwind v4 via `@tailwindcss/vite` — the design's `@theme` tokens live in `src/styles/global.css`.
- A cart with no UI framework: `createCartStore` from `@shopify/hydrogen` in `src/lib/cart.ts`, and a `<cart-view>` custom element in `src/components/Cart.astro` that shows the store's state in the cart drawer and on `/cart`.
- Progressive enhancement: variant links, the add-to-cart form, the cart line forms and the search form all work without JavaScript.

## Pages

| Route | Source | Status |
|---|---|---|
| `/` | `examples/core/reference/home.html` | Live: hero is static; featured products grid pulls from `products(first: 3)` |
| `/collections` | `examples/core/reference/collections.html` | Live: queries `collections(first: 12)` |
| `/collections/:handle` | `examples/core/reference/collection.html` | Live: queries `collection(handle:)` with up to 24 products |
| `/products/:handle` | `examples/core/reference/product.html` | Live: gallery, variant links from the URL's selected options (`?Size=M&Color=Green`), add to cart; "You may also like" pulls from `products(first: 4)` |
| `/cart` | (new) | Live: the cart, rendered on the server from `cartHandlers.get()`, with quantity, remove and checkout controls |
| `/search` | (new) | Live: a GET search form and the `search(types: [PRODUCT])` results |
| `/blogs/news` | (new) | Live: first article rendered as featured, rest in a 2-col grid |
| `/blogs/news/:handle` | (new) | Live: article body comes back as `contentHtml` and is rendered with `set:html` |
| `/account` | (new) | Live: Customer Account OAuth session, basic customer name/email, logout form |
| `/account/login` | (new) | Live: Hydrogen Customer Account handler starts OAuth and stores pending PKCE state |
| `POST /account/logout` | (new) | Live: Hydrogen Customer Account handler clears session and redirects with `303 See Other` |

## Stubbed vs. live

- **Live**: product data, collection data, prices, images, variant selection, cart (drawer, `/cart` page, count badge, checkout link), product search, news articles, article body HTML, Customer Account login/session state, basic customer identity, logout.
- **Stubbed**: hero links, newsletter form, color swatch hex values for values without a Shopify swatch (mapped server-side from option name → CSS color in `src/components/ProductOptions.astro`).

## Cart

- `src/lib/cart-handlers.ts` creates the cart route handlers. `src/middleware.ts` serves them at `/api/cart`, and `src/pages/cart.astro` reads the cart with `cartHandlers.get()`, which marks the page as private.
- `src/lib/cart.ts` creates one cart store for the page. On `/cart` it starts with the server's cart, which `BaseLayout.astro` puts on `<body>`. On other pages it loads the cart in the browser.
- `<cart-view>` (`src/components/Cart.astro`) shows the store's state: optimistic lines, pending totals, line errors and a `role="status"` region. It updates each line in place, from the same `CartLine.astro` markup that the server renders.
- The cart drawer is a native `<dialog>` (`src/components/CartDrawer.astro`). The header's cart link opens it, and so does `window.Shopify.actions.openCart()`. Without JavaScript the link goes to `/cart`.
- `src/components/AddToCart.astro` sends the add through `createProductFormStore`, so the drawer shows the new line before Shopify confirms it.

## Storefront mode

The example runs with no setup against `mock.shop`. `examples/shared/storefront-mode.ts` picks the mode from server environment variables, the same way as the [Nuxt example](../nuxt/README.md#storefront-mode):

- **Mock mode** uses `mock.shop` when `PRIVATE_STOREFRONT_API_TOKEN` is absent, `MOCK_SHOP=1`, or `PUBLIC_STORE_DOMAIN` is a `mock.shop` domain. Customer Account and Shopify analytics are off, and `/account` says accounts are unavailable. The server logs one warning when it falls back.
- **Private mode** uses the shared store from `examples/shared/config.ts`. Authorized developers with the ejson key can run `pnpm run examples:secrets:decrypt` to write the token to the Git-ignored `examples/astro/.env`.

The Content-Security-Policy is fixed in the framework config, so it allows both the shared store and `mock.shop`.

## Customer Account setup

The account flow uses `createCustomerSession` and `createCustomerAccountServerHandlers` from `@shopify/hydrogen/customer-account`, Customer Account values from `examples/shared/config.ts`, and an encrypted HttpOnly `__Host-` cookie adapter from `examples/shared/customer-session.ts`. It is only available in private mode.

Customer Account OAuth requires a public HTTPS origin. To test locally without a tunnel, run:

```sh
pnpm --filter @shopify/hydrogen-example-astro dev:https
```

The local HTTPS plugin provisions the certificate, links an unlinked Hydrogen storefront, and pushes the Customer Account callback, JavaScript origin, and logout URLs. If automatic setup is unavailable, it prints the values for manual configuration.

## Run

```sh
# from the repo root
pnpm install
pnpm --filter @shopify/hydrogen-example-astro dev
```

Then open http://localhost:4321.

To build and serve the production output:

```sh
pnpm --filter @shopify/hydrogen-example-astro build
pnpm --filter @shopify/hydrogen-example-astro start
```

`pnpm start` runs the standalone Node server emitted by `@astrojs/node` (`node ./dist/server/entry.mjs`) and listens on port 4321 by default.

## Notes for the core SDK

- `storefrontClient.graphql()` from `Astro.locals.storefrontClient` — uses the request-scoped client created in `src/middleware.ts` with typed query support via `gql()`. Types are inferred directly from query strings against the Storefront API schema — no manual type definitions or casts needed. Error normalization and request-id propagation are handled by the core client.
- `formatMoney()` in `src/lib/money.ts` — every example needs money formatting from a `MoneyV2`-shaped object.
- `ProductCard.astro` reads a narrow product shape (`handle`, `title`, `featuredImage`, `priceRange.minVariantPrice`). A core fragment + type for "product card" would let routes share GraphQL fragments instead of re-listing fields.
- Color swatch mapping (`SWATCHES` in `src/components/ProductOptions.astro`) is a fallback for values without a Shopify swatch — option-value → swatch metadata is a real merchant problem; the SDK should have an opinion on how to expose it.

- `createProductFormStore` needs a cart store, also on the server, where the example only reads the option grid. A server helper that returns the option grid alone would remove the empty cart store in `src/lib/product.ts`.
- Without a framework binding, the cart view copies store state into the DOM by hand (`<cart-view>`). An Astro or custom-element binding would remove most of that code.

## Open questions

- **Astro is server-by-default in this example, but its sweet spot is static + islands.** Worth a sibling experiment that flips `output: "static"` and uses `getStaticPaths` to pre-render collections/products at build time, then layers an interactive Add-to-Cart island on top — that would exercise Astro's actual differentiator versus the React Router / Next.js ports.
- **No type-aware `Astro.params`.** The `[handle]` segment is typed as `string | undefined` in the frontmatter — a thin codegen (`astro sync` already runs for content collections; could it also typegen route params?) would close the gap with React Router's `Route.LoaderArgs` and Next.js's typed `params` promise.
- **`@astrojs/node` major needs to track `astro` major.** I initially picked `^9.5.4`, which silently installed alongside `astro@6` and broke the production build with a missing `applyPolyfills` export — pnpm only logs the peer-dep mismatch, doesn't fail. The skill should call out that the Node adapter major number tracks Astro's (Astro 5 → adapter 9, Astro 6 → adapter 10, Astro 7 → adapter 11).
