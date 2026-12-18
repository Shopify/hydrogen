import crypto from 'node:crypto';
import {readFileSync} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type {AddressInfo} from 'node:net';
import {WebSocket, WebSocketServer, type MessageEvent} from 'ws';
import type {Protocol} from 'devtools-protocol';
import {request} from 'undici';
import type {
  MessageData,
  InspectorWebSocketTarget,
  InspectorConnection,
} from './inspector.js';

const CFW_DEVTOOLS = 'https://devtools.devprod.cloudflare.dev';
const FAVICON_URL =
  'https://cdn.shopify.com/s/files/1/0598/4822/8886/files/favicon.svg';
const INSPECTOR_HOST = '127.0.0.1';
const ALLOWED_INSPECTOR_HOSTNAMES = new Set([
  INSPECTOR_HOST,
  '[::1]',
  'localhost',
]);
const ALLOWED_INSPECTOR_ORIGINS = new Set([
  CFW_DEVTOOLS,
  'devtools://devtools',
]);

export type InspectorProxy = ReturnType<typeof createInspectorProxy>;

/**
 * Creates a proxy server that forwards messages between the local
 * debugger (e.g. VSCode, Browser DevTools) and the Workerd inspector.
 * It also serves a custom in-browser DevTools UI for MiniOxygen by
 * proxying the Cloudflare DevTools (used in Wrangler / Miniflare),
 * and fixes a few issues related to serving this tool locally.
 *
 */
export function createInspectorProxy(
  port: number,
  newInspectorConnection: InspectorConnection,
) {
  /**
   * A unique identifier for this debugging session.
   */
  const sessionId = crypto.randomUUID();
  /**
   * WebSocket connection to the local debugger (e.g. VSCode, DevTools).
   */
  let debuggerWs: WebSocket | undefined = undefined;
  /**
   * Workerd inspector connection.
   */
  let inspector = newInspectorConnection;
  /**
   * Whether the connected debugger is running in the browser (e.g. DevTools).
   */
  let isDevToolsInBrowser = false;
  /**
   * Whether the attached debugger requested `Runtime.disable`. MiniOxygen keeps
   * the underlying workerd Runtime domain enabled for terminal logging and
   * emulates disabled semantics toward the debugger client.
   */
  let isDebuggerRuntimeDisabled = false;

  const sourceMapPath = newInspectorConnection.sourceMapPath;
  const sourceMapPathname = '/__index.js.map';
  const sourceMapURL = `http://${INSPECTOR_HOST}:${port}${sourceMapPathname}`;

  // Create the proxy server used when running with `--debug` flag:
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!isAllowedInspectorHost(req.headers.host)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    // Remove query params. E.g. `/json/list?for_tab`
    const [url = '/', queryString = ''] = req.url?.split('?') || [];

    switch (url) {
      // We implement a couple of well known end points that are queried
      // for metadata when opening `chrome://inspect` in the browser.
      // https://chromedevtools.github.io/devtools-protocol/#endpoints
      case '/json/version':
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({Browser: 'MiniOxygen', 'Protocol-Version': '1.3'}),
        );
        break;
      case '/json':
      case '/json/list':
        {
          res.setHeader('Content-Type', 'application/json');
          const localHost = `${INSPECTOR_HOST}:${port}/ws`;
          const devtoolsFrontendUrl = `devtools://devtools/bundled/js_app.html?experiments=true&v8only=true&ws=${localHost}`;
          const devtoolsFrontendUrlCompat = `devtools://devtools/bundled/inspector.html?experiments=true&v8only=true&ws=${localHost}`;

          res.end(
            JSON.stringify([
              {
                id: sessionId,
                type: 'node',
                webSocketDebuggerUrl: `ws://${localHost}`,
                devtoolsFrontendUrl,
                devtoolsFrontendUrlCompat,
                // Below are fields that are visible in the DevTools UI.
                title: 'MiniOxygen Worker',
                faviconUrl: FAVICON_URL,
                url: 'https://' + new URL(inspector.ws.url).host,
              } satisfies InspectorWebSocketTarget,
            ]),
          );
        }
        return;
      case sourceMapPathname:
        // Handle proxied sourcemaps. This is only used when serving
        // a built application in h2:preview or classic project dev.
        // h2:dev with Vite uses inlined sourcemaps instead.
        if (!isAllowedInspectorOrigin(req.headers.origin)) {
          res.statusCode = 403;
          res.end('Forbidden');
          return;
        }

        res.setHeader('Content-Type', 'text/plain');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader(
          'Access-Control-Allow-Origin',
          req.headers.origin ?? 'devtools://devtools',
        );
        res.setHeader('Vary', 'Origin');

        if (sourceMapPath) {
          res.end(readFileSync(sourceMapPath, 'utf-8'));
        } else {
          res.statusCode = 404;
          res.end();
        }
        break;
      case '/favicon.ico':
        // The browser requests for this automatically when opening DevTools.
        proxyHttp(FAVICON_URL, req.headers, res);
        break;
      case '/':
        if (!queryString) {
          // Redirect to the DevTools UI with proper query params.
          res.statusCode = 302;
          res.setHeader(
            'Location',
            `/?experiments=true&v8only=true&debugger=true&ws=${INSPECTOR_HOST}:${port}/ws`,
          );
          res.end();
        } else {
          // Proxy the main page of the original CFW DevTools UI.
          proxyHttp(
            CFW_DEVTOOLS + '/js_app',
            req.headers,
            res,
            (content) =>
              // HTML from DevTools comes without closing <body> and <html> tags.
              // The browser closes them automatically, then modifies the DOM with JS.
              // This adds a loading indicator before the JS kicks in and modifies the DOM.
              content +
              '<div style="display: flex; flex-direction: column; align-items: center; padding-top: 20px; font-family: Arial; color: white">Loading DevTools...</div>' +
              '</body></html>',
          );
        }
        break;
      default:
        // Proxy assets from the original CFW DevTools UI, modifying them as needed.
        if (
          url === '/panels/sources/sources-meta.js' ||
          (url.startsWith('/core/i18n/locales/') && url.endsWith('.json'))
        ) {
          // Replace tab names in the sources section. Locales might
          // overwrite the original name, so we modify them too.
          proxyHttp(CFW_DEVTOOLS + url, req.headers, res, (content) =>
            content.replace(/['"]Cloudflare['"]/g, '"MiniOxygen"'),
          );
        } else {
          // Proxy all other assets to the CFW DevTools CDN.
          proxyHttp(CFW_DEVTOOLS + url, req.headers, res);
        }

        break;
    }
  });

  const wsServer = new WebSocketServer({
    server,
    clientTracking: true,
    verifyClient: ({req}: {req: IncomingMessage}) =>
      isAllowedInspectorHost(req.headers.host) &&
      isAllowedInspectorWebSocketOrigin(
        req.headers.origin,
        req.headers['user-agent'],
      ),
  });
  const ready = new Promise<AddressInfo>((resolve, reject) => {
    const onError = (error: Error) => reject(error);

    server.once('error', onError);
    server.listen(port, INSPECTOR_HOST, () => {
      server.off('error', onError);
      resolve(server.address() as AddressInfo);
    });
  });

  /**
   * Buffer inspector messages when there is no debugger connected.
   * (e.g. initial console logs, etc.).
   */
  let messageBuffer: MessageEvent[] = [];

  wsServer.on('connection', (ws, req) => {
    if (wsServer.clients.size > 1) {
      // Only support one active DevTools instance at a time. E.g.
      // either VSCode/editor debugger or 1 browser DevTools tab.
      console.error(
        'Tried to open a new devtools window when a previous one was already open.',
      );

      ws.close(1013, 'Too many clients; only one can be connected at a time');
    } else {
      debuggerWs?.removeEventListener('message', sendMessageToInspector);
      debuggerWs = ws;
      isDebuggerRuntimeDisabled = false;

      const inspectorWs = inspector.ws;
      const pendingDebuggerMessages: MessageEvent[] = [];
      const bufferDebuggerMessage = (event: MessageEvent) =>
        pendingDebuggerMessages.push(event);
      const startForwardingToInspector = () => {
        if (debuggerWs !== ws || ws.readyState !== WebSocket.OPEN) return;

        // Ensure debugger is restarted in workerd before connecting
        // a new client to receive `Debugger.scriptParsed` events.
        inspectorWs.send(
          JSON.stringify({id: 100_000_000, method: 'Debugger.disable'}),
        );

        debuggerWs.removeEventListener('message', bufferDebuggerMessage);
        debuggerWs.addEventListener('message', sendMessageToInspector);
        pendingDebuggerMessages.forEach(sendMessageToInspector);
      };

      if (inspectorWs.readyState === WebSocket.OPEN) {
        startForwardingToInspector();
      } else {
        debuggerWs.addEventListener('message', bufferDebuggerMessage);
        inspectorWs.addEventListener('open', startForwardingToInspector, {
          once: true,
        });
      }

      // This user-agent is, so far, unique to DevTools in the browser.
      isDevToolsInBrowser = /mozilla/i.test(req.headers['user-agent'] ?? '');

      debuggerWs.addEventListener('close', () => {
        debuggerWs?.removeEventListener('message', sendMessageToInspector);
        debuggerWs?.removeEventListener('message', bufferDebuggerMessage);
        inspectorWs.removeEventListener('open', startForwardingToInspector);
        debuggerWs = undefined;
        isDebuggerRuntimeDisabled = false;
      });

      // Flush any buffered messages
      messageBuffer.forEach(sendMessageToDebugger);
      messageBuffer = [];
    }
  });

  if (inspector.ws) onInspectorConnection();

  /**
   * This function is called when the inspector connection is established
   * for the first time or when the inspector is reconnected. That happens
   * when the source code is reloaded in h2:preview, h2:debug:cpu.
   * However, it no longer happens in h2:dev with Vite because the worker
   * stays alive and server updates are picked up on the next request instead
   * of reconnecting the inspector after each source change.
   */
  function onInspectorConnection() {
    inspector.ws.addEventListener('message', sendMessageToDebugger);

    // In case this is a DevTools connection, send a warning
    // message to the console to inform about reconnection.
    // VSCode can reconnect automatically with `restart: true`.
    //  > TODO: it would be good to send this message also in h2:dev with Vite.
    //  > However, that would require wiring Vite invalidation events into this
    //  > inspector proxy instead of relying on worker reload/reconnect events.
    debuggerWs?.send(
      JSON.stringify({
        method: 'Runtime.consoleAPICalled',
        params: {
          type: 'warning',
          args: [
            {
              type: 'string',
              value:
                'Source code changed. Please reload the DevTools to reconnect the debugger.',
            },
          ],
          executionContextId: Date.now(),
          timestamp: Date.now(),
        } satisfies Protocol.Runtime.ConsoleAPICalledEvent,
      }),
    );

    debuggerWs?.close(1001, 'Source code changed');
  }

  function sendMessageToInspector(event: MessageEvent) {
    const message = parseCdpMessage(event.data);
    if (message?.method === 'Runtime.disable') {
      isDebuggerRuntimeDisabled = true;
      if (typeof message.id === 'number') {
        debuggerWs?.send(JSON.stringify({id: message.id, result: {}}));
      }
      return;
    }

    if (message?.method === 'Runtime.enable') {
      isDebuggerRuntimeDisabled = false;
    }

    inspector.ws.send(event.data);
  }

  function sendMessageToDebugger(event: MessageEvent) {
    const message = parseCdpMessage(event.data);
    if (typeof message?.id === 'number' && message.id < 0) {
      return;
    }

    if (
      isDebuggerRuntimeDisabled &&
      typeof message?.method === 'string' &&
      message.method.startsWith('Runtime.')
    ) {
      return;
    }

    if (isDevToolsInBrowser) {
      event = enhanceDevToolsEvent(event, sourceMapURL);
    }

    if (debuggerWs) {
      debuggerWs.send(event.data);
    } else {
      messageBuffer.push(event);
    }
  }

  return {
    ready,

    async close() {
      await ready;
      wsServer.clients.forEach((client) => client.terminate());

      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },

    // Every time workerd is restarted (e.g. env var change, etc.),
    // the inspector connection needs to be re-established.
    updateInspectorConnection(newConnection: InspectorConnection) {
      inspector = newConnection;
      onInspectorConnection();
    },
  };
}

function isAllowedInspectorHost(hostHeader: string | undefined) {
  if (!hostHeader) return false;

  try {
    const hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
    return ALLOWED_INSPECTOR_HOSTNAMES.has(hostname);
  } catch {
    return false;
  }
}

function isAllowedInspectorOrigin(originHeader: string | undefined) {
  if (!originHeader) return true;
  if (ALLOWED_INSPECTOR_ORIGINS.has(originHeader)) return true;

  try {
    const origin = new URL(originHeader);

    return (
      (origin.protocol === 'http:' || origin.protocol === 'https:') &&
      ALLOWED_INSPECTOR_HOSTNAMES.has(origin.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function isAllowedInspectorWebSocketOrigin(
  originHeader: string | undefined,
  userAgentHeader: string | undefined,
) {
  // VSCode's debugger sends neither header. Browser connections always send a
  // User-Agent, so only non-browser clients may omit Origin.
  if (!originHeader) return !userAgentHeader;

  return isAllowedInspectorOrigin(originHeader);
}

function parseCdpMessage(
  data: unknown,
): {id?: number; method?: string} | undefined {
  if (typeof data !== 'string') return undefined;

  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    return parsed as {id?: number; method?: string};
  } catch {
    return undefined;
  }
}

function enhanceDevToolsEvent(event: MessageEvent, sourceMapUrl: string) {
  const message = JSON.parse(event.data as string) as MessageData;

  if (message.method === 'Debugger.scriptParsed') {
    // Intercept Debugger.scriptParsed responses to inject URL schemes
    // so that DevTools can fetch source maps from the proxy server.
    // This is only required when opening DevTools in the browser.
    if (message.params.sourceMapURL === 'index.js.map') {
      // The browser can't download source maps from file:// URLs due to security restrictions.
      // Force the DevTools to fetch the source map using http:// instead of file://
      // This endpoint is handled in our proxy server above.
      message.params.sourceMapURL = sourceMapUrl;
    }
  }

  return {...event, data: JSON.stringify(message)};
}

function proxyHttp(
  url: string,
  originalHeaders: IncomingMessage['headers'],
  nodeResponse: ServerResponse,
  contentReplacer?: (content: string) => string,
) {
  const headers = Object.fromEntries(Object.entries(originalHeaders));
  delete headers['host'];
  delete headers['cookie'];
  // If the response is going to be awaited and modified,
  // we can't ask for an encoded response (we can't decode it here).
  if (contentReplacer) delete headers['accept-encoding'];

  // Use `request` instead of `fetch` to avoid decompressing
  // the response body. We want to forward the raw response.
  // https://github.com/nodejs/undici/issues/1462
  // Using raw `node:https` is problematic in Apple Silicon
  // and throws "getaddrinfo ENOTFOUND" errors when performing
  // many requests in parallel. Probably related to this:
  // https://github.com/orgs/nodejs/discussions/49734
  // Also, undici is faster and more efficient than `node:https`.
  return request(url, {responseHeaders: 'raw', headers})
    .then((response) => {
      nodeResponse.writeHead(response.statusCode, response.headers);

      if (nodeResponse.statusCode >= 300) {
        nodeResponse.end();
        return;
      }

      if (contentReplacer) {
        response.body
          .text()
          .then(contentReplacer)
          .then(nodeResponse.end.bind(nodeResponse));
      } else {
        response.body.pipe(nodeResponse);
      }
    })
    .catch((err) => {
      console.error(err);
      nodeResponse.statusCode = 500;
      nodeResponse.end('Internal error');
    });
}
