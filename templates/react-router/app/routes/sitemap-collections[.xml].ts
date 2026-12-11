import { withStorefrontRateLimit } from "@shopify/hydrogen";

import { routeTemplates } from "~/lib/route-templates";
import { createSitemapPageResponse } from "~/lib/sitemap";
import { storefrontClientContext } from "~/lib/storefront";

import type { Route } from "./+types/sitemap-collections[.xml]";

export const loader = withStorefrontRateLimit(async ({ context, request }: Route.LoaderArgs) =>
  createSitemapPageResponse({
    name: "collections",
    request,
    routeTemplates,
    storefrontClient: context.get(storefrontClientContext),
  }),
);
