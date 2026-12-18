import { describe, expectTypeOf, it } from "vitest";

import {
  createShopifyRouteTemplates,
  defineShopifyRouteTemplates,
  getStandardRoute,
  type ShopifyRouteTemplates,
  type StandardRouteHandles,
  type StandardRouteName,
  type StandardRouteOptions,
} from "./index";

describe("ShopifyRouteTemplates types", () => {
  it("accepts templates with required placeholders", () => {
    const routes = defineShopifyRouteTemplates({
      article: "/articles/:articleHandle/from/:blogHandle",
      blog: "/journal/:blogHandle",
      cart: "/basket",
      collection: "/c/:collectionHandle",
      collectionList: "/catalog",
      page: "/content/:pageHandle",
      policy: "/legal/:policyHandle",
      product: "/p/:productHandle",
      productInCollection: "/p/:productHandle/in/:collectionHandle",
      search: "/find",
    });
    const canonicalProductRoutes = defineShopifyRouteTemplates({
      productInCollection: "/p/:productHandle",
    });

    expectTypeOf(routes).toMatchTypeOf<ShopifyRouteTemplates>();
    expectTypeOf(canonicalProductRoutes).toMatchTypeOf<ShopifyRouteTemplates>();
    expectTypeOf(routes.product).toEqualTypeOf<"/p/:productHandle">();
    void routes;
    void canonicalProductRoutes;
  });

  it("returns every standard route, typed with the template that each route holds", () => {
    const defaultRoutes = defineShopifyRouteTemplates({});
    const customRoutes = defineShopifyRouteTemplates({ product: "/p/:productHandle" });
    const deprecatedRoutes = createShopifyRouteTemplates({ product: "/p/:productHandle" });
    const untypedRoutes: ShopifyRouteTemplates = {};
    const widenedRoutes = defineShopifyRouteTemplates(untypedRoutes);

    expectTypeOf(defaultRoutes).toMatchTypeOf<Required<ShopifyRouteTemplates>>();
    expectTypeOf(customRoutes).toMatchTypeOf<Required<ShopifyRouteTemplates>>();
    expectTypeOf(widenedRoutes).toMatchTypeOf<Required<ShopifyRouteTemplates>>();

    expectTypeOf(defaultRoutes.product).toBeString();
    expectTypeOf(defaultRoutes.product).toEqualTypeOf<"/products/:productHandle">();
    expectTypeOf(customRoutes.product).toBeString();
    expectTypeOf(customRoutes.product).toEqualTypeOf<"/p/:productHandle">();
    expectTypeOf(customRoutes.collection).toEqualTypeOf<"/collections/:collectionHandle">();
    expectTypeOf(deprecatedRoutes.product).toEqualTypeOf<"/p/:productHandle">();
    expectTypeOf(widenedRoutes.product).toEqualTypeOf<
      NonNullable<ShopifyRouteTemplates["product"]>
    >();
  });

  it("keeps the templates of each member of a union of route templates", () => {
    const productRoutes: { product: "/p/:productHandle" } = { product: "/p/:productHandle" };
    const cartRoutes: { cart: "/basket" } = { cart: "/basket" };
    const pickRoutes = (useProductRoutes: boolean) =>
      useProductRoutes ? productRoutes : cartRoutes;
    const routes = defineShopifyRouteTemplates(pickRoutes(true));

    expectTypeOf(routes.product).toEqualTypeOf<
      "/p/:productHandle" | "/products/:productHandle"
    >();
    expectTypeOf(routes.cart).toEqualTypeOf<"/basket" | "/cart">();
    expectTypeOf(routes.collection).toEqualTypeOf<"/collections/:collectionHandle">();
  });

  it("rejects templates without the required placeholders", () => {
    const routes = defineShopifyRouteTemplates({
      // @ts-expect-error product routes must include :productHandle
      product: "/p/:productHandler",
      // @ts-expect-error collection routes must include :collectionHandle
      collection: "/c/:handle",
      // @ts-expect-error page routes must start with /
      page: "content/:pageHandle",
      // @ts-expect-error article routes must include :blogHandle and :articleHandle
      article: "/articles/:articleHandle",
      // @ts-expect-error product-in-collection routes must include :productHandle
      productInCollection: "/c/:collectionHandle",
      // @ts-expect-error policy routes must include :policyHandle
      policy: "/legal/:handle",
      // @ts-expect-error static routes must start with /
      cart: "basket",
      // @ts-expect-error static routes must start with /
      collectionList: "catalog",
      // @ts-expect-error static routes must start with /
      search: "find",
    });

    void routes;
  });

  it("requires params for the selected standard route", () => {
    const routes = defineShopifyRouteTemplates({
      article: "/articles/:articleHandle/from/:blogHandle",
      product: "/p/:productHandle",
    });
    const defaultRoutes = defineShopifyRouteTemplates({});

    const productUrl = getStandardRoute(routes, "product", { productHandle: "snowboard" });
    const collectionUrl = getStandardRoute(defaultRoutes, "collection", {
      collectionHandle: "winter",
    });
    const policyUrl = getStandardRoute(routes, "policy", { policyHandle: "privacy-policy" });
    const cartUrl = getStandardRoute(routes, "cart", {});

    expectTypeOf(productUrl).toBeString();
    expectTypeOf(collectionUrl).toBeString();
    expectTypeOf(policyUrl).toBeString();
    expectTypeOf(cartUrl).toBeString();

    // @ts-expect-error product routes require productHandle.
    getStandardRoute(routes, "product", { collectionHandle: "winter" });
    // @ts-expect-error article routes require blogHandle and articleHandle.
    getStandardRoute(routes, "article", { articleHandle: "guide" });
    // @ts-expect-error policy routes require policyHandle.
    getStandardRoute(routes, "policy", { pageHandle: "privacy-policy" });
    // @ts-expect-error cart routes have no parameters.
    getStandardRoute(routes, "cart", { productHandle: "snowboard" });
  });

  it("requires the params of each route in a union of routes", () => {
    const routes = defineShopifyRouteTemplates({ collection: "/c/:collectionHandle" });
    const isCollection = Math.random() > 0.5;
    const isCart = Math.random() > 0.5;

    expectTypeOf(
      getStandardRoute(routes, isCollection ? "collection" : "product", {
        collectionHandle: "winter",
        productHandle: "snowboard",
      }),
    ).toBeString();
    expectTypeOf(
      getStandardRoute(routes, isCart ? "cart" : "product", { productHandle: "snowboard" }),
    ).toBeString();

    // @ts-expect-error the collection route also requires collectionHandle.
    getStandardRoute(routes, isCollection ? "collection" : "product", { productHandle: "winter" });
    // @ts-expect-error a route name of any type requires the handles of every route.
    getStandardRoute(routes, "product" as StandardRouteName, { productHandle: "snowboard" });
  });

  it("types an app's own route helper with the exported route types", () => {
    const routes = defineShopifyRouteTemplates({ product: "/p/:productHandle" });

    function link<TRoute extends StandardRouteName>(
      route: TRoute,
      params: StandardRouteHandles<TRoute>,
      options?: StandardRouteOptions,
    ) {
      return getStandardRoute(routes, route, params, options);
    }

    expectTypeOf(link("product", { productHandle: "snowboard" }, { pathPrefix: "/fr-ca" })).toBeString();
    expectTypeOf(link("cart", {})).toBeString();

    // @ts-expect-error product routes require productHandle.
    link("product", { collectionHandle: "winter" });
    // @ts-expect-error the collection route also requires collectionHandle.
    link(Math.random() > 0.5 ? "collection" : "product", { productHandle: "winter" });
    // @ts-expect-error the options take only pathPrefix.
    link("cart", {}, { prefix: "/fr-ca" });
  });
});
