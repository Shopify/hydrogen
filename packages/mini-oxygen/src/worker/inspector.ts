/**
 * Huge part of this code comes from Wrangler:
 * @see https://github.com/cloudflare/workers-sdk/blob/main/packages/wrangler/src/inspect.ts
 */

import {fetch} from 'miniflare';
import {WebSocket} from 'ws';
import {type Protocol} from 'devtools-protocol';
import {createInspectorProxy, type InspectorProxy} from './devtools.js';

/**
 * @see https://chromedevtools.github.io/devtools-protocol/#endpoints
 */
export interface InspectorWebSocketTarget {
  id: string;
  title: string;
  type: 'node';
  description?: string;
  webSocketDebuggerUrl: string;
  devtoolsFrontendUrl: string;
  devtoolsFrontendUrlCompat: string;
  faviconUrl: string;
  url: string;
}

export type MessageData = {id: number; result: unknown} & (
  | {
      method: 'Debugger.scriptParsed';
      params: Protocol.Debugger.ScriptParsedEvent;
    }
  | {
      method: 'Runtime.consoleAPICalled';
      params: Protocol.Runtime.ConsoleAPICalledEvent;
    }
  | {
      method: 'Runtime.exceptionThrown';
      params: Protocol.Runtime.ExceptionThrownEvent;
    }
);

/**
 * Creates a debugger connection and local proxy for the workerd inspector.
 * Only used when debugging (`debug: true`) is explicitly enabled.
 *
 * The messages are sent via WebSockets following the Chrome DevTools Protocol:
 * @see https://chromedevtools.github.io/devtools-protocol/
 *
 * @param options - Options for the inspector.
 * @returns A connector for reconnecting to and closing the inspector.
 */
export function createInspectorConnector(options: {
  privateInspectorPort: number;
  publicInspectorPort: number;
  sourceMapPath: string;
  workerName: string;
}) {
  let inspectorUrl: string | undefined;
  let inspectorConnection: InspectorConnection | undefined;
  let inspectorProxy: InspectorProxy | undefined;

  return {
    async close() {
      inspectorConnection?.close();
      await inspectorProxy?.close();
      inspectorConnection = undefined;
      inspectorProxy = undefined;
    },

    async reconnect(onBeforeConnect?: () => void | Promise<void>) {
      inspectorConnection?.close();

      inspectorUrl ??= await findInspectorUrl(
        options.privateInspectorPort,
        options.workerName,
      );

      await onBeforeConnect?.();

      inspectorConnection = connectToInspector({
        inspectorUrl,
        sourceMapPath: options.sourceMapPath,
      });

      if (inspectorProxy) {
        inspectorProxy.updateInspectorConnection(inspectorConnection);
      } else {
        inspectorProxy = createInspectorProxy(
          options.publicInspectorPort,
          inspectorConnection,
        );
        await inspectorProxy.ready;
      }
    },
  };
}

/**
 * Since a workerd instance can have multiple workers, we need to find the
 * inspector URL for the main worker that runs user code, since that's the
 * worker we want to debug. We use the port number to query all the existing
 * workers and find the one that matches the user worker name.
 */
async function findInspectorUrl(inspectorPort: number, workerName: string) {
  try {
    // Fetch the inspector JSON response from the DevTools Inspector protocol
    // https://chromedevtools.github.io/devtools-protocol/#endpoints
    const jsonUrl = `http://127.0.0.1:${inspectorPort}/json`;
    const body = (await (
      await fetch(jsonUrl)
    ).json()) as InspectorWebSocketTarget[];

    const url = body?.find(
      ({id}) => id === `core:user:${workerName}`,
    )?.webSocketDebuggerUrl;

    if (!url) {
      throw new Error('Unable to find inspector URL');
    }

    return url;
  } catch (error: any) {
    const message =
      'Unable to connect to Worker inspector. Please report this issue.';

    if (!error || !error.message) {
      error = new Error(message);
    } else {
      error.message = message + '\n' + error.message;
    }

    throw error;
  }
}

export type InspectorConnection = ReturnType<typeof connectToInspector>;

interface InspectorOptions {
  /**
   * The websocket URL exposed by Workers that the inspector should connect to.
   */
  inspectorUrl: string;
  /**
   * Sourcemap path, so that stacktraces can be interpreted in DevTools.
   */
  sourceMapPath?: string | undefined;
}

function connectToInspector({inspectorUrl, sourceMapPath}: InspectorOptions) {
  /**
   * A simple decrementing id to attach to messages sent to DevTools.
   * Use negative ids to avoid collisions with DevTools messages.
   */
  const messageCounterRef = {value: -1};
  const getMessageId = () => messageCounterRef.value--;
  const ws = new WebSocket(inspectorUrl);

  /**
   * A handle to the interval we run to keep the websocket alive
   */
  let keepAliveInterval: NodeJS.Timeout | undefined;

  /**
   * Test if the websocket is closed
   */
  const isClosed = () =>
    ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING;

  /**
   * Send a fire-and-forget CDP message to the remote websocket
   */
  const send = <Request = unknown>(method: string, params?: Request) => {
    if (!isClosed()) {
      ws.send(JSON.stringify({id: getMessageId(), method, params}));
    }
  };

  ws.once('open', () => {
    send('Runtime.enable');

    // Keep the websocket alive by sending a message every 10 seconds
    keepAliveInterval = setInterval(() => send('Runtime.getIsolateId'), 10_000);
  });

  ws.on('unexpected-response', () => {
    console.log('Waiting for connection...');
  });

  ws.once('close', () => {
    clearInterval(keepAliveInterval);
  });

  return {
    ws,
    sourceMapPath,
    isClosed,
    close: () => {
      clearInterval(keepAliveInterval);

      if (!isClosed()) {
        try {
          ws.removeAllListeners();
          // Closing while the connection is still being established emits an
          // asynchronous error, so keep a listener around to consume it.
          ws.once('error', () => {});
          ws.close();
        } catch {
          // Ignore synchronous close errors from a connection state race.
        }
      }
    },
  };
}
