import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createStorefrontClient } from "../../client/client";
import { StorefrontTimeoutError } from "../../client/errors";
import { createCartServerHandlers } from "../cart/server-handlers";
import { configureLogging } from "../logging";
import { createShopifyRequestContext } from "../request-context";
import { handleShopifyRoutes } from "../request-routing/handle-shopify-routes";
import { assert, createTestLogger } from "../test-utils";

const STORE_DOMAIN = "https://test-store.myshopify.com";
const ASSIGNED = "_shopify_essential=assigned; Path=/; HttpOnly; Secure";
const CART_UPDATED = "_shopify_essential=cart-updated; Path=/; HttpOnly; Secure";
const ADD_LINES = { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] };
const CART = { id: "gid://shopify/Cart/123", checkoutUrl: `${STORE_DOMAIN}/checkout` };
const I18N = { defaultLocale: { country: "CA", language: "FR" } } as const;
const CREATE_CART = "mutation Create { cartCreate(input: {}) { cart { id } } }";
const SHOP_QUERY = "query Shop { shop { name } }";

function request(method: "GET" | "POST", cookie?: string): Request {
  return new Request("https://my-app.com/api/cart", {
    method,
    headers: { "content-type": "application/json", ...(cookie && { cookie }) },
    ...(method === "POST" && { body: JSON.stringify(ADD_LINES) }),
  });
}

function client(incoming: Request, rollouts: boolean = true, defaultTimeoutInMs?: number) {
  return createStorefrontClient({
    type: "private",
    requestContext: createShopifyRequestContext({
      request: incoming,
      i18n: I18N,
      buyerIp: "127.0.0.1",
    }),
    config: {
      storeDomain: STORE_DOMAIN,
      privateStorefrontToken: "private-token",
      rollouts,
      ...(defaultTimeoutInMs !== undefined && { defaultTimeoutInMs }),
    },
  });
}

function jsonResponse(body: unknown, setCookies: string[] = []): Response {
  const headers = new Headers({ "content-type": "application/json" });
  for (const setCookie of setCookies) headers.append("set-cookie", setCookie);
  return new Response(JSON.stringify(body), { headers });
}

function assigned(setCookies: string[] = [ASSIGNED]): Response {
  return jsonResponse({ data: { rolloutsAssign: { userErrors: [] } } }, setCookies);
}

function cartCreated(setCookies: string[] = []): Response {
  return jsonResponse(
    { data: { cartCreate: { cart: CART, userErrors: [], warnings: [] } } },
    setCookies,
  );
}

function proxyRequest(cookie?: string): Request {
  return new Request("https://my-app.com/api/unstable/graphql.json", {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie && { cookie }) },
    body: JSON.stringify({ query: SHOP_QUERY }),
  });
}

function sent(index: number) {
  const call = mockFetch.mock.calls[index];
  assert(call, `expected Storefront API call ${index}`);
  const [url, init] = call as [string, RequestInit & { headers: Headers; body: string }];
  const body = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
  return { url, ...body, cookie: init.headers.get("cookie") };
}

function essentials(headers: Headers): string[] {
  return headers.getSetCookie().filter((cookie) => cookie.startsWith("_shopify_essential="));
}

async function addToCart(incoming: Request, rollouts: boolean = true): Promise<Response> {
  const storefrontClient = client(incoming, rollouts);
  const response = handleShopifyRoutes({
    request: incoming,
    requestContext: storefrontClient.requestContext,
    storefrontClient,
    handlers: [createCartServerHandlers()],
  });
  assert(response, "expected the cart route to match");
  return response;
}

let mockFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockFetch = vi.fn().mockImplementation(() => Promise.resolve(cartCreated()));
  vi.stubGlobal("fetch", mockFetch);
  configureLogging({ logger: createTestLogger() });
});

afterEach(() => {
  configureLogging({});
  vi.unstubAllGlobals();
});

describe("automatic checkout rollouts", () => {
  // Opting in must cover merchants' own cart creates/adds, but cost nothing on other operations.
  it.each([
    ["cart create", CREATE_CART, true],
    ["cart add", 'mutation Add { cartLinesAdd(cartId: "123", lines: []) { cart { id } } }', true],
    [
      "aliased field",
      'mutation Add { added: cartLinesAdd(cartId: "123", lines: []) { cart { id } } }',
      true,
    ],
    [
      "comment before mutation",
      "# cart write\nmutation Make { cartCreate(input: {}) { cart { id } } }",
      true,
    ],
    [
      "root fragment",
      "fragment Add on Mutation { cartCreate(input: {}) { cart { id } } } mutation Make { ...Add }",
      true,
    ],
    [
      "nested fragments",
      "mutation Make { ...Outer } fragment Outer on Mutation { ...Inner } fragment Inner on Mutation { cartCreate(input: {}) { cart { id } } }",
      true,
    ],
    [
      "inline fragment",
      "mutation Make { ... on Mutation { cartCreate(input: {}) { cart { id } } } }",
      true,
    ],
    [
      "inline directive",
      "mutation Make { ... @include(if: true) { cartCreate(input: {}) { cart { id } } } }",
      true,
    ],
    [
      "variable input default",
      'mutation Make($input: CartInput = {note: "hello"}) { cartCreate(input: $input) { cart { id } } }',
      true,
    ],
    ["shop query", SHOP_QUERY, false],
    ["query alias", "query { cartCreate: shop { name } }", false],
    [
      "mutation operation name",
      'mutation cartCreate { cartNoteUpdate(cartId: "123", note: "hello") { cart { id } } }',
      false,
    ],
    [
      "mutation alias",
      'mutation Edit { cartCreate: cartNoteUpdate(cartId: "123", note: "hello") { cart { id } } }',
      false,
    ],
    [
      "mutation comment",
      'mutation Edit { # cartCreate\n cartNoteUpdate(cartId: "123", note: "hello") { cart { id } } }',
      false,
    ],
    [
      "string input",
      'mutation Edit { cartNoteUpdate(cartId: "123", note: "cartLinesAdd { cartCreate }") { cart { id } } }',
      false,
    ],
    [
      "block string input",
      'mutation Edit { cartNoteUpdate(cartId: "123", note: """cartCreate { }""") { cart { id } } }',
      false,
    ],
    [
      "variable default string",
      'mutation Edit($note: String = "cartCreate") { cartNoteUpdate(cartId: "123", note: $note) { cart { id } } }',
      false,
    ],
    [
      "nested alias",
      'mutation Edit { cartNoteUpdate(cartId: "123", note: "hello") { cart { cartCreate: id } } }',
      false,
    ],
    [
      "fragment name",
      'mutation Edit { ...cartCreate } fragment cartCreate on Mutation { cartNoteUpdate(cartId: "123", note: "hello") { cart { id } } }',
      false,
    ],
    [
      "unused fragment",
      'mutation Edit { cartNoteUpdate(cartId: "123", note: "hello") { cart { id } } } fragment Unused on Mutation { cartCreate(input: {}) { cart { id } } }',
      false,
    ],
  ])("selects only cart create/add fields: %s", async (_label, mutation, assigns) => {
    mockFetch.mockImplementation((_url: string, init: RequestInit) => {
      const { query } = JSON.parse(String(init.body));
      return Promise.resolve(query.includes("rolloutsAssign") ? assigned() : cartCreated());
    });
    const storefrontClient = client(request("POST"));

    await storefrontClient.graphql(mutation);

    expect(mockFetch).toHaveBeenCalledTimes(assigns ? 2 : 1);
    expect(sent(assigns ? 1 : 0).query).toBe(mutation);
    expect(sent(assigns ? 1 : 0).cookie).toBe(assigns ? "_shopify_essential=assigned" : null);
    if (assigns) expect(sent(0).query).toContain("rolloutsAssign");
  });

  it("assigns once before every cart send across three callers and every completion position", async () => {
    const add = 'mutation Add { cartLinesAdd(cartId: "123", lines: []) { cart { id } } }';
    const orders = [
      [CREATE_CART, add, SHOP_QUERY],
      [CREATE_CART, SHOP_QUERY, add],
      [add, CREATE_CART, SHOP_QUERY],
      [add, SHOP_QUERY, CREATE_CART],
      [SHOP_QUERY, CREATE_CART, add],
      [SHOP_QUERY, add, CREATE_CART],
    ];
    // The automatic trigger must preserve the one-assignment ordering for warm and cold sessions.
    for (const incomingCookie of [undefined, "_shopify_essential=warm"]) {
      for (const order of orders) {
        for (const completion of [1, 2, 3]) {
          mockFetch.mockClear();
          const assignmentReply = Promise.withResolvers<Response>();
          mockFetch.mockImplementation((_url: string, init: RequestInit) => {
            const { query } = JSON.parse(String(init.body));
            return query.includes("rolloutsAssign")
              ? assignmentReply.promise
              : Promise.resolve(cartCreated());
          });
          const storefrontClient = client(request("POST", incomingCookie));
          const pending = [];
          for (const [index, mutation] of order.entries()) {
            pending.push(storefrontClient.graphql(mutation));
            if (index + 1 === completion) {
              const cartCalls = mockFetch.mock.calls.filter(
                (_, call) => sent(call).query === CREATE_CART || sent(call).query === add,
              );
              expect(
                cartCalls,
                `${order.join(" -> ")} before completion ${completion}`,
              ).toHaveLength(0);
              assignmentReply.resolve(assigned());
              await Promise.all(pending);
            }
          }
          await Promise.all(pending);
          expect(mockFetch).toHaveBeenCalledTimes(4);
          const calls = mockFetch.mock.calls.map((_, index) => sent(index));
          expect(calls.filter(({ query }) => query.includes("rolloutsAssign"))).toHaveLength(1);
          expect(
            calls
              .filter(({ query }) => query === CREATE_CART || query === add)
              .map(({ cookie }) => cookie),
          ).toEqual(["_shopify_essential=assigned", "_shopify_essential=assigned"]);
        }
      }
    }
  });

  it("assigns a cold buyer before the cart write and returns one _shopify_essential", async () => {
    mockFetch.mockResolvedValueOnce(assigned()).mockResolvedValueOnce(cartCreated([CART_UPDATED]));

    const response = await addToCart(request("POST"));

    const assign = sent(0);
    expect(assign.url).toBe(`${STORE_DOMAIN}/api/2027-01/graphql.json`);
    expect(assign.query).toContain("@inContext(country: $country, language: $language)");
    expect(assign.variables).toEqual({ country: "CA", language: "FR" });
    expect(sent(1).cookie).toBe("_shopify_essential=assigned");
    expect(essentials(response.headers)).toEqual([CART_UPDATED]);
    expect(response.headers.get("cache-control")).toContain("private");
  });

  // Review ask: a call cancelled before it starts sends nothing, so it can't change the session.
  it("sends no assignment for a cart create whose own signal was already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller gave up"));
    const storefrontClient = client(request("POST"));

    await expect(
      storefrontClient.graphql(CREATE_CART, { signal: controller.signal }),
    ).rejects.toThrow("caller gave up");
    await storefrontClient.graphql(SHOP_QUERY);

    expect(mockFetch).toHaveBeenCalledOnce();
    expect(sent(0).query).toBe(SHOP_QUERY);
  });

  it("sends the assigned session on a Storefront API call made after the assignment", async () => {
    mockFetch
      .mockResolvedValueOnce(assigned())
      .mockResolvedValueOnce(cartCreated())
      .mockResolvedValueOnce(jsonResponse({ data: { shop: { name: "Shop" } } }));
    const storefrontClient = client(request("POST", "_shopify_essential=old; cart=123"));

    await storefrontClient.graphql(CREATE_CART);
    await storefrontClient.graphql(SHOP_QUERY);

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(sent(0).query).toContain("rolloutsAssign");
    expect(sent(0).cookie).toBe("_shopify_essential=old; cart=123");
    expect(sent(1).query).toBe(CREATE_CART);
    expect(sent(2).query).toBe(SHOP_QUERY);
    expect(sent(2).cookie).toBe("cart=123; _shopify_essential=assigned");
  });

  it("returns a cold buyer's session from an earlier call when the assignment keeps it", async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ data: { shop: { name: "Shop" } } }, [CART_UPDATED]))
      .mockResolvedValueOnce(assigned([]));
    const storefrontClient = client(request("POST"));

    await storefrontClient.graphql(SHOP_QUERY);
    await storefrontClient.graphql(CREATE_CART);
    const headers = new Headers();
    storefrontClient.requestContext.applyResponseHeaders(headers, 200);

    expect(sent(1).cookie).toBe("_shopify_essential=cart-updated");
    expect(essentials(headers)).toEqual([CART_UPDATED]);
  });

  it("shares one assignment between concurrent client cart creates", async () => {
    mockFetch.mockResolvedValueOnce(assigned());
    const storefrontClient = client(request("POST"));

    await Promise.all([
      storefrontClient.graphql(CREATE_CART),
      storefrontClient.graphql(CREATE_CART),
    ]);

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(sent(0).query).toContain("rolloutsAssign");
    expect(sent(1).query).toBe(CREATE_CART);
    expect(sent(2).query).toBe(CREATE_CART);
  });

  it("holds a call started during the assignment until the assignment settles", async () => {
    mockFetch
      .mockResolvedValueOnce(assigned())
      .mockResolvedValueOnce(jsonResponse({ data: { shop: { name: "Shop" } } }));
    const storefrontClient = client(request("POST"));

    const assignment = storefrontClient.graphql(CREATE_CART);
    const query = storefrontClient.graphql(SHOP_QUERY);
    await Promise.all([assignment, query]);

    const queryCall = mockFetch.mock.calls.findIndex(
      (_, index) => sent(index).query === SHOP_QUERY,
    );
    expect(queryCall).toBeGreaterThan(0);
    expect(sent(queryCall).cookie).toBe("_shopify_essential=assigned");
  });

  it("doesn't treat a malformed success as assigned", async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ data: {} }, [ASSIGNED]))
      .mockResolvedValueOnce(cartCreated());

    const response = await addToCart(request("POST"));

    expect(sent(1).cookie).toBeNull();
    expect(essentials(response.headers)).toEqual([]);
  });

  it("doesn't treat userErrors as assigned", async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse(
          { data: { rolloutsAssign: { userErrors: [{ code: "ASSIGNMENT_FAILED" }] } } },
          [ASSIGNED],
        ),
      )
      .mockResolvedValueOnce(cartCreated());

    const response = await addToCart(request("POST"));

    expect(sent(1).cookie).toBeNull();
    expect(essentials(response.headers)).toEqual([]);
  });

  it("writes the cart when the assignment fails", async () => {
    mockFetch.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(cartCreated());

    const response = await addToCart(request("POST", "_shopify_essential=old"));

    expect(response.status).toBe(200);
    expect(sent(1).query).toContain("cartCreate");
    expect(sent(1).cookie).toBe("_shopify_essential=old");
  });

  it("does not assign a cart mutation on a GET request", async () => {
    const storefrontClient = client(request("GET"));

    await storefrontClient.graphql(CREATE_CART);
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(sent(0).query).toBe(CREATE_CART);
  });

  it("keeps a reply's session out of later calls on a static request context", async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ data: { shop: { name: "Shop" } } }, [ASSIGNED]))
      .mockResolvedValueOnce(jsonResponse({ data: { shop: { name: "Shop" } } }));
    const storefrontClient = createStorefrontClient({
      type: "private_no_buyer_context",
      requestContext: createShopifyRequestContext({
        request: { headers: new Headers() },
        i18n: I18N,
      }),
      config: { storeDomain: STORE_DOMAIN, privateStorefrontToken: "private-token" },
    });

    await storefrontClient.graphql(SHOP_QUERY);
    await storefrontClient.graphql(SHOP_QUERY);

    expect(sent(1).cookie).toBeNull();
  });

  it("doesn't assign without the rollouts option", async () => {
    mockFetch.mockResolvedValueOnce(cartCreated());

    await addToCart(request("POST"), false);

    expect(mockFetch).toHaveBeenCalledOnce();
    expect(sent(0).query).toContain("cartCreate");
  });

  it("sends a proxied call started during the assignment with the assigned session", async () => {
    const assignmentReply = Promise.withResolvers<Response>();
    mockFetch
      .mockReturnValueOnce(assignmentReply.promise)
      .mockResolvedValueOnce(jsonResponse({ data: { shop: { name: "Shop" } } }));
    const incoming = proxyRequest();
    const storefrontClient = client(incoming);

    const assignment = storefrontClient.graphql(CREATE_CART);
    const proxied = handleShopifyRoutes({
      request: incoming,
      requestContext: storefrontClient.requestContext,
      storefrontClient,
      handlers: [],
    });
    expect(mockFetch).toHaveBeenCalledOnce();
    assignmentReply.resolve(assigned());
    await Promise.all([assignment, proxied]);

    const [url, init] = mockFetch.mock.calls[1] as [URL, RequestInit];
    expect(url.href).toBe(`${STORE_DOMAIN}/api/unstable/graphql.json`);
    expect(new Headers(init.headers).get("cookie")).toBe("_shopify_essential=assigned");
  });

  it("returns _shopify_essential but no analytics or marketing cookie after a cold add", async () => {
    mockFetch
      .mockResolvedValueOnce(assigned())
      .mockResolvedValueOnce(
        cartCreated([CART_UPDATED, "_shopify_analytics=a; Path=/", "_shopify_marketing=m; Path=/"]),
      );

    const response = await addToCart(request("POST"));

    const names = response.headers.getSetCookie().map((cookie) => cookie.split("=")[0]);
    expect(names).toContain("_shopify_essential");
    expect(names).not.toContain("_shopify_analytics");
    expect(names).not.toContain("_shopify_marketing");
  });

  it("replaces an _shopify_essential forwarded on the headers with the context's session", async () => {
    mockFetch.mockResolvedValueOnce(assigned()).mockResolvedValueOnce(cartCreated([CART_UPDATED]));
    const storefrontClient = client(request("POST", "_shopify_essential=old"));
    await storefrontClient.graphql(CREATE_CART);
    await storefrontClient.graphql(SHOP_QUERY);
    const headers = new Headers();
    headers.append("set-cookie", "_shopify_essential=forwarded; Path=/");
    headers.append("set-cookie", "theme=dark; Path=/");

    storefrontClient.requestContext.applyResponseHeaders(headers, 200);

    expect(headers.getSetCookie()).toEqual(["theme=dark; Path=/", CART_UPDATED]);
  });

  it("removes an older _shopify_essential when a no-cookie assignment keeps the inbound session", async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ data: { shop: { name: "Shop" } } }, [CART_UPDATED]))
      .mockResolvedValueOnce(assigned([]));
    const storefrontClient = client(request("POST", "_shopify_essential=warm"));

    const earlier = storefrontClient.graphql(SHOP_QUERY);
    const assignment = storefrontClient.graphql(CREATE_CART);
    const { headers: earlierHeaders } = await earlier;
    await assignment;
    const headers = new Headers(earlierHeaders);
    headers.append("set-cookie", "theme=dark; Path=/");

    storefrontClient.requestContext.applyResponseHeaders(headers, 200);

    expect(essentials(headers)).toEqual([]);
    expect(headers.getSetCookie()).toContain("theme=dark; Path=/");
  });

  it("keeps a cold buyer's cookie gate closed when an empty assignment overtakes an older reply", async () => {
    const earlierReply = Promise.withResolvers<Response>();
    const assignmentReply = Promise.withResolvers<Response>();
    mockFetch
      .mockReturnValueOnce(earlierReply.promise)
      .mockReturnValueOnce(assignmentReply.promise);
    const storefrontClient = client(request("POST"));

    const earlier = storefrontClient.graphql(SHOP_QUERY);
    const cart = storefrontClient.graphql(CREATE_CART);
    earlierReply.resolve(jsonResponse({ data: { shop: { name: "Shop" } } }, [CART_UPDATED]));
    await earlier;
    assignmentReply.resolve(assigned([]));
    await cart;
    const headers = new Headers();
    storefrontClient.requestContext.applyResponseHeaders(headers, 200);

    expect(essentials(headers)).toEqual([]);
  });

  it.each(["HEAD", "document"])("does not assign on a %s request", async (kind) => {
    const incoming = new Request("https://my-app.com/cart", {
      method: kind === "HEAD" ? "HEAD" : "GET",
      headers: kind === "document" ? { "sec-fetch-dest": "document" } : {},
    });
    await client(incoming).graphql(CREATE_CART);

    expect(mockFetch).toHaveBeenCalledOnce();
    expect(sent(0).query).toBe(CREATE_CART);
  });

  // Product ruling: a cart add from a form posted to a page without JavaScript is a write, so it
  // assigns like any other cart add and its redirect returns the session.
  it("assigns a cart add from a form posted to a page", async () => {
    mockFetch.mockResolvedValueOnce(assigned());
    const incoming = new Request("https://my-app.com/cart", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "sec-fetch-dest": "document",
      },
      body: "merchandiseId=gid%3A%2F%2Fshopify%2FProductVariant%2F1&quantity=1",
    });
    const storefrontClient = client(incoming);

    await storefrontClient.graphql(CREATE_CART);
    const headers = new Headers({ location: "/cart" });
    storefrontClient.requestContext.applyResponseHeaders(headers, 303);

    expect(sent(0).query).toContain("rolloutsAssign");
    expect(sent(1).query).toBe(CREATE_CART);
    expect(essentials(headers)).toEqual([ASSIGNED]);
  });

  it("does not start an assignment for a proxy-only cart write", async () => {
    const incoming = new Request("https://my-app.com/api/2027-01/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: CREATE_CART }),
    });
    const storefrontClient = client(incoming);
    const response = await handleShopifyRoutes({
      request: incoming,
      requestContext: storefrontClient.requestContext,
      storefrontClient,
      handlers: [],
    });

    expect(response?.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledOnce();
    const call = mockFetch.mock.calls[0];
    assert(call, "expected the proxy to send the cart mutation");
    const [url, init] = call as [URL, RequestInit];
    const forwarded = await new Request(url, init).json();
    expect(forwarded).toEqual({ query: CREATE_CART });
  });

  it("leaves an opted-out GET cart mutation unchanged", async () => {
    await client(request("GET"), false).graphql(CREATE_CART);
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(sent(0).query).toBe(CREATE_CART);
  });

  it("throws at creation when rollouts is set and the request context has no request method", () => {
    expect(() =>
      createStorefrontClient({
        type: "private",
        requestContext: createShopifyRequestContext({
          request: { headers: new Headers() },
          i18n: I18N,
          buyerIp: "127.0.0.1",
        }),
        config: {
          storeDomain: STORE_DOMAIN,
          privateStorefrontToken: "private-token",
          rollouts: true,
        },
      }),
    ).toThrow(TypeError);
  });
});

describe("automatic checkout rollouts fail-open", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // `AbortSignal.timeout` runs on the runtime's own timers, which fake timers don't move.
  function useFakeTimeouts(): number[] {
    vi.useFakeTimers();
    const timeouts: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      timeouts.push(ms);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    return timeouts;
  }

  it("writes the cart after about one second when the assignment hangs", async () => {
    const timeouts = useFakeTimeouts();
    mockFetch
      .mockReturnValueOnce(new Promise<Response>(() => {}))
      .mockResolvedValueOnce(cartCreated());

    const pending = addToCart(request("POST"));
    await vi.advanceTimersByTimeAsync(1_000);
    const response = await pending;

    expect(timeouts[0]).toBe(1_000);
    expect(response.status).toBe(200);
    expect(sent(1).query).toContain("cartCreate");
  });

  // Review ask: `defaultTimeoutInMs` bounds the whole call, its wait for the assignment included.
  it("throws StorefrontTimeoutError when the assignment outlasts the call's timeout", async () => {
    useFakeTimeouts();
    mockFetch.mockReturnValueOnce(new Promise<Response>(() => {}));
    let outcome: unknown = "pending";
    void client(request("POST"), true, 100)
      .graphql(CREATE_CART)
      .then(
        () => (outcome = "resolved"),
        (error: unknown) => (outcome = error),
      );

    await vi.advanceTimersByTimeAsync(100);

    expect(outcome).toBeInstanceOf(StorefrontTimeoutError);
    expect(mockFetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
  });

  it("rejects a call whose own signal aborts while it waits for the assignment", async () => {
    const assignmentReply = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(assignmentReply.promise);
    const storefrontClient = client(request("POST"));
    const controller = new AbortController();

    const cart = storefrontClient.graphql(CREATE_CART);
    const query = storefrontClient.graphql(SHOP_QUERY, { signal: controller.signal });
    controller.abort(new Error("caller gave up"));
    const outcome = await query.then(
      () => "resolved",
      (error: unknown) => error,
    );

    expect(outcome).toBeInstanceOf(Error);
    expect(mockFetch).toHaveBeenCalledOnce();
    assignmentReply.resolve(assigned());
    await cart;
  });
});
