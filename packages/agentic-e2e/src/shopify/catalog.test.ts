import { afterEach, describe, expect, it, vi } from "vitest";

import {
  collectionUrl,
  FILTER_CHECK_LIMIT,
  homeUrl,
  normalizeSearchText,
  PAGE_LIMIT,
  pinCollectionFilter,
  pinCollectionProduct,
  pinNonDefaultVariant,
  pinSearchProduct,
  pinVariant,
  pinVariantWithTwoUnits,
  productUrl,
  STOCK_CHECK_LIMIT,
} from "./catalog.ts";
import { fakeFetch, type FakeResponse } from "./fake-fetch.ts";
import { MAX_STRING } from "./standard-events.ts";
import type { StorefrontLocale } from "./storefront.ts";

// Every test runs the real Hydrogen public client. Only `fetch` is fake.
const STOREFRONT_URL = new URL("https://shop.example/");
const CA_FR: StorefrontLocale = { country: "CA", language: "FR" };
const signal = new AbortController().signal;

type Variant = { id: string; availableForSale: boolean } | null;

function product(handle: string, variant: Variant, requiresSellingPlan = false) {
  return {
    title: `Title ${handle}`,
    handle,
    requiresSellingPlan,
    selectedOrFirstAvailableVariant:
      variant === null ? null : { ...variant, selectedOptions: [{ name: "Size", value: "M" }] },
  };
}

function available(handle: string) {
  return product(handle, {
    id: `gid://shopify/ProductVariant/${handle}`,
    availableForSale: true,
  });
}

function page(
  nodes: unknown[],
  pageInfo: { hasNextPage: boolean; endCursor: string | null } = {
    hasNextPage: false,
    endCursor: null,
  },
) {
  return { body: { data: { products: { pageInfo, nodes } } } };
}

function stubFetch(responses: FakeResponse[]) {
  const fake = fakeFetch(responses);
  vi.stubGlobal("fetch", fake.fetch);
  return fake.requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pinVariant", () => {
  it("sends the discovered context with an explicit @inContext", async () => {
    const requests = stubFetch([page([available("board")])]);

    await pinVariant(STOREFRONT_URL, CA_FR, signal);

    expect(requests[0]?.url).toMatch(/^https:\/\/shop\.example\/api\/[^/]+\/graphql\.json$/);
    expect(requests[0]?.query).toContain(
      "@inContext(country: $storefrontCountry, language: $storefrontLanguage)",
    );
    expect(requests[0]?.variables).toEqual({
      first: 50,
      after: null,
      storefrontCountry: "CA",
      storefrontLanguage: "FR",
    });
  });

  // Storefront API language codes that Hydrogen's shared `ShopifyLanguageCode` leaves out.
  it.each(["LA", "SH", "MO"] as const)("sends the language code %s unchanged", async (language) => {
    const requests = stubFetch([page([available("board")])]);

    await pinVariant(STOREFRONT_URL, { country: "CA", language }, signal);

    expect(requests[0]?.query).toContain(
      "@inContext(country: $storefrontCountry, language: $storefrontLanguage)",
    );
    expect(requests[0]?.variables).toEqual({
      first: 50,
      after: null,
      storefrontCountry: "CA",
      storefrontLanguage: language,
    });
  });

  it("pins the first eligible product and passes over ineligible ones", async () => {
    stubFetch([
      page([
        product("subscription", { id: "v1", availableForSale: true }, true),
        product("no-variant", null),
        product("sold-out", { id: "v3", availableForSale: false }),
        available("first"),
        available("second"),
      ]),
    ]);

    await expect(pinVariant(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "pinned",
      pinned: {
        productHandle: "first",
        productTitle: "Title first",
        variantId: "gid://shopify/ProductVariant/first",
        selectedOptions: [{ name: "Size", value: "M" }],
      },
    });
  });

  it("follows the pagination cursor and keeps the context on every page", async () => {
    const requests = stubFetch([
      page([product("sold-out", { id: "v1", availableForSale: false })], {
        hasNextPage: true,
        endCursor: "cursor-1",
      }),
      page([available("later")]),
    ]);

    const pin = await pinVariant(STOREFRONT_URL, { country: "CA", language: "LA" }, signal);

    expect(pin.status === "pinned" && pin.pinned.productHandle).toBe("later");
    expect(requests.map((request) => request.variables)).toEqual([
      { first: 50, after: null, storefrontCountry: "CA", storefrontLanguage: "LA" },
      { first: 50, after: "cursor-1", storefrontCountry: "CA", storefrontLanguage: "LA" },
    ]);
  });

  it("skips when the catalog was searched to the end", async () => {
    stubFetch([page([])]);

    await expect(pinVariant(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason: "No eligible variant: the catalog was searched to the end.",
    });
  });

  it("throws when pagination returns no cursor", async () => {
    stubFetch([page([], { hasNextPage: true, endCursor: null })]);

    await expect(pinVariant(STOREFRONT_URL, CA_FR, signal)).rejects.toThrow(
      "Catalog pagination returned no cursor after page 1.",
    );
  });

  it("skips when the page limit is reached", async () => {
    const requests = stubFetch(
      Array.from({ length: PAGE_LIMIT }, (_, index) =>
        page([], { hasNextPage: true, endCursor: `cursor-${index + 1}` }),
      ),
    );

    await expect(pinVariant(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason: "No eligible variant: the 5-page limit was reached (50 products per page).",
    });
    expect(requests).toHaveLength(PAGE_LIMIT);
  });

  it("throws on GraphQL errors", async () => {
    stubFetch([{ body: { data: null, errors: [{ message: "Bad country" }] } }]);

    await expect(pinVariant(STOREFRONT_URL, CA_FR, signal)).rejects.toThrow(
      "GraphQL errors: Bad country",
    );
  });

  it("throws on a bad shape", async () => {
    const { requiresSellingPlan: _dropped, ...withoutSellingPlan } = available("board");
    stubFetch([page([withoutSellingPlan])]);

    await expect(pinVariant(STOREFRONT_URL, CA_FR, signal)).rejects.toThrow(
      "Invalid response data: products.nodes.0.requiresSellingPlan: ",
    );
  });
});

type ChoiceVariant = { id: string; availableForSale: boolean };

/** A product for the variant choice query. `defaultId` is its `selectedOrFirstAvailableVariant`. */
function choiceProduct(
  handle: string,
  defaultId: string | null,
  variants: ChoiceVariant[],
  requiresSellingPlan = false,
) {
  return {
    title: `Title ${handle}`,
    handle,
    requiresSellingPlan,
    selectedOrFirstAvailableVariant: defaultId === null ? null : { id: defaultId },
    variants: {
      nodes: variants.map((variant) => ({
        ...variant,
        selectedOptions: [{ name: "Size", value: `size-${variant.id}` }],
      })),
    },
  };
}

/** Two available variants: `<handle>-default`, the default, then `<handle>-other`. */
function choosable(handle: string) {
  return choiceProduct(handle, `${handle}-default`, [
    { id: `${handle}-default`, availableForSale: true },
    { id: `${handle}-other`, availableForSale: true },
  ]);
}

describe("pinNonDefaultVariant", () => {
  it("sends first, after, variants, and the discovered context with an explicit @inContext", async () => {
    const requests = stubFetch([page([choosable("board")])]);

    await pinNonDefaultVariant(STOREFRONT_URL, CA_FR, signal);

    expect(requests[0]?.url).toMatch(/^https:\/\/shop\.example\/api\/[^/]+\/graphql\.json$/);
    expect(requests[0]?.query).toContain("query AgenticE2EVariantChoice(");
    expect(requests[0]?.query).toContain(
      "@inContext(country: $storefrontCountry, language: $storefrontLanguage)",
    );
    expect(requests[0]?.query).toContain("variants(first: $variants)");
    expect(requests[0]?.variables).toEqual({
      first: 50,
      after: null,
      variants: 10,
      storefrontCountry: "CA",
      storefrontLanguage: "FR",
    });
  });

  it("pins the first available variant that is not the default", async () => {
    stubFetch([
      page([
        choiceProduct("board", "v1", [
          { id: "v1", availableForSale: true },
          { id: "v2", availableForSale: false },
          { id: "v3", availableForSale: true },
          { id: "v4", availableForSale: true },
        ]),
      ]),
    ]);

    await expect(pinNonDefaultVariant(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "pinned",
      pinned: {
        productHandle: "board",
        productTitle: "Title board",
        variantId: "v3",
        selectedOptions: [{ name: "Size", value: "size-v3" }],
      },
    });
  });

  it("does not take the first variant in the list when it is not the default", async () => {
    stubFetch([
      page([
        choiceProduct("board", "v2", [
          { id: "v1", availableForSale: true },
          { id: "v2", availableForSale: true },
        ]),
      ]),
    ]);

    const pin = await pinNonDefaultVariant(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.variantId).toBe("v1");
  });

  it("does not take the default when it is not the first variant in the list", async () => {
    stubFetch([
      page([
        choiceProduct("board", "v2", [
          { id: "v1", availableForSale: false },
          { id: "v2", availableForSale: true },
          { id: "v3", availableForSale: true },
        ]),
      ]),
    ]);

    const pin = await pinNonDefaultVariant(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.variantId).toBe("v3");
  });

  it("passes over ineligible products and pins the next eligible one", async () => {
    stubFetch([
      page([
        choiceProduct("one-available", "a1", [
          { id: "a1", availableForSale: true },
          { id: "a2", availableForSale: false },
        ]),
        choiceProduct(
          "subscription",
          "s1",
          [
            { id: "s1", availableForSale: true },
            { id: "s2", availableForSale: true },
          ],
          true,
        ),
        choiceProduct("no-default", null, [
          { id: "n1", availableForSale: true },
          { id: "n2", availableForSale: true },
        ]),
        choosable("first"),
        choosable("second"),
      ]),
    ]);

    const pin = await pinNonDefaultVariant(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.variantId).toBe("first-other");
  });

  it.each([
    {
      case: "only one available variant",
      product: choiceProduct("board", "v1", [
        { id: "v1", availableForSale: true },
        { id: "v2", availableForSale: false },
      ]),
    },
    {
      case: "a selling plan requirement",
      product: choiceProduct(
        "board",
        "v1",
        [
          { id: "v1", availableForSale: true },
          { id: "v2", availableForSale: true },
        ],
        true,
      ),
    },
    {
      case: "a null default",
      product: choiceProduct("board", null, [
        { id: "v1", availableForSale: true },
        { id: "v2", availableForSale: true },
      ]),
    },
  ])("skips a product with $case", async ({ product: candidate }) => {
    stubFetch([page([candidate])]);

    await expect(pinNonDefaultVariant(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason:
        "No product with at least 2 variants available for sale: the catalog was searched to the end.",
    });
  });

  it("follows the pagination cursor and keeps the variables on every page", async () => {
    const requests = stubFetch([
      page([choiceProduct("single", "v1", [{ id: "v1", availableForSale: true }])], {
        hasNextPage: true,
        endCursor: "cursor-1",
      }),
      page([choosable("later")]),
    ]);

    const pin = await pinNonDefaultVariant(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.variantId).toBe("later-other");
    expect(requests.map((request) => request.variables)).toEqual([
      { first: 50, after: null, variants: 10, storefrontCountry: "CA", storefrontLanguage: "FR" },
      {
        first: 50,
        after: "cursor-1",
        variants: 10,
        storefrontCountry: "CA",
        storefrontLanguage: "FR",
      },
    ]);
  });

  it("skips when the page limit is reached", async () => {
    const requests = stubFetch(
      Array.from({ length: PAGE_LIMIT }, (_, index) =>
        page([], { hasNextPage: true, endCursor: `cursor-${index + 1}` }),
      ),
    );

    await expect(pinNonDefaultVariant(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason:
        "No product with at least 2 variants available for sale: the 5-page limit was reached (50 products per page).",
    });
    expect(requests).toHaveLength(PAGE_LIMIT);
  });

  it("throws on a bad shape", async () => {
    const { variants: _dropped, ...withoutVariants } = choosable("board");
    stubFetch([page([withoutVariants])]);

    await expect(pinNonDefaultVariant(STOREFRONT_URL, CA_FR, signal)).rejects.toThrow(
      "Invalid response data: products.nodes.0.variants: ",
    );
  });
});

/** A `cartCreate` answer: one line of `variantId` with `quantity`, and `userErrors`. */
function cart(
  variantId: string,
  quantity: number,
  userErrors: Array<{ code: string | null; message: string }> = [],
) {
  return {
    body: {
      data: {
        cartCreate: {
          cart: { lines: { nodes: [{ quantity, merchandise: { id: variantId } }] } },
          userErrors,
        },
      },
    },
  };
}

const variantOf = (handle: string) => `gid://shopify/ProductVariant/${handle}`;

describe("pinVariantWithTwoUnits", () => {
  it("pins the first eligible variant after one tokenless cartCreate with 2 units, the context, and no cart ID or checkout URL", async () => {
    const requests = stubFetch([
      page([product("sold-out", { id: "v1", availableForSale: false }), available("board")]),
      cart(variantOf("board"), 2),
    ]);

    await expect(pinVariantWithTwoUnits(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "pinned",
      pinned: {
        productHandle: "board",
        productTitle: "Title board",
        variantId: variantOf("board"),
        selectedOptions: [{ name: "Size", value: "M" }],
      },
    });
    // The same catalog query as pinVariant, then one cartCreate.
    expect(requests).toHaveLength(2);
    expect(requests[0]?.query).toContain("query AgenticE2ECatalog(");
    const [, check] = requests;
    expect(check?.url).toMatch(/^https:\/\/shop\.example\/api\/[^/]+\/graphql\.json$/);
    expect(check?.query).toMatch(/^mutation AgenticE2EStockCheck\(/);
    expect(check?.query).toContain(
      "@inContext(country: $storefrontCountry, language: $storefrontLanguage)",
    );
    expect(check?.query).toContain("userErrors { code message }");
    expect(check?.query).not.toMatch(/checkoutUrl|cart \{ id/);
    expect(check?.variables).toEqual({
      lines: [{ merchandiseId: variantOf("board"), quantity: 2 }],
      storefrontCountry: "CA",
      storefrontLanguage: "FR",
    });
    expect(check?.headers.has("x-shopify-storefront-access-token")).toBe(false);
    expect(check?.headers.has("shopify-storefront-private-token")).toBe(false);
  });

  it.each([
    {
      // Over stock: a lower quantity and no userErrors (a warning only).
      case: "fewer units, with no user errors",
      answer: cart(variantOf("first"), 1),
    },
    {
      case: "cart user errors",
      answer: cart(variantOf("first"), 2, [{ code: "INVALID", message: "No" }]),
    },
    {
      case: "a line of another variant",
      answer: cart(variantOf("other"), 2),
    },
    {
      case: "no cart",
      answer: { body: { data: { cartCreate: { cart: null, userErrors: [] } } } },
    },
  ])("rejects a candidate for $case and tries the next one", async ({ answer }) => {
    stubFetch([
      page([available("first"), available("second")]),
      answer,
      cart(variantOf("second"), 2),
    ]);

    const pin = await pinVariantWithTwoUnits(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.productHandle).toBe("second");
  });

  it("follows the pagination cursor, and counts the checks over pages", async () => {
    const requests = stubFetch([
      page([available("a"), available("b")], { hasNextPage: true, endCursor: "cursor-1" }),
      cart(variantOf("a"), 1),
      cart(variantOf("b"), 1),
      page([available("c")]),
      cart(variantOf("c"), 1),
    ]);

    await expect(pinVariantWithTwoUnits(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason:
        "No variant could be added to a cart with 2 units (3 eligible variants checked): the catalog was searched to the end.",
    });
    expect(requests[3]?.variables).toMatchObject({ after: "cursor-1" });
  });

  it("skips with the count after the check limit, and reads no further page", async () => {
    const handles = ["a", "b", "c", "d", "e", "f"];
    const requests = stubFetch([
      page(handles.map(available), { hasNextPage: true, endCursor: "cursor-1" }),
      ...handles.slice(0, STOCK_CHECK_LIMIT).map((handle) => cart(variantOf(handle), 1)),
    ]);

    await expect(pinVariantWithTwoUnits(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason:
        "No variant could be added to a cart with 2 units (5 eligible variants checked): the 5-variant check limit was reached.",
    });
    // One catalog page and 5 checks.
    expect(requests).toHaveLength(1 + STOCK_CHECK_LIMIT);
  });

  it("says 1 variant when one was checked", async () => {
    stubFetch([page([available("a")]), cart(variantOf("a"), 1)]);

    await expect(pinVariantWithTwoUnits(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason:
        "No variant could be added to a cart with 2 units (1 eligible variant checked): the catalog was searched to the end.",
    });
  });

  it("skips with the pinVariant reason, and sends no cartCreate, when no variant is eligible", async () => {
    const requests = stubFetch([
      page([product("sold-out", { id: "v1", availableForSale: false })]),
    ]);

    await expect(pinVariantWithTwoUnits(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason: "No eligible variant: the catalog was searched to the end.",
    });
    expect(requests).toHaveLength(1);
  });

  it("passes the caller's signal to the stock check, and sends no further cartCreate after an abort", async () => {
    const interrupt = new AbortController();
    // The first stock check gets no answer until its signal aborts.
    const requests = stubFetch([
      page([available("a"), available("b")]),
      { pending: true },
      cart(variantOf("b"), 2),
    ]);

    const pinning = pinVariantWithTwoUnits(STOREFRONT_URL, CA_FR, interrupt.signal);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const [, check] = requests;
    expect(check?.query).toMatch(/^mutation AgenticE2EStockCheck\(/);
    expect(check?.signal?.aborted).toBe(false);
    interrupt.abort();

    // The request in flight gets the abort, the pin rejects, and no second cartCreate is sent.
    expect(check?.signal?.aborted).toBe(true);
    await expect(pinning).rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toHaveLength(2);
  });

  it("throws on a bad cartCreate shape", async () => {
    stubFetch([page([available("board")]), { body: { data: { cartCreate: null } } }]);

    await expect(pinVariantWithTwoUnits(STOREFRONT_URL, CA_FR, signal)).rejects.toThrow(
      "Invalid response data: cartCreate: ",
    );
  });
});

describe("productUrl", () => {
  it.each([
    ["https://shop.example/?q=1#top", "https://shop.example/products/board"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000/products/board"],
  ])("builds the product URL for %s", (input, expected) => {
    expect(productUrl(new URL(input), "board").href).toBe(expected);
  });

  it("encodes the handle", () => {
    expect(productUrl(new URL("https://shop.example"), "a/b c").href).toBe(
      "https://shop.example/products/a%2Fb%20c",
    );
  });
});

type CollectionProduct = { handle: string; title: string; availableForSale: boolean };

function collectionProduct(handle: string, fields: Partial<CollectionProduct> = {}) {
  return { handle, title: `Title ${handle}`, availableForSale: true, ...fields };
}

function collection(handle: string, products: CollectionProduct[]) {
  return { handle, products: { nodes: products } };
}

function collectionsAnswer(nodes: unknown[]) {
  return { body: { data: { collections: { nodes } } } };
}

describe("pinCollectionProduct", () => {
  it("sends the collection and product counts and the discovered context with an explicit @inContext", async () => {
    const requests = stubFetch([
      collectionsAnswer([collection("frontpage", [collectionProduct("board")])]),
    ]);

    await pinCollectionProduct(STOREFRONT_URL, { country: "CA", language: "LA" }, signal);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toMatch(/^https:\/\/shop\.example\/api\/[^/]+\/graphql\.json$/);
    expect(requests[0]?.query).toContain("query AgenticE2ECollectionProduct(");
    expect(requests[0]?.query).toContain(
      "@inContext(country: $storefrontCountry, language: $storefrontLanguage)",
    );
    expect(requests[0]?.query).toContain("collections(first: $collections)");
    // No filter and no sort key: the collection's default order.
    expect(requests[0]?.query).toContain("products(first: $products) {");
    expect(requests[0]?.variables).toEqual({
      collections: 20,
      products: 50,
      storefrontCountry: "CA",
      storefrontLanguage: "LA",
    });
  });

  it("pins the first eligible product of the first collection that has one", async () => {
    stubFetch([
      collectionsAnswer([
        collection("empty", []),
        collection("frontpage", [
          collectionProduct("sold-out", { availableForSale: false }),
          collectionProduct("board"),
          collectionProduct("tee"),
        ]),
        collection("later", [collectionProduct("mug")]),
      ]),
    ]);

    await expect(pinCollectionProduct(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "pinned",
      pinned: {
        collectionHandle: "frontpage",
        productHandle: "board",
        productTitle: "Title board",
      },
    });
  });

  it("passes over a collection whose only available product has a duplicate title", async () => {
    stubFetch([
      collectionsAnswer([
        collection("duplicates", [
          collectionProduct("board", { title: "Board" }),
          // The duplicate is not available, but its title still makes "Board" ambiguous.
          collectionProduct("board-old", { title: "Board", availableForSale: false }),
        ]),
        collection("frontpage", [collectionProduct("tee")]),
      ]),
    ]);

    await expect(pinCollectionProduct(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "pinned",
      pinned: { collectionHandle: "frontpage", productHandle: "tee", productTitle: "Title tee" },
    });
  });

  it("passes over products with a duplicate title within the same collection", async () => {
    stubFetch([
      collectionsAnswer([
        collection("frontpage", [
          collectionProduct("board", { title: "Board" }),
          collectionProduct("board-2", { title: "Board" }),
          collectionProduct("tee"),
        ]),
      ]),
    ]);

    const pin = await pinCollectionProduct(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.productHandle).toBe("tee");
  });

  it("skips with the number of searched collections when no collection is eligible", async () => {
    stubFetch([
      collectionsAnswer([
        collection("sold-out", [collectionProduct("board", { availableForSale: false })]),
        collection("empty", []),
        collection("duplicates", [
          collectionProduct("a", { title: "Same" }),
          collectionProduct("b", { title: "Same" }),
        ]),
      ]),
    ]);

    await expect(pinCollectionProduct(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason:
        "No collection has a product that is available for sale and has a unique title among its first 50 products (3 collections searched).",
    });
  });

  it.each([
    { nodes: [], searched: "0 collections searched" },
    { nodes: [collection("empty", [])], searched: "1 collection searched" },
  ])("skips with $searched", async ({ nodes, searched }) => {
    stubFetch([collectionsAnswer(nodes)]);

    await expect(pinCollectionProduct(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason: `No collection has a product that is available for sale and has a unique title among its first 50 products (${searched}).`,
    });
  });

  it("throws on GraphQL errors", async () => {
    stubFetch([{ body: { data: null, errors: [{ message: "Bad country" }] } }]);

    await expect(pinCollectionProduct(STOREFRONT_URL, CA_FR, signal)).rejects.toThrow(
      "GraphQL errors: Bad country",
    );
  });

  it("throws on a bad shape", async () => {
    const { availableForSale: _dropped, ...withoutAvailability } = collectionProduct("board");
    stubFetch([
      collectionsAnswer([{ handle: "frontpage", products: { nodes: [withoutAvailability] } }]),
    ]);

    await expect(pinCollectionProduct(STOREFRONT_URL, CA_FR, signal)).rejects.toThrow(
      "Invalid response data: collections.nodes.0.products.nodes.0.availableForSale: ",
    );
  });
});

type FilterValue = { label: string; count: number; input: string };
type Filter = { label: string; type: string; values: FilterValue[] };

function filterValue(label: string, count: number, input: unknown = { tag: label }): FilterValue {
  return { label, count, input: typeof input === "string" ? input : JSON.stringify(input) };
}

function listFilter(label: string, values: FilterValue[], type = "LIST"): Filter {
  return { label, type, values };
}

/** A collection with `products` product IDs and `filters`. */
function filteredCollection(handle: string, products: number, filters: Filter[]) {
  return {
    handle,
    products: {
      nodes: Array.from({ length: products }, (_, index) => ({
        id: `gid://shopify/Product/${index}`,
      })),
      filters,
    },
  };
}

/** The answer of the filtered product check: `nodes` products, and a next page or not. */
function checkAnswer(nodes: number, hasNextPage = false) {
  return {
    body: {
      data: {
        collection: {
          products: {
            pageInfo: { hasNextPage },
            nodes: Array.from({ length: nodes }, (_, index) => ({
              id: `gid://shopify/Product/${index}`,
            })),
          },
        },
      },
    },
  };
}

describe("pinCollectionFilter", () => {
  it("reads the collection filters, then checks the candidate with a filtered product query, in the discovered context", async () => {
    const input = { variantOption: { name: "color", value: "Blue" } };
    const requests = stubFetch([
      collectionsAnswer([
        filteredCollection("frontpage", 5, [listFilter("Color", [filterValue("Blue", 2, input)])]),
      ]),
      checkAnswer(2),
    ]);

    await expect(pinCollectionFilter(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "pinned",
      pinned: {
        collectionHandle: "frontpage",
        filterLabel: "Color",
        valueLabel: "Blue",
        productFilter: input,
        count: 2,
      },
    });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.query).toContain(
        "@inContext(country: $storefrontCountry, language: $storefrontLanguage)",
      );
    }
    expect(requests[0]?.variables).toEqual({
      collections: 20,
      products: 50,
      storefrontCountry: "CA",
      storefrontLanguage: "FR",
    });
    expect(requests[1]?.query).toContain("products(first: $first, filters: $filters)");
    expect(requests[1]?.variables).toEqual({
      handle: "frontpage",
      first: 3,
      filters: [input],
      storefrontCountry: "CA",
      storefrontLanguage: "FR",
    });
  });

  // Each row adds one value with count 1 that is not eligible next to an eligible value with
  // count 2: the pin is the eligible value.
  it.each([
    [
      "availability",
      [listFilter("Availability", [filterValue("In stock", 1, { available: true })])],
    ],
    [
      "a BOOLEAN filter",
      [
        listFilter(
          "No tax",
          [
            filterValue("Yes", 1, {
              variantMetafield: { namespace: "f", key: "no_tax", value: "true" },
            }),
          ],
          "BOOLEAN",
        ),
      ],
    ],
    [
      "a taxonomy metafield",
      [
        listFilter("Fabric", [
          filterValue("Cotton", 1, {
            taxonomyMetafield: { namespace: "shopify", key: "fabric", value: "gid://x" },
          }),
        ]),
      ],
    ],
    ["an input that is not JSON", [listFilter("Broken", [filterValue("Value", 1, "{")])]],
    [
      "a filter string longer than the recorder keeps",
      [listFilter("Long", [filterValue("Value", 1, { tag: "x".repeat(MAX_STRING + 1) })])],
    ],
    ["a count of 0", [listFilter("Empty", [filterValue("None", 0)])]],
    [
      "a duplicate value label",
      [listFilter("Twice", [filterValue("Same", 1), filterValue("Same", 1)])],
    ],
    ["an empty value label", [listFilter("Blank", [filterValue(" ", 1)])]],
    [
      "a duplicate filter label",
      [listFilter("Shared", [filterValue("A", 1)]), listFilter("Shared", [filterValue("B", 1)])],
    ],
    ["an empty filter label", [listFilter("", [filterValue("A", 1)])]],
  ])("does not pin %s", async (_case, filters) => {
    const requests = stubFetch([
      collectionsAnswer([
        filteredCollection("frontpage", 5, [
          ...filters,
          listFilter("Tag", [filterValue("Sale", 2)]),
        ]),
      ]),
      checkAnswer(2),
    ]);

    const pin = await pinCollectionFilter(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.valueLabel).toBe("Sale");
    expect(requests).toHaveLength(2);
  });

  it("pins the smallest count among all collections, the first in API order for the same count", async () => {
    stubFetch([
      collectionsAnswer([
        filteredCollection("first", 5, [listFilter("Tag", [filterValue("Two", 2)])]),
        filteredCollection("second", 5, [
          listFilter("Vendor", [filterValue("One", 1, { productVendor: "One" })]),
          listFilter("Type", [filterValue("Also one", 1, { productType: "Also one" })]),
        ]),
      ]),
      checkAnswer(1),
    ]);

    const pin = await pinCollectionFilter(STOREFRONT_URL, CA_FR, signal);

    expect(pin).toMatchObject({
      status: "pinned",
      pinned: { collectionHandle: "second", valueLabel: "One", count: 1 },
    });
  });

  it.each([
    { case: "fewer products than the count", answer: checkAnswer(1) },
    { case: "more products than the count", answer: checkAnswer(3) },
    { case: "a next page", answer: checkAnswer(2, true) },
    { case: "no collection", answer: { body: { data: { collection: null } } } },
  ])("checks the next candidate when the check returns $case", async ({ answer }) => {
    const requests = stubFetch([
      collectionsAnswer([
        filteredCollection("frontpage", 5, [
          listFilter("Tag", [filterValue("First", 2), filterValue("Second", 3)]),
        ]),
      ]),
      answer,
      checkAnswer(3),
    ]);

    const pin = await pinCollectionFilter(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.valueLabel).toBe("Second");
    expect(requests[2]?.variables).toMatchObject({ first: 4, filters: [{ tag: "Second" }] });
  });

  it("skips after the check limit when no checked value has its count", async () => {
    const values = Array.from({ length: FILTER_CHECK_LIMIT + 1 }, (_, index) =>
      filterValue(`Value ${index}`, 1),
    );
    const requests = stubFetch([
      collectionsAnswer([filteredCollection("frontpage", 5, [listFilter("Tag", values)])]),
      ...values.map(() => checkAnswer(0)),
    ]);

    await expect(pinCollectionFilter(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason:
        "No filter value returned exactly its count of products in a filtered product query (5 values checked): the 5-value check limit was reached.",
    });
    expect(requests).toHaveLength(1 + FILTER_CHECK_LIMIT);
  });

  it("skips with the number of searched collections when no value is eligible, with no check", async () => {
    const requests = stubFetch([
      collectionsAnswer([
        // mock.shop collections have no filters.
        filteredCollection("frontpage", 5, []),
        // The value matches every product read: it removes none.
        filteredCollection("all", 5, [listFilter("Tag", [filterValue("Every", 5)])]),
      ]),
    ]);

    await expect(pinCollectionFilter(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason:
        "No collection has a LIST filter value that removes some of its first 50 products and has unique labels (2 collections searched).",
    });
    expect(requests).toHaveLength(1);
  });

  it("throws on GraphQL errors of the check, and checks no other candidate", async () => {
    const requests = stubFetch([
      collectionsAnswer([
        filteredCollection("frontpage", 5, [
          listFilter("Tag", [filterValue("First", 1), filterValue("Second", 2)]),
        ]),
      ]),
      { body: { data: null, errors: [{ message: "Throttled" }] } },
    ]);

    await expect(pinCollectionFilter(STOREFRONT_URL, CA_FR, signal)).rejects.toThrow(
      "GraphQL errors: Throttled",
    );
    expect(requests).toHaveLength(2);
  });
});

describe("collectionUrl", () => {
  it.each([
    ["https://shop.example/?q=1#top", "https://shop.example/collections/frontpage"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000/collections/frontpage"],
  ])("builds the collection URL for %s", (input, expected) => {
    expect(collectionUrl(new URL(input), "frontpage").href).toBe(expected);
  });

  it("encodes the handle", () => {
    expect(collectionUrl(new URL("https://shop.example"), "a/b c").href).toBe(
      "https://shop.example/collections/a%2Fb%20c",
    );
  });
});

function candidatesAnswer(nodes: Array<{ handle: string; title: string }>) {
  return { body: { data: { products: { nodes } } } };
}

function searchAnswer(nodes: Array<{ handle: string; title: string }>) {
  return { body: { data: { search: { nodes } } } };
}

/** A search result or candidate product with a title of `Title <handle>` unless given. */
function found(handle: string, title = `Title ${handle}`) {
  return { handle, title };
}

describe("pinSearchProduct", () => {
  it("reads the candidates, then searches for a title like the template, both in the discovered context", async () => {
    const requests = stubFetch([
      candidatesAnswer([found("board")]),
      searchAnswer([found("board")]),
    ]);

    await pinSearchProduct(STOREFRONT_URL, { country: "CA", language: "LA" }, signal);

    expect(requests).toHaveLength(2);
    const [candidates, search] = requests;
    expect(candidates?.url).toMatch(/^https:\/\/shop\.example\/api\/[^/]+\/graphql\.json$/);
    expect(candidates?.query).toContain("query AgenticE2ESearchCandidates(");
    expect(candidates?.query).toContain(
      "@inContext(country: $storefrontCountry, language: $storefrontLanguage)",
    );
    expect(candidates?.query).toContain(
      'products(first: $first, sortKey: ID, query: "available_for_sale:true")',
    );
    expect(candidates?.variables).toEqual({
      first: 10,
      storefrontCountry: "CA",
      storefrontLanguage: "LA",
    });
    expect(search?.query).toContain("query AgenticE2ESearchCheck(");
    expect(search?.query).toContain(
      "@inContext(country: $storefrontCountry, language: $storefrontLanguage)",
    );
    // Only products, by relevance, with no filter and no `unavailableProducts`: as the template.
    expect(search?.query).toContain(
      "search(query: $term, types: [PRODUCT], sortKey: RELEVANCE, first: $first)",
    );
    expect(search?.query).not.toContain("unavailableProducts");
    expect(search?.query).not.toContain("productFilters");
    expect(search?.variables).toEqual({
      term: "Title board",
      first: 10,
      storefrontCountry: "CA",
      storefrontLanguage: "LA",
    });
  });

  it.each([1, 2, 3])("pins a product that is result %i of its search", async (position) => {
    const others = [found("a"), found("b"), found("c")];
    others.splice(position - 1, 0, found("board"));
    stubFetch([candidatesAnswer([found("board")]), searchAnswer(others)]);

    await expect(pinSearchProduct(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "pinned",
      pinned: { productHandle: "board", productTitle: "Title board" },
    });
  });

  it("passes over a product that is not in the first 3 results, and searches for the next title", async () => {
    const requests = stubFetch([
      candidatesAnswer([found("board"), found("tee")]),
      searchAnswer([found("a"), found("b"), found("c"), found("board")]),
      searchAnswer([found("tee")]),
    ]);

    await expect(pinSearchProduct(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "pinned",
      pinned: { productHandle: "tee", productTitle: "Title tee" },
    });
    expect(requests.map((request) => request.variables.term)).toEqual([
      undefined,
      "Title board",
      "Title tee",
    ]);
  });

  it.each([
    { case: "the same title", title: "Desk Lamp" },
    { case: "the same title in another case", title: "desk lamp" },
    { case: "the same title with other whitespace", title: " Desk   Lamp " },
  ])("passes over a product when another result has $case", async ({ title }) => {
    stubFetch([
      candidatesAnswer([found("lamp", "Desk Lamp"), found("tee")]),
      // The other result is after the first 3, but every returned result counts.
      searchAnswer([found("lamp", "Desk Lamp"), found("a"), found("b"), found("lamp-2", title)]),
      searchAnswer([found("tee")]),
    ]);

    const pin = await pinSearchProduct(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.productHandle).toBe("tee");
  });

  it("compares a decomposed title with its composed form", async () => {
    stubFetch([
      candidatesAnswer([found("cafe", "Cafe\u0301 Mug"), found("tee")]),
      searchAnswer([found("cafe", "Cafe\u0301 Mug"), found("cafe-2", "Caf\u00e9 mug")]),
      searchAnswer([found("tee")]),
    ]);

    const pin = await pinSearchProduct(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.productHandle).toBe("tee");
  });

  it.each([
    { case: "an empty title", title: "" },
    { case: "a title with a leading space", title: " Board" },
    { case: "a title with a trailing newline", title: "Board\n" },
    { case: "a 201-character title", title: "b".repeat(201) },
  ])("does not search for $case", async ({ title }) => {
    const requests = stubFetch([
      candidatesAnswer([found("board", title), found("tee")]),
      searchAnswer([found("tee")]),
    ]);

    const pin = await pinSearchProduct(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "pinned" && pin.pinned.productHandle).toBe("tee");
    expect(requests.map((request) => request.variables.term)).toEqual([undefined, "Title tee"]);
  });

  it("searches for a 200-character title", async () => {
    const title = "b".repeat(200);
    stubFetch([candidatesAnswer([found("board", title)]), searchAnswer([found("board", title)])]);

    await expect(pinSearchProduct(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "pinned",
      pinned: { productHandle: "board", productTitle: title },
    });
  });

  it("skips with the number of searched titles, and sends at most 11 requests", async () => {
    const products = Array.from({ length: 10 }, (_, index) => found(`p${index}`));
    const requests = stubFetch([
      candidatesAnswer(products),
      ...products.map(() => searchAnswer([found("a"), found("b"), found("c")])),
    ]);

    await expect(pinSearchProduct(STOREFRONT_URL, CA_FR, signal)).resolves.toEqual({
      status: "skipped",
      reason:
        "No product available for sale is found by a search for its title: among the first 10 products, none has a title of 1 to 200 characters, without leading or trailing spaces, whose product search shows it in the first 3 results and no other result with the same title (10 titles searched).",
    });
    expect(requests).toHaveLength(11);
  });

  it.each([
    { products: [], searched: "0 titles searched" },
    { products: [found("board", " Board")], searched: "0 titles searched" },
    { products: [found("board")], searched: "1 title searched" },
  ])("skips with $searched", async ({ products, searched }) => {
    stubFetch([candidatesAnswer(products), searchAnswer([])]);

    const pin = await pinSearchProduct(STOREFRONT_URL, CA_FR, signal);

    expect(pin.status === "skipped" && pin.reason).toMatch(new RegExp(`\\(${searched}\\)\\.$`));
  });

  it("throws on GraphQL errors", async () => {
    stubFetch([
      candidatesAnswer([found("board")]),
      { body: { data: null, errors: [{ message: "Bad term" }] } },
    ]);

    await expect(pinSearchProduct(STOREFRONT_URL, CA_FR, signal)).rejects.toThrow(
      "GraphQL errors: Bad term",
    );
  });

  it("throws on a bad search shape", async () => {
    stubFetch([candidatesAnswer([found("board")]), searchAnswer([{ handle: "board" } as never])]);

    await expect(pinSearchProduct(STOREFRONT_URL, CA_FR, signal)).rejects.toThrow(
      "Invalid response data: search.nodes.0.title: ",
    );
  });

  it("passes the caller's signal to each request", async () => {
    const controller = new AbortController();
    const requests = stubFetch([
      candidatesAnswer([found("board")]),
      searchAnswer([found("board")]),
    ]);

    await pinSearchProduct(STOREFRONT_URL, CA_FR, controller.signal);

    controller.abort();
    expect(requests.map((request) => request.signal?.aborted)).toEqual([true, true]);
  });
});

describe("normalizeSearchText", () => {
  it.each([
    ["Desk Lamp", "desk lamp"],
    ["  Desk \t\n Lamp  ", "desk lamp"],
    ["Cafe\u0301", "caf\u00e9"],
    ["DESK\u00a0LAMP", "desk lamp"],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeSearchText(input)).toBe(expected);
  });
});

describe("homeUrl", () => {
  it.each([
    ["https://shop.example/?q=1#top", "https://shop.example/"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000/"],
  ])("builds the home page URL for %s", (input, expected) => {
    expect(homeUrl(new URL(input)).href).toBe(expected);
  });
});
