import type { CartLine } from "@shopify/hydrogen";

import { formatMoney } from "./money";

// Shared by the server render and by the browser updates of the cart views.

/** The cart route that `createCartServerHandlers` serves, which every cart form posts to. */
export const CART_ENDPOINT = "/api/cart";

/** The text and labels of a cart line. */
export function getCartLineText(line: CartLine) {
  const title = line.merchandise?.product.title ?? "Cart item";
  const variant = line.merchandise?.title ?? "";

  return {
    title,
    // A product with one variant calls it "Default Title", which tells the shopper nothing.
    variant: variant === "Default Title" ? "" : variant,
    price: `${formatMoney(line.cost.amountPerQuantity)} each`,
    total: formatMoney(line.cost.totalAmount),
    quantityLabel: `Quantity for ${title}`,
    decreaseLabel: `Decrease quantity for ${title}`,
    increaseLabel: `Increase quantity for ${title}`,
    removeLabel: `Remove ${title} from cart`,
  };
}

/** The ID of the element that shows a line's error. Each cart view on the page has its own prefix. */
export function getCartLineErrorId(prefix: string, lineId: string) {
  return `${prefix}-${lineId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

/** The server has not created this line yet, so a change to it has no line to target. */
export function isOptimisticCartLine(line: CartLine) {
  return line.id.startsWith("optimistic:");
}
