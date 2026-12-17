import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createStorefrontClient } from "../../client/client";
import { createShopifyRequestContext } from "../request-context";
import { handleShopifyRoutes } from "../request-routing/handle-shopify-routes";
import { createShopifyRouteHandler } from "../request-routing/registered-routes";
import type { HydrogenRoutesOptions } from "../request-routing/route-types";
import { assert } from "../test-utils";
import { createAppProxyServerHandlers } from "./server-handlers";

const STORE_URL = "https://test-store.myshopify.com";
const APP_ORIGIN = "https://headless.example";
const DEFAULT_I18N = { defaultLocale: { country: "US", language: "EN" } } as const;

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

function handle(request: Request, handlers: HydrogenRoutesOptions["handlers"] = []) {
  const storefrontClient = createStorefrontClient({
    type: "public",
    requestContext: createShopifyRequestContext({
      request,
      i18n: DEFAULT_I18N,
    }),
    config: { storeDomain: STORE_URL },
  });
  return handleShopifyRoutes({
    request,
    requestContext: storefrontClient.requestContext,
    sessionManager: createTestSessionManager(request),
    storefrontClient,
    handlers,
  });
}

function fetchCall(mockFetch: ReturnType<typeof vi.fn>) {
  const call = mockFetch.mock.calls[0];
  assert(call, "expected fetch to be called");
  return { url: call[0] as URL, init: call[1] as RequestInit };
}

describe("createAppProxyServerHandlers", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exposes one wildcard, any-method handler per prefix", () => {
    const handlers = createAppProxyServerHandlers();

    expect(Object.keys(handlers)).toEqual(["apps", "a", "community", "tools"]);
    assert(handlers.a, "expected a handler for /a");
    expect(handlers.a.pathname).toBe("/a/*");
    expect(handlers.a.method).toBe("*");

    const narrowed = createAppProxyServerHandlers({ prefixes: ["a"] });
    expect(Object.keys(narrowed)).toEqual(["a"]);

    const empty = createAppProxyServerHandlers({ prefixes: [] });
    expect(Object.keys(empty)).toEqual([]);
  });

  it("rejects unknown prefixes at creation", () => {
    expect(() => createAppProxyServerHandlers({ prefixes: ["widgets" as never] })).toThrow(
      'createAppProxyServerHandlers: "widgets" is not a Shopify app proxy prefix',
    );
  });

  it("does nothing when the group is not registered", () => {
    expect(handle(new Request(`${APP_ORIGIN}/a/downloads/-/grant/token`))).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("runs without a session manager", async () => {
    mockFetch.mockResolvedValueOnce(new Response("ok"));
    const request = new Request(`${APP_ORIGIN}/a/downloads/-/grant/token`);
    const storefrontClient = createStorefrontClient({
      type: "public",
      requestContext: createShopifyRequestContext({ request, i18n: DEFAULT_I18N }),
      config: { storeDomain: STORE_URL },
    });

    const result = await handleShopifyRoutes({
      request,
      requestContext: storefrontClient.requestContext,
      storefrontClient,
      handlers: [createAppProxyServerHandlers({ prefixes: ["a"] })],
    });

    assert(result, "expected a proxied response");
    expect(result.status).toBe(200);
    await expect(result.text()).resolves.toBe("ok");
  });

  it("proxies every Shopify app proxy prefix with _fd=0 and passes the response through", async () => {
    const handlers = [createAppProxyServerHandlers()];

    for (const prefix of ["apps", "a", "community", "tools"]) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(
        new Response('<div id="digital-downloads-proxy"></div>', {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-disposition": 'inline; filename="guide.pdf"',
            "x-app-header": "kept",
          },
        }),
      );

      const result = await handle(
        new Request(`${APP_ORIGIN}/${prefix}/downloads/-/grant/token?download=guide.pdf`, {
          headers: {
            "user-agent": "Mozilla/5.0",
            accept: "text/html",
            "sec-fetch-dest": "document",
            host: "headless.example",
            "x-forwarded-for": "1.2.3.4",
          },
        }),
        handlers,
      );

      assert(result, `expected a response for /${prefix}`);
      const { url, init } = fetchCall(mockFetch);
      expect(url.href).toBe(
        `${STORE_URL}/${prefix}/downloads/-/grant/token?download=guide.pdf&_fd=0`,
      );
      expect(init.redirect).toBe("manual");
      const headers = new Headers(init.headers);
      expect(headers.get("user-agent")).toBe("Mozilla/5.0");
      expect(headers.get("accept")).toBe("text/html");
      expect(headers.get("sec-fetch-dest")).toBe("document");
      expect(headers.get("host")).toBeNull();
      expect(headers.get("x-forwarded-for")).toBeNull();
      expect(result.status).toBe(200);
      expect(result.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(result.headers.get("content-disposition")).toBe('inline; filename="guide.pdf"');
      expect(result.headers.get("x-app-header")).toBe("kept");
      expect(result.headers.get("powered-by")).toBe("Shopify, Hydrogen");
      await expect(result.text()).resolves.toBe('<div id="digital-downloads-proxy"></div>');
    }
  });

  it("proxies the bare prefix path and every HTTP method", async () => {
    mockFetch.mockImplementation(() => Promise.resolve(new Response("ok")));
    const handlers = [createAppProxyServerHandlers({ prefixes: ["a"] })];

    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      mockFetch.mockClear();
      const result = await handle(new Request(`${APP_ORIGIN}/a`, { method }), handlers);
      expect(result?.status, method).toBe(200);
      expect(mockFetch).toHaveBeenCalledExactlyOnceWith(
        new URL(`${STORE_URL}/a?_fd=0`),
        expect.objectContaining({ method }),
      );
    }
  });

  it("keeps the UCP body deadline while allowing app downloads to stream past it", async () => {
    vi.useFakeTimers();
    // Native AbortSignal.timeout uses a different clock from Vitest's timers.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
      return controller.signal;
    });

    try {
      mockFetch.mockImplementation((url: URL, { signal }: RequestInit) => {
        const download = url.pathname === "/a/download";
        const body = new ReadableStream({
          start(controller) {
            signal?.addEventListener("abort", () => controller.error(signal.reason));
            if (download) {
              controller.enqueue(new TextEncoder().encode("first"));
              setTimeout(() => {
                if (signal?.aborted) return;
                controller.enqueue(new TextEncoder().encode("-rest"));
                controller.close();
              }, 60_000);
            }
          },
        });
        return Promise.resolve(
          new Response(body, {
            status: download ? 206 : 200,
            headers: { "content-type": download ? "application/octet-stream" : "application/json" },
          }),
        );
      });
      const profile = await handle(new Request(`${APP_ORIGIN}/.well-known/ucp`));
      const download = await handle(new Request(`${APP_ORIGIN}/a/download`), [
        createAppProxyServerHandlers(),
      ]);
      assert(profile, "expected a UCP profile response");
      assert(download, "expected an app download response");
      expect(profile.status).toBe(200);
      expect(download.status).toBe(206);
      const profileSignal = fetchCall(mockFetch).init.signal;
      vi.advanceTimersByTime(4_999);
      expect(profileSignal?.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(profileSignal?.aborted).toBe(true);
      await expect(profile.text()).rejects.toMatchObject({ name: "TimeoutError" });
      vi.advanceTimersByTime(55_000);
      await expect(download.text()).resolves.toBe("first-rest");
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not proxy paths outside the prefixes, or prefix look-alikes", () => {
    const handlers = [createAppProxyServerHandlers()];

    for (const pathname of ["/apple", "/about", "/a-b", "/products/a", "/tooling"]) {
      expect(handle(new Request(`${APP_ORIGIN}${pathname}`), handlers), pathname).toBeNull();
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("limits proxying to the configured prefixes", async () => {
    mockFetch.mockResolvedValueOnce(new Response("ok"));
    const handlers = [createAppProxyServerHandlers({ prefixes: ["a"] })];

    expect(handle(new Request(`${APP_ORIGIN}/apps/reviews`), handlers)).toBeNull();
    const result = await handle(new Request(`${APP_ORIGIN}/a/reviews`), handlers);

    assert(result, "expected a proxied response");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("translates storefront locales to Shopify language prefixes upstream and restores them on redirects", async () => {
    const i18n = {
      defaultLocale: { country: "US", language: "EN" },
      routing: {
        type: "pathname",
        locales: [
          { country: "FR", language: "FR", pathSegment: "fr" },
          { country: "CA", language: "FR", pathSegment: "canada-french" },
          { country: "BE", language: "FR" },
          { country: "BR", language: "PT_BR", pathSegment: "br" },
          { country: "GB", language: "EN" },
          { country: "ES", language: "ES", pathSegment: "spain" },
          { country: "CN", language: "ZH_CN", pathSegment: "china" },
        ],
      },
    } as const;

    const handleLocalized = (
      request: Request,
      options?: Parameters<typeof createAppProxyServerHandlers>[0],
    ) => {
      const storefrontClient = createStorefrontClient({
        type: "public",
        requestContext: createShopifyRequestContext({ request, i18n }),
        config: { storeDomain: STORE_URL },
      });
      return handleShopifyRoutes({
        request,
        requestContext: storefrontClient.requestContext,
        storefrontClient,
        handlers: [createAppProxyServerHandlers(options)],
      });
    };

    // Valid Shopify language prefix (`/fr`) is preserved upstream.
    mockFetch.mockResolvedValueOnce(
      new Response(null, {
        status: 303,
        headers: { location: "/fr/apps/reviews/done?_fd=0&page=2" },
      }),
    );
    const frenchResult = await handleLocalized(new Request(`${APP_ORIGIN}/fr/apps/reviews`));
    assert(frenchResult, "expected a proxied response for /fr");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/fr/apps/reviews?_fd=0`);
    expect(frenchResult.headers.get("location")).toBe(`${APP_ORIGIN}/fr/apps/reviews/done?page=2`);

    // Custom storefront path segment (`/canada-french`) translates to `/fr` upstream and maps
    // same-language, unprefixed, explicit alternate-language (`/es` -> `/spain`, `/zh-hans` ->
    // `/china`), and already storefront-prefixed (`/spain`) redirects cleanly.
    for (const [upstreamLocation, expectedLocation] of [
      [
        "/fr/a/downloads/-/grant/token/done?_fd=0&page=2",
        `${APP_ORIGIN}/canada-french/a/downloads/-/grant/token/done?page=2`,
      ],
      [
        "/a/downloads/-/grant/token/done?_fd=0&page=2",
        `${APP_ORIGIN}/canada-french/a/downloads/-/grant/token/done?page=2`,
      ],
      ["/fr", `${APP_ORIGIN}/canada-french`],
      ["/es/a/downloads/other", `${APP_ORIGIN}/spain/a/downloads/other`],
      ["/es", `${APP_ORIGIN}/spain`],
      ["/spain/a/downloads/other", `${APP_ORIGIN}/spain/a/downloads/other`],
      ["/zh-hans/a/downloads/other", `${APP_ORIGIN}/china/a/downloads/other`],
    ] as const) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(
        new Response(null, { status: 303, headers: { location: upstreamLocation } }),
      );
      const result = await handleLocalized(
        new Request(`${APP_ORIGIN}/canada-french/a/downloads/-/grant/token`),
        { prefixes: ["a"] },
      );
      assert(result, `expected a proxied response for redirect ${upstreamLocation}`);
      expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/fr/a/downloads/-/grant/token?_fd=0`);
      expect(result.headers.get("location"), upstreamLocation).toBe(expectedLocation);
    }

    // Relative redirects resolve against the translated upstream path and restore the storefront prefix.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 303, headers: { location: "thanks" } }),
    );
    const relativeResult = await handleLocalized(
      new Request(`${APP_ORIGIN}/canada-french/apps/reviews/submit`),
    );
    assert(relativeResult, "expected a relative redirect response");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/fr/apps/reviews/submit?_fd=0`);
    expect(relativeResult.headers.get("location")).toBe(
      `${APP_ORIGIN}/canada-french/apps/reviews/thanks`,
    );

    // Default derived segment (`/fr-be`) translates to `/fr` upstream and restores `/fr-be`.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/fr/apps/reviews/done" } }),
    );
    const derivedResult = await handleLocalized(new Request(`${APP_ORIGIN}/fr-be/apps/reviews`));
    assert(derivedResult, "expected a proxied response for /fr-be");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/fr/apps/reviews?_fd=0`);
    expect(derivedResult.headers.get("location")).toBe(`${APP_ORIGIN}/fr-be/apps/reviews/done`);

    // Regional Portuguese (`PT_BR` under custom `/br`) forwards Shopify's primary-host `/pt`
    // prefix (not `/pt-br`, which Shopify parses as a `br` market subfolder) and restores `/br`.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/pt/apps/reviews/done" } }),
    );
    const ptBrResult = await handleLocalized(new Request(`${APP_ORIGIN}/br/apps/reviews`));
    assert(ptBrResult, "expected a proxied response for /br");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/pt/apps/reviews?_fd=0`);
    expect(ptBrResult.headers.get("location")).toBe(`${APP_ORIGIN}/br/apps/reviews/done`);

    // Single Chinese regional locale (`ZH_CN` without `ZH_TW`) forwards `/zh` on the primary host
    // (not `/zh-cn` or `/zh-hans`) and restores `/china` on redirects.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/zh/apps/reviews/done" } }),
    );
    const zhSingleResult = await handleLocalized(new Request(`${APP_ORIGIN}/china/apps/reviews`));
    assert(zhSingleResult, "expected a proxied response for /china");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/zh/apps/reviews?_fd=0`);
    expect(zhSingleResult.headers.get("location")).toBe(`${APP_ORIGIN}/china/apps/reviews/done`);

    // Same language as defaultLocale (`/en-gb` on `EN` default) omits the upstream prefix so
    // Shopify does not 404 on its primary language, while restoring `/en-gb` on redirects.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/apps/reviews/done" } }),
    );
    const enGbResult = await handleLocalized(new Request(`${APP_ORIGIN}/en-gb/apps/reviews`));
    assert(enGbResult, "expected a proxied response for /en-gb");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/apps/reviews?_fd=0`);
    expect(enGbResult.headers.get("location")).toBe(`${APP_ORIGIN}/en-gb/apps/reviews/done`);

    // Domain-routed locales forward `/fr` upstream, strip `/fr` back off same-language redirects,
    // and translate explicit alternate-language redirects (`/es/...`) to the target hostname.
    const domainI18n = {
      defaultLocale: { country: "US", language: "EN" },
      routing: {
        type: "domain",
        locales: [
          { country: "US", language: "EN", hostname: "headless.example" },
          { country: "CA", language: "FR", hostname: "fr.headless.example" },
          { country: "ES", language: "ES", hostname: "es.headless.example" },
        ],
      },
    } as const;
    for (const [upstreamLocation, expectedLocation] of [
      ["/fr/apps/reviews/done?_fd=0", "https://fr.headless.example/apps/reviews/done"],
      ["/fr", "https://fr.headless.example/"],
      ["thanks", "https://fr.headless.example/apps/reviews/thanks"],
      ["/es/apps/reviews/other?_fd=0", "https://es.headless.example/apps/reviews/other"],
      ["/es", "https://es.headless.example/"],
    ] as const) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: upstreamLocation } }),
      );
      const domainRequest = new Request("https://fr.headless.example/apps/reviews/submit");
      const domainClient = createStorefrontClient({
        type: "public",
        requestContext: createShopifyRequestContext({ request: domainRequest, i18n: domainI18n }),
        config: { storeDomain: STORE_URL },
      });
      const domainResult = await handleShopifyRoutes({
        request: domainRequest,
        requestContext: domainClient.requestContext,
        storefrontClient: domainClient,
        handlers: [createAppProxyServerHandlers()],
      });
      assert(domainResult, `expected a proxied response for domain-routed ${upstreamLocation}`);
      expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/fr/apps/reviews/submit?_fd=0`);
      expect(domainResult.headers.get("location"), upstreamLocation).toBe(expectedLocation);
    }
  });

  it("uses storeDefaultLanguage when the storefront default differs from the upstream store", async () => {
    // French-default Hydrogen storefront backed by an English-default Shopify store.
    const frenchDefaultI18n = {
      defaultLocale: { country: "FR", language: "FR" },
      routing: {
        type: "pathname",
        locales: [
          { country: "US", language: "EN", pathSegment: "en-us" },
          { country: "ES", language: "ES", pathSegment: "spain" },
        ],
      },
    } as const;
    const handlers = [createAppProxyServerHandlers({ storeDefaultLanguage: "EN" })];

    const handleFrenchDefault = (request: Request) => {
      const storefrontClient = createStorefrontClient({
        type: "public",
        requestContext: createShopifyRequestContext({ request, i18n: frenchDefaultI18n }),
        config: { storeDomain: STORE_URL },
      });
      return handleShopifyRoutes({
        request,
        requestContext: storefrontClient.requestContext,
        storefrontClient,
        handlers,
      });
    };

    // Unprefixed Hydrogen French request forwards `/fr` upstream and keeps redirects unprefixed.
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/fr/apps/reviews/done?_fd=0" } }),
    );
    const frResult = await handleFrenchDefault(new Request(`${APP_ORIGIN}/apps/reviews`));
    assert(frResult, "expected a proxied response for unprefixed French");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/fr/apps/reviews?_fd=0`);
    expect(frResult.headers.get("location")).toBe(`${APP_ORIGIN}/apps/reviews/done`);

    // Prefixed Hydrogen English (`/en-us`) omits `/en` upstream so Shopify does not 404,
    // restores `/en-us` on unprefixed redirects, and maps `/fr/...` redirects back to root.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/apps/reviews/done?_fd=0" } }),
    );
    const enResult = await handleFrenchDefault(new Request(`${APP_ORIGIN}/en-us/apps/reviews`));
    assert(enResult, "expected a proxied response for /en-us");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/apps/reviews?_fd=0`);
    expect(enResult.headers.get("location")).toBe(`${APP_ORIGIN}/en-us/apps/reviews/done`);

    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/fr/apps/reviews/other" } }),
    );
    const toFrenchResult = await handleFrenchDefault(
      new Request(`${APP_ORIGIN}/en-us/apps/reviews`),
    );
    assert(toFrenchResult, "expected a proxied response for redirect to French default");
    expect(toFrenchResult.headers.get("location")).toBe(`${APP_ORIGIN}/apps/reviews/other`);

    expect(() => createAppProxyServerHandlers({ storeDefaultLanguage: "en" as never })).toThrow(
      /Unknown storeDefaultLanguage/,
    );
  });

  it("uses script prefixes for regional Chinese when both ZH_CN and ZH_TW are configured", async () => {
    const dualChineseI18n = {
      defaultLocale: { country: "US", language: "EN" },
      routing: {
        type: "pathname",
        locales: [
          { country: "CN", language: "ZH_CN", pathSegment: "china" },
          { country: "TW", language: "ZH_TW", pathSegment: "taiwan" },
        ],
      },
    } as const;

    const handleDualChinese = (request: Request) => {
      const storefrontClient = createStorefrontClient({
        type: "public",
        requestContext: createShopifyRequestContext({ request, i18n: dualChineseI18n }),
        config: { storeDomain: STORE_URL },
      });
      return handleShopifyRoutes({
        request,
        requestContext: storefrontClient.requestContext,
        storefrontClient,
        handlers: [createAppProxyServerHandlers()],
      });
    };

    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/zh-hant/apps/reviews/other" } }),
    );
    const cnResult = await handleDualChinese(new Request(`${APP_ORIGIN}/china/apps/reviews`));
    assert(cnResult, "expected a proxied response for /china");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/zh-hans/apps/reviews?_fd=0`);
    expect(cnResult.headers.get("location")).toBe(`${APP_ORIGIN}/taiwan/apps/reviews/other`);

    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/zh-hant/apps/reviews/done" } }),
    );
    const twResult = await handleDualChinese(new Request(`${APP_ORIGIN}/taiwan/apps/reviews`));
    assert(twResult, "expected a proxied response for /taiwan");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/zh-hant/apps/reviews?_fd=0`);
    expect(twResult.headers.get("location")).toBe(`${APP_ORIGIN}/taiwan/apps/reviews/done`);

    // When ZH_CN is the storefront default and ZH_TW is an alternate, both scripts are still
    // present, so ZH_CN stays unprefixed and ZH_TW uses `/zh-hant`.
    const zhDefaultI18n = {
      defaultLocale: { country: "CN", language: "ZH_CN" },
      routing: {
        type: "pathname",
        locales: [{ country: "TW", language: "ZH_TW", pathSegment: "taiwan" }],
      },
    } as const;
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/zh-hans/apps/reviews/other" } }),
    );
    const twRequest = new Request(`${APP_ORIGIN}/taiwan/apps/reviews`);
    const zhDefaultClient = createStorefrontClient({
      type: "public",
      requestContext: createShopifyRequestContext({ request: twRequest, i18n: zhDefaultI18n }),
      config: { storeDomain: STORE_URL },
    });
    const zhDefaultResult = await handleShopifyRoutes({
      request: twRequest,
      requestContext: zhDefaultClient.requestContext,
      storefrontClient: zhDefaultClient,
      handlers: [createAppProxyServerHandlers()],
    });
    assert(zhDefaultResult, "expected a proxied response when ZH_CN is default");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/zh-hant/apps/reviews?_fd=0`);
    expect(zhDefaultResult.headers.get("location")).toBe(`${APP_ORIGIN}/apps/reviews/other`);
  });

  it("supports per-locale upstream route prefix overrides via storeLocalePrefix", async () => {
    const i18n = {
      defaultLocale: { country: "US", language: "EN" },
      routing: {
        type: "pathname",
        locales: [
          { country: "CA", language: "EN", pathSegment: "en-ca" },
          { country: "CA", language: "FR", pathSegment: "canada-french" },
          { country: "FR", language: "FR", pathSegment: "fr" },
          { country: "BR", language: "PT_BR", pathSegment: "br" },
          { country: "CN", language: "ZH_CN", pathSegment: "china" },
          { country: "IT", language: "IT", pathSegment: "it" },
        ],
      },
    } as const;

    const handlers = [
      createAppProxyServerHandlers({
        storeLocalePrefix: ({ language, country }) => {
          // Non-primary host or active `br` market subfolder requires `/pt-br`.
          if (language === "PT_BR") return "PT-BR";
          // Market subfolders on the primary host, including the default language.
          if (country === "CA" && language === "EN") return "/en-ca";
          if (country === "CA" && language === "FR") return "/fr-ca";
          // Upstream store publishes both Chinese scripts even though Hydrogen lists only ZH_CN.
          if (language === "ZH_CN") return "/zh-hans";
          // Storefront-only locale unpublished on Shopify: forward unprefixed.
          if (language === "IT") return "";
          return undefined;
        },
      }),
    ];

    const handleWithOverrides = (request: Request) => {
      const storefrontClient = createStorefrontClient({
        type: "public",
        requestContext: createShopifyRequestContext({ request, i18n }),
        config: { storeDomain: STORE_URL },
      });
      return handleShopifyRoutes({
        request,
        requestContext: storefrontClient.requestContext,
        storefrontClient,
        handlers,
      });
    };

    // Non-primary host / market subfolder override for PT_BR normalizes `"PT-BR"` -> `"/pt-br"`.
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/pt-br/apps/reviews/done" } }),
    );
    const brResult = await handleWithOverrides(new Request(`${APP_ORIGIN}/br/apps/reviews`));
    assert(brResult, "expected a proxied response for /br override");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/pt-br/apps/reviews?_fd=0`);
    expect(brResult.headers.get("location")).toBe(`${APP_ORIGIN}/br/apps/reviews/done`);

    // Market subfolder on the default language (`EN/CA` -> `/en-ca`) is forwarded and preserved.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/fr-ca/apps/reviews/other" } }),
    );
    const enCaResult = await handleWithOverrides(new Request(`${APP_ORIGIN}/en-ca/apps/reviews`));
    assert(enCaResult, "expected a proxied response for /en-ca override");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/en-ca/apps/reviews?_fd=0`);
    expect(enCaResult.headers.get("location")).toBe(
      `${APP_ORIGIN}/canada-french/apps/reviews/other`,
    );

    // Distinct prefixes for the same language (`FR/CA` -> `/fr-ca`, `FR/FR` -> `/fr`) redirect
    // cleanly across each other instead of staying stuck on the source storefront locale.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/fr/apps/reviews/other" } }),
    );
    const frCaToFr = await handleWithOverrides(
      new Request(`${APP_ORIGIN}/canada-french/apps/reviews`),
    );
    assert(frCaToFr, "expected a proxied response for /canada-french -> /fr redirect");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/fr-ca/apps/reviews?_fd=0`);
    expect(frCaToFr.headers.get("location")).toBe(`${APP_ORIGIN}/fr/apps/reviews/other`);

    // Explicit script override for ZH_CN when upstream publishes both scripts.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/zh-hans/apps/reviews/done" } }),
    );
    const zhOverrideResult = await handleWithOverrides(
      new Request(`${APP_ORIGIN}/china/apps/reviews`),
    );
    assert(zhOverrideResult, "expected a proxied response for /china override");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/zh-hans/apps/reviews?_fd=0`);
    expect(zhOverrideResult.headers.get("location")).toBe(`${APP_ORIGIN}/china/apps/reviews/done`);

    // Storefront-only locale (`IT` -> `""`) forwards unprefixed, restores `/it` on unprefixed
    // redirects, and maps explicit `/pt-br` redirects to `/br`.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/apps/reviews/done" } }),
    );
    const itResult = await handleWithOverrides(new Request(`${APP_ORIGIN}/it/apps/reviews`));
    assert(itResult, "expected a proxied response for storefront-only /it");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/apps/reviews?_fd=0`);
    expect(itResult.headers.get("location")).toBe(`${APP_ORIGIN}/it/apps/reviews/done`);

    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/pt-br/apps/reviews/other" } }),
    );
    const itToBr = await handleWithOverrides(new Request(`${APP_ORIGIN}/it/apps/reviews`));
    assert(itToBr, "expected a proxied response for /it -> /pt-br redirect");
    expect(itToBr.headers.get("location")).toBe(`${APP_ORIGIN}/br/apps/reviews/other`);

    // Rejects non-function storeLocalePrefix at creation and invalid return values at setup.
    expect(() => createAppProxyServerHandlers({ storeLocalePrefix: "/pt-br" as never })).toThrow(
      /Expected storeLocalePrefix to be a function/,
    );
    for (const invalidPrefix of ["/", "/canada-french", "//evil.com", "/fr/extra", "/pt-b"]) {
      mockFetch.mockReset();
      const badResult = await handle(new Request(`${APP_ORIGIN}/apps/reviews`), [
        createAppProxyServerHandlers({ storeLocalePrefix: () => invalidPrefix }),
      ]);
      assert(badResult, `expected a 500 error response for invalid prefix ${invalidPrefix}`);
      expect(badResult.status, invalidPrefix).toBe(500);
      expect(mockFetch).not.toHaveBeenCalled();
    }
  });

  it("preserves unrelated query parameters byte-for-byte when adding or stripping _fd", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "?one=1;two=2&name=hello%20world&flag" },
      }),
    );

    const requestResult = await handle(
      new Request(`${APP_ORIGIN}/a/downloads?one=1;two=2&name=hello%20world&flag&_fd=1`),
      [createAppProxyServerHandlers()],
    );

    assert(requestResult, "expected a proxied response");
    expect(fetchCall(mockFetch).url.href).toBe(
      `${STORE_URL}/a/downloads?one=1;two=2&name=hello%20world&flag&_fd=0`,
    );
    expect(requestResult.headers.get("location")).toBe(
      `${APP_ORIGIN}/a/downloads?one=1;two=2&name=hello%20world&flag`,
    );

    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: {
          location: `${STORE_URL}/a/downloads?one=1;two=2&_fd=0&name=hello%20world&flag#top`,
        },
      }),
    );

    const strippedResult = await handle(new Request(`${APP_ORIGIN}/a/downloads`), [
      createAppProxyServerHandlers(),
    ]);

    assert(strippedResult, "expected a proxied response");
    expect(strippedResult.headers.get("location")).toBe(
      `${APP_ORIGIN}/a/downloads?one=1;two=2&name=hello%20world&flag#top`,
    );

    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "?q=red;_fd=blue" },
      }),
    );

    const semicolonValueResult = await handle(new Request(`${APP_ORIGIN}/apps/reviews?q=red;`), [
      createAppProxyServerHandlers(),
    ]);

    assert(semicolonValueResult, "expected a proxied response");
    expect(fetchCall(mockFetch).url.href).toBe(`${STORE_URL}/apps/reviews?q=red;&_fd=0`);
    expect(semicolonValueResult.headers.get("location")).toBe(
      `${APP_ORIGIN}/apps/reviews?q=red;_fd=blue`,
    );

    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: `${STORE_URL}/apps/reviews?q=red;_fd=blue&_fd=0` },
      }),
    );

    const semicolonStrippedResult = await handle(new Request(`${APP_ORIGIN}/apps/reviews`), [
      createAppProxyServerHandlers(),
    ]);

    assert(semicolonStrippedResult, "expected a proxied response");
    expect(semicolonStrippedResult.headers.get("location")).toBe(
      `${APP_ORIGIN}/apps/reviews?q=red;_fd=blue`,
    );
  });

  it("forwards POST bodies for app forms and endpoints", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('{"ok":true}', { headers: { "content-type": "application/json" } }),
    );

    const result = await handle(
      new Request(`${APP_ORIGIN}/apps/reviews/submit`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "rating=5",
      }),
      [createAppProxyServerHandlers()],
    );

    assert(result, "expected a proxied response");
    const { init } = fetchCall(mockFetch);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    await expect(new Response(init.body).text()).resolves.toBe("rating=5");
    await expect(result.json()).resolves.toEqual({ ok: true });
  });

  it("passes external, protocol-relative, blob, and unparsable redirects through untouched", async () => {
    for (const location of [
      "https://storage.googleapis.com/bucket/guide.pdf?X-Goog-Signature=abc",
      "//storage.googleapis.com/bucket/guide.pdf",
      `blob:${STORE_URL}/550e8400-e29b-41d4-a716-446655440000`,
      "http://[::1",
    ]) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }));

      const result = await handle(new Request(`${APP_ORIGIN}/a/downloads/-/grant/token/download`), [
        createAppProxyServerHandlers(),
      ]);

      assert(result, `expected a proxied response for ${location}`);
      expect(result.status).toBe(302);
      expect(result.headers.get("location"), location).toBe(location);
    }
  });

  it("rewrites redirects that point back at the store origin onto the storefront", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: `${STORE_URL}/a/downloads/-/grant/token?_fd=0&page=2#top` },
      }),
    );

    const result = await handle(new Request(`${APP_ORIGIN}/a/downloads/-/grant/token`), [
      createAppProxyServerHandlers(),
    ]);

    assert(result, "expected a proxied response");
    expect(result.headers.get("location")).toBe(
      `${APP_ORIGIN}/a/downloads/-/grant/token?page=2#top`,
    );
  });

  it("resolves root-relative and path-relative redirects against the storefront origin", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 303, headers: { location: "/apps/reviews/thanks" } }),
    );
    const rootRelative = await handle(new Request(`${APP_ORIGIN}/apps/reviews/submit`), [
      createAppProxyServerHandlers(),
    ]);
    assert(rootRelative, "expected a proxied response");
    expect(rootRelative.headers.get("location")).toBe(`${APP_ORIGIN}/apps/reviews/thanks`);

    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 303, headers: { location: "thanks" } }),
    );
    const pathRelative = await handle(new Request(`${APP_ORIGIN}/apps/reviews/submit`), [
      createAppProxyServerHandlers(),
    ]);
    assert(pathRelative, "expected a proxied response");
    expect(pathRelative.headers.get("location")).toBe(`${APP_ORIGIN}/apps/reviews/thanks`);
  });

  it("lets a handler at a literal pathname win over the proxy and keeps its method 405", async () => {
    mockFetch.mockResolvedValue(new Response("proxied"));
    const custom = createShopifyRouteHandler("/a/custom", "GET", async () => ({
      type: "json" as const,
      data: "handled",
    }));
    const handlers = [createAppProxyServerHandlers(), { custom }];

    const getResult = await handle(new Request(`${APP_ORIGIN}/a/custom`), handlers);
    await expect(getResult?.json()).resolves.toBe("handled");

    const postResult = await handle(
      new Request(`${APP_ORIGIN}/a/custom`, { method: "POST" }),
      handlers,
    );
    expect(postResult?.status).toBe(405);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects JSONP requests with 400 without forwarding upstream", async () => {
    const result = await handle(new Request(`${APP_ORIGIN}/a/downloads?callback=fn`), [
      createAppProxyServerHandlers(),
    ]);

    assert(result, "expected a JSONP rejection");
    expect(result.status).toBe(400);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("applies the request context cookie gate to upstream Set-Cookie headers", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("ok", { headers: { "set-cookie": "app_session=1; Path=/" } }),
    );
    const getResult = await handle(
      new Request(`${APP_ORIGIN}/a/downloads`, {
        headers: { cookie: "_shopify_essential=established" },
      }),
      [createAppProxyServerHandlers()],
    );
    assert(getResult, "expected a GET response");
    expect(getResult.headers.getSetCookie()).toEqual([]);

    mockFetch.mockResolvedValueOnce(
      new Response("<p>ok</p>", {
        headers: { "content-type": "text/html", "set-cookie": "app_session=1; Path=/" },
      }),
    );
    const htmlPost = await handle(
      new Request(`${APP_ORIGIN}/apps/reviews`, {
        method: "POST",
        headers: { cookie: "_shopify_essential=established" },
      }),
      [createAppProxyServerHandlers()],
    );
    assert(htmlPost, "expected an HTML POST response");
    expect(htmlPost.headers.getSetCookie()).toEqual([]);

    mockFetch.mockResolvedValueOnce(
      new Response('{"ok":true}', {
        headers: { "content-type": "application/json", "set-cookie": "app_session=1; Path=/" },
      }),
    );
    const coldPost = await handle(new Request(`${APP_ORIGIN}/apps/reviews`, { method: "POST" }), [
      createAppProxyServerHandlers(),
    ]);
    assert(coldPost, "expected a cold POST response");
    expect(coldPost.headers.getSetCookie()).toEqual([]);

    mockFetch.mockResolvedValueOnce(
      new Response('{"ok":true}', {
        headers: {
          "content-type": "application/json",
          "cache-control": "public, max-age=300",
          "set-cookie": "app_session=1; Path=/",
        },
      }),
    );
    const warmPost = await handle(
      new Request(`${APP_ORIGIN}/apps/reviews`, {
        method: "POST",
        headers: { cookie: "_shopify_essential=established" },
      }),
      [createAppProxyServerHandlers()],
    );
    assert(warmPost, "expected a warm POST response");
    expect(warmPost.headers.getSetCookie()).toEqual(["app_session=1; Path=/"]);
    expect(warmPost.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0, must-revalidate",
    );
  });

  it("keeps the app's cache headers by default", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("guide", {
        headers: {
          "cache-control": "public, max-age=300",
          "cdn-cache-control": "public, max-age=300",
        },
      }),
    );

    const result = await handle(new Request(`${APP_ORIGIN}/a/downloads`), [
      createAppProxyServerHandlers(),
    ]);

    assert(result, "expected a response");
    expect(result.headers.get("cache-control")).toBe("public, max-age=300");
    expect(result.headers.get("cdn-cache-control")).toBe("public, max-age=300");
  });

  it("makes proxied responses private and uncacheable when personalized", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("<p>Your rewards</p>", {
        headers: {
          "content-type": "text/html",
          "cache-control": "public, s-maxage=600",
          "cdn-cache-control": "public, s-maxage=600",
          "surrogate-control": "max-age=600",
        },
      }),
    );

    const result = await handle(new Request(`${APP_ORIGIN}/apps/loyalty`), [
      createAppProxyServerHandlers({ personalized: true }),
    ]);

    assert(result, "expected a response");
    expect(result.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0, must-revalidate",
    );
    expect(result.headers.has("cdn-cache-control")).toBe(false);
    expect(result.headers.has("surrogate-control")).toBe(false);
    await expect(result.text()).resolves.toBe("<p>Your rewards</p>");
  });

  it("returns an uncached 502 when the store is unreachable", async () => {
    mockFetch.mockRejectedValueOnce(new Error("upstream down"));

    const result = await handle(new Request(`${APP_ORIGIN}/a/downloads`), [
      createAppProxyServerHandlers(),
    ]);

    assert(result, "expected an error response");
    expect(result.status).toBe(502);
    expect(result.headers.get("cache-control")).toBe("no-store");
  });
});
