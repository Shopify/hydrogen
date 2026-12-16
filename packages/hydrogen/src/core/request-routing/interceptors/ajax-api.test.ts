import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import {
  CONSENT_MANAGEMENT_HEADER,
  SHOPIFY_STOREFRONT_ORIGIN_HEADER,
  STOREFRONT_ACCESS_TOKEN_HEADER,
  STOREFRONT_BUYER_IP_HEADER,
  STOREFRONT_ID_HEADER,
  STOREFRONT_PRIVATE_TOKEN_HEADER,
  STOREFRONT_URL_HEADER,
} from "../../headers";
import { configureLogging } from "../../logging";
import { createShopifyRequestContext } from "../../request-context";
import { assert, createTestLogger } from "../../test-utils";
import { handleAjaxApi as handleAjaxApiImpl, rewriteShopifyJsPathname } from "./ajax-api";

const STORE_URL = "https://test-store.myshopify.com";

function handleAjaxApi(request: Request, storeUrl = STORE_URL) {
  const requestContext = createShopifyRequestContext({
    request,
    i18n: { defaultLocale: { country: "US", language: "EN" } },
  });

  return handleAjaxApiImpl(new URL(request.url), {
    request,
    requestContext,
    sessionManager: {
      getSessionOrigin: () => new URL(request.url).origin,
      getSessionItem: () => undefined,
      setSessionItem: () => undefined,
      removeSessionItem: () => undefined,
    },
    storefrontClient: {
      type: "public",
      locale: { country: "US", language: "EN", pathPrefix: "" },
      i18n: { country: "US", language: "EN", pathPrefix: "" },
      storeUrl,
      apiUrl: `${storeUrl}/api/2026-04/graphql.json`,
      requestContext,
      graphql: vi.fn(),
    },
  });
}

describe("rewriteShopifyJsPathname", () => {
  it.each([
    ["/cart.js", "/cart.json"],
    ["/en-ca/cart/add.JS", "/en-ca/cart/add.json"],
    ["/products/snowboard.js", "/products/snowboard.json"],
    ["/cart.json", "/cart.json"],
    ["/cart/add", "/cart/add"],
    ["/cart.js/extra", "/cart.js/extra"],
  ])("rewrites %s to %s", (pathname, expected) => {
    expect(rewriteShopifyJsPathname(pathname)).toBe(expected);
  });
});

describe("handleAjaxApi", () => {
  let mockFetch: Mock;

  beforeEach(() => {
    mockFetch = vi.fn().mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    configureLogging({});
    vi.unstubAllGlobals();
  });

  it.each([
    "/cart",
    "/cart/",
    "/cart/123:1",
    "/cart/unknown.js",
    "/products/snowboard.js",
    "/en-us-extra/cart.js",
  ])("returns null synchronously for non-matching path %s", (pathname) => {
    expect(handleAjaxApi(new Request(`https://my-app.com${pathname}`))).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["/cart.js", "/cart.json"],
    ["/cart.json", "/cart.json"],
    ["/cart/add", "/cart/add"],
    ["/cart/add.js", "/cart/add.json"],
    ["/cart/update.json", "/cart/update.json"],
    ["/cart/change.js", "/cart/change.json"],
    ["/cart/clear.js", "/cart/clear.json"],
    ["/fr/cart.js", "/fr/cart.json"],
    ["/fr-ca/cart/add.js", "/fr-ca/cart/add.json"],
  ])("proxies %s to %s with manual redirects", async (pathname, upstreamPathname) => {
    const response = await handleAjaxApi(new Request(`https://my-app.com${pathname}?locale=en`));

    assert(response, "expected a proxy response");
    const call = mockFetch.mock.calls[0];
    assert(call, "expected fetch to be called");
    const [url, init] = call;
    expect(url.href).toBe(`${STORE_URL}${upstreamPathname}?locale=en`);
    expect(init.redirect).toBe("manual");
  });

  it("forwards the request method and body for cart mutations", async () => {
    const body = JSON.stringify({ items: [{ id: 123, quantity: 1 }] });
    await handleAjaxApi(
      new Request("https://my-app.com/cart/add.js", {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
      }),
    );

    const call = mockFetch.mock.calls[0];
    assert(call, "expected fetch to be called");
    const [, init] = call;
    expect(init.method).toBe("POST");
    expect(await new Response(init.body).text()).toBe(body);
  });

  it("forwards allowlisted request headers and applies request-context headers", async () => {
    const body = JSON.stringify({ items: [{ id: 123, quantity: 1 }] });
    await handleAjaxApi(
      new Request("https://my-app.com/cart/add.js", {
        method: "POST",
        body,
        headers: {
          accept: "application/json",
          "accept-encoding": "gzip",
          "accept-language": "en-US",
          "content-length": String(body.length),
          "content-type": "application/json",
          cookie: "cart=abc123",
          origin: "https://my-app.com",
          referer: "https://my-app.com/products/snowboard",
          "sec-gpc": "1",
          [SHOPIFY_STOREFRONT_ORIGIN_HEADER]: "https://untrusted.example",
          "user-agent": "test-agent",
          "x-requested-with": "XMLHttpRequest",
        },
      }),
    );

    const call = mockFetch.mock.calls[0];
    assert(call, "expected fetch to be called");
    const headers = new Headers(call[1].headers);
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("accept-encoding")).toBe("gzip");
    expect(headers.get("accept-language")).toBe("en-US");
    expect(headers.get("content-length")).toBe(String(body.length));
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("cookie")).toBe("cart=abc123");
    expect(headers.get("origin")).toBe("https://my-app.com");
    expect(headers.get("referer")).toBe("https://my-app.com/products/snowboard");
    expect(headers.get("sec-gpc")).toBe("1");
    expect(headers.get(SHOPIFY_STOREFRONT_ORIGIN_HEADER)).toBe("https://my-app.com");
    expect(headers.get("user-agent")).toBe("test-agent");
    expect(headers.get("x-requested-with")).toBe("XMLHttpRequest");
    expect(headers.get("custom-storefront-request-group-id")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it.each([
    ["GET", "/cart.json", undefined],
    ["POST", "/cart/add.js", JSON.stringify({ items: [{ id: 123, quantity: 1 }] })],
  ])("drops non-allowlisted headers on %s %s requests", async (method, pathname, body) => {
    const disallowedHeaders: Record<string, string> = {
      authorization: "Bearer secret-token",
      "cf-connecting-ip": "203.0.113.10",
      "cf-ipcountry": "US",
      [CONSENT_MANAGEMENT_HEADER]: "1",
      forwarded: "for=203.0.113.10;host=untrusted.example",
      host: "untrusted.example",
      "oxygen-buyer-ip": "203.0.113.10",
      "proxy-authorization": "Basic c2VjcmV0",
      "shopify-custom-control": "enabled",
      [STOREFRONT_BUYER_IP_HEADER]: "203.0.113.10",
      [STOREFRONT_ID_HEADER]: "999999",
      [STOREFRONT_PRIVATE_TOKEN_HEADER]: "private-secret",
      "true-client-ip": "203.0.113.10",
      "x-custom-secret": "should-not-be-forwarded",
      "x-forwarded-for": "203.0.113.10",
      "x-forwarded-host": "untrusted.example",
      "x-forwarded-proto": "https",
      "x-real-ip": "203.0.113.10",
      "x-shopify-client-ip": "203.0.113.10",
      "x-shopify-custom-control": "enabled",
      [STOREFRONT_ACCESS_TOKEN_HEADER]: "public-secret",
      [STOREFRONT_URL_HEADER]: "https://untrusted.example/cart.json",
    };

    await handleAjaxApi(
      new Request(`https://my-app.com${pathname}`, {
        method,
        ...(body !== undefined && { body }),
        headers: {
          accept: "application/json",
          cookie: "cart=abc123",
          "x-requested-with": "XMLHttpRequest",
          ...disallowedHeaders,
        },
      }),
    );

    const call = mockFetch.mock.calls[0];
    assert(call, "expected fetch to be called");
    const forwardedHeaders = new Headers(call[1].headers);

    for (const headerName of Object.keys(disallowedHeaders)) {
      expect(forwardedHeaders.get(headerName), `expected ${headerName} to be dropped`).toBeNull();
    }

    const expectedHeaderNames = [
      "accept",
      ...(body !== undefined ? ["content-type"] : []),
      "cookie",
      "custom-storefront-request-group-id",
      "sec-shopify-storefront-origin",
      "x-hydrogen-version",
      "x-requested-with",
      "x-sdk-variant",
      "x-sdk-variant-source",
      "x-sdk-version",
    ].toSorted();

    expect([...forwardedHeaders.keys()].toSorted()).toEqual(expectedHeaderNames);
  });

  it("consumes upstream cookies and strips encoding, length, and timing headers", async () => {
    const upstreamHeaders = new Headers({
      "content-encoding": "br",
      "content-length": "42",
      "content-type": "application/json",
      "server-timing": '_y;desc="unique"',
    });
    upstreamHeaders.append("set-cookie", "cart=updated; Path=/; Secure");
    mockFetch.mockResolvedValueOnce(new Response('{"item_count":1}', { headers: upstreamHeaders }));

    const response = await handleAjaxApi(new Request("https://my-app.com/cart.json"));

    assert(response, "expected a proxy response");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("server-timing")).toBeNull();
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ item_count: 1 });
  });

  it("returns 502 and logs upstream fetch failures", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    const error = new Error("Connection refused");
    mockFetch.mockRejectedValueOnce(error);

    const response = await handleAjaxApi(new Request("https://my-app.com/cart.json"));

    assert(response, "expected an error response");
    expect(response.status).toBe(502);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Connection refused" });
    expect(logger.error).toHaveBeenCalledWith("request failed", {
      scope: "ajax-api",
      error,
    });
  });
});
