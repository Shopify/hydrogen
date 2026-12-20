import type {
  ShopifyRouteTemplates,
  ShopifyRouteTemplatesWithDefaults,
  StandardRouteName,
  StandardRouteParamName,
} from "./types";

type DefaultStandardRoutes = {
  [Route in StandardRouteName]: readonly [
    NonNullable<ShopifyRouteTemplates[Route]>,
    ...NonNullable<ShopifyRouteTemplates[Route]>[],
  ];
};

const STANDARD_ROUTE_PARAM_NAMES = [
  "articleHandle",
  "blogHandle",
  "collectionHandle",
  "pageHandle",
  "policyHandle",
  "productHandle",
] as const satisfies readonly StandardRouteParamName[];

export const DEFAULT_STANDARD_ROUTES = {
  product: ["/products/:productHandle"],
  collection: ["/collections/:collectionHandle"],
  collectionList: ["/collections", "/products"],
  page: ["/pages/:pageHandle"],
  policy: ["/policies/:policyHandle"],
  blog: ["/blogs/:blogHandle"],
  article: ["/blogs/:blogHandle/:articleHandle"],
  productInCollection: ["/collections/:collectionHandle/products/:productHandle"],
  cart: ["/cart"],
  search: ["/search"],
} as const satisfies DefaultStandardRoutes;

export function isStandardRouteParamName(name: string): name is StandardRouteParamName {
  return STANDARD_ROUTE_PARAM_NAMES.some((paramName) => paramName === name);
}

export function isStandardRouteName(name: string): name is StandardRouteName {
  return Object.hasOwn(DEFAULT_STANDARD_ROUTES, name);
}

/**
 * Returns every standard route's template: the app's template for each route that sets one, and
 * Shopify's default for the others. Only own string values count, because templates are only
 * type-checked and the manifest publishes the result.
 */
export function withDefaultRouteTemplates<TRoutes extends ShopifyRouteTemplates>(
  routeTemplates: TRoutes,
): ShopifyRouteTemplatesWithDefaults<TRoutes>;
export function withDefaultRouteTemplates(
  routeTemplates: ShopifyRouteTemplates,
): ShopifyRouteTemplatesWithDefaults {
  return {
    product: templateOrDefault(routeTemplates, "product"),
    collection: templateOrDefault(routeTemplates, "collection"),
    collectionList: templateOrDefault(routeTemplates, "collectionList"),
    page: templateOrDefault(routeTemplates, "page"),
    policy: templateOrDefault(routeTemplates, "policy"),
    blog: templateOrDefault(routeTemplates, "blog"),
    article: templateOrDefault(routeTemplates, "article"),
    productInCollection: templateOrDefault(routeTemplates, "productInCollection"),
    cart: templateOrDefault(routeTemplates, "cart"),
    search: templateOrDefault(routeTemplates, "search"),
  };
}

function templateOrDefault<Route extends StandardRouteName>(
  routeTemplates: ShopifyRouteTemplates,
  route: Route,
): NonNullable<ShopifyRouteTemplates[Route]> {
  const template = Object.hasOwn(routeTemplates, route) ? routeTemplates[route] : undefined;
  const defaults: DefaultStandardRoutes = DEFAULT_STANDARD_ROUTES;
  return typeof template === "string" ? template : defaults[route][0];
}

/**
 * Returns the app's template for a route, or `undefined` when the route keeps Shopify's default
 * template. `defineShopifyRouteTemplates` fills in the default for each route that the app leaves
 * out, so a route that holds its default is not customized.
 */
export function getCustomRouteTemplate(
  routeTemplates: ShopifyRouteTemplates,
  route: StandardRouteName,
): string | undefined {
  const template = routeTemplates[route];
  return template === DEFAULT_STANDARD_ROUTES[route][0] ? undefined : template;
}
