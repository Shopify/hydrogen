import {
  DEFAULT_STANDARD_ROUTES,
  isStandardRouteParamName,
  withDefaultRouteTemplates,
} from "./defaults";
import { prependPathPrefix } from "./path";
import type {
  ShopifyRouteTemplates,
  ShopifyRouteTemplatesWithDefaults,
  StandardRouteName,
  StandardRouteOptions,
  StandardRouteParams,
  StandardRouteParamsByName,
} from "./types";

/**
 * Tells Hydrogen where your app serves products, collections, and other Shopify resources. Pass
 * the returned object to `handleShopifyRoutes`, `handleShopifyRedirects`, the `ShopifyScripts` `routes`
 * option, and the predictive search URL helpers.
 *
 * Add a key only for a route that your app serves at a non-standard path. Pass an empty object when
 * your app serves every route at its default path. Each template starts with `/` and includes the
 * handle placeholders for its route. Leave the locale path prefix out of templates. Hydrogen's
 * redirect and URL helpers add the prefix for you.
 *
 * The function returns a new object with every standard route. A key that you set keeps your
 * template, and a key that you leave out holds Shopify's default template, such as
 * `/products/:productHandle`. Each value is a pathname template, not a URL. To build a link,
 * replace each placeholder with the encoded handle and add the locale path prefix. Hydrogen
 * redirects Shopify's default path of a route only when the route's template is not Shopify's
 * default. TypeScript checks the shape of each template.
 *
 * @param routes The non-standard paths that your app serves, keyed by standard route name.
 * @returns The template of every standard route, typed for Hydrogen's route, redirect, and URL helpers.
 * @example
 * ```ts
 * const routeTemplates = defineShopifyRouteTemplates({
 *   product: "/p/:productHandle",
 *   collection: "/c/:collectionHandle",
 *   article: "/journal/:blogHandle/:articleHandle",
 *   cart: "/basket",
 *   policy: "/legal/:policyHandle",
 * });
 *
 * routeTemplates.product; // "/p/:productHandle"
 * routeTemplates.search; // "/search", Shopify's default
 * ```
 * @publicDocs
 */
export function defineShopifyRouteTemplates<const TRoutes extends ShopifyRouteTemplates>(
  routes: TRoutes,
): ShopifyRouteTemplatesWithDefaults<TRoutes> {
  return withDefaultRouteTemplates(routes);
}

/**
 * @deprecated Renamed to `defineShopifyRouteTemplates`. This alias will be removed in the next
 * major release.
 */
export function createShopifyRouteTemplates<const TRoutes extends ShopifyRouteTemplates>(
  routes: TRoutes,
): ShopifyRouteTemplatesWithDefaults<TRoutes> {
  return defineShopifyRouteTemplates(routes);
}

export function getStandardRoute<const TRoute extends StandardRouteName>(
  routeTemplates: ShopifyRouteTemplates,
  route: TRoute,
  params: StandardRouteParamsByName[TRoute],
  options: StandardRouteOptions = {},
): string {
  const target = routeTemplates[route] ?? DEFAULT_STANDARD_ROUTES[route][0];

  return buildStandardRouteTarget(target, params, options.pathPrefix);
}

/**
 * Builds a pathname from a route template, handle params, and optional i18n path prefix.
 */
export function buildStandardRouteTarget(
  template: string,
  params: StandardRouteParams,
  pathPrefix: string | undefined,
): string {
  return prependPathPrefix(interpolateRouteTemplate(template, params), pathPrefix);
}

function interpolateRouteTemplate(template: string, params: StandardRouteParams): string {
  return template.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (placeholder, name: string) => {
    if (!isStandardRouteParamName(name)) return placeholder;

    const value = params[name];
    return value === undefined ? placeholder : encodeURIComponent(value);
  });
}
