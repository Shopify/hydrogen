// @vitest-environment happy-dom
import { describe, expect, it, beforeEach, vi } from "vitest";

import { configureLogging } from "./logging";
import { SHOPIFY_STOREFRONT_STANDARD_EVENTS_INSPECTOR_SCRIPT } from "./shopify-scripts/constants";
import {
  getShopifyScriptTags,
  getShopifyGlobal,
  initializeShopifyScripts,
  renderShopifyScriptTag,
  renderShopifyScriptTags,
  SHOPIFY_ACCOUNT_SCRIPT,
  SHOPIFY_CONSENT_API_SCRIPT,
  SHOPIFY_CDN_ORIGIN,
  SHOPIFY_PERF_KIT_SCRIPT,
  SHOPIFY_SHOP_APP_ORIGIN,
  SHOPIFY_INBOX_SCRIPT,
  SHOPIFY_STOREFRONT_ANALYTICS_SCRIPT,
  SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT,
  SHOPIFY_STOREFRONT_STANDARD_EVENTS_SCRIPT,
  SHOPIFY_STOREFRONT_WEBMCP_SCRIPT,
} from "./shopify-scripts/index";
import { getPerfKitScript } from "./shopify-scripts/perfkit";
import type { ShopifyScriptTagsOptions } from "./shopify-scripts/types";
import { defineShopifyRouteTemplates } from "./standard-routes/index";
import { assert, createTestLogger } from "./test-utils";
import { loadScript } from "./utils/load-script";

vi.mock("./utils/load-script", () => ({
  loadScript: vi.fn(() => Promise.resolve(true)),
}));

function getShopifyRoutesRoot() {
  return (window.Shopify?.routes as { root?: string } | undefined)?.root;
}

function getGlobalBootstrapElement(options: ShopifyScriptTagsOptions) {
  const { scripts } = getShopifyScriptTags(options);
  const bootstrap = scripts.find((script) => script.attributes?.id === "shopify-global-bootstrap");
  assert(bootstrap, "Expected the global bootstrap descriptor");
  const parsed = new DOMParser().parseFromString(renderShopifyScriptTag(bootstrap), "text/html");
  const script = parsed.querySelector("script");
  assert(script, "Expected the rendered global bootstrap element");
  return script;
}

function runGlobalBootstrap(options: ShopifyScriptTagsOptions) {
  const script = getGlobalBootstrapElement(options);
  const currentScript = vi.spyOn(document, "currentScript", "get").mockReturnValue(script);
  try {
    // oxlint-disable-next-line no-eval -- Execute the serialized bootstrap with its rendered attributes.
    (0, eval)(script.textContent);
  } finally {
    currentScript.mockRestore();
  }
}

const TEST_SHOP_GID = "gid://shopify/Shop/42";
const TEST_SHOP_ID = "42";
const TEST_STOREFRONT_ID = "sub-1";
const TEST_MYSHOPIFY_DOMAIN = "test-shop.myshopify.com";
const TEST_RESOURCE_TIMING_SAMPLING_RATE = "10";
const TEST_SHOP = {
  shopId: TEST_SHOP_ID,
  storefrontId: TEST_STOREFRONT_ID,
  myshopifyDomain: TEST_MYSHOPIFY_DOMAIN,
};

describe("shopify scripts", () => {
  const emptyRouteTemplates = defineShopifyRouteTemplates({});

  beforeEach(() => {
    vi.restoreAllMocks();
    // `restoreAllMocks` only restores `vi.spyOn` spies, so clear the module mock's calls too.
    vi.clearAllMocks();
    vi.mocked(loadScript).mockResolvedValue(true);
    vi.unstubAllGlobals();
    delete (window as any).Shopify;
    Reflect.deleteProperty(window, Symbol.for("shopify.hydrogen.global.initialized"));
    delete (document as any).modelContext;
    delete (navigator as any).modelContext;
    Reflect.deleteProperty(window, Symbol.for("shopify.webmcp.registered"));
    document.head.innerHTML = "";
    setDocumentReadyState("complete");
    document.body.innerHTML = "";
  });

  it("creates the Shopify global without replacing existing state", () => {
    (window as any).Shopify = { existing: "value" };

    const shopify = getShopifyGlobal();

    expect(shopify).toBe(window.Shopify);
    expect((window.Shopify as any)?.existing).toBe("value");
  });

  it("does not read window outside the browser", () => {
    const originalWindow = globalThis.window;

    try {
      delete (globalThis as any).window;

      expect(getShopifyGlobal()).toBeUndefined();
    } finally {
      (globalThis as any).window = originalWindow;
    }
  });

  it("sets Shopify navigation hooks", async () => {
    const navigate = vi.fn();

    await initializeShopifyScripts({ navigate, routes: emptyRouteTemplates, webMcp: false });

    window.Shopify?.navigate?.("/products/snowboard");

    expect(navigate).toHaveBeenCalledWith("/products/snowboard");
    expect(window.Shopify?.routes.match?.("/products/snowboard")).toMatchObject({
      route: "product",
      pageTemplateName: "product",
      params: { productHandle: "snowboard" },
    });
    expect(window.Shopify?.routes.match?.("/")).toMatchObject({
      route: "index",
      pageTemplateName: "index",
      params: {},
    });
    expect(window.Shopify?.routes.resolve?.("/products/snowboard")).toBe("/products/snowboard");
  });

  it("sets default Shopify route hooks when route templates are omitted", async () => {
    await initializeShopifyScripts({ webMcp: false });

    expect(window.Shopify?.routes.match?.("/products/snowboard")).toMatchObject({
      route: "product",
      pageTemplateName: "product",
      params: { productHandle: "snowboard" },
    });
    expect(window.Shopify?.routes.match?.("/cart")).toMatchObject({
      route: "cart",
      pageTemplateName: "cart",
      params: {},
    });
    expect(window.Shopify?.routes.match?.("/products")).toMatchObject({
      route: "collectionList",
      pageTemplateName: "list-collections",
      params: {},
    });
    expect(window.Shopify?.routes.match?.("/policies/privacy-policy")).toMatchObject({
      route: "policy",
      pageTemplateName: "policy",
      params: { policyHandle: "privacy-policy" },
    });
    expect(window.Shopify?.routes.match?.("/search?q=snowboard")).toMatchObject({
      route: "search",
      pageTemplateName: "search",
      params: {},
    });
    expect(window.Shopify?.routes.resolve?.("/products/snowboard")).toBe("/products/snowboard");
  });

  it("falls back to native navigation when a navigator is omitted", async () => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    const routeTemplates = defineShopifyRouteTemplates({
      product: "/p/:productHandle",
    });

    await initializeShopifyScripts({ routes: routeTemplates, webMcp: false });

    const shopifyNavigate = window.Shopify?.routes.navigate;
    assert(shopifyNavigate, "Expected Shopify.routes.navigate to be configured.");
    shopifyNavigate("/products/snowboard");

    expect(assign).toHaveBeenCalledWith("/p/snowboard");
    expect(window.Shopify?.navigate).toBe(shopifyNavigate);
  });

  // The check warns once per document and this file shares one document, so this has to stay
  // the only test here that leaves a locale path prefix through `history`.
  it("warns in development when a navigation leaves the page's locale path prefix", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    (window as any).Shopify = { routes: { root: "/fr-ca/" } };
    window.history.replaceState({}, "", "/fr-ca");

    try {
      await initializeShopifyScripts({ routes: emptyRouteTemplates, webMcp: false });

      window.history.pushState({}, "", "/fr-ca/products/snowboard");
      expect(logger.warn).not.toHaveBeenCalled();

      window.history.pushState({}, "", "/products/snowboard");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"/products/snowboard"'), {
        scope: "i18n",
      });
    } finally {
      configureLogging({});
      delete (window as any).Shopify;
      window.history.replaceState({}, "", "/");
    }
  });

  it("sets Shopify navigation without replacing existing route state", async () => {
    (window as any).Shopify = { routes: { existing: "value" } };
    const navigate = vi.fn();

    await initializeShopifyScripts({ navigate, routes: emptyRouteTemplates, webMcp: false });

    expect(window.Shopify?.routes.navigate).toEqual(expect.any(Function));
    expect((window.Shopify?.routes as any)?.existing).toBe("value");
  });

  it("resolves Shopify standard routes before navigating", async () => {
    const navigate = vi.fn();
    const routeTemplates = defineShopifyRouteTemplates({
      product: "/p/:productHandle",
    });
    (window as any).Shopify = {
      routes: {
        root: "/fr-ca/",
      },
    };

    await initializeShopifyScripts({ navigate, routes: routeTemplates, webMcp: false });

    const shopifyNavigate = window.Shopify?.routes.navigate;
    assert(shopifyNavigate, "Expected Shopify.routes.navigate to be configured.");
    shopifyNavigate("/fr-ca/products/snowboard?variant=1#reviews");

    expect(navigate).toHaveBeenCalledWith("/fr-ca/p/snowboard?variant=1#reviews");
  });

  it("uses document navigation for checkout instead of the supplied navigator", async () => {
    const navigate = vi.fn();
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});

    await initializeShopifyScripts({ navigate, routes: emptyRouteTemplates, webMcp: false });

    window.Shopify?.routes.navigate?.("/checkout");

    expect(assign).toHaveBeenCalledWith("/checkout");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("preserves checkout search parameters and hash during document navigation", async () => {
    const navigate = vi.fn();
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});

    await initializeShopifyScripts({ navigate, routes: emptyRouteTemplates, webMcp: false });

    window.Shopify?.routes.navigate?.("/checkout?discount=SAVE10#payment");

    expect(assign).toHaveBeenCalledWith("/checkout?discount=SAVE10#payment");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("uses document navigation for cart permalinks", async () => {
    const navigate = vi.fn();
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});

    await initializeShopifyScripts({ navigate, routes: emptyRouteTemplates, webMcp: false });

    window.Shopify?.routes.navigate?.("/cart/123:2,456:1?discount=SAVE10#cart");

    expect(assign).toHaveBeenCalledWith("/cart/123:2,456:1?discount=SAVE10#cart");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("uses document navigation for buy permalinks", async () => {
    const navigate = vi.fn();
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});

    await initializeShopifyScripts({ navigate, routes: emptyRouteTemplates, webMcp: false });

    window.Shopify?.routes.navigate?.("/buy/123:2,456:1?continue_to=%2Fcollections%2Fall");

    expect(assign).toHaveBeenCalledWith("/buy/123:2,456:1?continue_to=%2Fcollections%2Fall");
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    "/account/login?return_to=%2Faccount#login",
    "/account/authorize?code=code-123&state=state-123#callback",
    "/account/logout#logout",
    "/account/refresh?return_to=%2Faccount#refresh",
  ])("uses document navigation for Customer Account handoff %s", async (url) => {
    const navigate = vi.fn();
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});

    await initializeShopifyScripts({ navigate, routes: emptyRouteTemplates, webMcp: false });

    window.Shopify?.routes.navigate?.(url);

    expect(assign).toHaveBeenCalledWith(url);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    ["/", "/discount/SAVE10?redirect=%2Fcollections"],
    ["/", "/fr-ca/discount/SAVE10"],
    ["/fr-ca/", "/discount/SAVE10?redirect=%2Fcollections"],
    ["/fr-ca/", "/fr-ca/discount/SAVE10"],
    ["/fr-ca/", "/en-ca/discount/SAVE10"],
    ["/ca/fr/", "/ca/fr/discount/SAVE10"],
  ])("uses document navigation under the %s root for discount link %s", async (root, url) => {
    const navigate = vi.fn();
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    (window as any).Shopify = { routes: { root } };

    await initializeShopifyScripts({ navigate, routes: emptyRouteTemplates, webMcp: false });

    window.Shopify?.routes.navigate?.(url);

    expect(assign).toHaveBeenCalledWith(url);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("keeps the cart page SPA-navigable and resolves its custom route", async () => {
    const navigate = vi.fn();
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    const routeTemplates = defineShopifyRouteTemplates({ cart: "/bag" });

    await initializeShopifyScripts({ navigate, routes: routeTemplates, webMcp: false });

    window.Shopify?.routes.navigate?.("/cart?discount=SAVE10#items");

    expect(navigate).toHaveBeenCalledWith("/bag?discount=SAVE10#items");
    expect(assign).not.toHaveBeenCalled();
  });

  it("sets Shopify standard route resolver from route templates", async () => {
    const routeTemplates = defineShopifyRouteTemplates({
      product: "/p/:productHandle",
    });
    (window as any).Shopify = {
      routes: {
        root: "/fr-ca/",
      },
    };

    await initializeShopifyScripts({ routes: routeTemplates, webMcp: false });

    expect(window.Shopify?.routes.resolve?.("/fr-ca/products/snowboard?variant=1#reviews")).toBe(
      "/fr-ca/p/snowboard?variant=1#reviews",
    );
    expect(window.Shopify?.routes.match?.("/fr-ca/p/snowboard?variant=1#reviews")).toEqual({
      route: "product",
      pageTemplateName: "product",
      params: { productHandle: "snowboard" },
      standardPathname: "/fr-ca/products/snowboard",
      templates: {
        standard: "/products/:productHandle",
        custom: "/p/:productHandle",
      },
    });
    expect(
      (window.Shopify?.routes as Record<string, unknown> | undefined)?.templates,
    ).toBeUndefined();
  });

  it("initializes routing and WebMCP loading for custom framework integrations", async () => {
    const navigate = vi.fn();
    const routeTemplates = defineShopifyRouteTemplates({
      product: "/p/:productHandle",
    });
    (window as any).Shopify = {
      routes: {
        root: "/",
      },
    };
    (navigator as any).modelContext = { registerTool: vi.fn() };

    await expect(initializeShopifyScripts({ navigate, routes: routeTemplates })).resolves.toBe(
      true,
    );

    window.Shopify?.navigate?.("/products/snowboard");
    expect(navigate).toHaveBeenCalledWith("/p/snowboard");
    expect(loadScript).toHaveBeenCalledWith(SHOPIFY_STOREFRONT_WEBMCP_SCRIPT, {
      in: "head",
      attributes: { id: "shopify-webmcp", crossorigin: "anonymous" },
    });
  });

  it("initializes routing without WebMCP when disabled", async () => {
    const navigate = vi.fn();
    const routeTemplates = defineShopifyRouteTemplates({
      product: "/p/:productHandle",
    });
    (window as any).Shopify = {
      routes: {
        root: "/",
      },
    };
    (navigator as any).modelContext = { registerTool: vi.fn() };

    await expect(
      initializeShopifyScripts({ navigate, routes: routeTemplates, webMcp: false }),
    ).resolves.toBeUndefined();

    window.Shopify?.navigate?.("/products/snowboard");
    expect(navigate).toHaveBeenCalledWith("/p/snowboard");
    expect(loadScript).not.toHaveBeenCalled();
  });

  it("builds a bootstrap script for i18n globals", () => {
    runGlobalBootstrap({
      i18n: { country: "CA", language: "FR", pathPrefix: "/fr-ca", currency: "cad" },
      shop: {
        shopId: TEST_SHOP_ID,
        storefrontId: TEST_STOREFRONT_ID,
        myshopifyDomain: TEST_MYSHOPIFY_DOMAIN,
      },
    });

    expect(window.Shopify?.country).toBe("CA");
    expect(window.Shopify?.currency).toEqual({ active: "CAD" });
    expect(window.Shopify?.locale).toBe("fr");
    expect(window.Shopify?.shop).toBe(TEST_MYSHOPIFY_DOMAIN);
    expect(window.Shopify?.application).toEqual({ name: "hydrogen", version: "0.0.0-test" });
    expect(window.Shopify?.components.config).toEqual({
      storeDomain: window.location.origin,
      country: "CA",
      language: "fr",
    });
    expect(window.Shopify?.routes.apiProxyPrefix).toBe("/__shopify");
    expect(getShopifyRoutesRoot()).toBe("/fr-ca/");
  });

  // Liquid storefronts write `Shopify.locale` as a BCP 47 tag with the region in uppercase. The
  // storefront components config keeps the lowercase code with an underscore.
  it.each([
    ["EN", "en", "en"],
    ["FR", "fr", "fr"],
    ["PT_BR", "pt-BR", "pt_br"],
    ["PT_PT", "pt-PT", "pt_pt"],
    ["ZH_CN", "zh-CN", "zh_cn"],
    ["ZH_TW", "zh-TW", "zh_tw"],
  ] as const)("sets the %s locale as %s, like Liquid", (language, locale, componentsLanguage) => {
    runGlobalBootstrap({ i18n: { country: "BR", language }, shop: TEST_SHOP });

    expect(window.Shopify?.locale).toBe(locale);
    expect(window.Shopify?.country).toBe("BR");
    expect(window.Shopify?.components.config).toEqual({
      storeDomain: window.location.origin,
      country: "BR",
      language: componentsLanguage,
    });
  });

  it("replaces existing storefront components config", () => {
    (window as any).Shopify = {
      components: {
        config: {
          storeDomain: "https://custom.example.com",
          publicAccessToken: "custom-token",
        },
      },
    };
    runGlobalBootstrap({ shop: TEST_SHOP });

    expect(window.Shopify?.components.config).toEqual({
      storeDomain: window.location.origin,
      country: "US",
      language: "en",
    });
  });

  it("falls back to US country, en locale, and root route", () => {
    runGlobalBootstrap({ shop: TEST_SHOP });

    expect(window.Shopify?.country).toBe("US");
    expect(window.Shopify?.currency).toBeUndefined();
    expect(window.Shopify?.locale).toBe("en");
    expect(getShopifyRoutesRoot()).toBe("/");
  });

  it("normalizes the permanent shop domain", () => {
    runGlobalBootstrap({
      shop: {
        ...TEST_SHOP,
        myshopifyDomain: ` https://${TEST_MYSHOPIFY_DOMAIN}/// `,
      },
    });

    expect(window.Shopify?.shop).toBe(TEST_MYSHOPIFY_DOMAIN);
  });

  it("keeps runtime configuration out of the inline script body", () => {
    const country = '"></script><script>throw new Error("injected")</script>';
    const script = getGlobalBootstrapElement({
      // @ts-expect-error Intentionally validates unsafe runtime input serialization.
      i18n: { country, language: "EN" },
      shop: TEST_SHOP,
    });

    expect(script.ownerDocument.querySelectorAll("script")).toHaveLength(1);
    expect(script.textContent).not.toContain("injected");
    expect(JSON.parse(script.dataset.config ?? "{}").country).toBe(country);
  });

  it("builds script tag descriptors for the Shopify runtime", () => {
    const descriptors = getShopifyScriptTags({
      debug: { standardEventsInspector: true },
      i18n: { country: "US", language: "EN" },
      nonce: "test-nonce",
      shop: TEST_SHOP,
    });

    expect(descriptors.tags).toEqual([
      {
        tagName: "link",
        attributes: {
          rel: "preconnect",
          href: SHOPIFY_CDN_ORIGIN,
        },
      },
      {
        tagName: "link",
        attributes: {
          rel: "preconnect",
          href: SHOPIFY_SHOP_APP_ORIGIN,
        },
      },
      {
        tagName: "link",
        attributes: {
          rel: "prefetch",
          as: "script",
          href: SHOPIFY_STOREFRONT_STANDARD_EVENTS_SCRIPT,
          crossorigin: "anonymous",
        },
      },
      {
        tagName: "link",
        attributes: {
          rel: "ucp",
          href: "/.well-known/ucp",
        },
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-global-bootstrap",
          nonce: "test-nonce",
          "data-config": expect.stringContaining('"country":"US"'),
        },
        innerHTML: expect.stringContaining("document.currentScript"),
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-standard-actions",
          type: "module",
          crossorigin: "anonymous",
          nonce: "test-nonce",
          src: SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT,
        },
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-standard-events-inspector",
          defer: true,
          crossorigin: "anonymous",
          nonce: "test-nonce",
          src: SHOPIFY_STOREFRONT_STANDARD_EVENTS_INSPECTOR_SCRIPT,
        },
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-analytics-bus",
          nonce: "test-nonce",
          "data-config": expect.any(String),
        },
        innerHTML: expect.stringContaining("Analytics bus already initialized"),
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-consent",
          async: true,
          crossorigin: "anonymous",
          nonce: "test-nonce",
          src: SHOPIFY_CONSENT_API_SCRIPT,
        },
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-storefront-analytics",
          async: true,
          crossorigin: "anonymous",
          nonce: "test-nonce",
          src: SHOPIFY_STOREFRONT_ANALYTICS_SCRIPT,
        },
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-perfkit",
          nonce: "test-nonce",
          async: true,
          src: SHOPIFY_PERF_KIT_SCRIPT,
          "data-application": "hydrogen",
          "data-shop-id": TEST_SHOP_ID,
          "data-storefront-id": TEST_STOREFRONT_ID,
          "data-monorail-region": "global",
          "data-spa-mode": "true",
          "data-resource-timing-sampling-rate": TEST_RESOURCE_TIMING_SAMPLING_RATE,
        },
      },
    ]);
    expect(descriptors.links).toEqual([
      {
        tagName: "link",
        attributes: {
          rel: "preconnect",
          href: SHOPIFY_CDN_ORIGIN,
        },
      },
      {
        tagName: "link",
        attributes: {
          rel: "preconnect",
          href: SHOPIFY_SHOP_APP_ORIGIN,
        },
      },
      {
        tagName: "link",
        attributes: {
          rel: "prefetch",
          as: "script",
          href: SHOPIFY_STOREFRONT_STANDARD_EVENTS_SCRIPT,
          crossorigin: "anonymous",
        },
      },
      {
        tagName: "link",
        attributes: {
          rel: "ucp",
          href: "/.well-known/ucp",
        },
      },
    ]);
    expect(descriptors.scripts).toEqual([
      {
        tagName: "script",
        attributes: {
          id: "shopify-global-bootstrap",
          nonce: "test-nonce",
          "data-config": expect.stringContaining('"country":"US"'),
        },
        innerHTML: expect.stringContaining("document.currentScript"),
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-standard-actions",
          type: "module",
          crossorigin: "anonymous",
          nonce: "test-nonce",
          src: SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT,
        },
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-standard-events-inspector",
          defer: true,
          crossorigin: "anonymous",
          nonce: "test-nonce",
          src: SHOPIFY_STOREFRONT_STANDARD_EVENTS_INSPECTOR_SCRIPT,
        },
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-analytics-bus",
          nonce: "test-nonce",
          "data-config": expect.any(String),
        },
        innerHTML: expect.stringContaining("Analytics bus already initialized"),
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-consent",
          async: true,
          crossorigin: "anonymous",
          nonce: "test-nonce",
          src: SHOPIFY_CONSENT_API_SCRIPT,
        },
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-storefront-analytics",
          async: true,
          crossorigin: "anonymous",
          nonce: "test-nonce",
          src: SHOPIFY_STOREFRONT_ANALYTICS_SCRIPT,
        },
      },
      {
        tagName: "script",
        attributes: {
          id: "shopify-perfkit",
          nonce: "test-nonce",
          async: true,
          src: SHOPIFY_PERF_KIT_SCRIPT,
          "data-application": "hydrogen",
          "data-shop-id": TEST_SHOP_ID,
          "data-storefront-id": TEST_STOREFRONT_ID,
          "data-monorail-region": "global",
          "data-spa-mode": "true",
          "data-resource-timing-sampling-rate": TEST_RESOURCE_TIMING_SAMPLING_RATE,
        },
      },
    ]);
    expect(descriptors.scripts[0]?.innerHTML).not.toContain('"templates"');
  });

  it("preserves an explicitly empty nonce on nonce-capable scripts", () => {
    const descriptors = getShopifyScriptTags({
      debug: { standardEventsInspector: true },
      nonce: "",
      shop: TEST_SHOP,
    });
    expect(descriptors.scripts).toHaveLength(7);
    for (const { attributes } of descriptors.scripts) {
      expect(attributes).toHaveProperty("nonce", "");
    }
  });

  it("does not include WebMCP in SSR descriptors", () => {
    const descriptors = getShopifyScriptTags({ shop: TEST_SHOP });

    expect(descriptors.scripts).toHaveLength(6);
    expect(descriptors.scripts).not.toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          src: SHOPIFY_STOREFRONT_STANDARD_EVENTS_INSPECTOR_SCRIPT,
        }),
      }),
    );
    expect(descriptors.tags).not.toContainEqual(
      expect.objectContaining({
        innerHTML: expect.stringContaining(SHOPIFY_STOREFRONT_WEBMCP_SCRIPT),
      }),
    );
  });

  it("includes the async Inbox module when enabled", () => {
    const descriptors = getShopifyScriptTags({
      nonce: "test-nonce",
      shop: TEST_SHOP,
      inbox: true,
    });

    expect(descriptors.scripts).toContainEqual({
      tagName: "script",
      attributes: {
        id: "shopify-inbox",
        type: "module",
        async: true,
        crossorigin: "anonymous",
        nonce: "test-nonce",
        src: SHOPIFY_INBOX_SCRIPT,
      },
    });
    expect(
      descriptors.scripts.findIndex(
        ({ attributes }) => attributes?.src === SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT,
      ),
    ).toBeLessThan(
      descriptors.scripts.findIndex(({ attributes }) => attributes?.src === SHOPIFY_INBOX_SCRIPT),
    );
  });

  it("includes the async account module when enabled", () => {
    const descriptors = getShopifyScriptTags({
      nonce: "test-nonce",
      shop: TEST_SHOP,
      account: true,
    });

    expect(descriptors.scripts).toContainEqual({
      tagName: "script",
      attributes: {
        id: "shopify-account",
        type: "module",
        async: true,
        crossorigin: "anonymous",
        nonce: "test-nonce",
        src: SHOPIFY_ACCOUNT_SCRIPT,
      },
    });
    expect(
      descriptors.scripts.findIndex(
        ({ attributes }) => attributes?.src === SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT,
      ),
    ).toBeLessThan(
      descriptors.scripts.findIndex(({ attributes }) => attributes?.src === SHOPIFY_ACCOUNT_SCRIPT),
    );
  });

  it("omits the account module by default", () => {
    const descriptors = getShopifyScriptTags({ shop: TEST_SHOP });

    expect(descriptors.scripts).not.toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({ src: SHOPIFY_ACCOUNT_SCRIPT }),
      }),
    );
  });

  it("allows storefront analytics to be omitted from SSR descriptors", () => {
    const descriptors = getShopifyScriptTags({ shop: TEST_SHOP, shopifyAnalytics: false });

    expect(descriptors.scripts).not.toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          src: SHOPIFY_STOREFRONT_ANALYTICS_SCRIPT,
        }),
      }),
    );
  });

  it("includes PerfKit when configured", () => {
    const descriptors = getShopifyScriptTags({
      shop: {
        shopId: TEST_SHOP_GID,
        storefrontId: TEST_STOREFRONT_ID,
        myshopifyDomain: TEST_MYSHOPIFY_DOMAIN,
      },
    });

    expect(descriptors.scripts).toContainEqual({
      tagName: "script",
      attributes: {
        id: "shopify-perfkit",
        async: true,
        "data-application": "hydrogen",
        "data-shop-id": TEST_SHOP_ID,
        "data-storefront-id": TEST_STOREFRONT_ID,
        "data-monorail-region": "global",
        "data-spa-mode": "true",
        "data-resource-timing-sampling-rate": TEST_RESOURCE_TIMING_SAMPLING_RATE,
        src: SHOPIFY_PERF_KIT_SCRIPT,
      },
    });
    const renderedTags = renderShopifyScriptTags({
      shop: {
        shopId: TEST_SHOP_ID,
        storefrontId: TEST_STOREFRONT_ID,
        myshopifyDomain: TEST_MYSHOPIFY_DOMAIN,
      },
    }).join("\n");
    expect(renderedTags).toContain(`<script id="shopify-perfkit" async`);
    expect(renderedTags).toContain(`data-application="hydrogen"`);
  });

  it("adds production-only PerfKit attributes in production builds", () => {
    const script = getPerfKitScript(
      {
        shopId: TEST_SHOP_GID,
        storefrontId: TEST_STOREFRONT_ID,
        myshopifyDomain: TEST_MYSHOPIFY_DOMAIN,
      },
      undefined,
      { shs: true },
    );

    expect(script?.attributes).toMatchObject({
      "data-shs": "true",
      "data-shs-beacon-endpoint": "/__shopify/api/collect",
    });
  });

  it("omits production-only PerfKit attributes in development builds", () => {
    const script = getPerfKitScript({
      shopId: TEST_SHOP_GID,
      storefrontId: TEST_STOREFRONT_ID,
      myshopifyDomain: TEST_MYSHOPIFY_DOMAIN,
    });

    expect(script?.attributes).not.toHaveProperty("data-shs");
    expect(script?.attributes).not.toHaveProperty("data-shs-beacon-endpoint");
  });

  it("accepts numeric PerfKit shop IDs", () => {
    const descriptors = getShopifyScriptTags({
      shop: {
        shopId: TEST_SHOP_ID,
        storefrontId: TEST_STOREFRONT_ID,
        myshopifyDomain: TEST_MYSHOPIFY_DOMAIN,
      },
    });

    expect(descriptors.scripts).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          "data-shop-id": TEST_SHOP_ID,
        }),
      }),
    );
  });

  it("resolves without loading WebMCP without model context", async () => {
    await expect(
      initializeShopifyScripts({ routes: emptyRouteTemplates }),
    ).resolves.toBeUndefined();

    expect(loadScript).not.toHaveBeenCalled();
  });

  it.each([
    { nonce: undefined, attributes: { id: "shopify-webmcp", crossorigin: "anonymous" } },
    {
      nonce: "test-nonce",
      attributes: { id: "shopify-webmcp", crossorigin: "anonymous", nonce: "test-nonce" },
    },
    { nonce: "", attributes: { id: "shopify-webmcp", crossorigin: "anonymous", nonce: "" } },
  ])("loads WebMCP with nonce $nonce", async ({ nonce, attributes }) => {
    (navigator as any).modelContext = { registerTool: vi.fn() };

    await expect(initializeShopifyScripts({ routes: emptyRouteTemplates, nonce })).resolves.toBe(
      true,
    );

    expect(vi.mocked(loadScript).mock.lastCall).toStrictEqual([
      SHOPIFY_STOREFRONT_WEBMCP_SCRIPT,
      { in: "head", attributes },
    ]);
  });

  it("skips PerfKit when the shop ID has no numeric segment", () => {
    const descriptors = getShopifyScriptTags({
      shop: {
        shopId: "gid://shopify/Shop/not-a-number",
        storefrontId: TEST_STOREFRONT_ID,
        myshopifyDomain: TEST_MYSHOPIFY_DOMAIN,
      },
    });

    expect(descriptors.scripts).not.toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          id: "shopify-perfkit",
        }),
      }),
    );
  });

  it("returns a new ordered tag array each time", () => {
    const descriptors = getShopifyScriptTags({ shop: TEST_SHOP });
    const firstTags = descriptors.tags;
    const secondTags = descriptors.tags;

    expect(firstTags).not.toBe(secondTags);
    expect(firstTags).toEqual(secondTags);
  });

  it("renders a script tag descriptor to HTML", () => {
    expect(
      renderShopifyScriptTag({
        tagName: "script",
        attributes: {
          src: "https://example.com/script.js?variant=a&b",
          type: "module",
          crossorigin: "anonymous",
          nonce: '"test"',
        },
      }),
    ).toBe(
      '<script src="https://example.com/script.js?variant=a&amp;b" type="module" crossorigin="anonymous" nonce="&quot;test&quot;"></script>',
    );
  });

  it("renders a link tag descriptor to HTML", () => {
    expect(
      renderShopifyScriptTag({
        tagName: "link",
        attributes: {
          rel: "preconnect",
          href: SHOPIFY_CDN_ORIGIN,
        },
      }),
    ).toBe(`<link rel="preconnect" href="${SHOPIFY_CDN_ORIGIN}">`);
  });

  it("renders all Shopify script tags to an HTML array", () => {
    const htmlTags = renderShopifyScriptTags({
      debug: { standardEventsInspector: true },
      i18n: { country: "US", language: "EN" },
      nonce: "test-nonce",
      shop: TEST_SHOP,
    });
    const html = htmlTags.join("\n");

    expect(htmlTags).toHaveLength(11);
    expect(html).toContain('<script id="shopify-global-bootstrap" nonce="test-nonce" data-config=');
    expect(html).toContain("&quot;country&quot;:&quot;US&quot;");
    expect(html).toContain("&quot;locale&quot;:&quot;en&quot;");
    expect(html).toContain(
      "&quot;routes&quot;:{&quot;root&quot;:&quot;/&quot;,&quot;apiProxyPrefix&quot;:&quot;/__shopify&quot;}",
    );
    expect(html).not.toContain("&quot;templates&quot;");
    expect(html).toContain(`<link rel="preconnect" href="${SHOPIFY_CDN_ORIGIN}">`);
    expect(html).toContain(`<link rel="preconnect" href="${SHOPIFY_SHOP_APP_ORIGIN}">`);
    expect(html).toContain(
      `<script id="shopify-standard-actions" type="module" crossorigin="anonymous" nonce="test-nonce" src="${SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT}"></script>`,
    );
    expect(html).toContain(
      `<script id="shopify-standard-events-inspector" defer crossorigin="anonymous" nonce="test-nonce" src="${SHOPIFY_STOREFRONT_STANDARD_EVENTS_INSPECTOR_SCRIPT}"></script>`,
    );
    expect(html).toContain(
      `<script id="shopify-storefront-analytics" async crossorigin="anonymous" nonce="test-nonce" src="${SHOPIFY_STOREFRONT_ANALYTICS_SCRIPT}"></script>`,
    );
    expect(html).toContain(
      `<link rel="prefetch" as="script" href="${SHOPIFY_STOREFRONT_STANDARD_EVENTS_SCRIPT}" crossorigin="anonymous">`,
    );
    expect(html).toContain('<link rel="ucp" href="/.well-known/ucp">');
  });
});

function setDocumentReadyState(readyState: DocumentReadyState) {
  Object.defineProperty(document, "readyState", {
    configurable: true,
    value: readyState,
  });
}
