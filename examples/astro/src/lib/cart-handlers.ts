import { createCartServerHandlers } from "@shopify/hydrogen";

/**
 * Serves `/api/cart` through `handleShopifyRoutes` in `src/middleware.ts`, and reads the cart for
 * the server-rendered `/cart` page.
 */
export const cartHandlers = createCartServerHandlers();
