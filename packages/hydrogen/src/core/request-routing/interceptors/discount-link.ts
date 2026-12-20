import { findCartDiscountLink } from "../../cart/discount-link";
import { applyPrivateResponseCacheHeaders } from "../../headers";
import { matchLocale } from "../../i18n/match";
import type { ShopifyRequestContext } from "../../request-context";
import { prependPathPrefix, stripI18nPathPrefix } from "../../standard-routes/path";
import {
  BUY_PERMALINK_RE,
  CART_PERMALINK_RE,
  CHECKOUT_RE,
  DISCOUNT_LINK_RE,
  getSameOriginPath,
} from "../../url";
import type { HydrogenRouteInterceptor } from "../route-types";

const REDIRECT_PARAMS = ["redirect", "return_to"];
// React Router requests the loader data of `/discount/X` as `/discount/X.data`.
const DATA_SUFFIX = ".data";
// A URL scheme such as `https:`. A redirect target without one is a path.
const URL_SCHEME_RE = /^[a-z][a-z\d+.-]*:/i;

export const handleDiscountLinkRedirect: HydrogenRouteInterceptor = (url, options) => {
  const { request, requestContext } = options;
  const link = matchDiscountLink(
    stripI18nPathPrefix(url.pathname, requestContext.locale.pathPrefix),
  );
  // Without cart handlers there is no Hydrogen cart to apply the code to, so the app owns the path.
  const applyDiscountLink = link ? findCartDiscountLink(options.handlers) : undefined;
  if (!link || !applyDiscountLink) return null;

  if (request.method !== "GET" && request.method !== "HEAD") {
    return Promise.resolve(new Response("Method Not Allowed", { status: 405 }));
  }

  // A browser or framework that prefetches the link can reuse the response when the shopper
  // clicks it. A redirect would then take the shopper to the target with no code applied, so
  // prefetches get an error, which browsers and frameworks don't reuse. The click requests the
  // link again.
  if (isPrefetch(request)) return Promise.resolve(createPrefetchRefusal());

  // A client router fetches the data of a link that it prefetches or follows inside the app, such
  // as a menu link. The request doesn't show which of the two it is, so it gets no cart write, and
  // the router loads the link as a document instead, which applies the code.
  if (link.isDataRequest || !isNavigation(request)) {
    return Promise.resolve(createDocumentHandoff(url, link.isDataRequest));
  }

  const code = parseCode(link.segment);
  const location = getRedirectLocation(url, requestContext, code);
  // Link checkers and unfurlers send HEAD. That isn't the shopper following the link, so it gets
  // the redirect without the cart write.
  if (code === null || request.method === "HEAD") {
    return Promise.resolve(createDiscountRedirect(location));
  }

  return applyDiscountLink(options, code).then((headers) =>
    createDiscountRedirect(location, headers),
  );
};

function matchDiscountLink(pathname: string): { segment: string; isDataRequest: boolean } | null {
  const isDataRequest = pathname.endsWith(DATA_SUFFIX);
  const match = (isDataRequest ? pathname.slice(0, -DATA_SUFFIX.length) : pathname).match(
    DISCOUNT_LINK_RE,
  );
  return match ? { segment: match[1] ?? "", isDataRequest } : null;
}

// A speculation rules prefetch or prerender is a navigation request, so only its purpose header
// names it.
function isPrefetch({ headers }: Request): boolean {
  const purpose = headers.get("sec-purpose") ?? headers.get("purpose") ?? "";
  return /prefetch|prerender/i.test(purpose) || headers.has("next-router-prefetch");
}

// Browsers name the mode of each request in `Sec-Fetch-Mode`. A request without it comes from a
// client that sends no fetch metadata, such as a link checker or an older browser. The data
// requests of React Router and Next.js are `fetch()` requests, and framework proxies such as
// Next.js middleware remove their own request headers, so the mode is the signal that remains.
function isNavigation({ headers }: Request): boolean {
  const mode = headers.get("sec-fetch-mode");
  return mode === null || mode === "navigate";
}

function parseCode(segment: string): string | null {
  try {
    return decodeURIComponent(segment).trim() || null;
  } catch {
    return null;
  }
}

function getRedirectLocation(
  url: URL,
  requestContext: ShopifyRequestContext,
  code: string | null,
): string {
  const target = REDIRECT_PARAMS.map((key) => url.searchParams.get(key)).find(Boolean);
  const location = new URL(
    getSameOriginPath(resolveRedirectTarget(target, url.origin), url.origin) ?? "/",
    url.origin,
  );
  // A target without a locale stays in the link's locale. A target that names one keeps it.
  // Hydrogen answers `/checkout` and buy permalinks only without a prefix, so they keep none.
  const { pathPrefix } = requestContext.locale;
  if (
    pathPrefix &&
    !isUnprefixedHandoff(location.pathname) &&
    !namesLocale(location, pathPrefix, requestContext.i18nDefinition)
  ) {
    // The locale root is `/fr-ca`, not `/fr-ca/`, so it has one canonical URL.
    location.pathname =
      location.pathname === "/" ? pathPrefix : prependPathPrefix(location.pathname, pathPrefix);
  }
  const targetKeys = new Set(location.searchParams.keys());

  for (const [key, value] of url.searchParams) {
    if (REDIRECT_PARAMS.includes(key) || targetKeys.has(key)) continue;
    location.searchParams.append(key, value);
  }

  // A cart permalink builds a new checkout from its own items and never reads the cart, so it
  // takes the code in its own `discount` param.
  if (
    code !== null &&
    !location.searchParams.has("discount") &&
    isCartPermalink(location, requestContext)
  ) {
    location.searchParams.set("discount", code);
  }

  // Absolute because framework proxy runtimes such as Next.js middleware reject relative locations.
  return location.toString();
}

// Campaign links can name the target as a path from the site root without the leading slash, such
// as `collections/sale`. It resolves as a link on the home page would. A target with a scheme stays
// absolute, so `https:evil.example` names its own host.
function resolveRedirectTarget(
  target: string | null | undefined,
  origin: string,
): string | null | undefined {
  if (!target || target.startsWith("/") || URL_SCHEME_RE.test(target)) return target;
  try {
    return new URL(target, `${origin}/`).href;
  } catch {
    return undefined;
  }
}

function isUnprefixedHandoff(pathname: string): boolean {
  return CHECKOUT_RE.test(pathname) || BUY_PERMALINK_RE.test(pathname);
}

function isCartPermalink(location: URL, requestContext: ShopifyRequestContext): boolean {
  const { i18nDefinition, locale } = requestContext;
  const pathPrefix = i18nDefinition
    ? matchLocale(location, i18nDefinition).pathPrefix
    : locale.pathPrefix;
  return CART_PERMALINK_RE.test(stripI18nPathPrefix(location.pathname, pathPrefix));
}

function namesLocale(
  location: URL,
  pathPrefix: string,
  i18nDefinition: ShopifyRequestContext["i18nDefinition"],
): boolean {
  if (i18nDefinition) return matchLocale(location, i18nDefinition).pathPrefix !== "";
  return stripI18nPathPrefix(location.pathname, pathPrefix) !== location.pathname;
}

// Chrome discards a speculation rules prefetch or prerender whose final response isn't a 2xx, and
// the Next.js router doesn't keep a failed prefetch. Chrome documents 503 for this.
function createPrefetchRefusal(): Response {
  const headers = new Headers();
  applyPrivateResponseCacheHeaders(headers);
  return new Response(null, { status: 503, headers });
}

// React Router reads a 204 with `X-Remix-Redirect` from a server in front of it as a redirect, and
// `X-Remix-Reload-Document` makes it load that location as a document. Other client routers, such
// as Next.js, load the link as a document when its data request gets a response they can't read.
function createDocumentHandoff(url: URL, isDataRequest: boolean): Response {
  const link = new URL(url);
  if (isDataRequest) {
    link.pathname = link.pathname.slice(0, -DATA_SUFFIX.length);
    link.searchParams.delete("_routes");
  }
  const headers = new Headers({
    "x-remix-redirect": `${link.pathname}${link.search}`,
    "x-remix-reload-document": "true",
  });
  applyPrivateResponseCacheHeaders(headers);
  return new Response(null, { status: 204, headers });
}

function createDiscountRedirect(location: string, headers = new Headers()): Response {
  headers.set("location", location);
  applyPrivateResponseCacheHeaders(headers);
  return new Response(null, { status: 303, headers });
}
