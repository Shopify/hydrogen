import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import type {Readable} from 'node:stream';
import {
  Miniflare,
  NoOpLog,
  Request,
  Response,
  fetch,
  type RequestInit,
  type ResponseInit,
  type SharedOptions,
  type CORE_PLUGIN,
  type MiniflareOptions as OutputMiniflareOptions,
  type WorkerOptions,
} from 'miniflare';
import {createInspectorConnector} from './inspector.js';
import {
  createRuntimeLogger,
  teeReadable,
  type RuntimeLogger,
  type WorkerException,
} from './logger.js';
import {
  fetch as undiciFetch,
  ProxyAgent,
  type RequestInit as UndiciRequestInit,
  type Headers as UndiciHeaders,
} from 'undici';
import {
  STATIC_ASSET_EXTENSIONS,
  buildAssetsUrl,
  createAssetsServer,
} from './assets.js';
import {
  getMiniOxygenHandlerScript,
  type MiniOxygenHandlerEnv,
  type RequestHookInfo,
} from './handler.js';
import {
  getMiniflareDispatchHeaders,
  OMIT_SEC_FETCH_MODE_HEADER,
  OXYGEN_HEADERS_MAP,
} from '../common/headers.js';
import {findPort} from '../common/find-port.js';
import {
  OXYGEN_COMPAT_PARAMS,
  toRuntimeCompatibilityDate,
} from '../common/compat.js';
import {isO2Verbose} from '../common/debug.js';
import type {OnlyBindings, OnlyServices} from './utils.js';

export {
  buildAssetsUrl,
  Request,
  Response,
  fetch,
  type RequestInit,
  type ResponseInit,
  type RequestHookInfo,
};

const DEFAULT_PUBLIC_INSPECTOR_PORT = 9229;
const DEFAULT_ASSETS_PORT = 9100;

type AssetOptions =
  | {
      /** Directory to serve files. If omitted, no asset server is created. */
      directory: string;
      /** Port to serve files from. Defaults to 9100. */
      port?: number;
      origin?: never;
    }
  | {
      directory?: never;
      port?: never;
      /** Optional origin for an external asset server. */
      origin: string;
    };

type InputMiniflareOptions = Omit<SharedOptions, 'cf'> & {
  // Miniflare supports other type of options for D1, DO, KV, etc.
  // This is the only shape we support in MiniOxygen:
  workers: Array<
    typeof CORE_PLUGIN.options._output &
      Pick<WorkerOptions, 'durableObjects'> & {name: string}
  >;
};

type ReloadableOptions = Pick<MiniOxygenOptions, 'workers'>;
type GetNewOptions = (
  previousOptions: ReloadableOptions,
) => ReloadableOptions | Promise<ReloadableOptions>;

export type MiniOxygenOptions = InputMiniflareOptions & {
  /**
   * Opens the worker inspector on loopback so you can attach a debugger.
   * Enable only while actively debugging.
   * @default false
   */
  debug?: boolean;
  /**
   * Path to the source map file to use in debuggers, if needed.
   * @default undefined
   */
  sourceMapPath?: string;
  /**
   * Allows serving static assets from a directory or another origin.
   * @default undefined
   */
  assets?: AssetOptions;
  /**
   * Hook into requests and responses. Useful for debugging and logging.
   * @default undefined
   */
  requestHook?: RequestHook | null;
  /**
   * Name of the worker used for attaching a debugger.
   * @default undefined The first worker in the array is used.
   */
  inspectWorkerName?: string;
};

export type MiniOxygenInstance = ReturnType<typeof createMiniOxygen>;

/**
 * Creates a MiniOxygen instance using the Workers runtime (workerd).
 *
 * @param options - Options for the MiniOxygen instance.
 * @returns A MiniOxygen instance.
 */
export function createMiniOxygen({
  debug = false,
  inspectorPort,
  assets,
  sourceMapPath = '',
  requestHook,
  inspectWorkerName,
  ...miniflareOptions
}: MiniOxygenOptions) {
  const resolvedSourceMap = resolveSourceMapTarget(
    miniflareOptions.workers,
    inspectWorkerName,
    sourceMapPath,
  );
  const runtimeLogger = debug
    ? undefined
    : createRuntimeLogger(resolvedSourceMap);
  const omitSecFetchModeToken = randomUUID();

  const mf = new Miniflare(
    buildMiniflareOptions(miniflareOptions, requestHook, assets, {
      debug,
      runtimeLogger,
      omitSecFetchModeToken,
    }),
  );

  let inspectorConnector:
    | ReturnType<typeof createInspectorConnector>
    | undefined;

  const ready = mf.ready.then(async (workerUrl) => {
    if (!debug) {
      return {
        workerUrl,
        inspectorUrl: undefined,
      };
    }

    const [privateInspectorUrl, publicInspectorPort] = await Promise.all([
      mf.getInspectorURL(),
      inspectorPort ?? findPort(DEFAULT_PUBLIC_INSPECTOR_PORT),
    ]);

    const inspectedWorkerName =
      inspectWorkerName ??
      miniflareOptions.workers[0]?.name ??
      ROUTING_WORKER_NAME;

    inspectorConnector = createInspectorConnector({
      sourceMapPath: resolvedSourceMap.sourceMapPath,
      publicInspectorPort,
      privateInspectorPort: Number(privateInspectorUrl.port),
      workerName: inspectedWorkerName,
      additionalWorkers: resolveAdditionalInspectorWorkers(
        miniflareOptions.workers,
        inspectedWorkerName,
      ),
    });

    await inspectorConnector.reconnect();

    return {
      workerUrl,
      inspectorUrl: new URL(
        privateInspectorUrl.href.replace(
          privateInspectorUrl.port,
          String(publicInspectorPort),
        ),
      ),
    };
  });

  const assetsServer = assets?.directory
    ? createAssetsServer(assets.directory)
    : undefined;

  assetsServer?.listen(assets?.port ?? DEFAULT_ASSETS_PORT);

  let isDisposed = false;

  return {
    ready,
    dispatchFetch: async (request: Request) => {
      // Miniflare's dispatchFetch accepts (input: RequestInfo, init?: RequestInit)
      // We need to pass redirect: 'manual' as part of the init parameter
      const headers = getMiniflareDispatchHeaders(
        request,
        omitSecFetchModeToken,
      );
      const response = await mf.dispatchFetch(request, {
        redirect: 'manual',
        headers,
      });
      return response;
    },
    getBindings: mf.getBindings,
    getCaches: mf.getCaches,
    getWorker: mf.getWorker,
    async reload(getNewOptions?: GetNewOptions) {
      const newOptions = await getNewOptions?.({
        workers: miniflareOptions.workers,
      });

      const mergedOptions = {...miniflareOptions, ...newOptions};
      const nextSourceMap = resolveSourceMapTarget(
        mergedOptions.workers,
        inspectWorkerName,
        sourceMapPath,
      );
      runtimeLogger?.reset(nextSourceMap);

      const nextOptions = buildMiniflareOptions(
        mergedOptions,
        requestHook,
        assets,
        {debug, runtimeLogger, omitSecFetchModeToken},
      );

      if (inspectorConnector) {
        const inspectedWorkerName =
          inspectWorkerName ??
          mergedOptions.workers[0]?.name ??
          ROUTING_WORKER_NAME;

        await inspectorConnector.reconnect(
          () => mf.setOptions(nextOptions),
          nextSourceMap.sourceMapPath,
          resolveAdditionalInspectorWorkers(
            mergedOptions.workers,
            inspectedWorkerName,
          ),
        );
      } else {
        await mf.setOptions(nextOptions);
      }
    },
    async dispose() {
      assetsServer?.closeAllConnections();
      assetsServer?.close();
      runtimeLogger?.dispose();
      await inspectorConnector?.close();
      await mf.dispose();
      isDisposed = true;
    },
    get isDisposed() {
      return isDisposed;
    },
  };
}

export type RequestHook = (info: RequestHookInfo) => void | Promise<void>;

export const defaultLogRequestLine: RequestHook = ({request, response}) => {
  console.log(
    `${request.method}  ${response.status}  ${request.url.replace(
      new URL(request.url).origin,
      '',
    )}`,
  );
};

const ROUTING_WORKER_NAME = 'mini-oxygen';

const oxygenHeadersMap = Object.values(OXYGEN_HEADERS_MAP).reduce(
  (acc, item) => {
    acc[item.name] = item.defaultValue;
    return acc;
  },
  {} as Record<string, string>,
);

// For opt-out of TLS validation and proxying support,
// run network requests in Node environment.
// https://nodejs.org/api/cli.html#node_tls_reject_unauthorizedvalue
const OUTBOUND_SERVICE = {
  async outboundService(request: Request) {
    try {
      const proxy =
        process.env['SHOPIFY_HTTP_PROXY'] ??
        process.env['SHOPIFY_HTTPS_PROXY'] ??
        null;

      const url = new URL(request.url);

      if (
        proxy &&
        url.hostname !== 'localhost' &&
        url.hostname !== '127.0.0.1'
      ) {
        (request as unknown as UndiciRequestInit).dispatcher = new ProxyAgent(
          proxy,
        );
      }

      return undiciFetch(request.url, request as unknown as UndiciRequestInit);
    } catch (e) {
      console.error(`[h2:error:outboundservice] ${request.url}`);
      console.error(e);
      throw e;
    }
  },
};

function buildMiniflareOptions(
  {workers, ...mfOverwriteOptions}: InputMiniflareOptions,
  requestHook: RequestHook | null = defaultLogRequestLine,
  assetsOptions: AssetOptions | undefined,
  {
    debug,
    runtimeLogger,
    omitSecFetchModeToken,
  }: {
    debug: boolean;
    runtimeLogger: RuntimeLogger | undefined;
    omitSecFetchModeToken: string;
  },
): OutputMiniflareOptions {
  const entryWorker = workers.find((worker) => !!worker.name);
  if (!entryWorker?.name) {
    throw new Error('You must provide at least 1 named worker.');
  }

  const handleAssets = assetsOptions && createAssetHandler(assetsOptions);
  const staticAssetExtensions = handleAssets
    ? STATIC_ASSET_EXTENSIONS.slice()
    : null;

  const wrappedHook = requestHook
    ? async (request: Request) => {
        await requestHook((await request.json()) as RequestHookInfo);
        return new Response('ok');
      }
    : null;

  const wrappedExceptions = runtimeLogger
    ? async (request: Request) => {
        const exceptions = (await request.json()) as WorkerException[];
        runtimeLogger.logExceptions(exceptions);
        return new Response('ok');
      }
    : null;

  const wrappedBindings = getWrappedBindingNames(workers);

  const {
    handleRuntimeStdio: callerHandleRuntimeStdio,
    ...restOverwriteOptions
  } = mfOverwriteOptions;

  const verbose = isO2Verbose();

  const runtimeStdioOptions = runtimeLogger
    ? {
        // Keep structured workerd logs enabled and compose any caller-supplied
        // handleRuntimeStdio so worker console.* output still reaches Node's
        // console without requiring an open inspector socket.
        structuredWorkerdLogs: true,
        handleRuntimeStdio(stdout: Readable, stderr: Readable) {
          if (!callerHandleRuntimeStdio) {
            runtimeLogger.handleRuntimeStdio(stdout, stderr, {verbose});
            return;
          }

          teeReadable(
            stdout,
            (loggerStdout) => {
              runtimeLogger.handleRuntimeStdio(loggerStdout, undefined, {
                verbose: false,
              });
            },
            (callerStdout) => {
              callerHandleRuntimeStdio(callerStdout, stderr);
            },
          );
        },
      }
    : callerHandleRuntimeStdio
      ? {handleRuntimeStdio: callerHandleRuntimeStdio}
      : verbose
        ? {}
        : {
            handleRuntimeStdio(stdout: Readable, stderr: Readable) {
              // Drain these streams to prevent memory leaks when the inspector
              // handles console logs. Don't destroy them: Miniflare buffers
              // startup output from these streams to explain why workerd failed
              // to start.
              stdout.resume();
              stderr.resume();
            },
          };

  return {
    cf: false,
    port: 0,
    // Avoid using 'host' here, there's a bug when mixed with port:0 in Node 18:
    // https://github.com/cloudflare/workers-sdk/issues/4563
    // host: 'localhost',
    liveReload: false,
    ...(verbose
      ? {verbose: true}
      : {
          verbose: false,
          log: new NoOpLog(),
        }),
    ...restOverwriteOptions,
    ...runtimeStdioOptions,
    // Only open workerd's inspector socket when debugging is explicitly enabled.
    inspectorPort: debug ? 0 : undefined,
    workers: [
      {
        name: ROUTING_WORKER_NAME,
        modules: true,
        script: getMiniOxygenHandlerScript(),
        bindings: {
          staticAssetExtensions,
          oxygenHeadersMap,
          omitSecFetchModeHeader: OMIT_SEC_FETCH_MODE_HEADER,
          omitSecFetchModeToken,
        } satisfies OnlyBindings<MiniOxygenHandlerEnv>,
        serviceBindings: {
          entry: entryWorker.name,
          ...(wrappedExceptions && {exceptions: wrappedExceptions}),
          ...(wrappedHook && {hook: wrappedHook}),
          ...(handleAssets && {assets: handleAssets}),
        } satisfies OnlyServices<MiniOxygenHandlerEnv>,
      },
      ...workers.map((worker) => {
        const isNormalWorker = !wrappedBindings.has(worker.name);
        const useOutboundService =
          isNormalWorker &&
          (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
            process.env.SHOPIFY_HTTP_PROXY ||
            process.env.SHOPIFY_HTTPS_PROXY);

        return {
          ...(isNormalWorker &&
            !worker.compatibilityDate &&
            OXYGEN_COMPAT_PARAMS),
          ...(useOutboundService && OUTBOUND_SERVICE),
          ...worker,
          ...(isNormalWorker &&
            wrappedExceptions && {
              tails: mergeTailConsumers(worker.tails, ROUTING_WORKER_NAME),
            }),
          ...(worker.compatibilityDate && {
            compatibilityDate: toRuntimeCompatibilityDate(
              worker.compatibilityDate,
            ),
          }),
        };
      }),
    ],
  };
}

function getWrappedBindingNames(workers: InputMiniflareOptions['workers']) {
  return new Set(
    workers
      .flatMap((worker) => Object.values(worker.wrappedBindings || {}))
      .filter(
        (wrappedBinding) => typeof wrappedBinding === 'string',
      ) as string[],
  );
}

function resolveWorkerScriptPath(
  worker: InputMiniflareOptions['workers'][number] | undefined,
) {
  if (!worker) return '';

  if ('scriptPath' in worker && typeof worker.scriptPath === 'string') {
    return worker.scriptPath;
  }

  if (Array.isArray(worker.modules)) {
    const modulePath = worker.modules[0]?.path;
    if (typeof modulePath === 'string') {
      return 'modulesRoot' in worker && typeof worker.modulesRoot === 'string'
        ? resolve(worker.modulesRoot, modulePath)
        : modulePath;
    }
  }

  return '';
}

function resolveAdditionalInspectorWorkers(
  workers: InputMiniflareOptions['workers'],
  inspectedWorkerName: string,
) {
  const wrappedBindings = getWrappedBindingNames(workers);

  return workers
    .filter(
      (worker) =>
        worker.name !== inspectedWorkerName &&
        !wrappedBindings.has(worker.name),
    )
    .map((worker) => {
      const scriptPath = resolveWorkerScriptPath(worker);
      return {
        name: worker.name,
        sourceMapPath: scriptPath ? scriptPath + '.map' : undefined,
      };
    });
}

function resolveSourceMapTarget(
  workers: InputMiniflareOptions['workers'],
  inspectWorkerName: string | undefined,
  explicitSourceMapPath: string,
) {
  const mainWorker =
    (inspectWorkerName &&
      workers.find(({name}) => name === inspectWorkerName)) ||
    workers[0];

  const scriptPath = resolveWorkerScriptPath(mainWorker);

  return {
    sourceMapPath:
      explicitSourceMapPath || (scriptPath ? scriptPath + '.map' : ''),
    scriptPath,
  };
}

function mergeTailConsumers<T>(
  existing: T[] | undefined,
  tailWorkerName: string,
): Array<T | string> {
  if (!existing || existing.length === 0) {
    return [tailWorkerName];
  }

  const alreadyIncluded = existing.some(
    (tail) =>
      tail === tailWorkerName ||
      (typeof tail === 'object' &&
        tail !== null &&
        'name' in tail &&
        tail.name === tailWorkerName),
  );

  return alreadyIncluded ? existing : [...existing, tailWorkerName];
}

function createAssetHandler(options: Partial<AssetOptions>) {
  const assetsServerOrigin =
    options.origin ?? buildAssetsUrl(options.port ?? DEFAULT_ASSETS_PORT);

  return async (request: Request): Promise<Response> => {
    return fetch(
      new Request(
        request.url.replace(
          new URL(request.url).origin + '/',
          assetsServerOrigin,
        ),
        request as RequestInit,
      ),
    );
  };
}
