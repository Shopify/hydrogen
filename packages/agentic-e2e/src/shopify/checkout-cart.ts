import { z } from "zod";

import { publicStorefrontClient, readData } from "./storefront.ts";

/** `readCheckoutCart` reads at most this many lines of the cart. */
export const CART_LINES_READ = 100;

// Tokenless, and by the cart token only: no cart key. No `@inContext`: the cart has its own
// context. It reads only the quantity and the variant of each line.
const CHECKOUT_CART_QUERY = `query AgenticE2ECheckoutCart($cartId: ID!, $lines: Int!) {
  cart(id: $cartId) {
    lines(first: $lines) { nodes { quantity merchandise { ... on ProductVariant { id } } } }
  }
}`;

const checkoutCartSchema = z.object({
  cart: z
    .object({
      lines: z.object({
        nodes: z.array(
          z.object({
            quantity: z.number(),
            merchandise: z.object({ id: z.string().optional() }),
          }),
        ),
      }),
    })
    .nullable(),
});

/** One cart line: its variant (`undefined` when the merchandise is not a variant) and quantity. */
export type CheckoutCartLine = { variantId: string | undefined; quantity: number };

/**
 * Reads the first {@link CART_LINES_READ} lines of the cart `gid://shopify/Cart/<token>`, with the
 * cart token only. `null` when the API returns no cart. API and response-shape errors throw.
 */
export async function readCheckoutCart(
  storefrontUrl: URL,
  token: string,
  signal: AbortSignal,
): Promise<CheckoutCartLine[] | null> {
  const client = publicStorefrontClient(storefrontUrl);
  const variables = { cartId: `gid://shopify/Cart/${token}`, lines: CART_LINES_READ };
  const result = await client.graphql(CHECKOUT_CART_QUERY, { variables, signal });
  const { cart } = readData(result, checkoutCartSchema);
  if (cart === null) return null;
  return cart.lines.nodes.map((line) => ({
    variantId: line.merchandise.id,
    quantity: line.quantity,
  }));
}
