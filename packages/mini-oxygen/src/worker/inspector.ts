/**
 * Huge part of this code comes from Wrangler:
 * @see https://github.com/cloudflare/workers-sdk/blob/main/packages/wrangler/src/inspect.ts
 */

import {dirname} from 'node:path';
import {readFile} from 'node:fs/promises';
import {fetch} from 'miniflare';
import {SourceMapConsumer} from 'source-map';
import {WebSocket} from 'ws';
import {type Protocol} from 'devtools-protocol';
import {addInspectorConsoleLogger, formatStack} from './logger.js';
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

export interface ErrorProperties {
  message?: string;
  cause?: unknown;
  stack?: string;
}

export interface AdditionalInspectorWorker {
  name: string;
  sourceMapPath?: string;
}

/**
 * Creates a debugger connection and local proxy for the workerd inspector.
 * Only used when debugging (`debug: true`) is explicitly enabled.
 *
 * The messages are sent via WebSockets following the Chrome DevTools Protocol:
 * @see https://chromedevtools.github.io/devtools-protocol/
 *
 * When enabled, this connection both attaches debuggers to workerd and
 * forwards worker console logs and exceptions to Node's terminal, including
 * log-only connections for any other user workers in the runtime.
 *
 * @param options - Options for the inspector.
 * @returns A connector for reconnecting to and closing the inspector.
 */
export function createInspectorConnector(options: {
  privateInspectorPort: number;
  publicInspectorPort: number;
  sourceMapPath: string;
  workerName: string;
  additionalWorkers?: AdditionalInspectorWorker[];
}) {
  let inspectorConnection: InspectorConnection | undefined;
  let additionalConnections: InspectorConnection[] = [];
  let inspectorProxy: InspectorProxy | undefined;
  let currentSourceMapPath = options.sourceMapPath;
  let currentAdditionalWorkers = options.additionalWorkers ?? [];

  const closeConnections = () => {
    inspectorConnection?.close();
    inspectorConnection = undefined;

    for (const connection of additionalConnections) {
      connection.close();
    }
    additionalConnections = [];
  };

  return {
    async close() {
      closeConnections();
      await inspectorProxy?.close();
      inspectorProxy = undefined;
    },

    async reconnect(
      onBeforeConnect?: () => void | Promise<void>,
      nextSourceMapPath?: string,
      nextAdditionalWorkers?: AdditionalInspectorWorker[],
    ) {
      if (nextSourceMapPath !== undefined) {
        currentSourceMapPath = nextSourceMapPath;
      }
      if (nextAdditionalWorkers !== undefined) {
        currentAdditionalWorkers = nextAdditionalWorkers;
      }

      closeConnections();

      await onBeforeConnect?.();

      const targets = await fetchInspectorTargets(options.privateInspectorPort);
      const inspectorUrl = findWorkerInspectorUrl(targets, options.workerName);

      inspectorConnection = connectToInspector({
        inspectorUrl,
        sourceMapPath: currentSourceMapPath,
      });

      addInspectorConsoleLogger(inspectorConnection);

      for (const worker of currentAdditionalWorkers) {
        const workerInspectorUrl = targets.find(
          ({id}) => id === `core:user:${worker.name}`,
        )?.webSocketDebuggerUrl;
        if (!workerInspectorUrl) continue;

        const additionalConnection = connectToInspector({
          inspectorUrl: workerInspectorUrl,
          sourceMapPath: worker.sourceMapPath,
        });
        addInspectorConsoleLogger(additionalConnection);
        additionalConnections.push(additionalConnection);
      }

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
 * Fetches all inspector targets exposed by the running workerd instance.
 * Since a workerd instance can have multiple workers, we query `/json` to
 * resolve each worker's `core:user:<name>` WebSocket URL.
 */
async function fetchInspectorTargets(inspectorPort: number) {
  try {
    // Fetch the inspector JSON response from the DevTools Inspector protocol
    // https://chromedevtools.github.io/devtools-protocol/#endpoints
    const jsonUrl = `http://127.0.0.1:${inspectorPort}/json`;
    const body = (await (
      await fetch(jsonUrl)
    ).json()) as InspectorWebSocketTarget[];

    if (!Array.isArray(body)) {
      throw new Error('Unable to find inspector URL');
    }

    return body;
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

function findWorkerInspectorUrl(
  targets: InspectorWebSocketTarget[],
  workerName: string,
) {
  const url = targets.find(
    ({id}) => id === `core:user:${workerName}`,
  )?.webSocketDebuggerUrl;

  if (!url) {
    throw new Error(
      'Unable to connect to Worker inspector. Please report this issue.\nUnable to find inspector URL',
    );
  }

  return url;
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
  const pendingMessages = new Map<number, (result: unknown) => void>();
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

  const clearPendingMessages = () => {
    for (const resolve of pendingMessages.values()) {
      resolve(undefined);
    }
    pendingMessages.clear();
  };

  /**
   * Send a message to the remote websocket
   */
  const send = <Request = unknown, Response = unknown>(
    method: string,
    params?: Request,
  ) => {
    if (ws.readyState === WebSocket.OPEN) {
      const id = getMessageId();
      const promise = new Promise<Response>((resolve) => {
        pendingMessages.set(id, resolve as (result: unknown) => void);
      });

      ws.send(JSON.stringify({id, method, params}));
      return promise;
    }

    return Promise.resolve(undefined);
  };

  const cleanupMessageQueue = (data: {id: number; result: unknown}) => {
    try {
      if (data?.id < 0) {
        // We only use negative IDs for internal messages
        const resolve = pendingMessages.get(data.id);
        if (resolve !== undefined) {
          pendingMessages.delete(data.id);
          resolve(data.result);
        }

        return true;
      }
    } catch (error) {
      console.error(error);
    }

    return false;
  };

  function getPropertyValue(
    name: string,
    response?: Protocol.Runtime.GetPropertiesResponse,
  ) {
    return response?.result.find((prop) => prop.name === name)?.value;
  }

  async function reconstructError(
    initialProperties: ErrorProperties,
    ro?: Protocol.Runtime.RemoteObject,
  ) {
    const errorProperties = {...initialProperties};

    // The two requests here are based on intercepted messages sent by
    // the DevTools frontend to view the stack.
    const objectId = ro?.objectId;

    if (objectId) {
      // Get all properties
      const [sourceMapConsumer, getPropertiesResponse] = await Promise.all([
        getSourceMapConsumer(),
        send<
          Protocol.Runtime.GetPropertiesRequest,
          Protocol.Runtime.GetPropertiesResponse
        >('Runtime.getProperties', {
          objectId,
          ownProperties: false,
          accessorPropertiesOnly: false,
          generatePreview: false,
          nonIndexedPropertiesOnly: false,
        }),
      ]);

      const message = getPropertyValue('message', getPropertiesResponse);
      if (typeof message?.value === 'string') {
        errorProperties.message = message.value;
      } else if (message?.value !== undefined) {
        errorProperties.message = String(message.value);
      }

      const stack = getPropertyValue('stack', getPropertiesResponse);
      if (typeof stack?.value === 'string') {
        errorProperties.stack = sourceMapConsumer
          ? formatStack(sourceMapConsumer, stack.value)
          : stack.value;
      } else if (stack?.value !== undefined) {
        errorProperties.stack = String(stack.value);
      }

      // If this error has a `cause` property, display it
      const cause = getPropertyValue('cause', getPropertiesResponse);
      if (cause) {
        errorProperties.cause = cause.description ?? cause.value;

        if (
          cause.subtype === 'error' &&
          sourceMapConsumer &&
          typeof cause.description === 'string'
        ) {
          errorProperties.cause = formatStack(
            sourceMapConsumer,
            cause.description,
          );
        }
      }

      // `DOMException`s are special, the actually useful stack trace
      // is hidden behind the `stack` getter, and not included in the
      // preview: https://github.com/cloudflare/workerd/blob/1b5057f2bfcfedf146f6f79ff04e99903d55412b/src/workerd/jsg/dom-exception.h#L92
      const isDomException = ro?.className === 'DOMException';

      if (isDomException) {
        // If this is a `DOMException`, get a reference to `stack`
        const stackDescriptor = getPropertiesResponse?.result.find(
          (prop) => prop.name === 'stack',
        );
        const getObjectId = stackDescriptor?.get?.objectId;
        if (getObjectId !== undefined) {
          // Invoke the `stack` getter
          const callFunctionResponse = await send<
            Protocol.Runtime.CallFunctionOnRequest,
            Protocol.Runtime.CallFunctionOnResponse
          >('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration:
              'function invokeGetter(getter) { return Reflect.apply(getter, this, []); }',
            arguments: [{objectId: getObjectId}],
            silent: true,
          });

          if (callFunctionResponse !== undefined) {
            // Log the source-mapped `stack` if we have a consumer
            const stack: unknown = callFunctionResponse.result.value;
            if (typeof stack === 'string' && sourceMapConsumer !== undefined) {
              errorProperties.stack = formatStack(sourceMapConsumer, stack);
            } else {
              try {
                errorProperties.stack = JSON.stringify(stack);
              } catch {
                errorProperties.stack = String(stack);
              }
            }
          }
        }
      }
    }

    const error = new Error(errorProperties.message);
    error.stack = errorProperties.stack;
    if (errorProperties.cause) {
      error.cause = errorProperties.cause;
    }

    return error;
  }

  // Parse the source-map lazily when required, then store it, so we can
  // reuse the consumer for different errors without having to parse the map
  // each time. Consumers must be destroyed when no longer needed, so create
  // an abort controller aborted to signal destruction.
  const sourceMapAbortController = new AbortController();
  let sourceMapConsumerPromise: Promise<SourceMapConsumer | undefined>;
  const getSourceMapConsumer = () => {
    return (sourceMapConsumerPromise ??= (async () => {
      // If we don't have a source map, or we've aborted, skip source mapping
      if (!sourceMapPath || sourceMapAbortController.signal.aborted) {
        return;
      }

      try {
        // Load and parse the source map
        const mapContent = await readFile(sourceMapPath, 'utf-8');
        if (sourceMapAbortController.signal.aborted) return;
        const map = JSON.parse(mapContent);
        map.sourceRoot = dirname(sourceMapPath);

        // `new SourceMapConsumer(...)` returns a `Promise<SourceMapConsumer>`
        const sourceMapConsumer = await new SourceMapConsumer(map);
        if (sourceMapAbortController.signal.aborted) {
          sourceMapConsumer.destroy();
          return;
        }

        sourceMapAbortController.signal.addEventListener(
          'abort',
          () => {
            sourceMapConsumerPromise = Promise.resolve(undefined);
            sourceMapConsumer.destroy();
          },
          {once: true},
        );
        return sourceMapConsumer;
      } catch {
        return undefined;
      }
    })());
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
    clearPendingMessages();
    sourceMapAbortController.abort();
  });

  return {
    ws,
    send,
    reconstructError,
    sourceMapPath,
    getSourceMapConsumer,
    cleanupMessageQueue,
    isClosed,
    close: () => {
      clearInterval(keepAliveInterval);
      clearPendingMessages();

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

      sourceMapAbortController.abort();
    },
  };
}
