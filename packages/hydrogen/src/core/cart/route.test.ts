import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";

import { createStorefrontClient } from "../../client/client";
import { createCustomerSession } from "../../customer-account/session";
import { gql } from "../../graphql";
import { configureLogging } from "../logging";
import { createShopifyRequestContext } from "../request-context";
import { handleShopifyRoutes as handleShopifyRoutesImpl } from "../request-routing/handle-shopify-routes";
import type { ShopifyRouteHandlerGroup } from "../request-routing/registered-routes";
import { assert, createTestLogger } from "../test-utils";
import { createCartServerHandlers } from "./server-handlers";

type TestStorefrontConfig = {
  storeDomain: string;
  locale?: { country: "US" | "CA"; language: "EN" | "FR" };
};

const DEFAULT_LOCALE = { country: "US", language: "EN" } as const;

const defaultConfig: TestStorefrontConfig = {
  storeDomain: "https://test-store.myshopify.com",
};
const APP_ORIGIN = "https://my-app.com";
const CUSTOMER_ACCESS_TOKEN = "customer-access-token";

const MOCK_LINE_COST = {
  totalAmount: { amount: "20.00", currencyCode: "USD" },
  subtotalAmount: { amount: "20.00", currencyCode: "USD" },
  amountPerQuantity: { amount: "10.00", currencyCode: "USD" },
  compareAtAmountPerQuantity: null,
};

const MOCK_CART_COST = {
  subtotalAmount: { amount: "20.00", currencyCode: "USD" },
  totalAmount: { amount: "20.00", currencyCode: "USD" },
  checkoutChargeAmount: { amount: "20.00", currencyCode: "USD" },
};

const MOCK_CART_LINE = {
  id: "gid://shopify/CartLine/1",
  quantity: 2,
  cost: MOCK_LINE_COST,
  merchandise: {
    id: "gid://shopify/ProductVariant/1",
    title: "Default",
    image: null,
    product: { title: "Widget" },
  },
};

const MOCK_CART = {
  id: "gid://shopify/Cart/123",
  checkoutUrl: "https://test-store.myshopify.com/checkout",
  totalQuantity: 2,
  note: "",
  cost: MOCK_CART_COST,
  lines: { nodes: [MOCK_CART_LINE] },
  discountCodes: [],
};

function mockGqlResponse(data: unknown, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json");
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: responseHeaders,
  });
}

function mockGqlErrorResponse(errors: Array<{ message: string }>): Response {
  return new Response(JSON.stringify({ errors }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function createGetRequest(cookies?: string, url = "https://my-app.com/api/cart"): Request {
  const headers: Record<string, string> = {};
  if (cookies) headers.cookie = cookies;
  return new Request(url, {
    method: "GET",
    headers,
  });
}

function createPageRequest(url: string, cookies?: string, accept = "text/html"): Request {
  return new Request(url, {
    headers: { accept, ...(cookies && { cookie: cookies }) },
  });
}

function createJsonPostRequest(
  body: unknown,
  cookies?: string,
  url = "https://my-app.com/api/cart",
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (cookies) headers.cookie = cookies;
  return new Request(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function createFormPostRequest(
  fields: Record<string, string>,
  opts?: { cookies?: string; referer?: string },
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
  };
  if (opts?.cookies) headers.cookie = opts.cookies;
  if (opts?.referer) headers.referer = opts.referer;
  return new Request("https://my-app.com/api/cart", {
    method: "POST",
    headers,
    body: new URLSearchParams(fields).toString(),
  });
}

function createPrivateStorefrontClient(
  request: Request,
  fixture: TestStorefrontConfig = defaultConfig,
) {
  return createStorefrontClient({
    type: "private",
    requestContext: createShopifyRequestContext({
      request,
      i18n: { defaultLocale: fixture.locale ?? DEFAULT_LOCALE },
      buyerIp: "127.0.0.1",
    }),
    config: {
      storeDomain: fixture.storeDomain,
      privateStorefrontToken: "test-private-token",
    },
  });
}

function applyPageResponseHeaders(
  storefrontClient: ReturnType<typeof createPrivateStorefrontClient>,
): Headers {
  const headers = new Headers({
    "cache-control": "public, max-age=60",
    "oxygen-cache-control": "public, max-age=3600",
  });
  storefrontClient.requestContext.applyResponseHeaders(headers);
  return headers;
}

function handleCartRequest(
  request: Request,
  fixture: TestStorefrontConfig = defaultConfig,
  cartHandlers: ShopifyRouteHandlerGroup = createCartServerHandlers(),
  sessionManager = createTestSessionManager(request),
  rateLimitHandling?: "response",
) {
  const storefrontClient = createPrivateStorefrontClient(request, fixture);
  return handleShopifyRoutesImpl({
    request,
    requestContext: storefrontClient.requestContext,
    sessionManager,
    storefrontClient,
    handlers: [cartHandlers],
    rateLimitHandling,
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
    commit: vi.fn().mockReturnValue(new Headers({ "set-cookie": "session=1" })),
  };
}

function createCartCustomerSession(
  customerAccessToken: string | undefined,
  loggedIn = Boolean(customerAccessToken),
  refreshedAccessToken = customerAccessToken,
) {
  return {
    getAccessToken: vi.fn().mockResolvedValue(customerAccessToken),
    getOrRefreshAccessToken: vi.fn().mockResolvedValue(refreshedAccessToken),
    prepareLoginUrl: vi.fn(),
    handleOAuthCallback: vi.fn(),
    logout: vi.fn(),
    isLoggedIn: vi.fn().mockResolvedValue(loggedIn),
  };
}

describe("createCartServerHandlers", () => {
  let mockFetch: Mock;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    configureLogging({});
  });

  describe("handler contract", () => {
    it("exposes literal route metadata", () => {
      const cartHandlers = createCartServerHandlers();

      expect(cartHandlers.get.pathname).toBe("/api/cart");
      expect(cartHandlers.get.method).toBe("GET");
      expect(cartHandlers.post.pathname).toBe("/api/cart");
      expect(cartHandlers.post.method).toBe("POST");
    });

    it("throws for a cart fragment with @defer, which the cart routes can't stream", () => {
      const deferredFragment = gql(
        `fragment CartFragment on Cart { __typename ... @defer { asyncCost: cost { totalAmount { amount } } } }`,
      );

      expect(() => createCartServerHandlers({ fragment: deferredFragment })).toThrow(
        "createCartServerHandlers doesn't stream @defer",
      );
    });

    it("returns cart data objects directly from get", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: MOCK_CART }));
      const request = createGetRequest("cart=123");
      const cartHandlers = createCartServerHandlers();

      const result = await cartHandlers.get({
        request,
        storefrontClient: createPrivateStorefrontClient(request),
      });

      expect(result).not.toBeInstanceOf(Response);
      expect(result.type).toBe("json");
      expect(result.data.cart).toEqual(MOCK_CART);
      expect("status" in result).toBe(false);
    });

    it("returns typed cart request errors directly from post", async () => {
      const request = createJsonPostRequest({});
      const cartHandlers = createCartServerHandlers();

      const result = await cartHandlers.post({
        request,
        storefrontClient: createPrivateStorefrontClient(request),
      });

      expect(result.type).toBe("error");
      if (result.type !== "error") throw new Error("expected error result");
      expect(result.error).toEqual({
        code: "invalid_cart_request",
        message: 'Request body must contain "lines", "discountCodes", "attributes", or "note".',
      });
      expect("status" in result).toBe(false);
    });
  });

  describe("URL matching", () => {
    it("returns null for non-cart URLs", async () => {
      const result = await handleCartRequest(
        new Request("https://my-app.com/products"),
        defaultConfig,
      );
      expect(result).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns null for /api/cart/ with trailing slash", async () => {
      const result = await handleCartRequest(
        new Request("https://my-app.com/api/cart/"),
        defaultConfig,
      );
      expect(result).toBeNull();
    });

    it("matches /api/cart exactly", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: null }));
      const result = await handleCartRequest(createGetRequest(), defaultConfig);
      assert(result, "expected a response");
      expect(result.status).toBe(200);
    });
  });

  describe("method restrictions", () => {
    it("returns 405 for PUT", async () => {
      const request = new Request("https://my-app.com/api/cart", {
        method: "PUT",
      });
      const result = await handleCartRequest(request, defaultConfig);
      assert(result, "expected a response");
      expect(result.status).toBe(405);
    });

    it("returns 405 for DELETE", async () => {
      const request = new Request("https://my-app.com/api/cart", {
        method: "DELETE",
      });
      const result = await handleCartRequest(request, defaultConfig);
      assert(result, "expected a response");
      expect(result.status).toBe(405);
    });

    it("returns 405 for PATCH", async () => {
      const request = new Request("https://my-app.com/api/cart", {
        method: "PATCH",
      });
      const result = await handleCartRequest(request, defaultConfig);
      assert(result, "expected a response");
      expect(result.status).toBe(405);
    });
  });

  describe("GET", () => {
    it("returns cart data when cart cookie is present", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse(
          { cart: MOCK_CART },
          { "server-timing": '_y;desc="unique", _s;desc="visit"' },
        ),
      );

      const result = await handleCartRequest(createGetRequest("cart=123"), defaultConfig);
      assert(result, "expected a response");
      const body = await result.json();
      expect(body.cart).toEqual(MOCK_CART);
      expect(result.headers.get("server-timing")).toBeNull();
    });

    it("prevents shared caches from storing cart responses", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse(
          { cart: MOCK_CART },
          {
            "cache-control": "public, max-age=600",
            "cdn-cache-control": "public, s-maxage=600",
            "cloudflare-cdn-cache-control": "public, s-maxage=600",
            "netlify-cdn-cache-control": "public, s-maxage=600",
            "surrogate-control": "max-age=600",
          },
        ),
      );

      const result = await handleCartRequest(createGetRequest("cart=123"), defaultConfig);

      assert(result, "expected a response");
      expect(result.headers.get("cache-control")).toBe(
        "private, no-store, max-age=0, must-revalidate",
      );
      expect(result.headers.get("cdn-cache-control")).toBeNull();
      expect(result.headers.get("cloudflare-cdn-cache-control")).toBeNull();
      expect(result.headers.get("netlify-cdn-cache-control")).toBeNull();
      expect(result.headers.get("surrogate-control")).toBeNull();
    });

    it("marks checkout URLs as logged in for customer sessions", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: MOCK_CART }));
      const customerSession = createCartCustomerSession(CUSTOMER_ACCESS_TOKEN);
      const cartHandlers = createCartServerHandlers({ customerSession });

      const result = await handleCartRequest(
        createGetRequest("cart=123"),
        defaultConfig,
        cartHandlers,
      );

      assert(result, "expected a response");
      const body = await result.json();
      expect(body.cart.checkoutUrl).toBe(
        "https://test-store.myshopify.com/checkout?logged_in=true",
      );
      expect(customerSession.isLoggedIn).toHaveBeenCalledOnce();
    });

    it("leaves checkout URLs unchanged for anonymous customer sessions", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: MOCK_CART }));
      const customerSession = createCartCustomerSession(undefined, false);
      const cartHandlers = createCartServerHandlers({ customerSession });

      const result = await handleCartRequest(
        createGetRequest("cart=123"),
        defaultConfig,
        cartHandlers,
      );

      assert(result, "expected a response");
      const body = await result.json();
      expect(body.cart.checkoutUrl).toBe(MOCK_CART.checkoutUrl);
    });

    it("forwards browser cookies to SFAPI when loading a cart", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: MOCK_CART }));

      await handleCartRequest(
        createGetRequest("cart=123; _shopify_y=unique; _shopify_s=visit"),
        defaultConfig,
      );

      const [, init] = mockFetch.mock.calls[0];
      const headers = new Headers(init.headers);
      expect(headers.get("cookie")).toBe("cart=123; _shopify_y=unique; _shopify_s=visit");
      expect(headers.get("x-shopify-uniquetoken")).toBeNull();
      expect(headers.get("x-shopify-visittoken")).toBeNull();
      expect(headers.get("custom-storefront-request-group-id")).toBeTruthy();
    });

    it("keeps Shopify cookies off a cart read", async () => {
      const headers = new Headers();
      headers.append(
        "set-cookie",
        "_shopify_essential=refreshed-session; Path=/; HttpOnly; Secure",
      );
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: MOCK_CART }, headers));

      const result = await handleCartRequest(
        createGetRequest("cart=123; _shopify_essential=existing-session"),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(200);
      expect((await result.json()).cart.id).toBe(MOCK_CART.id);
      expect(result.headers.getSetCookie()).toEqual([]);
    });

    it("passes configured market context when loading a cart", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: MOCK_CART }));

      await handleCartRequest(createGetRequest("cart=123"), {
        ...defaultConfig,
        locale: { country: "CA", language: "FR" },
      });

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables).toMatchObject({
        id: "gid://shopify/Cart/123",
        country: "CA",
        language: "FR",
      });
    });

    it("returns null cart without cart cookie", async () => {
      const result = await handleCartRequest(createGetRequest(), defaultConfig);
      assert(result, "expected a response");
      const body = await result.json();
      expect(body).toEqual({ cart: null });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("ignores cartId query param for GET cart identity", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: MOCK_CART }));

      await handleCartRequest(
        createGetRequest(
          "cart=cookie-cart",
          "https://my-app.com/api/cart?cartId=gid%3A%2F%2Fshopify%2FCart%2Fquery-cart",
        ),
        defaultConfig,
      );

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.id).toBe("gid://shopify/Cart/cookie-cart");
    });

    describe("buyer country reconciliation", () => {
      const CA_CART = {
        ...MOCK_CART,
        buyerIdentity: {
          countryCode: "CA",
          email: "buyer@example.com",
          phone: "+16135550123",
          purchasingCompany: null,
        },
      };
      const US_CART = {
        ...CA_CART,
        buyerIdentity: { ...CA_CART.buyerIdentity, countryCode: "US" },
      };

      it("resets a drifted cart country to the request country", async () => {
        mockFetch
          .mockResolvedValueOnce(mockGqlResponse({ cart: CA_CART }))
          .mockResolvedValueOnce(
            mockGqlResponse({ cartBuyerIdentityUpdate: { cart: US_CART, userErrors: [] } }),
          );

        const result = await handleCartRequest(createGetRequest("cart=123"), defaultConfig);

        assert(result, "expected a response");
        expect(mockFetch).toHaveBeenCalledTimes(2);
        const [, init] = mockFetch.mock.calls[1];
        const gqlBody = JSON.parse(init.body);
        expect(gqlBody.query).toContain("cartBuyerIdentityUpdate");
        expect(gqlBody.variables).toEqual({
          cartId: "gid://shopify/Cart/123",
          buyerIdentity: {
            countryCode: "US",
            email: "buyer@example.com",
            phone: "+16135550123",
          },
          country: "US",
          language: "EN",
        });
        const body = await result.json();
        expect(body.cart.buyerIdentity.countryCode).toBe("US");
      });

      it("leaves the cart alone when its country matches the request", async () => {
        mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: US_CART }));

        const result = await handleCartRequest(createGetRequest("cart=123"), defaultConfig);

        assert(result, "expected a response");
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it("resets the country without spending the customer's access token", async () => {
        mockFetch
          .mockResolvedValueOnce(mockGqlResponse({ cart: CA_CART }))
          .mockResolvedValueOnce(
            mockGqlResponse({ cartBuyerIdentityUpdate: { cart: US_CART, userErrors: [] } }),
          );
        const customerSession = createCartCustomerSession(CUSTOMER_ACCESS_TOKEN);
        const cartHandlers = createCartServerHandlers({ customerSession });

        await handleCartRequest(createGetRequest("cart=123"), defaultConfig, cartHandlers);

        expect(mockFetch).toHaveBeenCalledTimes(2);
        const [, init] = mockFetch.mock.calls[1];
        const gqlBody = JSON.parse(init.body);
        expect(gqlBody.variables.buyerIdentity).toEqual({
          countryCode: "US",
          email: "buyer@example.com",
          phone: "+16135550123",
        });
        expect(customerSession.getAccessToken).not.toHaveBeenCalled();
        expect(customerSession.getOrRefreshAccessToken).not.toHaveBeenCalled();
      });

      it("leaves a B2B cart priced by its company location", async () => {
        mockFetch.mockResolvedValueOnce(
          mockGqlResponse({
            cart: {
              ...CA_CART,
              buyerIdentity: {
                ...CA_CART.buyerIdentity,
                purchasingCompany: { location: { id: "gid://shopify/CompanyLocation/9" } },
              },
            },
          }),
        );

        const result = await handleCartRequest(createGetRequest("cart=123"), defaultConfig);

        assert(result, "expected a response");
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it("returns the original cart when the reset reports user errors", async () => {
        const logger = createTestLogger();
        configureLogging({ logger });
        mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: CA_CART })).mockResolvedValueOnce(
          mockGqlResponse({
            cartBuyerIdentityUpdate: {
              cart: US_CART,
              userErrors: [{ code: "INVALID", field: ["countryCode"], message: "Unsupported" }],
            },
          }),
        );

        const result = await handleCartRequest(createGetRequest("cart=123"), defaultConfig);

        assert(result, "expected a response");
        const body = await result.json();
        expect(body.cart.buyerIdentity.countryCode).toBe("CA");
        expect(logger.error).toHaveBeenCalledWith("cart country reset failed", {
          scope: "cart-api",
          error: expect.any(Error),
          cartCountry: "CA",
          requestCountry: "US",
        });
      });

      it("returns the cart it already read when the reset fails on the network", async () => {
        const logger = createTestLogger();
        configureLogging({ logger });
        mockFetch
          .mockResolvedValueOnce(mockGqlResponse({ cart: CA_CART }))
          .mockRejectedValueOnce(new Error("Connection refused"));

        const result = await handleCartRequest(createGetRequest("cart=123"), defaultConfig);

        assert(result, "expected a response");
        expect(result.status).toBe(200);
        const body = await result.json();
        expect(body.cart.buyerIdentity.countryCode).toBe("CA");
        expect(body.errors).toBeUndefined();
        expect(logger.error).toHaveBeenCalledWith("cart country reset failed", {
          scope: "cart-api",
          error: expect.any(Error),
          cartCountry: "CA",
          requestCountry: "US",
        });
      });

      it("omits contact fields the cart doesn't have from the reset", async () => {
        mockFetch
          .mockResolvedValueOnce(
            mockGqlResponse({
              cart: {
                ...CA_CART,
                buyerIdentity: { ...CA_CART.buyerIdentity, email: null, phone: null },
              },
            }),
          )
          .mockResolvedValueOnce(
            mockGqlResponse({ cartBuyerIdentityUpdate: { cart: US_CART, userErrors: [] } }),
          );

        await handleCartRequest(createGetRequest("cart=123"), defaultConfig);

        expect(mockFetch).toHaveBeenCalledTimes(2);
        const [, init] = mockFetch.mock.calls[1];
        expect(JSON.parse(init.body).variables.buyerIdentity).toEqual({ countryCode: "US" });
      });

      it("returns the cart it already read when the reset response has no cart", async () => {
        mockFetch
          .mockResolvedValueOnce(mockGqlResponse({ cart: CA_CART }))
          .mockResolvedValueOnce(
            mockGqlResponse({ cartBuyerIdentityUpdate: { cart: null, userErrors: [] } }),
          );

        const result = await handleCartRequest(createGetRequest("cart=123"), defaultConfig);

        assert(result, "expected a response");
        expect(result.status).toBe(200);
        const body = await result.json();
        expect(body.cart.buyerIdentity.countryCode).toBe("CA");
      });

      it("resets a custom-fragment cart with the consumer's fragment", async () => {
        const customCartFragment = gql(`
          fragment CartFragment on Cart {
            createdAt
          }
        `);
        const createdAt = "2026-11-01T00:00:00Z";
        mockFetch
          .mockResolvedValueOnce(mockGqlResponse({ cart: { ...CA_CART, createdAt } }))
          .mockResolvedValueOnce(
            mockGqlResponse({
              cartBuyerIdentityUpdate: { cart: { ...US_CART, createdAt }, userErrors: [] },
            }),
          );
        const cartHandlers = createCartServerHandlers({ fragment: customCartFragment });

        const result = await handleCartRequest(
          createGetRequest("cart=123"),
          defaultConfig,
          cartHandlers,
        );

        assert(result, "expected a response");
        const [, init] = mockFetch.mock.calls[1];
        const { query } = JSON.parse(init.body);
        expect(query).toContain("cartBuyerIdentityUpdate");
        expect(query).toContain("fragment CartFragment on Cart");
        const body = await result.json();
        expect(body.cart).toMatchObject({ createdAt, buyerIdentity: { countryCode: "US" } });
      });
    });

    it("throws when SFAPI returns network error", async () => {
      mockFetch.mockRejectedValueOnce(new Error("Connection refused"));

      await expect(handleCartRequest(createGetRequest("cart=123"), defaultConfig)).rejects.toThrow(
        "SFAPI request failed",
      );
    });

    it("returns 429 with Retry-After from the route when the Storefront API rate limits", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      mockFetch.mockResolvedValueOnce(
        new Response("<html>upstream rate limit page</html>", {
          status: 429,
          headers: { "retry-after": "3", "x-request-id": "req-429" },
        }),
      );

      const request = createGetRequest("cart=123");
      const result = await handleCartRequest(
        request,
        defaultConfig,
        createCartServerHandlers(),
        createTestSessionManager(request),
        "response",
      );

      assert(result, "expected a response");
      expect(result.status).toBe(429);
      expect(result.headers.get("retry-after")).toBe("3");
      // The cart GET marks the response personalized before it fetches, and the finalizer applies
      // the private value after the 429 `no-store`.
      expect(result.headers.get("cache-control")).toBe(
        "private, no-store, max-age=0, must-revalidate",
      );
      expect(result.headers.get("x-request-id")).toBeNull();
      const body = await result.json();
      expect(body).toEqual({
        error: {
          code: "rate_limited",
          message: "The request was rate limited. Please try again later.",
        },
      });
      expect(JSON.stringify(body)).not.toContain("upstream");
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith("storefront api rate limited the route handler", {
        scope: "shopify-routes",
        error: expect.objectContaining({ status: 429 }),
      });
    });

    it("keeps rejecting from the route by default when the Storefront API rate limits", async () => {
      configureLogging({ logger: createTestLogger() });
      mockFetch.mockResolvedValueOnce(new Response("", { status: 429 }));

      await expect(handleCartRequest(createGetRequest("cart=123"))).rejects.toMatchObject({
        name: "StorefrontApiError",
        status: 429,
      });
    });

    it.each([undefined, "response"] as const)(
      "still throws from a direct get() call with rateLimitHandling=%s",
      async (rateLimitHandling) => {
        mockFetch.mockResolvedValueOnce(
          new Response("", { status: 429, headers: { "retry-after": "3" } }),
        );
        const request = createGetRequest("cart=123");
        const cartHandlers = createCartServerHandlers({ rateLimitHandling });

        await expect(
          cartHandlers.get({ request, storefrontClient: createPrivateStorefrontClient(request) }),
        ).rejects.toMatchObject({ name: "StorefrontApiError", status: 429, retryAfter: "3" });
      },
    );

    it("keeps throwing from the route for other Storefront API HTTP failures", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response("", { status: 503, headers: { "retry-after": "3" } }),
      );

      await expect(handleCartRequest(createGetRequest("cart=123"), defaultConfig)).rejects.toThrow(
        "SFAPI responded with 503",
      );
    });

    it("returns null cart with GraphQL errors", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      mockFetch.mockResolvedValueOnce(mockGqlErrorResponse([{ message: "Cart not found" }]));

      const result = await handleCartRequest(createGetRequest("cart=123"), defaultConfig);
      assert(result, "expected a response");
      const body = await result.json();
      expect(body.cart).toBeNull();
      expect(body.errors).toEqual([{ message: "Cart not found" }]);
      expect(logger.error).toHaveBeenCalledOnce();
      expect(logger.error).toHaveBeenCalledWith("Cart not found", { scope: "cart-api" });
    });
  });

  describe("GET — server-rendered cart", () => {
    it.each([
      ["a document request", "/products/widget", "text/html", true],
      ["a .data request", "/products/widget.data", "*/*", true],
      ["a read without a request", "/", "text/html", false],
    ])(
      "makes the response private for %s with a cart",
      async (_name, path, accept, withRequest) => {
        mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: MOCK_CART }));
        const request = createPageRequest(`https://my-app.com${path}`, "cart=123", accept);
        const storefrontClient = createPrivateStorefrontClient(request);

        const result = await createCartServerHandlers().get({
          storefrontClient,
          ...(withRequest && { request }),
        });

        expect(result.data.cart).toEqual(MOCK_CART);
        const headers = applyPageResponseHeaders(storefrontClient);
        expect(headers.get("cache-control")).toBe("private, no-store, max-age=0, must-revalidate");
        expect(headers.get("oxygen-cache-control")).toBeNull();
      },
    );

    it("marks the page private when the request has no cart ID", async () => {
      const request = createPageRequest("https://my-app.com/products/widget");
      const storefrontClient = createPrivateStorefrontClient(request);

      const result = await createCartServerHandlers().get({ storefrontClient, request });

      expect(result.data).toEqual({ cart: null });
      const headers = applyPageResponseHeaders(storefrontClient);
      expect(headers.get("cache-control")).toBe("private, no-store, max-age=0, must-revalidate");
      expect(headers.get("oxygen-cache-control")).toBeNull();
    });

    it("makes a page private when the cart cookie no longer resolves to a cart", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlResponse({ cart: null }));
      const request = createPageRequest("https://my-app.com/products/widget", "cart=expired");
      const storefrontClient = createPrivateStorefrontClient(request);

      const result = await createCartServerHandlers().get({ storefrontClient, request });

      expect(result.data).toEqual({ cart: null });
      const headers = applyPageResponseHeaders(storefrontClient);
      expect(headers.get("cache-control")).toBe("private, no-store, max-age=0, must-revalidate");
    });

    it("makes a page private before a streamed cart read settles", async () => {
      const cartResponse = Promise.withResolvers<Response>();
      mockFetch.mockReturnValueOnce(cartResponse.promise);
      const request = createPageRequest("https://my-app.com/products/widget", "cart=123");
      const storefrontClient = createPrivateStorefrontClient(request);

      const pendingResult = createCartServerHandlers().get({ storefrontClient, request });
      const headers = applyPageResponseHeaders(storefrontClient);

      expect(headers.get("cache-control")).toBe("private, no-store, max-age=0, must-revalidate");
      cartResponse.resolve(mockGqlResponse({ cart: MOCK_CART }));
      expect((await pendingResult).data.cart).toEqual(MOCK_CART);
    });
  });

  describe("POST — JSON add-to-cart", () => {
    it("creates a new cart when no cart cookie exists", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest({
          lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
        }),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(200);
      expect(result.headers.get("set-cookie")).toContain("cart=");

      const body = await result.json();
      expect(body.cart).toEqual(MOCK_CART);
      expect(body.userErrors).toEqual([]);
    });

    it("associates new carts with the customer session", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );
      const customerSession = createCartCustomerSession(CUSTOMER_ACCESS_TOKEN);
      const cartHandlers = createCartServerHandlers({ customerSession });

      await handleCartRequest(
        createJsonPostRequest({
          lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
        }),
        defaultConfig,
        cartHandlers,
      );

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.input.buyerIdentity).toEqual({
        customerAccessToken: CUSTOMER_ACCESS_TOKEN,
      });
      expect(customerSession.getAccessToken).toHaveBeenCalledOnce();
      expect(customerSession.getOrRefreshAccessToken).not.toHaveBeenCalled();
    });

    it("refreshes the customer session before creating a new cart", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );
      const customerSession = createCartCustomerSession(undefined, true, CUSTOMER_ACCESS_TOKEN);
      const cartHandlers = createCartServerHandlers({ customerSession });
      const logger = createTestLogger();
      configureLogging({ logger });
      const request = createJsonPostRequest({
        lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
      });
      const sessionManager = createTestSessionManager(request);

      const result = await handleCartRequest(request, defaultConfig, cartHandlers, sessionManager);

      assert(result, "expected a response");
      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.input.buyerIdentity).toEqual({
        customerAccessToken: CUSTOMER_ACCESS_TOKEN,
      });
      expect(customerSession.getOrRefreshAccessToken).toHaveBeenCalledOnce();
      expect(sessionManager.commit).toHaveBeenCalledOnce();
      expect(result.headers.getSetCookie()).toEqual([
        "session=1",
        expect.stringContaining("cart="),
      ]);
    });

    it.each([undefined, "response"] as const)(
      "commits refreshed customer session headers on non-429 failures with rateLimitHandling=%s",
      async (rateLimitHandling) => {
        mockFetch.mockRejectedValueOnce(new Error("ECONNREFUSED"));
        const customerSession = createCartCustomerSession(undefined, true, CUSTOMER_ACCESS_TOKEN);
        const cartHandlers = createCartServerHandlers({ customerSession, rateLimitHandling });
        const logger = createTestLogger();
        configureLogging({ logger });
        const request = createJsonPostRequest({
          lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
        });
        const sessionManager = createTestSessionManager(request);

        const result = await handleCartRequest(
          request,
          defaultConfig,
          cartHandlers,
          sessionManager,
        );

        assert(result, "expected a response");
        expect(result.status).toBe(500);
        expect(result.headers.getSetCookie()).toEqual(["session=1"]);
        await expect(result.json()).resolves.toEqual({
          error: {
            code: "cart_mutation_failed",
            message: "Cart mutation failed. Please try again.",
          },
        });
        expect(logger.error).toHaveBeenCalledWith("cart mutation failed", {
          scope: "cart-api",
          error: expect.anything(),
        });
      },
    );

    it.each(["json", "form"] as const)(
      "keeps default %s mutation failures as rejections for direct and registered calls",
      async (format) => {
        configureLogging({ logger: createTestLogger() });
        const createRequest = () =>
          format === "json"
            ? createJsonPostRequest({
                lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
              })
            : createFormPostRequest({
                intent: "add",
                merchandiseId: "gid://shopify/ProductVariant/1",
              });
        mockFetch.mockResolvedValueOnce(new Response("", { status: 429 }));
        const request = createRequest();
        await expect(
          createCartServerHandlers().post({
            request,
            storefrontClient: createPrivateStorefrontClient(request),
          }),
        ).rejects.toMatchObject({ name: "StorefrontApiError", status: 429 });

        mockFetch.mockResolvedValueOnce(new Response("", { status: 429 }));
        await expect(handleCartRequest(createRequest())).rejects.toMatchObject({
          name: "StorefrontApiError",
          status: 429,
        });
      },
    );

    it.each(["json", "form"] as const)(
      "keeps default rate-limited %s mutations at 500 after a session refresh",
      async (format) => {
        const logger = createTestLogger();
        configureLogging({ logger });
        mockFetch.mockResolvedValueOnce(
          new Response("", { status: 429, headers: { "retry-after": "5" } }),
        );
        const customerSession = createCartCustomerSession(undefined, true, CUSTOMER_ACCESS_TOKEN);
        const cartHandlers = createCartServerHandlers({ customerSession });
        const request =
          format === "json"
            ? createJsonPostRequest({
                lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
              })
            : createFormPostRequest({
                intent: "add",
                merchandiseId: "gid://shopify/ProductVariant/1",
              });
        const sessionManager = createTestSessionManager(request);

        const result = await handleCartRequest(
          request,
          defaultConfig,
          cartHandlers,
          sessionManager,
        );

        assert(result, "expected a response");
        expect(result.status).toBe(500);
        expect(result.headers.get("content-type")).toBe("application/json");
        expect(result.headers.has("retry-after")).toBe(false);
        expect(result.headers.getSetCookie()).toEqual(["session=1"]);
        expect(sessionManager.commit).toHaveBeenCalledOnce();
        await expect(result.json()).resolves.toEqual({
          error: {
            code: "cart_mutation_failed",
            message: "Cart mutation failed. Please try again.",
          },
        });
        expect(logger.error).toHaveBeenCalledOnce();
        expect(logger.error).toHaveBeenCalledWith("cart mutation failed", {
          scope: "cart-api",
          error: expect.objectContaining({ status: 429 }),
        });
      },
    );

    it("returns 429 with Retry-After when the Storefront API rate limits an anonymous mutation", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      mockFetch.mockResolvedValueOnce(
        new Response("<html>upstream rate limit page</html>", {
          status: 429,
          headers: { "retry-after": "5", "x-request-id": "req-429", "content-type": "text/html" },
        }),
      );
      const request = createJsonPostRequest({
        lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
      });

      const result = await handleCartRequest(
        request,
        defaultConfig,
        createCartServerHandlers({ rateLimitHandling: "response" }),
      );

      assert(result, "expected a response");
      expect(result.status).toBe(429);
      expect(result.headers.get("retry-after")).toBe("5");
      expect(result.headers.get("x-request-id")).toBeNull();
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.getSetCookie()).toEqual([]);
      const body = await result.json();
      expect(body).toEqual({
        error: {
          code: "cart_mutation_failed",
          message: "Cart mutation is rate limited. Please try again later.",
        },
      });
      expect(JSON.stringify(body)).not.toContain("upstream");
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith("storefront api rate limited the cart mutation", {
        scope: "cart-api",
        error: expect.objectContaining({ status: 429 }),
      });
    });

    it("omits an invalid Retry-After header from an enabled direct mutation result", async () => {
      configureLogging({ logger: createTestLogger() });
      mockFetch.mockResolvedValueOnce(
        new Response("", {
          status: 429,
          headers: { "retry-after": "soon; internal=1" },
        }),
      );
      const request = createJsonPostRequest({
        lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
      });

      const result = await createCartServerHandlers({ rateLimitHandling: "response" }).post({
        request,
        storefrontClient: createPrivateStorefrontClient(request),
      });

      expect(result).toMatchObject({
        type: "error",
        status: 429,
        error: { code: "cart_mutation_failed" },
      });
      assert(result.type === "error", "expected an error result");
      const headers = new Headers(result.headers);
      expect(headers.has("retry-after")).toBe(false);
      expect(headers.get("cache-control")).toBe("no-store");
    });

    it.each(["json", "form"] as const)(
      "returns 429 and preserves all refreshed session cookies for %s requests when enabled",
      async (format) => {
        const logger = createTestLogger();
        configureLogging({ logger });
        mockFetch.mockResolvedValueOnce(
          new Response("", { status: 429, headers: { "retry-after": "5" } }),
        );
        const customerSession = createCartCustomerSession(undefined, true, CUSTOMER_ACCESS_TOKEN);
        const cartHandlers = createCartServerHandlers({
          customerSession,
          rateLimitHandling: "response",
        });
        const request =
          format === "json"
            ? createJsonPostRequest({
                lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
              })
            : createFormPostRequest({
                intent: "add",
                merchandiseId: "gid://shopify/ProductVariant/1",
              });
        const sessionManager = createTestSessionManager(request);
        const sessionHeaders = new Headers();
        sessionHeaders.append("set-cookie", "session=1");
        sessionHeaders.append("set-cookie", "refresh=2");
        sessionManager.commit.mockResolvedValue(sessionHeaders);

        const result = await handleCartRequest(
          request,
          defaultConfig,
          cartHandlers,
          sessionManager,
        );

        assert(result, "expected a response");
        expect(result.status).toBe(429);
        expect(result.headers.get("retry-after")).toBe("5");
        expect(result.headers.getSetCookie()).toEqual(["session=1", "refresh=2"]);
        expect(sessionManager.commit).toHaveBeenCalledOnce();
        expect(result.headers.get("cache-control")).toBe(
          "private, no-store, max-age=0, must-revalidate",
        );
        if (format === "json") {
          await expect(result.json()).resolves.toMatchObject({
            error: { code: "cart_mutation_failed" },
          });
        } else {
          expect(result.headers.get("content-type")).toBe("text/plain; charset=utf-8");
          expect(result.headers.has("location")).toBe(false);
          await expect(result.text()).resolves.toBe(
            "Cart mutation is rate limited. Please try again later.",
          );
        }
      },
    );

    it.each([undefined, "response"] as const)(
      "keeps throwing for other Storefront API HTTP failures with rateLimitHandling=%s",
      async (rateLimitHandling) => {
        mockFetch.mockResolvedValueOnce(new Response("", { status: 503 }));
        const request = createJsonPostRequest({
          lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
        });

        await expect(
          handleCartRequest(
            request,
            defaultConfig,
            createCartServerHandlers({ rateLimitHandling }),
          ),
        ).rejects.toThrow("SFAPI responded with 503");
      },
    );

    it("does not add buyer identity or commit the customer session when anonymous", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );
      const cartHandlers = createCartServerHandlers({
        customerSession: createCartCustomerSession(undefined, false),
      });
      const request = createJsonPostRequest({
        lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
      });
      const sessionManager = createTestSessionManager(request);

      const result = await handleCartRequest(request, defaultConfig, cartHandlers, sessionManager);

      assert(result, "expected a response");
      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.input).not.toHaveProperty("buyerIdentity");
      expect(sessionManager.commit).not.toHaveBeenCalled();
      expect(result.headers.getSetCookie()).toEqual([expect.stringContaining("cart=")]);
    });

    it("commits custom customer session refresh attempts when no token is returned", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );
      const customerSession = createCartCustomerSession(undefined, true, undefined);
      const cartHandlers = createCartServerHandlers({ customerSession });
      const request = createJsonPostRequest({
        lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
      });
      const sessionManager = createTestSessionManager(request);

      const result = await handleCartRequest(request, defaultConfig, cartHandlers, sessionManager);

      assert(result, "expected a response");
      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.input).not.toHaveProperty("buyerIdentity");
      expect(customerSession.getOrRefreshAccessToken).toHaveBeenCalledOnce();
      expect(sessionManager.commit).toHaveBeenCalledOnce();
      expect(result.headers.getSetCookie()).toEqual([
        "session=1",
        expect.stringContaining("cart="),
      ]);
    });

    it("commits cleared factory customer sessions after a definitive refresh rejection", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );
      const customerFetch = vi.fn().mockResolvedValue(new Response("invalid", { status: 401 }));
      const customerSession = createCustomerSession({
        shopId: "123456789",
        customerAccountApiClientId: "shp_test-client-id",
        fetch: customerFetch,
      });
      const cartHandlers = createCartServerHandlers({ customerSession });
      const request = createJsonPostRequest({
        lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
      });
      const sessionManager = createTestSessionManager(request);
      sessionManager.setSessionItem("customerAccount", {
        tokens: {
          accessToken: "expired-access-token",
          refreshToken: "invalid-refresh-token",
          expiresAt: 0,
        },
      });

      const result = await handleCartRequest(request, defaultConfig, cartHandlers, sessionManager);

      assert(result, "expected a response");
      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.input).not.toHaveProperty("buyerIdentity");
      expect(customerFetch).toHaveBeenCalledOnce();
      expect(sessionManager.commit).toHaveBeenCalledOnce();
      expect(result.headers.getSetCookie()).toEqual([
        "session=1",
        expect.stringContaining("cart="),
      ]);
    });

    it("strips SFAPI server-timing and keeps Shopify cookies off a write without a Shopify session", async () => {
      const headers = new Headers({
        "server-timing": '_y;desc="unique", _s;desc="visit"',
      });
      headers.append("set-cookie", "_shopify_essential=new-session; Path=/; HttpOnly; Secure");
      headers.append("set-cookie", "_shopify_analytics=new-analytics; Path=/; HttpOnly; Secure");

      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }, headers),
      );

      const result = await handleCartRequest(
        createJsonPostRequest({
          lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
        }),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.headers.get("server-timing")).toBeNull();
      const cookies = result.headers.getSetCookie();
      expect(cookies.some((cookie) => cookie.startsWith("cart="))).toBe(true);
      expect(cookies.filter((cookie) => cookie.startsWith("_shopify_"))).toEqual([]);
    });

    it("replays Shopify cookies once on a write from a buyer with a Shopify session", async () => {
      const headers = new Headers();
      headers.append("set-cookie", "_shopify_analytics=refreshed; Path=/; HttpOnly; Secure");

      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }, headers),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
          "_shopify_essential=existing-session",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      const cookies = result.headers.getSetCookie();
      expect(cookies.filter((cookie) => cookie.startsWith("_shopify_"))).toEqual([
        "_shopify_analytics=refreshed; Path=/; HttpOnly; Secure",
      ]);
      expect(cookies.some((cookie) => cookie.startsWith("cart="))).toBe(true);
    });

    it("adds to existing cart when cookie is present", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesAdd: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
          "cart=123",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(200);

      const body = await result.json();
      expect(body.cart).toEqual(MOCK_CART);

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.cartId).toBe("gid://shopify/Cart/123");
    });

    it("forwards browser cookies to SFAPI when mutating a cart", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesAdd: { cart: MOCK_CART, userErrors: [] } }),
      );

      await handleCartRequest(
        createJsonPostRequest(
          { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
          "cart=123; _shopify_y=unique; _shopify_s=visit",
        ),
        defaultConfig,
      );

      const [, init] = mockFetch.mock.calls[0];
      const headers = new Headers(init.headers);
      expect(headers.get("cookie")).toBe("cart=123; _shopify_y=unique; _shopify_s=visit");
      expect(headers.get("x-shopify-uniquetoken")).toBeNull();
      expect(headers.get("x-shopify-visittoken")).toBeNull();
      expect(headers.get("custom-storefront-request-group-id")).toBeTruthy();
    });
  });

  describe("POST — JSON update/remove", () => {
    it("calls cartLinesUpdate for update action", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesUpdate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          {
            lines: [
              {
                id: "gid://shopify/CartLine/1",
                merchandiseId: "gid://shopify/ProductVariant/2",
                quantity: 3,
              },
            ],
          },
          "cart=123",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      const body = await result.json();
      expect(body.cart).toEqual(MOCK_CART);
      expect(body.userErrors).toEqual([]);
      const [, init] = mockFetch.mock.calls[0];
      expect(JSON.parse(init.body).variables.lines).toEqual([
        {
          id: "gid://shopify/CartLine/1",
          merchandiseId: "gid://shopify/ProductVariant/2",
          quantity: 3,
        },
      ]);
    });

    it("uses body cartId for update action without a cart cookie", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesUpdate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest({
          cartId: "gid://shopify/Cart/body-cart",
          lines: [{ id: "gid://shopify/CartLine/1", quantity: 3 }],
        }),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(200);
      expect(result.headers.get("set-cookie")).toBeNull();

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.cartId).toBe("gid://shopify/Cart/body-cart");
    });

    it("prefers body cartId over the cart cookie for update action", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesUpdate: { cart: MOCK_CART, userErrors: [] } }),
      );

      await handleCartRequest(
        createJsonPostRequest(
          {
            cartId: "gid://shopify/Cart/body-cart",
            lines: [{ id: "gid://shopify/CartLine/1", quantity: 3 }],
          },
          "cart=cookie-cart",
        ),
        defaultConfig,
      );

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.cartId).toBe("gid://shopify/Cart/body-cart");
    });

    it("ignores cartId query param for POST cart identity", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesUpdate: { cart: MOCK_CART, userErrors: [] } }),
      );

      await handleCartRequest(
        createJsonPostRequest(
          { lines: [{ id: "gid://shopify/CartLine/1", quantity: 3 }] },
          "cart=cookie-cart",
          "https://my-app.com/api/cart?cartId=gid%3A%2F%2Fshopify%2FCart%2Fquery-cart",
        ),
        defaultConfig,
      );

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.cartId).toBe("gid://shopify/Cart/cookie-cart");
    });

    it("calls cartLinesRemove for remove action", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesRemove: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          { lines: [{ id: "gid://shopify/CartLine/1", quantity: 0 }] },
          "cart=123",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      const body = await result.json();
      expect(body.userErrors).toEqual([]);
    });
  });

  describe("POST — JSON discount", () => {
    it("calls cartDiscountCodesUpdate for discount-update", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({
          cartDiscountCodesUpdate: { cart: MOCK_CART, userErrors: [] },
        }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest({ discountCodes: ["SAVE10"] }, "cart=123"),
        defaultConfig,
      );

      assert(result, "expected a response");
      const body = await result.json();
      expect(body.userErrors).toEqual([]);
    });

    it("forwards warnings from SFAPI discount mutation", async () => {
      const warnings = [
        {
          code: "DISCOUNT_NOT_FOUND",
          message: "Discount code BOGUS was not found",
          target: "gid://shopify/Cart/123",
        },
      ];
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({
          cartDiscountCodesUpdate: {
            cart: {
              ...MOCK_CART,
              discountCodes: [{ code: "BOGUS", applicable: false }],
            },
            userErrors: [],
            warnings,
          },
        }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest({ discountCodes: ["BOGUS"] }, "cart=123"),
        defaultConfig,
      );

      assert(result, "expected a response");
      const body = await result.json();
      expect(body.warnings).toEqual(warnings);
    });
  });

  describe("POST — JSON note", () => {
    it("calls cartNoteUpdate for note-update", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartNoteUpdate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest({ note: "Please gift wrap" }, "cart=123"),
        defaultConfig,
      );

      assert(result, "expected a response");
      const body = await result.json();
      expect(body.userErrors).toEqual([]);
    });
  });

  describe("POST — JSON attributes", () => {
    it("calls cartAttributesUpdate for attributes-update", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartAttributesUpdate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          { attributes: [{ key: "gift-message", value: "Happy birthday!" }] },
          "cart=123",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      const body = await result.json();
      expect(body.userErrors).toEqual([]);
      const [, init] = mockFetch.mock.calls[0];
      expect(JSON.parse(init.body).variables.attributes).toEqual([
        { key: "gift-message", value: "Happy birthday!" },
      ]);
    });
  });

  describe("POST — JSON error handling", () => {
    it("returns 400 for invalid request body", async () => {
      const result = await handleCartRequest(createJsonPostRequest({}), defaultConfig);
      assert(result, "expected a response");
      expect(result.status).toBe(400);
      const body = await result.json();
      expect(body.error).toEqual({
        code: "invalid_cart_request",
        message: 'Request body must contain "lines", "discountCodes", "attributes", or "note".',
      });
    });

    it("returns 400 for mixed lines", async () => {
      const result = await handleCartRequest(
        createJsonPostRequest({
          lines: [
            { merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 },
            { id: "gid://shopify/CartLine/2", quantity: 3 },
          ],
        }),
        defaultConfig,
      );
      assert(result, "expected a response");
      expect(result.status).toBe(400);
      const body = await result.json();
      expect(body.error).toEqual({
        code: "invalid_cart_request",
        message:
          "Mixed line operations are not allowed. Separate add, update, and remove into distinct requests.",
      });
    });

    it("returns 400 without calling the Storefront API for a body that combines mutation kinds", async () => {
      const result = await handleCartRequest(
        createJsonPostRequest(
          {
            lines: [{ id: "gid://shopify/CartLine/1", quantity: 2 }],
            attributes: [{ key: "gift", value: "yes" }],
          },
          "cart=123",
        ),
        defaultConfig,
      );
      assert(result, "expected a response");
      expect(result.status).toBe(400);
      const body = await result.json();
      expect(body.error).toMatchObject({ code: "invalid_cart_request" });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns 200 with userErrors from SFAPI", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({
          cartLinesAdd: {
            cart: null,
            userErrors: [{ message: "Out of stock", code: "INVALID" }],
          },
        }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
          "cart=123",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(200);
      const body = await result.json();
      expect(body.userErrors).toEqual([{ message: "Out of stock", code: "INVALID" }]);
    });

    it("forwards warnings from SFAPI line mutations", async () => {
      const requestedQuantity = 5;
      const warnings = [
        {
          code: "MERCHANDISE_NOT_ENOUGH_STOCK",
          message: "Only 2 items available",
          target: "gid://shopify/CartLine/456",
        },
      ];
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({
          cartLinesAdd: { cart: MOCK_CART, userErrors: [], warnings },
        }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          {
            lines: [
              { merchandiseId: "gid://shopify/ProductVariant/1", quantity: requestedQuantity },
            ],
          },
          "cart=123",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(200);
      const body = await result.json();
      expect(body.warnings).toEqual(warnings);
    });

    it("throws on SFAPI network failure", async () => {
      mockFetch.mockRejectedValueOnce(new Error("ECONNREFUSED"));

      await expect(
        handleCartRequest(
          createJsonPostRequest(
            { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
            "cart=123",
          ),
          defaultConfig,
        ),
      ).rejects.toThrow("SFAPI request failed");
    });

    it("throws when GraphQL returns errors instead of data", async () => {
      mockFetch.mockResolvedValueOnce(mockGqlErrorResponse([{ message: "Throttled" }]));

      await expect(
        handleCartRequest(
          createJsonPostRequest(
            { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
            "cart=123",
          ),
          defaultConfig,
        ),
      ).rejects.toThrow("Throttled");
    });
  });

  describe("POST — missing cart (cartId guard)", () => {
    it("returns 400 for JSON update without cart cookie", async () => {
      const result = await handleCartRequest(
        createJsonPostRequest({
          lines: [{ id: "gid://shopify/CartLine/1", quantity: 3 }],
        }),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(400);
      const body = await result.json();
      expect(body.error).toEqual({
        code: "missing_cart",
        message: "No cart exists. Add an item first.",
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns 400 for JSON remove without cart cookie", async () => {
      const result = await handleCartRequest(
        createJsonPostRequest({
          lines: [{ id: "gid://shopify/CartLine/1", quantity: 0 }],
        }),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(400);
      const body = await result.json();
      expect(body.error).toEqual({
        code: "missing_cart",
        message: "No cart exists. Add an item first.",
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns 303 redirect for FormData update without cart cookie", async () => {
      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "increase", lineId: "gid://shopify/CartLine/1", quantity: "2" },
          { referer: "https://my-app.com/cart" },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);
      expect(result.headers.get("location")).toBe(`${APP_ORIGIN}/cart`);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("POST — FormData", () => {
    it("returns 303 redirect for increase intent", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesUpdate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "increase", lineId: "gid://shopify/CartLine/1", quantity: "2" },
          {
            cookies: "cart=123",
            referer: "https://my-app.com/cart",
          },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);
      expect(result.headers.get("location")).toBe(`${APP_ORIGIN}/cart`);
    });

    it("returns 303 redirect for remove intent", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesRemove: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "remove", lineId: "gid://shopify/CartLine/1" },
          {
            cookies: "cart=123",
            referer: "https://my-app.com/products/widget",
          },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);
      expect(result.headers.get("location")).toBe(`${APP_ORIGIN}/products/widget`);
    });

    it("returns a plain-text 429 page, not a redirect, when the Storefront API rate limits", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      mockFetch.mockResolvedValueOnce(
        new Response("<html>upstream rate limit page</html>", {
          status: 429,
          headers: { "retry-after": "5", "x-request-id": "req-429", "content-type": "text/html" },
        }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "remove", lineId: "gid://shopify/CartLine/1" },
          { cookies: "cart=123", referer: "https://my-app.com/cart" },
        ),
        defaultConfig,
        createCartServerHandlers({ rateLimitHandling: "response" }),
      );

      assert(result, "expected a response");
      expect(result.status).toBe(429);
      expect(result.headers.has("location")).toBe(false);
      expect(result.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(result.headers.get("retry-after")).toBe("5");
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.get("x-request-id")).toBeNull();
      await expect(result.text()).resolves.toBe(
        "Cart mutation is rate limited. Please try again later.",
      );
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith("storefront api rate limited the cart mutation", {
        scope: "cart-api",
        error: expect.objectContaining({ status: 429 }),
      });
    });

    it("returns the plain-text result from a direct post() call for a form submission", async () => {
      configureLogging({ logger: createTestLogger() });
      mockFetch.mockResolvedValueOnce(
        new Response("", { status: 429, headers: { "retry-after": "5" } }),
      );
      const request = createFormPostRequest(
        { intent: "remove", lineId: "gid://shopify/CartLine/1" },
        { cookies: "cart=123" },
      );

      const result = await createCartServerHandlers({ rateLimitHandling: "response" }).post({
        request,
        storefrontClient: createPrivateStorefrontClient(request),
      });

      expect(result).toMatchObject({
        type: "error",
        format: "text",
        status: 429,
        error: { code: "cart_mutation_failed" },
      });
    });

    it("redirects to / when no Referer header", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesRemove: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "remove", lineId: "gid://shopify/CartLine/1" },
          { cookies: "cart=123" },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);
      expect(result.headers.get("location")).toBe(`${APP_ORIGIN}/`);
    });

    it("handles discount-apply from FormData", async () => {
      const cartWithDiscounts = {
        ...MOCK_CART,
        discountCodes: [{ code: "EXISTING", applicable: true }],
      };

      mockFetch
        .mockResolvedValueOnce(mockGqlResponse({ cart: cartWithDiscounts }))
        .mockResolvedValueOnce(
          mockGqlResponse({
            cartDiscountCodesUpdate: { cart: MOCK_CART, userErrors: [] },
          }),
        );

      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "discount-apply", discountCode: "SAVE10" },
          {
            cookies: "cart=123",
            referer: "https://my-app.com/cart",
          },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);

      const [, secondCallInit] = mockFetch.mock.calls[1];
      const gqlBody = JSON.parse(secondCallInit.body);
      expect(gqlBody.variables.discountCodes).toContain("EXISTING");
      expect(gqlBody.variables.discountCodes).toContain("SAVE10");
    });

    it("handles discount-remove from FormData", async () => {
      const cartWithDiscounts = {
        ...MOCK_CART,
        discountCodes: [
          { code: "KEEP", applicable: true },
          { code: "REMOVE", applicable: true },
        ],
      };

      mockFetch
        .mockResolvedValueOnce(mockGqlResponse({ cart: cartWithDiscounts }))
        .mockResolvedValueOnce(
          mockGqlResponse({
            cartDiscountCodesUpdate: { cart: MOCK_CART, userErrors: [] },
          }),
        );

      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "discount-remove", discountCode: "REMOVE" },
          {
            cookies: "cart=123",
            referer: "https://my-app.com/cart",
          },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);

      const [, secondCallInit] = mockFetch.mock.calls[1];
      const gqlBody = JSON.parse(secondCallInit.body);
      expect(gqlBody.variables.discountCodes).toEqual(["KEEP"]);
    });

    it("handles add-to-cart via FormData with merchandiseId", async () => {
      const headers = new Headers();
      headers.append("set-cookie", "_shopify_essential=new-session; Path=/; HttpOnly; Secure");
      headers.append("set-cookie", "_shopify_analytics=new-analytics; Path=/; HttpOnly; Secure");

      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }, headers),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          {
            merchandiseId: "gid://shopify/ProductVariant/42",
            quantity: "1",
          },
          { referer: "https://my-app.com/products/widget" },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);
      const cookies = result.headers.getSetCookie();
      expect(cookies.some((cookie) => cookie.startsWith("cart="))).toBe(true);
      expect(cookies.filter((cookie) => cookie.startsWith("_shopify_"))).toEqual([]);
    });

    it("replays Shopify cookies on a FormData add from a buyer with a Shopify session", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse(
          { cartCreate: { cart: MOCK_CART, userErrors: [] } },
          { "set-cookie": "_shopify_analytics=refreshed; Path=/; HttpOnly; Secure" },
        ),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          { merchandiseId: "gid://shopify/ProductVariant/42", quantity: "1" },
          {
            cookies: "_shopify_essential=existing-session",
            referer: "https://my-app.com/products/widget",
          },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);
      const cookies = result.headers.getSetCookie();
      expect(cookies.filter((cookie) => cookie.startsWith("_shopify_"))).toEqual([
        "_shopify_analytics=refreshed; Path=/; HttpOnly; Secure",
      ]);
      expect(cookies.some((cookie) => cookie.startsWith("cart="))).toBe(true);
    });

    it("FormData intent=add without cart cookie creates cart and sets cookie", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          {
            intent: "add",
            merchandiseId: "gid://shopify/ProductVariant/42",
            quantity: "1",
          },
          { referer: "https://my-app.com/products/widget" },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);
      expect(result.headers.get("set-cookie")).toContain("cart=");
      expect(result.headers.get("location")).toBe(`${APP_ORIGIN}/products/widget`);
    });

    it("FormData intent=add with existing cart cookie calls cartLinesAdd", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesAdd: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          {
            intent: "add",
            merchandiseId: "gid://shopify/ProductVariant/42",
            quantity: "2",
          },
          {
            cookies: "cart=123",
            referer: "https://my-app.com/products/widget",
          },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);
      expect(result.headers.get("set-cookie")).toBeNull();

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.cartId).toBe("gid://shopify/Cart/123");
      expect(gqlBody.variables.lines).toEqual([
        { merchandiseId: "gid://shopify/ProductVariant/42", quantity: 2 },
      ]);
    });

    it("FormData add with sellingPlanId passes it to SFAPI", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          {
            intent: "add",
            merchandiseId: "gid://shopify/ProductVariant/42",
            sellingPlanId: "gid://shopify/SellingPlan/1",
          },
          { referer: "https://my-app.com/products/widget" },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.input.lines[0].sellingPlanId).toBe("gid://shopify/SellingPlan/1");
    });

    it("FormData implicit add with sellingPlanId passes it through", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          {
            merchandiseId: "gid://shopify/ProductVariant/42",
            sellingPlanId: "gid://shopify/SellingPlan/1",
          },
          { referer: "https://my-app.com/products/widget" },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.status).toBe(303);

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.input.lines[0].sellingPlanId).toBe("gid://shopify/SellingPlan/1");
    });
  });

  describe("open redirect protection", () => {
    it("redirects to pathname only for same-origin Referer", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesRemove: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "remove", lineId: "gid://shopify/CartLine/1" },
          {
            cookies: "cart=123",
            referer: "https://my-app.com/cart?page=2",
          },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.headers.get("location")).toBe(`${APP_ORIGIN}/cart?page=2`);
    });

    it("redirects to / for a same-origin Referer whose path starts with //", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesRemove: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "remove", lineId: "gid://shopify/CartLine/1" },
          {
            cookies: "cart=123",
            referer: `${APP_ORIGIN}//evil.com/phishing`,
          },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.headers.get("location")).toBe(`${APP_ORIGIN}/`);
    });

    it("redirects to / for cross-origin Referer", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesRemove: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "remove", lineId: "gid://shopify/CartLine/1" },
          {
            cookies: "cart=123",
            referer: "https://evil.com/phishing",
          },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.headers.get("location")).toBe(`${APP_ORIGIN}/`);
    });

    it("redirects to / for malformed Referer", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesRemove: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createFormPostRequest(
          { intent: "remove", lineId: "gid://shopify/CartLine/1" },
          {
            cookies: "cart=123",
            referer: "not-a-valid-url",
          },
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.headers.get("location")).toBe(`${APP_ORIGIN}/`);
    });
  });

  describe("cookies", () => {
    it("sets Set-Cookie on cart creation", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest({
          lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
        }),
        defaultConfig,
      );

      assert(result, "expected a response");
      const cookie = result.headers.get("set-cookie");
      assert(cookie, "expected Set-Cookie header");
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Max-Age=1209600");
    });

    it("does not re-set cookie when cookie cart ID is unchanged", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesAdd: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
          "cart=123",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.headers.get("set-cookie")).toBeNull();
    });

    it("updates cookie when cookie cart ID changes after mutation", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({
          cartLinesAdd: {
            cart: { ...MOCK_CART, id: "gid://shopify/Cart/456" },
            userErrors: [],
          },
        }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
          "cart=123",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.headers.get("set-cookie")).toContain("cart=456");
    });

    it("updates cookie when body cartId matches cookie cart ID after normalization", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({
          cartLinesAdd: {
            cart: { ...MOCK_CART, id: "gid://shopify/Cart/456" },
            userErrors: [],
          },
        }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          {
            cartId: "123",
            lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
          },
          "cart=123",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.headers.get("set-cookie")).toContain("cart=456");

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.cartId).toBe("gid://shopify/Cart/123");
    });

    it("does not set cookie when body cartId differs from cookie cart ID", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartLinesAdd: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          {
            cartId: "gid://shopify/Cart/body-cart",
            lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
          },
          "cart=123",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.headers.get("set-cookie")).toBeNull();
    });

    it("ignores POST cartId query param and creates a cart when no body cartId or cookie exists", async () => {
      mockFetch.mockResolvedValueOnce(
        mockGqlResponse({ cartCreate: { cart: MOCK_CART, userErrors: [] } }),
      );

      const result = await handleCartRequest(
        createJsonPostRequest(
          {
            lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
          },
          undefined,
          "https://my-app.com/api/cart?cartId=gid%3A%2F%2Fshopify%2FCart%2Fquery-cart",
        ),
        defaultConfig,
      );

      assert(result, "expected a response");
      expect(result.headers.get("set-cookie")).toContain("cart=");

      const [, init] = mockFetch.mock.calls[0];
      const gqlBody = JSON.parse(init.body);
      expect(gqlBody.variables.input.lines).toEqual([
        { merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 },
      ]);
    });
  });
});
