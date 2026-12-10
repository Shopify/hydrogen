import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";

import { createStorefrontClient } from "../../client/client";
import type { ShopifyI18n } from "../i18n/types";
import { configureLogging } from "../logging";
import { createShopifyRequestContext } from "../request-context";
import { defineShopifyRouteTemplates } from "../standard-routes/index";
import { assert, createTestLogger } from "../test-utils";
import { handleShopifyRedirects } from "./handle-shopify-redirects";

const defaultConfig = {
  storeDomain: "test-store.myshopify.com",
} as const;

const DEFAULT_I18N = { defaultLocale: { country: "US", language: "EN" } } as const;
const PATHNAME_I18N = {
  ...DEFAULT_I18N,
  routing: { type: "pathname", locales: [{ country: "CA", language: "FR" }] },
} as const satisfies ShopifyI18n;
const DEFAULT_ROUTE_TEMPLATES = defineShopifyRouteTemplates({});

function createPrivateStorefrontClient(request: Request, i18n: ShopifyI18n = DEFAULT_I18N) {
  return createStorefrontClient({
    type: "private",
    requestContext: createShopifyRequestContext({ request, i18n, buyerIp: "127.0.0.1" }),
    config: {
      storeDomain: defaultConfig.storeDomain,
      privateStorefrontToken: "test-private-token",
    },
  });
}

function createTokenlessPublicStorefrontClient(request: Request, i18n: ShopifyI18n = DEFAULT_I18N) {
  return createStorefrontClient({
    type: "public",
    requestContext: createShopifyRequestContext({ request, i18n }),
    config: {
      storeDomain: defaultConfig.storeDomain,
    },
  });
}

function redirectOptions(
  request: Request,
  options: Partial<Parameters<typeof handleShopifyRedirects>[0]> = {},
): Parameters<typeof handleShopifyRedirects>[0] {
  return {
    request,
    storefrontClient: createPrivateStorefrontClient(request),
    routeTemplates: DEFAULT_ROUTE_TEMPLATES,
    ...options,
  };
}

describe("handleShopifyRedirects", () => {
  let mockFetch: Mock;

  beforeEach(() => {
    mockFetch = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ data: { urlRedirects: { edges: [] } } })));
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    configureLogging({});
  });

  it("redirects /admin to Shopify admin", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            shop: { primaryDomain: { url: "https://test-store.myshopify.com" } },
          },
        }),
      ),
    );

    const request = new Request("https://my-app.com/admin");
    const result = await handleShopifyRedirects(redirectOptions(request));

    assert(result, "expected admin redirect response");
    expect(result.status).toBe(301);
    expect(result.headers.get("location")).toBe("https://test-store.myshopify.com/admin");
  });

  it("returns URL redirect from Storefront API", async () => {
    const responseHeaders = new Headers({ "server-timing": "shopify;dur=10" });
    responseHeaders.append("set-cookie", "tracking=1; Path=/; Secure");
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            urlRedirects: {
              edges: [{ node: { target: "/new-page" } }],
            },
          },
        }),
        { headers: responseHeaders },
      ),
    );

    const request = new Request("https://my-app.com/old-page", {
      headers: { "sec-fetch-dest": "document" },
    });
    const result = await handleShopifyRedirects(redirectOptions(request));

    assert(result, "expected URL redirect response");
    expect(result.status).toBe(301);
    expect(result.headers.get("location")).toBe("/new-page");
    expect(result.headers.get("server-timing")).toBeNull();
    expect(result.headers.getSetCookie()).toEqual([]);
  });

  it("returns URL redirect using a tokenless public client", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            urlRedirects: {
              edges: [{ node: { target: "/new-page" } }],
            },
          },
        }),
      ),
    );

    const request = new Request("https://my-app.com/old-page");
    const result = await handleShopifyRedirects(
      redirectOptions(request, {
        storefrontClient: createTokenlessPublicStorefrontClient(request),
      }),
    );

    assert(result, "expected URL redirect response");
    expect(result.status).toBe(301);
    expect(result.headers.get("location")).toBe("/new-page");
  });

  it("uses a query param redirect without querying the Storefront API", async () => {
    const request = new Request("https://my-app.com/some-page?return_to=/dashboard");
    const result = await handleShopifyRedirects(redirectOptions(request));

    assert(result, "expected query param redirect response");
    expect(result.headers.get("location")).toBe("/dashboard");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("redirects standard resource routes using configured templates", async () => {
    const request = new Request("https://my-app.com/products/snowboard?utm_source=test");
    const result = await handleShopifyRedirects(
      redirectOptions(request, {
        routeTemplates: {
          product: "/p/:productHandle",
        },
      }),
    );

    assert(result, "expected standard route redirect response");
    expect(result.status).toBe(301);
    expect(result.headers.get("location")).toBe("/p/snowboard?utm_source=test");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("does not redirect standard resource routes to themselves", async () => {
    const routeTemplates = defineShopifyRouteTemplates({ collectionList: "/products" });
    const collectionsRequest = new Request("https://my-app.com/collections?utm_source=test");
    const collectionsResult = await handleShopifyRedirects(
      redirectOptions(collectionsRequest, { routeTemplates }),
    );

    assert(collectionsResult, "expected the custom collection-listing template to redirect");
    expect(collectionsResult.headers.get("location")).toBe("/products?utm_source=test");
    expect(mockFetch).not.toHaveBeenCalled();

    const request = new Request("https://my-app.com/products?utm_source=test");
    const result = await handleShopifyRedirects(redirectOptions(request, { routeTemplates }));

    expect(result).toBeNull();
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("redirects standard product-in-collection routes using configured templates", async () => {
    const request = new Request(
      "https://my-app.com/collections/winter/products/snowboard?utm_source=test",
    );
    const result = await handleShopifyRedirects(
      redirectOptions(request, {
        routeTemplates: {
          productInCollection: "/c/:collectionHandle/p/:productHandle",
        },
      }),
    );

    assert(result, "expected product-in-collection standard route redirect response");
    expect(result.status).toBe(301);
    expect(result.headers.get("location")).toBe("/c/winter/p/snowboard?utm_source=test");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("redirects standard article routes using configured templates", async () => {
    const request = new Request("https://my-app.com/blogs/news/snowboard-guide?utm_source=test");
    const result = await handleShopifyRedirects(
      redirectOptions(request, {
        routeTemplates: {
          article: "/journal/:blogHandle/:articleHandle",
        },
      }),
    );

    assert(result, "expected article standard route redirect response");
    expect(result.status).toBe(301);
    expect(result.headers.get("location")).toBe("/journal/news/snowboard-guide?utm_source=test");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "collection",
      requestUrl: "https://my-app.com/collections/winter?utm_source=test",
      routeTemplates: { collection: "/c/:collectionHandle" },
      expectedLocation: "/c/winter?utm_source=test",
    },
    {
      name: "page",
      requestUrl: "https://my-app.com/pages/about-us?utm_source=test",
      routeTemplates: { page: "/content/:pageHandle" },
      expectedLocation: "/content/about-us?utm_source=test",
    },
    {
      name: "blog",
      requestUrl: "https://my-app.com/blogs/news?utm_source=test",
      routeTemplates: { blog: "/journal/:blogHandle" },
      expectedLocation: "/journal/news?utm_source=test",
    },
    {
      name: "cart",
      requestUrl: "https://my-app.com/cart?utm_source=test",
      routeTemplates: { cart: "/basket" },
      expectedLocation: "/basket?utm_source=test",
    },
    {
      name: "collection listing",
      requestUrl: "https://my-app.com/collections?utm_source=test",
      routeTemplates: { collectionList: "/catalog" },
      expectedLocation: "/catalog?utm_source=test",
    },
    {
      name: "policy",
      requestUrl: "https://my-app.com/policies/privacy-policy?utm_source=test",
      routeTemplates: { policy: "/legal/:policyHandle" },
      expectedLocation: "/legal/privacy-policy?utm_source=test",
    },
    {
      name: "search",
      requestUrl: "https://my-app.com/search?utm_source=test",
      routeTemplates: { search: "/find" },
      expectedLocation: "/find?utm_source=test",
    },
  ] as const)("redirects standard $name routes using configured templates", async (scenario) => {
    const request = new Request(scenario.requestUrl);
    const result = await handleShopifyRedirects(
      redirectOptions(request, {
        routeTemplates: scenario.routeTemplates,
      }),
    );

    assert(result, `expected ${scenario.name} standard route redirect response`);
    expect(result.status).toBe(301);
    expect(result.headers.get("location")).toBe(scenario.expectedLocation);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("redirects the legacy collection-listing route using its configured template", async () => {
    const request = new Request("https://my-app.com/products?utm_source=test");
    const result = await handleShopifyRedirects(
      redirectOptions(request, {
        routeTemplates: { collectionList: "/catalog" },
      }),
    );

    assert(result, "expected legacy collection-listing redirect response");
    expect(result.status).toBe(301);
    expect(result.headers.get("location")).toBe("/catalog?utm_source=test");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("does not redirect the legacy collection-listing route without a configured template", async () => {
    const request = new Request("https://my-app.com/products?utm_source=test");
    const result = await handleShopifyRedirects(redirectOptions(request));

    expect(result).toBeNull();
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("strips the i18n path prefix before matching standard routes", async () => {
    const request = new Request("https://my-app.com/FR-CA/products/snowboard");
    const result = await handleShopifyRedirects(
      redirectOptions(request, {
        storefrontClient: createPrivateStorefrontClient(request, PATHNAME_I18N),
        routeTemplates: {
          product: "/p/:productHandle",
        },
      }),
    );

    assert(result, "expected localized standard route redirect response");
    expect(result.headers.get("location")).toBe("/fr-ca/p/snowboard");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("does not redirect i18n standard resource routes to themselves", async () => {
    const routeTemplates = defineShopifyRouteTemplates({ collectionList: "/products" });
    const collectionsRequest = new Request("https://my-app.com/fr-ca/collections?utm_source=test");
    const collectionsResult = await handleShopifyRedirects(
      redirectOptions(collectionsRequest, {
        storefrontClient: createPrivateStorefrontClient(collectionsRequest, PATHNAME_I18N),
        routeTemplates,
      }),
    );

    assert(collectionsResult, "expected the localized collection-listing template to redirect");
    expect(collectionsResult.headers.get("location")).toBe("/fr-ca/products?utm_source=test");
    expect(mockFetch).not.toHaveBeenCalled();

    const request = new Request("https://my-app.com/fr-ca/products?utm_source=test");
    const result = await handleShopifyRedirects(
      redirectOptions(request, {
        storefrontClient: createPrivateStorefrontClient(request, PATHNAME_I18N),
        routeTemplates,
      }),
    );

    expect(result).toBeNull();
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("does not redirect standard resource routes without configured templates", async () => {
    const request = new Request("https://my-app.com/products/snowboard");
    const result = await handleShopifyRedirects(redirectOptions(request));

    expect(result).toBeNull();
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("does not double-encode standard route parameters", async () => {
    const request = new Request("https://my-app.com/products/snow%20board");
    const result = await handleShopifyRedirects(
      redirectOptions(request, {
        routeTemplates: {
          product: "/p/:productHandle",
        },
      }),
    );

    assert(result, "expected encoded standard route redirect response");
    expect(result.headers.get("location")).toBe("/p/snow%20board");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns null when no redirect is found", async () => {
    const request = new Request("https://my-app.com/nonexistent");
    const result = await handleShopifyRedirects(redirectOptions(request));

    expect(result).toBeNull();
  });

  const networkError = new Error("Network error");
  const throttledError = { message: "Throttled", extensions: { code: "THROTTLED" } };

  it.each([
    {
      failure: "the Storefront API request fails",
      lookup: () => Promise.reject(networkError),
      error: { message: "SFAPI request failed", cause: networkError },
    },
    {
      failure: "the lookup returns GraphQL errors",
      lookup: async () => new Response(JSON.stringify({ errors: [throttledError] })),
      error: { message: "Storefront API errors: Throttled", cause: [throttledError] },
    },
  ])("logs error and falls through when $failure", async ({ lookup, error }) => {
    const logger = createTestLogger();
    configureLogging({ logger });
    mockFetch.mockImplementationOnce(lookup);

    const request = new Request("https://my-app.com/old-page");
    const result = await handleShopifyRedirects(redirectOptions(request));

    expect(logger.error).toHaveBeenCalledWith(
      "failed to resolve Shopify redirects for route /old-page",
      { scope: "redirects", error: expect.objectContaining(error) },
    );
    expect(result).toBeNull();
  });
});
