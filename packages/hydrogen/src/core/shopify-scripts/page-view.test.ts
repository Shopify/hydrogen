// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as StandardEventsModule from "../../../vendor/standard-events";
import type { ShopifyRouteTemplates } from "../standard-routes/index";
import { assert } from "../test-utils";
import { SHOPIFY_PERF_KIT_SCRIPT_ID } from "./constants";
import { configureShopifyRouting } from "./global";
import { initializeShopifyPageViewEvents } from "./page-view";

class TestPageViewEvent extends Event {
  page: { template: string; title: string; url: string };

  constructor({ page }: { page: TestPageViewEvent["page"] }) {
    super("shopify:page:view");
    this.page = page;
  }
}

const importStandardEvents = vi.fn(async () => ({
  PageViewEvent: TestPageViewEvent as typeof StandardEventsModule.PageViewEvent,
}));
let cleanup: (() => void) | undefined;
let pageViews: TestPageViewEvent[];
let readyState: DocumentReadyState;

function collectPageView(event: Event) {
  pageViews.push(event as TestPageViewEvent);
}

function initialize() {
  cleanup = initializeShopifyPageViewEvents(importStandardEvents);
}

async function flushPageViews() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

const pageViewUrls = () => pageViews.map((event) => event.page.url);
const absolute = (path: string) => new URL(path, window.location.origin).href;

describe("Shopify page view events", () => {
  beforeEach(() => {
    importStandardEvents.mockClear();
    pageViews = [];
    readyState = "complete";
    document.addEventListener("shopify:page:view", collectPageView);
    vi.spyOn(document, "readyState", "get").mockImplementation(() => readyState);
    document.head.innerHTML = "";
    document.title = "Hydrogen";
    window.history.replaceState({}, "", "/");
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    (window as any).Shopify = {
      routes: {
        root: "/",
        match: vi.fn((url: string) =>
          new URL(url, window.location.origin).pathname === "/"
            ? { route: "index" as const, pageTemplateName: "index" as const, params: {} }
            : null,
        ),
      },
    };
    delete (window as any).navigation;
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    document.removeEventListener("shopify:page:view", collectPageView);
    vi.restoreAllMocks();
  });

  it("emits the initial root page as index and configures PerfKit", async () => {
    readyState = "loading";
    const perfKit = document.createElement("script");
    perfKit.id = SHOPIFY_PERF_KIT_SCRIPT_ID;
    document.head.append(perfKit);

    initialize();
    expect(pageViews).toHaveLength(0);
    expect(perfKit.dataset.pageType).toBe("index");

    document.dispatchEvent(new Event("DOMContentLoaded"));
    await flushPageViews();

    expect(pageViews).toHaveLength(1);
    expect(pageViews[0]?.page).toEqual({
      template: "index",
      title: "Hydrogen",
      url: window.location.href,
    });
  });

  it("uses the matched Shopify route for SPA page views", async () => {
    const shopify = window.Shopify;
    assert(shopify, "Expected Shopify globals to be configured");
    shopify.routes.match = vi.fn((url: string) =>
      url.includes("/products/")
        ? {
            route: "productInCollection" as const,
            pageTemplateName: "product" as const,
            params: { collectionHandle: "winter", productHandle: "snowboard" },
            standardPathname: "/collections/winter/products/snowboard",
            templates: {
              standard: "/collections/:collectionHandle/products/:productHandle",
              custom: "/collections/:collectionHandle/products/:productHandle",
            },
          }
        : null,
    );
    initialize();
    await flushPageViews();
    pageViews.length = 0;

    document.title = "Snowboard";
    window.history.pushState({}, "", "/products/snowboard");
    await flushPageViews();

    expect(pageViews).toHaveLength(1);
    expect(pageViews[0]?.page).toEqual({
      template: "product",
      title: "Snowboard",
      url: window.location.href,
    });
  });

  it("prefers Navigation API currententrychange events when available", async () => {
    const navigation = new EventTarget();
    Object.defineProperty(window, "navigation", { configurable: true, value: navigation });
    initialize();
    await flushPageViews();
    pageViews.length = 0;

    window.history.pushState({}, "", "/next");
    navigation.dispatchEvent(new Event("currententrychange"));
    await flushPageViews();

    expect(pageViews).toHaveLength(1);
    expect(pageViews[0]?.page.template).toBe("unknown");
  });

  it("ignores state and hash-only history changes", async () => {
    initialize();
    await flushPageViews();
    pageViews.length = 0;

    window.history.replaceState({ state: true }, "", window.location.href);
    window.history.pushState({}, "", "/#details");
    await flushPageViews();

    expect(pageViews).toHaveLength(0);
  });

  it("ignores a query replaced in place", async () => {
    initialize();
    await flushPageViews();
    pageViews.length = 0;

    window.history.replaceState({}, "", "/?Size=m");
    await flushPageViews();

    expect(pageViews).toHaveLength(0);
  });

  it("ignores a query replaced in place with the Navigation API", async () => {
    const navigation = new EventTarget();
    Object.defineProperty(window, "navigation", { configurable: true, value: navigation });
    initialize();
    await flushPageViews();
    pageViews.length = 0;

    window.history.replaceState({}, "", "/?Size=m");
    navigation.dispatchEvent(new Event("currententrychange"));
    await flushPageViews();

    expect(pageViews).toHaveLength(0);
  });

  describe("with the Shopify routes", () => {
    async function initializeAt(
      path: string,
      routes: ShopifyRouteTemplates = { product: "/p/:productHandle" },
    ) {
      window.history.replaceState({}, "", path);
      configureShopifyRouting({ routes });
      initialize();
      await flushPageViews();
      pageViews.length = 0;
    }

    it("ignores a selected variant, pushed or replaced", async () => {
      await initializeAt("/products/snowboard");

      window.history.pushState({}, "", "/products/snowboard?Size=m");
      await flushPageViews();
      window.history.replaceState({}, "", "/products/snowboard?Size=l");
      await flushPageViews();

      expect(pageViews).toHaveLength(0);
    });

    it("ignores collection filters, sort and pagination, pushed or replaced", async () => {
      await initializeAt("/collections/winter");

      window.history.pushState({}, "", "/collections/winter?filter.v.availability=1");
      await flushPageViews();
      window.history.replaceState(
        {},
        "",
        "/collections/winter?filter.v.availability=1&sort_by=price-ascending",
      );
      await flushPageViews();
      window.history.pushState({}, "", "/collections/winter?after=cursor");
      await flushPageViews();

      expect(pageViews).toHaveLength(0);
    });

    it("ignores a query on a path of the configured route templates", async () => {
      await initializeAt("/p/snowboard");

      window.history.pushState({}, "", "/p/snowboard?Size=m");
      await flushPageViews();

      expect(pageViews).toHaveLength(0);
    });

    it("emits a page view for a new search term only", async () => {
      await initializeAt("/search?q=skis");

      window.history.pushState({}, "", "/search?q=boots");
      await flushPageViews();
      window.history.replaceState({}, "", "/search?q=boots&filter.v.availability=1");
      await flushPageViews();

      expect(pageViewUrls()).toEqual([absolute("/search?q=boots")]);
    });

    it("emits a page view for a new search term on a configured search path that a page matches", async () => {
      await initializeAt("/pages/search?q=skis", { search: "/pages/search" });

      window.history.pushState({}, "", "/pages/search?q=boots");
      await flushPageViews();
      window.history.replaceState({}, "", "/pages/search?q=boots&filter.v.availability=1");
      await flushPageViews();

      expect(pageViewUrls()).toEqual([absolute("/pages/search?q=boots")]);
    });

    it("emits a page view for a new search term on a localized configured search path", async () => {
      const shopify = window.Shopify;
      assert(shopify, "Expected Shopify globals to be configured");
      shopify.routes.root = "/fr/";
      await initializeAt("/fr/pages/search/?q=skis", { search: "/pages/search" });

      window.history.pushState({}, "", "/fr/pages/search/?q=boots");
      await flushPageViews();

      expect(pageViewUrls()).toEqual([absolute("/fr/pages/search/?q=boots")]);
    });

    it("ignores a query on another page when a page path is the configured search path", async () => {
      await initializeAt("/pages/about", { search: "/pages/search" });

      window.history.pushState({}, "", "/pages/about?q=skis");
      await flushPageViews();

      expect(pageViews).toHaveLength(0);
    });

    it("emits a page view for a query change on a path that matches no route", async () => {
      await initializeAt("/next");

      window.history.replaceState({}, "", "/next?tab=2");
      await flushPageViews();

      expect(pageViewUrls()).toEqual([absolute("/next?tab=2")]);
    });

    it("emits a page view for another path, pushed, replaced or traversed", async () => {
      // The browser changes the URL before it dispatches popstate, so the test changes it with the
      // method that the page view code doesn't observe.
      const changeUrlLikeTheBrowser = window.history.replaceState.bind(window.history);
      await initializeAt("/products/snowboard");

      window.history.pushState({}, "", "/collections/winter");
      await flushPageViews();
      window.history.replaceState({}, "", "/products/skis");
      await flushPageViews();
      changeUrlLikeTheBrowser({}, "", "/collections/winter?filter.v.availability=1");
      window.dispatchEvent(new PopStateEvent("popstate"));
      await flushPageViews();

      expect(pageViewUrls()).toEqual([
        absolute("/collections/winter"),
        absolute("/products/skis"),
        absolute("/collections/winter?filter.v.availability=1"),
      ]);
    });
  });

  it("initializes only once", () => {
    initialize();
    const firstCleanup = cleanup;
    initialize();

    expect(cleanup).toBe(firstCleanup);
    expect(importStandardEvents).toHaveBeenCalledTimes(1);
  });
});
