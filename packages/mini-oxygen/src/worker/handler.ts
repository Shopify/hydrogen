type Service = {fetch: typeof fetch};

export type MiniOxygenHandlerEnv = {
  entry: Service;
  assets?: Service;
  hook?: Service;
  exceptions?: Service;
  staticAssetExtensions?: string[];
  oxygenHeadersMap: Record<string, string>;
  omitSecFetchModeHeader?: string;
  omitSecFetchModeToken?: string;
};

export function getMiniOxygenHandlerScript() {
  return `export default { fetch: ${miniOxygenHandler}, tail: ${miniOxygenTail} }\n${withRequestHook}`;
}

/**
 * Main entry point for the worker. It serves as a router, dispatching requests
 * to the appropriate handlers, but also to handle common cases like static assets
 * and polyfills Oxygen headers.
 *
 * Since this function is stringified and executed in the "worker", do not
 * add anything from the outer scope here.
 */
async function miniOxygenHandler(
  request: Request,
  env: MiniOxygenHandlerEnv,
  context: ExecutionContext,
) {
  const {pathname} = new URL(request.url);
  const incomingHeaders = Object.fromEntries(request.headers.entries());

  if (env.omitSecFetchModeHeader) {
    if (
      env.omitSecFetchModeToken &&
      incomingHeaders[env.omitSecFetchModeHeader] === env.omitSecFetchModeToken
    ) {
      delete incomingHeaders['sec-fetch-mode'];
    }
    delete incomingHeaders[env.omitSecFetchModeHeader];
  }

  if (env.assets && env.staticAssetExtensions && request.method === 'GET') {
    const staticAssetExtensions = new Set(env.staticAssetExtensions);
    const wellKnown = pathname.startsWith('/.well-known');
    const extension = pathname.split('.').at(-1) ?? '';
    const isAsset =
      wellKnown ||
      !!staticAssetExtensions.has(extension.toUpperCase()) ||
      pathname.startsWith('/assets/'); // Add this to handle /assets/ paths

    if (isAsset) {
      const response = await env.assets.fetch(
        new Request(request.url, {
          signal: request.signal,
          headers: incomingHeaders,
        }),
      );

      if (response.status !== 404) return response;
    }
  }

  // Oxygen replaces the trace context the buyer sent, so this goes after the
  // incoming headers.
  const traceId = crypto.randomUUID().replaceAll('-', '');
  const parentId = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const traceparent = `00-${traceId}-${parentId}-01`;

  const requestInit = {
    headers: {
      'request-id': crypto.randomUUID(),
      ...env.oxygenHeadersMap,
      ...incomingHeaders,
      traceparent,
    },
  } satisfies RequestInit;

  const handleRequest = () => env.entry.fetch(request, requestInit);

  return env.hook
    ? withRequestHook({
        ...requestInit,
        handleRequest,
        request,
        headers: requestInit.headers,
        hook: env.hook,
        context,
      })
    : handleRequest();
}

type TailEvent = {
  exceptions?: Array<{
    name?: string;
    message?: string;
    stack?: string;
    timestamp?: number;
  }>;
};

// This function is stringified and runs in the routing worker;
// do not reference anything from the outer scope here.
async function miniOxygenTail(
  events: TailEvent[],
  env: MiniOxygenHandlerEnv,
) {
  if (!env.exceptions) return;

  const exceptions = events.flatMap((event) => event.exceptions ?? []);
  if (exceptions.length === 0) return;

  try {
    await env.exceptions.fetch('http://localhost', {
      method: 'POST',
      body: JSON.stringify(exceptions),
    });
  } catch {
    // Ignore errors when the runtime is shutting down.
  }
}

type RequestHookOptions = {
  handleRequest: () => Response | Promise<Response>;
  request: Request;
  headers?: Record<string, string>;
  context: ExecutionContext;
  hook: Service;
};

/**
 * @public
 */
export type RequestHookInfo = {
  request: {
    url: string;
    method: string;
    headers: Record<string, string>;
  };
  response: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
  };
  meta: {
    startTimeMs: number;
    endTimeMs: number;
    durationMs: number;
  };
};

// This function is stringified, do not use anything from outer scope here:
export async function withRequestHook({
  handleRequest,
  request,
  headers,
  hook,
  context,
}: RequestHookOptions) {
  const startTimeMs = Date.now();
  const response = await handleRequest();
  const endTimeMs = Date.now();
  const durationMs = endTimeMs - startTimeMs;

  context.waitUntil(
    hook.fetch(request.url, {
      method: 'POST',
      signal: request.signal,
      body: JSON.stringify({
        request: {
          url: request.url,
          method: request.method,
          headers: headers ?? Object.fromEntries(request.headers.entries()),
        },
        response: {
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers.entries()),
        },
        meta: {
          startTimeMs,
          endTimeMs,
          durationMs,
        },
      } satisfies RequestHookInfo),
    }),
  );

  return response;
}
