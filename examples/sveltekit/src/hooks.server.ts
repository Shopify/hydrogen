import { MOCK_SHOP, PRIVATE_STOREFRONT_API_TOKEN, PUBLIC_STORE_DOMAIN } from "$app/env/private";
import { createRequestSessionManager } from "@shared/request-session";
import { createRequestStorefront } from "@shared/request-storefront";
import {
  STOREFRONT_CACHE_MAX_ENTRIES,
  createStorefrontCacheAdapter,
} from "@shared/storefront-cache";
import {
  createCartServerHandlers,
  handleShopifyRedirects,
  handleShopifyRoutes,
} from "@shopify/hydrogen";
import type { Handle } from "@sveltejs/kit/hooks";
import { LRUCache } from "lru-cache";

import { createCustomerSessionManager, customerSessionHandlers } from "#lib/customer-account.ts";
import { routeTemplates } from "#lib/route-templates.ts";

export const cartHandlers = createCartServerHandlers();
const storefrontCache = createStorefrontCacheAdapter(
  new LRUCache<string, object>({ max: STOREFRONT_CACHE_MAX_ENTRIES }),
);

export const handle: Handle = async ({ event, resolve }) => {
  const { requestContext, storefrontClient, storefront } = createRequestStorefront({
    // `src/env.ts` declares these variables. SvelteKit reads them from the environment and `.env`.
    env: { MOCK_SHOP, PRIVATE_STOREFRONT_API_TOKEN, PUBLIC_STORE_DOMAIN },
    request: event.request,
    cache: storefrontCache,
  });
  const sessionManager = storefront.customerAccountsEnabled
    ? await createCustomerSessionManager(event.request)
    : createRequestSessionManager(event.request);

  const shopifyRoute = handleShopifyRoutes({
    request: event.request,
    requestContext,
    sessionManager,
    storefrontClient,
    routeTemplates,
    handlers: storefront.customerAccountsEnabled
      ? [cartHandlers, customerSessionHandlers]
      : [cartHandlers],
  });
  if (shopifyRoute) return shopifyRoute;

  event.locals.storefront = storefront;
  event.locals.shopifyRequestContext = requestContext;
  event.locals.storefrontClient = storefrontClient;

  const response = await resolve(event);

  if (response.status === 404) {
    const redirect = await handleShopifyRedirects({
      request: event.request,
      routeTemplates,
      storefrontClient,
    });

    if (redirect) return redirect;
  }

  const finalResponse = new Response(response.body, response);
  requestContext.applyResponseHeaders(finalResponse.headers);
  return finalResponse;
};
