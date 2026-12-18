import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loader } from "../app/routes/robots[.]txt.ts";

const ORIGIN = "https://shop.example";

async function readRobotsTxt() {
  const request = new Request(`${ORIGIN}/robots.txt`);
  const response = loader({ request } as Parameters<typeof loader>[0]);
  const body = await response.text();
  const groups = new Map<string, string[]>();
  const sitemaps: string[] = [];
  let current: string[] | undefined;
  for (const line of body.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const separator = line.indexOf(":");
    const field = line.slice(0, separator);
    const value = line.slice(separator + 1).trim();
    if (field === "User-agent") {
      assert.equal(groups.has(value), false, `duplicate group for ${value}`);
      current = [];
      groups.set(value, current);
    } else if (field === "Disallow" && current) {
      current.push(value);
    } else if (field === "Sitemap") {
      sitemaps.push(value);
    } else {
      assert.fail(`unexpected robots.txt line: ${line}`);
    }
  }
  return { response, groups, sitemaps };
}

test("registers the route at /robots.txt", async () => {
  // flatRoutes() reads the app directory React Router's config loader normally sets.
  Object.assign(globalThis, {
    __reactRouterAppDirectory: fileURLToPath(new URL("../app", import.meta.url)),
  });
  const { default: routes } = await import("../app/routes.ts");
  assert.ok(
    (await routes).some(
      (route) => route.path === "robots.txt" && route.file === "routes/robots[.]txt.ts",
    ),
    "routes/robots[.]txt.ts must be registered at robots.txt",
  );
});

test("serves robots.txt as cacheable plain text", async () => {
  const { response } = await readRobotsTxt();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "public, max-age=86400");
});

test("keeps crawlers off cart, account, checkout handoffs, and Hydrogen endpoints", async () => {
  const { groups } = await readRobotsTxt();

  assert.deepEqual(groups.get("*"), [
    "/admin",
    "/cart",
    "/account",
    "/checkout",
    "/buy/",
    "/discount/",
    "/api/",
    "/__shopify",
    "/search",
    "/collections/*sort_by*",
    "/collections/*filter*&*filter*",
  ]);
});

test("gives AdsBot its own group without blocking collection landing pages", async () => {
  const { groups } = await readRobotsTxt();

  assert.deepEqual(groups.get("adsbot-google"), ["/cart", "/account", "/checkout", "/search"]);
  assert.equal(groups.size, 2);
});

test("points crawlers at the sitemap index on the request's origin", async () => {
  const { sitemaps } = await readRobotsTxt();

  assert.deepEqual(sitemaps, [`${ORIGIN}/sitemap.xml`]);
});
