import {execAsync} from './process.js';
import {getWatchError} from './watch.js';
import {isJsonOutput} from './json-output.js';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {formatCode, getCodeFormatOptions} from './format-code.js';
import {renderWarning, renderInfo} from '@shopify/cli-kit/node/ui';
import {
  joinPath,
  relativePath,
  basename,
  resolvePath,
} from '@shopify/cli-kit/node/path';
import {AbortError} from '@shopify/cli-kit/node/error';
import type {
  LoadCodegenConfigResult,
  CodegenConfig,
} from '@graphql-codegen/cli';
import type {GraphQLConfig, GraphQLProjectConfig} from 'graphql-config';
import {importLocal} from './import-utils.js';
import {watch as watchFiles} from 'chokidar';
import type {CodegenWatchRecord} from './codegen/types.js';

const nodePath = process.argv[1];
const modulePath = fileURLToPath(import.meta.url);
const isStandaloneProcess = nodePath === modulePath;

if (isStandaloneProcess) {
  codegen({
    rootDirectory: process.argv[2]!,
    appDirectory: process.argv[3]!,
    configFilePath: process.argv[4],
    watch: true,
  });
}

function normalizeCodegenError(errorMessage: string, rootDirectory?: string) {
  if (errorMessage.includes('AbortError: ')) {
    const parsedError = errorMessage.split('AbortError: ')[1] ?? '';
    const message = parsedError.split('\n')[0];
    const details = parsedError.match(/tryMessage: '(.*)',$/m)?.[1];

    if (message) return {message, details};
  }

  const [first = '', ...rest] = errorMessage
    .replaceAll('[FAILED]', '')
    .replace(/\s{2,}/g, '\n')
    .replace(/\n,\n/, '\n')
    .trim()
    .split('\n');

  const message = '[Codegen] ' + first;

  let details = rest.join('\n');
  if (rootDirectory) {
    // Codegen CLI shows errors using forward slashes even on Windows.
    const forwardSlashRootDir = rootDirectory.replaceAll('\\', '/') + '/';
    details = details.replaceAll(forwardSlashRootDir, '');
  }

  return {message, details};
}

/**
 * Spawns a child process to run GraphlQL CLI Codegen.
 * Running on a separate process splits work from this processor
 * and also allows us to filter out logs.
 */
export function spawnCodegenProcess({
  rootDirectory,
  appDirectory,
  configFilePath,
  onOutput,
}: CodegenOptions) {
  let command: string;
  let args: string[];
  const resolvedConfigFilePath = configFilePath
    ? resolvePath(configFilePath)
    : undefined;

  const hydrogenArgvIndex = process.argv.findIndex((a) => a === 'hydrogen');

  if (hydrogenArgvIndex >= 1) {
    // Call the `h2 codegen --watch` command in a separate process.
    command = process.argv[0]!;
    args = [
      ...process.argv.slice(1, hydrogenArgvIndex + 1),
      'codegen',
      '--watch',
      '--path',
      rootDirectory,
    ];

    if (resolvedConfigFilePath) {
      args.push('--codegen-config-path', resolvedConfigFilePath);
    }
  } else {
    // Legacy: in case this command wasn't run using our CLI
    // (is this even possible?) just do what we used to do
    // before CLI bundling:
    command = 'node';
    args = [
      fileURLToPath(import.meta.url),
      rootDirectory,
      appDirectory ?? resolvePath('app'),
      resolvedConfigFilePath ?? '',
    ];
  }

  const child = spawn(command, args, {
    cwd: rootDirectory,
    stdio: ['inherit', onOutput ? 'pipe' : 'ignore', 'pipe'],
    // The parent wraps watch output in JSONL; codegen --watch uses text output.
    env: {...process.env, SHOPIFY_FLAG_JSON: 'false'},
  });
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (message: string) => onOutput?.(message, 'info'));

  child.stderr!.on('data', (data) => {
    const dataString: string =
      typeof data === 'string' ? data : (data?.toString?.('utf8') ?? '');

    if (!dataString) return;

    const {message, details} = normalizeCodegenError(dataString, rootDirectory);

    // Filter these logs even on verbose mode because it floods the terminal:
    if (/`punycode`/.test(message)) return;
    if (/\.body\[\d\]/.test(message)) return;
    if (/console\.time(End)?\(\)/.test(message)) return;
    // Skip banners output by ourselves:
    if (/─ (warning|info|success) ───/.test(message)) return;

    onOutput?.([message, details].filter(Boolean).join('\n'), 'warning');
    if (onOutput && isJsonOutput()) return;

    renderInfo({body: ''});
    renderWarning({headline: message, body: details});
  });

  child.on('error', (error) => {
    onOutput?.(error.message, 'error');
    if (!onOutput || !isJsonOutput()) renderWarning({headline: error.message});
  });

  child.on('close', (code) => {
    if (code && code > 0) {
      onOutput?.('Codegen process exited with code ' + code, 'warning');
      if (onOutput && isJsonOutput()) return;
      renderWarning({
        headline: 'Codegen process exited with code ' + code,
        body: 'There should be more logs above.',
      });
    }
  });

  return child;
}

type ProjectDirs = {
  rootDirectory: string;
  appDirectory?: string;
};

type CodegenOptions = ProjectDirs & {
  onOutput?: (message: string, level: 'info' | 'warning' | 'error') => void;
  watch?: boolean;
  configFilePath?: string;
  forceSfapiVersion?: string;
  onConfig?: (config: CodegenConfig) => void;
};

export async function codegen(options: CodegenOptions) {
  await executeReactRouterCodegen(options);

  return runGraphQLCodegen(options);
}

function runGraphQLCodegen(options: CodegenOptions) {
  return generateGraphQLTypes(options).catch((error: Error) => {
    if (error instanceof AbortError) throw error;

    const {message, details} = normalizeCodegenError(
      error.message,
      options.rootDirectory,
    );

    throw new AbortError(message, details);
  });
}

/** Serialize generation cycles and wait for active writes before closing. */
export async function watchCodegen(
  options: CodegenOptions,
  signal: AbortSignal,
  onRecord: (record: CodegenWatchRecord) => void,
) {
  const generatedPaths = new Set<string>();
  const initialPaths = [
    joinPath(options.rootDirectory, '*.{ts,tsx,js,jsx,cjs,mjs,cts,mts}'),
    joinPath(options.rootDirectory, 'codegen.{json,yml,yaml}'),
    joinPath(options.rootDirectory, 'graphql.config.{json,yml,yaml}'),
    joinPath(options.rootDirectory, '.graphqlrc*'),
    joinPath(options.rootDirectory, 'package.json'),
    joinPath(
      options.appDirectory ?? joinPath(options.rootDirectory, 'app'),
      '**/*.{ts,tsx,js,jsx}',
    ),
    ...(options.configFilePath
      ? [resolvePath(options.rootDirectory, options.configFilePath)]
      : []),
  ];
  const watchedPaths = new Set(initialPaths);
  const watcher = watchFiles(initialPaths, {
    ignoreInitial: true,
    ignored: (path) =>
      /(^|[/\\])(?:node_modules|\.git|\.react-router|dist|build)(?:[/\\]|$)/.test(
        relativePath(options.rootDirectory, path),
      ) || generatedPaths.has(resolvePath(path)),
  });
  let pending = true;
  let wake = () => {};
  let watcherError: Error | undefined;
  const changed = () => {
    pending = true;
    wake();
  };
  const stopped = () => wake();
  watcher.on('add', changed).on('change', changed).on('unlink', changed);
  watcher.on('error', (error) => {
    watcherError = error;
    wake();
  });
  signal.addEventListener('abort', stopped);
  let cycle = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const cleanup = () => {
        watcher.removeListener('ready', onReady);
        watcher.removeListener('error', onError);
        signal.removeEventListener('abort', onAbort);
      };
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onAbort = () => {
        cleanup();
        resolve();
      };
      watcher.once('ready', onReady);
      watcher.once('error', onError);
      signal.addEventListener('abort', onAbort, {once: true});
    });
    if (signal.aborted) return;
    let hasReactRouter = true;
    try {
      await execAsync('npx react-router --version', {
        cwd: options.rootDirectory,
        signal,
      });
    } catch {
      if (signal.aborted) return;
      hasReactRouter = false;
      renderInfo({body: 'React Router not found, skipping typegen'});
    }
    if (signal.aborted) return;
    while (!signal.aborted) {
      if (watcherError) throw watcherError;
      if (!pending) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      pending = false;
      onRecord({type: 'generation-started', cycle: ++cycle});
      let generated: Record<string, string[]>;
      try {
        if (hasReactRouter) {
          await execAsync('npx react-router typegen', {
            cwd: options.rootDirectory,
            signal,
          });
        }
        if (signal.aborted) break;
        generated = await runGraphQLCodegen({
          ...options,
          watch: false,
          onConfig(config) {
            for (const [path, output] of Object.entries(config.generates)) {
              if (Array.isArray(output) || !output.preset) {
                generatedPaths.add(resolvePath(options.rootDirectory, path));
              }
            }
            const newPaths = getWatchTargets(
              config,
              options.rootDirectory,
            ).filter((path) => !watchedPaths.has(path));
            if (newPaths.length) {
              for (const path of newPaths) watchedPaths.add(path);
              watcher.add(newPaths);
            }
          },
        });
      } catch (error) {
        if (signal.aborted) break;
        onRecord({
          type: 'generation-failed',
          cycle,
          error: getWatchError(error),
        });
        continue;
      }
      const files = Object.entries(generated).map(([path, sources]) => ({
        path: resolvePath(options.rootDirectory, path),
        sources,
      }));
      for (const file of files) generatedPaths.add(file.path);
      onRecord({type: 'generation-completed', cycle, files});
    }
  } finally {
    signal.removeEventListener('abort', stopped);
    await watcher.close();
  }
}

export async function executeReactRouterCodegen(options: {
  rootDirectory: string;
  watch?: boolean;
}) {
  /**
   * NOTE: We should have never enforced running React Router typegen at build time, as this would have broken build on projects still on Remix.
   * Check if react-router is available before trying to run typegen
   */
  const {execSync, exec} = await import('child_process');

  try {
    // Check if react-router CLI is available
    execSync('npx react-router --version', {
      cwd: options.rootDirectory,
      stdio: 'ignore',
    });
  } catch {
    // React Router not found, skip typegen
    renderInfo({body: 'React Router not found, skipping typegen'});
    return;
  }

  // React Router is available, run typegen
  if (options.watch) {
    exec('npx react-router typegen --watch', {
      cwd: options.rootDirectory,
    });
  } else {
    execSync('npx react-router typegen', {
      cwd: options.rootDirectory,
      stdio: isJsonOutput() ? 'pipe' : 'inherit',
    });
  }
}

async function generateGraphQLTypes({
  watch,
  configFilePath,
  forceSfapiVersion,
  onConfig,
  ...dirs
}: CodegenOptions) {
  type CodegenType = typeof import('@graphql-codegen/cli');

  const {generate, loadCodegenConfig, CodegenContext} =
    await importLocal<CodegenType>(
      '@graphql-codegen/cli',
      dirs.rootDirectory,
    ).catch(() => {
      throw new AbortError(
        'Could not load GraphQL Codegen CLI.',
        'Please make sure you have `@graphql-codegen/cli` installed as a dev dependency.',
      );
    });

  const {config: codegenConfig} =
    // Load <root>/codegen.ts if available
    (await loadCodegenConfig({
      configFilePath: configFilePath ?? dirs.rootDirectory,
    })) ||
    // Fall back to default config
    (await generateDefaultConfig(dirs, forceSfapiVersion));

  await addHooksToHydrogenOptions(codegenConfig, dirs);
  onConfig?.(codegenConfig);

  const codegenContext = new CodegenContext({
    config: {
      ...codegenConfig,
      watch,
      // Note: do not use `silent` without `watch`, it will swallow errors and
      // won't hide all logs. `errorsOnly` flag doesn't work either.
      silent: !watch,

      // @ts-expect-error this is to avoid process.cwd() in tests
      cwd: dirs.rootDirectory,
    },
    // https://github.com/dotansimha/graphql-code-generator/issues/9490
    filepath: 'not-used-but-must-be-set',
  });

  codegenContext.cwd = dirs.rootDirectory;

  const outputs: {filename: string}[] = await generate(codegenContext, true);
  // Watch mode returns a watcher rather than a finite set of generated files.
  if (watch) return {} as Record<string, string[]>;

  const configuredOutputs = Object.entries(codegenConfig.generates);
  return Object.fromEntries(
    outputs.map(({filename}) => {
      const path = resolvePath(dirs.rootDirectory, filename);
      const configuration =
        configuredOutputs.find(
          ([key]) => resolvePath(dirs.rootDirectory, key) === path,
        ) ??
        configuredOutputs
          .filter(
            ([key, value]) =>
              !Array.isArray(value) &&
              value.preset &&
              path.startsWith(resolvePath(dirs.rootDirectory, key) + '/'),
          )
          .sort(([left], [right]) => right.length - left.length)[0];
      const options = configuration?.[1];
      const sources = getCodegenPointers(
        codegenConfig.documents,
        options && !Array.isArray(options) ? options.documents : undefined,
      );
      return [filename, [...new Set(sources)]];
    }),
  );
}

function getCodegenPointers(...pointers: unknown[]): string[] {
  return pointers
    .flat()
    .flatMap((pointer) =>
      typeof pointer === 'string'
        ? [pointer]
        : pointer
          ? Object.keys(pointer)
          : [],
    );
}

function getWatchTargets(config: CodegenConfig, rootDirectory: string) {
  const pointers: unknown[] = [config.schema, config.documents];
  for (const output of Object.values(config.generates)) {
    if (!Array.isArray(output)) pointers.push(output.schema, output.documents);
  }
  return getCodegenPointers(...pointers)
    .filter((pointer) => !/^(?:https?:|type\s|schema\s)/.test(pointer))
    .map((path) =>
      path.startsWith('!')
        ? '!' + resolvePath(rootDirectory, path.slice(1))
        : resolvePath(rootDirectory, path),
    );
}

export async function generateDefaultConfig(
  {
    rootDirectory,
    appDirectory = resolvePath(rootDirectory, 'app'),
  }: ProjectDirs,
  forceSfapiVersion?: string,
): Promise<LoadCodegenConfigResult> {
  type HydrogenCodegen = typeof import('@shopify/hydrogen-codegen');
  const {getSchema, preset, pluckConfig} = await importLocal<HydrogenCodegen>(
    '@shopify/hydrogen-codegen',
    rootDirectory,
  ).catch(() => {
    throw new AbortError(
      'Could not load Hydrogen Codegen.',
      'Please make sure you have `@shopify/hydrogen-codegen` installed as a dev dependency.',
    );
  });

  type GraphQLConfigType = typeof import('graphql-config');
  const {loadConfig} = await importLocal<GraphQLConfigType>(
    'graphql-config',
    rootDirectory,
  ).catch(() => {
    throw new AbortError(
      'Could not load GraphQL Config.',
      'Please make sure you have `graphql-config` installed as a dev dependency.',
    );
  });

  const gqlConfig = await loadConfig({
    rootDir: rootDirectory,
    throwOnEmpty: false,
    throwOnMissing: false,
    legacy: false,
  }).catch(() => undefined);

  // Known project for SFAPI
  const sfapiSchema = getSchema('storefront');
  const sfapiProject = findGqlProject(sfapiSchema, gqlConfig);

  // Known project for SFAPI
  const caapiSchema = getSchema('customer-account', {throwIfMissing: false});
  const caapiProject = caapiSchema
    ? findGqlProject(caapiSchema, gqlConfig)
    : undefined;

  const defaultGlob = '*!(*.d).{ts,tsx,js,jsx}'; // No d.ts files
  const appDirRelative = relativePath(rootDirectory, appDirectory);
  const isKnownSchema = (schema: string) => {
    const baseSfapiSchema = basename(sfapiSchema);
    const baseCaapiSchema = caapiSchema && basename(caapiSchema);

    return Boolean(
      schema.endsWith(baseSfapiSchema) ||
      (baseCaapiSchema && schema.endsWith(baseCaapiSchema)),
    );
  };

  const otherCodegenProjects = Object.values(gqlConfig?.projects ?? {}).filter(
    (project) =>
      project.hasExtension('codegen') &&
      (typeof project.schema !== 'string' || !isKnownSchema(project.schema)),
  );

  // The Storefront API project is only recognized when `schema` is a string path
  // ending in `storefront.schema.json`. If it's an object-style pointer (e.g. a URL
  // with headers, to introspect a live endpoint), it can't be matched, and codegen
  // silently falls back to the bundled schema + a broad document glob. Warn instead
  // of failing silently so the ignored configuration is visible.
  if (!sfapiProject) {
    const objectSchemaProject = Object.values(gqlConfig?.projects ?? {}).find(
      (project) =>
        typeof project.schema === 'object' &&
        project.schema !== null &&
        !Array.isArray(project.schema),
    );

    if (objectSchemaProject) {
      renderWarning({
        headline: 'Could not match a Storefront API schema for codegen.',
        body:
          'A GraphQL project uses an object-style `schema` pointer, but Hydrogen codegen only recognizes the Storefront API project when `schema` is a string path ending in `storefront.schema.json`. ' +
          'Codegen is falling back to the schema bundled with your installed `@shopify/hydrogen` version and a broad document glob, so the custom schema pointer and its documents are ignored.',
      });
    }
  }

  return {
    filepath: 'virtual:codegen',
    config: {
      overwrite: true,
      pluckConfig: pluckConfig as any,
      generates: {
        // If the SFAPI project in GraphQL config has a codegen extension, use it.
        // Otherwise, always fallback to our default config for SFAPI.
        ...(getCodegenFromGraphQLConfig(sfapiProject) ?? {
          ['storefrontapi.generated.d.ts']: {
            preset,
            schema: sfapiSchema,
            documents: sfapiProject?.documents ?? [
              defaultGlob, // E.g. ./server.(t|j)s
              joinPath(appDirRelative, '**', defaultGlob), // E.g. app/routes/_index.(t|j)sx
            ],

            ...(!!forceSfapiVersion && {
              presetConfig: {importTypes: false},
              schema: {
                [`https://hydrogen-preview.myshopify.com/api/${
                  forceSfapiVersion.split(':')[0]
                }/graphql.json`]: {
                  headers: {
                    'content-type': 'application/json',
                    'X-Shopify-Storefront-Access-Token':
                      forceSfapiVersion.split(':')[1] ??
                      '3b580e70970c4528da70c98e097c2fa0',
                  },
                },
              },
              config: {
                defaultScalarType: 'string',
                scalars: {JSON: 'unknown'},
              },
            }),
          },
        }),

        // If the CAAPI project in GraphQL config has a codegen extension, use it.
        // Otherwise, check if the user provided a list of documents to scan for queries
        // before falling back to our default config for CAAPI.
        ...(getCodegenFromGraphQLConfig(caapiProject) ??
          (caapiProject?.documents
            ? {
                ['customer-accountapi.generated.d.ts']: {
                  preset,
                  schema: caapiSchema,
                  documents: caapiProject.documents,
                },
              }
            : {})),

        // Use other unknown codegen projects from the GraphQL config as they are.
        ...otherCodegenProjects.reduce(
          (acc, project) => ({...acc, ...getCodegenFromGraphQLConfig(project)}),
          {},
        ),
      },
    },
  };
}

/**
 * Merges the 'codegen' extension properties with the GraphQL project properties.
 * This avoids repeating `schema` and `documents` properties in the codegen config.
 */
function getCodegenFromGraphQLConfig(
  project: GraphQLProjectConfig | undefined,
) {
  if (!project?.extensions?.codegen?.generates) return;

  return Object.entries(
    project.extensions.codegen.generates as CodegenConfig['generates'][string],
  ).reduce(
    (acc, [key, value]) => {
      acc[key] = {...project, ...(Array.isArray(value) ? value[0] : value)};
      return acc;
    },
    {} as CodegenConfig['generates'],
  );
}

/**
 * Finds a project in the GraphQL config that matches a given schema string.
 * This is the only way to find the defined project for SFAPI and CAAPI, as
 * the project name is arbitrary and can be different in each app.
 */
function findGqlProject(schemaFilepath: string, gqlConfig?: GraphQLConfig) {
  if (!gqlConfig) return;

  const schemaFilename = basename(schemaFilepath);
  return Object.values(gqlConfig.projects || {}).find(
    (project) =>
      typeof project.schema === 'string' &&
      project.schema.endsWith(schemaFilename),
  ) as GraphQLProjectConfig | undefined;
}

/**
 * Adds prettier hook (Prettier is bundled in our CLI) to the projects that
 * uses the Hydrogen preset. This ensures that the generated files are formatted properly.
 */
async function addHooksToHydrogenOptions(
  codegenConfig: LoadCodegenConfigResult['config'],
  {rootDirectory}: ProjectDirs,
) {
  const name = Symbol.for('name');
  const hydrogenProjectsOptions = Object.values(codegenConfig.generates).filter(
    (value) => {
      const foundPreset = (Array.isArray(value) ? value[0] : value)?.preset;
      if (typeof foundPreset === 'object') {
        if (name in foundPreset) {
          return (
            // Preset from @shopify/hydrogen-codegen (e.g. SFAPI, CAAPI)
            foundPreset[name] === 'hydrogen' ||
            // Preset from @shopify/graphql-codegen (e.g. Admin API)
            foundPreset[name] === '@shopify/graphql-codegen'
          );
        }
      }
    },
  );

  // Add hooks to run Prettier before writing files
  for (const options of hydrogenProjectsOptions) {
    const hydrogenOptions = Array.isArray(options) ? options[0] : options;

    if (hydrogenOptions) {
      const formatConfig = await getCodeFormatOptions(rootDirectory);

      hydrogenOptions.hooks = {
        beforeOneFileWrite: (file: string, content: string) =>
          formatCode(content, formatConfig, file),
        ...hydrogenOptions.hooks,
      };
    }
  }
}
