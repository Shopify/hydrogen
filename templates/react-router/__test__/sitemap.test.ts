import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defineShopifyRouteTemplates, StorefrontApiError } from "@shopify/hydrogen";

import {
  createSitemapIndexResponse,
  createSitemapPageResponse,
  SITEMAP_NAMES,
  type SitemapName,
} from "../app/lib/sitemap.ts";

type StorefrontClient = Parameters<typeof createSitemapPageResponse>[0]["storefrontClient"];
type Variables = { type?: string; page?: number };

const ORIGIN = "https://shop.example";

function storefront(respond: (variables: Variables) => unknown) {
  const calls: Variables[] = [];
  const queries: string[] = [];
  const storefrontClient = {
    graphql: async (query: string, { variables }: { variables: Variables }) => {
      queries.push(query);
      calls.push(variables);
      return respond(variables);
    },
  } as unknown as StorefrontClient;
  return { calls, queries, storefrontClient };
}

function renderPage(
  storefrontClient: StorefrontClient,
  name: SitemapName,
  page?: string,
  routeTemplates = defineShopifyRouteTemplates({}),
) {
  return createSitemapPageResponse({
    name,
    request: new Request(`${ORIGIN}/sitemap-${name}.xml${page ? `?page=${page}` : ""}`),
    routeTemplates,
    storefrontClient,
  });
}

function sitemapPage(count: number, handles: string[]) {
  return {
    data: {
      sitemap: {
        pagesCount: { count },
        resources: { items: handles.map((handle) => ({ handle, updatedAt: "2026-11-01" })) },
      },
    },
  };
}

async function locations(response: Response) {
  return [...(await response.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => loc);
}

test("registers the sitemap index and its pages", async () => {
  // flatRoutes() reads the app directory React Router's config loader normally sets.
  Object.assign(globalThis, {
    __reactRouterAppDirectory: fileURLToPath(new URL("../app", import.meta.url)),
  });
  const { default: routes } = await import("../app/routes.ts");
  const files = new Map((await routes).map((route) => [route.path, route.file]));

  assert.equal(files.get("sitemap.xml"), "routes/sitemap[.]xml.ts");
  for (const name of SITEMAP_NAMES) {
    assert.equal(files.get(`sitemap-${name}.xml`), `routes/sitemap-${name}[.xml].ts`);
  }
});

test("the index links the static pages and every page of each resource type", async () => {
  const { storefrontClient } = storefront(({ type }) => ({
    data: { sitemap: { pagesCount: { count: type === "PRODUCT" ? 2 : 0 } } },
  }));

  const response = await createSitemapIndexResponse({
    request: new Request(`${ORIGIN}/sitemap.xml`),
    storefrontClient,
  });

  assert.equal(response.headers.get("cache-control"), "public, max-age=86400");
  assert.deepEqual(await locations(response), [
    `${ORIGIN}/sitemap-static.xml`,
    `${ORIGIN}/sitemap-products.xml?page=1`,
    `${ORIGIN}/sitemap-products.xml?page=2`,
  ]);
});

test("the static sitemap lists the home and all-collections pages", async () => {
  const { calls, storefrontClient } = storefront(() => ({}));

  const response = await renderPage(storefrontClient, "static");
  const custom = await renderPage(
    storefrontClient,
    "static",
    undefined,
    defineShopifyRouteTemplates({ collectionList: "/catalog" }),
  );

  assert.deepEqual(await locations(response), [`${ORIGIN}/`, `${ORIGIN}/collections`]);
  assert.deepEqual(await locations(custom), [`${ORIGIN}/`, `${ORIGIN}/catalog`]);
  assert.equal(calls.length, 0);
});

test("a page links each resource through the app's route templates", async () => {
  const { calls, storefrontClient } = storefront(() => sitemapPage(2, ["men", "été&co's"]));

  const collections = await renderPage(
    storefrontClient,
    "collections",
    "2",
    defineShopifyRouteTemplates({ collection: "/c/:collectionHandle" }),
  );
  const collectionsBody = await collections.clone().text();
  const products = await renderPage(storefrontClient, "products");
  const productsBody = await products.clone().text();

  assert.equal(collections.headers.get("content-type"), "application/xml; charset=utf-8");
  assert.deepEqual(calls[0], { type: "COLLECTION", page: 2 });
  assert.deepEqual(await locations(collections), [
    `${ORIGIN}/c/men`,
    `${ORIGIN}/c/%C3%A9t%C3%A9%26co&apos;s`,
  ]);
  assert.deepEqual(await locations(products), [
    `${ORIGIN}/products/men`,
    `${ORIGIN}/products/%C3%A9t%C3%A9%26co&apos;s`,
  ]);
  // The API reports a product's `updatedAt` as the request time, so products carry no `lastmod`.
  assert.equal(productsBody.includes("<lastmod>"), false);
  assert.match(collectionsBody, /<lastmod>2026-11-01<\/lastmod>/);
});

test("a page the index links stays valid when empty; others answer 404", async () => {
  const { storefrontClient } = storefront(() => sitemapPage(3, []));

  assert.equal((await renderPage(storefrontClient, "products", "3")).status, 200);
  assert.equal((await renderPage(storefrontClient, "products", "4")).status, 404);
  assert.equal((await renderPage(storefrontClient, "products", "01")).status, 404);
  assert.equal((await renderPage(storefrontClient, "static", "2")).status, 404);
});

test("a failed read answers 429 or 503, never an empty sitemap", async () => {
  const throttled = storefront(() => ({
    errors: [{ message: "", extensions: { code: "THROTTLED" } }],
  }));
  const failed = storefront(() => ({ errors: [{ message: "Internal error" }] }));
  const thrown = storefront(() => {
    throw new StorefrontApiError("SFAPI responded with 404", { status: 404 });
  });
  const rateLimited = storefront(() => {
    throw new StorefrontApiError("SFAPI responded with 429", { status: 429 });
  });

  const throttledResponse = await renderPage(throttled.storefrontClient, "products");
  const failedResponse = await createSitemapIndexResponse({
    request: new Request(`${ORIGIN}/sitemap.xml`),
    storefrontClient: failed.storefrontClient,
  });

  assert.equal(throttledResponse.status, 429);
  assert.equal(throttledResponse.headers.get("retry-after"), "30");
  assert.equal(failedResponse.status, 503);
  assert.equal(failedResponse.headers.get("cache-control"), "no-store");
  assert.equal((await renderPage(thrown.storefrontClient, "products")).status, 503);
  // A thrown rate limit reaches `withStorefrontRateLimit`, which answers 429.
  await assert.rejects(renderPage(rateLimited.storefrontClient, "products"), StorefrontApiError);
});

test("sitemap queries run in the storefront's country and language context", async () => {
  const index = storefront(() => ({ data: { sitemap: { pagesCount: { count: 1 } } } }));
  const page = storefront(() => sitemapPage(1, ["men"]));

  await createSitemapIndexResponse({
    request: new Request(`${ORIGIN}/sitemap.xml`),
    storefrontClient: index.storefrontClient,
  });
  await renderPage(page.storefrontClient, "products");

  assert.ok(index.queries.length > 0);
  assert.ok(page.queries.length > 0);
  for (const query of [...index.queries, ...page.queries]) {
    assert.match(query, /\$country:\s*CountryCode/);
    assert.match(query, /\$language:\s*LanguageCode/);
    assert.match(query, /@inContext\(\s*country:\s*\$country,\s*language:\s*\$language\s*\)/);
  }
});
