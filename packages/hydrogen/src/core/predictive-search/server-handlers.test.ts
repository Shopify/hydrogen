import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { createStorefrontClient } from "../../client/client";
import { gql } from "../../graphql";
import { configureLogging } from "../logging";
import { createShopifyRequestContext } from "../request-context";
import { handleShopifyRoutes as handleShopifyRoutesImpl } from "../request-routing/handle-shopify-routes";
import { assert, createTestLogger } from "../test-utils";
import { DEFAULT_PREDICTIVE_SEARCH_LIMIT, getEmptyPredictiveSearchResult } from "./search";
import { createPredictiveSearchServerHandlers } from "./server-handlers";

const DEFAULT_I18N = { defaultLocale: { country: "US", language: "EN" } } as const;

const MOCK_ITEMS = {
  products: [
    {
      __typename: "Product",
      id: "gid://shopify/Product/1",
      title: "Snowboard",
      handle: "snowboard",
      trackingParameters: "_pos=1&_psq=snow&_ss=e&_v=1.0",
      selectedOrFirstAvailableVariant: null,
    },
  ],
  collections: [],
  pages: [],
  articles: [],
  queries: [
    {
      __typename: "SearchQuerySuggestion",
      text: "snowboard",
      styledText: "<b>snow</b>board",
      trackingParameters: null,
    },
  ],
};

function mockGqlResponse(data: unknown, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json");
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: responseHeaders,
  });
}

function createPredictiveSearchRequest(search = "?q=snow"): Request {
  return new Request(`https://my-app.com/api/predictive-search${search}`, { method: "GET" });
}

function createPrivateStorefrontClient(request: Request) {
  return createStorefrontClient({
    type: "private",
    requestContext: createShopifyRequestContext({
      request,
      i18n: DEFAULT_I18N,
      buyerIp: "127.0.0.1",
    }),
    config: {
      storeDomain: "https://test-store.myshopify.com",
      privateStorefrontToken: "test-private-token",
    },
  });
}

function handlePredictiveSearchRequest(request: Request, rateLimitHandling?: "response") {
  const storefrontClient = createPrivateStorefrontClient(request);
  return handleShopifyRoutesImpl({
    request,
    requestContext: storefrontClient.requestContext,
    sessionManager: createTestSessionManager(request),
    storefrontClient,
    handlers: [createPredictiveSearchServerHandlers({ rateLimitHandling })],
  });
}

function createTestSessionManager(request: Request) {
  const data = new Map<string, unknown>();
  const origin = new URL(request.url).origin;

  return {
    getSessionOrigin: () => origin,
    getSessionItem: (key: string) => data.get(key),
    setSessionItem: (key: string, value: unknown) => {
      data.set(key, value);
    },
    removeSessionItem: (key: string) => {
      data.delete(key);
    },
  };
}

function parseGraphqlVariables(fetchCall: unknown[]) {
  const init = fetchCall[1] as RequestInit;
  return JSON.parse(String(init.body)).variables as Record<string, unknown>;
}

describe("createPredictiveSearchServerHandlers", () => {
  let mockFetch: Mock;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    configureLogging({});
    vi.restoreAllMocks();
  });

  describe("handler contract", () => {
    it("exposes literal route metadata", () => {
      const handlers = createPredictiveSearchServerHandlers();

      expect(handlers.get.pathname).toBe("/api/predictive-search");
      expect(handlers.get.method).toBe("GET");
    });

    it("throws for fragments with @defer, which the route can't stream", () => {
      const product = gql(
        `fragment PredictiveSearchProductFragment on Product { __typename ... @defer { vendor } }`,
      );

      expect(() => createPredictiveSearchServerHandlers({ fragments: { product } })).toThrow(
        "createPredictiveSearchServerHandlers doesn't stream @defer",
      );
    });

    it("returns predictive search data directly from get", async () => {
      const headers = new Headers({
        "x-request-id": "123",
        "content-length": "999",
        "server-timing": '_y;desc="unique", _s;desc="visit"',
        "cache-control": "public, s-maxage=600",
        "cdn-cache-control": "public, s-maxage=600",
      });
      headers.append(
        "set-cookie",
        "_shopify_essential=refreshed-session; Path=/; HttpOnly; Secure",
      );
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ predictiveSearch: MOCK_ITEMS }, headers));
      const request = createPredictiveSearchRequest();
      const handlers = createPredictiveSearchServerHandlers();

      const result = await handlers.get({
        request,
        storefrontClient: createPrivateStorefrontClient(request),
      });

      expect(result).not.toBeInstanceOf(Response);
      expect(result.type).toBe("json");
      if (result.type !== "json") throw new Error("expected json result");
      expect(result.data).toEqual({ term: "snow", total: 2, items: MOCK_ITEMS });
      expect(new Headers(result.headers).get("x-request-id")).toBe("123");
      expect(new Headers(result.headers).has("content-length")).toBe(false);
      expect(new Headers(result.headers).get("server-timing")).toBeNull();
      expect(new Headers(result.headers).get("cache-control")).toBe("public, s-maxage=600");
      expect(new Headers(result.headers).get("cdn-cache-control")).toBe("public, s-maxage=600");
      expect(new Headers(result.headers).getSetCookie()).toEqual([]);
    });
  });

  describe("response headers", () => {
    it("keeps Shopify cookies off the response so it stays cacheable", async () => {
      const headers = new Headers({ "cache-control": "public, s-maxage=600" });
      headers.append(
        "set-cookie",
        "_shopify_essential=refreshed-session; Path=/; HttpOnly; Secure",
      );
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ predictiveSearch: MOCK_ITEMS }, headers));

      const result = await handlePredictiveSearchRequest(
        new Request("https://my-app.com/api/predictive-search?q=snow", {
          headers: { cookie: "_shopify_essential=existing-session" },
        }),
      );

      assert(result, "expected a response");
      expect(result.status).toBe(200);
      expect(result.headers.getSetCookie()).toEqual([]);
      expect(result.headers.get("cache-control")).toBe("public, s-maxage=600");
    });
  });

  describe("URL matching", () => {
    it("returns null for non-predictive-search URLs", async () => {
      const result = await handlePredictiveSearchRequest(
        new Request("https://my-app.com/products"),
      );

      expect(result).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("matches /api/predictive-search exactly", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ predictiveSearch: MOCK_ITEMS }));

      const result = await handlePredictiveSearchRequest(createPredictiveSearchRequest());

      assert(result, "expected a response");
      expect(result.status).toBe(200);
      await expect(result.json()).resolves.toEqual({ term: "snow", total: 2, items: MOCK_ITEMS });
    });

    it("supports a custom path", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ predictiveSearch: MOCK_ITEMS }));
      const request = new Request("https://my-app.com/custom-search?q=snow", { method: "GET" });
      const storefrontClient = createPrivateStorefrontClient(request);

      const result = await handleShopifyRoutesImpl({
        request,
        requestContext: storefrontClient.requestContext,
        sessionManager: createTestSessionManager(request),
        storefrontClient,
        handlers: [createPredictiveSearchServerHandlers({ path: "/custom-search" })],
      });

      assert(result, "expected a response");
      expect(result.status).toBe(200);
    });
  });

  describe("method restrictions", () => {
    it("returns 405 for POST", async () => {
      const result = await handlePredictiveSearchRequest(
        new Request("https://my-app.com/api/predictive-search", { method: "POST" }),
      );

      assert(result, "expected a response");
      expect(result.status).toBe(405);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("request parsing", () => {
    it("returns an empty result without Storefront API request for empty q", async () => {
      const result = await handlePredictiveSearchRequest(createPredictiveSearchRequest("?q=%20"));

      assert(result, "expected a response");
      expect(result.status).toBe(200);
      await expect(result.json()).resolves.toEqual(getEmptyPredictiveSearchResult(""));
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("falls back to Hydrogen's default limit when none is configured", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ predictiveSearch: MOCK_ITEMS }));

      await handlePredictiveSearchRequest(createPredictiveSearchRequest("?q=snow&limit=abc"));

      expect(parseGraphqlVariables(mockFetch.mock.calls[0]).limit).toBe(
        DEFAULT_PREDICTIVE_SEARCH_LIMIT,
      );
    });

    it.each(["abc", "", "%20"])(
      "falls back to the configured limit for limit=%j",
      async (limit) => {
        mockFetch.mockResolvedValueOnce(mockGqlResponse({ predictiveSearch: MOCK_ITEMS }));
        const request = createPredictiveSearchRequest(`?q=snow&limit=${limit}`);
        const handlers = createPredictiveSearchServerHandlers({ limit: 4 });

        await handlers.get({ request, storefrontClient: createPrivateStorefrontClient(request) });

        expect(parseGraphqlVariables(mockFetch.mock.calls[0]).limit).toBe(4);
      },
    );

    it("passes predictive search controls from URL params", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ predictiveSearch: MOCK_ITEMS }));

      await handlePredictiveSearchRequest(
        createPredictiveSearchRequest(
          "?q=snow&limit=3&limitScope=ALL&types=PRODUCT,QUERY&searchableFields=TITLE,TAG&unavailableProducts=LAST",
        ),
      );

      expect(parseGraphqlVariables(mockFetch.mock.calls[0])).toEqual(
        expect.objectContaining({
          term: "snow",
          limit: 3,
          limitScope: "ALL",
          types: ["PRODUCT", "QUERY"],
          searchableFields: ["TITLE", "TAG"],
          unavailableProducts: "LAST",
        }),
      );
    });

    it("supports repeated predictive search controls", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ predictiveSearch: MOCK_ITEMS }));

      await handlePredictiveSearchRequest(
        createPredictiveSearchRequest(
          "?q=snow&types=PRODUCT&types=QUERY&searchableFields=TITLE&searchableFields=TAG",
        ),
      );

      expect(parseGraphqlVariables(mockFetch.mock.calls[0])).toEqual(
        expect.objectContaining({
          types: ["PRODUCT", "QUERY"],
          searchableFields: ["TITLE", "TAG"],
        }),
      );
    });

    it("uses configured defaults", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ predictiveSearch: MOCK_ITEMS }));
      const request = createPredictiveSearchRequest();
      const handlers = createPredictiveSearchServerHandlers({
        limit: 4,
        limitScope: "ALL",
        types: ["PRODUCT"],
        searchableFields: ["TITLE"],
        unavailableProducts: "SHOW",
      });

      await handlers.get({ request, storefrontClient: createPrivateStorefrontClient(request) });

      expect(parseGraphqlVariables(mockFetch.mock.calls[0])).toEqual(
        expect.objectContaining({
          limit: 4,
          limitScope: "ALL",
          types: ["PRODUCT"],
          searchableFields: ["TITLE"],
          unavailableProducts: "SHOW",
        }),
      );
    });

    it("returns a typed error for invalid enum values", async () => {
      const result = await handlePredictiveSearchRequest(
        createPredictiveSearchRequest("?q=snow&types=PRODUCT,INVALID"),
      );

      assert(result, "expected a response");
      expect(result.status).toBe(400);
      await expect(result.json()).resolves.toEqual({
        error: {
          code: "invalid_predictive_search_request",
          message: 'Invalid types value "INVALID".',
        },
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns a typed error for invalid limitScope values", async () => {
      const result = await handlePredictiveSearchRequest(
        createPredictiveSearchRequest("?q=snow&limitScope=INVALID"),
      );

      assert(result, "expected a response");
      expect(result.status).toBe(400);
      await expect(result.json()).resolves.toEqual({
        error: {
          code: "invalid_predictive_search_request",
          message: 'Invalid limitScope value "INVALID".',
        },
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns a typed error for invalid searchableFields values", async () => {
      const result = await handlePredictiveSearchRequest(
        createPredictiveSearchRequest("?q=snow&searchableFields=TITLE,INVALID"),
      );

      assert(result, "expected a response");
      expect(result.status).toBe(400);
      await expect(result.json()).resolves.toEqual({
        error: {
          code: "invalid_predictive_search_request",
          message: 'Invalid searchableFields value "INVALID".',
        },
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns a typed error for invalid unavailableProducts values", async () => {
      const result = await handlePredictiveSearchRequest(
        createPredictiveSearchRequest("?q=snow&unavailableProducts=INVALID"),
      );

      assert(result, "expected a response");
      expect(result.status).toBe(400);
      await expect(result.json()).resolves.toEqual({
        error: {
          code: "invalid_predictive_search_request",
          message: 'Invalid unavailableProducts value "INVALID".',
        },
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("errors", () => {
    it("returns a typed error when Storefront API errors", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ errors: [{ message: "Nope" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      const result = await handlePredictiveSearchRequest(createPredictiveSearchRequest());

      assert(result, "expected a response");
      expect(result.status).toBe(400);
      await expect(result.json()).resolves.toEqual({
        error: {
          code: "invalid_predictive_search_request",
          message: "Shopify API errors: Nope",
        },
      });
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith("predictive search request failed", {
        scope: "predictive-search-api",
        error: expect.objectContaining({ message: "Shopify API errors: Nope" }),
      });
    });

    it("does not log a request that the caller aborted", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      const controller = new AbortController();
      const request = new Request("https://my-app.com/api/predictive-search?q=snow", {
        method: "GET",
        signal: controller.signal,
      });
      mockFetch.mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(controller.signal.reason);
      });

      const result = await handlePredictiveSearchRequest(request);

      assert(result, "expected a response");
      expect(result.status).toBe(400);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("keeps default Storefront API rate limits at 400 for direct and registered calls", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      const rateLimitedResponse = new Response("upstream private diagnostic", {
        status: 429,
        headers: { "retry-after": "7" },
      });
      mockFetch.mockResolvedValueOnce(rateLimitedResponse.clone());
      const request = createPredictiveSearchRequest();
      const directResult = await createPredictiveSearchServerHandlers().get({
        request,
        storefrontClient: createPrivateStorefrontClient(request),
      });
      expect(directResult).toEqual({
        type: "error",
        error: {
          code: "invalid_predictive_search_request",
          message: "Predictive search request failed",
        },
      });

      mockFetch.mockResolvedValueOnce(rateLimitedResponse.clone());
      const result = await handlePredictiveSearchRequest(createPredictiveSearchRequest());
      assert(result, "expected a response");
      expect(result.status).toBe(400);
      expect(result.headers.has("retry-after")).toBe(false);
      await expect(result.json()).resolves.toEqual({
        error: {
          code: "invalid_predictive_search_request",
          message: "Predictive search request failed",
        },
      });
      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(logger.error).toHaveBeenLastCalledWith("predictive search request failed", {
        scope: "predictive-search-api",
        error: expect.objectContaining({ name: "StorefrontApiError", status: 429 }),
      });
    });

    it("returns 429 with Retry-After and a constant message when enabled", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      mockFetch.mockResolvedValueOnce(
        new Response("<html>upstream rate limit page</html>", {
          status: 429,
          headers: { "retry-after": "7", "x-request-id": "req-429", "content-type": "text/html" },
        }),
      );

      const result = await handlePredictiveSearchRequest(
        createPredictiveSearchRequest(),
        "response",
      );

      assert(result, "expected a response");
      expect(result.status).toBe(429);
      expect(result.headers.get("retry-after")).toBe("7");
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.get("x-request-id")).toBeNull();
      const body = await result.json();
      expect(body).toEqual({
        error: {
          code: "invalid_predictive_search_request",
          message: "Predictive search is rate limited. Please try again later.",
        },
      });
      expect(JSON.stringify(body)).not.toContain("upstream");
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        "storefront api rate limited the predictive search",
        {
          scope: "predictive-search-api",
          error: expect.objectContaining({ name: "StorefrontApiError", status: 429 }),
        },
      );
    });

    it("still returns the 429 response when the configured logger fails", async () => {
      const logger = createTestLogger();
      logger.error.mockImplementation(() => {
        throw new Error("logger unavailable");
      });
      vi.spyOn(console, "error").mockImplementation(() => {});
      configureLogging({ logger });
      mockFetch.mockResolvedValueOnce(
        new Response("", { status: 429, headers: { "retry-after": "7" } }),
      );

      const result = await handlePredictiveSearchRequest(
        createPredictiveSearchRequest(),
        "response",
      );

      assert(result, "expected a response");
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(result.status).toBe(429);
      expect(result.headers.get("retry-after")).toBe("7");
    });

    it("doesn't log an invalid setting value", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });

      const result = await handlePredictiveSearchRequest(
        createPredictiveSearchRequest("?q=snow&limitScope=INVALID"),
      );

      assert(result, "expected a response");
      expect(result.status).toBe(400);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("omits Retry-After when the Storefront API sends a malformed value", async () => {
      configureLogging({ logger: createTestLogger() });
      mockFetch.mockResolvedValueOnce(
        new Response("", { status: 429, headers: { "retry-after": "soon; internal=1" } }),
      );

      const result = await handlePredictiveSearchRequest(
        createPredictiveSearchRequest(),
        "response",
      );

      assert(result, "expected a response");
      expect(result.status).toBe(429);
      expect(result.headers.has("retry-after")).toBe(false);
    });

    it.each([undefined, "response"] as const)(
      "keeps other Storefront API HTTP failures at 400 with rateLimitHandling=%s",
      async (rateLimitHandling) => {
        const logger = createTestLogger();
        configureLogging({ logger });
        mockFetch.mockResolvedValueOnce(
          new Response("<html>upstream 503 page</html>", {
            status: 503,
            headers: { "retry-after": "30" },
          }),
        );

        const result = await handlePredictiveSearchRequest(
          createPredictiveSearchRequest(),
          rateLimitHandling,
        );

        assert(result, "expected a response");
        expect(result.status).toBe(400);
        expect(result.headers.has("retry-after")).toBe(false);
        const body = await result.json();
        expect(body.error.code).toBe("invalid_predictive_search_request");
        expect(JSON.stringify(body)).not.toContain("upstream");
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith("predictive search request failed", {
          scope: "predictive-search-api",
          error: expect.objectContaining({ name: "StorefrontApiError", status: 503 }),
        });
      },
    );
  });
});
