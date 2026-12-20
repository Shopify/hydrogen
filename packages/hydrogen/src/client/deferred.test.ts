import { afterEach, describe, expect, it, vi } from "vitest";

import type { CacheInstance } from "../core";
import { Cache } from "../core/cache";
import { configureLogging } from "../core/logging";
import { createShopifyRequestContext } from "../core/request-context";
import { createStorefrontClient } from "./client";
import { StorefrontApiError, StorefrontTimeoutError } from "./errors";

function createClient(
  fetch: (url: string, init: RequestInit) => Promise<Response>,
  config: { defaultTimeoutInMs?: number; cache?: CacheInstance } = {},
) {
  return createStorefrontClient({
    type: "public",
    requestContext: createShopifyRequestContext({
      request: { headers: new Headers() },
      i18n: { defaultLocale: { country: "US", language: "EN" } },
    }),
    config: {
      storeDomain: "test.myshopify.com",
      fetch,
      defaultTimeoutInMs: config.defaultTimeoutInMs ?? 0,
      cache: config.cache,
    },
  });
}

const encoder = new TextEncoder();

/** A part as the Storefront API frames it. */
function part(payload: object, { contentLength = true } = {}) {
  const json = JSON.stringify(payload);
  const length = contentLength ? `\r\nContent-Length: ${encoder.encode(json).length}` : "";
  return `\r\n--graphql\r\nContent-Type: application/json${length}\r\n\r\n${json}\r\n`;
}

const CLOSE = "\r\n--graphql--";

/** A `multipart/mixed` response whose parts the test sends one at a time. */
function createStreamedResponse() {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    },
  });
  const controller = () => {
    if (!stream) throw new Error("the response body has not started");
    return stream;
  };

  return {
    response: new Response(body, {
      headers: { "content-type": "multipart/mixed; boundary=graphql" },
    }),
    send: (text: string) => controller().enqueue(encoder.encode(text)),
    close: () => {
      controller().enqueue(encoder.encode(CLOSE));
      controller().close();
    },
    fail: (error: unknown) => controller().error(error),
  };
}

function settledState(promise: Promise<unknown>) {
  return Promise.race([
    promise.then(
      () => "fulfilled",
      () => "rejected",
    ),
    new Promise((resolve) => setTimeout(() => resolve("pending"), 0)),
  ]);
}

const DISCOUNTS_MUTATION = `mutation Discounts($cartId: ID!, $codes: [String!]!) {
  cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $codes) {
    userErrors { message }
    ... @defer { asyncCart: cart { id } }
  }
}`;
const DISCOUNTS_VARIABLES = { variables: { cartId: "gid://shopify/Cart/1", codes: ["SAVE"] } };

describe("@defer", () => {
  afterEach(() => {
    configureLogging({});
  });

  it("resolves with the first part and settles the deferred field when its part arrives", async () => {
    const streamed = createStreamedResponse();
    const fetch = vi.fn().mockResolvedValue(streamed.response);
    streamed.send(part({ data: { cartDiscountCodesUpdate: { userErrors: [] } }, hasNext: true }));

    const result = await createClient(fetch).graphql(DISCOUNTS_MUTATION, DISCOUNTS_VARIABLES);
    if (result.errors) throw new Error("expected no errors");
    const update = result.data.cartDiscountCodesUpdate;
    if (!update) throw new Error("expected the mutation's payload");

    expect(update.userErrors).toEqual([]);
    expect(await settledState(update.asyncCart)).toBe("pending");
    const [, init] = fetch.mock.calls[0];
    expect(new Headers(init.headers).get("accept")).toBe(
      "multipart/mixed; deferSpec=20220824, application/json",
    );

    streamed.send(
      part({
        incremental: [
          {
            path: ["cartDiscountCodesUpdate"],
            data: { asyncCart: { id: "gid://shopify/Cart/1" } },
          },
        ],
        hasNext: false,
      }),
    );
    streamed.close();

    await expect(update.asyncCart).resolves.toEqual({ data: { id: "gid://shopify/Cart/1" } });
  });

  it.each([{ contentLength: true }, { contentLength: false }])(
    "parses the body when every byte arrives in its own chunk (%o)",
    async (framing) => {
      // A two-byte character in each part, for the chunks to split.
      const body =
        part({ data: { shop: { name: "Café" } }, hasNext: true }, framing) +
        part(
          { incremental: [{ path: ["shop"], data: { description: "Crème" } }], hasNext: false },
          framing,
        ) +
        CLOSE;
      const bytes = encoder.encode(body);
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
        { headers: { "content-type": "multipart/mixed; boundary=graphql" } },
      );

      const result = await createClient(vi.fn().mockResolvedValue(response)).graphql(
        `query { shop { name ... @defer { description } } }`,
      );
      if (result.errors) throw new Error("expected no errors");

      expect(result.data.shop.name).toBe("Café");
      await expect(result.data.shop.description).resolves.toEqual({ data: "Crème" });
    },
  );

  it.each([
    "Multipart/Mixed; boundary=graphql",
    'multipart/mixed; boundary="graphql"; deferSpec=20220824',
    "multipart/mixed; boundary=graphql ; deferSpec=20220824",
  ])("streams a response with the content type %s", async (contentType) => {
    const body =
      part({ data: { shop: { name: "Shop" } }, hasNext: true }) +
      part({ incremental: [{ path: ["shop"], data: { description: "Boards" } }], hasNext: false }) +
      CLOSE;
    const response = new Response(body, { headers: { "content-type": contentType } });

    const result = await createClient(vi.fn().mockResolvedValue(response)).graphql(
      `query { shop { name ... @defer { description } } }`,
    );
    if (result.errors) throw new Error("expected no errors");

    await expect(result.data.shop.description).resolves.toEqual({ data: "Boards" });
  });

  it.each(["X-Content-Length: 1", "Content-Length: 1x"])(
    "reads a part up to its delimiter when it only has the header %s",
    async (header) => {
      const framed = (payload: object) =>
        `\r\n--graphql\r\nContent-Type: application/json\r\n${header}\r\n\r\n${JSON.stringify(payload)}\r\n`;
      const body =
        framed({ data: { shop: { name: "Shop" } }, hasNext: true }) +
        framed({
          incremental: [{ path: ["shop"], data: { description: "Boards" } }],
          hasNext: false,
        }) +
        CLOSE;
      const response = new Response(body, {
        headers: { "content-type": "multipart/mixed; boundary=graphql" },
      });

      const result = await createClient(vi.fn().mockResolvedValue(response)).graphql(
        `query { shop { name ... @defer { description } } }`,
      );
      if (result.errors) throw new Error("expected no errors");

      await expect(result.data.shop.description).resolves.toEqual({ data: "Boards" });
    },
  );

  it("settles a deferred field in each list item and a deferred field nested in another", async () => {
    const streamed = createStreamedResponse();
    streamed.send(
      part({ data: { products: { nodes: [{ id: "1" }, { id: "2" }] } }, hasNext: true }),
    );

    const result = await createClient(vi.fn().mockResolvedValue(streamed.response)).graphql(
      `query { products(first: 2) { nodes { id ... @defer { featuredImage { url ... @defer { altText } } } } } }`,
    );
    if (result.errors) throw new Error("expected no errors");
    const [first, second] = result.data.products.nodes;
    if (!first || !second) throw new Error("expected two products");

    streamed.send(
      part({
        incremental: [
          { path: ["products", "nodes", 1], data: { featuredImage: { url: "b.jpg" } } },
          { path: ["products", "nodes", 0], data: { featuredImage: null } },
        ],
        hasNext: true,
      }),
    );
    await expect(first.featuredImage).resolves.toEqual({ data: null });
    const image = await second.featuredImage;
    if (!image.data) throw new Error("expected an image");
    expect(image.data.url).toBe("b.jpg");

    streamed.send(
      part({
        incremental: [
          { path: ["products", "nodes", 1, "featuredImage"], data: { altText: "Board" } },
        ],
        hasNext: false,
      }),
    );
    streamed.close();
    await expect(image.data.altText).resolves.toEqual({ data: "Board" });
  });

  it.each([
    { name: "a path", path: ["shop", "metafield"] },
    { name: "the object's path", path: ["shop"] },
    { name: "no path", path: undefined },
  ])(
    "resolves a failed deferred fragment to null data with its errors, with $name",
    async ({ path }) => {
      const error = { message: "Access denied for metafield field.", path };
      const streamed = createStreamedResponse();
      streamed.send(part({ data: { shop: { name: "Shop" } }, hasNext: true }));

      const result = await createClient(vi.fn().mockResolvedValue(streamed.response)).graphql(
        `query { shop { name ... @defer { metafield(namespace: "a", key: "b") { value } } } }`,
      );
      if (result.errors) throw new Error("expected no errors");

      streamed.send(
        part({ incremental: [{ path: ["shop"], data: null, errors: [error] }], hasNext: false }),
      );
      streamed.close();

      await expect(result.data.shop.metafield).resolves.toEqual({ data: null, errors: [error] });
    },
  );

  it("settles a deferred field only on the objects whose type its fragment names", async () => {
    const streamed = createStreamedResponse();
    streamed.send(
      part({
        data: {
          nodes: [
            { id: "c", __typename: "Collection" },
            { id: "p", __typename: "Product" },
          ],
        },
        hasNext: true,
      }),
    );

    const result = await createClient(vi.fn().mockResolvedValue(streamed.response)).graphql(
      `query { nodes(ids: ["c", "p"]) { id ... on Product { __typename ... @defer { title } } } }`,
    );
    if (result.errors) throw new Error("expected no errors");
    const [collection, product] = result.data.nodes;
    if (product?.__typename !== "Product") throw new Error("expected a product");

    streamed.send(
      part({ incremental: [{ path: ["nodes", 1], data: { title: "Board" } }], hasNext: false }),
    );
    streamed.close();

    expect(collection).toEqual({ id: "c", __typename: "Collection" });
    await expect(product.title).resolves.toEqual({ data: "Board" });
  });

  it("rejects a deferred field that the response ends without", async () => {
    const streamed = createStreamedResponse();
    streamed.send(part({ data: { shop: { name: "Shop" } }, hasNext: true }));

    const result = await createClient(vi.fn().mockResolvedValue(streamed.response)).graphql(
      `query { shop { name ... @defer { description } } }`,
    );
    if (result.errors) throw new Error("expected no errors");
    streamed.close();

    await expect(result.data.shop.description).rejects.toThrow(StorefrontApiError);
  });

  it.each([
    { name: "alone", incremental: undefined },
    { name: "next to an empty incremental list", incremental: [] },
  ])(
    "fails the fields still on their way with a later part's errors, $name",
    async ({ incremental }) => {
      const error = { message: "Internal error" };
      const streamed = createStreamedResponse();
      streamed.send(part({ data: { shop: { name: "Shop" } }, hasNext: true }));

      const result = await createClient(vi.fn().mockResolvedValue(streamed.response)).graphql(
        `query { shop { name ... @defer { description } } }`,
      );
      if (result.errors) throw new Error("expected no errors");
      streamed.send(part({ incremental, errors: [error], hasNext: false }));
      streamed.close();

      await expect(result.data.shop.description).resolves.toEqual({ data: null, errors: [error] });
    },
  );

  it("treats an empty errors list as no errors", async () => {
    const streamed = createStreamedResponse();
    streamed.send(part({ data: { shop: { name: "Shop" } }, errors: [], hasNext: true }));

    const result = await createClient(vi.fn().mockResolvedValue(streamed.response)).graphql(
      `query { shop { name ... @defer { description } } }`,
    );
    if (result.errors) throw new Error("expected no errors");
    streamed.send(part({ errors: [], hasNext: true }));
    streamed.send(
      part({ incremental: [{ path: ["shop"], data: { description: "Boards" } }], hasNext: false }),
    );
    streamed.close();

    await expect(result.data.shop.description).resolves.toEqual({ data: "Boards" });
  });

  it.each([
    {
      name: "the client timeout",
      expected: StorefrontTimeoutError,
      start: () => ({ options: {}, afterFirstPart: () => {} }),
    },
    {
      name: "the caller's signal",
      expected: DOMException,
      start: () => {
        const controller = new AbortController();
        return { options: { signal: controller.signal }, afterFirstPart: () => controller.abort() };
      },
    },
  ])(
    "rejects a deferred field with the request's error when $name aborts the stream",
    async ({ expected, start }) => {
      const streamed = createStreamedResponse();
      streamed.send(part({ data: { shop: { name: "Shop" } }, hasNext: true }));
      // Like a real fetch, the body errors with the abort reason of the request's signal.
      const fetch = vi.fn((_url: string, init: RequestInit) => {
        init.signal?.addEventListener("abort", () => streamed.fail(init.signal?.reason));
        return Promise.resolve(streamed.response);
      });
      const { options, afterFirstPart } = start();

      const result = await createClient(fetch, { defaultTimeoutInMs: 20 }).graphql(
        `query { shop { name ... @defer { description } } }`,
        options,
      );
      if (result.errors) throw new Error("expected no errors");
      afterFirstPart();

      await expect(result.data.shop.description).rejects.toBeInstanceOf(expected);
    },
  );

  it("does not report an unhandled rejection for a deferred field that nobody awaits", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const streamed = createStreamedResponse();
    streamed.send(part({ data: { shop: { name: "Shop" } }, hasNext: true }));

    await createClient(vi.fn().mockResolvedValue(streamed.response)).graphql(
      `query { shop { name ... @defer { description } } }`,
    );
    streamed.fail(new TypeError("network lost"));
    await new Promise((resolve) => setTimeout(resolve, 10));

    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("logs and ignores a deferred part that matches no deferred field", async () => {
    const logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    };
    configureLogging({ logger });
    const streamed = createStreamedResponse();
    streamed.send(part({ data: { shop: { name: "Shop" } }, hasNext: true }));

    const result = await createClient(vi.fn().mockResolvedValue(streamed.response)).graphql(
      `query { shop { name ... @defer { description } } }`,
    );
    if (result.errors) throw new Error("expected no errors");
    streamed.send(
      part({ incremental: [{ path: ["shop"], data: { brand: null } }], hasNext: true }),
    );
    streamed.send(
      part({ incremental: [{ path: ["shop"], data: { description: "Boards" } }], hasNext: false }),
    );
    streamed.close();

    await expect(result.data.shop.description).resolves.toEqual({ data: "Boards" });
    expect(logger.warn).toHaveBeenCalledWith(
      "ignored a deferred part that matches no deferred field",
      { scope: "storefront-api", path: ["shop"] },
    );
  });

  it("keeps a nested deferred field of one type off another type's field of the same key", async () => {
    const streamed = createStreamedResponse();
    streamed.send(
      part({
        data: {
          nodes: [
            { __typename: "Collection", seo: { title: "Boards" } },
            { __typename: "Product", seo: {} },
          ],
        },
        hasNext: true,
      }),
    );

    const result = await createClient(vi.fn().mockResolvedValue(streamed.response)).graphql(
      `query { nodes(ids: ["c", "p"]) { ... on Collection { __typename seo { title } } ... on Product { __typename seo { ... @defer { title } } } } }`,
    );
    if (result.errors) throw new Error("expected no errors");
    const [collection, product] = result.data.nodes;
    if (collection?.__typename !== "Collection" || product?.__typename !== "Product") {
      throw new Error("expected a collection and a product");
    }

    streamed.send(
      part({
        incremental: [{ path: ["nodes", 1, "seo"], data: { title: "Board" } }],
        hasNext: false,
      }),
    );
    streamed.close();

    expect(collection.seo.title).toBe("Boards");
    await expect(product.seo.title).resolves.toEqual({ data: "Board" });
  });

  it.each([
    {
      name: "one JSON body",
      response: () => Response.json({ data: { shop: { name: "Shop", description: "Boards" } } }),
    },
    {
      name: "the first part",
      response: () => {
        const streamed = createStreamedResponse();
        streamed.send(
          part({ data: { shop: { name: "Shop", description: "Boards" } }, hasNext: false }),
        );
        streamed.close();
        return streamed.response;
      },
    },
  ])(
    "resolves a deferred field that the Storefront API answers inline, in $name",
    async ({ response }) => {
      const result = await createClient(vi.fn().mockResolvedValue(response())).graphql(
        `query { shop { name ... @defer { description } } }`,
      );
      if (result.errors) throw new Error("expected no errors");

      await expect(result.data.shop.description).resolves.toEqual({ data: "Boards" });
    },
  );

  it("rejects a deferred field that a single JSON body leaves out", async () => {
    const response = Response.json({ data: { shop: { name: "Shop" } } });

    const result = await createClient(vi.fn().mockResolvedValue(response)).graphql(
      `query { shop { name ... @defer { description } } }`,
    );
    if (result.errors) throw new Error("expected no errors");

    await expect(result.data.shop.description).rejects.toThrow(StorefrontApiError);
  });

  it("keeps the object's prototype for a deferred field aliased `__proto__`", async () => {
    const streamed = createStreamedResponse();
    streamed.send(part({ data: { shop: { name: "Shop" } }, hasNext: true }));

    const result = await createClient(vi.fn().mockResolvedValue(streamed.response)).graphql(
      `query { shop { name ... @defer { __proto__: description } } }`,
    );
    if (result.errors) throw new Error("expected no errors");
    const shop: object = result.data.shop;

    expect(Object.getPrototypeOf(shop)).toBe(Object.prototype);
    expect(Object.hasOwn(shop, "__proto__")).toBe(true);
    streamed.close();
  });

  it.each([
    [
      "a string argument",
      `query { shop { metafield(namespace: "{ ... @defer { a b } }", key: "k") { value } ... @defer { description } } }`,
    ],
    [
      "a block string",
      `query { shop { metafield(namespace: """a "b } { @defer""", key: "k") { value } ... @defer { description } } }`,
    ],
    [
      "a comment",
      `query { shop { # ... @defer { a b }
      ... @defer { description } } }`,
    ],
    [
      "a fragment spread whose name starts with `on`",
      `query { shop { ...onShop ... @defer { description } } } fragment onShop on Shop { name }`,
    ],
    [
      "an escaped triple quote in a block string",
      `query { shop { metafield(namespace: """x\\""" } y""", key: "k") { value } ... @defer { description } } }`,
    ],
    [
      "aliases and fields named like keywords",
      `query ($x: Int) { on: shop { fragment: name } shop { query: name ... @defer { description } } }`,
    ],
    [
      "variable definitions and directives",
      `query Q($ids: [ID!] = ["a", "b"], $first: Int = -1) @inContext(country: US, preferences: { a: [1.5e3] }) { shop { ... @defer { description } } }`,
    ],
  ])("reads the @defer past %s", async (_name, query) => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ data: { shop: { description: "Boards" } } }));

    const result = await createClient(fetch).graphql(query);
    // The table's queries are plain strings, so TypeScript can't infer the result.
    const data = result.data as unknown as { shop: { description: unknown } };

    await expect(data.shop.description).resolves.toEqual({ data: "Boards" });
  });

  it("sends a document with @defer that doesn't parse, for the Storefront API to report", async () => {
    const logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    };
    configureLogging({ logger });
    const errors = [{ message: "Syntax Error: Expected Name, found <EOF>." }];
    const fetch = vi.fn().mockResolvedValue(Response.json({ errors }));

    const result = await createClient(fetch).graphql(`query { shop { ... @defer { name }`);

    expect(result.errors).toEqual(errors);
    expect(logger.warn).toHaveBeenCalledWith(
      "couldn't read a document with @defer, so its response won't stream",
      expect.objectContaining({ scope: "storefront-api", error: expect.any(SyntaxError) }),
    );
  });

  it("returns GraphQL errors that the Storefront API answers without streaming", async () => {
    const errors = [{ message: "Field 'nope' doesn't exist on type 'Shop'" }];
    const fetch = vi.fn().mockResolvedValue(Response.json({ errors }));

    const result = await createClient(fetch).graphql(
      `query { shop { name ... @defer { description } } }`,
    );

    expect(result.errors).toEqual(errors);
  });

  it.each([
    ["a fragment spread", `query { shop { ...F @defer } } fragment F on Shop { name }`],
    ["a type condition", `query { shop { ... on Shop @defer { name } } }`],
    ["the `if` argument", `query { shop { ... @defer(if: true) { name } } }`],
    ["more than one field", `query { shop { ... @defer { name description } } }`],
    ["`@include`", `query($x: Boolean!) { shop { ... @defer @include(if: $x) { name } } }`],
    ["`@skip` on its field", `query($x: Boolean!) { shop { ... @defer { name @skip(if: $x) } } }`],
    [
      "a typed fragment without `__typename`",
      `query { nodes(ids: []) { ... on Product { ... @defer { title } } } }`,
    ],
    [
      "`@include` on an inline fragment around it",
      `query($x: Boolean!) { shop { ... @include(if: $x) { ... @defer { description } } } }`,
    ],
    [
      "`@skip` on a fragment spread around it",
      `query($x: Boolean!) { shop { ...F @skip(if: $x) } } fragment F on Shop { __typename ... @defer { description } }`,
    ],
    [
      "`@include` on an inline fragment around a fragment spread around it",
      `query($x: Boolean!) { shop { ... @include(if: $x) { ...F } } } fragment F on Shop { __typename ... @defer { description } }`,
    ],
    [
      "a response key that another selection uses, inside a deferred field",
      `query { ... @defer { products(first: 1) { nodes { seo { title } ... on Product { __typename seo { ... @defer { title } } } } } } }`,
    ],
    [
      "`@include` on a field around it",
      `query($x: Boolean!) { shop { brand @include(if: $x) { ... @defer { slogan } } brand { shortDescription } } }`,
    ],
    [
      "`@include` on an inline fragment around a field around it",
      `query($x: Boolean!) { shop { ... @include(if: $x) { brand { ... @defer { slogan } } } brand { shortDescription } } }`,
    ],
    [
      "a typed fragment whose `__typename` is conditional",
      `query($x: Boolean!) { nodes(ids: []) { ... on Product { __typename @include(if: $x) ... @defer { title } } } }`,
    ],
    [
      "a fragment on an interface around it",
      `query { nodes(ids: []) { ... on HasMetafields { __typename ... @defer { metafield(namespace: "a", key: "b") { value } } } } }`,
    ],
    [
      "a response key that a fragment on an interface uses",
      `query { nodes(ids: []) { ... on Node { id } ... on Product { __typename ... @defer { id } } } }`,
    ],
    [
      "a response key that a fragment on an interface uses, through a fragment spread",
      `query { nodes(ids: []) { ... on Node { id } ...ProductFields } } fragment ProductFields on Product { __typename ... @defer { id } }`,
    ],
    [
      "a response key that a fragment on an interface uses, under the same field",
      `query { nodes(ids: []) { ... on HasMetafields { metafield(namespace: "a", key: "b") { value } } ... on Product { __typename metafield(namespace: "a", key: "b") { ... @defer { value } } } } }`,
    ],
    [
      "a typed fragment without `__typename` around the field that holds it",
      `query { nodes(ids: []) { ... on Product { seo { ... @defer { title } } } } }`,
    ],
    [
      "a response key that another selection of the same object uses",
      `query { products(first: 1) { nodes { seo { title } ... on Product { __typename seo { ... @defer { title } } } } } }`,
    ],
    ["a response key that another field uses", `query { shop { name ... @defer { name } } }`],
  ])("throws before fetching a @defer with %s", async (_name, query) => {
    const fetch = vi.fn();

    await expect(createClient(fetch).graphql(query)).rejects.toThrow(
      expect.objectContaining({ name: "StorefrontDeferRuleError" }),
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    `query($x: Boolean!) { shop { brand { ... @defer { slogan } } brand @include(if: $x) { shortDescription } } }`,
    `query($x: Boolean!) { shop { brand @include(if: $x) { shortDescription } brand { ... @defer { slogan } } } }`,
  ])("sends a @defer next to a conditional selection that doesn't hold it: %s", async (query) => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ data: null, errors: [{ message: "x" }] }));

    await createClient(fetch).graphql(query);

    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    `query { nodes(ids: []) { ... on Product { ... on Node { id } } ... on Collection { __typename ... @defer { id } } } }`,
    `query { nodes(ids: []) { ... on Product { ...NodeId } ... on Collection { __typename ... @defer { id } } } } fragment NodeId on Node { id }`,
  ])(
    "sends a @defer next to a field of a type it can't share an object with: %s",
    async (query) => {
      const fetch = vi
        .fn()
        .mockResolvedValue(Response.json({ data: null, errors: [{ message: "x" }] }));

      await createClient(fetch).graphql(query);

      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("throws before fetching a query with @defer and a cache strategy", async () => {
    const fetch = vi.fn();
    const cache = { get: () => undefined, set: () => {} };

    await expect(
      createClient(fetch, { cache }).graphql(`query { shop { name ... @defer { description } } }`, {
        // @ts-expect-error — the types reject this too; the runtime guards untyped callers.
        cache: Cache.long(),
      }),
    ).rejects.toThrow("can't pass a cache strategy");
    expect(fetch).not.toHaveBeenCalled();
  });
});
