import { afterEach, describe, expect, it, vi } from "vitest";

import { CheckoutNavigationLog, type CheckoutNavigation } from "../browser/checkout-navigation.ts";
import { fakeFetch, type FakeResponse } from "../shopify/fake-fetch.ts";
import { verifyHandOffToCheckout } from "./checkout.ts";

// Every test runs the real Hydrogen public client. Only `fetch` is fake.
const STOREFRONT_URL = new URL("https://shop.example/");
const VARIANT = "gid://shopify/ProductVariant/1";
const TOKEN = "hWNsecret-cart-token";
const CHECKOUT: CheckoutNavigation = { token: TOKEN };
const PASS =
  "The browser navigated to checkout, and the Storefront API cart of that checkout holds the pinned variant.";
const NO_CHECKOUT =
  "The browser did not navigate to a /checkouts/cn/ page within 5000 ms after the agent stopped.";
const CLAIMED_CHECKOUT =
  "The agent reports that it went to checkout, but the browser did not navigate to a /checkouts/cn/ page within 5000 ms after the agent stopped.";
const NO_VARIANT =
  "The checkout's cart has no line of the pinned variant among its first 100 lines.";

type Line = { quantity: number; merchandise: { id?: string } };

function cartAnswer(nodes: Line[]): FakeResponse {
  return { body: { data: { cart: { lines: { nodes } } } } };
}

function stubFetch(responses: FakeResponse[]) {
  const fake = fakeFetch(responses);
  vi.stubGlobal("fetch", fake.fetch);
  return fake.requests;
}

/**
 * The pinned variant, a recorded checkout navigation, and an agent that did not confirm
 * completion, with `overrides`.
 */
async function verify(overrides: Partial<Parameters<typeof verifyHandOffToCheckout>[0]> = {}) {
  return verifyHandOffToCheckout({
    waitForCheckout: async () => CHECKOUT,
    agentCompleted: false,
    storefrontUrl: STOREFRONT_URL,
    interrupt: new AbortController().signal,
    variantId: VARIANT,
    ...overrides,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("verifyHandOffToCheckout", () => {
  // Rule 1.
  it.each([
    { agentCompleted: true, verdict: { status: "fail", reason: CLAIMED_CHECKOUT } },
    { agentCompleted: false, verdict: { status: "indeterminate", reason: NO_CHECKOUT } },
  ])(
    "gives $verdict.status when no checkout navigation arrives in the wait and agentCompleted is $agentCompleted",
    async ({ agentCompleted, verdict }) => {
      const waitForCheckout = vi.fn(async () => undefined);

      await expect(verify({ waitForCheckout, agentCompleted })).resolves.toEqual(verdict);
      expect(waitForCheckout).toHaveBeenCalledOnce();
    },
  );

  // Rule 1: the agent can stop before the redirects reach checkout.
  it("waits for a checkout navigation that is not recorded yet, then reads its cart", async () => {
    const requests = stubFetch([cartAnswer([{ quantity: 1, merchandise: { id: VARIANT } }])]);
    const log = new CheckoutNavigationLog();
    const verdict = verify({
      waitForCheckout: async () => log.waitForFirst(5_000, new AbortController().signal),
      agentCompleted: true,
    });

    log.receive(`https://checkout.example/checkouts/cn/${TOKEN}/en-us`);

    await expect(verdict).resolves.toEqual({ status: "pass", reason: PASS });
    expect(requests.map((request) => request.variables.cartId)).toEqual([
      `gid://shopify/Cart/${TOKEN}`,
    ]);
  });

  // Rule 1: a recorded checkout navigation gives no wait.
  it("does not wait when the checkout navigation is already recorded", async () => {
    // A wait would never end: fake time does not pass.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      stubFetch([cartAnswer([{ quantity: 1, merchandise: { id: VARIANT } }])]);
      const log = new CheckoutNavigationLog();
      log.receive(`https://checkout.example/checkouts/cn/${TOKEN}`);

      const verdict = await verify({
        waitForCheckout: async () => log.waitForFirst(5_000, new AbortController().signal),
      });

      expect(verdict).toEqual({ status: "pass", reason: PASS });
    } finally {
      vi.useRealTimers();
    }
  });

  // Rule 2.
  it.each([
    {
      case: "GraphQL errors",
      response: { body: { data: null, errors: [{ message: "Throttled" }] } },
      reason: "Storefront API cart read failed: GraphQL errors: Throttled",
    },
    {
      case: "an HTTP error",
      response: { status: 500, body: "down" },
      reason: expect.stringMatching(/^Storefront API cart read failed: SFAPI responded with 500/),
    },
    {
      case: "a response of another shape",
      response: { body: { data: { cart: { lines: null } } } },
      reason: expect.stringMatching(/^Storefront API cart read failed: Invalid response data: /),
    },
  ])("is indeterminate when the cart read fails with $case", async ({ response, reason }) => {
    stubFetch([response]);

    const verdict = await verify({ agentCompleted: true });

    expect(verdict).toEqual({ status: "indeterminate", reason });
  });

  // Rule 2: an interrupt is not a verdict.
  it("rejects with the interrupt reason when the interrupt cancels the cart read", async () => {
    const interrupt = new AbortController();
    const requests = stubFetch([{ pending: true }]);
    const verdict = verify({ interrupt: interrupt.signal });
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    interrupt.abort(new Error("Interrupted by SIGINT."));

    await expect(verdict).rejects.toThrow("Interrupted by SIGINT.");
    expect(requests[0]?.signal?.aborted).toBe(true);
  });

  // Rule 3.
  it("fails when the API returns no cart for the token", async () => {
    stubFetch([{ body: { data: { cart: null } } }]);

    const verdict = await verify();

    expect(verdict).toEqual({
      status: "fail",
      reason:
        "The Storefront API returned no cart for the checkout's cart token, so the checkout is not for a cart of this store.",
    });
  });

  // Rule 4.
  it.each([
    { case: "no lines", nodes: [] },
    { case: "another variant only", nodes: [{ quantity: 1, merchandise: { id: "gid://other" } }] },
    {
      case: "the pinned variant with quantity 0",
      nodes: [{ quantity: 0, merchandise: { id: VARIANT } }],
    },
    { case: "merchandise that is not a variant", nodes: [{ quantity: 1, merchandise: {} }] },
  ])("fails when the cart has $case", async ({ nodes }) => {
    stubFetch([cartAnswer(nodes)]);

    await expect(verify()).resolves.toEqual({ status: "fail", reason: NO_VARIANT });
  });

  // Rule 5.
  it("passes when a line of the cart holds the pinned variant, with other lines", async () => {
    const requests = stubFetch([
      cartAnswer([
        { quantity: 1, merchandise: { id: "gid://shopify/ProductVariant/99" } },
        { quantity: 2, merchandise: { id: VARIANT } },
      ]),
    ]);

    const verdict = await verify();

    expect(verdict).toEqual({ status: "pass", reason: PASS });
    // One tokenless read of the cart by its token only: no key.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toMatch(/^https:\/\/shop\.example\/api\/[^/]+\/graphql\.json$/);
    expect(requests[0]?.query).toContain("cart(id: $cartId)");
    expect(requests[0]?.query).toContain("lines(first: $lines)");
    expect(requests[0]?.variables).toEqual({ cartId: `gid://shopify/Cart/${TOKEN}`, lines: 100 });
    expect(requests[0]?.headers.has("X-Shopify-Storefront-Access-Token")).toBe(false);
  });
});
