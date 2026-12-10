import { getRuntimeEnv } from "@shared/private-env";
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
import { defineMiddleware } from "astro:middleware";
import { LRUCache } from "lru-cache";

import { createCustomerSessionManager, customerSessionHandlers } from "./lib/customer-account";
import { routeTemplates } from "./route-templates";

const cartHandlers = createCartServerHandlers();
const storefrontCache = createStorefrontCacheAdapter(
  new LRUCache<string, object>({ max: STOREFRONT_CACHE_MAX_ENTRIES }),
);

// A production build keeps a private `.env` value only in a module that names its key, and
// `pnpm start` does not load `.env`. So name each key that the storefront mode reads here.
// A value from the runtime environment still wins.
const buildEnv: Record<string, string | undefined> = {
  MOCK_SHOP: import.meta.env.MOCK_SHOP,
  PRIVATE_STOREFRONT_API_TOKEN: import.meta.env.PRIVATE_STOREFRONT_API_TOKEN,
  PUBLIC_STORE_DOMAIN: import.meta.env.PUBLIC_STORE_DOMAIN,
};

export const onRequest = defineMiddleware(async ({ locals, request }, next) => {
  const { requestContext, storefrontClient, storefront } = createRequestStorefront({
    env: { ...buildEnv, ...getRuntimeEnv() },
    request,
    cache: storefrontCache,
  });
  const sessionManager = storefront.customerAccountsEnabled
    ? await createCustomerSessionManager(request)
    : createRequestSessionManager(request);

  const shopifyRoute = handleShopifyRoutes({
    request,
    requestContext,
    sessionManager,
    storefrontClient,
    routeTemplates,
    handlers: storefront.customerAccountsEnabled
      ? [cartHandlers, customerSessionHandlers]
      : [cartHandlers],
  });
  if (shopifyRoute) return shopifyRoute;

  locals.storefront = storefront;
  locals.shopifyRequestContext = requestContext;
  locals.storefrontClient = storefrontClient;

  const response = await next();

  if (response.status === 404) {
    const redirect = await handleShopifyRedirects({
      request,
      routeTemplates,
      storefrontClient,
    });

    if (redirect) return redirect;
  }

  const finalResponse = new Response(response.body, response);
  requestContext.applyResponseHeaders(finalResponse.headers);
  const cspHeader = finalResponse.headers.get("Content-Security-Policy");
  if (cspHeader) {
    // Astro hashes styles, but does not expose style-src-attr in its CSP configuration.
    // Allow dynamic product swatches to set their background color.
    finalResponse.headers.set(
      "Content-Security-Policy",
      `${cspHeader} style-src-attr 'unsafe-inline';`,
    );
  }
  return finalResponse;
});
