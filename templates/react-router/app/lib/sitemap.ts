import {
  getStandardRoute,
  gql,
  StorefrontApiError,
  type GraphQLFormattedError,
  type StandardRouteOptions,
  type StorefrontClient,
} from "@shopify/hydrogen";
import type { SitemapType } from "@shopify/hydrogen/storefront-api-types";

import { routeTemplates } from "./route-templates";

/** A resource type with a child sitemap: its API type, its path, and whether entries carry `lastmod`. */
type SitemapResource = {
  type: SitemapType;
  path: (handle: string, options: StandardRouteOptions) => string;
  lastmod: boolean;
};

// The resource types this template has routes for, keyed by their child sitemap's name. Each path
// follows the app's route templates. To list another type (`page` for `PAGE`), add it here and add
// its route file, `routes/sitemap-<name>[.xml].ts`: the index links every name here.
const SITEMAP_TYPES = {
  // The API reports a product's `updatedAt` as the time of the request, to hide inventory changes,
  // so product entries leave `lastmod` out rather than look changed on every crawl.
  products: {
    type: "PRODUCT",
    path: (handle, options) =>
      getStandardRoute(routeTemplates, "product", { productHandle: handle }, options),
    lastmod: false,
  },
  collections: {
    type: "COLLECTION",
    path: (handle, options) =>
      getStandardRoute(routeTemplates, "collection", { collectionHandle: handle }, options),
    lastmod: true,
  },
} satisfies Record<string, SitemapResource>;

// The child sitemap for the template's own pages that no Storefront API resource stands for: the
// home page and the collection list. Add a path to `staticPaths` when you add such a page.
// Every child sitemap sits at the site root (`/sitemap-<name>.xml`): a sitemap may only list URLs
// under its own directory.
const STATIC_SITEMAP = "static";
const staticPaths = ({ pathPrefix }: StandardRouteOptions) => [
  pathPrefix || "/",
  getStandardRoute(routeTemplates, "collectionList", {}, { pathPrefix }),
];

const FIRST_PAGE = 1;
const CACHE_CONTROL = `public, max-age=${60 * 60 * 24}`;
// The Storefront API throttles `sitemap.resources` per shop over a 20 second sliding window.
const THROTTLED_RETRY_AFTER_SECONDS = "30";

type SitemapStorefront = Pick<StorefrontClient, "graphql" | "locale">;
/** A child sitemap: `static`, or a resource type such as `products`. */
export type SitemapName = typeof STATIC_SITEMAP | keyof typeof SITEMAP_TYPES;

/** Every child sitemap the index can link. Each one needs its route file. */
export const SITEMAP_NAMES: SitemapName[] = [
  STATIC_SITEMAP,
  ...Object.keys(SITEMAP_TYPES).filter(
    (name): name is keyof typeof SITEMAP_TYPES => name in SITEMAP_TYPES,
  ),
];

/** `/sitemap.xml`: links the static pages' sitemap and one child sitemap per page of each resource type. */
export function createSitemapIndexResponse(args: {
  request: Request;
  storefrontClient: SitemapStorefront;
}): Promise<Response> {
  return orUnavailable(() => indexResponse(args));
}

/** `/sitemap-<name>.xml?page=<n>`: lists the static pages, or one page of one resource type. */
export function createSitemapPageResponse(args: {
  name: SitemapName;
  request: Request;
  storefrontClient: SitemapStorefront;
}): Promise<Response> {
  return orUnavailable(() => pageResponse(args));
}

// `graphql()` throws for an HTTP error status, a timeout or a network failure. A rate limit still
// reaches `withStorefrontRateLimit`, which answers 429; any other failure answers the same
// uncacheable 503 as a GraphQL error, not a 500.
async function orUnavailable(respond: () => Promise<Response>): Promise<Response> {
  try {
    return await respond();
  } catch (error) {
    if (error instanceof StorefrontApiError && error.status === 429) throw error;
    console.error(error);
    return serviceUnavailableResponse();
  }
}

async function indexResponse({
  request,
  storefrontClient,
}: {
  request: Request;
  storefrontClient: SitemapStorefront;
}): Promise<Response> {
  const results = await Promise.all(
    Object.entries(SITEMAP_TYPES).map(async ([pathType, { type }]) => ({
      pathType,
      result: await storefrontClient.graphql(SITEMAP_PAGES_COUNT_QUERY, { variables: { type } }),
    })),
  );
  const errorResponse = unavailableResponse(results.map(({ result }) => result));
  if (errorResponse) return errorResponse;

  const { origin } = new URL(request.url);
  const locations = [
    `${origin}/sitemap-${STATIC_SITEMAP}.xml`,
    ...results.flatMap(({ pathType, result }) =>
      Array.from(
        { length: pagesCount(result.data) },
        (_, index) => `${origin}/sitemap-${pathType}.xml?page=${index + FIRST_PAGE}`,
      ),
    ),
  ];

  return xmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${locations.map((location) => `  <sitemap><loc>${escapeXml(location)}</loc></sitemap>`).join("\n")}
</sitemapindex>
`);
}

async function pageResponse({
  name,
  request,
  storefrontClient,
}: {
  name: SitemapName;
  request: Request;
  storefrontClient: SitemapStorefront;
}): Promise<Response> {
  const page = parsePage(new URL(request.url).searchParams.get("page") ?? String(FIRST_PAGE));
  if (page === undefined || (name === STATIC_SITEMAP && page !== FIRST_PAGE)) {
    return notFoundResponse();
  }
  // Every path takes the locale's prefix, such as `/fr-ca`. The prefix is `""` for the default
  // locale and under domain routing, where the request's host already names the locale.
  const options = { pathPrefix: storefrontClient.locale.pathPrefix };
  if (name === STATIC_SITEMAP) {
    return urlsetResponse(
      staticPaths(options).map((path) => urlXml(new URL(path, request.url).href)),
    );
  }

  const { type, path, lastmod } = SITEMAP_TYPES[name];
  const result = await storefrontClient.graphql(SITEMAP_RESOURCES_QUERY, {
    variables: { type, page },
  });
  const errorResponse = unavailableResponse([result]);
  if (errorResponse) return errorResponse;

  // Only the pages the index links. A page within the count can be empty, because the API filters
  // out unpublished resources after paging: it answers an empty urlset, not a broken link.
  if (page > pagesCount(result.data)) return notFoundResponse();

  const items = result.data?.sitemap.resources?.items ?? [];

  return urlsetResponse(
    items.map(({ handle, updatedAt }) =>
      urlXml(new URL(path(handle, options), request.url).href, lastmod ? updatedAt : undefined),
    ),
  );
}

function urlXml(location: string, lastmod?: string): string {
  return [
    "  <url>",
    `    <loc>${escapeXml(location)}</loc>`,
    ...(lastmod ? [`    <lastmod>${escapeXml(lastmod)}</lastmod>`] : []),
    "  </url>",
  ].join("\n");
}

function urlsetResponse(urls: string[]): Response {
  return xmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>
`);
}

// A missing count still means one page; a count of 0 means none.
function pagesCount(data: { sitemap: { pagesCount: { count: number } | null } } | null) {
  return data?.sitemap.pagesCount?.count ?? 1;
}

// Only the canonical form the index links (`2`, not `02` or `2.0`), so each page has one URL.
function parsePage(page: string): number | undefined {
  const parsed = Number(page);
  return Number.isSafeInteger(parsed) && parsed >= FIRST_PAGE && String(parsed) === page
    ? parsed
    : undefined;
}

function notFoundResponse(): Response {
  return new Response("Sitemap not found", { status: 404 });
}

// A failed read must not become an empty sitemap: crawlers would drop every URL it used to list.
function unavailableResponse(
  results: { data?: unknown; errors?: GraphQLFormattedError[] }[],
): Response | undefined {
  const errors = results.flatMap((result) => result.errors ?? []);
  if (errors.some((error) => error.extensions?.code === "THROTTLED")) {
    return new Response("Too many sitemap requests. Please try again later.", {
      status: 429,
      headers: { "Cache-Control": "no-store", "Retry-After": THROTTLED_RETRY_AFTER_SECONDS },
    });
  }
  if (errors.length > 0 || results.some((result) => !result.data)) {
    return serviceUnavailableResponse();
  }
  return undefined;
}

function serviceUnavailableResponse(): Response {
  return new Response("Sitemap unavailable. Please try again later.", {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  });
}

function xmlResponse(body: string): Response {
  return new Response(body, {
    headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": CACHE_CONTROL },
  });
}

const XML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

// Escapes all five XML special characters in one pass, so no entity is escaped twice. Every value
// it gets is a serialized URL or an API timestamp, which can't hold characters XML forbids.
function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => XML_ENTITIES[character] ?? character);
}

const SITEMAP_PAGES_COUNT_QUERY = gql(`
  query SitemapPagesCount(
    $type: SitemapType!
    $country: CountryCode
    $language: LanguageCode
  ) @inContext(country: $country, language: $language) {
    sitemap(type: $type) {
      pagesCount {
        count
      }
    }
  }
`);

const SITEMAP_RESOURCES_QUERY = gql(`
  query SitemapResources(
    $type: SitemapType!
    $page: Int!
    $country: CountryCode
    $language: LanguageCode
  ) @inContext(country: $country, language: $language) {
    sitemap(type: $type) {
      pagesCount {
        count
      }
      resources(page: $page) {
        items {
          handle
          updatedAt
        }
      }
    }
  }
`);
