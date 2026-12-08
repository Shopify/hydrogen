---
"@shopify/hydrogen": minor
---

The Storefront API client now streams `@defer`. `graphql()` resolves as soon as the first part of the response arrives, and each deferred field holds a promise that resolves when its part arrives. Return the promise from a loader to stream it to the page:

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
