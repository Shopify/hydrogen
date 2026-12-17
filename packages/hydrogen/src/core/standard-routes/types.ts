import type { DEFAULT_STANDARD_ROUTES } from "./defaults";

/** A path template that starts with `/` and includes the named handle placeholder. */
type StandardRouteTemplateWithParam<Param extends string> =
  | `/${string}:${Param}`
  | `/${string}:${Param}/${string}`;

/** A path template that starts with `/`. */
type StandardRouteTemplate = `/${string}`;

/** Your app's custom path templates for Shopify standard storefront routes, keyed by route name. */
export type ShopifyRouteTemplates = {
  /**
   * The app's article path. Hydrogen redirects Shopify article paths, such as
   * `/blogs/news/snowboard-guide`, to this template.
   *
   * @example "/journal/:blogHandle/:articleHandle"
   */
  article?: StandardRouteTemplateWithParam<"blogHandle"> &
    StandardRouteTemplateWithParam<"articleHandle">;

  /**
   * The app's blog path. Hydrogen redirects Shopify blog paths, such as
   * `/blogs/news`, to this template.
   *
   * @example "/journal/:blogHandle"
   */
  blog?: StandardRouteTemplateWithParam<"blogHandle">;

  /**
   * The app's cart path. Hydrogen redirects Shopify's `/cart` path to this template.
   *
   * @example "/basket"
   */
  cart?: StandardRouteTemplate;

  /**
   * The app's collection path. Hydrogen redirects Shopify collection paths, such as
   * `/collections/winter`, to this template.
   *
   * @example "/c/:collectionHandle"
   */
  collection?: StandardRouteTemplateWithParam<"collectionHandle">;

  /**
   * The app's collection list path. Hydrogen redirects Shopify's `/collections`
   * path and the legacy `/products` path to this template.
   *
   * @example "/catalog"
   */
  collectionList?: StandardRouteTemplate;

  /**
   * The app's page path. Hydrogen redirects Shopify page paths, such as
   * `/pages/about-us`, to this template.
   *
   * @example "/content/:pageHandle"
   */
  page?: StandardRouteTemplateWithParam<"pageHandle">;

  /**
   * The app's policy path. Hydrogen redirects Shopify policy paths, such as
   * `/policies/privacy-policy`, to this template.
   *
   * @example "/legal/:policyHandle"
   */
  policy?: StandardRouteTemplateWithParam<"policyHandle">;

  /**
   * The app's product path. Hydrogen redirects Shopify product paths, such as
   * `/products/snowboard`, to this template.
   *
   * @example "/p/:productHandle"
   */
  product?: StandardRouteTemplateWithParam<"productHandle">;

  /**
   * The app's path for products inside a collection. Hydrogen redirects Shopify
   * paths such as `/collections/winter/products/snowboard` to this template.
   *
   * The template must include `:productHandle`. Add `:collectionHandle` when the
   * app's product path also names the collection.
   *
   * @example "/p/:productHandle"
   * @example "/c/:collectionHandle/p/:productHandle"
   */
  productInCollection?: StandardRouteTemplateWithParam<"productHandle">;

  /**
   * The app's search path. Hydrogen redirects Shopify's `/search` path to this template.
   *
   * @example "/find"
   */
  search?: StandardRouteTemplate;
};

/** The name of a Shopify standard route, such as `product` or `cart`. */
export type StandardRouteName = keyof ShopifyRouteTemplates;

/**
 * The route templates that `defineShopifyRouteTemplates` returns: every standard route, with your
 * template for each key that you set and Shopify's default template, such as
 * `/products/:productHandle`, for each key that you leave out. A union of route templates gives a
 * union of results, one for each member.
 */
export type ShopifyRouteTemplatesWithDefaults<
  TRoutes extends ShopifyRouteTemplates = ShopifyRouteTemplates,
> = TRoutes extends unknown
  ? {
      readonly [Route in StandardRouteName]: Route extends keyof TRoutes
        ?
            | NonNullable<TRoutes[Route]>
            | (undefined extends TRoutes[Route]
                ? (typeof DEFAULT_STANDARD_ROUTES)[Route][0]
                : never)
        : (typeof DEFAULT_STANDARD_ROUTES)[Route][0];
    }
  : never;

export type ShopifyStandardRouteName = StandardRouteName | "index";
/** The page template name for a standard route. Collection-scoped products use `product`, and the collection list uses `list-collections`. */
export type ShopifyPageTemplateName<
  TRoute extends ShopifyStandardRouteName = ShopifyStandardRouteName,
> = TRoute extends "productInCollection"
  ? "product"
  : TRoute extends "collectionList"
    ? "list-collections"
    : TRoute;
export type StandardRouteParamName =
  | "articleHandle"
  | "blogHandle"
  | "collectionHandle"
  | "pageHandle"
  | "policyHandle"
  | "productHandle";
/** The handle values that fill a route template's placeholders, keyed by placeholder name. */
export type StandardRouteParams = Partial<Record<StandardRouteParamName, string>>;
/** The handles that each standard route's template needs, keyed by route name. */
export type StandardRouteParamsByName = {
  article: { articleHandle: string; blogHandle: string };
  blog: { blogHandle: string };
  cart: Record<string, never>;
  collection: { collectionHandle: string };
  collectionList: Record<string, never>;
  page: { pageHandle: string };
  policy: { policyHandle: string };
  product: { productHandle: string };
  productInCollection: { collectionHandle: string; productHandle: string };
  search: Record<string, never>;
};
/** The placeholder names in the template of each route in `TRoute`. */
type StandardRouteHandleName<TRoute extends StandardRouteName> = TRoute extends unknown
  ? Extract<keyof StandardRouteParamsByName[TRoute], StandardRouteParamName>
  : never;
/**
 * The handles that `getStandardRoute` needs to build `TRoute`, keyed by placeholder name. For a
 * union of route names, such as `"collection" | "product"`, it needs the handles of each route.
 */
export type StandardRouteHandles<TRoute extends StandardRouteName> = {
  [Name in StandardRouteHandleName<TRoute>]: string;
} & {
  [Name in Exclude<StandardRouteParamName, StandardRouteHandleName<TRoute>>]?: never;
};
export type StandardRouteOptions = {
  /** The URL prefix for localized routes, such as `/es-es`. */
  pathPrefix?: string;
};

/** The standard route that a storefront URL matches, with its handles, page template name, and templates. */
export type ShopifyStandardRouteMatch<
  TRoute extends ShopifyStandardRouteName = ShopifyStandardRouteName,
> = {
  /** Shopify's default path for the matched resource, with the locale path prefix applied. */
  standardPathname: string;
  /** The decoded handle values from the matched URL. */
  params: StandardRouteParams;
  /** The standard route name that the URL matched, or `index` for the home page. */
  route: TRoute;
  /** The page template name for the matched route, such as `product` or `list-collections`. */
  pageTemplateName: ShopifyPageTemplateName<TRoute>;
  /**
   * Shopify's default template for the matched resource and your app's custom template, which
   * falls back to the default. A collection-scoped product match without a collection handle uses
   * the product template as its standard template.
   */
  templates: {
    standard: string;
    custom: string;
  };
};
