import { describe, it } from "vitest";

import { createStorefrontClient } from "../../client/client";
import {
  createCustomerAccountServerHandlers,
  createCustomerSession,
} from "../../customer-account";
import { handleShopifyRoutes as handleShopifyRoutesDev } from "../development";
import {
  createAppProxyServerHandlers,
  createCartServerHandlers,
  createPredictiveSearchServerHandlers,
  createShopifyRequestContext,
  createShopifyRouteHandler,
  handleShopifyRoutes,
  type AppProxyPrefix,
  type AppProxyServerHandlers,
  type CartServerHandlers,
  type CreateAppProxyServerHandlersOptions,
  type ShopifyRouteHandler,
  type ShopifyRouteHandlerContext,
  type ShopifyRouteHandlerGroup,
  type ShopifyRouteHandlerResult,
  type ShopifyRouteResponseResult,
} from "../index";

// No route matches this URL, so the calls below return null when run.
const request = new Request("https://example.com/no-route");
const storefrontClient = createStorefrontClient({
  type: "public",
  requestContext: createShopifyRequestContext({
    request,
    i18n: { defaultLocale: { country: "US", language: "EN" } },
  }),
  config: { storeDomain: "test-store.myshopify.com", publicStorefrontToken: "test-token" },
});
const options = { request, requestContext: storefrontClient.requestContext, storefrontClient };
const sessionManager = {
  getSessionOrigin: () => "https://example.com",
  getSessionItem: (_key: string) => undefined,
  setSessionItem: (_key: string, _value: unknown) => {},
  removeSessionItem: (_key: string) => {},
};
const customerSession = createCustomerSession({
  shopId: "123456789",
  customerAccountApiClientId: "shp_test-client-id",
});

function readJsonData(result: ShopifyRouteHandlerResult): unknown {
  if (result.type === "error" || result.type === "redirect") return null;
  return result.data;
}

describe("handleShopifyRoutes sessionManager requirement", () => {
  it("is optional when no registered handler reads the session", () => {
    const customHandler = createShopifyRouteHandler(
      "/api/hello",
      "GET",
      async ({ storefrontClient: _client }: Omit<ShopifyRouteHandlerContext, "sessionManager">) => ({
        type: "json" as const,
        data: {},
      }),
    );
    const registerOptional = (handlers?: readonly CartServerHandlers[]) =>
      handleShopifyRoutes({ ...options, handlers });

    handleShopifyRoutes(options);
    handleShopifyRoutes({
      ...options,
      handlers: [
        createCartServerHandlers(),
        createPredictiveSearchServerHandlers(),
        createAppProxyServerHandlers(),
        createAppProxyServerHandlers({ prefixes: ["a"], personalized: true }),
        { get: customHandler },
      ],
    });
    handleShopifyRoutes({ ...options, handlers: undefined });
    handleShopifyRoutesDev({ ...options, handlers: undefined });
    registerOptional();
  });

  it("is required when a registered handler reads the session", () => {
    const accountHandlers = createCustomerAccountServerHandlers({ customerSession });
    const cartHandlersWithSession = createCartServerHandlers({ customerSession });
    const customHandler = createShopifyRouteHandler("/api/hello", "GET", async (context) => ({
      type: "json" as const,
      data: { origin: await context.sessionManager.getSessionOrigin() },
    }));
    const optionalSessionHandler = createShopifyRouteHandler(
      "/api/optional",
      "GET",
      async ({ sessionManager: manager }: Partial<ShopifyRouteHandlerContext>) => ({
        type: "json" as const,
        data: { origin: await manager?.getSessionOrigin() },
      }),
    );
    const untypedGroups: ShopifyRouteHandlerGroup[] = [];
    const registerOptionalAccount = (handlers?: readonly (typeof accountHandlers)[]) =>
      // @ts-expect-error possibly-undefined session-aware handlers still require it
      handleShopifyRoutes({ ...options, handlers });

    // @ts-expect-error Customer Account handlers read the session
    handleShopifyRoutes({ ...options, handlers: [accountHandlers] });
    // @ts-expect-error cart handlers created with customerSession read the session
    handleShopifyRoutes({ ...options, handlers: [cartHandlersWithSession] });
    // @ts-expect-error one session-aware group is enough to require it
    handleShopifyRoutes({ ...options, handlers: [createCartServerHandlers(), accountHandlers] });
    // @ts-expect-error unannotated custom handlers receive the full context
    handleShopifyRoutes({ ...options, handlers: [{ customHandler }] });
    // @ts-expect-error numeric keys are registered like any other key
    handleShopifyRoutes({ ...options, handlers: [{ 0: customHandler }] });
    // @ts-expect-error an optional sessionManager in the context still requires one
    handleShopifyRoutes({ ...options, handlers: [{ get: optionalSessionHandler }] });
    // @ts-expect-error handlers whose types are not known may read the session
    handleShopifyRoutes({ ...options, handlers: untypedGroups });
    // @ts-expect-error the development entry has the same requirement
    handleShopifyRoutesDev({ ...options, handlers: [accountHandlers] });
    registerOptionalAccount();

    handleShopifyRoutes({
      ...options,
      sessionManager,
      handlers: [createCartServerHandlers(), cartHandlersWithSession, accountHandlers],
    });
  });

  it("follows the context type argument of ShopifyRouteHandler", () => {
    const sessionFreeHandler = createShopifyRouteHandler(
      "/api/hello",
      "GET",
      async ({ storefrontClient: _client }: Omit<ShopifyRouteHandlerContext, "sessionManager">) => ({
        type: "json" as const,
        data: {},
      }),
    );
    const explicitSessionFree: ShopifyRouteHandler<
      "/api/hello",
      "GET",
      Omit<ShopifyRouteHandlerContext, "sessionManager">
    > = sessionFreeHandler;
    const pathnameOnly: ShopifyRouteHandler<"/api/hello"> = sessionFreeHandler;
    const pathnameAndMethod: ShopifyRouteHandler<"/api/hello", "GET"> = sessionFreeHandler;

    handleShopifyRoutes({ ...options, handlers: [{ get: explicitSessionFree }] });
    // @ts-expect-error one type argument keeps the full context
    handleShopifyRoutes({ ...options, handlers: [{ get: pathnameOnly }] });
    // @ts-expect-error two type arguments keep the full context
    handleShopifyRoutes({ ...options, handlers: [{ get: pathnameAndMethod }] });
    handleShopifyRoutes({
      ...options,
      sessionManager,
      handlers: [{ get: pathnameOnly, post: pathnameAndMethod }],
    });
  });

  it("constrains the context and result type arguments of ShopifyRouteHandler like the factory", () => {
    // @ts-expect-error the context must be a partial route handler context
    type _InvalidContext = ShopifyRouteHandler<"/api/hello", "GET", string>;
    // @ts-expect-error context properties must match the route handler context
    type _MismatchedContext = ShopifyRouteHandler<"/api/hello", "GET", { sessionManager: string }>;
    // @ts-expect-error the result must be a route handler result or response result
    type _InvalidResult = ShopifyRouteHandler<"/api/hello", "GET", ShopifyRouteHandlerContext, string>;
  });

  it("keeps existing custom route return types compatible when calling handlers directly", async () => {
    const jsonHandler = createShopifyRouteHandler("/api/hello", "GET", async () => ({
      type: "json",
      data: { ok: true },
    }));
    const redirectOrJsonHandler = createShopifyRouteHandler("/api/hello", "POST", async (ctx) => {
      if (!ctx.request.headers.get("authorization")) {
        return { type: "redirect", location: "/login", status: 302 };
      }
      return { type: "json", data: { ok: true } };
    });
    const typedHandler: ShopifyRouteHandler<"/api/hello", "GET"> = jsonHandler;
    const explicitTypeArgsHandler = createShopifyRouteHandler<
      "/api/hello",
      "GET",
      Omit<ShopifyRouteHandlerContext, "sessionManager">
    >("/api/hello", "GET", async () => ({
      type: "error",
      error: { code: "bad_request", message: "Bad request" },
      format: "text",
    }));

    const fullContext = { ...options, sessionManager };
    const directResult = await jsonHandler(fullContext);
    if (directResult.type !== "error" && directResult.type !== "redirect") {
      const _data: unknown = directResult.data;
      void _data;
    }

    const typedResult = await typedHandler(fullContext);
    if (typedResult.type !== "error" && typedResult.type !== "redirect") {
      const _data: unknown = typedResult.data;
      void _data;
    }

    const redirectOrJsonResult = await redirectOrJsonHandler(fullContext);
    if (redirectOrJsonResult.type !== "error" && redirectOrJsonResult.type !== "redirect") {
      const _data: unknown = redirectOrJsonResult.data;
      void _data;
    }

    const explicitResult = await explicitTypeArgsHandler(options);
    void readJsonData(explicitResult);

    const group: ShopifyRouteHandlerGroup = { get: jsonHandler, post: redirectOrJsonHandler };
    const groupHandler = group.get;
    if (groupHandler) {
      const groupResult = await groupHandler(fullContext);
      if (groupResult.type !== "error" && groupResult.type !== "redirect") {
        const _data: unknown = groupResult.data;
        void _data;
      }
      void readJsonData(groupResult);
    }

    const factoryReturn: ReturnType<typeof createShopifyRouteHandler> = createShopifyRouteHandler(
      "/api/hello",
      "GET",
      async (_context: Partial<ShopifyRouteHandlerContext>) => ({
        type: "json",
        data: { ok: true },
      }),
    );
    const factoryResult = await factoryReturn(fullContext);
    if (factoryResult.type !== "error" && factoryResult.type !== "redirect") {
      const _data: unknown = factoryResult.data;
      void _data;
    }
    void readJsonData(factoryResult);

    void readJsonData(directResult);
  });

  it("types createAppProxyServerHandlers options, return value, and response results", async () => {
    const prefix: AppProxyPrefix = "a";
    const appProxyOptions: CreateAppProxyServerHandlersOptions = {
      prefixes: [prefix],
      personalized: true,
      storeDefaultLanguage: "EN",
      storeLocalePrefix: ({ language, country }) =>
        language === "PT_BR" && country === "BR" ? "/pt-br" : undefined,
    };
    const appProxyHandlers: AppProxyServerHandlers = createAppProxyServerHandlers(appProxyOptions);
    const asResponseGroup: ShopifyRouteHandlerGroup<ShopifyRouteResponseResult> = appProxyHandlers;
    const asMixedGroup: ShopifyRouteHandlerGroup<
      ShopifyRouteHandlerResult | ShopifyRouteResponseResult
    > = appProxyHandlers;
    void asResponseGroup;
    void asMixedGroup;

    const responseResult: ShopifyRouteResponseResult = {
      type: "response",
      response: new Response("ok"),
    };
    const customResponseHandler = createShopifyRouteHandler(
      "/a/*",
      "*",
      async (_context: Omit<ShopifyRouteHandlerContext, "sessionManager">) => responseResult,
    );
    const inlineResponseHandler = createShopifyRouteHandler(
      "/robots.txt",
      "GET",
      async ({ request: incomingRequest }: Omit<ShopifyRouteHandlerContext, "sessionManager">) => ({
        type: "response",
        response: new Response(incomingRequest.url),
      }),
    );
    const unannotatedResponseHandler = createShopifyRouteHandler(
      "/robots.txt",
      "GET",
      async (context) => ({
        type: "response",
        response: new Response(await context.sessionManager.getSessionOrigin()),
      }),
    );
    const mixedHandler = createShopifyRouteHandler(
      "/downloads/*",
      "GET",
      async ({ request: incomingRequest }: Omit<ShopifyRouteHandlerContext, "sessionManager">) => {
        if (!incomingRequest.headers.get("authorization")) {
          return {
            type: "error",
            error: { code: "unauthorized", message: "Unauthorized" },
            status: 401,
          };
        }
        return {
          type: "response",
          response: new Response("file"),
        };
      },
    );
    const unannotatedMixedHandler = createShopifyRouteHandler(
      "/downloads/*",
      "GET",
      async (context) => {
        if (!context.request.headers.get("authorization")) {
          return {
            type: "error",
            error: { code: "unauthorized", message: "Unauthorized" },
            status: 401,
          };
        }
        return {
          type: "response",
          response: new Response(await context.sessionManager.getSessionOrigin()),
        };
      },
    );

    const directResponse: Response = (await inlineResponseHandler(options)).response;
    void directResponse;

    const mixedResult = await mixedHandler(options);
    if (mixedResult.type === "response") {
      const _response: Response = mixedResult.response;
      void _response;
    }

    const _rejectUnknownPrefix = () => {
      // @ts-expect-error unknown app proxy prefix is rejected at compile time
      createAppProxyServerHandlers({ prefixes: ["widgets"] });
      // @ts-expect-error unknown storeDefaultLanguage is rejected at compile time
      createAppProxyServerHandlers({ storeDefaultLanguage: "en" });
      // @ts-expect-error storeLocalePrefix must return string | undefined
      createAppProxyServerHandlers({ storeLocalePrefix: () => 42 });
    };
    const _rejectInvalidResult = () => {
      // @ts-expect-error unsupported route result types are rejected at compile time
      createShopifyRouteHandler("/bad", "GET", async () => ({ type: "bogus" }));
    };
    void _rejectUnknownPrefix;
    void _rejectInvalidResult;

    handleShopifyRoutes({
      ...options,
      handlers: [
        appProxyHandlers,
        { custom: customResponseHandler, robots: inlineResponseHandler, mixed: mixedHandler },
      ],
    });
    // @ts-expect-error unannotated response handlers receive the full context
    handleShopifyRoutes({ ...options, handlers: [{ robots: unannotatedResponseHandler }] });
    // @ts-expect-error unannotated mixed handlers receive the full context
    handleShopifyRoutes({ ...options, handlers: [{ mixed: unannotatedMixedHandler }] });
    handleShopifyRoutes({
      ...options,
      sessionManager,
      handlers: [{ robots: unannotatedResponseHandler, mixed: unannotatedMixedHandler }],
    });
  });
});
