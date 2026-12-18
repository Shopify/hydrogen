import { describe, expect, it } from "vitest";

import {
  createShopifyRouteTemplates,
  defineShopifyRouteTemplates,
  getStandardRoute,
} from "./index";
import { matchStandardRouteUrl, resolveStandardRouteUrl } from "./standard-routes/index";
import {
  applyI18nPathPrefix,
  normalizePathPrefix,
  prependPathPrefix,
} from "./standard-routes/path";

const SHOPIFY_DEFAULT_ROUTE_TEMPLATES = {
  product: "/products/:productHandle",
  collection: "/collections/:collectionHandle",
  collectionList: "/collections",
  page: "/pages/:pageHandle",
  policy: "/policies/:policyHandle",
  blog: "/blogs/:blogHandle",
  article: "/blogs/:blogHandle/:articleHandle",
  productInCollection: "/collections/:collectionHandle/products/:productHandle",
  cart: "/cart",
  search: "/search",
};

describe("standard routes", () => {
  it("returns Shopify's default template for each route that you leave out", () => {
    const routes = { product: "/p/:productHandle" } as const;

    expect(defineShopifyRouteTemplates({})).toEqual(SHOPIFY_DEFAULT_ROUTE_TEMPLATES);
    expect(defineShopifyRouteTemplates(routes)).toEqual({
      ...SHOPIFY_DEFAULT_ROUTE_TEMPLATES,
      product: "/p/:productHandle",
    });
    expect(routes).toEqual({ product: "/p/:productHandle" });
  });

  it("returns the same templates from the deprecated createShopifyRouteTemplates", () => {
    expect(createShopifyRouteTemplates({})).toEqual(SHOPIFY_DEFAULT_ROUTE_TEMPLATES);
    expect(createShopifyRouteTemplates({ collection: "/c/:collectionHandle" })).toEqual({
      ...SHOPIFY_DEFAULT_ROUTE_TEMPLATES,
      collection: "/c/:collectionHandle",
    });
  });

  it("does not resolve routes that keep Shopify's default template", () => {
    const routeTemplates = defineShopifyRouteTemplates({ product: "/p/:productHandle" });

    expect(resolveStandardRouteUrl({ routeTemplates, url: "/products" })).toBe("/products");
    expect(resolveStandardRouteUrl({ routeTemplates, url: "/collections/snow+board" })).toBe(
      "/collections/snow+board",
    );
    expect(resolveStandardRouteUrl({ routeTemplates, url: "/products/snow+board" })).toBe(
      "/p/snow%2Bboard",
    );
    expect(
      resolveStandardRouteUrl({
        routeTemplates: defineShopifyRouteTemplates({ collectionList: "/collections" }),
        url: "/products",
      }),
    ).toBe("/products");
  });

  it("builds default Shopify standard routes", () => {
    const routeTemplates = defineShopifyRouteTemplates({});

    expect(getStandardRoute(routeTemplates, "product", { productHandle: "snow board" })).toBe(
      "/products/snow%20board",
    );
    expect(
      getStandardRoute(routeTemplates, "productInCollection", {
        collectionHandle: "winter",
        productHandle: "snowboard",
      }),
    ).toBe("/collections/winter/products/snowboard");
    expect(getStandardRoute(routeTemplates, "cart", {})).toBe("/cart");
    expect(getStandardRoute(routeTemplates, "collectionList", {})).toBe("/collections");
    expect(getStandardRoute(routeTemplates, "policy", { policyHandle: "privacy-policy" })).toBe(
      "/policies/privacy-policy",
    );
    expect(getStandardRoute(routeTemplates, "search", {})).toBe("/search");
  });

  it("builds configured standard routes", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      article: "/journal/:blogHandle/:articleHandle",
      cart: "/basket",
      collectionList: "/catalog",
      policy: "/legal/:policyHandle",
      product: "/p/:productHandle",
      search: "/find",
    });

    expect(
      getStandardRoute(
        routeTemplates,
        "article",
        { articleHandle: "waxing guide", blogHandle: "news" },
        { pathPrefix: "/fr-ca" },
      ),
    ).toBe("/fr-ca/journal/news/waxing%20guide");
    expect(getStandardRoute(routeTemplates, "collection", { collectionHandle: "winter" })).toBe(
      "/collections/winter",
    );
    expect(getStandardRoute(routeTemplates, "cart", {})).toBe("/basket");
    expect(getStandardRoute(routeTemplates, "collectionList", {})).toBe("/catalog");
    expect(getStandardRoute(routeTemplates, "policy", { policyHandle: "refund-policy" })).toBe(
      "/legal/refund-policy",
    );
    expect(getStandardRoute(routeTemplates, "search", {})).toBe("/find");
  });

  it("fills configured templates with encoded handles", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      collection: "/c/:collectionHandle",
      product: "/shop/:productHandle/details",
    });

    expect(getStandardRoute(routeTemplates, "collection", { collectionHandle: "été&co's" })).toBe(
      "/c/%C3%A9t%C3%A9%26co's",
    );
    expect(getStandardRoute(routeTemplates, "product", { productHandle: "a/b?c#d" })).toBe(
      "/shop/a%2Fb%3Fc%23d/details",
    );
  });

  it("resolves standard route URLs to configured route templates", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      product: "/p/:productHandle",
    });

    expect(
      resolveStandardRouteUrl({
        routeTemplates,
        url: "/products/snow board?variant=1#reviews",
      }),
    ).toBe("/p/snow%20board?variant=1#reviews");
  });

  it("matches configured route templates", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      article: "/journal/:blogHandle/:articleHandle",
      product: "/p/:productHandle",
    });

    expect(matchStandardRouteUrl({ routeTemplates, url: "/p/snow board?variant=1" })).toEqual({
      route: "product",
      pageTemplateName: "product",
      params: { productHandle: "snow board" },
      standardPathname: "/products/snow%20board",
      templates: {
        standard: "/products/:productHandle",
        custom: "/p/:productHandle",
      },
    });
    expect(
      matchStandardRouteUrl({
        routeTemplates,
        url: "/journal/news/waxing guide",
      }),
    ).toEqual({
      route: "article",
      pageTemplateName: "article",
      params: { blogHandle: "news", articleHandle: "waxing guide" },
      standardPathname: "/blogs/news/waxing%20guide",
      templates: {
        standard: "/blogs/:blogHandle/:articleHandle",
        custom: "/journal/:blogHandle/:articleHandle",
      },
    });
  });

  it("matches default standard routes even when custom templates are configured", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      product: "/p/:productHandle",
    });

    expect(matchStandardRouteUrl({ routeTemplates, url: "/products/snowboard" })).toEqual({
      route: "product",
      pageTemplateName: "product",
      params: { productHandle: "snowboard" },
      standardPathname: "/products/snowboard",
      templates: {
        standard: "/products/:productHandle",
        custom: "/p/:productHandle",
      },
    });
    expect(matchStandardRouteUrl({ routeTemplates, url: "/collections/winter" })).toEqual({
      route: "collection",
      pageTemplateName: "collection",
      params: { collectionHandle: "winter" },
      standardPathname: "/collections/winter",
      templates: {
        standard: "/collections/:collectionHandle",
        custom: "/collections/:collectionHandle",
      },
    });
  });

  it("prefers Shopify default route identities over overlapping configured templates", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      policy: "/pages/:policyHandle",
      productInCollection: "/products/:productHandle",
    });

    expect(matchStandardRouteUrl({ routeTemplates, url: "/pages/privacy-policy" })).toMatchObject({
      route: "page",
      pageTemplateName: "page",
      params: { pageHandle: "privacy-policy" },
    });
    expect(matchStandardRouteUrl({ routeTemplates, url: "/products/snowboard" })).toMatchObject({
      route: "product",
      pageTemplateName: "product",
      params: { productHandle: "snowboard" },
    });
  });

  it("gives a collection-scoped product match without a collection handle the product's standard path", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      productInCollection: "/shop/:productHandle",
    });

    expect(
      matchStandardRouteUrl({ routeTemplates, pathPrefix: "/fr-ca", url: "/fr-ca/shop/snowboard" }),
    ).toEqual({
      route: "productInCollection",
      pageTemplateName: "product",
      params: { productHandle: "snowboard" },
      standardPathname: "/fr-ca/products/snowboard",
      templates: {
        standard: "/products/:productHandle",
        custom: "/shop/:productHandle",
      },
    });
  });

  it("matches the root as the index route", () => {
    const routeTemplates = defineShopifyRouteTemplates({ collectionList: "/" });

    expect(resolveStandardRouteUrl({ routeTemplates, url: "/collections" })).toBe("/");

    expect(matchStandardRouteUrl({ routeTemplates, url: "/" })).toEqual({
      route: "index",
      pageTemplateName: "index",
      params: {},
      standardPathname: "/",
      templates: { standard: "/", custom: "/" },
    });
    expect(
      matchStandardRouteUrl({
        pathPrefix: "/fr-ca/",
        routeTemplates,
        url: "/fr-ca/",
      }),
    ).toEqual({
      route: "index",
      pageTemplateName: "index",
      params: {},
      standardPathname: "/fr-ca/",
      templates: { standard: "/", custom: "/" },
    });
  });

  it.each([
    {
      url: "/cart",
      expected: { route: "cart", pageTemplateName: "cart", params: {} },
    },
    {
      url: "/search?q=snowboard",
      expected: { route: "search", pageTemplateName: "search", params: {} },
    },
    {
      url: "/collections",
      expected: {
        route: "collectionList",
        pageTemplateName: "list-collections",
        params: {},
      },
    },
    {
      url: "/products",
      expected: {
        route: "collectionList",
        pageTemplateName: "list-collections",
        params: {},
      },
    },
    {
      url: "/policies/privacy-policy",
      expected: {
        route: "policy",
        pageTemplateName: "policy",
        params: { policyHandle: "privacy-policy" },
      },
    },
  ] as const)("matches the Liquid page template for $url", ({ url, expected }) => {
    const routeTemplates = defineShopifyRouteTemplates({});

    expect(matchStandardRouteUrl({ routeTemplates, url })).toMatchObject(expected);
  });

  it("matches configured storefront utility routes", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      cart: "/basket",
      collectionList: "/catalog",
      policy: "/legal/:policyHandle",
      search: "/find",
    });

    expect(matchStandardRouteUrl({ routeTemplates, url: "/basket" })).toMatchObject({
      route: "cart",
      pageTemplateName: "cart",
      params: {},
    });
    expect(matchStandardRouteUrl({ routeTemplates, url: "/catalog" })).toMatchObject({
      route: "collectionList",
      pageTemplateName: "list-collections",
      params: {},
    });
    expect(matchStandardRouteUrl({ routeTemplates, url: "/legal/terms-of-service" })).toMatchObject(
      {
        route: "policy",
        pageTemplateName: "policy",
        params: { policyHandle: "terms-of-service" },
      },
    );
    expect(matchStandardRouteUrl({ routeTemplates, url: "/find?q=snowboard" })).toMatchObject({
      route: "search",
      pageTemplateName: "search",
      params: {},
    });
  });

  it("resolves canonical and legacy collection-listing routes", () => {
    const routeTemplates = defineShopifyRouteTemplates({ collectionList: "/catalog" });

    expect(resolveStandardRouteUrl({ routeTemplates, url: "/collections" })).toBe("/catalog");
    expect(resolveStandardRouteUrl({ routeTemplates, url: "/products" })).toBe("/catalog");
    expect(matchStandardRouteUrl({ routeTemplates, url: "/products" })).toEqual({
      route: "collectionList",
      pageTemplateName: "list-collections",
      params: {},
      standardPathname: "/collections",
      templates: {
        standard: "/collections",
        custom: "/catalog",
      },
    });
  });

  it("resolves standard route URLs with an i18n path prefix", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      article: "/journal/:blogHandle/:articleHandle",
    });

    expect(
      resolveStandardRouteUrl({
        pathPrefix: "/fr-ca/",
        routeTemplates,
        url: "/fr-ca/blogs/news/waxing guide",
      }),
    ).toBe("/fr-ca/journal/news/waxing%20guide");
  });

  it("matches route templates with an i18n path prefix", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      productInCollection: "/c/:collectionHandle/p/:productHandle",
    });

    expect(
      matchStandardRouteUrl({
        pathPrefix: "/fr-ca/",
        routeTemplates,
        url: "/fr-ca/c/winter/p/snowboard",
      }),
    ).toEqual({
      route: "productInCollection",
      pageTemplateName: "product",
      params: { collectionHandle: "winter", productHandle: "snowboard" },
      standardPathname: "/fr-ca/collections/winter/products/snowboard",
      templates: {
        standard: "/collections/:collectionHandle/products/:productHandle",
        custom: "/c/:collectionHandle/p/:productHandle",
      },
    });
  });

  it("preserves URLs without matching route templates", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      product: "/p/:productHandle",
    });

    expect(resolveStandardRouteUrl({ routeTemplates, url: "/collections/winter" })).toBe(
      "/collections/winter",
    );
    expect(
      resolveStandardRouteUrl({
        baseUrl: "https://shop.example",
        routeTemplates,
        url: "https://cdn.example/products/snowboard",
      }),
    ).toBe("https://cdn.example/products/snowboard");
  });

  it("normalizes path prefixes with surrounding whitespace", () => {
    expect(normalizePathPrefix(" /fr-ca/ ")).toBe("/fr-ca");
    expect(normalizePathPrefix("  ")).toBe("");
    expect(normalizePathPrefix(undefined)).toBe("");
    expect(prependPathPrefix("/products", " /fr-ca/ ")).toBe("/fr-ca/products");
  });

  it.each([
    { url: "/api/cart", pathPrefix: "/fr-ca", expected: "/fr-ca/api/cart" },
    { url: "/api/cart?step=1", pathPrefix: " /fr-ca/ ", expected: "/fr-ca/api/cart?step=1" },
    { url: "/api/cart", pathPrefix: "", expected: "/api/cart" },
    { url: "/api/cart", pathPrefix: undefined, expected: "/api/cart" },
    { url: "/fr-ca/api/cart", pathPrefix: "/fr-ca", expected: "/fr-ca/api/cart" },
    { url: "/fr-ca?step=1", pathPrefix: "/fr-ca", expected: "/fr-ca/?step=1" },
    { url: "/fr-ca#top", pathPrefix: "/fr-ca", expected: "/fr-ca/#top" },
    {
      url: "https://cart.example/api/cart",
      pathPrefix: "/fr-ca",
      expected: "https://cart.example/api/cart",
    },
    { url: "//cart.example/api/cart", pathPrefix: "/fr-ca", expected: "//cart.example/api/cart" },
    { url: "api/cart", pathPrefix: "/fr-ca", expected: "api/cart" },
  ])(
    "puts the request URL $url under the locale path prefix $pathPrefix as $expected",
    ({ url, pathPrefix, expected }) => {
      expect(applyI18nPathPrefix(url, pathPrefix)).toBe(expected);
    },
  );

  it("does not match external or unknown URLs", () => {
    const routeTemplates = defineShopifyRouteTemplates({
      product: "/p/:productHandle",
    });

    expect(matchStandardRouteUrl({ routeTemplates, url: "/unknown?q=snow" })).toBeNull();
    expect(
      matchStandardRouteUrl({
        baseUrl: "https://shop.example",
        routeTemplates,
        url: "https://cdn.example/products/snowboard",
      }),
    ).toBeNull();
  });

  it("matches paths with long runs of slashes in linear time", () => {
    const routeTemplates = defineShopifyRouteTemplates({});
    const slashes = "/".repeat(65_536);
    const start = performance.now();

    expect(matchStandardRouteUrl({ routeTemplates, url: `/products/a${slashes}b` })).toBeNull();
    expect(matchStandardRouteUrl({ routeTemplates, url: `/products/a${slashes}` })).toMatchObject({
      params: { productHandle: "a" },
    });
    // The quadratic regex took over a second here; the loop takes well under a millisecond.
    expect(performance.now() - start).toBeLessThan(100);
  });
});
