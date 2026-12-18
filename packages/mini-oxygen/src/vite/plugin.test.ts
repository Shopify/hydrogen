import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach, describe, expect, it, vi} from 'vitest';

vi.mock('../worker/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker/index.js')>();

  return {
    ...actual,
    createMiniOxygen: vi.fn(() => ({
      ready: Promise.resolve({workerUrl: new URL('http://localhost:3000')}),
      dispatchFetch: vi.fn(async () => new Response('ok')),
      dispose: vi.fn(async () => {}),
    })),
  };
});

vi.mock('../common/find-port.js', () => ({
  findPort: vi.fn(async () => 9100),
}));

import {build, createBuilder, resolveConfig, type Plugin} from 'vite';
import {createMiniOxygen} from '../worker/index.js';
import {getOxygenCompatibilityDate} from '../common/compat.js';
import {oxygen, type OxygenPluginOptions} from './plugin.js';

const tempRoots: string[] = [];

function getOxygenPlugin(options?: OxygenPluginOptions) {
  return oxygen(options)[0] as Plugin<{
    registerPluginOptions(newOptions: {
      compatibilityDate?: string;
      env?: Record<string, string>;
      envPromise?: Promise<Record<string, string>>;
    }): void;
  }>;
}

function createRootWithBuildEntries() {
  const root = createRoot();
  writeFileSync(join(root, 'client.js'), 'console.log(1);');
  writeFileSync(
    join(root, 'server.js'),
    'export default {fetch: () => new Response()};',
  );

  return root;
}

function expectOxygenJsonInServerOutputOnly(root: string) {
  expect(
    JSON.parse(readFileSync(join(root, 'dist/server/oxygen.json'), 'utf8')),
  ).toEqual({version: 1, compatibility_date: getOxygenCompatibilityDate()});
  expect(existsSync(join(root, 'dist/client/oxygen.json'))).toBe(false);
}

function createRoot() {
  const root = mkdtempSync(join(tmpdir(), 'mini-oxygen-'));
  tempRoots.push(root);

  return root;
}

function runConfigHook(
  plugin: Plugin,
  config: Record<string, any>,
  env?: Record<string, any>,
) {
  if (typeof plugin.config !== 'function') {
    throw new Error('Expected oxygen plugin to expose a config hook.');
  }

  return (plugin.config as any)(config, {
    command: 'build',
    mode: 'production',
    isSsrBuild: false,
    isPreview: false,
    ...env,
  });
}

function runGenerateBundle(
  plugin: Plugin,
  environment: {consumer: 'client' | 'server'; root: string},
) {
  if (typeof plugin.generateBundle !== 'function') {
    throw new Error('Expected oxygen plugin to expose a generateBundle hook.');
  }

  const emitFile = vi.fn();
  plugin.generateBundle.call(
    {emitFile, environment: {config: environment}} as any,
    {} as any,
    {} as any,
    false,
  );

  return emitFile;
}

function runSsrBuildHooks(plugin: Plugin, root: string) {
  runConfigHook(plugin, {}, {isSsrBuild: true});

  return runGenerateBundle(plugin, {consumer: 'server', root});
}

function runConfigEnvironmentHook(plugin: Plugin, name: string) {
  if (typeof plugin.configEnvironment !== 'function') {
    throw new Error(
      'Expected oxygen plugin to expose a configEnvironment hook.',
    );
  }

  return (plugin.configEnvironment as any)(name);
}

async function runDevEnvironmentFetch(plugin: Plugin, root: string) {
  const envConfig = runConfigEnvironmentHook(plugin, 'ssr');
  const resolvedConfig = await resolveConfig(
    {root, configFile: false, logLevel: 'silent', plugins: [plugin]},
    'serve',
  );
  const environment = envConfig.dev.createEnvironment('ssr', resolvedConfig);
  const viteDevServer = {
    config: resolvedConfig,
    httpServer: null,
    environments: {ssr: environment},
    ws: {send: vi.fn()},
    ssrFixStacktrace: vi.fn(),
  };

  await environment.listen(viteDevServer as any);
  try {
    await environment.dispatchFetch(new Request('http://localhost:5173/'));
  } finally {
    await environment.close();
  }
}

async function runConfigurePreviewServerHook(
  plugin: Plugin,
  {
    root,
    clientOutDir = join(root, 'dist/client'),
    ssrOutDir,
  }: {
    root: string;
    clientOutDir?: string;
    ssrOutDir?: string;
  },
) {
  const hook =
    typeof plugin.configurePreviewServer === 'function'
      ? plugin.configurePreviewServer
      : plugin.configurePreviewServer?.handler;

  if (!hook) {
    throw new Error(
      'Expected oxygen plugin to expose a configurePreviewServer hook.',
    );
  }

  const previewServer = {
    config: {
      root,
      mode: 'development',
      envDir: root,
      build: {outDir: clientOutDir},
      environments: {
        client: {build: {outDir: clientOutDir}},
        ...(ssrOutDir ? {ssr: {build: {outDir: ssrOutDir}}} : {}),
      },
    },
    httpServer: {once: vi.fn()},
    middlewares: {use: vi.fn()},
  };

  const postHook = await (hook as any)(previewServer);
  postHook?.();

  return previewServer;
}

function getLastPreviewBindings() {
  const options = vi.mocked(createMiniOxygen).mock.calls.at(-1)?.[0] as any;

  return options?.workers?.[0]?.bindings;
}

describe('oxygen Vite plugin', () => {
  afterEach(() => {
    vi.mocked(createMiniOxygen).mockClear();
    delete process.env.MINI_OXYGEN_PROCESS_ENV;

    for (const root of tempRoots.splice(0)) {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('does not set a default build output directory', () => {
    const plugin = getOxygenPlugin();

    expect(runConfigHook(plugin, {})).not.toHaveProperty('build');
  });

  it('does not override a user-provided build output directory', () => {
    const plugin = getOxygenPlugin();

    expect(
      runConfigHook(plugin, {build: {outDir: 'custom-dist'}}),
    ).not.toHaveProperty('build.outDir');
  });

  it('does not add worker conditions to the top-level client resolver', () => {
    const plugin = getOxygenPlugin();

    expect(runConfigHook(plugin, {})).not.toHaveProperty('resolve.conditions');
  });

  it('adds worker conditions to SSR resolution only', () => {
    const plugin = getOxygenPlugin();

    const config = runConfigHook(plugin, {});
    expect(config).toHaveProperty('ssr.resolve.conditions');
    expect(config.ssr.resolve.conditions).toContain('worker');
    expect(config.ssr.resolve.conditions).toContain('workerd');

    expect(runConfigEnvironmentHook(plugin, 'client')).toBeUndefined();

    const ssrEnvironmentConfig = runConfigEnvironmentHook(plugin, 'ssr');
    expect(ssrEnvironmentConfig).toHaveProperty('resolve.conditions');
    expect(ssrEnvironmentConfig.resolve.conditions).toContain('worker');
    expect(ssrEnvironmentConfig.resolve.conditions).toContain('workerd');
  });

  it.each([true, false])(
    'propagates user tsconfigPaths %s to the SSR environment',
    (tsconfigPaths) => {
      const plugin = getOxygenPlugin();

      runConfigHook(plugin, {resolve: {tsconfigPaths}});

      const ssrConfig = runConfigEnvironmentHook(plugin, 'ssr');
      expect(ssrConfig).toMatchObject({
        resolve: {tsconfigPaths},
      });
    },
  );

  it('does not force tsconfigPaths when user has not set it', () => {
    const plugin = getOxygenPlugin();

    runConfigHook(plugin, {});

    const ssrConfig = runConfigEnvironmentHook(plugin, 'ssr');
    expect(ssrConfig.resolve).not.toHaveProperty('tsconfigPaths');
  });

  it.each([
    'virtual:oxygen-framework-entry',
    '@shopify/oxygen-framework/worker',
  ])('uses configured entry "%s" for SSR build defaults', (entry) => {
    const plugin = getOxygenPlugin({entry});

    expect(
      runConfigHook(plugin, {build: {ssr: true}}, {isSsrBuild: true}),
    ).toHaveProperty('build.ssr', entry);
  });

  it('does not emit oxygen.json during client builds', () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();

    runConfigHook(plugin, {}, {isSsrBuild: false});
    const emitFile = runGenerateBundle(plugin, {consumer: 'client', root});

    expect(emitFile).not.toHaveBeenCalled();
  });

  it('emits oxygen.json with the Workers runtime compatibility date during SSR builds', () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();

    const emitFile = runSsrBuildHooks(plugin, root);

    expect(emitFile).toHaveBeenCalledWith({
      type: 'asset',
      fileName: 'oxygen.json',
      source: JSON.stringify(
        {version: 1, compatibility_date: getOxygenCompatibilityDate()},
        null,
        2,
      ),
    });
  });

  it('writes oxygen.json to the server output when every environment shares one build config', async () => {
    const root = createRootWithBuildEntries();

    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [oxygen()],
      builder: {sharedConfigBuild: true, sharedPlugins: true},
      environments: {
        client: {
          build: {
            outDir: 'dist/client',
            rollupOptions: {input: join(root, 'client.js')},
          },
        },
        ssr: {
          build: {
            outDir: 'dist/server',
            rollupOptions: {input: join(root, 'server.js')},
          },
        },
      },
    });
    await builder.buildApp();

    expectOxygenJsonInServerOutputOnly(root);
  });

  it('writes oxygen.json to the server output in two-pass builds', async () => {
    const root = createRootWithBuildEntries();
    const sharedConfig = {
      root,
      configFile: false as const,
      logLevel: 'silent' as const,
      plugins: [oxygen()],
    };

    await build({
      ...sharedConfig,
      build: {
        outDir: 'dist/client',
        rollupOptions: {input: join(root, 'client.js')},
      },
    });
    await build({
      ...sharedConfig,
      build: {outDir: 'dist/server', ssr: join(root, 'server.js')},
    });

    expectOxygenJsonInServerOutputOnly(root);
  });

  it('rejects impossible calendar dates passed via compatibilityDate option', () => {
    expect(() => getOxygenPlugin({compatibilityDate: '2026-02-31'})).toThrow(
      /Invalid compatibility date/,
    );
    expect(() => getOxygenPlugin({compatibilityDate: ''})).toThrow(
      /Invalid compatibility date/,
    );
  });

  it('uses explicit compatibilityDate plugin option before the runtime date', () => {
    const plugin = getOxygenPlugin({compatibilityDate: '2026-04-01'});
    const root = createRoot();

    const emitFile = runSsrBuildHooks(plugin, root);

    expect(emitFile).toHaveBeenCalledWith({
      type: 'asset',
      fileName: 'oxygen.json',
      source: JSON.stringify(
        {version: 1, compatibility_date: '2026-04-01'},
        null,
        2,
      ),
    });
  });

  it('prefers registered compatibilityDate over plugin option in oxygen.json', () => {
    const plugin = getOxygenPlugin({compatibilityDate: '2026-04-01'});
    const root = createRoot();

    runConfigHook(plugin, {}, {isSsrBuild: true});
    plugin.api?.registerPluginOptions({compatibilityDate: '2025-04-01'});
    const emitFile = runGenerateBundle(plugin, {consumer: 'server', root});

    expect(emitFile).toHaveBeenCalledWith({
      type: 'asset',
      fileName: 'oxygen.json',
      source: JSON.stringify(
        {version: 1, compatibility_date: '2025-04-01'},
        null,
        2,
      ),
    });
  });

  it('forwards plugin compatibilityDate to vite preview and lets registered options override it', async () => {
    const root = createRoot();
    const clientOutDir = join(root, 'dist/client');
    const workerFile = join(root, 'dist/server/index.js');

    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(join(root, 'dist/server'), {recursive: true});
    writeFileSync(workerFile, 'export default {fetch() {}};');

    const plugin = getOxygenPlugin({compatibilityDate: '2026-04-01'});
    await runConfigurePreviewServerHook(plugin, {root, clientOutDir});

    expect(createMiniOxygen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workers: [
          expect.objectContaining({
            compatibilityDate: '2026-04-01',
          }),
        ],
      }),
    );

    plugin.api?.registerPluginOptions({compatibilityDate: '2025-04-01'});
    await runConfigurePreviewServerHook(plugin, {root, clientOutDir});

    expect(createMiniOxygen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workers: [
          expect.objectContaining({
            compatibilityDate: '2025-04-01',
          }),
        ],
      }),
    );
  });

  it('forwards plugin compatibilityDate to vite dev and lets registered options override it', async () => {
    const root = createRoot();

    const plugin = getOxygenPlugin({compatibilityDate: '2026-04-01'});
    await runDevEnvironmentFetch(plugin, root);

    expect(createMiniOxygen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workers: expect.arrayContaining([
          expect.objectContaining({
            name: 'vite-env',
            compatibilityDate: '2026-04-01',
          }),
        ]),
      }),
    );

    const overriddenPlugin = getOxygenPlugin({compatibilityDate: '2026-04-01'});
    overriddenPlugin.api?.registerPluginOptions({
      compatibilityDate: '2025-04-01',
    });
    await runDevEnvironmentFetch(overriddenPlugin, root);

    expect(createMiniOxygen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workers: expect.arrayContaining([
          expect.objectContaining({
            name: 'vite-env',
            compatibilityDate: '2025-04-01',
          }),
        ]),
      }),
    );
  });

  it('uses explicit compatibility dates before the runtime date', () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();

    runConfigHook(plugin, {}, {isSsrBuild: true});
    plugin.api?.registerPluginOptions({compatibilityDate: '2025-04-01'});
    const emitFile = runGenerateBundle(plugin, {consumer: 'server', root});

    expect(emitFile).toHaveBeenCalledWith({
      type: 'asset',
      fileName: 'oxygen.json',
      source: JSON.stringify(
        {version: 1, compatibility_date: '2025-04-01'},
        null,
        2,
      ),
    });
  });

  it('uses the server directory next to the Vite client output for preview', async () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();
    const clientOutDir = join(root, 'build/client');
    const workerFile = join(root, 'build/server/index.js');

    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(join(root, 'build/server'), {recursive: true});
    writeFileSync(workerFile, 'export default {fetch() {}};');

    const previewServer = await runConfigurePreviewServerHook(plugin, {
      root,
      clientOutDir,
    });

    expect(createMiniOxygen).toHaveBeenCalledWith(
      expect.objectContaining({
        assets: expect.objectContaining({directory: clientOutDir}),
        workers: [
          expect.objectContaining({
            modulesRoot: join(root, 'build/server'),
            modules: [
              expect.objectContaining({
                path: workerFile,
                contents: 'export default {fetch() {}};',
              }),
            ],
          }),
        ],
      }),
    );
    expect(previewServer.middlewares.use).toHaveBeenCalledOnce();
  });

  it('uses the configured preview entry', async () => {
    const plugin = getOxygenPlugin({previewEntry: 'custom/worker.mjs'});
    const root = createRoot();
    const clientOutDir = join(root, 'dist/client');
    const workerFile = join(root, 'custom/worker.mjs');

    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(join(root, 'custom'), {recursive: true});
    writeFileSync(workerFile, 'export default {fetch() {}};');

    await runConfigurePreviewServerHook(plugin, {root, clientOutDir});

    expect(createMiniOxygen).toHaveBeenCalledWith(
      expect.objectContaining({
        workers: [
          expect.objectContaining({
            modulesRoot: join(root, 'custom'),
            modules: [expect.objectContaining({path: workerFile})],
          }),
        ],
      }),
    );
  });

  it('falls back to the default dist server entry for preview', async () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();
    const clientOutDir = join(root, 'custom/client');
    const workerFile = join(root, 'dist/server/index.mjs');

    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(join(root, 'dist/server'), {recursive: true});
    writeFileSync(workerFile, 'export default {fetch() {}};');

    await runConfigurePreviewServerHook(plugin, {root, clientOutDir});

    expect(createMiniOxygen).toHaveBeenCalledWith(
      expect.objectContaining({
        workers: [
          expect.objectContaining({
            modulesRoot: join(root, 'dist/server'),
            modules: [expect.objectContaining({path: workerFile})],
          }),
        ],
      }),
    );
  });

  it('uses environments.ssr.build.outDir for preview when distinct from client output', async () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();
    const clientOutDir = join(root, 'dist/client');
    const ssrOutDir = join(root, 'dist/worker');
    const workerFile = join(ssrOutDir, 'index.js');

    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(ssrOutDir, {recursive: true});
    writeFileSync(workerFile, 'export default {fetch() {}};');

    await runConfigurePreviewServerHook(plugin, {root, clientOutDir, ssrOutDir});

    expect(createMiniOxygen).toHaveBeenCalledWith(
      expect.objectContaining({
        workers: [
          expect.objectContaining({
            modulesRoot: ssrOutDir,
            modules: [expect.objectContaining({path: workerFile})],
          }),
        ],
      }),
    );
  });

  it('ignores environments.ssr.build.outDir when it inherits the client output directory', async () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();
    const clientOutDir = join(root, 'dist/client');
    const serverOutDir = join(root, 'dist/server');
    const clientEntry = join(clientOutDir, 'index.js');
    const workerFile = join(serverOutDir, 'index.js');

    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(serverOutDir, {recursive: true});
    writeFileSync(clientEntry, 'console.log("browser bundle");');
    writeFileSync(workerFile, 'export default {fetch() {}};');

    await runConfigurePreviewServerHook(plugin, {
      root,
      clientOutDir,
      ssrOutDir: `${clientOutDir}/`,
    });

    expect(createMiniOxygen).toHaveBeenCalledWith(
      expect.objectContaining({
        assets: expect.objectContaining({directory: clientOutDir}),
        workers: [
          expect.objectContaining({
            modulesRoot: serverOutDir,
            modules: [expect.objectContaining({path: workerFile})],
          }),
        ],
      }),
    );
  });

  it('loads local Vite env as preview bindings when no env is configured', async () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();
    const clientOutDir = join(root, 'dist/client');
    const workerFile = join(root, 'dist/server/index.js');

    writeFileSync(join(root, '.env'), 'MINI_OXYGEN_LOCAL_ENV=local\n');
    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(join(root, 'dist/server'), {recursive: true});
    writeFileSync(workerFile, 'export default {fetch() {}};');

    await runConfigurePreviewServerHook(plugin, {root, clientOutDir});

    expect(getLastPreviewBindings()).toHaveProperty(
      'MINI_OXYGEN_LOCAL_ENV',
      'local',
    );
  });

  it('does not load Vite env when CLI envPromise is registered', async () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();
    const clientOutDir = join(root, 'dist/client');
    const workerFile = join(root, 'dist/server/index.js');

    process.env.MINI_OXYGEN_PROCESS_ENV = 'process';
    writeFileSync(join(root, '.env'), 'MINI_OXYGEN_LOCAL_ENV=local\n');
    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(join(root, 'dist/server'), {recursive: true});
    writeFileSync(workerFile, 'export default {fetch() {}};');
    plugin.api?.registerPluginOptions({
      envPromise: Promise.resolve({MINI_OXYGEN_CLI_ENV: 'cli'}),
    });

    await runConfigurePreviewServerHook(plugin, {root, clientOutDir});

    expect(getLastPreviewBindings()).toHaveProperty(
      'MINI_OXYGEN_CLI_ENV',
      'cli',
    );
    expect(getLastPreviewBindings()).not.toHaveProperty(
      'MINI_OXYGEN_LOCAL_ENV',
    );
    expect(getLastPreviewBindings()).not.toHaveProperty(
      'MINI_OXYGEN_PROCESS_ENV',
    );
  });

  it('does not load local Vite env when plugin env is configured', async () => {
    const plugin = getOxygenPlugin({
      env: {MINI_OXYGEN_PLUGIN_ENV: 'plugin'},
    });
    const root = createRoot();
    const clientOutDir = join(root, 'dist/client');
    const workerFile = join(root, 'dist/server/index.js');

    writeFileSync(join(root, '.env'), 'MINI_OXYGEN_LOCAL_ENV=local\n');
    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(join(root, 'dist/server'), {recursive: true});
    writeFileSync(workerFile, 'export default {fetch() {}};');

    await runConfigurePreviewServerHook(plugin, {root, clientOutDir});

    expect(getLastPreviewBindings()).toHaveProperty(
      'MINI_OXYGEN_PLUGIN_ENV',
      'plugin',
    );
    expect(getLastPreviewBindings()).not.toHaveProperty(
      'MINI_OXYGEN_LOCAL_ENV',
    );
  });

  it('does not load local Vite env when CLI env is registered', async () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();
    const clientOutDir = join(root, 'dist/client');
    const workerFile = join(root, 'dist/server/index.js');

    writeFileSync(join(root, '.env'), 'MINI_OXYGEN_LOCAL_ENV=local\n');
    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(join(root, 'dist/server'), {recursive: true});
    writeFileSync(workerFile, 'export default {fetch() {}};');
    plugin.api?.registerPluginOptions({
      env: {MINI_OXYGEN_CLI_ENV: 'cli'},
    });

    await runConfigurePreviewServerHook(plugin, {root, clientOutDir});

    expect(getLastPreviewBindings()).toHaveProperty(
      'MINI_OXYGEN_CLI_ENV',
      'cli',
    );
    expect(getLastPreviewBindings()).not.toHaveProperty(
      'MINI_OXYGEN_LOCAL_ENV',
    );
  });

  it('loads local Vite env when registered options do not include env', async () => {
    const plugin = getOxygenPlugin();
    const root = createRoot();
    const clientOutDir = join(root, 'dist/client');
    const workerFile = join(root, 'dist/server/index.js');

    writeFileSync(join(root, '.env'), 'MINI_OXYGEN_LOCAL_ENV=local\n');
    mkdirSync(clientOutDir, {recursive: true});
    mkdirSync(join(root, 'dist/server'), {recursive: true});
    writeFileSync(workerFile, 'export default {fetch() {}};');
    plugin.api?.registerPluginOptions({compatibilityDate: '2026-04-01'});

    await runConfigurePreviewServerHook(plugin, {root, clientOutDir});

    expect(getLastPreviewBindings()).toHaveProperty(
      'MINI_OXYGEN_LOCAL_ENV',
      'local',
    );
  });
});
