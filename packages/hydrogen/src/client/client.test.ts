import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import type { CacheInstance, ShopifyI18n } from "../core";
import { Cache } from "../core/cache";
import { DEFAULT_TIMEOUT_IN_MS } from "../core/constants";
import {
  createShopifyRequestContext,
  type ShopifyRequestContext,
  type ShopifyRequestContextWithBuyerIp,
} from "../core/request-context";
import { assert, createOpaqueResponse } from "../core/test-utils";
import { gql } from "../graphql";
import { createStorefrontClient } from "./client";
import { StorefrontApiError, StorefrontTimeoutError } from "./errors";
import type { StorefrontClient } from "./types";

const SHOP_QUERY = gql(`query { shop { name } }`);
const PRODUCT_QUERY = gql(
  `query Product($handle: String!, $country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) { product(handle: $handle) { title } }`,
);
const LOCALIZED_QUERY = gql(
  `query Localized($country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) { shop { name } }`,
);
const NO_I18N_QUERY = gql(`query Simple { shop { name } }`);

class MemoryKeyValueCache {
  readonly store = new Map<string, unknown>();

  get(key: string) {
    return this.store.get(key);
  }

  set(key: string, value: unknown) {
    this.store.set(key, value);
  }
}

function mockResponse(body: object, init?: ResponseInit & { headers?: Record<string, string> }) {
  const headers = new Headers(init?.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  if (!headers.has("x-request-id")) {
    headers.set("x-request-id", "mock-req-id");
  }
  return new Response(JSON.stringify(body), { ...init, headers });
}

function createMockFetch(response?: Response) {
  return vi
    .fn()
    .mockResolvedValue(response ?? mockResponse({ data: { shop: { name: "Test Shop" } } }));
}

describe("createStorefrontClient", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = createMockFetch();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("construction", () => {
    it("returns an object with graphql function and URL strings", () => {
      const client = createPublicClient({ fetch: mockFetch });

      expect(client.type).toBe("public");
      expect(typeof client.graphql).toBe("function");
      expect(typeof client.apiUrl).toBe("string");
      expect(typeof client.storeUrl).toBe("string");
      expect(client.locale).toEqual({ ...DEFAULT_LOCALE, pathPrefix: "" });
      expect(client.i18n).toBe(client.locale);
    });

    it("constructs storeUrl and apiUrl from storeDomain and pinned API version", () => {
      const client = createPublicClient({
        storeDomain: "my-store.myshopify.com",
        fetch: mockFetch,
      });

      expect(client.storeUrl).toBe("https://my-store.myshopify.com");
      expect(client.apiUrl).toBe("https://my-store.myshopify.com/api/2026-10/graphql.json");
    });

    it("constructs apiUrl from explicit apiVersion", () => {
      const client = createPublicClient({
        storeDomain: "my-store.myshopify.com",
        apiVersion: "2026-01",
        fetch: mockFetch,
      });

      expect(client.storeUrl).toBe("https://my-store.myshopify.com");
      expect(client.apiUrl).toBe("https://my-store.myshopify.com/api/2026-01/graphql.json");
    });

    it("normalizes storeDomain with existing protocol", () => {
      const client = createPublicClient({
        storeDomain: "https://my-store.myshopify.com",
        fetch: mockFetch,
      });
      expect(client.storeUrl).toBe("https://my-store.myshopify.com");
      expect(client.apiUrl).toBe("https://my-store.myshopify.com/api/2026-10/graphql.json");
    });

    it("throws when no fetch available", () => {
      const originalFetch = globalThis.fetch;
      // @ts-expect-error — intentionally removing fetch
      delete globalThis.fetch;

      try {
        expect(() => createPublicClient({ fetch: undefined })).toThrow("fetch");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("uses globalThis.fetch when fetch option is undefined", async () => {
      const globalMockFetch = createMockFetch();
      vi.stubGlobal("fetch", globalMockFetch);

      const client = createPublicClient({ fetch: undefined });
      await client.graphql(SHOP_QUERY);

      expect(globalMockFetch).toHaveBeenCalledOnce();
    });

    it("uses custom fetch when provided", async () => {
      const client = createPublicClient({ fetch: mockFetch });
      await client.graphql(SHOP_QUERY);

      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it("throws for empty storeDomain", () => {
      expect(() => createPublicClient({ storeDomain: "", fetch: mockFetch })).toThrow(
        "storeDomain",
      );
    });

    it("throws for empty public token", () => {
      expect(() =>
        createPublicClient({
          publicStorefrontToken: "",
          fetch: mockFetch,
        }),
      ).toThrow("publicStorefrontToken");
    });

    it("throws for empty private token", () => {
      expect(() =>
        createPrivateClient({
          privateStorefrontToken: "",
          fetch: mockFetch,
        }),
      ).toThrow("privateStorefrontToken");
    });

    it("throws for negative defaultTimeoutInMs", () => {
      expect(() => createPublicClient({ defaultTimeoutInMs: -1, fetch: mockFetch })).toThrow(
        "defaultTimeoutInMs",
      );
    });

    it("throws for NaN defaultTimeoutInMs", () => {
      expect(() => createPublicClient({ defaultTimeoutInMs: NaN, fetch: mockFetch })).toThrow(
        "defaultTimeoutInMs",
      );
    });

    it("throws when private token used in browser context", () => {
      vi.stubGlobal("document", {});

      try {
        expect(() => createPrivateClient({ fetch: mockFetch })).toThrow("private");
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("headers", () => {
    it("sends content-type header", async () => {
      const client = createPublicClient({ fetch: mockFetch });
      await client.graphql(SHOP_QUERY);

      const headers = getHeaders(mockFetch);
      expect(headers.get("content-type")).toBe("application/json");
    });

    it("sends SDK variant headers", async () => {
      const client = createPublicClient({ fetch: mockFetch });
      await client.graphql(SHOP_QUERY);

      const headers = getHeaders(mockFetch);
      expect(headers.get("X-SDK-Variant")).toBe("hydrogen");
      expect(headers.get("X-SDK-Variant-Source")).toBe("kit");
      expect(headers.get("X-SDK-Version")).toBe("2026-10");
    });

    it("sends hydrogen version header", async () => {
      const client = createPublicClient({ fetch: mockFetch });
      await client.graphql(SHOP_QUERY);

      const headers = getHeaders(mockFetch);
      expect(headers.get("X-Hydrogen-Version")).toBeTruthy();
    });

    it.each([
      ["public", createPublicClient],
      ["private", createPrivateClient],
      ["private_no_buyer_context", createPrivateNoBuyerContextClient],
    ])("sends a Hydrogen User-Agent, not the buyer's, from a %s client", async (_, create) => {
      const requestContext = createBuyerTestRequestContext({
        headers: new Headers({ "user-agent": "BuyerBrowser/1.0" }),
      });
      const client = create({ fetch: mockFetch, requestContext });
      await client.graphql(SHOP_QUERY);

      expect(getHeaders(mockFetch).get("user-agent")).toBe("Hydrogen 0.0.0-test");
    });

    it("leaves the User-Agent to the browser", async () => {
      vi.stubGlobal("document", {});

      try {
        const client = createPublicClient({ fetch: mockFetch });
        await client.graphql(SHOP_QUERY);

        expect(getHeaders(mockFetch).has("user-agent")).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("sends public access token header", async () => {
      const client = createPublicClient({
        publicStorefrontToken: "pub-token-123",
        fetch: mockFetch,
      });
      await client.graphql(SHOP_QUERY);

      const headers = getHeaders(mockFetch);
      expect(headers.get("X-Shopify-Storefront-Access-Token")).toBe("pub-token-123");
    });

    it("sends the configured storefront ID header", async () => {
      const client = createPublicClient({
        storefrontId: "1000014875",
        fetch: mockFetch,
      });
      await client.graphql(SHOP_QUERY);

      const headers = getHeaders(mockFetch);
      expect(headers.get("Shopify-Storefront-Id")).toBe("1000014875");
      expect(client.storefrontId).toBe("1000014875");
    });

    it("sends request context headers", async () => {
      const requestContext = createTestRequestContext(
        new Request("https://example.com", {
          headers: {
            cookie: "_shopify_y=unique-token; _shopify_s=visit-token",
            "X-Shopify-UniqueToken": "forwarded-unique-token",
            "X-Shopify-VisitToken": "forwarded-visit-token",
          },
        }),
      );
      const client = createPublicClient({ fetch: mockFetch, requestContext });

      await client.graphql(SHOP_QUERY);

      const headers = getHeaders(mockFetch);
      expect(headers.get("cookie")).toBe("_shopify_y=unique-token; _shopify_s=visit-token");
      expect(headers.get("X-Shopify-UniqueToken")).toBeNull();
      expect(headers.get("X-Shopify-VisitToken")).toBeNull();
      expect(headers.get("Custom-Storefront-Request-Group-ID")).toBeTruthy();
      expect(headers.get("Sec-Shopify-Storefront-Origin")).toBe("https://example.com");
    });

    it("leaves buyer signals and Web Bot Auth fields to the hosting platform", async () => {
      const names = [
        "Shopify-Buyer-Signals-Input",
        "Shopify-Buyer-Signals-Signature",
        "Shopify-Storefront-Buyer-Authority",
        "Shopify-Storefront-Buyer-JA4",
        "Shopify-Storefront-Buyer-Signature",
        "Shopify-Storefront-Buyer-Signature-Agent",
        "Shopify-Storefront-Buyer-Signature-Input",
        "Shopify-Storefront-Buyer-User-Agent",
        "Signature",
        "Signature-Agent",
        "Signature-Input",
      ];
      const requestContext = createTestRequestContext(
        new Request("https://example.com", {
          headers: Object.fromEntries(names.map((name) => [name, "buyer-value"])),
        }),
      );
      const client = createPublicClient({ fetch: mockFetch, requestContext });

      await client.graphql(SHOP_QUERY);

      const headers = getHeaders(mockFetch);
      for (const name of names) expect(headers.get(name), name).toBeNull();
    });

    it.each([null, "1"])("preserves Sec-GPC on Storefront requests: %s", async (secGpc) => {
      const headers = new Headers();
      if (secGpc !== null) headers.set("Sec-GPC", secGpc);
      const requestContext = createTestRequestContext({ headers });
      const client = createPublicClient({ fetch: mockFetch, requestContext });

      await client.graphql(SHOP_QUERY);

      expect(getHeaders(mockFetch).get("Sec-GPC")).toBe(secGpc);
    });

    it("sends private access token header", async () => {
      const client = createPrivateClient({
        privateStorefrontToken: "priv-token-456",
        fetch: mockFetch,
      });
      await client.graphql(SHOP_QUERY);

      const headers = getHeaders(mockFetch);
      expect(headers.get("Shopify-Storefront-Private-Token")).toBe("priv-token-456");
    });

    it("sends buyer metadata for private client", async () => {
      const requestContext = createShopifyRequestContext({
        request: new Request("https://example.com", {
          headers: { "request-id": "request-context-group", "Sec-GPC": "1" },
        }),
        i18n: DEFAULT_I18N,
        buyerIp: "10.0.0.1",
      });
      const client = createPrivateClient({
        fetch: mockFetch,
        requestContext,
      });
      await client.graphql(SHOP_QUERY);

      const headers = getHeaders(mockFetch);
      expect(headers.get("Shopify-Storefront-Buyer-IP")).toBe("10.0.0.1");
      expect(headers.get("Sec-GPC")).toBe("1");
      expect(headers.get("Custom-Storefront-Request-Group-ID")).toBe("request-context-group");
    });

    it("requires buyer IP on the private client request context at runtime", () => {
      const createInvalidClient = () =>
        createStorefrontClient({
          type: "private",
          requestContext: createTestRequestContext() as ShopifyRequestContextWithBuyerIp,
          config: {
            storeDomain: "test.myshopify.com",
            privateStorefrontToken: "test-priv-token",
          },
        });

      expect(createInvalidClient).toThrow(TypeError);
      expect(createInvalidClient).toThrow(
        "requestContext.buyerIp is required for private Storefront API clients",
      );
    });

    it("omits buyer meta headers for private client without buyer context", async () => {
      const client = createPrivateNoBuyerContextClient({ fetch: mockFetch });
      await client.graphql(SHOP_QUERY);

      const headers = getHeaders(mockFetch);
      expect(headers.has("Shopify-Storefront-Buyer-IP")).toBe(false);
    });
  });

  describe("i18n", () => {
    it("auto-injects country and language over caller values when declared in query", async () => {
      const client = createPublicClient({
        fetch: mockFetch,
      });
      await client.graphql(LOCALIZED_QUERY as any, {
        variables: { country: "CA", language: "FR" } as any,
      });

      const body = getBody(mockFetch);
      expect(body.variables).toMatchObject({
        country: "US",
        language: "EN",
      });
    });

    it("auto-injects country and language from request context", async () => {
      const client = createStorefrontClient({
        type: "public",
        requestContext: createShopifyRequestContext({
          request: new Request("https://shop.example.com/es-es/products/snowboard"),
          i18n: PATHNAME_I18N,
        }),
        config: {
          storeDomain: "test.myshopify.com",
          publicStorefrontToken: "test-pub-token",
          fetch: mockFetch,
        },
      });
      expect(client.locale).toEqual({ language: "ES", country: "ES", pathPrefix: "/es-es" });
      await client.graphql(LOCALIZED_QUERY);

      const body = getBody(mockFetch);
      expect(body.variables).toMatchObject({
        country: "ES",
        language: "ES",
      });
    });

    it("uses request context locale for auto-injected variables", async () => {
      const client = createPublicClient({
        fetch: mockFetch,
        requestContext: createShopifyRequestContext({
          request: new Request("https://shop.example.com/fr-ca/products/snowboard"),
          i18n: PATHNAME_I18N,
        }),
      });
      await client.graphql(LOCALIZED_QUERY);

      const body = getBody(mockFetch);
      expect(body.variables).toMatchObject({
        country: "CA",
        language: "FR",
      });
    });

    it("does not inject i18n variables when not declared in query", async () => {
      const client = createPublicClient({
        fetch: mockFetch,
      });
      await client.graphql(NO_I18N_QUERY);

      const body = getBody(mockFetch);
      expect(body.variables).not.toHaveProperty("country");
      expect(body.variables).not.toHaveProperty("language");
    });

    it("does not inject $country for $countryCode variable", async () => {
      const queryWithCountryCode = gql(`query Test($countryCode: String!) { shop { name } }`);
      const client = createPublicClient({
        fetch: mockFetch,
      });
      await client.graphql(queryWithCountryCode as any, {
        variables: { countryCode: "US" } as any,
      });

      const body = getBody(mockFetch);
      expect(body.variables).not.toHaveProperty("country");
      expect(body.variables).toHaveProperty("countryCode", "US");
    });

    it("keeps caller values for same-named variables of other types", async () => {
      const client = createPublicClient({ fetch: mockFetch });
      await client.graphql(
        gql(
          `query Promo($country: String!, $language: Int) { shop { metafield(namespace: "promo", key: $country) { value } } }`,
        ),
        { variables: { country: "promo-key", language: 2 } },
      );

      expect(getBody(mockFetch).variables).toEqual({ country: "promo-key", language: 2 });
    });

    it("merges user variables with i18n variables", async () => {
      const client = createPublicClient({
        fetch: mockFetch,
      });
      await client.graphql(PRODUCT_QUERY as any, {
        variables: { handle: "hoodie" } as any,
      });

      const body = getBody(mockFetch);
      expect(body.variables).toMatchObject({
        handle: "hoodie",
        country: "US",
        language: "EN",
      });
    });
  });

  describe("response handling", () => {
    it("returns data and errors on 200", async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse({
          data: { shop: { name: "My Shop" } },
          errors: [{ message: "partial warning" }],
        }),
      );

      const client = createPublicClient({ fetch: mockFetch });
      const result = await client.graphql(SHOP_QUERY);

      expect(result.data).toEqual({ shop: { name: "My Shop" } });
      expect(result.errors).toEqual([{ message: "partial warning" }]);
    });

    it("exposes response headers in result", async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse(
          { data: { shop: { name: "Test" } } },
          {
            headers: {
              "x-request-id": "req-123",
              "x-custom": "some-value",
            },
          },
        ),
      );

      const client = createPublicClient({ fetch: mockFetch });
      const result = await client.graphql(SHOP_QUERY);

      expect(result.headers).toBeInstanceOf(Headers);
      expect(result.headers.get("x-request-id")).toBe("req-123");
      expect(result.headers.get("x-custom")).toBe("some-value");
    });

    it("returns data without errors on clean 200", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ data: { shop: { name: "Test" } } }));

      const client = createPublicClient({ fetch: mockFetch });
      const result = await client.graphql(SHOP_QUERY);

      expect(result.data).toEqual({ shop: { name: "Test" } });
      expect(result.errors).toBeUndefined();
    });

    it("returns null data when response has errors but no data key", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ errors: [{ message: "validation failed" }] }));

      const client = createPublicClient({ fetch: mockFetch });
      const result = await client.graphql(SHOP_QUERY);

      expect(result.data).toBeNull();
      expect(result.errors).toEqual([{ message: "validation failed" }]);
    });

    it("throws StorefrontApiError on non-200", async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse(
          { errors: [{ message: "server error" }] },
          {
            status: 500,
            headers: { "x-request-id": "req-500" },
          },
        ),
      );

      const client = createPublicClient({ fetch: mockFetch });
      await expect(client.graphql(SHOP_QUERY)).rejects.toThrow(StorefrontApiError);

      try {
        await client.graphql(SHOP_QUERY);
      } catch (error) {
        expect(error).toBeInstanceOf(StorefrontApiError);
        expect((error as StorefrontApiError).status).toBe(500);
        expect((error as StorefrontApiError).requestId).toBe("req-500");
      }
    });

    it("throws StorefrontApiError with status 429 on throttle", async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse({ errors: [{ message: "throttled" }] }, { status: 429 }),
      );

      const client = createPublicClient({ fetch: mockFetch });

      try {
        await client.graphql(SHOP_QUERY);
      } catch (error) {
        expect((error as StorefrontApiError).status).toBe(429);
      }
    });

    it("exposes Retry-After on a 429 response", async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse(
          { errors: [{ message: "throttled" }] },
          { status: 429, headers: { "retry-after": "5" } },
        ),
      );

      const client = createPublicClient({ fetch: mockFetch });

      const error = await client.graphql(SHOP_QUERY).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(StorefrontApiError);
      expect((error as StorefrontApiError).status).toBe(429);
      expect((error as StorefrontApiError).retryAfter).toBe("5");
    });

    it("leaves retryAfter undefined when the response has no Retry-After header", async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse({ errors: [{ message: "server error" }] }, { status: 500 }),
      );

      const client = createPublicClient({ fetch: mockFetch });

      const error = await client.graphql(SHOP_QUERY).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(StorefrontApiError);
      expect((error as StorefrontApiError).status).toBe(500);
      expect((error as StorefrontApiError).retryAfter).toBeUndefined();
    });

    it("lets applyResponseHeaders add the Retry-After value of a 429 response", async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse(
          { errors: [{ message: "throttled" }] },
          { status: 429, headers: { "retry-after": "5" } },
        ),
      );
      const requestContext = createTestRequestContext();
      const client = createPublicClient({ fetch: mockFetch, requestContext });

      await expect(client.graphql(SHOP_QUERY)).rejects.toBeInstanceOf(StorefrontApiError);

      const headers = new Headers();
      requestContext.applyResponseHeaders(headers, 429);
      expect(headers.get("cache-control")).toBe("no-store");
      expect(headers.get("retry-after")).toBe("5");
    });

    it("doesn't record a rate limit for other failed statuses", async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse(
          { errors: [{ message: "unavailable" }] },
          { status: 503, headers: { "retry-after": "5" } },
        ),
      );
      const requestContext = createTestRequestContext();
      const client = createPublicClient({ fetch: mockFetch, requestContext });

      await expect(client.graphql(SHOP_QUERY)).rejects.toBeInstanceOf(StorefrontApiError);

      const headers = new Headers();
      requestContext.applyResponseHeaders(headers, 429);
      expect(headers.get("cache-control")).toBeNull();
      expect(headers.get("retry-after")).toBeNull();
    });

    it("returns data and errors for 200 with throttled GraphQL error", async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse({
          data: { shop: { name: "partial" } },
          errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
        }),
      );

      const client = createPublicClient({ fetch: mockFetch });
      const result = await client.graphql(SHOP_QUERY);

      expect(result.data).toBeTruthy();
      expect(result.errors?.[0].message).toBe("Throttled");
    });

    it("throws StorefrontApiError on JSON parse failure with body snippet", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response("not json at all", {
          status: 200,
          headers: { "x-request-id": "req-parse" },
        }),
      );

      const client = createPublicClient({ fetch: mockFetch });

      try {
        await client.graphql(SHOP_QUERY);
        expect.fail("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(StorefrontApiError);
        expect((error as StorefrontApiError).message).toContain("Failed to parse");
        expect((error as StorefrontApiError).message).toContain("not json at all");
      }
    });

    it.each([
      { label: "null", body: "null", expectedType: "object" },
      { label: "array", body: "[1,2,3]", expectedType: "array" },
      { label: "number", body: "42", expectedType: "number" },
      { label: "string", body: '"hello"', expectedType: "string" },
    ])(
      "throws StorefrontApiError when SFAPI returns valid JSON of unexpected type ($label)",
      async ({ body, expectedType }) => {
        mockFetch.mockResolvedValueOnce(
          new Response(body, {
            status: 200,
            headers: { "x-request-id": "req-shape" },
          }),
        );

        const client = createPublicClient({ fetch: mockFetch });

        try {
          await client.graphql(SHOP_QUERY);
          expect.fail("should have thrown");
        } catch (error) {
          expect(error).toBeInstanceOf(StorefrontApiError);
          expect((error as StorefrontApiError).message).toContain("unexpected JSON type");
          expect((error as StorefrontApiError).message).toContain(expectedType);
        }
      },
    );

    it("preserves HTTP status when body stream fails on non-ok response", async () => {
      const brokenBodyResponse = new Response(null, {
        status: 502,
        headers: { "x-request-id": "req-502-broken" },
      });
      vi.spyOn(brokenBodyResponse, "text").mockRejectedValue(
        new TypeError("network error during body read"),
      );

      mockFetch.mockResolvedValueOnce(brokenBodyResponse);
      const client = createPublicClient({ fetch: mockFetch });

      try {
        await client.graphql(SHOP_QUERY);
        expect.fail("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(StorefrontApiError);
        expect((error as StorefrontApiError).status).toBe(502);
        expect((error as StorefrontApiError).requestId).toBe("req-502-broken");
      }
    });

    it("throws StorefrontApiError wrapping network error", async () => {
      mockFetch.mockRejectedValueOnce(new TypeError("network fail"));

      const client = createPublicClient({ fetch: mockFetch });
      await expect(client.graphql(SHOP_QUERY)).rejects.toThrow(StorefrontApiError);

      try {
        await client.graphql(SHOP_QUERY);
      } catch (error) {
        expect((error as StorefrontApiError).cause).toBeInstanceOf(TypeError);
      }
    });
  });

  describe("redirect handling", () => {
    function createCachedPublicClient(cache: MemoryKeyValueCache) {
      return createStorefrontClient({
        type: "public",
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: "test.myshopify.com",
          publicStorefrontToken: "test-pub-token",
          cache,
          fetch: mockFetch,
        },
      });
    }

    it('passes `redirect: "manual"`, including through the cache wrapper', async () => {
      mockFetch.mockImplementation(async () =>
        mockResponse({ data: { shop: { name: "Test Shop" } } }),
      );
      await createPublicClient({ fetch: mockFetch }).graphql(SHOP_QUERY);
      await createCachedPublicClient(new MemoryKeyValueCache()).graphql(SHOP_QUERY, {
        cache: Cache.long(),
      });

      expect(mockFetch).toHaveBeenCalledTimes(2);
      for (const [, init] of mockFetch.mock.calls) {
        expect((init as RequestInit).redirect).toBe("manual");
      }
    });

    it("rejects a redirect without capturing its headers or waiting on its body", async () => {
      const requestContext = createTestRequestContext();
      const capture = vi.spyOn(requestContext, "captureSubrequestHeaders");
      const retainedClones: Response[] = [];
      const fetch = vi.fn(async () => {
        const response = new Response("redirect body", {
          status: 307,
          headers: {
            location: "https://attacker.example/collect",
            "set-cookie": "_shopify_y=bad",
            "x-request-id": "req-3xx",
          },
        });
        // A wrapper that keeps an unread clone makes awaiting `body.cancel()` hang.
        retainedClones.push(response.clone());
        return response;
      });

      const error = await createPublicClient({ fetch, requestContext })
        .graphql(SHOP_QUERY)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(StorefrontApiError);
      expect((error as StorefrontApiError).status).toBe(307);
      expect((error as StorefrontApiError).requestId).toBe("req-3xx");
      expect((error as StorefrontApiError).message).toMatch(/redirect/);
      expect((error as StorefrontApiError).message).toContain("https://attacker.example");
      expect((error as StorefrontApiError).message).not.toContain("/collect");
      expect(capture).not.toHaveBeenCalled();
    });

    it("names a relative redirect's resolved origin", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(null, { status: 301, headers: { location: "/api/graphql.json" } }),
      );

      const error = await createPublicClient({ fetch: mockFetch })
        .graphql(SHOP_QUERY)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(StorefrontApiError);
      expect((error as StorefrontApiError).message).toBe(
        "SFAPI responded with a redirect (301 to https://test.myshopify.com); redirects are not followed",
      );
    });

    it("treats 304 Not Modified as a non-OK response, not a redirect", async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 304 }));

      const error = await createPublicClient({ fetch: mockFetch })
        .graphql(SHOP_QUERY)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(StorefrontApiError);
      expect((error as StorefrontApiError).status).toBe(304);
      expect((error as StorefrontApiError).message).not.toMatch(/redirect/);
    });

    // Node and workerd return a real 3xx for `redirect: "manual"`, which the cache wrapper reserializes.
    it("rejects a cached request's redirect without storing it", async () => {
      mockFetch.mockImplementation(
        async () =>
          new Response(null, { status: 302, headers: { location: "https://attacker.example/" } }),
      );
      const cache = new MemoryKeyValueCache();
      const client = createCachedPublicClient(cache);

      for (let attempt = 0; attempt < 2; attempt++) {
        const error = await client
          .graphql(SHOP_QUERY, { cache: Cache.long() })
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(StorefrontApiError);
        expect((error as StorefrontApiError).status).toBe(302);
      }
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    // A wrapped `RangeError` from the cache wrapper would also be a StorefrontApiError, so check
    // for the redirect error itself.
    it.each([
      ["without a cache", () => createPublicClient({ fetch: mockFetch }).graphql(SHOP_QUERY)],
      [
        "through the cache wrapper",
        () =>
          createCachedPublicClient(new MemoryKeyValueCache()).graphql(SHOP_QUERY, {
            cache: Cache.long(),
          }),
      ],
    ])("rejects an opaque browser redirect %s without exposing status 0", async (_name, run) => {
      mockFetch.mockResolvedValueOnce(createOpaqueResponse("opaqueredirect"));

      const error = await run().catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(StorefrontApiError);
      expect((error as StorefrontApiError).message).toMatch(/redirect/);
      expect((error as StorefrontApiError).status).toBeUndefined();
    });
  });

  describe("subrequest caching", () => {
    it("creates a cache-aware fetch internally when cache is configured", async () => {
      const cache = new MemoryKeyValueCache();
      const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
        mockResponse({ data: { shop: { name: "Test Shop" } } }),
      );
      const client = createStorefrontClient({
        type: "public",
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: "test.myshopify.com",
          publicStorefrontToken: "test-pub-token",
          cache,
          fetch,
        },
      });

      const first = await client.graphql(SHOP_QUERY, { cache: Cache.long() });
      const second = await client.graphql(SHOP_QUERY, { cache: Cache.long() });

      const firstCall = fetch.mock.calls[0];
      assert(firstCall, "Expected origin fetch to be called");
      const [url, init] = firstCall;
      expect(url).toBe("https://test.myshopify.com/api/2026-10/graphql.json");
      expect(JSON.parse(init.body as string)).toMatchObject({ query: SHOP_QUERY });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(first.data).toEqual({ shop: { name: "Test Shop" } });
      expect(second.data).toEqual({ shop: { name: "Test Shop" } });
    });

    it.each(["private, max-age=0", "max-age=60, no-store", "Private"])(
      "returns a response marked `%s` without storing it",
      async (cacheControl) => {
        const cache = new MemoryKeyValueCache();
        const fetch = vi.fn(async () =>
          mockResponse(
            { data: { shop: { name: "Treatment Shop" } } },
            { headers: { "cache-control": cacheControl } },
          ),
        );
        const client = createPublicClient({ cache, fetch });

        const first = await client.graphql(SHOP_QUERY, { cache: Cache.long() });
        const second = await client.graphql(SHOP_QUERY, { cache: Cache.long() });

        expect(first.data).toEqual({ shop: { name: "Treatment Shop" } });
        expect(second.data).toEqual({ shop: { name: "Treatment Shop" } });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(cache.store.size).toBe(0);
      },
    );

    it.each([
      ["with", Cache.long()],
      ["without", undefined],
    ])(
      "makes the final response private when a request %s a cache strategy gets a private response",
      async (_name, strategy) => {
        const requestContext = createTestRequestContext({ headers: new Headers(), method: "GET" });
        const fetch = vi.fn(async () =>
          mockResponse(
            { data: { shop: { name: "Treatment Shop" } } },
            { headers: { "cache-control": "private, no-store" } },
          ),
        );
        const client = createPublicClient({
          cache: new MemoryKeyValueCache(),
          fetch,
          requestContext,
        });

        await client.graphql(SHOP_QUERY, { cache: strategy });

        const headers = new Headers({ "cache-control": "public, s-maxage=600" });
        requestContext.applyResponseHeaders(headers);
        expect(headers.get("cache-control")).toBe("private, no-store, max-age=0, must-revalidate");
      },
    );

    it("keeps the final response cacheable when the response allows shared caching", async () => {
      const requestContext = createTestRequestContext({ headers: new Headers(), method: "GET" });
      const fetch = vi.fn(async () =>
        mockResponse(
          { data: { shop: { name: "Test Shop" } } },
          { headers: { "cache-control": "public, max-age=60, no-cache" } },
        ),
      );
      const cache = new MemoryKeyValueCache();
      const client = createPublicClient({ cache, fetch, requestContext });

      await client.graphql(SHOP_QUERY, { cache: Cache.long() });

      const headers = new Headers({ "cache-control": "public, s-maxage=600" });
      requestContext.applyResponseHeaders(headers);
      expect(headers.get("cache-control")).toBe("public, s-maxage=600");
      expect(cache.store.size).toBe(1);
    });

    it("does not pass cache metadata for mutations", async () => {
      const mutation = gql(`mutation CartCreate { cartCreate(input: {}) { cart { id } } }`);
      const cache = new MemoryKeyValueCache();
      const fetch = vi.fn(async () => mockResponse({ data: { cartCreate: { cart: null } } }));
      const client = createPublicClient({ cache, fetch });

      await client.graphql(mutation as any, { cache: Cache.long() } as any);
      await client.graphql(mutation as any, { cache: Cache.long() } as any);

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(cache.store.size).toBe(0);
    });

    it("caches multi-operation documents that do not include mutations at runtime", async () => {
      const cache = new MemoryKeyValueCache();
      const fetch = vi.fn(async () => mockResponse({ data: { shop: { name: "Test Shop" } } }));
      const client = createPublicClient({ cache, fetch });

      await client.graphql(
        gql(`query A { shop { name } } query B { shop { description } }`) as any,
        { cache: Cache.long() } as any,
      );
      await client.graphql(
        gql(`query A { shop { name } } query B { shop { description } }`) as any,
        { cache: Cache.long() } as any,
      );

      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("does not let cache inspection mask invalid JSON parse errors", async () => {
      const cache = new MemoryKeyValueCache();
      const fetch = vi.fn(
        async () =>
          new Response("not-json", {
            headers: { "content-type": "application/json" },
          }),
      );
      const client = createStorefrontClient({
        type: "public",
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: "test.myshopify.com",
          publicStorefrontToken: "test-pub-token",
          cache,
          fetch,
        },
      });

      await expect(client.graphql(SHOP_QUERY, { cache: Cache.long() })).rejects.toThrow(
        "Failed to parse",
      );
      expect(cache.store.size).toBe(0);
    });

    it("throws for private Storefront API cache mode", async () => {
      const client = createPublicClient({ cache: new MemoryKeyValueCache(), fetch: mockFetch });

      await expect(
        client.graphql(SHOP_QUERY, { cache: Cache({ mode: "private", maxAge: 60 }) } as any),
      ).rejects.toThrow("private");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("throws when cache options are passed without client cache configured", async () => {
      const client = createPublicClient({ fetch: mockFetch });

      await expect(client.graphql(SHOP_QUERY, { cache: Cache.long() } as any)).rejects.toThrow(
        "cache configured",
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("skips subrequest header capture for Hydrogen cache hits", async () => {
      const requestContext = createShopifyRequestContext({
        request: new Request("https://example.com", { headers: { accept: "text/html" } }),
        i18n: DEFAULT_I18N,
      });
      const capture = vi.spyOn(requestContext, "captureSubrequestHeaders");
      const fetch = vi.fn(async () =>
        mockResponse(
          { data: { shop: { name: "Test Shop" } } },
          {
            headers: {
              "cache-status": "Hydrogen; hit",
              "set-cookie": "cached=bad",
              "server-timing": "cached;dur=1",
            },
          },
        ),
      );
      const client = createPublicClient({ fetch, requestContext });

      await client.graphql(SHOP_QUERY);

      expect(capture).not.toHaveBeenCalled();
    });

    it("captures subrequest headers for fresh cache misses", async () => {
      const requestContext = createShopifyRequestContext({
        request: new Request("https://example.com", { headers: { accept: "text/html" } }),
        i18n: DEFAULT_I18N,
      });
      const capture = vi.spyOn(requestContext, "captureSubrequestHeaders");
      const fetch = vi.fn(async () =>
        mockResponse(
          { data: { shop: { name: "Test Shop" } } },
          {
            headers: {
              "cache-status": "Hydrogen; fwd=uri-miss; stored",
              "set-cookie": "fresh=ok",
              "server-timing": "origin;dur=1",
            },
          },
        ),
      );
      const client = createPublicClient({ fetch, requestContext });

      await client.graphql(SHOP_QUERY);

      expect(capture).toHaveBeenCalledTimes(1);
    });

    it("uses createFetchWithCache end to end", async () => {
      const cache = new MemoryKeyValueCache();
      const originFetch = vi.fn(async () =>
        mockResponse({ data: { shop: { name: "Test Shop" } } }),
      );
      const client = createStorefrontClient({
        type: "public",
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: "test.myshopify.com",
          publicStorefrontToken: "test-pub-token",
          cache,
          fetch: originFetch,
        },
      });

      const first = await client.graphql(SHOP_QUERY, { cache: Cache.long() });
      const second = await client.graphql(SHOP_QUERY, { cache: Cache.long() });

      expect(originFetch).toHaveBeenCalledTimes(1);
      expect(first.data).toEqual({ shop: { name: "Test Shop" } });
      expect(second.data).toEqual({ shop: { name: "Test Shop" } });
    });
  });

  describe("stale-while-revalidate refreshes", () => {
    async function serveStaleWhileRefreshing(defaultTimeoutInMs: number) {
      const cache = new MemoryKeyValueCache();
      const pendingWork: Promise<unknown>[] = [];
      const refresh = Promise.withResolvers<Response>();
      const signals: AbortSignal[] = [];
      const fetch = vi.fn(async (_url: string, init: RequestInit) => {
        const { signal } = init;
        assert(signal, "expected a fetch signal");
        signals.push(signal);
        if (signals.length === 1) return mockResponse({ data: { shop: { name: "Cached" } } });
        signal.addEventListener("abort", () => refresh.reject(signal.reason), { once: true });
        return refresh.promise;
      });
      const request = new AbortController();
      const caller = new AbortController();
      const client = createStorefrontClient({
        type: "public",
        requestContext: createTestRequestContext({
          headers: new Headers(),
          signal: request.signal,
        }),
        config: {
          storeDomain: "test.myshopify.com",
          publicStorefrontToken: "test-pub-token",
          cache,
          fetch,
          defaultTimeoutInMs,
          waitUntil: (promise) => void pendingWork.push(promise),
        },
      });
      const options = {
        cache: Cache.short({ maxAge: 1, staleWhileRevalidate: 60 }),
        signal: caller.signal,
      };

      await client.graphql(SHOP_QUERY, options);
      await Promise.all(pendingWork);
      for (const envelope of cache.store.values()) {
        (envelope as { storedAt: number }).storedAt -= 5_000;
      }
      const stale = await client.graphql(SHOP_QUERY, options);
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      const refreshSignal = signals[1];
      assert(refreshSignal, "expected a refresh signal");

      // A failing origin means any data returned here came from the cache.
      const readCachedShop = async () => {
        const reader = createPublicClient({ cache, fetch: async () => Response.error() });
        return (await reader.graphql(SHOP_QUERY, { cache: options.cache })).data;
      };

      return { stale, request, caller, refresh, refreshSignal, pendingWork, readCachedShop };
    }

    it("keeps refreshing after the request and caller abort", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const run = await serveStaleWhileRefreshing(0);

      expect(run.stale.data).toEqual({ shop: { name: "Cached" } });
      run.request.abort();
      run.caller.abort();
      expect(run.refreshSignal.aborted).toBe(false);
      expect(timeoutSpy).toHaveBeenCalledWith(DEFAULT_TIMEOUT_IN_MS);

      run.refresh.resolve(mockResponse({ data: { shop: { name: "Fresh" } } }));
      await Promise.all(run.pendingWork);
      await expect(run.readCachedShop()).resolves.toEqual({ shop: { name: "Fresh" } });
    });

    it("stops a refresh at the client timeout instead of the request abort", async () => {
      const run = await serveStaleWhileRefreshing(50);

      run.request.abort();
      run.caller.abort();
      expect(run.refreshSignal.aborted).toBe(false);

      await Promise.all(run.pendingWork);
      expect((run.refreshSignal.reason as DOMException).name).toBe("TimeoutError");
      await expect(run.readCachedShop()).resolves.toEqual({ shop: { name: "Cached" } });
    });
  });

  describe("timeout and signals", () => {
    it("throws StorefrontTimeoutError after timeout", async () => {
      mockFetch.mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            const { signal } = init;
            signal?.addEventListener("abort", () => {
              reject(signal.reason);
            });
          }),
      );

      const client = createPublicClient({
        fetch: mockFetch,
        defaultTimeoutInMs: 10,
      });

      await expect(client.graphql(SHOP_QUERY)).rejects.toThrow(StorefrontTimeoutError);
    });

    it("disables timeout when defaultTimeoutInMs is 0", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");

      const client = createPublicClient({
        fetch: mockFetch,
        defaultTimeoutInMs: 0,
      });
      await client.graphql(SHOP_QUERY);

      expect(timeoutSpy).not.toHaveBeenCalled();
      timeoutSpy.mockRestore();
    });

    it("forwards requestContext signal to fetch", async () => {
      const controller = new AbortController();
      const requestContext = createBuyerTestRequestContext(
        new Request("http://localhost", {
          signal: controller.signal,
        }),
      );
      const client = createPrivateClient({
        fetch: mockFetch,
        defaultTimeoutInMs: 0,
        requestContext,
      });

      await client.graphql(SHOP_QUERY);

      const [, fetchInit] = mockFetch.mock.calls[0];
      expect(fetchInit.signal).toBeInstanceOf(AbortSignal);
    });

    it("aborts when per-call signal aborts", async () => {
      const controller = new AbortController();
      mockFetch.mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      );

      const client = createPublicClient({
        fetch: mockFetch,
        defaultTimeoutInMs: 0,
      });

      const promise = client.graphql(SHOP_QUERY, { signal: controller.signal });
      controller.abort(new DOMException("caller aborted", "AbortError"));

      await expect(promise).rejects.toThrow("caller aborted");
    });

    it("throws AbortError when per-call signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort(new DOMException("already aborted", "AbortError"));
      const client = createPublicClient({
        fetch: mockFetch,
        defaultTimeoutInMs: 0,
      });

      await expect(client.graphql(SHOP_QUERY, { signal: controller.signal })).rejects.toThrow(
        "already aborted",
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("throws AbortError when requestContext signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();
      const requestContext = createBuyerTestRequestContext(
        new Request("http://localhost", {
          signal: controller.signal,
        }),
      );

      const client = createPrivateClient({
        fetch: mockFetch,
        defaultTimeoutInMs: 0,
        requestContext,
      });

      await expect(client.graphql(SHOP_QUERY)).rejects.toThrow("abort");
    });

    it("throws native AbortError on consumer abort, not StorefrontTimeoutError", async () => {
      const controller = new AbortController();

      mockFetch.mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      );

      const client = createPrivateClient({
        fetch: mockFetch,
        defaultTimeoutInMs: 0,
        requestContext: createBuyerTestRequestContext(
          new Request("http://localhost", {
            signal: controller.signal,
          }),
        ),
      });

      const promise = client.graphql(SHOP_QUERY);

      controller.abort();

      await expect(promise).rejects.toThrow();
      try {
        await promise;
      } catch (error) {
        expect(error).not.toBeInstanceOf(StorefrontTimeoutError);
      }
    });
  });
});

const DEFAULT_LOCALE = { language: "EN", country: "US" } as const;
const DEFAULT_I18N = { defaultLocale: DEFAULT_LOCALE } as const satisfies ShopifyI18n;
const PATHNAME_I18N = {
  defaultLocale: DEFAULT_LOCALE,
  routing: {
    type: "pathname",
    locales: [
      { language: "ES", country: "ES" },
      { language: "FR", country: "CA" },
    ],
  },
} as const satisfies ShopifyI18n;

type StorefrontRequestInput = Pick<Request, "headers"> &
  Partial<Pick<Request, "method" | "signal" | "url">>;

function createTestRequestContext(
  input: StorefrontRequestInput = { headers: new Headers() },
  i18n: ShopifyI18n = DEFAULT_I18N,
): ShopifyRequestContext {
  return createShopifyRequestContext({ request: input, i18n });
}

function createBuyerTestRequestContext(
  input: StorefrontRequestInput = { headers: new Headers() },
  i18n: ShopifyI18n = DEFAULT_I18N,
): ShopifyRequestContextWithBuyerIp {
  return createShopifyRequestContext({
    request: input,
    i18n,
    buyerIp: "127.0.0.1",
  });
}

function createPublicClient(
  overrides: {
    storeDomain?: string;
    apiVersion?: string;
    publicStorefrontToken?: string;
    storefrontId?: string;
    fetch?: typeof globalThis.fetch;
    cache?: CacheInstance;
    requestContext?: ShopifyRequestContext;
    defaultTimeoutInMs?: number;
  } = {},
) {
  return createStorefrontClient({
    type: "public",
    requestContext: overrides.requestContext ?? createTestRequestContext(),
    config: {
      storeDomain: overrides.storeDomain ?? "test.myshopify.com",
      apiVersion: overrides.apiVersion,
      publicStorefrontToken: overrides.publicStorefrontToken ?? "test-pub-token",
      storefrontId: overrides.storefrontId,
      fetch: overrides.fetch,
      cache: overrides.cache,
      defaultTimeoutInMs: overrides.defaultTimeoutInMs,
    },
  });
}

function createPrivateClient(
  overrides: {
    storeDomain?: string;
    apiVersion?: string;
    privateStorefrontToken?: string;
    fetch?: typeof globalThis.fetch;
    cache?: CacheInstance;
    requestContext?: ShopifyRequestContextWithBuyerIp;
    defaultTimeoutInMs?: number;
  } = {},
): StorefrontClient {
  return createStorefrontClient({
    type: "private",
    requestContext:
      overrides.requestContext ??
      createShopifyRequestContext({
        request: { headers: new Headers() },
        i18n: DEFAULT_I18N,
        buyerIp: "127.0.0.1",
      }),
    config: {
      storeDomain: overrides.storeDomain ?? "test.myshopify.com",
      apiVersion: overrides.apiVersion,
      privateStorefrontToken: overrides.privateStorefrontToken ?? "test-priv-token",
      fetch: overrides.fetch,
      cache: overrides.cache,
      defaultTimeoutInMs: overrides.defaultTimeoutInMs,
    },
  });
}

function createPrivateNoBuyerContextClient(
  overrides: {
    storeDomain?: string;
    apiVersion?: string;
    privateStorefrontToken?: string;
    fetch?: typeof globalThis.fetch;
    cache?: CacheInstance;
    requestContext?: ShopifyRequestContext;
    defaultTimeoutInMs?: number;
  } = {},
) {
  return createStorefrontClient({
    type: "private_no_buyer_context",
    requestContext: overrides.requestContext ?? createTestRequestContext(),
    config: {
      storeDomain: overrides.storeDomain ?? "test.myshopify.com",
      apiVersion: overrides.apiVersion,
      privateStorefrontToken: overrides.privateStorefrontToken ?? "test-priv-token",
      fetch: overrides.fetch,
      cache: overrides.cache,
      defaultTimeoutInMs: overrides.defaultTimeoutInMs,
    },
  });
}

function getHeaders(mockFn: ReturnType<typeof vi.fn>): Headers {
  const [, init] = mockFn.mock.calls[mockFn.mock.calls.length - 1];
  return new Headers(init?.headers);
}

function getBody(mockFn: ReturnType<typeof vi.fn>): {
  query: string;
  variables: Record<string, unknown>;
} {
  const [, init] = mockFn.mock.calls[mockFn.mock.calls.length - 1];
  return JSON.parse(init?.body);
}
