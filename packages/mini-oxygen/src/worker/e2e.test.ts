import path from 'node:path';
import {tmpdir} from 'node:os';
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  realpath,
  rm as remove,
} from 'node:fs/promises';
import getPort from 'get-port';
import {it, vi, describe, expect} from 'vitest';
import {transformWithEsbuild} from 'vite';
import {buildAssetsUrl} from './assets.js';
import {
  createMiniOxygen,
  Request as MiniOxygenRequest,
  type MiniOxygenOptions,
} from './index.js';
import {findPort} from '../common/find-port.js';

describe('MiniOxygen Worker Runtime', () => {
  it('receives HTML from test worker', async () => {
    await withFixtures(
      async ({writeHandler}) => {
        await writeHandler(() => {
          return new Response('<html><body>Hello, world</body></html>', {
            headers: {'content-type': 'text/html'},
          });
        });
      },
      async ({fetch}) => {
        const response = await fetch('/');

        expect(response.headers.get('content-type')).toEqual('text/html');
        await expect(response.text()).resolves.toEqual(
          '<html><body>Hello, world</body></html>',
        );
      },
    );
  });

  it('reloads script', async () => {
    await withFixtures(
      async ({writeHandler}) => {
        await writeHandler((req, env) => new Response('foo'));
      },
      async ({fetch, writeHandler, reloadMiniOxygen}) => {
        let response = await fetch('/');
        await expect(response.text()).resolves.toEqual('foo');

        await writeHandler((req, env) => new Response('bar'));
        await reloadMiniOxygen();

        response = await fetch('/');
        await expect(response.text()).resolves.toEqual('bar');
      },
    );
  });

  it('reloads environment variables', async () => {
    await withFixtures(
      async ({writeHandler}) => {
        await writeHandler((req, env) => new Response(env.TEST));
        return {bindings: {TEST: 'foo'}};
      },
      async ({fetch, reloadMiniOxygen}) => {
        let response = await fetch('/');
        await expect(response.text()).resolves.toEqual('foo');

        await reloadMiniOxygen({bindings: {TEST: 'bar'}});

        response = await fetch('/');
        await expect(response.text()).resolves.toEqual('bar');
      },
    );
  });

  it('serves a static asset via proxy', async () => {
    await withFixtures(
      async ({writeHandler, writeAsset}) => {
        await writeAsset(
          'star.svg',
          '<svg><polygon points="100,10 40,198 190,78 10,78 160,198" style="fill:gold;"/></svg>',
        );

        await writeHandler(() => new Response('ok'));
      },
      async ({fetch, fetchAsset}) => {
        // Check asset server:
        const asset = await (await fetchAsset('/star.svg')).text();
        expect(asset).toEqual(
          '<svg><polygon points="100,10 40,198 190,78 10,78 160,198" style="fill:gold;"/></svg>',
        );

        // Check asset proxy:
        const response = await fetch('/star.svg');
        const result = await response.text();

        expect(response.headers.get('content-type')).toEqual('image/svg+xml');
        expect(result).toEqual(asset);
      },
    );
  });

  it('adds Oxygen request headers', async () => {
    await withFixtures(
      async ({writeHandler}) => {
        await writeHandler(
          (req) =>
            new Response(
              JSON.stringify(Object.fromEntries(req.headers.entries())),
              {headers: {'content-type': 'application/json'}},
            ),
        );
      },
      async ({fetch}) => {
        const response = await fetch('/');

        await expect(response.json()).resolves.toMatchObject({
          'request-id': expect.stringMatching(/^[a-z0-9-]{36}$/),
          'oxygen-buyer-ip': '127.0.0.1',
          // eslint-disable-next-line @typescript-eslint/naming-convention
          traceparent: expect.stringMatching(
            /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
          ),
        });
      },
    );
  });

  it('applies sourcemaps to error stack traces', async () => {
    await withFixtures(
      async ({writeHandler}) => {
        await writeHandler(
          () => {
            function doStuff() {
              throw new Error('test');
            }

            try {
              doStuff();
            } catch (error) {
              console.error(error);
              throw error;
            }

            return new Response('ok');
          },
          {sourcemap: true},
        );
      },
      async ({fetch, reloadMiniOxygen, miniOxygenOptions}) => {
        const spy = vi.spyOn(console, 'error').mockImplementation((error) => {
          // Hide logs
          // console.debug(error.stack);
        });

        const response = await fetch('/');

        expect(response.status).toEqual(500);
        await expect(response.text()).resolves.toSatisfy((result) =>
          (result as string).startsWith('Error: test'),
        );

        // console.error from workerd is asynchronous
        await vi.waitFor(
          () => expect(spy.mock.calls.length).toBeGreaterThan(1), // At least 2 calls
        );

        // Note: Logs come in random order due to the fact that
        // workerd logs are ingested using the Inspector protocol,
        // which is based on WebSockets. We can't guarantee the order
        // until we start using stdio for logging.

        // console.error with stack:
        await vi.waitFor(() =>
          expect(spy, 'Logged with sourcemaps').toHaveBeenCalledWith(
            expect.objectContaining({
              stack: expect.stringMatching(
                // Shows `doStuff` and the offending line by mapping
                // the minified code with sourcemaps:
                /Error: test\nthrow new Error\("test"\);\n.*at doStuff \(/s,
              ),
            }),
          ),
        );

        // Thrown error is also logged
        expect(spy).toHaveBeenCalledWith(new Error('test'));

        spy.mockClear();

        // -- Test without sourcemaps:

        await remove(miniOxygenOptions.sourceMapPath!, {force: true});
        await reloadMiniOxygen();

        await fetch('/');
        await vi.waitFor(
          () => expect(spy.mock.calls.length).toBeGreaterThan(1), // At least 2 calls
        );

        // console.error with stack:
        await vi.waitFor(() =>
          expect(spy, 'Logged without sourcemaps').toHaveBeenCalledWith(
            expect.objectContaining({
              stack: expect.stringMatching(
                // Doesn't show `doStuff` because it's minified
                /Error: test\n\s+at \w .*at Object\.fetch/s,
              ),
            }),
          ),
        );

        // Thrown error is also logged
        expect(spy).toHaveBeenCalledWith(new Error('test'));

        spy.mockRestore();
      },
    );
  });

  it('applies sourcemaps to error stack traces and Error.cause in debug mode', async () => {
    await withFixtures(
      async ({writeHandler}) => {
        await writeHandler(
          () => {
            function innerFail() {
              throw new Error('inner debug cause');
            }

            function outerFail() {
              try {
                innerFail();
              } catch (cause) {
                throw new Error('outer debug test', {cause});
              }
            }

            try {
              outerFail();
            } catch (error) {
              console.error(error);
              throw error;
            }

            return new Response('ok');
          },
          {sourcemap: true},
        );
      },
      async ({fetch, reloadMiniOxygen, miniOxygenOptions}) => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          const response = await fetch('/');
          expect(response.status).toEqual(500);

          await vi.waitFor(() => {
            expect(spy, 'Logged with sourcemaps in debug mode').toHaveBeenCalledWith(
              expect.objectContaining({
                message: 'outer debug test',
                stack: expect.stringMatching(
                  /Error: outer debug test\nthrow new Error\("outer debug test", \{ cause \}\);\n.*at outerFail \(/s,
                ),
                cause: expect.stringMatching(
                  /Error: inner debug cause\nthrow new Error\("inner debug cause"\);\n.*at innerFail \(/s,
                ),
              }),
            );
            expect(spy).toHaveBeenCalledWith(
              expect.objectContaining({
                message: expect.stringContaining('Uncaught Error: outer debug test'),
              }),
            );
          });

          spy.mockClear();

          await remove(miniOxygenOptions.sourceMapPath!, {force: true});
          await reloadMiniOxygen();

          const unmappedResponse = await fetch('/');
          expect(unmappedResponse.status).toEqual(500);

          await vi.waitFor(() => {
            expect(spy, 'Logged without sourcemaps in debug mode').toHaveBeenCalledWith(
              expect.objectContaining({
                message: 'outer debug test',
                stack: expect.stringMatching(
                  /Error: outer debug test\n\s+at \w .*at Object\.fetch/s,
                ),
                cause: expect.stringContaining('Error: inner debug cause'),
              }),
            );
          });
        } finally {
          spy.mockRestore();
        }
      },
      {debug: true},
    );
  });

  it('handles logged errors with non-string stack properties in debug mode', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      await withFixtures(
        async ({writeHandler}) => {
          await writeHandler(
            () => {
              const error = new Error('custom non-string stack');
              (error as unknown as {stack: unknown}).stack = 42;
              console.error(error);
              return new Response('ok');
            },
            {sourcemap: true},
          );
        },
        async ({fetch}) => {
          const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

          try {
            const response = await fetch('/');
            expect(response.status).toEqual(200);
            await expect(response.text()).resolves.toEqual('ok');

            await vi.waitFor(() => {
              expect(spy).toHaveBeenCalledWith(
                expect.objectContaining({
                  message: 'custom non-string stack',
                  stack: '42',
                }),
              );
            });

            expect(unhandledRejections).toEqual([]);
          } finally {
            spy.mockRestore();
          }
        },
        {debug: true},
      );
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('applies sourcemaps to caught console.error(new Error(...)) logs', async () => {
    await withFixtures(
      async ({writeHandler}) => {
        await writeHandler(
          () => {
            function doStuff() {
              throw new Error('caught test');
            }

            try {
              doStuff();
            } catch (error) {
              console.error(error);
            }

            return new Response('ok');
          },
          {sourcemap: true},
        );
      },
      async ({fetch, reloadMiniOxygen, miniOxygenOptions}) => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          const response = await fetch('/');
          expect(response.status).toEqual(200);
          await expect(response.text()).resolves.toEqual('ok');

          await vi.waitFor(() =>
            expect(spy, 'Caught console.error logged with sourcemaps').toHaveBeenCalledWith(
              expect.objectContaining({
                stack: expect.stringMatching(
                  /Error: caught test\nthrow new Error\("caught test"\);\n.*at doStuff \(/s,
                ),
              }),
            ),
          );
          expect(spy).toHaveBeenCalledTimes(1);

          spy.mockClear();

          await remove(miniOxygenOptions.sourceMapPath!, {force: true});
          await reloadMiniOxygen();

          const unmappedResponse = await fetch('/');
          expect(unmappedResponse.status).toEqual(200);

          await vi.waitFor(() =>
            expect(spy, 'Caught console.error logged without sourcemaps').toHaveBeenCalledWith(
              expect.objectContaining({
                stack: expect.stringMatching(
                  /Error: caught test\n\s+at \w .*at Object\.fetch/s,
                ),
              }),
            ),
          );
          expect(spy).toHaveBeenCalledTimes(1);
        } finally {
          spy.mockRestore();
        }
      },
    );
  });

  it('does not apply the primary worker sourcemap to errors logged by a secondary worker', async () => {
    const tmpDir = await mkdtemp(path.join(await realpath(tmpdir()), path.sep));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const primaryRelativePath = path.join('dist', 'worker', 'index.js');
      const secondaryRelativePath = path.join('dist', 'secondary', 'index.js');
      const primaryAbsolutePath = path.join(tmpDir, primaryRelativePath);
      const secondaryAbsolutePath = path.join(tmpDir, secondaryRelativePath);

      await mkdir(path.dirname(primaryAbsolutePath), {recursive: true});
      await mkdir(path.dirname(secondaryAbsolutePath), {recursive: true});

      const primaryBuilt = await transformWithEsbuild(
        `export default {
          async fetch(request, env) {
            function primaryOnlyHelper() {
              throw new Error('primary failure');
            }
            if (new URL(request.url).pathname === '/primary') {
              try {
                primaryOnlyHelper();
              } catch (error) {
                console.error(error);
              }
              return new Response('primary-ok');
            }
            return env.SECONDARY.fetch(request);
          }
        }`,
        primaryRelativePath,
        {minify: true, sourcemap: true},
      );

      const secondaryBuilt = await transformWithEsbuild(
        `export default {
          fetch() {
            function secondaryBoom() {
              throw new Error('secondary failure');
            }
            try {
              secondaryBoom();
            } catch (error) {
              console.error(error);
            }
            return new Response('secondary-ok');
          }
        }`,
        secondaryRelativePath,
        {minify: true, sourcemap: false},
      );

      await writeFile(primaryAbsolutePath, primaryBuilt.code, 'utf-8');
      await writeFile(
        primaryAbsolutePath + '.map',
        JSON.stringify(primaryBuilt.map),
        'utf-8',
      );
      await writeFile(secondaryAbsolutePath, secondaryBuilt.code, 'utf-8');

      const miniOxygen = createMiniOxygen({
        debug: false,
        requestHook: null,
        workers: [
          {
            name: 'primary',
            modulesRoot: path.dirname(primaryAbsolutePath),
            modules: [
              {
                type: 'ESModule',
                path: primaryAbsolutePath,
                contents: primaryBuilt.code,
              },
            ],
            serviceBindings: {
              SECONDARY: 'secondary',
            },
          },
          {
            name: 'secondary',
            modulesRoot: path.dirname(secondaryAbsolutePath),
            modules: [
              {
                type: 'ESModule',
                path: secondaryAbsolutePath,
                contents: secondaryBuilt.code,
              },
            ],
          },
        ],
      });

      try {
        const {workerUrl} = await miniOxygen.ready;

        const secondaryResponse = await fetch(workerUrl.origin + '/secondary');
        expect(secondaryResponse.status).toBe(200);

        await vi.waitFor(() => {
          expect(spy).toHaveBeenCalledTimes(1);
        });
        const secondaryLogged = spy.mock.calls[0]?.[0] as Error;
        expect(secondaryLogged).toBeInstanceOf(Error);
        expect(secondaryLogged.stack).toContain(secondaryAbsolutePath);
        expect(secondaryLogged.stack).not.toContain('primaryOnlyHelper');
        expect(secondaryLogged.stack).not.toContain(primaryRelativePath);

        spy.mockClear();

        const primaryResponse = await fetch(workerUrl.origin + '/primary');
        expect(primaryResponse.status).toBe(200);

        await vi.waitFor(() =>
          expect(spy).toHaveBeenCalledWith(
            expect.objectContaining({
              stack: expect.stringMatching(
                /Error: primary failure\nthrow new Error\('primary failure'\);\n.*at primaryOnlyHelper \(/s,
              ),
            }),
          ),
        );
      } finally {
        await miniOxygen.dispose();
      }
    } finally {
      spy.mockRestore();
      await remove(tmpDir, {force: true, recursive: true});
    }
  });

  it('forwards secondary worker errors without applying the primary worker sourcemap in debug mode', async () => {
    const tmpDir = await mkdtemp(path.join(await realpath(tmpdir()), path.sep));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const primaryRelativePath = path.join('dist', 'worker', 'index.js');
      const secondaryRelativePath = path.join('dist', 'secondary', 'index.js');
      const primaryAbsolutePath = path.join(tmpDir, primaryRelativePath);
      const secondaryAbsolutePath = path.join(tmpDir, secondaryRelativePath);

      await mkdir(path.dirname(primaryAbsolutePath), {recursive: true});
      await mkdir(path.dirname(secondaryAbsolutePath), {recursive: true});

      const primaryBuilt = await transformWithEsbuild(
        `export default {
          async fetch(request, env) {
            function primaryOnlyHelper() {
              throw new Error('primary debug failure');
            }
            if (new URL(request.url).pathname === '/primary') {
              try {
                primaryOnlyHelper();
              } catch (error) {
                console.error(error);
              }
              return new Response('primary-ok');
            }
            return env.SECONDARY.fetch(request);
          }
        }`,
        primaryRelativePath,
        {minify: true, sourcemap: true},
      );

      const secondaryBuilt = await transformWithEsbuild(
        `export default {
          fetch() {
            function secondaryBoom() {
              throw new Error('secondary debug failure');
            }
            try {
              secondaryBoom();
            } catch (error) {
              console.error(error);
            }
            return new Response('secondary-ok');
          }
        }`,
        secondaryRelativePath,
        {minify: true, sourcemap: false},
      );

      await writeFile(primaryAbsolutePath, primaryBuilt.code, 'utf-8');
      await writeFile(
        primaryAbsolutePath + '.map',
        JSON.stringify(primaryBuilt.map),
        'utf-8',
      );
      await writeFile(secondaryAbsolutePath, secondaryBuilt.code, 'utf-8');

      const miniOxygen = createMiniOxygen({
        debug: true,
        inspectorPort: await getPort({host: '127.0.0.1'}),
        requestHook: null,
        workers: [
          {
            name: 'primary',
            modulesRoot: path.dirname(primaryAbsolutePath),
            modules: [
              {
                type: 'ESModule',
                path: primaryAbsolutePath,
                contents: primaryBuilt.code,
              },
            ],
            serviceBindings: {
              SECONDARY: 'secondary',
            },
          },
          {
            name: 'secondary',
            modulesRoot: path.dirname(secondaryAbsolutePath),
            modules: [
              {
                type: 'ESModule',
                path: secondaryAbsolutePath,
                contents: secondaryBuilt.code,
              },
            ],
          },
        ],
      });

      try {
        const {workerUrl} = await miniOxygen.ready;

        const secondaryResponse = await fetch(workerUrl.origin + '/secondary');
        expect(secondaryResponse.status).toBe(200);

        await vi.waitFor(() => {
          expect(spy).toHaveBeenCalledTimes(1);
        });
        const secondaryLogged = spy.mock.calls[0]?.[0] as Error;
        expect(secondaryLogged).toBeInstanceOf(Error);
        expect(secondaryLogged.message).toBe('secondary debug failure');
        expect(secondaryLogged.stack).toContain(secondaryAbsolutePath);
        expect(secondaryLogged.stack).not.toContain('primaryOnlyHelper');
        expect(secondaryLogged.stack).not.toContain(primaryRelativePath);

        spy.mockClear();

        const primaryResponse = await fetch(workerUrl.origin + '/primary');
        expect(primaryResponse.status).toBe(200);

        await vi.waitFor(() =>
          expect(spy).toHaveBeenCalledWith(
            expect.objectContaining({
              stack: expect.stringMatching(
                /Error: primary debug failure\nthrow new Error\('primary debug failure'\);\n.*at primaryOnlyHelper \(/s,
              ),
            }),
          ),
        );
      } finally {
        await miniOxygen.dispose();
      }
    } finally {
      spy.mockRestore();
      await remove(tmpDir, {force: true, recursive: true});
    }
  });

  it('runs workers whose compatibility date the runtime does not support yet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await withFixtures(
        async ({writeHandler}) => {
          await writeHandler(() => new Response('ok'));
          return {compatibilityDate: '9999-12-31'};
        },
        async ({fetch, reloadMiniOxygen}) => {
          let response = await fetch('/');
          await expect(response.text()).resolves.toEqual('ok');

          await reloadMiniOxygen();
          response = await fetch('/');
          await expect(response.text()).resolves.toEqual('ok');

          const warnings = warn.mock.calls.filter(([message]) =>
            String(message).includes('9999-12-31'),
          );
          expect(warnings).toHaveLength(1);
          expect(warnings[0]?.[0]).toMatch(
            /compatibility date 9999-12-31 isn't supported by the local Workers runtime yet\. Running locally with \d{4}-\d{2}-\d{2} instead\./,
          );
        },
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('preserves Sec-Fetch-Mode and omits it when absent through dispatchFetch', async () => {
    const miniOxygen = createMiniOxygen({
      requestHook: null,
      workers: [
        {
          name: 'test',
          modules: true,
          script: `
            export default {
              fetch(request) {
                return Response.json({
                  secFetchMode: request.headers.get('sec-fetch-mode'),
                  hasSecFetchMode: request.headers.has('sec-fetch-mode'),
                  omitHeader: request.headers.get('x-mini-oxygen-omit-sec-fetch-mode'),
                });
              },
            };
          `,
        },
      ],
    });

    try {
      const {workerUrl} = await miniOxygen.ready;

      for (const mode of ['navigate', 'cors', 'no-cors']) {
        const response = await miniOxygen.dispatchFetch(
          new MiniOxygenRequest('http://localhost/test', {
            headers: {'sec-fetch-mode': mode},
          }),
        );
        await expect(response.json()).resolves.toEqual({
          secFetchMode: mode,
          hasSecFetchMode: true,
          omitHeader: null,
        });
      }

      const absentResponse = await miniOxygen.dispatchFetch(
        new MiniOxygenRequest('http://localhost/test'),
      );
      await expect(absentResponse.json()).resolves.toEqual({
        secFetchMode: null,
        hasSecFetchMode: false,
        omitHeader: null,
      });

      // Keep working across reloads.
      await miniOxygen.reload();

      const afterReloadAbsent = await miniOxygen.dispatchFetch(
        new MiniOxygenRequest('http://localhost/test'),
      );
      await expect(afterReloadAbsent.json()).resolves.toEqual({
        secFetchMode: null,
        hasSecFetchMode: false,
        omitHeader: null,
      });

      // A direct HTTP request to workerd cannot spoof the internal omit header.
      const directSpoof = await fetch(workerUrl.origin + '/test', {
        headers: {'x-mini-oxygen-omit-sec-fetch-mode': 'spoofed'},
      });
      await expect(directSpoof.json()).resolves.toEqual({
        secFetchMode: 'cors',
        hasSecFetchMode: true,
        omitHeader: null,
      });
    } finally {
      await miniOxygen.dispose();
    }
  });

  it('reports why the runtime failed to start', async () => {
    const miniOxygen = createMiniOxygen({
      requestHook: null,
      workers: [
        {
          name: 'test',
          modules: true,
          script: 'export default {fetch: () => new Response("ok")}',
          compatibilityFlags: ['not_a_real_compatibility_flag'],
        },
      ],
    });

    try {
      await expect(miniOxygen.ready).rejects.toThrow(
        /not_a_real_compatibility_flag/,
      );
    } finally {
      await miniOxygen.dispose().catch(() => {});
    }
  });
});

// -- Test utilities:

type WriteFixture = (filename: string, content: string) => Promise<void>;

type WithFixturesSetupParams = {
  writeFixture: WriteFixture;
  writeAsset: WriteFixture;
  writeHandler: (
    handler: (
      request: Request,
      env: Record<string, any>,
      executionContext: ExecutionContext,
    ) => Response | Promise<Response>,
    options?: {sourcemap: boolean},
  ) => Promise<void>;
};

type WithFixturesTestParams = WithFixturesSetupParams & {
  fetch: (pathname: string) => Promise<Response>;
  fetchAsset: (pathname: string) => Promise<Response>;
  reloadMiniOxygen: (options?: ReloadOptions) => Promise<void>;
  miniOxygenOptions: Partial<MiniOxygenOptions>;
};

type ReloadOptions = Partial<
  Pick<
    MiniOxygenOptions['workers'][0],
    'bindings' | 'compatibilityDate' | 'compatibilityFlags'
  >
>;

/**
 * Runs MiniOxygen in a temporary project directory.
 * @param setup Project setup before creating a MiniOxygen instance
 * @param runTest Test function that can fetch from MiniOxygen
 */
async function withFixtures(
  setup: (
    params: WithFixturesSetupParams,
  ) => Promise<void | Partial<ReloadOptions>>,
  runTest: (params: WithFixturesTestParams) => Promise<void>,
  options: {debug?: boolean} = {},
) {
  // Resolve the system temporary directory's symlinks (macOS links it under
  // /private), so that the fixture paths are real paths.
  const tmpDir = await mkdtemp(path.join(await realpath(tmpdir()), path.sep));

  try {
    const relativeDistClient = path.join('dist', 'client');
    const relativeDistWorker = path.join('dist', 'worker');
    const relativeWorkerEntry = path.join(relativeDistWorker, 'index.js');

    const writeFixture: WriteFixture = async (filename, content) => {
      const filepath = path.join(tmpDir, filename);
      await mkdir(path.dirname(filepath), {recursive: true});
      await writeFile(filepath, content, 'utf-8');
    };
    const writeAsset: WriteFixture = (filepath, content) =>
      writeFixture(path.join(relativeDistClient, filepath), content);

    const writeHandler = async (
      handler: Function,
      {sourcemap = false} = {},
    ) => {
      let code = `export default { fetch: ${handler.toString()} }`;

      if (sourcemap) {
        const result = await transformWithEsbuild(code, relativeWorkerEntry, {
          minify: true,
          sourcemap: true,
        });

        code = result.code;
        await writeFixture(
          relativeWorkerEntry + '.map',
          JSON.stringify(result.map),
        );
      }

      await writeFixture(relativeWorkerEntry, code);
    };

    const optionsFromSetup = await setup({
      writeFixture,
      writeAsset,
      writeHandler,
    });

    const absoluteBundlePath = path.join(tmpDir, relativeWorkerEntry);

    const miniOxygenOptions = {
      ...(options.debug
        ? {
            debug: true,
            inspectorPort: await getPort({host: '127.0.0.1'}),
          }
        : {}),
      assets: {
        directory: path.join(tmpDir, relativeDistClient),
        port: await findPort(1347),
      },
      workers: [
        {
          name: 'test',
          modulesRoot: path.dirname(absoluteBundlePath),
          modules: [
            {
              type: 'ESModule',
              path: absoluteBundlePath,
              contents: await readFile(absoluteBundlePath, 'utf-8'),
            },
          ],
          ...optionsFromSetup,
          bindings: {...optionsFromSetup?.bindings},
        },
      ],
      sourceMapPath: path.join(tmpDir, relativeWorkerEntry + '.map'),
      requestHook: null,
    } satisfies MiniOxygenOptions;

    const miniOxygen = createMiniOxygen(miniOxygenOptions);
    const {workerUrl} = await miniOxygen.ready;

    const reloadMiniOxygen = async (options: ReloadOptions = {}) => {
      await miniOxygen.reload(async ({workers}) => {
        const testWorker = workers[0];
        Object.assign(testWorker, options);

        if (Array.isArray(testWorker.modules)) {
          // Reload contents
          testWorker.modules[0].contents = await readFile(
            absoluteBundlePath,
            'utf-8',
          );
        }

        return {workers};
      });
    };

    try {
      await runTest({
        writeFixture,
        writeHandler,
        writeAsset,
        reloadMiniOxygen,
        miniOxygenOptions,
        fetch: (pathname: string) => fetch(workerUrl.origin + pathname),
        fetchAsset: (pathname: string) =>
          fetch(buildAssetsUrl(miniOxygenOptions.assets.port) + pathname),
      });
    } finally {
      await miniOxygen.dispose();
    }
  } finally {
    await remove(tmpDir, {force: true, recursive: true});
  }
}
