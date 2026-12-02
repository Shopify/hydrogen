import { errorMessage } from "../async.ts";
import { CART_LINES_READ, readCheckoutCart } from "../shopify/checkout-cart.ts";
import { fail, noEvent, type Verdict, type VerifyInput } from "./verdict.ts";

/** The Standard Events are not read. */
type VerifyCheckoutInput = Pick<
  VerifyInput,
  "checkout" | "agentCompleted" | "storefrontUrl" | "interrupt"
> & {
  /** The pinned variant. */
  variantId: string;
};

/**
 * Decides the result of `hand-off-to-checkout` from the first checkout navigation of the main
 * frame and the Storefront API cart of its token, and, only when there was no checkout navigation,
 * from whether the agent confirmed completion. The caller stops the agent at the first checkout
 * navigation and confirms the detach first. The reasons do not add the cart token, the checkout
 * URL, or the cart ID. First match decides:
 *
 * 1. No checkout navigation: fail when the agent confirmed completion, else indeterminate.
 * 2. The tokenless Storefront API `cart` query by the token only (no key) throws or returns
 *    GraphQL errors: indeterminate.
 * 3. It returns no cart: fail. The checkout's cart is not a cart of this store.
 * 4. The first {@link CART_LINES_READ} lines of the cart have no line of the pinned variant with a
 *    quantity of 1 or more: fail.
 * 5. Else pass.
 */
export async function verifyHandOffToCheckout({
  checkout,
  agentCompleted,
  storefrontUrl,
  interrupt,
  variantId,
}: VerifyCheckoutInput): Promise<Verdict> {
  if (checkout === undefined) {
    return noEvent(
      agentCompleted,
      "The agent reports that it went to checkout, but the browser did not navigate to a /checkouts/cn/ page.",
      "The browser did not navigate to a /checkouts/cn/ page by the time Stagehand was disconnected.",
    );
  }
  let lines: Awaited<ReturnType<typeof readCheckoutCart>>;
  try {
    lines = await readCheckoutCart(storefrontUrl, checkout.token, interrupt);
  } catch (error) {
    interrupt.throwIfAborted();
    return {
      status: "indeterminate",
      reason: `Storefront API cart read failed: ${errorMessage(error)}`,
    };
  }
  if (lines === null) {
    return fail(
      "The Storefront API returned no cart for the checkout's cart token, so the checkout is not for a cart of this store.",
    );
  }
  if (!lines.some((line) => line.variantId === variantId && line.quantity >= 1)) {
    return fail(
      `The checkout's cart has no line of the pinned variant among its first ${CART_LINES_READ} lines.`,
    );
  }
  return {
    status: "pass",
    reason:
      "The browser navigated to checkout, and the Storefront API cart of that checkout holds the pinned variant.",
  };
}
