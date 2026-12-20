import { PROXY_REQUEST_HEADER_DENYLIST } from "../headers";
import { getSupportedLocales } from "../i18n/define";
import { getHtmlLang, getShopifyLocaleTag, isSameLocale } from "../i18n/locale";
import { matchLocale, resolveSupportedLocale } from "../i18n/match";
import type {
  ShopifyI18n,
  ShopifyLanguageCode,
  ShopifyLocale,
  ShopifySupportedLocale,
} from "../i18n/types";
import type { ShopifyRequestContext } from "../request-context";
import { createProxyInterceptor } from "../request-routing/interceptors/proxy";
import { ANY_METHOD, createCallableRouteHandler } from "../request-routing/registered-routes";
import type {
  CallableRouteHandler,
  ShopifyRouteHandlerContext,
  ShopifyRouteResponseResult,
} from "../request-routing/route-types";
import {
  parseSameOriginUrl,
  prependPathPrefix,
  stripI18nPathPrefix,
} from "../standard-routes/path";
import { APP_PROXY_PREFIXES } from "../url";

/**
 * Subpath prefixes Shopify allows for app proxies.
 * @publicDocs
 */
export type AppProxyPrefix = (typeof APP_PROXY_PREFIXES)[number];

/** Options for `createAppProxyServerHandlers`. */
export type CreateAppProxyServerHandlersOptions = {
  /**
   * Prefixes to proxy. Defaults to every prefix Shopify allows:
   * `apps`, `a`, `community`, and `tools`. Limit this to the prefixes your
   * installed apps use so unrelated paths keep reaching the framework router.
   */
  prefixes?: readonly AppProxyPrefix[];
  /**
   * Marks every proxied response private and uncacheable, whatever
   * `Cache-Control` the app sends. Defaults to `false`, so the usual request
   * context cache rules apply. Turn it on for customer-specific pages, since the
   * visitor's cookies are forwarded upstream.
   */
  personalized?: boolean;
  /**
   * Default language of the upstream Shopify store host (`storeDomain`), used
   * to decide when to omit Shopify's route prefix on proxied requests. Defaults
   * to `i18n.defaultLocale.language` from the request context. Set this when
   * the storefront's default language differs from the upstream store's primary
   * language (for example, a French-default storefront backed by an
   * English-default store).
   */
  storeDefaultLanguage?: ShopifyLanguageCode;
  /**
   * Overrides the upstream Shopify route prefix sent to `storeDomain` for a
   * storefront locale, for example `"/pt-br"` on a non-primary host, `"/fr-ca"`
   * or `"/en-ca"` for a market subfolder, `"/zh-hans"` when the upstream store
   * publishes both Chinese scripts, or `""` for a storefront-only locale.
   * Return `undefined` to use Hydrogen's default primary-host route prefix.
   */
  storeLocalePrefix?: (locale: ShopifyLocale) => string | undefined;
};

// The proxy never reads the session, so apps without a session manager can register it.
type AppProxyHandlerContext = Pick<
  ShopifyRouteHandlerContext,
  "request" | "requestContext" | "storefrontClient"
>;

type AppProxyHandler = CallableRouteHandler<
  AppProxyHandlerContext,
  ShopifyRouteResponseResult,
  `/${AppProxyPrefix}/*`,
  typeof ANY_METHOD
>;

/** One any-method handler per proxied prefix, keyed by prefix. */
export type AppProxyServerHandlers = Record<string, AppProxyHandler>;

/**
 * Shopify redirects `*.myshopify.com` app proxy requests to the shop's primary
 * domain (a loop for a headless storefront that *is* that domain). `_fd=0`
 * turns the forward off; it is stripped before the request reaches the app.
 */
const FORWARD_DOMAIN_PARAM = "_fd";

const PERSONALIZATION_REASON = "app proxy";

const SHOPIFY_LANGUAGE_CODE_PATTERN = /^[A-Z]{2,3}(?:_[A-Z]{2})?$/;

// Shopify route locale prefixes are lowercase two- or three-letter language codes
// (or mapped Chinese script tags `zh-hans`/`zh-hant`), with an optional alphanumeric
// market subfolder suffix of at least two characters.
const UPSTREAM_ROUTE_LOCALE_PATTERN = /^(?:zh-han[st]|[a-z]{2,3})(?:-[a-z0-9]{2,})?$/;

type UpstreamLocaleOptions = {
  storeDefaultLanguage?: ShopifyLanguageCode;
  storeLocalePrefix?: (locale: ShopifyLocale) => string | undefined;
};

function createAppProxyInterceptor(localeOptions: UpstreamLocaleOptions = {}) {
  return createProxyInterceptor({
    // Handlers own the route match; the interceptor's own guard always passes.
    match: /^\//,
    timeoutScope: "headers",
    requestHeaders: { deny: PROXY_REQUEST_HEADER_DENYLIST },
    // Shopify derives app proxy language from the URL's route prefix and rejects custom storefront
    // segments, the upstream host's primary language as a prefix, and regional tags (`pt-br`) on
    // primary hosts without a matching market subfolder. Translate non-default locales to Shopify's
    // primary-host route prefix (or the caller's `storeLocalePrefix` override).
    rewritePathname: (pathname, { requestContext }) =>
      resolveUpstreamPathname(pathname, requestContext, localeOptions).upstreamPathname,
    rewriteSearch: (search) => setRawQueryParam(search, FORWARD_DOMAIN_PARAM, "0"),
    responseHeaders: {
      prepare: (headers, { url, requestContext, storefrontClient }) => {
        // Apps redirect within their proxy path; keep those on the storefront origin.
        const location = headers.get("location");
        if (location === null || location === "") return;
        const upstream = resolveUpstreamPathname(url.pathname, requestContext, localeOptions);
        const upstreamRequestUrl = new URL(
          upstream.upstreamPathname + url.search,
          storefrontClient.storeUrl,
        ).href;
        const target = parseSameOriginUrl(location, upstreamRequestUrl);
        // Compare href against origin too: a `blob:` URL reports the wrapped URL's origin.
        if (target === null || !target.href.startsWith(`${target.origin}/`)) return;
        const { origin, pathname } = localizeRedirectTarget(
          target,
          url,
          upstream,
          requestContext,
          localeOptions,
        );
        const search = stripRawQueryParam(target.search, FORWARD_DOMAIN_PARAM);
        headers.set("location", `${origin}${pathname}${search}${target.hash}`);
      },
    },
    scope: "app-proxy",
  });
}

const defaultProxyAppRequest = createAppProxyInterceptor();

type UpstreamPathname = {
  upstreamPathname: string;
  upstreamLocalePrefix: string;
  upstreamDefaultLanguage: ShopifyLanguageCode | undefined;
  bothChineseScripts: boolean;
  hadStorefrontPrefix: boolean;
};

type LocalizedRedirectTarget = {
  origin: string;
  pathname: string;
};

function normalizeUpstreamLocalePrefix(prefix: string): string {
  if (typeof prefix !== "string") {
    throw new Error(
      `createAppProxyServerHandlers: storeLocalePrefix must return a string or undefined, received ${typeof prefix}.`,
    );
  }
  if (prefix === "") return "";
  const segment = (prefix.startsWith("/") ? prefix.slice(1) : prefix).toLowerCase();
  if (!UPSTREAM_ROUTE_LOCALE_PATTERN.test(segment)) {
    throw new Error(
      `createAppProxyServerHandlers: Invalid storeLocalePrefix "${prefix}". Expected "" or a Shopify route locale prefix such as "/pt", "/pt-br", "/fr-ca", or "/zh-hans".`,
    );
  }
  return `/${segment}`;
}

function getPrimaryLanguageSubtag(language: ShopifyLanguageCode): string {
  const underscore = language.indexOf("_");
  return (underscore === -1 ? language : language.slice(0, underscore)).toLowerCase();
}

function hasBothChineseScriptLocales(
  requestContext: ShopifyRequestContext,
  upstreamDefaultLanguage: ShopifyLanguageCode | undefined,
): boolean {
  const languages = new Set<ShopifyLanguageCode>([requestContext.locale.language]);
  if (upstreamDefaultLanguage !== undefined) languages.add(upstreamDefaultLanguage);
  if (requestContext.i18nDefinition !== undefined) {
    for (const entry of getSupportedLocales(requestContext.i18nDefinition)) {
      languages.add(entry.language);
    }
  }
  return languages.has("ZH_CN") && languages.has("ZH_TW");
}

function getDefaultUpstreamLocalePrefix(
  language: ShopifyLanguageCode,
  bothChineseScripts: boolean,
): string {
  if (bothChineseScripts) {
    if (language === "ZH_CN") return "/zh-hans";
    if (language === "ZH_TW") return "/zh-hant";
  }
  return `/${getPrimaryLanguageSubtag(language)}`;
}

function resolveLocaleUpstreamPrefix(
  locale: ShopifyLocale,
  upstreamDefaultLanguage: ShopifyLanguageCode | undefined,
  bothChineseScripts: boolean,
  storeLocalePrefix?: (locale: ShopifyLocale) => string | undefined,
): string {
  if (storeLocalePrefix !== undefined) {
    const custom = storeLocalePrefix({ language: locale.language, country: locale.country });
    if (custom !== undefined) return normalizeUpstreamLocalePrefix(custom);
  }
  if (upstreamDefaultLanguage === undefined || locale.language === upstreamDefaultLanguage) {
    return "";
  }
  return getDefaultUpstreamLocalePrefix(locale.language, bothChineseScripts);
}

function getFallbackUpstreamLocalePrefixes(language: ShopifyLanguageCode): readonly string[] {
  const prefixes = new Set<string>([
    `/${getPrimaryLanguageSubtag(language)}`,
    `/${getShopifyLocaleTag(language).toLowerCase()}`,
    `/${getHtmlLang(language).toLowerCase()}`,
  ]);
  return [...prefixes];
}

function resolveUpstreamPathname(
  pathname: string,
  requestContext: ShopifyRequestContext,
  localeOptions: UpstreamLocaleOptions = {},
): UpstreamPathname {
  const { i18nDefinition, locale } = requestContext;
  const appPathname = stripI18nPathPrefix(pathname, locale.pathPrefix);
  const hadStorefrontPrefix = locale.pathPrefix !== "" && appPathname !== pathname;
  const upstreamDefaultLanguage =
    localeOptions.storeDefaultLanguage ?? i18nDefinition?.defaultLocale.language;
  const bothChineseScripts = hasBothChineseScriptLocales(requestContext, upstreamDefaultLanguage);
  const upstreamLocalePrefix = resolveLocaleUpstreamPrefix(
    locale,
    upstreamDefaultLanguage,
    bothChineseScripts,
    localeOptions.storeLocalePrefix,
  );
  return {
    upstreamPathname: prependPathPrefix(appPathname, upstreamLocalePrefix),
    upstreamLocalePrefix,
    upstreamDefaultLanguage,
    bothChineseScripts,
    hadStorefrontPrefix,
  };
}

function stripMatchingPrefix(pathname: string, prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    if (prefix === "") continue;
    const stripped = stripI18nPathPrefix(pathname, prefix);
    if (stripped !== pathname) return stripped;
  }
  return null;
}

function formatCurrentLocaleRedirect(
  pathname: string,
  originUrl: URL,
  pathPrefix: string,
  hadStorefrontPrefix: boolean,
): LocalizedRedirectTarget {
  return {
    origin: originUrl.origin,
    pathname: hadStorefrontPrefix ? applyPathPrefix(pathname, pathPrefix) : pathname,
  };
}

function localizeRedirectTarget(
  target: URL,
  originUrl: URL,
  {
    hadStorefrontPrefix,
    upstreamDefaultLanguage,
    upstreamLocalePrefix,
    bothChineseScripts,
  }: UpstreamPathname,
  requestContext: ShopifyRequestContext,
  localeOptions: UpstreamLocaleOptions = {},
): LocalizedRedirectTarget {
  const { i18nDefinition, locale } = requestContext;

  // 1. Redirect carries the current request's resolved upstream route prefix (including relative
  //    redirects resolved against the translated upstream path): stay on the current locale.
  const strippedCurrent = stripMatchingPrefix(target.pathname, [upstreamLocalePrefix]);
  if (strippedCurrent !== null) {
    return formatCurrentLocaleRedirect(
      strippedCurrent,
      originUrl,
      locale.pathPrefix,
      hadStorefrontPrefix,
    );
  }

  // 2. Redirect carries another configured locale's resolved upstream route prefix (e.g. `/es`,
  //    `/pt`, `/zh-hans`, or a `storeLocalePrefix` such as `/fr-ca` or `/pt-br`): map to that
  //    storefront locale's path prefix or hostname.
  if (i18nDefinition !== undefined) {
    const resolvedTarget = matchUpstreamLocaleRedirect(
      target.pathname,
      originUrl,
      i18nDefinition,
      locale,
      (candidate) => [
        resolveLocaleUpstreamPrefix(
          candidate,
          upstreamDefaultLanguage,
          bothChineseScripts,
          localeOptions.storeLocalePrefix,
        ),
      ],
    );
    if (resolvedTarget !== null) return resolvedTarget;
  }

  // 3. Redirect already carries a configured storefront locale prefix (e.g. `/spain/...`): keep it.
  if (hasLocalePrefix(target, locale.pathPrefix, i18nDefinition)) {
    return { origin: originUrl.origin, pathname: target.pathname };
  }

  // 4. Redirect carries an alternate Shopify language/script/tag spelling (e.g. `/en`, `/pt-br`,
  //    `/zh-hans`) not already owned by a resolved or storefront prefix: map to that locale instead
  //    of double-prefixing under the source storefront locale.
  if (i18nDefinition !== undefined) {
    const fallbackTarget = matchUpstreamLocaleRedirect(
      target.pathname,
      originUrl,
      i18nDefinition,
      locale,
      (candidate) => getFallbackUpstreamLocalePrefixes(candidate.language),
    );
    if (fallbackTarget !== null) return fallbackTarget;
  } else if (upstreamLocalePrefix !== "") {
    const strippedFallback = stripMatchingPrefix(
      target.pathname,
      getFallbackUpstreamLocalePrefixes(locale.language),
    );
    if (strippedFallback !== null) {
      return formatCurrentLocaleRedirect(
        strippedFallback,
        originUrl,
        locale.pathPrefix,
        hadStorefrontPrefix,
      );
    }
  }

  // 5. Unprefixed store-origin redirect: keep the current storefront locale prefix if present.
  return formatCurrentLocaleRedirect(
    target.pathname,
    originUrl,
    locale.pathPrefix,
    hadStorefrontPrefix,
  );
}

function matchUpstreamLocaleRedirect(
  pathname: string,
  originUrl: URL,
  i18n: ShopifyI18n,
  currentLocale: ShopifyLocale,
  getPrefixes: (locale: ShopifySupportedLocale) => readonly string[],
): LocalizedRedirectTarget | null {
  const matches: Array<{ candidate: ShopifySupportedLocale; stripped: string }> = [];
  for (const candidate of getSupportedLocales(i18n)) {
    const stripped = stripMatchingPrefix(pathname, getPrefixes(candidate));
    if (stripped !== null) matches.push({ candidate, stripped });
  }
  if (matches.length === 0) return null;
  // Prefer the exact current locale, then the buyer's current country, then the first match.
  const matched =
    matches.find(({ candidate }) => isSameLocale(candidate, currentLocale)) ??
    matches.find(({ candidate }) => candidate.country === currentLocale.country) ??
    matches[0];
  if (matched === undefined) return null;
  return formatLocalizedRedirectTarget(matched.stripped, originUrl, matched.candidate, i18n);
}

function formatLocalizedRedirectTarget(
  pathname: string,
  originUrl: URL,
  targetLocale: ShopifySupportedLocale,
  i18n: ShopifyI18n,
): LocalizedRedirectTarget {
  const resolved = resolveSupportedLocale(targetLocale, i18n);
  if (
    i18n.routing?.type === "domain" &&
    "hostname" in resolved &&
    typeof resolved.hostname === "string"
  ) {
    const redirectUrl = new URL(originUrl.origin);
    redirectUrl.hostname = resolved.hostname;
    return { origin: redirectUrl.origin, pathname };
  }
  return {
    origin: originUrl.origin,
    pathname: applyPathPrefix(pathname, resolved.pathPrefix),
  };
}

function applyPathPrefix(pathname: string, pathPrefix: string): string {
  if (pathPrefix === "") return pathname;
  return pathname === "/" ? pathPrefix : prependPathPrefix(pathname, pathPrefix);
}

function hasLocalePrefix(
  target: URL,
  pathPrefix: string,
  i18nDefinition: ShopifyRequestContext["i18nDefinition"],
): boolean {
  if (i18nDefinition !== undefined) return matchLocale(target, i18nDefinition).pathPrefix !== "";
  return stripI18nPathPrefix(target.pathname, pathPrefix) !== target.pathname;
}

function isQueryParamNamed(entry: string, name: string): boolean {
  const equals = entry.indexOf("=");
  const rawKey = equals === -1 ? entry : entry.slice(0, equals);
  if (rawKey === name) return true;
  if (!rawKey.includes("%")) return false;
  try {
    return decodeURIComponent(rawKey) === name;
  } catch {
    return false;
  }
}

/**
 * Removes `name` from a raw `&`-delimited query string without re-serializing unrelated parameters,
 * preserving semicolons inside values, bare keys, and percent-encoding (`%20`).
 */
function stripRawQueryParam(search: string, name: string): string {
  if (!search.startsWith("?")) return search;
  const raw = search.slice(1);
  if (raw === "") return search;

  const entries = raw.split("&");
  let changed = false;
  const kept: string[] = [];

  for (const entry of entries) {
    if (isQueryParamNamed(entry, name)) {
      changed = true;
      continue;
    }
    kept.push(entry);
  }

  if (!changed) return search;
  if (kept.every((entry) => entry === "")) return "";
  return `?${kept.join("&")}`;
}

/**
 * Sets `name=value` on a raw `&`-delimited query string while keeping every other parameter
 * byte-for-byte intact.
 */
function setRawQueryParam(search: string, name: string, value: string): string {
  const stripped = stripRawQueryParam(search, name);
  const param = `${name}=${value}`;
  if (stripped === "" || stripped === "?") return `?${param}`;
  return stripped.endsWith("&") ? `${stripped}${param}` : `${stripped}&${param}`;
}

async function handleAppProxyRequest(
  context: AppProxyHandlerContext,
  proxyAppRequest: ReturnType<typeof createAppProxyInterceptor>,
  personalized: boolean,
): Promise<ShopifyRouteResponseResult> {
  if (personalized) context.requestContext.markResponseAsPersonalized(PERSONALIZATION_REASON);
  const response = await proxyAppRequest(new URL(context.request.url), context);
  if (response === null) {
    throw new Error("app proxy: request did not match the proxy interceptor.");
  }
  return { type: "response", response };
}

function validateAppProxyOptions(
  prefixes: readonly AppProxyPrefix[],
  storeDefaultLanguage: ShopifyLanguageCode | undefined,
  storeLocalePrefix: CreateAppProxyServerHandlersOptions["storeLocalePrefix"],
): void {
  if (
    storeDefaultLanguage !== undefined &&
    (typeof storeDefaultLanguage !== "string" ||
      !SHOPIFY_LANGUAGE_CODE_PATTERN.test(storeDefaultLanguage))
  ) {
    throw new Error(
      `createAppProxyServerHandlers: Unknown storeDefaultLanguage "${String(storeDefaultLanguage)}". Expected a Shopify language code such as "EN" or "FR".`,
    );
  }
  if (storeLocalePrefix !== undefined && typeof storeLocalePrefix !== "function") {
    throw new Error(
      `createAppProxyServerHandlers: Expected storeLocalePrefix to be a function, received ${typeof storeLocalePrefix}.`,
    );
  }
  for (const prefix of prefixes) {
    if (!APP_PROXY_PREFIXES.includes(prefix)) {
      throw new Error(
        `createAppProxyServerHandlers: "${prefix}" is not a Shopify app proxy prefix. Expected one of: ${APP_PROXY_PREFIXES.join(", ")}.`,
      );
    }
  }
}

/**
 * Creates request handlers that proxy Shopify app proxy paths (`/apps/*`,
 * `/a/*`, `/community/*`, `/tools/*`) to the configured store, so pages and
 * endpoints served by installed apps, such as Digital Downloads links already
 * in customers' inboxes, keep working on the headless storefront.
 *
 * Register the returned group with `handleShopifyRoutes({ handlers })`. Every
 * method is proxied. Hydrogen preserves the app's status, body, `content-type`,
 * and `content-disposition`, including for streaming downloads. Hydrogen
 * translates non-default storefront locales to Shopify's primary-host route
 * prefix upstream (for example `/canada-french/apps/...` or domain-routed
 * French to `/fr/apps/...`, `/br/apps/...` for `PT_BR` to `/pt/apps/...`,
 * `/zh/apps/...` for a single Chinese locale or `/zh-hans` and `/zh-hant` when
 * both `ZH_CN` and `ZH_TW` are configured, and `/en-gb/apps/...` on an
 * English-default store to `/apps/...`), sends `_fd=0` upstream so Shopify does
 * not redirect back to the primary domain, and rewrites redirects that resolve
 * to the store origin onto the storefront origin, translating explicit upstream
 * route prefixes to the matching storefront path prefix or hostname. Set
 * `storeDefaultLanguage` when the upstream store's primary language differs
 * from your storefront's `defaultLocale.language`, and pass `storeLocalePrefix`
 * to override per-locale upstream prefixes for non-primary hosts, market
 * subfolders, mismatched Chinese script sets, or storefront-only locales.
 * External redirects pass through unchanged. Literal handlers still win.
 * Hydrogen keeps the app's cache policy unless `personalized` or the request
 * context requires a private response, for example when sending cookies.
 *
 * Proxied app documents run on your storefront's origin, matching Shopify Online
 * Store. Limit `prefixes` to the prefixes used by trusted installed apps.
 *
 * @example
 * ```ts
 * const appProxyHandlers = createAppProxyServerHandlers({ prefixes: ["a"] });
 *
 * const shopifyRoute = handleShopifyRoutes({
 *   request,
 *   requestContext,
 *   storefrontClient,
 *   handlers: [cartHandlers, appProxyHandlers],
 * });
 * if (shopifyRoute) return shopifyRoute;
 * ```
 *
 * @param options Prefixes to proxy, personalization behavior, and optional upstream store locale mapping.
 * @returns One any-method handler per proxied prefix, keyed by prefix.
 * @publicDocs
 */
export function createAppProxyServerHandlers(
  options: CreateAppProxyServerHandlersOptions = {},
): AppProxyServerHandlers {
  const prefixes = options.prefixes ?? APP_PROXY_PREFIXES;
  const personalized = options.personalized ?? false;
  const { storeDefaultLanguage, storeLocalePrefix } = options;
  validateAppProxyOptions(prefixes, storeDefaultLanguage, storeLocalePrefix);

  const proxyAppRequest =
    storeDefaultLanguage === undefined && storeLocalePrefix === undefined
      ? defaultProxyAppRequest
      : createAppProxyInterceptor({ storeDefaultLanguage, storeLocalePrefix });

  // A fresh function per prefix: the route metadata is attached to the callable itself.
  return Object.fromEntries(
    prefixes.map((prefix) => [
      prefix,
      createCallableRouteHandler(
        `/${prefix}/*`,
        ANY_METHOD,
        async (context: AppProxyHandlerContext) =>
          handleAppProxyRequest(context, proxyAppRequest, personalized),
      ),
    ]),
  );
}
