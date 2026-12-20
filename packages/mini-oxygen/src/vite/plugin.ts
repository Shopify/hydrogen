import {defaultClientConditions, loadEnv} from 'vite';
import type {Plugin} from 'vite';
import {
  createMiniOxygenDevEnvironment,
  hasProvidedEnvBindings,
  type MiniOxygenDevEnvironment,
  type MiniOxygenRuntimeOptions,
  mergeMiniOxygenRuntimeOptions,
} from './environment.js';
import {
  setupOxygenMiddleware,
  type MiniOxygenViteOptions,
} from './server-middleware.js';
import {
  getOxygenCompatibilityDate,
  isCalendarDate,
} from '../common/compat.js';
import {
  setupOxygenPreviewServer,
  type OxygenPreviewOptions,
} from './preview.js';

// Note: Vite resolves extensions like .js or .ts automatically.
const DEFAULT_SSR_ENTRY = './server';
const workerConditions = ['worker', 'workerd', ...defaultClientConditions];

export type OxygenPluginOptions = Partial<
  Pick<
    MiniOxygenViteOptions,
    | 'entry'
    | 'env'
    | 'inspectorPort'
    | 'logRequestLine'
    | 'debug'
    | 'compatibilityDate'
  >
> &
  OxygenPreviewOptions;

type OxygenApiOptions = MiniOxygenRuntimeOptions;

/**
 * For internal use only.
 * @private
 */
export type OxygenPlugin = Plugin<{
  registerPluginOptions(newOptions: OxygenApiOptions): void;
}>;

export type {MiniOxygenDevEnvironment};

/**
 * Runs backend code in an Oxygen worker instead of Node.js during development.
 * If used with `remix`, place it before it in the Vite plugin list.
 */
export function oxygen(pluginOptions: OxygenPluginOptions = {}): Plugin[] {
  if (
    pluginOptions.compatibilityDate !== undefined &&
    !isCalendarDate(pluginOptions.compatibilityDate)
  ) {
    throw new Error(
      `Invalid compatibility date "${pluginOptions.compatibilityDate}"`,
    );
  }

  let apiOptions: OxygenApiOptions = {};
  let miniOxygenEnvironment: MiniOxygenDevEnvironment | undefined;
  let userTsconfigPaths: boolean | undefined;

  const resolveMiniOxygenOptions = async (
    runtimeOptions: MiniOxygenRuntimeOptions,
    viteDevServer: MiniOxygenViteOptions['viteDevServer'],
  ): Promise<MiniOxygenViteOptions> => {
    const entry =
      runtimeOptions.entry ?? pluginOptions.entry ?? DEFAULT_SSR_ENTRY;
    const remoteEnv = await Promise.resolve(runtimeOptions.envPromise);
    const fallbackEnv =
      !hasProvidedEnvBindings(pluginOptions) &&
      !hasProvidedEnvBindings(runtimeOptions)
        ? loadEnv(viteDevServer.config.mode, viteDevServer.config.envDir, '')
        : undefined;

    const env = Object.assign(
      {},
      fallbackEnv,
      remoteEnv,
      runtimeOptions.env,
      pluginOptions.env,
    );

    return {
      entry,
      viteDevServer,
      crossBoundarySetup: runtimeOptions.crossBoundarySetup,
      env,
      debug: runtimeOptions.debug ?? pluginOptions.debug ?? false,
      inspectorPort:
        runtimeOptions.inspectorPort ?? pluginOptions.inspectorPort,
      requestHook: runtimeOptions.requestHook,
      entryPointErrorHandler: runtimeOptions.entryPointErrorHandler,
      compatibilityDate:
        runtimeOptions.compatibilityDate ??
        pluginOptions.compatibilityDate ??
        getOxygenCompatibilityDate(),
      logRequestLine:
        // Give priority to the plugin option over the CLI option here,
        // since the CLI one is just a default, not a user-provided flag.
        pluginOptions.logRequestLine ?? runtimeOptions.logRequestLine,
    };
  };

  const applyRuntimeOptions = (newOptions: OxygenApiOptions) => {
    miniOxygenEnvironment?.configureRuntime(newOptions);
    apiOptions = mergeMiniOxygenRuntimeOptions(apiOptions, newOptions);
  };

  return [
    {
      name: 'oxygen:main',
      config(config, env) {
        // Capture the user's tsconfigPaths setting so we can
        // forward it to our custom SSR environment below.
        userTsconfigPaths = config.resolve?.tsconfigPaths;

        const build = {
          // When building, the CLI will set the `ssr` option to `true`
          // if no --entry flag is passed for the default SSR entry file.
          // Replace it here with a default value.
          ...(env.isSsrBuild &&
            config.build?.ssr && {
              ssr:
                config.build?.ssr === true
                  ? // No --entry flag passed by the user, use the
                    // option passed to the plugin or the default value
                    (pluginOptions.entry ?? DEFAULT_SSR_ENTRY)
                  : // --entry flag passed by the user, keep it
                    config.build?.ssr,
            }),
        };

        return {
          appType: 'custom',
          ...(Object.keys(build).length > 0 && {build}),
          ssr: {
            noExternal: true,
            target: 'webworker',
            resolve: {
              conditions: workerConditions,
            },
          },
        };
      },
      configEnvironment(name) {
        if (name !== 'ssr') return;

        return {
          resolve: {
            conditions: workerConditions,
            ...(userTsconfigPaths != null && {
              tsconfigPaths: userTsconfigPaths,
            }),
          },
          dev: {
            createEnvironment(name, config) {
              // Vite can recreate environments on server restart. Keep this
              // pointer on the latest SSR environment so late runtime options
              // are applied to the active instance, and let Vite close the
              // previous environment through its normal restart lifecycle.
              return (miniOxygenEnvironment = createMiniOxygenDevEnvironment(
                name,
                config,
                apiOptions,
                resolveMiniOxygenOptions,
              ));
            },
          },
        };
      },
      api: {
        registerPluginOptions(newOptions) {
          applyRuntimeOptions(newOptions);
        },
      },
      configureServer: {
        order: 'pre',
        handler: (viteDevServer) => {
          return () => {
            setupOxygenMiddleware(
              viteDevServer,
              () => apiOptions.entryPointErrorHandler,
            );
          };
        },
      },
      configurePreviewServer: {
        order: 'pre',
        async handler(previewServer) {
          return setupOxygenPreviewServer(
            previewServer,
            pluginOptions,
            apiOptions,
          );
        },
      },
      generateBundle() {
        const {consumer} = this.environment.config;
        if (consumer !== 'server') return;

        const compatibilityDate =
          apiOptions.compatibilityDate ??
          pluginOptions.compatibilityDate ??
          getOxygenCompatibilityDate();

        if (!isCalendarDate(compatibilityDate)) {
          throw new Error(`Invalid compatibility date "${compatibilityDate}"`);
        }

        const oxygenJsonFile = 'oxygen.json';
        const oxygenJsonContent = {
          version: 1,
          compatibility_date: compatibilityDate,
        };

        this.emitFile({
          type: 'asset',
          fileName: oxygenJsonFile,
          source: JSON.stringify(oxygenJsonContent, null, 2),
        });
      },
    } satisfies Plugin<{
      registerPluginOptions(newOptions: OxygenApiOptions): void;
    }>,
  ];
}
