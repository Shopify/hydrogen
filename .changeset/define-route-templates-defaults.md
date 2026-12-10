---
"@shopify/hydrogen": minor
---

`defineShopifyRouteTemplates` now returns every standard route: `article`, `blog`, `cart`, `collection`, `collectionList`, `page`, `policy`, `product`, `productInCollection`, and `search`. A key that you set keeps your template, and a key that you leave out holds Shopify's default template. The return type makes every key required, and a key that you set keeps its literal type, so `routeTemplates.product` is always a string:

```ts
const routeTemplates = defineShopifyRouteTemplates({ collection: "/c/:collectionHandle" });

routeTemplates.collection; // "/c/:collectionHandle"
routeTemplates.product; // "/products/:productHandle"
```

The deprecated `createShopifyRouteTemplates` returns the same object. Hydrogen now treats a route whose template is Shopify's default as not customized, so a route that you leave out still adds no redirect, and route matching and the Hydrogen manifest don't change. Redirects change in one case: a `collectionList` template of `/collections` no longer redirects the legacy `/products` path to `/collections`. This applies to any route templates that you pass to Hydrogen, not only the result of `defineShopifyRouteTemplates`. If your app needs that redirect, add it in your app's router.
