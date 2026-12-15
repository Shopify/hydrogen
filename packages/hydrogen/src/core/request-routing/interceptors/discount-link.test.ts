import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createStorefrontClient } from "../../../client/client";
import type { CustomerSession } from "../../../customer-account/session";
import { createCartServerHandlers } from "../../cart/server-handlers";
import { defineShopifyI18n } from "../../i18n/define";
import { configureLogging } from "../../logging";
import { createShopifyRequestContext } from "../../request-context";
import { assert, createTestLogger } from "../../test-utils";
import { handleShopifyRoutes } from "../handle-shopify-routes";
import type { ShopifyRouteHandlerGroup } from "../route-types";
import { handleDiscountLinkRedirect } from "./discount-link";

const ORIGIN = "https://my-app.com";
const EXISTING_CART_ID = "gid://shopify/Cart/existing";
const CREATED_CART_ID = "gid://shopify/Cart/created";
const CREATED_CART_COOKIE = "cart=created; Path=/; SameSite=Lax; Max-Age=1209600";
const SESSION_COOKIE = "session=refreshed; Path=/; HttpOnly";
const LOCALE_VARIABLES = { country: "US", language: "EN" };

function createOptions(
  request: Request,
  handlers: ShopifyRouteHandlerGroup[] = [createCartServerHandlers()],
  sessionManager = createTestSessionManager(request),
) {
  const storefrontClient = createStorefrontClient({
    type: "private",
    requestContext: createShopifyRequestContext({
      request,
      i18n: { country: "US", language: "EN", pathPrefix: "" },
      buyerIp: "127.0.0.1",
    }),
    config: {
      storeDomain: "test-store.myshopify.com",
      privateStorefrontToken: "test-private-token",
    },
  });

  return {
    request,
    requestContext: storefrontClient.requestContext,
    sessionManager,
    storefrontClient,
    handlers,
  };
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
    commit: vi.fn().mockReturnValue(new Headers({ "set-cookie": SESSION_COOKIE })),
  };
}

// `getAccessToken` returns no token when the session's token expired and needs a refresh.
function createLoggedInCustomerSession(
  accessToken: string,
  { expired = false }: { expired?: boolean } = {},
): CustomerSession {
  return {
    getAccessToken: vi.fn().mockResolvedValue(expired ? undefined : accessToken),
    getOrRefreshAccessToken: vi.fn().mockResolvedValue(accessToken),
    prepareLoginUrl: vi.fn(),
    handleOAuthCallback: vi.fn(),
    logout: vi.fn(),
    isLoggedIn: vi.fn().mockResolvedValue(true),
  } as unknown as CustomerSession;
}

function discountRequest(path: string, init: RequestInit & { cartCookie?: string } = {}) {
  const { cartCookie, ...requestInit } = init;
  const headers = new Headers(requestInit.headers);
  if (cartCookie) headers.set("cookie", `cart=${cartCookie}`);
  return new Request(`${ORIGIN}${path}`, { ...requestInit, headers });
}

function interceptDiscountLink(
  request: Request,
  handlers?: ShopifyRouteHandlerGroup[],
  sessionManager?: ReturnType<typeof createTestSessionManager>,
) {
  return handleDiscountLinkRedirect(
    new URL(request.url),
    createOptions(request, handlers, sessionManager),
  );
}

async function resolveDiscountLink(
  request: Request,
  handlers?: ShopifyRouteHandlerGroup[],
  sessionManager?: ReturnType<typeof createTestSessionManager>,
) {
  const result = interceptDiscountLink(request, handlers, sessionManager);
  assert(result, "discount link interceptor should match");
  return result;
}

function expectRedirect(response: Response, path: string, cookies: string[] = []) {
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(`${ORIGIN}${path}`);
  expect(response.headers.get("cache-control")).toBe(
    "private, no-store, max-age=0, must-revalidate",
  );
  expect(response.headers.getSetCookie()).toEqual(cookies);
}

function expectDocumentHandoff(response: Response, link: string) {
  expect(response.status).toBe(204);
  expect(response.headers.get("x-remix-redirect")).toBe(link);
  expect(response.headers.get("x-remix-reload-document")).toBe("true");
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("cache-control")).toBe(
    "private, no-store, max-age=0, must-revalidate",
  );
  expect(response.headers.getSetCookie()).toEqual([]);
}

function gqlResponse(body: unknown, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json");
  return new Response(JSON.stringify(body), { status: 200, headers: responseHeaders });
}

function cartData(discountCodes: string[]) {
  return gqlResponse({
    data: {
      cart: { id: EXISTING_CART_ID, discountCodes: discountCodes.map((code) => ({ code })) },
    },
  });
}

function cartCreateData(userErrors: Array<{ message: string }> = [], headers?: HeadersInit) {
  return gqlResponse(
    { data: { cartCreate: { cart: { id: CREATED_CART_ID }, userErrors, warnings: [] } } },
    headers,
  );
}

function discountUpdateData(userErrors: Array<{ message: string }> = []) {
  return gqlResponse({
    data: {
      cartDiscountCodesUpdate: { cart: { id: EXISTING_CART_ID }, userErrors, warnings: [] },
    },
  });
}

describe("handleDiscountLinkRedirect", () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let logger: ReturnType<typeof createTestLogger>;

  function sentOperations(): Array<{ operation: string; variables: unknown }> {
    return mockFetch.mock.calls.map(([, init]) => {
      const body = JSON.parse(String((init as RequestInit).body)) as {
        query: string;
        variables: unknown;
      };
      const operation = body.query.match(/(?:query|mutation)\s+(\w+)/)?.[1] ?? "unknown";
      return { operation, variables: body.variables };
    });
  }

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    logger = createTestLogger();
    configureLogging({ logger });
  });

  afterEach(() => {
    configureLogging({});
    vi.unstubAllGlobals();
  });

  it.each(["/discount", "/discount/", "/discount/a/b", "/discounts/x", "/products/tee"])(
    "returns null for %s",
    (path) => {
      expect(interceptDiscountLink(discountRequest(path))).toBeNull();
    },
  );

  // React Router requests the data of a link that a page prefetches or follows, such as a menu link.
  it.each([
    ["/discount/SUMMER20.data", "/discount/SUMMER20"],
    [
      "/discount/SUMMER20.data?redirect=%2Fproducts%2Ftee&_routes=routes%2F%28%24locale%29.%24",
      "/discount/SUMMER20?redirect=%2Fproducts%2Ftee",
    ],
  ])("hands the React Router data request %s off to a document load of %s", async (path, link) => {
    const response = await resolveDiscountLink(discountRequest(path, { cartCookie: "existing" }));

    expect(mockFetch).not.toHaveBeenCalled();
    expectDocumentHandoff(response, link);
  });

  // Next.js middleware removes the RSC and prefetch headers, so only the mode shows the fetch.
  it.each(["cors", "same-origin", "no-cors"])(
    "hands a %s request off to a document load without applying the code",
    async (mode) => {
      const response = await resolveDiscountLink(
        discountRequest("/discount/SUMMER20?redirect=/products/tee", {
          headers: { "sec-fetch-mode": mode, "sec-fetch-dest": "empty" },
          cartCookie: "existing",
        }),
      );

      expect(mockFetch).not.toHaveBeenCalled();
      expectDocumentHandoff(response, "/discount/SUMMER20?redirect=/products/tee");
    },
  );

  it("applies the code once when a client router loads the link as a document", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());

    const dataRequest = await resolveDiscountLink(
      discountRequest("/discount/SUMMER20.data?redirect=%2Fproducts%2Ftee", {
        headers: { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
      }),
    );
    const link = dataRequest.headers.get("x-remix-redirect");
    assert(link, "the data request should name the link to load as a document");
    const documentLoad = await resolveDiscountLink(
      discountRequest(link, {
        headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      }),
    );

    expect(sentOperations().map(({ operation }) => operation)).toEqual(["CartCreate"]);
    expectRedirect(documentLoad, "/products/tee", [CREATED_CART_COOKIE]);
  });

  it.each(["/discount/SUMMER20/", "/Discount/SUMMER20", "/DISCOUNT/SUMMER20/"])(
    "applies the code from %s",
    async (path) => {
      mockFetch.mockResolvedValueOnce(cartCreateData());

      const response = await resolveDiscountLink(discountRequest(`${path}?redirect=/products/tee`));

      expect(sentOperations()[0]?.variables).toEqual({
        input: { discountCodes: ["SUMMER20"] },
        ...LOCALE_VARIABLES,
      });
      expectRedirect(response, "/products/tee", [CREATED_CART_COOKIE]);
    },
  );

  it("leaves discount links to the app when no cart handlers are registered", () => {
    expect(interceptDiscountLink(discountRequest("/discount/SUMMER20"), [])).toBeNull();
  });

  it("rejects POST with 405 without calling the Storefront API", async () => {
    const response = await resolveDiscountLink(
      discountRequest("/discount/SUMMER20", { method: "POST", cartCookie: "existing" }),
    );

    expect(response.status).toBe(405);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("redirects HEAD without applying the code", async () => {
    const response = await resolveDiscountLink(
      discountRequest("/discount/SUMMER20?redirect=/products/tee", { method: "HEAD" }),
    );

    expect(mockFetch).not.toHaveBeenCalled();
    expectRedirect(response, "/products/tee");
  });

  // A browser or framework reuses a prefetched redirect for the click, so a prefetch that got the
  // redirect would take the shopper to the target with no code applied.
  it.each<Record<string, string>>([
    { "sec-purpose": "prefetch" },
    { "sec-purpose": "prefetch;prerender" },
    { purpose: "prefetch" },
    { "next-router-prefetch": "1", rsc: "1" },
  ])("refuses the prefetch %o without applying the code", async (headers) => {
    const response = await resolveDiscountLink(
      discountRequest("/discount/SUMMER20?redirect=/products/tee", { headers }),
    );

    expect(mockFetch).not.toHaveBeenCalled();
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("applies the code once when the shopper follows a link that was prefetched", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());
    const path = "/discount/SUMMER20?redirect=/products/tee";

    const prefetch = await resolveDiscountLink(
      discountRequest(path, { headers: { "sec-purpose": "prefetch" } }),
    );
    const click = await resolveDiscountLink(discountRequest(path));

    expect(prefetch.status).toBe(503);
    expect(sentOperations().map(({ operation }) => operation)).toEqual(["CartCreate"]);
    expectRedirect(click, "/products/tee", [CREATED_CART_COOKIE]);
  });

  it("applies the code on an RSC request without fetch metadata and keeps its _rsc param", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());

    // A browser without fetch metadata sends the RSC request of a Next.js client navigation as a
    // plain request. Next.js follows the redirect with `_rsc`, and removes it from the URL shown.
    const response = await resolveDiscountLink(
      discountRequest("/discount/SUMMER20?redirect=/products/tee&_rsc=abc", {
        headers: { rsc: "1" },
      }),
    );

    expect(sentOperations().map(({ operation }) => operation)).toEqual(["CartCreate"]);
    expectRedirect(response, "/products/tee?_rsc=abc", [CREATED_CART_COOKIE]);
  });

  it("creates a cart with the code when there is no cart cookie", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());

    const response = await resolveDiscountLink(discountRequest("/discount/SUMMER20"));

    expect(sentOperations()).toEqual([
      {
        operation: "CartCreate",
        variables: { input: { discountCodes: ["SUMMER20"] }, ...LOCALE_VARIABLES },
      },
    ]);
    expectRedirect(response, "/", [CREATED_CART_COOKIE]);
  });

  it("attaches the logged-in customer to the cart it creates", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());
    const handlers = [
      createCartServerHandlers({ customerSession: createLoggedInCustomerSession("token") }),
    ];

    await resolveDiscountLink(discountRequest("/discount/SUMMER20"), handlers);

    expect(sentOperations()[0]?.variables).toEqual({
      input: { discountCodes: ["SUMMER20"], buyerIdentity: { customerAccessToken: "token" } },
      ...LOCALE_VARIABLES,
    });
  });

  it("returns the refreshed customer session cookie with the cart cookie", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());
    const customerSession = createLoggedInCustomerSession("refreshed-token", { expired: true });
    const request = discountRequest("/discount/SUMMER20");
    const sessionManager = createTestSessionManager(request);

    const response = await resolveDiscountLink(
      request,
      [createCartServerHandlers({ customerSession })],
      sessionManager,
    );

    expect(customerSession.getOrRefreshAccessToken).toHaveBeenCalledOnce();
    expect(sessionManager.commit).toHaveBeenCalledOnce();
    expect(sentOperations()[0]?.variables).toEqual({
      input: {
        discountCodes: ["SUMMER20"],
        buyerIdentity: { customerAccessToken: "refreshed-token" },
      },
      ...LOCALE_VARIABLES,
    });
    expectRedirect(response, "/", [SESSION_COOKIE, CREATED_CART_COOKIE]);
  });

  it("does not commit the customer session when the token is still valid", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());
    const request = discountRequest("/discount/SUMMER20");
    const sessionManager = createTestSessionManager(request);

    const response = await resolveDiscountLink(
      request,
      [createCartServerHandlers({ customerSession: createLoggedInCustomerSession("token") })],
      sessionManager,
    );

    expect(sessionManager.commit).not.toHaveBeenCalled();
    expectRedirect(response, "/", [CREATED_CART_COOKIE]);
  });

  it("leaves Storefront API cookies to the request context's cookie policy", async () => {
    mockFetch.mockResolvedValueOnce(
      cartCreateData([], { "set-cookie": "_shopify_essential=abc; Path=/" }),
    );

    const response = await resolveDiscountLink(discountRequest("/discount/SUMMER20"));

    expectRedirect(response, "/", [CREATED_CART_COOKIE]);
  });

  it("merges the code into the existing cart's codes", async () => {
    mockFetch.mockResolvedValueOnce(cartData(["A"])).mockResolvedValueOnce(discountUpdateData());

    const response = await resolveDiscountLink(
      discountRequest("/discount/SUMMER20", { cartCookie: "existing" }),
    );

    expect(sentOperations()).toEqual([
      { operation: "Cart", variables: { id: EXISTING_CART_ID, ...LOCALE_VARIABLES } },
      {
        operation: "CartDiscountCodesUpdate",
        variables: {
          cartId: EXISTING_CART_ID,
          discountCodes: ["A", "SUMMER20"],
          ...LOCALE_VARIABLES,
        },
      },
    ]);
    expectRedirect(response, "/");
  });

  it("skips the mutation when the cart already holds the code in another case", async () => {
    mockFetch.mockResolvedValueOnce(cartData(["summer20"]));

    const response = await resolveDiscountLink(
      discountRequest("/discount/SUMMER20?redirect=/products/tee", { cartCookie: "existing" }),
    );

    expect(sentOperations().map(({ operation }) => operation)).toEqual(["Cart"]);
    expectRedirect(response, "/products/tee");
  });

  it("creates a new cart when the cookie's cart no longer exists", async () => {
    mockFetch
      .mockResolvedValueOnce(gqlResponse({ data: { cart: null } }))
      .mockResolvedValueOnce(cartCreateData());

    const response = await resolveDiscountLink(
      discountRequest("/discount/SUMMER20", { cartCookie: "existing" }),
    );

    expect(sentOperations().map(({ operation }) => operation)).toEqual(["Cart", "CartCreate"]);
    expectRedirect(response, "/", [CREATED_CART_COOKIE]);
  });

  it("ignores the cartId query param and reads the cart from the cookie only", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());

    await resolveDiscountLink(
      discountRequest("/discount/SUMMER20?cartId=gid://shopify/Cart/from-param"),
    );

    expect(sentOperations().map(({ operation }) => operation)).toEqual(["CartCreate"]);
  });

  it("decodes a percent-encoded code", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());

    await resolveDiscountLink(discountRequest("/discount/SUMMER%2020"));

    expect(sentOperations()[0]?.variables).toEqual({
      input: { discountCodes: ["SUMMER 20"] },
      ...LOCALE_VARIABLES,
    });
  });

  it.each(["/discount/%E0%A4%A", "/discount/%20%20"])(
    "redirects %s without calling the Storefront API",
    async (path) => {
      const response = await resolveDiscountLink(discountRequest(`${path}?redirect=/products/tee`));

      expect(mockFetch).not.toHaveBeenCalled();
      expectRedirect(response, "/products/tee");
    },
  );

  describe("redirect location", () => {
    beforeEach(() => {
      mockFetch.mockImplementation(() => Promise.resolve(cartCreateData()));
    });

    it.each([
      ["?redirect=/products/tee", "/products/tee"],
      ["?return_to=/collections/all", "/collections/all"],
      ["?redirect=/products/tee&return_to=/collections/all", "/products/tee"],
      ["?redirect=&return_to=/collections/all", "/collections/all"],
      [`?redirect=${encodeURIComponent(`${ORIGIN}/products/tee`)}`, "/products/tee"],
      ["?redirect=https://evil.example/x", "/"],
      ["?redirect=//evil.example", "/"],
      ["?redirect=/x/..//evil.example", "/"],
      ["?redirect=https:evil.example/p", "/"],
      ["?redirect=javascript:alert(1)", "/"],
      [`?redirect=${encodeURIComponent("\\\\evil.example")}`, "/"],
      // The example route that discount links replace resolved a target from the site root.
      ["?redirect=collections/sale", "/collections/sale"],
      [
        `?redirect=${encodeURIComponent("collections/sale?sort_by=price")}`,
        "/collections/sale?sort_by=price",
      ],
      ["?redirect=/products/tee&utm_source=email", "/products/tee?utm_source=email"],
      ["?utm_source=email&utm_source=sms", "/?utm_source=email&utm_source=sms"],
      [
        `?redirect=${encodeURIComponent("/products/tee?variant=1&utm_source=site")}&utm_source=email&utm_medium=mail`,
        "/products/tee?variant=1&utm_source=site&utm_medium=mail",
      ],
      // A cart permalink never reads the cart, so it takes the code in its `discount` param.
      ["?redirect=/cart/123:1", "/cart/123:1?discount=SUMMER20"],
      [
        "?redirect=/cart/123:1,456:2&utm_source=email",
        "/cart/123:1,456:2?utm_source=email&discount=SUMMER20",
      ],
      [
        `?redirect=${encodeURIComponent("/cart/123:1?discount=OTHER")}`,
        "/cart/123:1?discount=OTHER",
      ],
      ["?redirect=/cart", "/cart"],
    ])("%s redirects to %s", async (search, expectedPath) => {
      const response = await resolveDiscountLink(discountRequest(`/discount/SUMMER20${search}`));

      expectRedirect(response, expectedPath, [CREATED_CART_COOKIE]);
    });
  });

  describe("under a locale path prefix", () => {
    function createLocalizedStorefrontClient(request: Request) {
      return createStorefrontClient({
        type: "private",
        requestContext: createShopifyRequestContext({
          request,
          i18n: defineShopifyI18n({
            defaultLocale: { language: "EN", country: "US" },
            routing: { type: "pathname", locales: [{ language: "FR", country: "CA" }] },
          }),
          buyerIp: "127.0.0.1",
        }),
        config: {
          storeDomain: "test-store.myshopify.com",
          privateStorefrontToken: "test-private-token",
        },
      });
    }

    function resolveLocalizedDiscountLink(path: string) {
      const request = discountRequest(path);
      const storefrontClient = createLocalizedStorefrontClient(request);
      const result = handleDiscountLinkRedirect(new URL(request.url), {
        request,
        requestContext: storefrontClient.requestContext,
        storefrontClient,
        handlers: [createCartServerHandlers()],
      });
      assert(result, "discount link interceptor should match a locale-prefixed link");
      return result;
    }

    beforeEach(() => {
      mockFetch.mockImplementation(() => Promise.resolve(cartCreateData()));
    });

    it("applies the code in the link's locale", async () => {
      await resolveLocalizedDiscountLink("/fr-ca/discount/SUMMER20");

      expect(sentOperations()).toEqual([
        {
          operation: "CartCreate",
          variables: { input: { discountCodes: ["SUMMER20"] }, country: "CA", language: "FR" },
        },
      ]);
    });

    it("hands the React Router data request off to a document load in the link's locale", async () => {
      const response = await resolveLocalizedDiscountLink("/fr-ca/discount/SUMMER20.data");

      expect(mockFetch).not.toHaveBeenCalled();
      expectDocumentHandoff(response, "/fr-ca/discount/SUMMER20");
    });

    it.each([
      ["", "/fr-ca"],
      ["?redirect=/products/tee&utm_source=email", "/fr-ca/products/tee?utm_source=email"],
      ["?redirect=/fr-ca/products/tee", "/fr-ca/products/tee"],
      ["?redirect=collections/sale", "/fr-ca/collections/sale"],
      ["?redirect=https://evil.example/x", "/fr-ca"],
      // Hydrogen answers checkout and buy permalinks only without a locale prefix.
      ["?redirect=/checkout", "/checkout"],
      ["?redirect=/buy/123:1", "/buy/123:1"],
      ["?redirect=/cart/123:1", "/fr-ca/cart/123:1?discount=SUMMER20"],
      ["?redirect=/fr-ca/cart/123:1", "/fr-ca/cart/123:1?discount=SUMMER20"],
    ])("%s redirects to %s", async (search, expectedPath) => {
      const response = await resolveLocalizedDiscountLink(`/fr-ca/discount/SUMMER20${search}`);

      expectRedirect(response, expectedPath, [CREATED_CART_COOKIE]);
    });
  });

  describe("when applying the code fails", () => {
    it.each([
      {
        name: "a GraphQL error on the cart query",
        cartCookie: "existing",
        mockResponses: () => {
          mockFetch.mockResolvedValueOnce(
            gqlResponse({ data: null, errors: [{ message: "Throttled" }] }),
          );
        },
        operations: ["Cart"],
      },
      {
        name: "a thrown fetch",
        cartCookie: undefined,
        mockResponses: () => {
          mockFetch.mockRejectedValueOnce(new TypeError("network down"));
        },
        operations: ["CartCreate"],
      },
    ])(
      "logs $name and still redirects without a cookie",
      async ({ cartCookie, mockResponses, operations }) => {
        mockResponses();

        const response = await resolveDiscountLink(
          discountRequest("/discount/SUMMER20?redirect=/products/tee", { cartCookie }),
        );

        expect(sentOperations().map(({ operation }) => operation)).toEqual(operations);
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith(
          "discount link could not apply code",
          expect.objectContaining({ scope: "cart-api", error: expect.any(Error) }),
        );
        expectRedirect(response, "/products/tee");
      },
    );

    it("warns about userErrors from cartDiscountCodesUpdate and still redirects", async () => {
      mockFetch
        .mockResolvedValueOnce(cartData(["A"]))
        .mockResolvedValueOnce(discountUpdateData([{ message: "Cart is locked" }]));

      const response = await resolveDiscountLink(
        discountRequest("/discount/SUMMER20?redirect=/products/tee", { cartCookie: "existing" }),
      );

      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith("discount link code was rejected", {
        scope: "cart-api",
        userErrors: ["Cart is locked"],
      });
      expectRedirect(response, "/products/tee");
    });
  });

  it("warns about userErrors from cartCreate and still redirects without a cookie", async () => {
    mockFetch.mockResolvedValueOnce(
      gqlResponse({
        data: {
          cartCreate: { cart: null, userErrors: [{ message: "Invalid code" }], warnings: [] },
        },
      }),
    );

    const response = await resolveDiscountLink(
      discountRequest("/discount/SUMMER20?redirect=/products/tee"),
    );

    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith("discount link code was rejected", {
      scope: "cart-api",
      userErrors: ["Invalid code"],
    });
    expectRedirect(response, "/products/tee");
  });

  it("is registered with handleShopifyRoutes", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());
    const request = discountRequest("/discount/SUMMER20?redirect=/products/tee");

    const response = await handleShopifyRoutes(createOptions(request));

    assert(response, "handleShopifyRoutes should handle discount links");
    expectRedirect(response, "/products/tee", [CREATED_CART_COOKIE]);
    expect(sentOperations().map(({ operation }) => operation)).toEqual(["CartCreate"]);
  });

  it("keeps the code through the checkout redirect of a cart permalink", async () => {
    mockFetch.mockResolvedValueOnce(cartCreateData());
    const linkRequest = discountRequest("/discount/SUMMER20?redirect=/cart/123:1");

    const linkResponse = await handleShopifyRoutes(createOptions(linkRequest));
    const location = linkResponse?.headers.get("location");
    assert(location, "the discount link should redirect");
    const permalinkResponse = await handleShopifyRoutes(createOptions(new Request(location)));

    assert(permalinkResponse, "handleShopifyRoutes should handle the cart permalink");
    expect(permalinkResponse.status).toBe(302);
    expect(permalinkResponse.headers.get("location")).toBe(
      "https://test-store.myshopify.com/cart/123:1?discount=SUMMER20&payment=shop_pay",
    );
  });
});
