import { getLogger } from "../logging";
import { stripI18nPathPrefix } from "../standard-routes/path";
import {
  RATE_LIMITED_STATUS,
  createRateLimitResponseHeaders,
  isStorefrontRateLimitError,
} from "./rate-limit";
import type {
  CallableRouteHandler,
  HydrogenRouteInterceptor,
  ShopifyRouteHandler,
  ShopifyRouteHandlerContext,
  ShopifyRouteHandlerGroup,
  ShopifyRouteHandlerResult,
  ShopifyRouteResponseResult,
  ShopifyRedirectStatus,
  ShopifyRouteSessionManager,
} from "./route-types";

const log = getLogger("shopify-routes");
const RATE_LIMITED_MESSAGE = "The request was rate limited. Please try again later.";

export type {
  CallableRouteHandler,
  ShopifyRouteError,
  ShopifyRouteErrorResult,
  ShopifyRouteHandler,
  ShopifyRouteHandlerContext,
  ShopifyRouteHandlerGroup,
  ShopifyRouteHandlerResult,
  ShopifyRouteJsonResult,
  ShopifyRouteRedirectResult,
  ShopifyRouteResponseResult,
  ShopifyRedirectStatus,
  ShopifyRouteSessionManager,
} from "./route-types";

/** `method` value that matches every HTTP method. */
export const ANY_METHOD = "*";
/** `pathname` suffix that turns a handler into a prefix match. */
export const WILDCARD_PATHNAME_SUFFIX = "/*";

const HTTP_OK_STATUS = 200;
const HTTP_SEE_OTHER_STATUS = 303;
const HTTP_METHOD_NOT_ALLOWED_STATUS = 405;
const HTTP_BAD_REQUEST_STATUS = 400;
const VALID_REDIRECT_STATUSES = [
  301, 302, 303, 307, 308,
] as const satisfies readonly ShopifyRedirectStatus[];

type RegisteredRouteHandlerResult = ShopifyRouteHandlerResult | ShopifyRouteResponseResult;
type RegisteredRouteHandler = ShopifyRouteHandlerGroup<RegisteredRouteHandlerResult>[string];

type InferredRouteHandlerResult<TResult extends RegisteredRouteHandlerResult> = 0 extends 1 &
  TResult
  ? ShopifyRouteHandlerResult
  : [Extract<TResult, ShopifyRouteResponseResult>] extends [never]
    ? ShopifyRouteHandlerResult
    : [Exclude<TResult, ShopifyRouteResponseResult>] extends [never]
      ? ShopifyRouteResponseResult
      : RegisteredRouteHandlerResult;

/**
 * Creates a custom endpoint in your app for one pathname and HTTP method. Collect handlers in an
 * object, and pass an array of handler objects to `handleShopifyRoutes` in its `handlers` option.
 *
 * Use paths other than `/api/cart`, which the cart server handlers use. Return a JSON, redirect, error, or response result from the handler. Hydrogen sends a JSON result with status `200`, an error result with status `400` by default, and a redirect result with status `303` by default. An error result is JSON unless it sets `format: "text"`. When a redirect result uses a status other than `301`, `302`, `303`, 307, or 308, the promise from `handleShopifyRoutes` rejects. With `rateLimitHandling: "response"` on `handleShopifyRoutes`, a thrown `StorefrontApiError` with status `429` becomes a `429` error response (`code: "rate_limited"`) with a validated `Retry-After` header. Other errors still propagate.
 *
 * Annotate the handler's context parameter with only the fields the handler reads, for example
 * `Omit<ShopifyRouteHandlerContext, "sessionManager">`, so apps without a session manager can
 * register it. Hydrogen infers the context only from an annotated parameter. A handler with no
 * parameter, or with an unannotated destructured parameter, gets the full context, so
 * `handleShopifyRoutes` still requires `sessionManager` for it.
 *
 * Marking `sessionManager` optional in the annotation doesn't make it optional at runtime. It
 * still makes `sessionManager` required, and when an untyped caller omits it, Hydrogen passes a
 * stand-in that throws when the handler uses it. A check such as `if (sessionManager)` is always
 * true, so don't use it as a fallback.
 *
 * @publicDocs
 */
export function createShopifyRouteHandler<
  const TPathname extends string,
  const TMethod extends string,
  TContext extends Partial<ShopifyRouteHandlerContext> = ShopifyRouteHandlerContext,
  TResult extends RegisteredRouteHandlerResult = ShopifyRouteHandlerResult,
>(
  pathname: TPathname,
  method: TMethod,
  handler: (context: TContext) => Promise<TResult>,
): ShopifyRouteHandler<TPathname, TMethod, TContext, InferredRouteHandlerResult<TResult>>;
export function createShopifyRouteHandler<
  const TPathname extends string,
  const TMethod extends string,
  TContext extends Partial<ShopifyRouteHandlerContext> = ShopifyRouteHandlerContext,
>(
  pathname: TPathname,
  method: TMethod,
  handler: (context: TContext) => Promise<ShopifyRouteHandlerResult>,
): ShopifyRouteHandler<TPathname, TMethod, TContext>;
/**
 * @param pathname The URL pathname that the handler matches. A pathname that ends with `/*`, such as `/a/*`, matches that path and every path under it; exact pathnames win over these. Hydrogen doesn't match path parameters.
 * @param method The HTTP method that the handler matches, in uppercase, such as `POST`, or `*` to match every method.
 * @param handler The function that receives the request, its context, the session manager, and the Storefront API client, and returns a JSON, redirect, error, or response result.
 * @returns The handler to add to a handler object.
 */
export function createShopifyRouteHandler<
  const TPathname extends string,
  const TMethod extends string,
  TContext extends Partial<ShopifyRouteHandlerContext> = ShopifyRouteHandlerContext,
  TResult extends ShopifyRouteHandlerResult | ShopifyRouteResponseResult =
    ShopifyRouteHandlerResult,
>(
  pathname: TPathname,
  method: TMethod,
  handler: (context: TContext) => Promise<TResult>,
): ShopifyRouteHandler<TPathname, TMethod, TContext, TResult> {
  return createCallableRouteHandler(pathname, method, handler);
}

export function createCallableRouteHandler<
  const TPathname extends string,
  const TMethod extends string,
  TContext,
  TResult,
>(
  pathname: TPathname,
  method: TMethod,
  handler: (context: TContext) => Promise<TResult>,
): CallableRouteHandler<TContext, TResult, TPathname, TMethod> {
  return Object.assign(handler, { pathname, method });
}

export const handleShopifyRouteHandlers: HydrogenRouteInterceptor = (
  url,
  { request, sessionManager, storefrontClient, requestContext, handlers = [], rateLimitHandling },
) => {
  const routeHandlers = handlers.flatMap((group) => Object.values(group));
  if (routeHandlers.length === 0) return null;

  // Handlers register unprefixed pathnames; under pathname i18n routing the request may carry
  // the locale prefix (`/fr-ca/api/cart`), so match against the stripped path.
  const pathname = stripI18nPathPrefix(url.pathname, requestContext.locale.pathPrefix);
  const pathMatches = matchRouteHandlers(routeHandlers, pathname);
  if (pathMatches.length === 0) return null;

  const match =
    pathMatches.find((candidate) => candidate.method === request.method) ??
    pathMatches.find((candidate) => candidate.method === ANY_METHOD);
  if (!match)
    return Promise.resolve(
      new Response("Method Not Allowed", { status: HTTP_METHOD_NOT_ALLOWED_STATUS }),
    );

  const context = {
    request,
    sessionManager: sessionManager ?? createMissingSessionManager(url.pathname),
    storefrontClient,
    requestContext,
  };
  return invokeRouteHandler(match, context).then(
    (result) => createShopifyRouteResponse(result, request),
    (error: unknown) => {
      // Only a Storefront API `429` becomes a caller `429`, and only with the opt-in. Every other
      // failure keeps propagating so the application boundary decides; a direct handler call
      // (`cartHandlers.get()`) still throws.
      if (rateLimitHandling !== "response" || !isStorefrontRateLimitError(error)) throw error;
      log.error("storefront api rate limited the route handler", { error });
      return createShopifyRouteResponse(
        {
          type: "error",
          error: { code: "rate_limited", message: RATE_LIMITED_MESSAGE },
          status: RATE_LIMITED_STATUS,
          headers: createRateLimitResponseHeaders(error),
        },
        request,
      );
    },
  );
};

// An `async` function turns a throw before the handler returns a promise into a rejection, as the
// route handler contract documents.
async function invokeRouteHandler(
  handler: RegisteredRouteHandler,
  context: ShopifyRouteHandlerContext,
): Promise<RegisteredRouteHandlerResult> {
  return handler(context);
}

// The types already require `sessionManager` for handlers that read it; this
// covers untyped callers, which would otherwise read `undefined` deep inside a handler.
function createMissingSessionManager(pathname: string): ShopifyRouteSessionManager {
  const fail = (): never => {
    throw new Error(
      `The ${pathname} handler needs a session. Pass sessionManager to handleShopifyRoutes.`,
    );
  };
  return {
    getSessionOrigin: fail,
    getSessionItem: fail,
    setSessionItem: fail,
    removeSessionItem: fail,
  };
}

/** Literal pathnames match exactly and win over `/*` wildcard pathnames. */
function matchRouteHandlers(
  routeHandlers: RegisteredRouteHandler[],
  pathname: string,
): RegisteredRouteHandler[] {
  const exactMatches = routeHandlers.filter((handler) => handler.pathname === pathname);
  if (exactMatches.length > 0) return exactMatches;

  return routeHandlers.filter((handler) => matchesWildcardPathname(handler.pathname, pathname));
}

function matchesWildcardPathname(handlerPathname: string, pathname: string): boolean {
  if (!handlerPathname.endsWith(WILDCARD_PATHNAME_SUFFIX)) return false;

  const base = handlerPathname.slice(0, -WILDCARD_PATHNAME_SUFFIX.length);
  return pathname === base || pathname.startsWith(`${base}/`);
}

function createShopifyRouteResponse(
  result: RegisteredRouteHandlerResult,
  request: Request,
): Response {
  if (result.type === "response") return result.response;

  if (result.type === "redirect") {
    const headers = new Headers(result.headers);
    headers.set("location", resolveRedirectLocation(result.location, request));
    return new Response(null, {
      status: getRedirectStatus(result.status),
      headers,
    });
  }

  if (result.type === "error") {
    const headers = new Headers(result.headers);
    const status = result.status ?? HTTP_BAD_REQUEST_STATUS;
    if (result.format === "text") {
      headers.set("content-type", "text/plain; charset=utf-8");
      return new Response(result.error.message, { status, headers });
    }
    headers.set("content-type", "application/json");
    return new Response(JSON.stringify({ error: result.error }), { status, headers });
  }

  const headers = new Headers(result.headers);
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(result.data), {
    status: HTTP_OK_STATUS,
    headers,
  });
}

function getRedirectStatus(status: ShopifyRedirectStatus | undefined): ShopifyRedirectStatus {
  const redirectStatus = status ?? HTTP_SEE_OTHER_STATUS;
  if (VALID_REDIRECT_STATUSES.some((validStatus) => validStatus === redirectStatus)) {
    return redirectStatus;
  }

  throw new Error(
    `Invalid Shopify route redirect status ${redirectStatus}. Expected one of: ${VALID_REDIRECT_STATUSES.join(", ")}.`,
  );
}

function resolveRedirectLocation(location: string, request: Request): string {
  // Absolute Location headers are the best common denominator: browsers accept
  // relative redirects, but framework proxy runtimes like Next.js can require
  // absolute URLs when returning a Response from middleware/proxy code.
  return new URL(location, new URL(request.url).origin).toString();
}
