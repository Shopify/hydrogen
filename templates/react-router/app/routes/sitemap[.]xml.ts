import { withStorefrontRateLimit } from "@shopify/hydrogen";

import { createSitemapIndexResponse } from "~/lib/sitemap";
import { storefrontClientContext } from "~/lib/storefront";

import type { Route } from "./+types/sitemap[.]xml";

export const loader = withStorefrontRateLimit(async ({ context, request }: Route.LoaderArgs) =>
  createSitemapIndexResponse({ request, storefrontClient: context.get(storefrontClientContext) }),
);
