---
name: hydrogen-rollouts
description: >
  Use when enabling checkout rollouts in @shopify/hydrogen or diagnosing assignment timing,
  Shopify session propagation, or essential cookies during cart creates and adds.
---

# `@shopify/hydrogen` Rollouts

A private Storefront API client can assign the buyer to checkout rollouts automatically before a cart create or add. Assignment runs only when you opt in. The session handling described below applies to every Storefront API client on write requests, with or without `rollouts`.

To use it:

1. Create a private Storefront API client for each request, with `buyerIp` on its request context.
2. Add `rollouts: true` to the client's `config`.
3. Return the session with `requestContext.applyResponseHeaders()` on every response.

Hydrogen assigns before the client sends a `cartCreate` or `cartLinesAdd` mutation, including your own `graphql()` calls and the cart handlers from `createCartServerHandlers()`. No separate preparation call is needed. Other queries and mutations do not start assignment.

Assignment calls `rolloutsAssign` once per request, in the buyer's country and language, on Storefront API version `2027-01`. It waits at most one second. A failed, slow, rejected, or empty assignment leaves the session unchanged and lets the cart write proceed. Calls started during assignment, including API proxy calls, wait for it unless their own signal aborts, and the wait counts against the client's `defaultTimeoutInMs`. A call whose signal is already aborted starts no assignment.

On write requests (not `GET` or `HEAD`; a form posted to a page without JavaScript is a write), the request context owns the buyer's `_shopify_essential` session for every client:

- A `_shopify_essential` returned by one call is sent on later Storefront API calls in the same request, including for a buyer without a Shopify session.
- `_shopify_essential` comes from the call sent last that sets it, and the other Shopify cookies come from that same call, so one call's session is never paired with another call's cookies. Before, the first response's cookies won.
- `applyResponseHeaders()` returns that cookie once, and removes an older `_shopify_essential` forwarded from an earlier call's `result.headers`.

With `rollouts: true`, a successful assignment can establish a cold buyer's essential cookie, but opens no analytics or marketing cookie gate. An assignment without a cookie keeps the session it was sent with.

Rollouts remains checkout-only. `GET` and `HEAD` requests, including page loads, do not assign; cart permalinks and discount links, proxy-only cart writes, public clients, and catalog, discount, and content rollouts are not covered. Setting `rollouts: true` requires a request context with a request method; client creation throws a `TypeError` without one.

## Checklist

- The request-scoped client is `type: "private"`, with `buyerIp` on its request context.
- The client's `config.rollouts` is `true`.
- Cart creates and adds go through that client's `graphql()` method, directly or through the cart server handlers.
- Every response goes through `requestContext.applyResponseHeaders()`.
- Read requests and proxy-only writes do not rely on an automatic assignment.
