import assert from "node:assert/strict";
import test, { mock } from "node:test";

import {
  createShopifyRequestContext,
  createStorefrontClient,
  handleShopifyRoutes,
} from "@shopify/hydrogen";
import { createRequestHandler, type ServerBuild } from "react-router";

import { cartHandlers } from "../app/lib/cart-handlers.ts";
import { toRoutedRequest } from "../app/lib/routed-request.ts";
import { createEphemeralSessionManager } from "../app/lib/session.ts";

type Seen = { url: string; method: string; cookie: string | null; body: string | null };

function manifestRoute(
  id: string,
  path: string,
  options: { parentId?: string; hasAction?: boolean },
) {
  return {
    id,
    parentId: options.parentId,
    path,
    module: `${id}.js`,
    hasLoader: true,
    hasAction: options.hasAction ?? false,
    hasClientAction: false,
    hasClientLoader: false,
    hasClientMiddleware: false,
    hasErrorBoundary: false,
    clientActionModule: undefined,
    clientLoaderModule: undefined,
    clientMiddlewareModule: undefined,
    hydrateFallbackModule: undefined,
  };
}

// Runs requests through React Router with a root middleware that hands the
// routed request to `onRouted`, as the template's root middleware hands it to
// Hydrogen. A response from `onRouted` ends the request, as Hydrogen's does.
function handler(onRouted: (request: Request) => Promise<Response | void>, actionBodies: string[]) {
  const build = {
    entry: {
      module: {
        default: () => new Response("document"),
      },
    },
    routes: {
      root: {
        id: "root",
        path: "",
        module: {
          default: () => null,
          loader: () => null,
          middleware: [
            async ({ request, url }, next) => {
              return (await onRouted(toRoutedRequest(request, url))) ?? next();
            },
          ],
        },
      },
      splat: {
        id: "splat",
        parentId: "root",
        path: "*",
        module: { default: () => null, loader: () => null },
      },
      product: {
        id: "product",
        parentId: "root",
        path: "products/:handle",
        module: {
          default: () => null,
          loader: () => null,
          async action({ request }) {
            actionBodies.push(await request.text());
            return null;
          },
        },
      },
    },
    assets: {
      routes: {
        root: manifestRoute("root", "", {}),
        splat: manifestRoute("splat", "*", { parentId: "root" }),
        product: manifestRoute("product", "products/:handle", {
          parentId: "root",
          hasAction: true,
        }),
      },
      entry: { module: "entry.js", imports: [] },
      url: "manifest.js",
      version: "test",
    },
    future: {},
    ssr: true,
    isSpaMode: false,
    prerender: [],
    routeDiscovery: { mode: "initial", manifestPath: "/__manifest" },
    publicPath: "/",
    assetsBuildDirectory: "public",
  } satisfies ServerBuild;
  return createRequestHandler(build, "production");
}

async function seeRouted(request: Request) {
  const seen: Seen[] = [];
  const actionBodies: string[] = [];
  const response = await handler(async (routed) => {
    seen.push({
      url: routed.url,
      method: routed.method,
      cookie: routed.headers.get("cookie"),
      body: routed.body ? await routed.text() : null,
    });
  }, actionBodies)(request);
  await response.text();
  return { response, seen, actionBodies };
}

test("a data request reaches Hydrogen with the routed URL and its headers", async () => {
  const { response, seen } = await seeRouted(
    new Request("https://storefront.example/products/shirt.data?color=blue&_routes=product", {
      headers: { cookie: "cart=abc" },
    }),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(seen, [
    {
      url: "https://storefront.example/products/shirt?color=blue",
      method: "GET",
      cookie: "cart=abc",
      body: null,
    },
  ]);
});

test("a data action keeps its body readable in both Hydrogen and the route action", async () => {
  const { response, seen, actionBodies } = await seeRouted(
    new Request("https://storefront.example/products/shirt.data", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "quantity=2",
    }),
  );

  assert.equal(response.status, 200);
  assert.equal(seen[0]?.url, "https://storefront.example/products/shirt");
  assert.equal(seen[0]?.method, "POST");
  assert.equal(seen[0]?.body, "quantity=2");
  assert.deepEqual(actionBodies, ["quantity=2"]);
});

test("a document request reaches Hydrogen unchanged", async () => {
  const { seen } = await seeRouted(
    new Request("https://storefront.example/products/shirt?color=blue", {
      headers: { cookie: "cart=abc" },
    }),
  );

  assert.deepEqual(seen, [
    {
      url: "https://storefront.example/products/shirt?color=blue",
      method: "GET",
      cookie: "cart=abc",
      body: null,
    },
  ]);
});

test("a data request for a discount link loads the link as a document without a cart write", async () => {
  const storefrontFetch = mock.method(globalThis, "fetch", async () => {
    throw new Error("no Storefront API request was expected");
  });
  const response = await handler(async (request) => {
    const storefrontClient = createStorefrontClient({
      type: "private",
      requestContext: createShopifyRequestContext({
        request,
        i18n: { country: "US", language: "EN", pathPrefix: "" },
        buyerIp: "127.0.0.1",
      }),
      config: {
        storeDomain: "test-store.myshopify.com",
        privateStorefrontToken: "test-private-token",
      },
    });
    return (
      (await handleShopifyRoutes({
        request,
        requestContext: storefrontClient.requestContext,
        sessionManager: createEphemeralSessionManager(request),
        storefrontClient,
        handlers: [cartHandlers],
      })) ?? undefined
    );
  }, [])(
    // React Router removes `.data` before the middleware, so Hydrogen reads the fetch mode.
    new Request("https://storefront.example/discount/SAVE10.data?redirect=%2Fcollections", {
      headers: { cookie: "cart=abc", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
    }),
  );
  storefrontFetch.mock.restore();

  assert.equal(response.status, 204);
  assert.equal(
    response.headers.get("x-remix-redirect"),
    "/discount/SAVE10?redirect=%2Fcollections",
  );
  assert.equal(response.headers.get("x-remix-reload-document"), "true");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(storefrontFetch.mock.callCount(), 0);
});
