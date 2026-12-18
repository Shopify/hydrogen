"use client";

import { useState } from "react";

import { useCart } from "@/lib/cart";

type CartTotalsPendingInput = {
  readonly cost?: boolean;
  readonly lines: ReadonlySet<string>;
  readonly note: boolean;
  readonly discountCodes: ReadonlySet<string>;
};

/** Whether a cart change that can change the cart totals is in flight. */
export function isCartTotalsPending(pending: CartTotalsPendingInput): boolean {
  return (
    pending.cost === true ||
    pending.lines.size > 0 ||
    pending.note ||
    pending.discountCodes.size > 0
  );
}

/**
 * The cart's `role="status"` region. It says "Updating cart totals" while a cart change is in
 * flight, then "Cart totals updated" when the change settles, and nothing before the first change.
 *
 * Render it outside the `Suspense` boundary that waits for the full cart (`useSuspenseCart`), so
 * that it mounts with the page and sees each change from its start. Content in that boundary
 * mounts only after the cart's first load, and React mounts it again when its hydration does not
 * match the server HTML. An add-to-cart can start and settle before either, and a status that
 * mounts after the change never sees it pending, so it stays empty.
 */
export function CartStatus() {
  const isPending = useCart(
    (state) => isCartTotalsPending(state.pending) || state.revalidating === true,
  );
  const hasNetworkErrors = useCart((state) => state.errors.network.length > 0);
  const message = useCartStatusMessage(isPending, hasNetworkErrors);

  return (
    <span role="status" className="sr-only">
      {message}
    </span>
  );
}

function useCartStatusMessage(isPending: boolean, hasNetworkErrors: boolean): string {
  const [previousPending, setPreviousPending] = useState(isPending);
  const [sawPending, setSawPending] = useState(isPending);

  if (previousPending !== isPending) {
    setPreviousPending(isPending);
    if (isPending) setSawPending(true);
  }

  if (isPending) return "Updating cart totals";
  if (sawPending && !hasNetworkErrors) return "Cart totals updated";
  return "";
}
