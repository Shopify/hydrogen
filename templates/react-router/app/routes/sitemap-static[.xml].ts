import { withStorefrontRateLimit } from "@shopify/hydrogen";

import { createSitemapPageResponse } from "~/lib/sitemap";
import { storefrontClientContext } from "~/lib/storefront";

import type { Route } from "./+types/sitemap-static[.xml]";

export const loader = withStorefrontRateLimit(async ({ context, request }: Route.LoaderArgs) =>
  createSitemapPageResponse({
    name: "static",
    request,
    storefrontClient: context.get(storefrontClientContext),
  }),
);
