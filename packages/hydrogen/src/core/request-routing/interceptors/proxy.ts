import { extractHeaders } from "../../headers";
import { getLogger } from "../../logging";
import type { HydrogenRouteInterceptor, HydrogenRouteInterceptorOptions } from "../route-types";

const PROXY_TIMEOUT_MS = 30_000;

// Proxy errors are transient and may be buyer-specific: never cache them.
const PROXY_ERROR_CACHE_CONTROL = "no-store";

type ScopedLogger = ReturnType<typeof getLogger>;

type ProxyHeaderContext = HydrogenRouteInterceptorOptions & { url: URL };

type PrepareHeaders<ExtraContext extends object = object> = (
  headers: Headers,
  context: ProxyHeaderContext & ExtraContext,
) => void;

type ProxyRequestHeaderOptions = (
  | { allow: readonly string[]; deny?: never }
  | { allow?: never; deny: readonly string[] }
) & {
  prepare?: PrepareHeaders;
  applyStorefrontHeaders?: boolean;
};

type ProxyUpstreamInfo = {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Headers;
};

type ProxyResponseHeaderOptions = {
  allow?: readonly string[];
  prepare?: PrepareHeaders<{ response: ProxyUpstreamInfo }>;
};

type ProxyResponseRejection = {
  status: number;
  body: unknown;
  logMessage?: string;
  log?: Record<string, unknown>;
};

type ProxyResponseValidation = (
  upstream: ProxyUpstreamInfo,
  options: HydrogenRouteInterceptorOptions,
  url: URL,
) => ProxyResponseRejection | null;

type ProxyErrorPhase = "setup" | "fetch";

type ProxyErrorMapping = { status?: number; body?: unknown };

type MapProxyError = (error: unknown, phase: ProxyErrorPhase) => ProxyErrorMapping;

type ProxyDescriptor = {
  match: RegExp;
  methods?: readonly string[];
  formatError?: (message: string) => unknown;
  redirect?: RequestRedirect;
  scope: string;
  timeoutMs?: number;
  /** Downloads can outlive the header deadline. Other proxies bound the entire response. */
  timeoutScope?: "headers" | "response";
  forwardSearch?: boolean;
  rewritePathname?: (pathname: string, options: HydrogenRouteInterceptorOptions) => string;
  /** Rewrites the raw query string sent upstream (empty or starting with `?`); the storefront URL is untouched. */
  rewriteSearch?: (search: string) => string;
  requestHeaders: ProxyRequestHeaderOptions;
  responseHeaders?: ProxyResponseHeaderOptions;
  responseValidation?: ProxyResponseValidation;
  mapError?: MapProxyError;
};

type ProxyRequestInit = {
  upstreamUrl: URL;
  init: RequestInit & { duplex?: "half" };
  sent: number;
};

export function createProxyInterceptor(descriptor: ProxyDescriptor): HydrogenRouteInterceptor {
  const log = getLogger(descriptor.scope);
  const formatError = descriptor.formatError ?? defaultFormatError;

  return (url, options) => {
    const { request } = options;
    if (!descriptor.match.test(url.pathname)) return null;

    // Disable JSONP requests for security:
    if (url.searchParams.has("callback")) {
      return Promise.resolve(
        createProxyRejectionResponse(
          {
            status: 400,
            body: formatError("JSONP requests are not supported"),
          },
          request.method,
        ),
      );
    }

    if (descriptor.methods && !descriptor.methods.includes(request.method)) {
      // Method not allowed. Shape the body via formatError, like other errors.
      return Promise.resolve(
        new Response(
          request.method === "HEAD" ? null : JSON.stringify(formatError("Method Not Allowed")),
          {
            status: 405,
            headers: {
              allow: descriptor.methods.join(", "),
              "content-type": "application/json",
              "cache-control": PROXY_ERROR_CACHE_CONTROL,
            },
          },
        ),
      );
    }

    // The assignment settles within its own 1 s cap and never rejects, so the wait is bounded.
    // The proxied request then carries the session the assignment returned.
    const inFlight =
      descriptor.requestHeaders.applyStorefrontHeaders === false
        ? undefined
        : options.requestContext.rolloutsAssignmentInFlight();
    if (inFlight) return inFlight.then(forward);
    return forward();

    async function forward(): Promise<Response> {
      let requestInit: ProxyRequestInit;
      try {
        requestInit = createProxyRequestInit(descriptor, options, url);
      } catch (error) {
        log.error("request failed", { error });
        return createProxyErrorResponse(
          error,
          "setup",
          descriptor.mapError,
          formatError,
          request.method,
        );
      }

      try {
        const { upstreamUrl, init, sent } = requestInit;
        const response = await fetchProxyResponse(upstreamUrl, init, descriptor, request);
        return buildProxyResponse(response, descriptor, options, url, log, sent);
      } catch (error) {
        log.error("request failed", { error });
        return createProxyErrorResponse(
          error,
          "fetch",
          descriptor.mapError,
          formatError,
          request.method,
        );
      }
    }
  };
}

function createProxyRequestInit(
  descriptor: ProxyDescriptor,
  options: HydrogenRouteInterceptorOptions,
  url: URL,
): ProxyRequestInit {
  const { request, storefrontClient } = options;
  const upstreamPathname = descriptor.rewritePathname?.(url.pathname, options) ?? url.pathname;
  const baseSearch = descriptor.forwardSearch === false ? "" : url.search;
  const search = descriptor.rewriteSearch ? descriptor.rewriteSearch(baseSearch) : baseSearch;
  const upstreamUrl = new URL(upstreamPathname + search, storefrontClient.storeUrl);
  const { headers, sent } = createProxyRequestHeaders(descriptor, { ...options, url });
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    body: request.body,
    headers,
    redirect: descriptor.redirect ?? "manual",
  };

  // Node's fetch requires this when forwarding a streaming request body.
  if (request.body) init.duplex = "half";
  return { upstreamUrl, init, sent };
}

async function fetchProxyResponse(
  url: URL,
  init: RequestInit,
  { timeoutScope, timeoutMs = PROXY_TIMEOUT_MS }: ProxyDescriptor,
  request: Request,
): Promise<Response> {
  if (timeoutScope !== "headers") {
    return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  }

  // Some edge runtimes lack AbortSignal.any. Keep client disconnects wired up
  // during the download, but stop the timer as soon as fetch returns headers.
  const requestSignal = request.signal;
  if (requestSignal?.aborted) throw requestSignal.reason;
  const controller = new AbortController();
  const disconnect = () => controller.abort(requestSignal?.reason);
  requestSignal?.addEventListener("abort", disconnect, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }, timeoutMs);
  let response: Response | undefined;
  try {
    response = await fetch(url, { ...init, signal: controller.signal });
    return response;
  } finally {
    clearTimeout(timer);
    if (!response?.body) requestSignal?.removeEventListener("abort", disconnect);
  }
}

function buildProxyResponse(
  upstreamResponse: Response,
  descriptor: ProxyDescriptor,
  options: HydrogenRouteInterceptorOptions,
  url: URL,
  log: ScopedLogger,
  sent: number,
): Response {
  const upstream: ProxyUpstreamInfo = {
    ok: upstreamResponse.ok,
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: upstreamResponse.headers,
  };

  const rejection = descriptor.responseValidation?.(upstream, options, url);
  if (rejection) {
    // Centralized drain: response hooks receive only a body-less view, so the factory
    // owns the sole cancellation and no validator can leak the upstream connection.
    upstreamResponse.body?.cancel().catch(() => {});
    if (rejection.logMessage) log.error(rejection.logMessage, rejection.log ?? {});
    return createProxyRejectionResponse(rejection, options.request.method);
  }

  const headers = buildProxyResponseHeaders(
    upstreamResponse.headers,
    descriptor.responseHeaders?.allow,
  );
  descriptor.responseHeaders?.prepare?.(headers, { ...options, url, response: upstream });
  options.requestContext.consumeStorefrontResponseHeaders(headers, sent);

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers,
  });
}

function defaultFormatError(message: string): { error: string } {
  return { error: message };
}

function createProxyErrorResponse(
  error: unknown,
  phase: ProxyErrorPhase,
  mapError: MapProxyError | undefined,
  formatError: (message: string) => unknown,
  method: string,
): Response {
  const message = error instanceof Error ? error.message : "Internal proxy error";
  const mapping = mapError?.(error, phase);
  const status = mapping?.status ?? (phase === "setup" ? 500 : 502);
  const body = mapping?.body === undefined ? formatError(message) : mapping.body;
  return createProxyRejectionResponse({ status, body }, method);
}

function createProxyRejectionResponse(rejection: ProxyResponseRejection, method: string): Response {
  return new Response(method === "HEAD" ? null : JSON.stringify(rejection.body), {
    status: rejection.status,
    headers: {
      "content-type": "application/json",
      "cache-control": PROXY_ERROR_CACHE_CONTROL,
    },
  });
}

function createProxyRequestHeaders(
  descriptor: ProxyDescriptor,
  options: ProxyHeaderContext,
): { headers: Headers; sent: number } {
  const { request, requestContext } = options;
  const { allow, deny, prepare } = descriptor.requestHeaders;
  const headers = allow
    ? new Headers(extractHeaders((key) => request.headers.get(key), allow))
    : new Headers(request.headers);

  const sent =
    descriptor.requestHeaders.applyStorefrontHeaders === false
      ? 0
      : requestContext.applyStorefrontRequestHeaders(headers);

  for (const header of deny ?? []) headers.delete(header);
  prepare?.(headers, options);

  return { headers, sent };
}

function buildProxyResponseHeaders(upstreamHeaders: Headers, allow?: readonly string[]): Headers {
  if (allow) {
    const headers = new Headers();
    for (const name of allow) {
      const value = upstreamHeaders.get(name);
      if (value !== null) headers.set(name, value);
    }
    return headers;
  }
  return createProxyResponseHeaders(upstreamHeaders);
}

function createProxyResponseHeaders(upstreamHeaders: Headers): Headers {
  const headers = new Headers(upstreamHeaders);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("server-timing");
  return headers;
}

export function createStorefrontRouteResponseHeaders(resultHeaders: Headers): Headers {
  const headers = createProxyResponseHeaders(resultHeaders);
  // The client already saved these cookies in the request context, and applyResponseHeaders()
  // decides whether the response may carry them.
  headers.delete("set-cookie");
  return headers;
}
