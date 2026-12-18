import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";

import { createStorefrontClient } from "../../client/client";
import { StorefrontApiError } from "../../client/errors";
import { createCartServerHandlers } from "../cart/server-handlers";
import { HYDROGEN_USER_AGENT } from "../constants";
import {
  CONSENT_MANAGEMENT_HEADER,
  SHOPIFY_UNIQUE_TOKEN_HEADER,
  SHOPIFY_VISIT_TOKEN_HEADER,
} from "../headers";
import { configureLogging } from "../logging";
import { createShopifyRequestContext } from "../request-context";
import { assert, createTestLogger } from "../test-utils";
import { handleShopifyRoutes as handleShopifyRoutesImpl } from "./handle-shopify-routes";
import { createShopifyRouteHandler } from "./registered-routes";
import type { ShopifyRouteHandlerContext } from "./route-types";

type TestStorefrontConfig = {
  storeDomain: string;
};

const DEFAULT_I18N = { defaultLocale: { country: "US", language: "EN" } } as const;
const DEFAULT_BUYER_IP = "127.0.0.1";

const defaultConfig: TestStorefrontConfig = {
  storeDomain: "test-store.myshopify.com",
};

type HandleShopifyRoutesTestOptions = Omit<
  Parameters<typeof handleShopifyRoutesImpl>[0],
  "requestContext" | "sessionManager" | "storefrontClient"
> & {
  requestContext?: Parameters<typeof handleShopifyRoutesImpl>[0]["requestContext"];
  sessionManager?: Parameters<typeof handleShopifyRoutesImpl>[0]["sessionManager"];
  storefrontClient?: Parameters<typeof handleShopifyRoutesImpl>[0]["storefrontClient"];
};

function createPrivateStorefrontClient(
  request: Request,
  fixture: TestStorefrontConfig = defaultConfig,
) {
  return createStorefrontClient({
    type: "private",
    requestContext: createShopifyRequestContext({
      request,
      i18n: DEFAULT_I18N,
      buyerIp: DEFAULT_BUYER_IP,
    }),
    config: {
      storeDomain: fixture.storeDomain,
      privateStorefrontToken: "test-private-token",
    },
  });
}

function handleShopifyRoutes(options: HandleShopifyRoutesTestOptions) {
  const storefrontClient =
    options.storefrontClient ?? createPrivateStorefrontClient(options.request);
  return handleShopifyRoutesImpl({
    ...options,
    requestContext: options.requestContext ?? storefrontClient.requestContext,
    sessionManager: options.sessionManager ?? createTestSessionManager(options.request),
    storefrontClient,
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

describe("handleShopifyRoutes", () => {
  let mockFetch: Mock;

  beforeEach(() => {
    mockFetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", mockFetch);
  });

  it("returns Response for SFAPI proxy requests", async () => {
    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/api/2025-01/graphql.json", {
        method: "POST",
        body: "{}",
      }),
    });

    expect(result).not.toBeNull();
    expect(result).toBeInstanceOf(Response);
  });

  describe.each([null, "1"])("Sec-GPC: %s", (secGpc) => {
    it.each([
      "/api/2026-04/graphql.json",
      "/cart/add.js",
      "/api/mcp",
      "/api/ucp/mcp",
      "/__shopify/set_tracking_consent",
      "/.well-known/shopify/fec/produce",
    ])("preserves the incoming signal when proxying %s", async (pathname) => {
      const headers = new Headers();
      if (secGpc !== null) headers.set("Sec-GPC", secGpc);

      const result = await handleShopifyRoutes({
        request: new Request(`https://my-app.com${pathname}`, {
          method: "POST",
          body: "{}",
          headers,
        }),
      });

      assert(result, "expected a proxy response");
      expect(mockFetch).toHaveBeenCalledOnce();
      const call = mockFetch.mock.calls[0];
      assert(call, "expected an upstream request");
      expect(new Headers(call[1].headers).get("Sec-GPC")).toBe(secGpc);
    });
  });

  it("strips upstream cookies from cold non-consent SFAPI proxy responses", async () => {
    const upstreamHeaders = new Headers();
    upstreamHeaders.append("set-cookie", "_shopify_essential=cold; Path=/; Secure; HttpOnly");
    upstreamHeaders.append("set-cookie", "app_session=preserved; Path=/; Secure; HttpOnly");
    mockFetch.mockResolvedValueOnce(new Response("{}", { headers: upstreamHeaders }));

    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/api/unstable/graphql.json", {
        method: "POST",
        body: "{}",
      }),
    });

    expect(result?.headers.getSetCookie()).toEqual([]);
  });

  it("protects consent response bodies without upstream cookies", async () => {
    const body = {
      data: {
        consentManagement: {
          cookies: { shopifyUnique: "unique", shopifyVisit: "visit" },
        },
      },
    };
    const headers = new Headers({
      "cache-control": "public, s-maxage=600",
      "cdn-cache-control": "public, s-maxage=600",
    });
    mockFetch.mockResolvedValueOnce(Response.json(body, { headers }));

    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/api/unstable/graphql.json", {
        method: "POST",
        body: "{}",
        headers: { [CONSENT_MANAGEMENT_HEADER]: "1" },
      }),
    });

    assert(result, "expected consent response");
    expect(await result.json()).toEqual(body);
    expect(result.headers.getSetCookie()).toEqual([]);
    expect(result.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0, must-revalidate",
    );
    expect(result.headers.has("cdn-cache-control")).toBe(false);
  });

  it("strips upstream timing while preserving public cache directives", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("{}", {
        headers: {
          "server-timing": "db;dur=2, _y;desc=unique, _s;desc=visit",
          "cache-control": "public, s-maxage=600",
          "cdn-cache-control": "public, s-maxage=600",
        },
      }),
    );

    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/api/unstable/graphql.json", {
        headers: { cookie: "_shopify_essential=established" },
      }),
    });

    assert(result, "expected proxy response");
    expect(result.headers.has("server-timing")).toBe(false);
    expect(result.headers.get("cache-control")).toBe("public, s-maxage=600");
    expect(result.headers.get("cdn-cache-control")).toBe("public, s-maxage=600");
  });

  it("returns Shopify cookies from marked consent-management proxy responses", async () => {
    const upstreamHeaders = new Headers();
    upstreamHeaders.append(
      "set-cookie",
      "_shopify_essential=established; Path=/; Secure; HttpOnly",
    );
    mockFetch.mockResolvedValueOnce(new Response("{}", { headers: upstreamHeaders }));

    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/api/unstable/graphql.json", {
        method: "POST",
        body: "{}",
        headers: { [CONSENT_MANAGEMENT_HEADER]: "1" },
      }),
    });

    expect(result?.headers.getSetCookie()).toEqual([
      "_shopify_essential=established; Path=/; Secure; HttpOnly",
    ]);
    const [, init] = mockFetch.mock.calls[0];
    expect(new Headers(init.headers).has(CONSENT_MANAGEMENT_HEADER)).toBe(false);
  });

  describe("legacy tracking cookie cleanup", () => {
    const legacyCookies = "_shopify_y=legacy-unique; _shopify_s=legacy-visit";
    const consentBody = {
      data: {
        consentManagement: {
          cookies: { shopifyUnique: "legacy-unique", shopifyVisit: "legacy-visit" },
        },
      },
    };

    it.each(["migration", "denial", "revocation"])(
      "expires legacy cookies after successful consent %s",
      async (scenario) => {
        const body =
          scenario === "migration"
            ? consentBody
            : {
                data: {
                  consentManagement: { cookies: { shopifyUnique: null, shopifyVisit: null } },
                },
              };
        const modernCookie = "_shopify_essential=established; Path=/; Secure; HttpOnly";
        mockFetch.mockResolvedValueOnce(
          Response.json(body, {
            headers: {
              "set-cookie": modernCookie,
              "cache-control": "public, s-maxage=600",
              "cdn-cache-control": "public, s-maxage=600",
            },
          }),
        );

        const result = await handleShopifyRoutes({
          request: new Request("https://shop.example.co.uk/api/unstable/graphql.json", {
            method: "POST",
            headers: {
              [CONSENT_MANAGEMENT_HEADER]: "1",
              cookie:
                scenario === "revocation"
                  ? `${legacyCookies}; _shopify_analytics=established`
                  : legacyCookies,
            },
          }),
        });

        // Forward legacy cookies so Shopify can decide whether to migrate their identifiers.
        const call = mockFetch.mock.calls[0];
        assert(call, "expected consent request to reach Shopify");
        const requestHeaders = new Headers(call[1].headers);
        expect(requestHeaders.get("cookie")).toContain(legacyCookies);
        expect(requestHeaders.get(SHOPIFY_UNIQUE_TOKEN_HEADER)).toBeNull();
        expect(requestHeaders.get(SHOPIFY_VISIT_TOKEN_HEADER)).toBeNull();

        // Replay the modern state and expire both host-only and parent-domain cookies.
        assert(result, "expected consent response");
        expect(await result.json()).toEqual(body);
        expect(result.headers.getSetCookie()).toContain(modernCookie);
        for (const name of ["_shopify_y", "_shopify_s"]) {
          const expired = `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax`;
          expect(result.headers.getSetCookie()).toEqual(
            expect.arrayContaining([
              expired,
              `${expired}; Domain=shop.example.co.uk`,
              `${expired}; Domain=example.co.uk`,
            ]),
          );
        }
        expect(result.headers.get("cache-control")).toBe(
          "private, no-store, max-age=0, must-revalidate",
        );
        expect(result.headers.has("cdn-cache-control")).toBe(false);
      },
    );

    it("preserves legacy cookies on an HTTP error", async () => {
      mockFetch.mockResolvedValueOnce(new Response("Upstream failure", { status: 500 }));

      const result = await handleShopifyRoutes({
        request: new Request("https://example.com/api/unstable/graphql.json", {
          method: "POST",
          headers: { [CONSENT_MANAGEMENT_HEADER]: "1", cookie: legacyCookies },
        }),
      });

      assert(result, "expected upstream response");
      expect(result.status).toBe(500);
      expect(await result.text()).toBe("Upstream failure");
      expect(result.headers.getSetCookie()).toEqual([]);
    });

    it("trusts the consent marker even when HTTP 200 contains GraphQL errors", async () => {
      const body = { errors: [{ message: "Consent failed" }], data: null };
      mockFetch.mockResolvedValueOnce(Response.json(body));

      const result = await handleShopifyRoutes({
        request: new Request("https://example.com/api/unstable/graphql.json", {
          method: "POST",
          headers: { [CONSENT_MANAGEMENT_HEADER]: "1", cookie: legacyCookies },
        }),
      });

      assert(result, "expected consent response");
      expect(await result.json()).toEqual(body);
      expect(result.headers.getSetCookie()).toEqual(
        expect.arrayContaining([
          "_shopify_y=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax",
          "_shopify_s=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax",
        ]),
      );
    });

    it.each(["GET", "POST"])("preserves legacy cookies on unmarked %s requests", async (method) => {
      mockFetch.mockResolvedValueOnce(Response.json(consentBody));

      const result = await handleShopifyRoutes({
        request: new Request("https://example.com/api/unstable/graphql.json", {
          method,
          headers: { cookie: legacyCookies },
        }),
      });

      expect(result?.headers.getSetCookie()).toEqual([]);
    });

    it.each(["localhost", "127.0.0.1", "[::1]"])(
      "expires only the detected cookie on %s without adding parent domains",
      async (hostname) => {
        mockFetch.mockResolvedValueOnce(Response.json(consentBody));

        const result = await handleShopifyRoutes({
          request: new Request(`http://${hostname}/api/unstable/graphql.json`, {
            method: "POST",
            headers: { [CONSENT_MANAGEMENT_HEADER]: "1", cookie: "_shopify_s=legacy-visit" },
          }),
        });

        expect(result?.headers.getSetCookie()).toEqual([
          "_shopify_s=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax",
        ]);
      },
    );
  });

  it("returns Response for Shopify API proxy requests", async () => {
    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/__shopify/apps/inbox/config.json"),
    });

    expect(result).not.toBeNull();
    expect(result).toBeInstanceOf(Response);
  });

  it.each(["GET", "HEAD"])("proxies %s UCP requests to the Online Store origin", async (method) => {
    mockFetch.mockResolvedValueOnce(
      new Response(method === "HEAD" ? null : '{"ucp":{"version":"2026-01-11"}}', {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "shopper=secret",
        },
      }),
    );

    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/.well-known/ucp", {
        method,
        headers: { accept: "text/html", cookie: "shopper=secret" },
      }),
    });

    assert(result, "expected UCP response");
    const ucpCall = mockFetch.mock.calls[0];
    assert(ucpCall, "expected fetch to be called");
    const [ucpUrl, ucpInit] = ucpCall;
    expect(ucpUrl.href).toBe("https://test-store.myshopify.com/.well-known/ucp");
    expect(ucpInit.method).toBe(method);
    expect(ucpInit.redirect).toBe("manual");
    expect([...new Headers(ucpInit.headers)]).toEqual([
      ["accept", "application/json"],
      ["user-agent", HYDROGEN_USER_AGENT],
    ]);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe(
      "public, max-age=60, s-maxage=60, stale-while-revalidate=300, stale-if-error=300",
    );
    expect(result.headers.get("set-cookie")).toBeNull();
    expect(result.headers.get("server-timing")).toBeNull();
    expect(result.headers.get("powered-by")).toBe("Shopify, Hydrogen");
    if (method === "HEAD") expect(result.body).toBeNull();
  });

  it("returns the Apple Pay domain association from the Online Store origin", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("association-file", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );

    const result = await handleShopifyRoutes({
      request: new Request(
        "https://my-app.com/.well-known/apple-developer-merchantid-domain-association",
      ),
    });

    assert(result, "expected association response");
    expect(mockFetch).toHaveBeenCalledWith(
      new URL(
        "https://test-store.myshopify.com/.well-known/apple-developer-merchantid-domain-association",
      ),
      expect.objectContaining({ redirect: "follow" }),
    );
    expect(await result.text()).toBe("association-file");
  });

  it("rewrites cart.js AJAX requests to cart.json", async () => {
    await handleShopifyRoutes({
      request: new Request("https://my-app.com/en/cart.js?locale=en"),
    });

    const call = mockFetch.mock.calls[0];
    assert(call, "expected fetch to be called");
    expect(call[0].href).toBe("https://test-store.myshopify.com/en/cart.json?locale=en");
  });

  it.each([
    ["/cart.js", "GET"],
    ["/__shopify/cart.js", "GET"],
    ["/api/2026-04/graphql.json", "POST"],
    ["/api/mcp", "POST"],
    ["/api/ucp/mcp", "POST"],
    ["/.well-known/shopify/fec/produce", "POST"],
  ])("rejects JSONP before forwarding through %s (%s)", async (path, method) => {
    const response = await handleShopifyRoutes({
      request: new Request(`https://store.example.com${path}?callback=readCart`, {
        method,
        headers: { cookie: "cart=cart-token%3Fkey%3Dcart-secret" },
      }),
    });
    assert(response, "expected a JSONP rejection");
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns Response for MCP proxy requests", async () => {
    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/api/mcp", {
        method: "POST",
        body: "{}",
      }),
    });

    expect(result).not.toBeNull();
  });

  it("returns Response for UCP MCP proxy requests", async () => {
    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/api/ucp/mcp", {
        method: "POST",
        body: "{}",
      }),
    });

    assert(result, "expected UCP MCP response");
    expect(result.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0, must-revalidate",
    );
  });

  it("returns Shopify cookies from cold UCP MCP requests (session establishing)", async () => {
    const upstreamHeaders = new Headers();
    upstreamHeaders.append(
      "set-cookie",
      "_shopify_essential=established; Path=/; Secure; HttpOnly",
    );
    mockFetch.mockResolvedValueOnce(new Response("{}", { headers: upstreamHeaders }));

    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/api/ucp/mcp", {
        method: "POST",
        body: "{}",
      }),
    });

    expect(result?.headers.getSetCookie()).toEqual([
      "_shopify_essential=established; Path=/; Secure; HttpOnly",
    ]);
  });

  it("does not infer buyer IP headers for proxy requests", async () => {
    await handleShopifyRoutes({
      request: new Request("https://my-app.com/api/mcp", {
        method: "POST",
        body: "{}",
        headers: { "oxygen-buyer-ip": "1.2.3.4" },
      }),
    });

    const [, init] = mockFetch.mock.calls[0];
    const headers = new Headers(init.headers);
    expect(headers.get("x-forwarded-for")).toBeNull();
  });

  it("does not handle cart routes without registered cart handlers", async () => {
    const request = new Request("https://my-app.com/api/cart", {
      headers: { cookie: "cart=123" },
    });

    const result = await handleShopifyRoutes({ request });

    expect(result).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("uses the provided private client for registered cart handlers", async () => {
    const request = new Request("https://my-app.com/api/cart", {
      headers: { cookie: "cart=123", "oxygen-buyer-ip": "10.0.0.2" },
    });
    const requestContext = createShopifyRequestContext({
      request,
      i18n: DEFAULT_I18N,
      buyerIp: "10.0.0.2",
    });
    const storefrontClient = createStorefrontClient({
      type: "private",
      requestContext,
      config: {
        storeDomain: defaultConfig.storeDomain,
        privateStorefrontToken: "test-private-token",
      },
    });

    await handleShopifyRoutes({
      request,
      storefrontClient,
      handlers: [createCartServerHandlers()],
    });

    const [, init] = mockFetch.mock.calls[0];
    const headers = new Headers(init.headers);
    expect(headers.get("Shopify-Storefront-Private-Token")).toBe("test-private-token");
    expect(headers.get("Shopify-Storefront-Buyer-IP")).toBe("10.0.0.2");
    expect(headers.get("X-Shopify-Storefront-Access-Token")).toBeNull();
  });

  it("uses the provided public client for registered cart handlers", async () => {
    const request = new Request("https://my-app.com/api/cart", {
      headers: { cookie: "cart=123" },
    });
    const requestContext = createShopifyRequestContext({ request, i18n: DEFAULT_I18N });
    const storefrontClient = createStorefrontClient({
      type: "public",
      requestContext,
      config: {
        storeDomain: defaultConfig.storeDomain,
        publicStorefrontToken: "test-public-token",
      },
    });

    await handleShopifyRoutes({
      request,
      storefrontClient,
      handlers: [createCartServerHandlers()],
    });

    const [, init] = mockFetch.mock.calls[0];
    const headers = new Headers(init.headers);
    expect(headers.get("X-Shopify-Storefront-Access-Token")).toBe("test-public-token");
    expect(headers.get("Shopify-Storefront-Private-Token")).toBeNull();
    expect(headers.get("Shopify-Storefront-Buyer-IP")).toBeNull();
  });

  it("runs cart handlers without a session manager", async () => {
    const request = new Request("https://my-app.com/api/cart");
    const storefrontClient = createPrivateStorefrontClient(request);

    const result = await handleShopifyRoutesImpl({
      request,
      requestContext: storefrontClient.requestContext,
      storefrontClient,
      handlers: [createCartServerHandlers()],
    });

    assert(result, "expected the cart handler to respond");
    expect(result.status).toBe(200);
    await expect(result.json()).resolves.toEqual({ cart: null });
  });

  it("never passes an undefined session manager to handlers that declare it optional", async () => {
    const request = new Request("https://my-app.com/optional-session");
    const storefrontClient = createPrivateStorefrontClient(request);
    const handler = createShopifyRouteHandler(
      "/optional-session",
      "GET",
      async ({ sessionManager }: Partial<ShopifyRouteHandlerContext>) => ({
        type: "json" as const,
        data: { origin: (await sessionManager?.getSessionOrigin()) ?? "anonymous" },
      }),
    );

    await expect(
      // @ts-expect-error the types require sessionManager when the context declares it
      handleShopifyRoutesImpl({
        request,
        requestContext: storefrontClient.requestContext,
        storefrontClient,
        handlers: [{ handler }],
      }),
    ).rejects.toThrow(/\/optional-session.*sessionManager/);
  });

  it("throws when the request context differs from the storefront client's context", () => {
    const request = new Request("https://my-app.com/custom");
    const storefrontClient = createPrivateStorefrontClient(request);
    const requestContext = createShopifyRequestContext({ request, i18n: DEFAULT_I18N });

    expect(() => handleShopifyRoutes({ request, requestContext, storefrontClient })).toThrow(
      "same requestContext",
    );
  });

  it("maps registered handler error results to 400 JSON responses", async () => {
    const request = new Request("https://my-app.com/custom");
    const handler = createShopifyRouteHandler("/custom", "GET", async () => ({
      type: "error" as const,
      error: { code: "invalid_custom_request", message: "Invalid custom request" },
    }));

    const result = await handleShopifyRoutes({ request, handlers: [{ custom: handler }] });

    expect(result?.status).toBe(400);
    await expect(result?.json()).resolves.toEqual({
      error: { code: "invalid_custom_request", message: "Invalid custom request" },
    });
  });

  it("matches registered handlers under the request's locale path prefix", async () => {
    const i18n = {
      defaultLocale: { country: "US", language: "EN" },
      routing: { type: "pathname", locales: [{ country: "CA", language: "FR" }] },
    } as const;
    const request = new Request("https://my-app.com/fr-ca/custom");
    const storefrontClient = createStorefrontClient({
      type: "private",
      requestContext: createShopifyRequestContext({ request, i18n, buyerIp: DEFAULT_BUYER_IP }),
      config: { storeDomain: defaultConfig.storeDomain, privateStorefrontToken: "test-token" },
    });
    const handler = createShopifyRouteHandler("/custom", "GET", async (handlerContext) => ({
      type: "json" as const,
      data: { locale: handlerContext.requestContext.locale },
    }));

    const result = await handleShopifyRoutes({
      request,
      storefrontClient,
      handlers: [{ custom: handler }],
    });

    expect(result?.status).toBe(200);
    await expect(result?.json()).resolves.toEqual({
      locale: { country: "CA", language: "FR", pathPrefix: "/fr-ca" },
    });
  });

  it("does not match registered handlers under a prefix the request does not carry", async () => {
    const i18n = {
      defaultLocale: { country: "US", language: "EN" },
      routing: { type: "pathname", locales: [{ country: "CA", language: "FR" }] },
    } as const;
    const request = new Request("https://my-app.com/custom");
    const storefrontClient = createStorefrontClient({
      type: "private",
      requestContext: createShopifyRequestContext({ request, i18n, buyerIp: DEFAULT_BUYER_IP }),
      config: { storeDomain: defaultConfig.storeDomain, privateStorefrontToken: "test-token" },
    });
    const handler = createShopifyRouteHandler("/fr-ca/custom", "GET", async () => ({
      type: "json" as const,
      data: { ok: true },
    }));

    const result = handleShopifyRoutes({
      request,
      storefrontClient,
      handlers: [{ custom: handler }],
    });

    expect(result).toBeNull();
  });

  it("applies request-context response headers to registered route responses", async () => {
    const request = new Request("https://my-app.com/custom");
    const storefrontClient = createPrivateStorefrontClient(request);
    const requestContext = storefrontClient.requestContext;
    const handler = createShopifyRouteHandler("/custom", "GET", async (handlerContext) => {
      handlerContext.requestContext.markResponseAsPersonalized("test-private-route");
      return {
        type: "json" as const,
        data: { ok: true },
        headers: {
          "cache-control": "public, s-maxage=600",
          "cdn-cache-control": "public, s-maxage=600",
          "oxygen-cache-control": "public, max-age=3600",
        },
      };
    });

    const result = await handleShopifyRoutes({
      request,
      requestContext,
      storefrontClient,
      handlers: [{ custom: handler }],
    });

    expect(result?.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0, must-revalidate",
    );
    expect(result?.headers.get("cdn-cache-control")).toBeNull();
    expect(result?.headers.get("oxygen-cache-control")).toBeNull();
  });

  it("maps registered handler relative redirects to absolute same-origin Location headers", async () => {
    const request = new Request("https://my-app.com/custom");
    const handler = createShopifyRouteHandler("/custom", "GET", async () => ({
      type: "redirect" as const,
      location: "/account?login=failed",
    }));

    const result = await handleShopifyRoutes({ request, handlers: [{ custom: handler }] });

    expect(result?.status).toBe(303);
    expect(result?.headers.get("location")).toBe("https://my-app.com/account?login=failed");
  });

  it("throws for invalid registered handler redirect statuses", async () => {
    const request = new Request("https://my-app.com/custom");
    const handler = createShopifyRouteHandler("/custom", "GET", async () => ({
      type: "redirect" as const,
      status: 304 as never,
      location: "/account?login=failed",
    }));

    await expect(handleShopifyRoutes({ request, handlers: [{ custom: handler }] })).rejects.toThrow(
      "Invalid Shopify route redirect status 304",
    );
  });

  it("preserves registered handler absolute redirect Location headers", async () => {
    const request = new Request("https://my-app.com/custom");
    const handler = createShopifyRouteHandler("/custom", "GET", async () => ({
      type: "redirect" as const,
      location: "https://shopify.com/authentication/123/oauth/authorize",
    }));

    const result = await handleShopifyRoutes({ request, handlers: [{ custom: handler }] });

    expect(result?.status).toBe(303);
    expect(result?.headers.get("location")).toBe(
      "https://shopify.com/authentication/123/oauth/authorize",
    );
  });

  it("lets registered handler exceptions throw", async () => {
    const request = new Request("https://my-app.com/custom");
    const handler = createShopifyRouteHandler("/custom", "GET", async () => {
      throw new Error("Custom transport failure");
    });

    await expect(handleShopifyRoutes({ request, handlers: [{ custom: handler }] })).rejects.toThrow(
      "Custom transport failure",
    );
  });

  describe("Storefront API rate limits in registered handlers", () => {
    afterEach(() => {
      configureLogging({});
    });

    it("preserves default rejected Storefront API 429 errors", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      const error = new StorefrontApiError("throttled", { status: 429, retryAfter: "9" });
      const request = new Request("https://my-app.com/custom");
      const handler = createShopifyRouteHandler("/custom", "GET", async () => {
        throw error;
      });

      const result = handleShopifyRoutes({ request, handlers: [{ custom: handler }] });
      expect(result).toBeInstanceOf(Promise);
      await expect(result).rejects.toBe(error);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it.each([
      new StorefrontApiError("throttled", { status: 429 }),
      new Error("handler setup failed"),
    ])("rejects default synchronous throws without mapping them: %s", async (error) => {
      const logger = createTestLogger();
      configureLogging({ logger });
      const request = new Request("https://my-app.com/custom");
      const handler = createShopifyRouteHandler("/custom", "GET", () => {
        throw error;
      });

      const result = handleShopifyRoutes({ request, handlers: [{ custom: handler }] });

      expect(result).toBeInstanceOf(Promise);
      await expect(result).rejects.toBe(error);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("returns a 429 rate_limited response and logs the error once when enabled", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      const error = new StorefrontApiError("SFAPI responded with 429: <html>upstream page</html>", {
        status: 429,
        retryAfter: "9",
        requestId: "req-429",
      });
      const request = new Request("https://my-app.com/custom");
      const handler = createShopifyRouteHandler("/custom", "GET", async () => {
        throw error;
      });

      const result = await handleShopifyRoutes({
        request,
        handlers: [{ custom: handler }],
        rateLimitHandling: "response",
      });

      assert(result, "expected a response");
      expect(result.status).toBe(429);
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.get("content-type")).toBe("application/json");
      expect(result.headers.get("retry-after")).toBe("9");
      expect(result.headers.get("x-request-id")).toBeNull();
      const body = await result.text();
      expect(JSON.parse(body)).toEqual({
        error: {
          code: "rate_limited",
          message: "The request was rate limited. Please try again later.",
        },
      });
      expect(body).not.toContain("upstream");
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith("storefront api rate limited the route handler", {
        scope: "shopify-routes",
        error,
      });
    });

    it("maps a Storefront API 429 that a handler throws before it returns a promise", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      const error = new StorefrontApiError("throttled", { status: 429, retryAfter: "9" });
      const request = new Request("https://my-app.com/custom");
      const handler = createShopifyRouteHandler("/custom", "GET", () => {
        throw error;
      });

      const result = await handleShopifyRoutes({
        request,
        handlers: [{ custom: handler }],
        rateLimitHandling: "response",
      });

      assert(result, "expected a response");
      expect(result.status).toBe(429);
      expect(result.headers.get("retry-after")).toBe("9");
      await expect(result.json()).resolves.toMatchObject({ error: { code: "rate_limited" } });
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith("storefront api rate limited the route handler", {
        scope: "shopify-routes",
        error,
      });
    });

    it.each([
      new Error("handler setup failed"),
      new StorefrontApiError("SFAPI responded with 503", { status: 503 }),
      Object.assign(new Error("application rate limit"), { status: 429, retryAfter: "9" }),
    ])("rejects non-matching synchronous errors when enabled: %s", async (error) => {
      const logger = createTestLogger();
      configureLogging({ logger });
      const request = new Request("https://my-app.com/custom");
      const handler = createShopifyRouteHandler("/custom", "GET", () => {
        throw error;
      });

      const result = handleShopifyRoutes({
        request,
        handlers: [{ custom: handler }],
        rateLimitHandling: "response",
      });

      expect(result).toBeInstanceOf(Promise);
      await expect(result).rejects.toBe(error);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it.each([
      [undefined, 401],
      [undefined, 403],
      [undefined, 503],
      ["response", 401],
      ["response", 403],
      ["response", 503],
    ] as const)(
      "lets rateLimitHandling=%s Storefront API %i errors reject",
      async (rateLimitHandling, status) => {
        const logger = createTestLogger();
        configureLogging({ logger });
        const error = new StorefrontApiError(`SFAPI responded with ${status}`, {
          status,
          retryAfter: "9",
        });
        const request = new Request("https://my-app.com/custom");
        const handler = createShopifyRouteHandler("/custom", "GET", async () => {
          throw error;
        });

        await expect(
          handleShopifyRoutes({ request, handlers: [{ custom: handler }], rateLimitHandling }),
        ).rejects.toBe(error);
        expect(logger.error).not.toHaveBeenCalled();
      },
    );
  });

  it("sends an error result with format text as a plain-text response", async () => {
    const request = new Request("https://my-app.com/custom", { method: "POST" });
    const handler = createShopifyRouteHandler("/custom", "POST", async () => ({
      type: "error",
      error: { code: "unavailable", message: "Please try again later." },
      status: 503,
      headers: { "content-type": "application/json", "x-custom": "1" },
      format: "text",
    }));

    const result = await handleShopifyRoutes({ request, handlers: [{ custom: handler }] });

    assert(result, "expected a response");
    expect(result.status).toBe(503);
    expect(result.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(result.headers.get("x-custom")).toBe("1");
    await expect(result.text()).resolves.toBe("Please try again later.");
  });

  it("uses the provided private client for checkout redirects", async () => {
    const request = new Request("https://my-app.com/checkout", {
      headers: {
        cookie: "cart=123",
        "oxygen-buyer-ip": "10.0.0.2",
      },
    });
    const requestContext = createShopifyRequestContext({
      request,
      i18n: DEFAULT_I18N,
      buyerIp: "10.0.0.2",
    });
    const storefrontClient = createStorefrontClient({
      type: "private",
      requestContext,
      config: {
        storeDomain: defaultConfig.storeDomain,
        privateStorefrontToken: "test-private-token",
      },
    });

    const result = await handleShopifyRoutes({ request, storefrontClient });

    const [, init] = mockFetch.mock.calls[0];
    const headers = new Headers(init.headers);
    expect(headers.get("Shopify-Storefront-Private-Token")).toBe("test-private-token");
    expect(headers.get("Shopify-Storefront-Buyer-IP")).toBe("10.0.0.2");
    expect(headers.get("X-Shopify-Storefront-Access-Token")).toBeNull();
    // The private cache policy must survive `safeApplyResponseHeaders()`.
    expect(result?.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0, must-revalidate",
    );
  });

  it.each([
    ["GET", "/account/login"],
    ["POST", "/account/logout"],
  ])("leaves unregistered %s %s to the app router", async (method, path) => {
    const result = await handleShopifyRoutes({
      request: new Request(`https://my-app.com${path}`, { method }),
    });

    expect(result).toBeNull();
  });

  it("forwards buy permalinks to the configured store domain", async () => {
    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/buy/123:1"),
    });

    expect(result?.status).toBe(303);
    expect(result?.headers.get("location")).toBe("https://test-store.myshopify.com/buy/123:1");
  });

  it("handles variant id product redirects before registered handlers", async () => {
    mockFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            node: {
              selectedOptions: [{ name: "Color", value: "Red" }],
              product: { handle: "snowboard" },
            },
          },
        }),
        { status: 200 },
      ),
    );

    const result = await handleShopifyRoutes({
      request: new Request("https://my-app.com/products/snowboard?variant=42"),
      routeTemplates: {},
      handlers: [createCartServerHandlers()],
    });

    assert(result, "expected a redirect response");
    expect(result.status).toBe(302);
    expect(result.headers.get("location")).toBe("https://my-app.com/products/snowboard?Color=Red");
  });

  it("returns null synchronously for non-matching URLs", () => {
    const result = handleShopifyRoutes({
      request: new Request("https://my-app.com/products"),
    });

    expect(result).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
