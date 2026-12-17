---
"@shopify/hydrogen": minor
---

New public API: `@shopify/hydrogen` now exports the `getStandardRoute` function and the `StandardRouteName`, `StandardRouteHandles`, and `StandardRouteOptions` types. Before this release, Hydrogen used them only internally. From this release, they are supported public API, so a later removal or an incompatible change of them is a breaking change.

`getStandardRoute` builds the path of a Shopify standard route, such as a product or a collection, from your app's route templates. It fills each placeholder with the URL-encoded handle, uses Shopify's default template for a route that you leave out, and adds the locale path prefix that you pass:

```ts
import { defineShopifyRouteTemplates, getStandardRoute } from "@shopify/hydrogen";

const routeTemplates = defineShopifyRouteTemplates({ product: "/p/:productHandle" });

getStandardRoute(routeTemplates, "product", { productHandle: "snow board" }); // "/p/snow%20board"
getStandardRoute(routeTemplates, "collection", { collectionHandle: "winter" }); // "/collections/winter"
getStandardRoute(routeTemplates, "cart", {}, { pathPrefix: "/fr-ca" }); // "/fr-ca/cart"
```

Use it in place of `routeTemplates.product.replace(":productHandle", encodeURIComponent(handle))`. TypeScript requires the handles of the route's placeholders, and the handles of each route when the route is chosen at runtime, such as `isCollection ? "collection" : "product"`. The three types type the parameters of `getStandardRoute`: `StandardRouteName` is a route's name, `StandardRouteHandles` holds the handles that its template needs, and `StandardRouteOptions` holds the locale path prefix. Use them to type your own route helpers.
