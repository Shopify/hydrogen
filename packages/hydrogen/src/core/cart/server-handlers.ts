import type { GraphQLFormattedError, StorefrontClient } from "../../client";
import type {
  CustomerSession,
  ReadonlyCustomerSessionManager,
  WritableCustomerSessionManager,
} from "../../customer-account/session";
import { getCustomerSessionRefreshResult } from "../../customer-account/session";
import type { AnyStorefrontQueryString } from "../../graphql";
import { applyPrivateResponseCacheHeaders } from "../headers";
import { getLogger } from "../logging";
import type { ShopifyRequestContext } from "../request-context";
import { createStorefrontRouteResponseHeaders } from "../request-routing/interceptors/proxy";
import {
  RATE_LIMITED_STATUS,
  createRateLimitResponseHeaders,
  isStorefrontRateLimitError,
} from "../request-routing/rate-limit";
import type {
  CallableRouteHandler,
  ShopifyRouteError,
  ShopifyRouteErrorResult,
  ShopifyRouteJsonResult,
  ShopifyRouteRedirectResult,
} from "../request-routing/registered-routes";
import { createCallableRouteHandler } from "../request-routing/registered-routes";
import { getSameOriginPath } from "../url";
import { parseCartRequest } from "./actions";
import type { CartAction, CartLineAddInput } from "./actions";
import {
  cartBuyerIdentitySync,
  type CartBuyerIdentitySync,
  type CartBuyerIdentitySyncContext,
} from "./buyer-identity-sync";
import { getCartIdFromCookie, createCartCookie, createExpiredCartCookie } from "./cookie";
import { registerCartDiscountLink, type CartDiscountLinkContext } from "./discount-link";
import { getCart, getCartId, type CartDataFromQuery } from "./get-cart";
import {
  cartQueries,
  makeCartQueries,
  type CartDataForOptions,
  type CartQueriesForOptions,
  type CreateCartQueriesOptions,
} from "./queries";
import type { CartData } from "./state";
const log = getLogger("cart-api");

const CART_API_PATH = "/api/cart" as const;
const CART_GET_METHOD = "GET" as const;
const CART_POST_METHOD = "POST" as const;
const CART_MUTATION_FAILED_STATUS = 500;
const CART_MUTATION_FAILED_MESSAGE = "Cart mutation failed. Please try again.";
const CART_RATE_LIMITED_MESSAGE = "Cart mutation is rate limited. Please try again later.";
const CART_PERSONALIZATION_REASON = "cart";
const cartServerHandlersCartQuery: unique symbol = Symbol("hydrogen.cartQuery");

/**
 * The response body that the cart GET handler returns.
 *
 * @publicDocs
 */
export type CartGetData<TCart = CartData> = {
  /** The cart, or `null` when the request has no cart ID, the cart doesn't exist, or the cart query returns GraphQL errors. */
  cart: TCart | null;
  /** GraphQL errors from the cart query. The handler also logs the errors on the server. */
  errors?: Array<{ message: string }>;
};

/**
 * The JSON result that the cart GET handler returns. The handler sets private cache headers that keep CDNs and shared caches from storing the cart.
 *
 * @publicDocs
 */
export type CartGetResult<TCart = CartData> = ShopifyRouteJsonResult<CartGetData<TCart>>;

/**
 * Error codes that the cart POST handler returns. Invalid JSON requests return `invalid_cart_request`; changes without a cart ID return `missing_cart`. With `customerSession`, a mutation failure after a token refresh returns `cart_mutation_failed`. With `rateLimitHandling: "response"`, Storefront API rate limits also return `cart_mutation_failed`, with status `429`.
 */
export type CartErrorCode = "invalid_cart_request" | "missing_cart" | "cart_mutation_failed";

/**
 * An error that the cart POST handler returns, with a code that identifies the failure.
 *
 * @publicDocs
 */
export interface CartError extends ShopifyRouteError {
  /** The code that identifies the failure. */
  code: CartErrorCode;
}

/**
 * The route result that the cart POST handler returns. Check `type` to tell the results apart:
 * - `json` answers a JSON request. The result's `data` holds the mutation's `cart`, `userErrors`, and `warnings`.
 * - `redirect` answers a form submission with a `303` redirect to the referring page.
 * - `error` holds a cart error with a code that identifies the failure. A rate-limited form submission gets an error result with `format: "text"`, so the browser shows the message and the `429` status.
 *
 * @publicDocs
 */
export type CartPostResult =
  | ShopifyRouteJsonResult<Record<string, unknown>>
  | ShopifyRouteRedirectResult
  | ShopifyRouteErrorResult<CartError>;

type CartCustomerAccessTokenResult = {
  accessToken?: string;
  commitSession: boolean;
};

type ParsedCartRequestResult =
  | { type: "action"; action: CartAction; bodyCartId: string | null }
  | { type: "response"; response: CartPostResult };

/** The context that you pass to the cart GET handler. */
type CartGetHandlerContext = {
  /** The Storefront API client that runs the cart query. */
  storefrontClient: StorefrontClient;
  /** The incoming request. Omit the request to read the cart ID from the Storefront API client's request context. */
  request?: Request;
};

/** The context that you pass to the cart POST handler. */
type CartPostHandlerContext = {
  /** The cart request, with a JSON, URL-encoded form, or multipart form body. */
  request: Request;
  /** The Storefront API client that runs the cart mutation. */
  storefrontClient: StorefrontClient;
};

/** The extra context that the GET handler needs when you create the handlers with `customerSession`. */
type CartCustomerSessionReadContext = {
  /** The session storage that holds the customer's tokens. */
  sessionManager: ReadonlyCustomerSessionManager;
  /** The current request's context, for checking the customer's login state. */
  requestContext: ShopifyRequestContext;
};

/** The extra context that the POST handler needs when you create the handlers with `customerSession`. */
type CartCustomerSessionWriteContext = {
  /** The session storage that holds the customer's tokens. After a token refresh, the handler commits the session and adds its `Set-Cookie` headers to the response. */
  sessionManager: WritableCustomerSessionManager;
  /** The current request's context, for reading or refreshing the customer's access token. */
  requestContext: ShopifyRequestContext;
};

/** The customer session from `createCustomerSession`. The cart handlers read the customer's login state and access token from the session. */
type CartCustomerSession = CustomerSession;

/** Handles GET requests to `/api/cart` and returns the current cart. */
export type CartGetHandler<
  TCart = CartData,
  TContext extends CartGetHandlerContext = CartGetHandlerContext,
> = CallableRouteHandler<
  TContext,
  CartGetResult<TCart>,
  typeof CART_API_PATH,
  typeof CART_GET_METHOD
>;

/** Handles POST requests to `/api/cart` and runs the cart change that the request body describes. */
export type CartPostHandler<TContext extends CartPostHandlerContext = CartPostHandlerContext> =
  CallableRouteHandler<TContext, CartPostResult, typeof CART_API_PATH, typeof CART_POST_METHOD>;

/**
 * The cart route handlers that `createCartServerHandlers` returns.
 *
 * Register the handlers with `handleShopifyRoutes` to serve the `/api/cart` route that the cart store calls.
 */
export type CartServerHandlers<
  TCartQuery extends AnyStorefrontQueryString = typeof cartQueries.cart,
  TCart extends CartData = CartDataFromQuery<TCartQuery>,
> = {
  /** The cart query document that the handlers run. */
  readonly [cartServerHandlersCartQuery]: TCartQuery | undefined;
  /**
   * Returns the current cart. The handler reads the cart ID from the request's `cartId` search parameter or `cart` cookie. Without a request, the handler reads the cart ID from the Storefront API client's request context.
   *
   * When the cart's buyer country differs from the request's country, the handler resets it with `cartBuyerIdentityUpdate` and returns the repriced cart. B2B carts keep their country.
   *
   * GraphQL errors return a `null` cart with the errors in the response body. The handler throws when the Storefront API request fails.
   *
   * The handler marks the Storefront API client's request context with `markResponseAsPersonalized()` on every call, before it fetches the cart, so `applyResponseHeaders()` makes the page private and uncacheable even when the loader streams the unresolved result. This concerns the CDN and page cache only; the cart route's own response headers are always private. Requests that do not call the cart handler stay cacheable.
   */
  get: CartGetHandler<TCart>;
  /**
   * Runs the cart change that the request describes and returns the updated cart. An add without a cart creates a cart and sets the `cart` cookie. Other changes without a cart return a `missing_cart` error for a JSON request and a redirect for a form submission.
   *
   * When a JSON body names a cart other than the cookie's cart, the handler leaves the cookie unchanged. The handler throws GraphQL and network errors from the mutation. With `rateLimitHandling: "response"`, Storefront API rate limits return a `cart_mutation_failed` error with status `429`: JSON for a JSON request, and plain text for a form submission.
   */
  post: CartPostHandler;
};

/**
 * The cart route handlers that `createCartServerHandlers` returns when you pass `customerSession`. The handlers connect carts to the logged-in customer.
 *
 * Pass `sessionManager` and `requestContext` in each handler's context. A handler throws when it reads the customer session and either value is missing.
 */
export type CartServerHandlersWithCustomerSession<
  TCartQuery extends AnyStorefrontQueryString = typeof cartQueries.cart,
  TCart extends CartData = CartDataFromQuery<TCartQuery>,
> = {
  /** The cart query document that the handlers run. */
  readonly [cartServerHandlersCartQuery]: TCartQuery | undefined;
  readonly [cartBuyerIdentitySync]: CartBuyerIdentitySync;
  /** Returns the cart like the GET handler in `CartServerHandlers`. For a logged-in customer, the handler adds `logged_in=true` to the checkout URL. */
  get: CartGetHandler<TCart, CartGetHandlerContext & CartCustomerSessionReadContext>;
  /**
   * Runs cart changes like the POST handler in `CartServerHandlers`. When an add creates a cart for a logged-in customer, the handler attaches the customer to the new cart. When the handler refreshes the customer's access token and the mutation then fails, it returns `cart_mutation_failed` with status `500`. With `rateLimitHandling: "response"`, Storefront API rate limits return that code with status `429` instead.
   */
  post: CartPostHandler<CartPostHandlerContext & CartCustomerSessionWriteContext>;
};

type AsyncHandlerResult<THandler> = THandler extends (
  ...args: infer _Args
) => Promise<infer TResult>
  ? TResult
  : never;

type CartGetHandlerResult<THandlers> = THandlers extends { get: infer THandler }
  ? AsyncHandlerResult<THandler>
  : never;

type CartDataFromHandlerResult<TResult> = [TResult] extends [never]
  ? never
  : TResult extends { data: { cart: infer TCart } }
    ? NonNullable<TCart> extends CartData
      ? NonNullable<TCart>
      : CartData
    : CartData;

/**
 * Gets the cart data type from the type of your cart server handlers, including the fields from your custom cart fragment.
 *
 * Pass `typeof cartHandlers` to type cart data in your own components and functions.
 *
 * @example
 * ```ts
 * type MyCartData = CartDataFromHandlers<typeof cartHandlers>;
 * ```
 */
export type CartDataFromHandlers<THandlers> = CartDataFromHandlerResult<
  CartGetHandlerResult<THandlers>
>;

/** The cart fragment option for cart server handlers. */
interface CartServerHandlersBaseOptions<
  TCartFragment extends AnyStorefrontQueryString = AnyStorefrontQueryString,
> {
  /**
   * A cart fragment that adds fields to the cart in every cart query and mutation response.
   * Name the fragment `CartFragment` on the `Cart` type.
   *
   * `createCartServerHandlers` throws for any other fragment name or type, and for a fragment with
   * `@defer`, which the cart routes can't stream.
   */
  readonly fragment?: TCartFragment;
  /**
   * Return Storefront API rate limits on cart mutations as `429` errors with safe `Retry-After` headers. Omit to keep throwing, except for failures after a customer session refresh.
   *
   * The option covers mutations only. Cart reads (`get`) still throw. When you set only `rateLimitHandling` on `handleShopifyRoutes`, the router maps a thrown rate limit to a JSON error with the code `rate_limited`, also for a native form submission, which then shows a raw JSON page. Set this option as well to keep `cart_mutation_failed` and the plain-text form response.
   */
  readonly rateLimitHandling?: "response";
}

/** Options for cart server handlers that attach the logged-in customer to new carts. */
interface CartServerHandlersOptionsWithCustomerSession<
  TCartFragment extends AnyStorefrontQueryString = AnyStorefrontQueryString,
> extends CartServerHandlersBaseOptions<TCartFragment> {
  /** The customer session from `createCustomerSession`. Pass the session to attach the logged-in customer to new carts. */
  readonly customerSession: CartCustomerSession;
}

/** Options for cart server handlers without a customer session. */
interface CartServerHandlersOptionsWithoutCustomerSession<
  TCartFragment extends AnyStorefrontQueryString = AnyStorefrontQueryString,
> extends CartServerHandlersBaseOptions<TCartFragment> {
  /** Leave the option out to create carts without a customer. */
  readonly customerSession?: undefined;
}

/** Options for creating cart server handlers. */
export type CreateCartServerHandlersOptions<
  TCartFragment extends AnyStorefrontQueryString = AnyStorefrontQueryString,
> =
  | CartServerHandlersOptionsWithCustomerSession<TCartFragment>
  | CartServerHandlersOptionsWithoutCustomerSession<TCartFragment>;

type CartServerHandlersForOptions<TOptions> = TOptions extends {
  readonly customerSession: CartCustomerSession;
}
  ? CartServerHandlersWithCustomerSession<
      CartQueriesForOptions<TOptions>["cart"],
      CartDataForOptions<TOptions>
    >
  : CartServerHandlers<CartQueriesForOptions<TOptions>["cart"], CartDataForOptions<TOptions>>;

/**
 * Creates the handlers for the `/api/cart` route, which loads and changes the customer's cart.
 *
 * The handlers read the cart ID from the `cart` cookie and set the cookie when they create a cart. A JSON request gets a JSON response, and a form submission gets a `303` redirect to the referring page. With `rateLimitHandling: "response"`, a Storefront API rate limit returns `cart_mutation_failed` with status `429`, `Cache-Control: no-store`, and a valid `Retry-After` header. The body is a JSON error for a JSON request. For a form submission, the body is a plain-text message, because the browser shows that response as a page.
 *
 * Pass `customerSession` to connect carts to the logged-in customer. The handlers then need `sessionManager` and `requestContext` in their context.
 *
 * When you register the handlers with `handleShopifyRoutes`, Hydrogen also answers Shopify discount links at `/discount/{code}`, also under a locale path prefix. The link adds the code to the customer's cart, or creates a cart with the code, and redirects with a `303` to the same-origin `redirect` or `return_to` path, or to `/`. `HEAD` requests get the redirect without the cart write. Prefetches get a `503` without the cart write, so a browser or framework never reuses a redirect that applied no code, and the click requests the link again. A client router's data request for the link, such as a React Router `.data` request, gets a `204` without the cart write, and the router then loads the link as a document. Delete any route of your app for `/discount/{code}`, because Hydrogen answers that path before your framework's router.
 *
 * @example
 * ```ts
 * // Basic setup
 * const cartHandlers = createCartServerHandlers();
 *
 * // With a custom cart fragment
 * const cartHandlers = createCartServerHandlers({
 *   fragment: CART_FRAGMENT,
 * });
 *
 * // With customer session for buyer identity sync
 * const cartHandlers = createCartServerHandlers({
 *   customerSession,
 * });
 * ```
 * @publicDocs
 */
export function createCartServerHandlers(): CartServerHandlers<typeof cartQueries.cart>;
export function createCartServerHandlers<const TOptions extends CreateCartServerHandlersOptions>(
  options: TOptions,
): CartServerHandlersForOptions<TOptions>;
/**
 * @param options A custom cart fragment, the customer session, and opt-in rate-limit handling.
 * @returns The GET and POST handlers to register with `handleShopifyRoutes`.
 */
export function createCartServerHandlers(
  options?: CreateCartServerHandlersOptions,
): CartServerHandlers | CartServerHandlersWithCustomerSession {
  // The cart routes answer with JSON, which can't carry a deferred field's promise.
  if (options?.fragment?.includes("@defer") === true) {
    throw new Error(
      "createCartServerHandlers doesn't stream @defer: the cart routes answer with JSON, so a deferred field would reach the browser empty. Remove @defer from the cart fragment.",
    );
  }
  const queries = options?.fragment
    ? makeCartQueries({ fragment: options.fragment } as CreateCartQueriesOptions)
    : cartQueries;
  const runtimeQueries = queries as RuntimeCartQueries;
  const customerSession = options?.customerSession;

  const handlers = {
    get: createCallableRouteHandler(
      CART_API_PATH,
      CART_GET_METHOD,
      (context: CartGetHandlerContext & Partial<CartCustomerSessionReadContext>) =>
        handleGet(context, runtimeQueries, customerSession),
    ),
    post: createCallableRouteHandler(
      CART_API_PATH,
      CART_POST_METHOD,
      (context: CartPostHandlerContext & Partial<CartCustomerSessionWriteContext>) =>
        handlePost(context, runtimeQueries, customerSession, options?.rateLimitHandling),
    ),
  };

  Object.defineProperty(handlers, cartServerHandlersCartQuery, { value: queries.cart });
  registerCartDiscountLink(handlers, (context, code) =>
    applyDiscountLinkCode(context, code, runtimeQueries, customerSession),
  );
  if (customerSession) {
    // Symbol-keyed and non-enumerable so the capability never registers as a
    // route in handleShopifyRoutes and stays uncallable outside Hydrogen wiring.
    Object.defineProperty(handlers, cartBuyerIdentitySync, {
      value: createCartBuyerIdentitySync(runtimeQueries),
    });
  }
  return handlers as CartServerHandlers | CartServerHandlersWithCustomerSession;
}

type RuntimeCartQueries = typeof cartQueries;
type RuntimeCartData = CartDataFromQuery<RuntimeCartQueries["cart"]>;

function createCartBuyerIdentitySync(queries: RuntimeCartQueries): CartBuyerIdentitySync {
  return {
    updateBuyerIdentity: (context, customerAccessToken) =>
      updateCartBuyerIdentity(context, customerAccessToken, queries),
    expiredCartCookie: createExpiredCartCookie(),
  };
}

async function updateCartBuyerIdentity(
  context: CartBuyerIdentitySyncContext,
  customerAccessToken: string | null,
  queries: RuntimeCartQueries,
): Promise<void> {
  const cartId = getCartIdFromCookie(context.request);
  if (!cartId) return;

  const result = await context.storefrontClient.graphql(queries.cartBuyerIdentityUpdate, {
    variables: { cartId, buyerIdentity: { customerAccessToken } },
    signal: context.signal,
  });
  const { userErrors } = assertMutationData(result, "cartBuyerIdentityUpdate");
  if (userErrors.length > 0) {
    throw new Error(userErrors.map(({ message }) => message).join("\n"));
  }
}

async function handleGet(
  context: CartGetHandlerContext & Partial<CartCustomerSessionReadContext>,
  queries: RuntimeCartQueries,
  customerSession?: CartCustomerSession,
): Promise<CartGetResult> {
  const { request, storefrontClient } = context;
  const { requestContext } = storefrontClient;
  const cartId = getCartId(request ?? requestContext);
  requestContext.markResponseAsPersonalized(CART_PERSONALIZATION_REASON);
  const result = await getCart(cartId, storefrontClient, queries.cart);
  logCartErrors(result.errors);
  const reconciledCart = await reconcileBuyerCountry(result.cart, storefrontClient, queries);
  const cart = await addLoggedInCheckoutParam(reconciledCart, context, customerSession);
  const data = { cart, ...(result.errors && { errors: result.errors }) };
  const headers = createStorefrontRouteResponseHeaders(result.headers);
  applyPrivateResponseCacheHeaders(headers);

  return {
    type: "json",
    data,
    headers,
  };
}

// The Storefront API prices a cart from its persisted buyerIdentity.countryCode,
// not from @inContext, and checkout rewrites that country from the shipping
// address. cartBuyerIdentityUpdate keeps the customer and preferences that the
// input omits but clears email and phone, so the reset echoes those two.
// B2B carts are priced by their company location, so the reset leaves them alone.
async function reconcileBuyerCountry(
  cart: RuntimeCartData | null,
  storefrontClient: StorefrontClient,
  queries: RuntimeCartQueries,
): Promise<RuntimeCartData | null> {
  const requestCountry = storefrontClient.requestContext.i18n.country;
  const buyerIdentity = cart?.buyerIdentity;
  if (
    !cart ||
    !buyerIdentity?.countryCode ||
    buyerIdentity.countryCode === requestCountry ||
    buyerIdentity.purchasingCompany
  ) {
    return cart;
  }

  try {
    const result = await storefrontClient.graphql(queries.cartBuyerIdentityUpdate, {
      variables: {
        cartId: cart.id,
        buyerIdentity: {
          countryCode: requestCountry,
          ...(buyerIdentity.email && { email: buyerIdentity.email }),
          ...(buyerIdentity.phone && { phone: buyerIdentity.phone }),
        },
      },
    });
    const { cart: updatedCart, userErrors } = assertMutationData(result, "cartBuyerIdentityUpdate");
    if (userErrors.length > 0) {
      throw new Error(userErrors.map(({ message }) => message).join("\n"));
    }
    return updatedCart ?? cart;
  } catch (error) {
    log.error("cart country reset failed", {
      error,
      cartCountry: buyerIdentity.countryCode,
      requestCountry,
    });
    return cart;
  }
}

async function applyDiscountLinkCode(
  context: CartDiscountLinkContext,
  code: string,
  queries: RuntimeCartQueries,
  customerSession?: CartCustomerSession,
): Promise<Headers> {
  const { request, storefrontClient } = context;
  const headers = new Headers();
  try {
    const existing = await getCart(getCartIdFromCookie(request), storefrontClient, queries.cart);
    // A failed read (throttling, an outage) must not create a cart that replaces the shopper's cookie.
    if (existing.errors) throw new Error(existing.errors.map(({ message }) => message).join("\n"));

    if (existing.cart) {
      const codes = existing.cart.discountCodes.map(({ code: existingCode }) => existingCode);
      const normalizedCode = code.toLowerCase();
      if (codes.some((existingCode) => existingCode.toLowerCase() === normalizedCode)) {
        return headers;
      }
      const result = await storefrontClient.graphql(queries.cartDiscountCodesUpdate, {
        variables: { cartId: existing.cart.id, discountCodes: [...codes, code] },
      });
      warnDiscountLinkUserErrors(assertMutationData(result, "cartDiscountCodesUpdate").userErrors);
      return headers;
    }

    const customerAccess = await getCartCreateCustomerAccess(true, context, customerSession);
    if (customerAccess.commitSession)
      appendHeaders(headers, await getCustomerSessionHeaders(context));
    const result = await storefrontClient.graphql(queries.cartCreate, {
      variables: {
        input: {
          discountCodes: [code],
          ...(customerAccess.accessToken && {
            buyerIdentity: { customerAccessToken: customerAccess.accessToken },
          }),
        },
      },
    });
    const { cart, userErrors } = assertMutationData(result, "cartCreate");
    warnDiscountLinkUserErrors(userErrors);
    if (cart) headers.append("set-cookie", createCartCookie(cart.id));
    return headers;
  } catch (error) {
    log.error("discount link could not apply code", { error });
    return headers;
  }
}

// The shopper never sees these errors on a redirect, so warn to keep a failing link visible to
// the merchant. Unknown or expired codes aren't user errors: the cart keeps them as not applicable.
function warnDiscountLinkUserErrors(userErrors: ReadonlyArray<{ message: string }>): void {
  if (userErrors.length === 0) return;
  log.warn("discount link code was rejected", {
    userErrors: userErrors.map(({ message }) => message),
  });
}

function logCartErrors(errors: CartGetData["errors"]): void {
  if (!errors?.length) return;
  log.error(errors.map(({ message }) => message).join("\n"));
}

async function handlePost(
  context: CartPostHandlerContext & Partial<CartCustomerSessionWriteContext>,
  queries: RuntimeCartQueries,
  customerSession?: CartCustomerSession,
  rateLimitHandling?: "response",
): Promise<CartPostResult> {
  const { request, storefrontClient } = context;
  const isFormRequest = !request.headers.get("content-type")?.includes("application/json");
  const redirectTarget = safeRedirectTarget(request);

  const parsedCartRequest = await parseCartAction(request, isFormRequest, redirectTarget);
  if (parsedCartRequest.type === "response") return parsedCartRequest.response;

  const cookieCartId = getCartIdFromCookie(request);
  const cartId = parsedCartRequest.bodyCartId ?? cookieCartId;
  const missingCartResponse = getMissingCartResponse(
    parsedCartRequest.action,
    cartId,
    isFormRequest,
    redirectTarget,
  );
  if (missingCartResponse) return missingCartResponse;

  const { action } = parsedCartRequest;
  const customerAccess = await getCartCreateCustomerAccess(
    action.intent === "add" && !cartId,
    context,
    customerSession,
  );
  const customerSessionHeaders = customerAccess.commitSession
    ? await getCustomerSessionHeaders(context)
    : undefined;
  const result = await executeCartMutation(
    action,
    cartId,
    storefrontClient,
    queries,
    customerAccess.accessToken,
    customerSessionHeaders,
    isFormRequest,
    rateLimitHandling,
  );
  if (result.type !== "mutation") return result.response;

  const headers = createStorefrontRouteResponseHeaders(result.headers);
  appendHeaders(headers, customerSessionHeaders);

  // Only persist carts the browser already owns, including newly-created carts.
  if (cartId === cookieCartId && result.cartId !== null && result.cartId !== cookieCartId) {
    headers.append("set-cookie", createCartCookie(result.cartId));
  }

  if (isFormRequest) return redirectResult(redirectTarget, headers);
  return jsonResult(result.data, headers);
}

async function parseCartAction(
  request: Request,
  isFormRequest: boolean,
  redirectTarget: string,
): Promise<ParsedCartRequestResult> {
  try {
    const { action, cartId: bodyCartId } = await parseCartRequest(request);
    return { type: "action", action, bodyCartId };
  } catch (error) {
    if (isFormRequest) return { type: "response", response: redirectResult(redirectTarget) };
    return {
      type: "response",
      response: errorResult("invalid_cart_request", getErrorMessage(error, "Bad Request")),
    };
  }
}

function getMissingCartResponse(
  action: CartAction,
  cartId: string | null,
  isFormRequest: boolean,
  redirectTarget: string,
): CartPostResult | undefined {
  if (action.intent === "add" || cartId) return undefined;
  if (isFormRequest) return redirectResult(redirectTarget);
  return errorResult("missing_cart", "No cart exists. Add an item first.");
}

async function executeCartMutation(
  action: CartAction,
  cartId: string | null,
  storefrontClient: StorefrontClient,
  queries: RuntimeCartQueries,
  customerAccessToken: string | undefined,
  customerSessionHeaders: Headers | undefined,
  isFormRequest: boolean,
  rateLimitHandling: "response" | undefined,
): Promise<
  ({ type: "mutation" } & MutationResult) | { type: "response"; response: CartPostResult }
> {
  try {
    return {
      type: "mutation",
      ...(await executeMutation(action, cartId, storefrontClient, queries, customerAccessToken)),
    };
  } catch (error) {
    if (rateLimitHandling === "response" && isStorefrontRateLimitError(error)) {
      log.error("storefront api rate limited the cart mutation", { error });
      const response = errorResult(
        "cart_mutation_failed",
        CART_RATE_LIMITED_MESSAGE,
        createRateLimitResponseHeaders(error, customerSessionHeaders),
        RATE_LIMITED_STATUS,
      );
      // The browser shows the response to a native form submission as a page. A redirect would
      // hide the `429`, so send the message as plain text.
      return {
        type: "response",
        response: isFormRequest ? { ...response, format: "text" } : response,
      };
    }
    if (!customerSessionHeaders) throw error;
    log.error("cart mutation failed", { error });
    return {
      type: "response",
      response: errorResult(
        "cart_mutation_failed",
        CART_MUTATION_FAILED_MESSAGE,
        customerSessionHeaders,
        CART_MUTATION_FAILED_STATUS,
      ),
    };
  }
}

async function getCustomerSessionHeaders(
  context: Partial<CartCustomerSessionWriteContext>,
): Promise<Headers | undefined> {
  assertCustomerSessionWriteContext(context);
  const sessionHeaders = await context.sessionManager.commit?.();
  if (!sessionHeaders) return undefined;
  return new Headers(sessionHeaders);
}

function appendHeaders(headers: Headers, headersToAppend: Headers | undefined) {
  if (!headersToAppend) return;
  for (const [key, value] of headersToAppend) {
    if (key !== "set-cookie") headers.append(key, value);
  }
  for (const setCookie of headersToAppend.getSetCookie()) {
    headers.append("set-cookie", setCookie);
  }
}

function safeRedirectTarget(request: Request): string {
  return getSameOriginPath(request.headers.get("referer"), new URL(request.url).origin) ?? "/";
}

type MutationResult = {
  data: Record<string, unknown>;
  cartId: string | null;
  headers: Headers;
};

type GraphQLResult<D> = {
  data: D | null;
  errors?: GraphQLFormattedError[];
  headers: Headers;
};

function assertGraphQLData<D>(result: GraphQLResult<D>): NonNullable<D> {
  if (result.errors || !result.data) {
    const message = result.errors?.[0]?.message ?? "GraphQL error";
    throw new Error(message);
  }
  return result.data as NonNullable<D>;
}

function assertMutationData<D, K extends keyof NonNullable<D>>(
  result: GraphQLResult<D>,
  key: K,
): NonNullable<NonNullable<D>[K]> {
  const data = assertGraphQLData(result);
  const payload = data[key];
  if (payload == null) {
    throw new Error(`Missing ${String(key)} in mutation response`);
  }
  return payload as NonNullable<NonNullable<D>[K]>;
}

function createMutationResult(
  cart: unknown,
  userErrors: unknown,
  warnings: unknown,
  headers: Headers,
): MutationResult {
  const storefrontCart = (cart ?? null) as Record<string, unknown> | null;

  return {
    data: { cart: storefrontCart, userErrors, warnings },
    cartId: typeof storefrontCart?.id === "string" ? storefrontCart.id : null,
    headers,
  };
}

type CartMutationClient = Pick<StorefrontClient, "graphql">;

async function executeMutation(
  action: CartAction,
  cartId: string | null,
  storefront: CartMutationClient,
  queries: RuntimeCartQueries,
  customerAccessToken?: string,
): Promise<MutationResult> {
  if (action.intent === "add") {
    return executeAdd(action.lines, cartId, storefront, queries, customerAccessToken);
  }

  if (!cartId) {
    throw new Error("cartId is required for non-add mutations");
  }

  switch (action.intent) {
    case "update": {
      const result = await storefront.graphql(queries.cartLinesUpdate, {
        variables: { cartId, lines: action.lines },
      });
      const { cart, userErrors, warnings } = assertMutationData(result, "cartLinesUpdate");
      return createMutationResult(cart, userErrors, warnings, result.headers);
    }
    case "remove": {
      const result = await storefront.graphql(queries.cartLinesRemove, {
        variables: { cartId, lineIds: action.lineIds },
      });
      const { cart, userErrors, warnings } = assertMutationData(result, "cartLinesRemove");
      return createMutationResult(cart, userErrors, warnings, result.headers);
    }
    case "discount-update": {
      const result = await storefront.graphql(queries.cartDiscountCodesUpdate, {
        variables: { cartId, discountCodes: action.discountCodes },
      });
      const { cart, userErrors, warnings } = assertMutationData(result, "cartDiscountCodesUpdate");
      return createMutationResult(cart, userErrors, warnings, result.headers);
    }
    case "discount-apply":
      return executeDiscountModify(cartId, "apply", action.code, storefront, queries);
    case "discount-remove":
      return executeDiscountModify(cartId, "remove", action.code, storefront, queries);
    case "note-update": {
      const result = await storefront.graphql(queries.cartNoteUpdate, {
        variables: { cartId, note: action.note },
      });
      const { cart, userErrors, warnings } = assertMutationData(result, "cartNoteUpdate");
      return createMutationResult(cart, userErrors, warnings, result.headers);
    }
    case "attributes-update": {
      const result = await storefront.graphql(queries.cartAttributesUpdate, {
        variables: { cartId, attributes: action.attributes },
      });
      const { cart, userErrors, warnings } = assertMutationData(result, "cartAttributesUpdate");
      return createMutationResult(cart, userErrors, warnings, result.headers);
    }
    default: {
      const _exhaustive: never = action;
      throw new Error(`Unhandled cart action intent: ${(_exhaustive as CartAction).intent}`);
    }
  }
}

async function executeAdd(
  lines: CartLineAddInput[],
  cartId: string | null,
  storefront: CartMutationClient,
  queries: RuntimeCartQueries,
  customerAccessToken?: string,
): Promise<MutationResult> {
  if (cartId) {
    const result = await storefront.graphql(queries.cartLinesAdd, {
      variables: { cartId, lines },
    });
    const { cart, userErrors, warnings } = assertMutationData(result, "cartLinesAdd");
    return createMutationResult(cart, userErrors, warnings, result.headers);
  }

  const result = await storefront.graphql(queries.cartCreate, {
    variables: {
      input: {
        lines,
        ...(customerAccessToken && { buyerIdentity: { customerAccessToken } }),
      },
    },
  });
  const { cart, userErrors, warnings } = assertMutationData(result, "cartCreate");
  return createMutationResult(cart, userErrors, warnings, result.headers);
}

async function getCartCreateCustomerAccess(
  createsCart: boolean,
  context: Partial<CartCustomerSessionWriteContext>,
  customerSession?: CartCustomerSession,
): Promise<CartCustomerAccessTokenResult> {
  if (!createsCart || !customerSession) {
    return { commitSession: false };
  }

  assertCustomerSessionWriteContext(context);
  const accessToken = await customerSession.getAccessToken(
    context.sessionManager,
    context.requestContext,
  );
  if (accessToken) return { accessToken, commitSession: false };

  const isLoggedIn = await customerSession.isLoggedIn(
    context.sessionManager,
    context.requestContext,
  );
  if (!isLoggedIn) return { commitSession: false };

  const refreshResult = await getCustomerSessionRefreshResult(
    customerSession,
    context.sessionManager,
    context.requestContext,
  );
  if (refreshResult) {
    return {
      accessToken: refreshResult.accessToken,
      commitSession: refreshResult.status !== "transient",
    };
  }

  const refreshedAccessToken = await customerSession.getOrRefreshAccessToken(
    context.sessionManager,
    context.requestContext,
  );
  return {
    accessToken: refreshedAccessToken,
    commitSession: true,
  };
}

async function addLoggedInCheckoutParam<TCart extends CartData>(
  cart: TCart | null,
  context: Partial<CartCustomerSessionReadContext>,
  customerSession?: CartCustomerSession,
): Promise<TCart | null> {
  if (!cart || !customerSession) return cart;
  assertCustomerSessionReadContext(context);
  if (!(await customerSession.isLoggedIn(context.sessionManager, context.requestContext)))
    return cart;
  if (!cart.checkoutUrl) return cart;

  const checkoutUrl = new URL(cart.checkoutUrl);
  checkoutUrl.searchParams.set("logged_in", "true");
  return { ...cart, checkoutUrl: checkoutUrl.toString() };
}

function assertCustomerSessionContext(
  context: Partial<CartCustomerSessionReadContext | CartCustomerSessionWriteContext>,
): void {
  if (context.sessionManager && context.requestContext) return;
  throw new Error(
    "Cart handlers configured with customerSession require sessionManager and requestContext.",
  );
}

function assertCustomerSessionReadContext(
  context: Partial<CartCustomerSessionReadContext>,
): asserts context is CartCustomerSessionReadContext {
  assertCustomerSessionContext(context);
}

function assertCustomerSessionWriteContext(
  context: Partial<CartCustomerSessionWriteContext>,
): asserts context is CartCustomerSessionWriteContext {
  assertCustomerSessionContext(context);
}

async function executeDiscountModify(
  cartId: string,
  mode: "apply" | "remove",
  code: string,
  storefront: CartMutationClient,
  queries: RuntimeCartQueries,
): Promise<MutationResult> {
  // Read-then-write: SFAPI has no atomic discount modify endpoint, so concurrent
  // requests can overwrite each other's discount codes.
  const cartResult = await storefront.graphql(queries.cart, {
    variables: { id: cartId },
  });
  const cartData = assertGraphQLData(cartResult);

  const currentCodes: string[] = (cartData.cart?.discountCodes ?? []).map((dc) => dc.code);

  const updatedCodes =
    mode === "apply" ? [...currentCodes, code] : currentCodes.filter((c) => c !== code);

  const result = await storefront.graphql(queries.cartDiscountCodesUpdate, {
    variables: { cartId, discountCodes: updatedCodes },
  });
  const { cart, userErrors, warnings } = assertMutationData(result, "cartDiscountCodesUpdate");
  return createMutationResult(cart, userErrors, warnings, result.headers);
}

function jsonResult<TData>(data: TData, headers: HeadersInit = {}): ShopifyRouteJsonResult<TData> {
  return { type: "json", data, headers };
}

function redirectResult(location: string, headers: HeadersInit = {}): ShopifyRouteRedirectResult {
  return { type: "redirect", location, headers };
}

function errorResult(
  code: CartErrorCode,
  message: string,
  headers?: HeadersInit,
  status?: number,
): ShopifyRouteErrorResult<CartError> {
  return {
    type: "error",
    error: { code, message },
    ...(headers && { headers }),
    ...(status !== undefined && { status }),
  };
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) return error.message;
  return fallback;
}
