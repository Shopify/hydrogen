import type { TadaDocumentNode } from "gql.tada";

import { getHydrogenCacheStatus } from "../core/cache/cache-status";
import { createFetchWithCache } from "../core/cache/fetch-with-cache";
import type { FetchCacheOptions, FetchCacheResponseContext } from "../core/cache/fetch-with-cache";
import type { CacheInstance } from "../core/cache/run-with-cache";
import type { CachingStrategy } from "../core/cache/strategies";
import {
  DEFAULT_TIMEOUT_IN_MS,
  HYDROGEN_USER_AGENT,
  STOREFRONT_API_VERSION,
} from "../core/constants";
import {
  HYDROGEN_VERSION_HEADER,
  REQUEST_GROUP_ID_HEADER,
  SDK_VARIANT_HEADER,
  SDK_VARIANT_SOURCE_HEADER,
  SDK_VERSION_HEADER,
  SHOPIFY_STOREFRONT_S_HEADER,
  SHOPIFY_STOREFRONT_Y_HEADER,
  STOREFRONT_ACCESS_TOKEN_HEADER,
  STOREFRONT_BUYER_IP_HEADER,
  STOREFRONT_ID_HEADER,
  STOREFRONT_PRIVATE_TOKEN_HEADER,
  SHOPIFY_UNIQUE_TOKEN_HEADER,
  SHOPIFY_VISIT_TOKEN_HEADER,
} from "../core/headers";
import type { ShopifyLocale } from "../core/i18n/types";
import type { ShopifyRequestContext } from "../core/request-context";
import { RATE_LIMITED_STATUS } from "../core/request-routing/rate-limit";
import {
  assignRollouts,
  isCartAddMutation,
  ROLLOUTS_ASSIGN_API_VERSION,
  type RolloutsAssignSend,
} from "../core/rollouts/assign";
import { normalizeStoreDomain } from "../core/url";
import type { AnyStorefrontQueryString } from "../graphql";
import { StorefrontApiError, StorefrontTimeoutError } from "./errors";
import { getI18nVariableNames } from "./i18n-variables";
import type {
  ClientType,
  CreateStorefrontClientArgs,
  GraphQLFormattedError,
  StorefrontClient,
  StorefrontGraphqlResult,
} from "./types";

type DocLike = TadaDocumentNode<unknown, unknown> | AnyStorefrontQueryString;
type FetchInput = Parameters<typeof globalThis.fetch>[0];
type FetchInit = Parameters<typeof globalThis.fetch>[1];
type ResolvedStorefrontFetch = (
  input: FetchInput,
  init: FetchInit,
  cacheOptions: FetchCacheOptions | undefined,
) => Promise<Response>;

const REQUEST_CACHE_KEY_HEADERS = new Set([
  "content-type",
  "user-agent",
  SDK_VARIANT_HEADER.toLowerCase(),
  SDK_VARIANT_SOURCE_HEADER.toLowerCase(),
  SDK_VERSION_HEADER.toLowerCase(),
  HYDROGEN_VERSION_HEADER.toLowerCase(),
  STOREFRONT_ACCESS_TOKEN_HEADER.toLowerCase(),
  STOREFRONT_PRIVATE_TOKEN_HEADER.toLowerCase(),
]);
const REQUEST_IDENTITY_HEADERS = new Set([
  "cookie",
  REQUEST_GROUP_ID_HEADER.toLowerCase(),
  STOREFRONT_BUYER_IP_HEADER.toLowerCase(),
  SHOPIFY_UNIQUE_TOKEN_HEADER.toLowerCase(),
  SHOPIFY_VISIT_TOKEN_HEADER.toLowerCase(),
  SHOPIFY_STOREFRONT_Y_HEADER.toLowerCase(),
  SHOPIFY_STOREFRONT_S_HEADER.toLowerCase(),
]);
// 304 Not Modified is a 3xx but not a redirect, so it falls through to the non-OK handling.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CACHE_ENABLED_GRAPHQL_CLIENTS = new WeakSet<StorefrontClient["graphql"]>();
const SHOULD_CACHE_RESULT = Symbol();
// A registered symbol, because the `development` build has its own copy of this module. A client
// from `@shopify/hydrogen` and an option set by `@shopify/hydrogen/customer-account` must agree.
const API_VERSION = Symbol.for("shopify.hydrogen.storefront-api-version");
const PRIVATE_RESPONSE_DIRECTIVES = new Set(["private", "no-store"]);
const STOREFRONT_PRIVATE_RESPONSE_PERSONALIZATION_REASON = "storefront-api-private-response";

type ShouldCacheResult = (body: object) => boolean;

class StorefrontCacheConfigError extends Error {}

export function withStorefrontClientCache<TOptions extends object>(
  client: Pick<StorefrontClient, "graphql">,
  options: TOptions,
  strategy: CachingStrategy,
  shouldCacheResult?: ShouldCacheResult,
): TOptions {
  if (!CACHE_ENABLED_GRAPHQL_CLIENTS.has(client.graphql)) return options;

  return { ...options, cache: strategy, [SHOULD_CACHE_RESULT]: shouldCacheResult };
}

/**
 * Sends one `graphql()` call to another Storefront API version, such as `unstable`, for fields
 * that Hydrogen's bundled version doesn't have yet. The bundled schema doesn't type those fields,
 * so pass the query as a plain string and check the result by hand.
 */
export function withStorefrontApiVersion<TOptions extends object>(
  options: TOptions,
  apiVersion: string,
): TOptions {
  return { ...options, [API_VERSION]: apiVersion };
}

/**
 * Creates a Storefront API client that runs typed queries and mutations against your store.
 *
 * Set `type` based on where your code runs and whether customer context is available:
 *
 * |                  | `public`                   | `private`                   | `private_no_buyer_context` |
 * |------------------|------------------------------|-------------------------------|------------------------------|
 * | Runs in          | Browser or mobile            | Server-side rendering         | Background server code    |
 * | Token            | Public access token, or none | Private access token          | Private access token      |
 * | Customer context | Browser request context      | You forward trusted `buyerIp` | None                      |
 * | Best for         | Client-side fetches          | SSR with customer context     | Webhooks, background jobs |
 *
 * Pass a request context from `createShopifyRequestContext`. The client forwards the incoming
 * request's cookies and `Sec-GPC` header to the Storefront API, and fills `$country`
 * and `$language` variables from the context's locale. The client reads the request headers from
 * the context on each call, so a call sends the Shopify session that the context holds at that
 * moment. Create a client for each incoming request, and create a client at module scope only with
 * a static request context.
 *
 * Keep private clients in server code, where the token can't reach browsers. The function throws an
 * error when you create either private client type in a browser. The function throws a `TypeError`
 * when the request context of a `private` client has no `buyerIp`.
 *
 * @see [Storefront API authentication](https://shopify.dev/docs/api/storefront#authentication)
 * @publicDocs
 */
export function createStorefrontClient<
  const Type extends ClientType,
  const RequestContext extends ShopifyRequestContext,
  const CacheConfig extends CacheInstance | undefined = undefined,
>(
  args: CreateStorefrontClientArgs<RequestContext, Type, CacheConfig>,
): StorefrontClient<
  // Tuple-wrapped to stay non-distributive so an explicit
  // `CacheInstance | undefined` type argument yields one client type, not a
  // union. Note a *value* of that type still unlocks cache options: optional
  // property inference strips `undefined` before it reaches CacheConfig, so
  // definiteness is undecidable here — the runtime guard rejects cache
  // options when no cache instance was actually configured.
  [CacheConfig] extends [CacheInstance] ? { cache?: CachingStrategy } : {},
  Type,
  RequestContext
>;
/**
 * @param args The client type, request context, and store configuration for the new client.
 * @returns The client, with a `graphql()` method that runs queries and mutations.
 */
export function createStorefrontClient(args: CreateStorefrontClientArgs): StorefrontClient {
  const { config, requestContext, type: clientType } = args;

  if (!config.storeDomain) {
    throw new Error("storeDomain is required and must be non-empty");
  }

  const storeUrl = normalizeStoreDomain(config.storeDomain);
  const apiVersion = config.apiVersion ?? STOREFRONT_API_VERSION;
  const apiUrl = `${storeUrl}/api/${apiVersion}/graphql.json`;

  const originFetch = config.fetch ?? globalThis.fetch;
  if (typeof originFetch !== "function") {
    throw new Error(
      "No fetch function available. Pass a fetch option or ensure globalThis.fetch exists.",
    );
  }
  const resolvedFetch = config.cache
    ? createFetchWithCache({
        cache: config.cache,
        waitUntil: config.waitUntil,
        fetch: originFetch as typeof globalThis.fetch,
      })
    : originFetch;

  const timeoutInMs = config.defaultTimeoutInMs ?? DEFAULT_TIMEOUT_IN_MS;
  if (timeoutInMs < 0 || Number.isNaN(timeoutInMs)) {
    throw new Error("defaultTimeoutInMs must be a non-negative number");
  }

  const staticHeaders: Record<string, string> = {
    "content-type": "application/json",
  };
  // Browsers drop a script-set User-Agent or send a CORS preflight for it.
  if (typeof document === "undefined") {
    staticHeaders["user-agent"] = HYDROGEN_USER_AGENT;
  }
  if (config.storefrontId) {
    staticHeaders[STOREFRONT_ID_HEADER] = config.storefrontId;
  }

  switch (clientType) {
    case "private":
    case "private_no_buyer_context":
      if (typeof document !== "undefined") {
        throw new Error(
          "private storefront tokens cannot be used in a browser context. Use a publicStorefrontToken instead.",
        );
      }
      if (!config.privateStorefrontToken) {
        throw new Error("privateStorefrontToken is required");
      }
      staticHeaders[STOREFRONT_PRIVATE_TOKEN_HEADER] = config.privateStorefrontToken;
      break;
    case "public":
      if (config.publicStorefrontToken !== undefined && !config.publicStorefrontToken) {
        throw new Error("publicStorefrontToken must be non-empty when provided");
      }
      if (config.publicStorefrontToken) {
        staticHeaders[STOREFRONT_ACCESS_TOKEN_HEADER] = config.publicStorefrontToken;
      }
      break;
    default:
      clientType satisfies never;
      throw new Error(`Unsupported client type: ${clientType}`);
  }

  const locale = requestContext.locale;

  if (clientType === "private") {
    const { buyerIp } = requestContext;
    if (!buyerIp) {
      throw new TypeError("requestContext.buyerIp is required for private Storefront API clients");
    }
    staticHeaders[STOREFRONT_BUYER_IP_HEADER] = buyerIp;
    if (config.rollouts && requestContext.rolloutsRequest === "unknown") {
      throw new TypeError(
        "requestContext must come from a request with a method when the client sets rollouts",
      );
    }
  }

  async function graphql(
    doc: DocLike | string,
    ...rest: [options?: Record<string, unknown>]
  ): Promise<StorefrontGraphqlResult<DocLike>> {
    const [result] = await execute(doc, rest[0] ?? {}, false);
    return result;
  }

  async function execute(
    doc: DocLike | string,
    options: Record<string, unknown>,
    isRolloutsAssignment: boolean,
  ): Promise<[result: StorefrontGraphqlResult<DocLike>, sent: number]> {
    const opts = options as {
      variables?: Record<string, unknown>;
      signal?: AbortSignal;
      cache?: CachingStrategy;
      [SHOULD_CACHE_RESULT]?: ShouldCacheResult;
      [API_VERSION]?: string;
    };
    const requestUrl = opts[API_VERSION]
      ? `${storeUrl}/api/${opts[API_VERSION]}/graphql.json`
      : apiUrl;

    const queryText = typeof doc === "string" ? doc : (doc as unknown as string);
    if (typeof queryText !== "string") {
      throw new StorefrontApiError(
        "Expected gql() to return a string at runtime. Check gql.tada version compatibility.",
      );
    }

    if (opts.cache && !config.cache) {
      throw new StorefrontCacheConfigError(
        "Storefront API cache options require a cache configured in createStorefrontClient().",
      );
    }

    // Loaded on demand, so only documents with `@defer` load the streaming code and its parser.
    const deferredQuery = queryText.includes("@defer")
      ? (await import("./deferred")).createDeferredQuery(queryText)
      : undefined;
    if (deferredQuery && opts.cache) {
      throw new StorefrontCacheConfigError(
        "A query with @defer can't pass a cache strategy: the client can't cache a streamed response.",
      );
    }

    if (opts.cache?.mode === "private") {
      throw new StorefrontCacheConfigError(
        "Storefront API cache mode 'private' is not supported yet. Use Cache() without private mode, or cache buyer-specific work with createRunWithCache() and an explicit private key.",
      );
    }

    const variables = buildVariables(queryText, opts.variables, locale);
    const externalSignals = [requestContext.signal, opts.signal].filter(
      (signal): signal is AbortSignal => Boolean(signal),
    );

    // Checked before an assignment starts, so a call cancelled before it begins sends nothing.
    throwIfAborted(externalSignals);

    const rolloutsAssignment = isRolloutsAssignment
      ? undefined
      : rollouts && requestContext.rolloutsRequest === "write" && isCartAddMutation(queryText)
        ? requestContext.prepareRollouts(() => assignRollouts(sendRolloutsAssign))
        : requestContext.rolloutsAssignmentInFlight();

    let requestId: string | undefined;
    let responseHeaders: Headers;
    let responseText: string;
    let status: number;
    let timeoutSignal: AbortSignal | undefined;

    // Started before the wait for an assignment, so the wait counts against the call's timeout.
    if (timeoutInMs > 0) {
      timeoutSignal = AbortSignal.timeout(timeoutInMs);
      externalSignals.push(timeoutSignal);
    }

    if (rolloutsAssignment) {
      await settledOrAborted(rolloutsAssignment, externalSignals);
      if (timeoutSignal?.aborted) throw new StorefrontTimeoutError(timeoutInMs);
      throwIfAborted(externalSignals);
    }

    const toRequestError = (error: unknown): Error => {
      if (error instanceof StorefrontApiError) return error;
      if (
        error instanceof DOMException &&
        error.name === "TimeoutError" &&
        timeoutSignal?.aborted
      ) {
        return new StorefrontTimeoutError(timeoutInMs);
      }
      if (error instanceof DOMException && error.name === "AbortError") return error;
      return new StorefrontApiError("SFAPI request failed", { cause: error });
    };

    const requestHeaders = new Headers(staticHeaders);
    const sent = requestContext.applyStorefrontRequestHeaders(requestHeaders, isRolloutsAssignment);
    if (deferredQuery) requestHeaders.set("accept", deferredQuery.accept);

    try {
      const init: PlainRequestInit = {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ query: queryText, variables }),
        // Never follow redirects: runtimes forward custom Shopify credential headers across
        // origins, so a 3xx fails closed through the redirect check below.
        redirect: "manual",
        signal: externalSignals.length > 0 ? AbortSignal.any(externalSignals) : undefined,
      };

      const cacheOptions = createStorefrontCacheOptions(
        requestUrl,
        init,
        queryText,
        opts.cache,
        opts[SHOULD_CACHE_RESULT],
        timeoutInMs > 0 ? timeoutInMs : DEFAULT_TIMEOUT_IN_MS,
      );
      const response = await (resolvedFetch as ResolvedStorefrontFetch)(
        requestUrl,
        init,
        cacheOptions,
      );

      responseHeaders = response.headers;
      requestId = responseHeaders.get("x-request-id") ?? undefined;
      status = response.status;

      // Reject redirects before capturing headers so a rejected response can't set cookies.
      // Browsers hide a manual redirect's status behind an opaque response, so leave it out.
      const isOpaqueRedirect = response.type === "opaqueredirect";
      if (isOpaqueRedirect || REDIRECT_STATUSES.has(status)) {
        // Don't await: a cancel waits on any unread clone (tee) a custom fetch kept.
        void response.body?.cancel().catch(() => {});
        // Name only the target origin, which diagnoses a misconfigured `storeDomain` (e.g. an
        // `http://` domain redirected to https) without logging the target's path or query.
        const locationOrigin = getLocationOrigin(responseHeaders.get("location"), requestUrl);
        throw new StorefrontApiError(
          isOpaqueRedirect
            ? "SFAPI responded with a redirect; redirects are not followed"
            : `SFAPI responded with a redirect (${status}${locationOrigin ? ` to ${locationOrigin}` : ""}); redirects are not followed`,
          { status: isOpaqueRedirect ? undefined : status, requestId, queryText, variables },
        );
      }

      const hydrogenCacheStatus = getHydrogenCacheStatus(responseHeaders);
      if (hydrogenCacheStatus !== "hit" && !isRolloutsAssignment) {
        requestContext.captureSubrequestHeaders(responseHeaders, sent);
      }
      if (isPrivateResponse(responseHeaders)) {
        requestContext.markResponseAsPersonalized(
          STOREFRONT_PRIVATE_RESPONSE_PERSONALIZATION_REASON,
        );
      }

      if (!response.ok) {
        const retryAfter = responseHeaders.get("retry-after") ?? undefined;
        // `applyResponseHeaders()` adds the value when the app answers this error with a `429`.
        if (status === RATE_LIMITED_STATUS && !isRolloutsAssignment) {
          requestContext.captureStorefrontRateLimit?.(retryAfter);
        }
        const bodyHint = await response.text().catch(() => "");
        throw new StorefrontApiError(
          `SFAPI responded with ${status}${bodyHint ? `: ${bodyHint.slice(0, 200)}` : ""}`,
          { status, requestId, retryAfter, queryText, variables },
        );
      }

      const contentType = responseHeaders.get("content-type")?.toLowerCase();
      if (deferredQuery && contentType?.includes("multipart/mixed")) {
        const result = await deferredQuery.readResponse(response, {
          toRequestError,
          errorOptions: { status, requestId, queryText, variables },
        });
        return [
          result.errors
            ? { data: result.data, errors: result.errors, headers: responseHeaders }
            : { data: result.data, headers: responseHeaders },
          sent,
        ];
      }

      responseText = await response.text();
    } catch (error) {
      throw toRequestError(error);
    }

    let json: unknown;
    try {
      json = JSON.parse(responseText);
    } catch (cause) {
      throw new StorefrontApiError(
        `Failed to parse SFAPI response as JSON (${requestUrl}, status ${status})` +
          (responseText ? `: ${responseText.slice(0, 200)}` : ""),
        { status, requestId, cause, queryText, variables },
      );
    }

    if (typeof json !== "object" || json === null || Array.isArray(json)) {
      throw new StorefrontApiError(
        `SFAPI returned unexpected JSON type: ${Array.isArray(json) ? "array" : typeof json}`,
        { status, requestId, queryText, variables },
      );
    }

    const body = json as { data?: unknown; errors?: GraphQLFormattedError[] };
    // The Storefront API can answer deferred fragments inline, in one JSON body.
    deferredQuery?.resolveInline(body, { status, requestId, queryText, variables });
    // Branch to populate the two arms of the StorefrontGraphqlResult union: callers
    // narrowing on `errors` get a non-null `data` only when no errors are present.
    if (body.errors) {
      return [{ data: body.data ?? null, errors: body.errors, headers: responseHeaders }, sent];
    }
    return [{ data: body.data, headers: responseHeaders }, sent];
  }

  const rollouts = clientType === "private" ? config.rollouts : undefined;
  const sendRolloutsAssign: RolloutsAssignSend = (mutation, signal) =>
    execute(mutation, { signal, [API_VERSION]: ROLLOUTS_ASSIGN_API_VERSION }, true);

  const client: StorefrontClient = {
    type: clientType,
    i18n: locale,
    locale,
    graphql: graphql as StorefrontClient["graphql"],
    apiUrl,
    storeUrl,
    storefrontId: config.storefrontId,
    requestContext,
  };

  if (config.cache) CACHE_ENABLED_GRAPHQL_CLIENTS.add(client.graphql);

  return client;
}

function throwIfAborted(signals: AbortSignal[]): void {
  const aborted = signals.find((signal) => signal.aborted);
  if (aborted) {
    throw aborted.reason ?? new DOMException("signal is aborted without reason", "AbortError");
  }
}

function settledOrAborted(promise: Promise<void>, signals: AbortSignal[]): Promise<void> {
  if (signals.length === 0) return promise;
  const signal = AbortSignal.any(signals);
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
    promise.then(resolve, resolve);
  });
}

function getLocationOrigin(location: string | null, baseUrl: string): string | undefined {
  if (!location) return undefined;
  try {
    return new URL(location, baseUrl).origin;
  } catch {
    return undefined;
  }
}

function buildVariables(
  queryText: string,
  userVariables: Record<string, unknown> | undefined,
  locale: ShopifyLocale,
): Record<string, unknown> {
  const variables: Record<string, unknown> = { ...userVariables };

  for (const name of getI18nVariableNames(queryText)) {
    variables[name] = locale[name];
  }

  return variables;
}

type PlainRequestInit = RequestInit & { headers: Headers; body: string; method: string };

function createStorefrontCacheOptions(
  apiUrl: string,
  init: PlainRequestInit,
  queryText: string,
  strategy: CachingStrategy | undefined,
  shouldCacheResult: ShouldCacheResult | undefined,
  backgroundTimeoutInMs: number,
): FetchCacheOptions | undefined {
  if (!strategy) return undefined;

  // Runtime only needs a safety belt for untyped callers. False positives are
  // acceptable because they bypass cache rather than risking mutation caching.
  if (/\bmutation\b/.test(queryText)) return undefined;

  return {
    key: createStorefrontCacheKey(apiUrl, init),
    strategy,
    shouldCacheResponse: async ({ headers, json }: FetchCacheResponseContext) => {
      if (!json || isPrivateResponse(headers)) return false;

      const body = await json().catch(() => undefined);
      if (typeof body !== "object" || body == null || Array.isArray(body) || "errors" in body) {
        return false;
      }

      return shouldCacheResult?.(body) ?? true;
    },
    // A refresh outlives the request that triggered it, so request and caller
    // aborts must not cancel it. It still needs a deadline, even when the caller
    // disabled the client timeout to own the foreground one.
    backgroundSignal: () => AbortSignal.timeout(backgroundTimeoutInMs),
  };
}

function isPrivateResponse(headers: Headers): boolean {
  return (
    headers
      .get("cache-control")
      ?.split(",")
      .some((directive) =>
        PRIVATE_RESPONSE_DIRECTIVES.has(directive.split("=")[0]?.trim().toLowerCase() ?? ""),
      ) ?? false
  );
}

function createStorefrontCacheKey(apiUrl: string, init: PlainRequestInit) {
  return [
    "storefront-api",
    apiUrl,
    init.method,
    init.body,
    [...init.headers]
      .filter(([name]) => {
        const normalized = name.toLowerCase();
        return (
          REQUEST_CACHE_KEY_HEADERS.has(normalized) && !REQUEST_IDENTITY_HEADERS.has(normalized)
        );
      })
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => `${name}:${value}`)
      .join("\n"),
  ] as const;
}
