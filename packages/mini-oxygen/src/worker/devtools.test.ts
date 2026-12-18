import {once} from 'node:events';
import {request} from 'node:http';
import {Readable, Writable} from 'node:stream';
import getPort, {portNumbers} from 'get-port';
import {Miniflare} from 'miniflare';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {WebSocket, type ClientOptions, type RawData} from 'ws';
import {createInspectorProxy, type InspectorProxy} from './devtools.js';
import type {InspectorConnection} from './inspector.js';
import {createMiniOxygen} from './index.js';
import {teeReadable} from './logger.js';

const inspectorProxies: InspectorProxy[] = [];

afterEach(async () => {
  await Promise.all(inspectorProxies.splice(0).map((proxy) => proxy.close()));
});

describe('MiniOxygen inspector proxy', () => {
  it('does not enable workerd inspector when debug is disabled', async () => {
    const readySpy = vi.spyOn(Miniflare.prototype, 'ready', 'get');

    const inspectorPort = await findInspectorPort();
    const miniOxygen = createMiniOxygen({
      debug: false,
      inspectorPort,
      requestHook: null,
      workers: [
        {
          name: 'test',
          modules: true,
          script: `export default {
            fetch() {
              return new Response('ok');
            }
          }`,
        },
      ],
    });

    try {
      const {workerUrl, inspectorUrl} = await withTimeout(
        miniOxygen.ready,
        'MiniOxygen readiness',
      );
      expect(inspectorUrl).toBeUndefined();

      const response = await withTimeout(fetch(workerUrl), 'worker request');
      expect(response.status).toBe(200);
      const miniflareInstance = readySpy.mock.contexts[0];
      if (!(miniflareInstance instanceof Miniflare)) {
        throw new Error('Expected Miniflare instance to be captured');
      }

      await expect(miniflareInstance.getInspectorURL()).rejects.toThrow(
        /Inspector not enabled/,
      );

      await withTimeout(miniOxygen.reload(), 'MiniOxygen reload');
      await expect(miniflareInstance.getInspectorURL()).rejects.toThrow(
        /Inspector not enabled/,
      );
    } finally {
      readySpy.mockRestore();
      await withTimeout(miniOxygen.dispose(), 'MiniOxygen disposal');
    }
  });

  it('forwards worker console logs and uncaught rejections without enabling the inspector', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const miniOxygen = createMiniOxygen({
      debug: false,
      requestHook: null,
      workers: [
        {
          name: 'test',
          modules: true,
          script: `export default {
            fetch(_request, _env, ctx) {
              console.log('worker-log-output');
              console.warn('worker-warn-output');
              console.error('worker-error-string');
              ctx.waitUntil(Promise.reject(new Error('background-failure')));
              return new Response('ok');
            }
          }`,
        },
      ],
    });

    try {
      const {workerUrl} = await withTimeout(
        miniOxygen.ready,
        'MiniOxygen readiness',
      );
      const response = await withTimeout(fetch(workerUrl), 'worker request');
      expect(response.status).toBe(200);

      await vi.waitFor(() => {
        expect(logSpy).toHaveBeenCalledWith('worker-log-output');
        expect(warnSpy).toHaveBeenCalledWith('worker-warn-output');
        expect(errorSpy).toHaveBeenCalledWith('worker-error-string');
        expect(errorSpy).toHaveBeenCalledWith(new Error('background-failure'));
      });
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      await withTimeout(miniOxygen.dispose(), 'MiniOxygen disposal');
    }
  });

  it('does not enable workerd inspector when debug is omitted', async () => {
    const readySpy = vi.spyOn(Miniflare.prototype, 'ready', 'get');

    const miniOxygen = createMiniOxygen({
      requestHook: null,
      workers: [
        {
          name: 'test',
          modules: true,
          script: `export default {
            fetch() {
              return new Response('ok');
            }
          }`,
        },
      ],
    });

    try {
      const {workerUrl, inspectorUrl} = await withTimeout(
        miniOxygen.ready,
        'MiniOxygen readiness',
      );
      expect(inspectorUrl).toBeUndefined();

      const response = await withTimeout(fetch(workerUrl), 'worker request');
      expect(response.status).toBe(200);
      const miniflareInstance = readySpy.mock.contexts[0];
      if (!(miniflareInstance instanceof Miniflare)) {
        throw new Error('Expected Miniflare instance to be captured');
      }

      await expect(miniflareInstance.getInspectorURL()).rejects.toThrow(
        /Inspector not enabled/,
      );

      await withTimeout(miniOxygen.reload(), 'MiniOxygen reload');
      await expect(miniflareInstance.getInspectorURL()).rejects.toThrow(
        /Inspector not enabled/,
      );
    } finally {
      readySpy.mockRestore();
      await withTimeout(miniOxygen.dispose(), 'MiniOxygen disposal');
    }
  });

  it('restores inspector terminal logging (console.table and Error.cause) when debug is enabled', async () => {
    const tableSpy = vi.spyOn(console, 'table').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const inspectorPort = await findInspectorPort();

    const miniOxygen = createMiniOxygen({
      debug: true,
      inspectorPort,
      requestHook: null,
      workers: [
        {
          name: 'test',
          modules: true,
          script: `export default {
            fetch(request) {
              const pathname = new URL(request.url).pathname;
              if (pathname === '/table') {
                console.table([{label: 'row-1'}]);
                console.log('debug-table-check');
                return new Response('ok');
              }
              console.error(new Error('outer failure', {cause: new Error('inner cause')}));
              return new Response('ok');
            }
          }`,
        },
      ],
    });

    try {
      const {workerUrl, inspectorUrl} = await withTimeout(
        miniOxygen.ready,
        'MiniOxygen readiness',
      );
      expect(inspectorUrl).toBeDefined();

      const tableResponse = await withTimeout(
        fetch(`${workerUrl.origin}/table`),
        'table request',
      );
      expect(tableResponse.status).toBe(200);

      await vi.waitFor(() => {
        expect(tableSpy).toHaveBeenCalledTimes(1);
        expect(logSpy).toHaveBeenCalledWith('debug-table-check');
      });

      const matchingLogs = logSpy.mock.calls.filter(
        ([message]) => message === 'debug-table-check',
      );
      expect(matchingLogs).toHaveLength(1);

      const errorResponse = await withTimeout(
        fetch(`${workerUrl.origin}/error`),
        'error request',
      );
      expect(errorResponse.status).toBe(200);

      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'outer failure',
            cause: expect.stringContaining('inner cause'),
          }),
        );
      });

      const matchingErrors = errorSpy.mock.calls.filter(
        ([err]) => err instanceof Error && err.message === 'outer failure',
      );
      expect(matchingErrors).toHaveLength(1);
    } finally {
      tableSpy.mockRestore();
      logSpy.mockRestore();
      errorSpy.mockRestore();
      await withTimeout(miniOxygen.dispose(), 'MiniOxygen disposal');
    }
  });

  it('forwards worker console logs via inspector alongside custom handleRuntimeStdio when debug is enabled', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const inspectorPort = await findInspectorPort();
    const stdioCalled = vi.fn();

    const miniOxygen = createMiniOxygen({
      debug: true,
      inspectorPort,
      requestHook: null,
      handleRuntimeStdio(stdout: Readable, stderr: Readable) {
        stdioCalled();
        stdout.resume();
        stderr.resume();
      },
      workers: [
        {
          name: 'test',
          modules: true,
          script: `export default {
            fetch() {
              console.log('debug-custom-stdio-log');
              return new Response('ok');
            }
          }`,
        },
      ],
    });

    try {
      const {workerUrl} = await withTimeout(
        miniOxygen.ready,
        'MiniOxygen readiness',
      );
      const response = await withTimeout(fetch(workerUrl), 'worker request');
      expect(response.status).toBe(200);

      await vi.waitFor(() => {
        expect(logSpy).toHaveBeenCalledWith('debug-custom-stdio-log');
      });

      expect(stdioCalled).toHaveBeenCalledTimes(1);
      const matchingCalls = logSpy.mock.calls.filter(
        ([message]) => message === 'debug-custom-stdio-log',
      );
      expect(matchingCalls).toHaveLength(1);
    } finally {
      logSpy.mockRestore();
      await withTimeout(miniOxygen.dispose(), 'MiniOxygen disposal');
    }
  });

  it('logs worker console output once when debug is enabled', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const inspectorPort = await findInspectorPort();
    const miniOxygen = createMiniOxygen({
      debug: true,
      inspectorPort,
      requestHook: null,
      workers: [
        {
          name: 'test',
          modules: true,
          script: `export default {
            fetch() {
              console.log('debug-mode-single-log');
              return new Response('ok');
            }
          }`,
        },
      ],
    });

    try {
      const {workerUrl} = await withTimeout(
        miniOxygen.ready,
        'MiniOxygen readiness',
      );
      const response = await withTimeout(fetch(workerUrl), 'worker request');
      expect(response.status).toBe(200);

      await vi.waitFor(() => {
        expect(logSpy).toHaveBeenCalledWith('debug-mode-single-log');
      });

      const matchingCalls = logSpy.mock.calls.filter(
        ([message]) => message === 'debug-mode-single-log',
      );
      expect(matchingCalls).toHaveLength(1);
    } finally {
      logSpy.mockRestore();
      await withTimeout(miniOxygen.dispose(), 'MiniOxygen disposal');
    }
  });

  it('forwards worker console logs when a custom handleRuntimeStdio handler is provided', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const capturedStdout: string[] = [];

    const miniOxygen = createMiniOxygen({
      debug: false,
      requestHook: null,
      handleRuntimeStdio(stdout: Readable, stderr: Readable) {
        stdout.on('data', (chunk: Buffer | string) => {
          capturedStdout.push(String(chunk));
        });
        stderr.resume();
      },
      workers: [
        {
          name: 'test',
          modules: true,
          script: `export default {
            fetch() {
              console.log('custom-stdio-log');
              console.warn('custom-stdio-warn');
              console.error('custom-stdio-error');
              return new Response('ok');
            }
          }`,
        },
      ],
    });

    try {
      const {workerUrl} = await withTimeout(
        miniOxygen.ready,
        'MiniOxygen readiness',
      );
      const response = await withTimeout(fetch(workerUrl), 'worker request');
      expect(response.status).toBe(200);

      await vi.waitFor(() => {
        expect(logSpy).toHaveBeenCalledWith('custom-stdio-log');
        expect(warnSpy).toHaveBeenCalledWith('custom-stdio-warn');
        expect(errorSpy).toHaveBeenCalledWith('custom-stdio-error');
        expect(capturedStdout.join('')).toContain('custom-stdio-log');
      });
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      await withTimeout(miniOxygen.dispose(), 'MiniOxygen disposal');
    }
  });

  it('preserves backpressure when a custom stdout handler pauses behind a slow sink', async () => {
    const totalChunks = 512;
    const chunkSize = 16 * 1024;
    let producedChunks = 0;

    const source = new Readable({
      highWaterMark: chunkSize,
      read() {
        if (producedChunks >= totalChunks) {
          this.push(null);
          return;
        }
        producedChunks += 1;
        this.push(Buffer.alloc(chunkSize, 65));
      },
    });

    let primaryBytes = 0;
    let secondaryBytes = 0;
    let releaseSlowWrite: (() => void) | undefined;
    const slowSink = new Writable({
      highWaterMark: chunkSize,
      write(chunk: Buffer, _encoding, callback) {
        secondaryBytes += chunk.length;
        releaseSlowWrite = callback;
      },
    });

    let primaryEnded: Promise<unknown> = Promise.resolve();
    const slowFinished = once(slowSink, 'finish');

    teeReadable(
      source,
      (primary) => {
        primary.on('data', (chunk: Buffer) => {
          primaryBytes += chunk.length;
        });
        primaryEnded = once(primary, 'end');
      },
      (secondary) => {
        secondary.pipe(slowSink);
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(producedChunks).toBeLessThan(32);

    while (releaseSlowWrite) {
      const next = releaseSlowWrite;
      releaseSlowWrite = undefined;
      next();
      await new Promise((resolve) => setImmediate(resolve));
    }

    await withTimeout(
      Promise.all([primaryEnded, slowFinished]),
      'teeReadable drain',
    );
    expect(producedChunks).toBe(totalChunks);
    expect(primaryBytes).toBe(totalChunks * chunkSize);
    expect(secondaryBytes).toBe(totalChunks * chunkSize);
  });

  it('listens on IPv4 loopback and advertises loopback URLs', async () => {
    const {port, proxy} = await startInspectorProxy();
    const address = await proxy.ready;

    expect(address).toMatchObject({address: '127.0.0.1', family: 'IPv4'});

    const response = await fetch(`http://127.0.0.1:${port}/json`);
    const [target] = (await response.json()) as Array<{
      webSocketDebuggerUrl: string;
      devtoolsFrontendUrl: string;
    }>;

    expect(target).toMatchObject({
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/ws`,
      devtoolsFrontendUrl: expect.stringContaining(`ws=127.0.0.1:${port}/ws`),
    });
  });

  it('rejects HTTP requests with a non-loopback Host', async () => {
    const {port} = await startInspectorProxy();
    const response = await makeHttpRequest(port, '/json', {
      Host: 'attacker.example',
    });

    expect(response.statusCode).toBe(403);
  });

  it('only exposes source maps to allowed browser origins', async () => {
    const {port} = await startInspectorProxy();

    const rejected = await makeHttpRequest(port, '/__index.js.map', {
      Origin: 'https://attacker.example',
    });
    expect(rejected.statusCode).toBe(403);

    const allowed = await makeHttpRequest(port, '/__index.js.map', {
      Origin: 'devtools://devtools',
    });
    expect(allowed.statusCode).toBe(404);
    expect(allowed.headers['access-control-allow-origin']).toBe(
      'devtools://devtools',
    );
  });

  it('allows Chrome DevTools and VSCode debugger connections', async () => {
    const {port} = await startInspectorProxy();
    const url = `ws://127.0.0.1:${port}/ws`;

    const localDevTools = await openWebSocket(url, {
      origin: `http://127.0.0.1:${port}`,
      headers: {'User-Agent': 'Mozilla/5.0'},
    });
    await closeWebSocket(localDevTools);

    const chromeDevTools = await openWebSocket(url, {
      origin: 'devtools://devtools',
      headers: {'User-Agent': 'Mozilla/5.0'},
    });
    await closeWebSocket(chromeDevTools);

    // VSCode sends neither Origin nor User-Agent.
    const vscode = await openWebSocket(url);
    await closeWebSocket(vscode);
  });

  it('rejects untrusted browser origins and Host headers', async () => {
    const {port} = await startInspectorProxy();
    const url = `ws://127.0.0.1:${port}/ws`;

    await expect(
      rejectedWebSocketStatus(url, {
        origin: 'https://attacker.example',
        headers: {'User-Agent': 'Mozilla/5.0'},
      }),
    ).resolves.toBe(401);

    await expect(
      rejectedWebSocketStatus(url, {
        headers: {'User-Agent': 'Mozilla/5.0'},
      }),
    ).resolves.toBe(401);

    await expect(
      rejectedWebSocketStatus(url, {
        headers: {Host: 'attacker.example'},
      }),
    ).resolves.toBe(401);
  });

  it('proxies CDP to a real workerd inspector without exposing it to untrusted origins', async () => {
    const inspectorPort = await findInspectorPort();
    const miniOxygen = createMiniOxygen({
      debug: true,
      inspectorPort,
      requestHook: null,
      workers: [
        {
          name: 'test',
          modules: true,
          script: `export default {
            fetch(_request, env) {
              globalThis.__miniOxygenInspectorTestSecret = env.TEST_SECRET;
              debugger;
              return new Response('ok');
            }
          }`,
          bindings: {TEST_SECRET: 'inspector-secret'},
        },
      ],
    });

    try {
      const {workerUrl} = await withTimeout(
        miniOxygen.ready,
        'MiniOxygen readiness',
      );

      await expect(
        withTimeout(
          rejectedWebSocketStatus(`ws://127.0.0.1:${inspectorPort}/ws`, {
            origin: 'https://attacker.example',
            headers: {'User-Agent': 'Mozilla/5.0'},
          }),
          'untrusted WebSocket rejection',
        ),
      ).resolves.toBe(401);

      const debuggerWs = await withTimeout(
        openWebSocket(`ws://127.0.0.1:${inspectorPort}/ws`, {
          origin: `http://127.0.0.1:${inspectorPort}`,
          headers: {'User-Agent': 'Mozilla/5.0'},
        }),
        'trusted WebSocket connection',
      );

      const workerPaused = waitForCdpEvent(
        debuggerWs,
        'Debugger.paused',
        () => true,
      );
      await withTimeout(
        sendCdpCommand(debuggerWs, 1, 'Debugger.enable'),
        'Debugger.enable',
      );
      const workerRequest = fetch(workerUrl);
      const {callFrames} = await withTimeout(workerPaused, 'worker pause');
      const [{callFrameId}] = callFrames as Array<{callFrameId: string}>;
      const result = await withTimeout(
        sendCdpCommand(debuggerWs, 2, 'Debugger.evaluateOnCallFrame', {
          callFrameId,
          expression: 'globalThis.__miniOxygenInspectorTestSecret',
          returnByValue: true,
        }),
        'Debugger.evaluateOnCallFrame',
      );

      expect(result).toMatchObject({
        result: {type: 'string', value: 'inspector-secret'},
      });
      await withTimeout(
        sendCdpCommand(debuggerWs, 3, 'Debugger.resume'),
        'Debugger.resume',
      );
      await withTimeout(workerRequest, 'worker request');
      await withTimeout(closeWebSocket(debuggerWs), 'debugger close');
    } finally {
      await withTimeout(miniOxygen.dispose(), 'MiniOxygen disposal');
    }
  });

  it('keeps terminal logging active when an attached debugger sends Runtime.disable', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const inspectorPort = await findInspectorPort();
    const miniOxygen = createMiniOxygen({
      debug: true,
      inspectorPort,
      requestHook: null,
      workers: [
        {
          name: 'test',
          modules: true,
          script: `export default {
            fetch(request) {
              const pathname = new URL(request.url).pathname;
              console.log('log-' + pathname.slice(1));
              return new Response('ok');
            }
          }`,
        },
      ],
    });

    try {
      const {workerUrl} = await withTimeout(
        miniOxygen.ready,
        'MiniOxygen readiness',
      );
      const debuggerWs = await withTimeout(
        openWebSocket(`ws://127.0.0.1:${inspectorPort}/ws`, {
          origin: `http://127.0.0.1:${inspectorPort}`,
          headers: {'User-Agent': 'Mozilla/5.0'},
        }),
        'debugger connection',
      );

      const debuggerConsoleMessages: string[] = [];
      debuggerWs.on('message', (data: RawData) => {
        const message = JSON.parse(data.toString()) as {
          method?: string;
          params?: {args?: Array<{value?: unknown}>};
        };
        if (message.method === 'Runtime.consoleAPICalled') {
          const firstArg = message.params?.args?.[0]?.value;
          if (typeof firstArg === 'string') {
            debuggerConsoleMessages.push(firstArg);
          }
        }
      });

      await withTimeout(
        sendCdpCommand(debuggerWs, 1, 'Runtime.enable'),
        'Runtime.enable',
      );
      await withTimeout(
        sendCdpCommand(debuggerWs, 2, 'Runtime.disable'),
        'Runtime.disable',
      );

      const disabledResponse = await withTimeout(
        fetch(`${workerUrl.origin}/while-disabled`),
        'request while Runtime disabled',
      );
      expect(disabledResponse.status).toBe(200);

      await vi.waitFor(() => {
        expect(logSpy).toHaveBeenCalledWith('log-while-disabled');
      });
      expect(debuggerConsoleMessages).not.toContain('log-while-disabled');

      await withTimeout(
        sendCdpCommand(debuggerWs, 3, 'Runtime.enable'),
        'Runtime.enable after disable',
      );

      const reenabledResponse = await withTimeout(
        fetch(`${workerUrl.origin}/after-reenable`),
        'request after Runtime re-enabled',
      );
      expect(reenabledResponse.status).toBe(200);

      await vi.waitFor(() => {
        expect(logSpy).toHaveBeenCalledWith('log-after-reenable');
        expect(debuggerConsoleMessages).toContain('log-after-reenable');
      });

      await withTimeout(closeWebSocket(debuggerWs), 'debugger close');
    } finally {
      logSpy.mockRestore();
      await withTimeout(miniOxygen.dispose(), 'MiniOxygen disposal');
    }
  });
});

async function startInspectorProxy() {
  const port = await findInspectorPort();
  const proxy = createInspectorProxy(port, createMockInspectorConnection());
  inspectorProxies.push(proxy);
  await proxy.ready;

  return {port, proxy};
}

function findInspectorPort() {
  return getPort({
    host: '127.0.0.1',
    port: portNumbers(9229, 9329),
  });
}

function createMockInspectorConnection() {
  const ws = Object.assign(new EventTarget(), {
    url: 'ws://127.0.0.1:1234/ws',
    readyState: WebSocket.OPEN,
    send: vi.fn(),
  });

  return {ws, sourceMapPath: undefined} as unknown as InspectorConnection;
}

function makeHttpRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
) {
  return new Promise<{
    statusCode: number | undefined;
    headers: Record<string, string | string[] | undefined>;
  }>((resolve, reject) => {
    const req = request(
      {hostname: '127.0.0.1', port, path, headers},
      (response) => {
        response.resume();
        resolve({
          statusCode: response.statusCode,
          headers: response.headers,
        });
      },
    );
    req.once('error', reject);
    req.end();
  });
}

function openWebSocket(url: string, options?: ClientOptions) {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

async function closeWebSocket(ws: WebSocket) {
  ws.close();
  await once(ws, 'close');
}

function rejectedWebSocketStatus(url: string, options: ClientOptions) {
  return new Promise<number | undefined>((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once('error', () => {});
    ws.once('open', () => {
      ws.close();
      reject(new Error('Expected the WebSocket upgrade to be rejected'));
    });
    ws.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
}

function sendCdpCommand(
  ws: WebSocket,
  id: number,
  method: string,
  params?: Record<string, unknown>,
) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const onMessage = (data: RawData) => {
      const message = JSON.parse(data.toString()) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: {message: string};
      };

      if (message.id !== id) return;
      ws.off('message', onMessage);

      if (message.error) {
        reject(new Error(message.error.message));
      } else {
        resolve(message.result ?? {});
      }
    };

    ws.on('message', onMessage);
    ws.send(JSON.stringify({id, method, params}));
  });
}

function waitForCdpEvent(
  ws: WebSocket,
  method: string,
  predicate: (params: Record<string, unknown>) => boolean,
) {
  return new Promise<Record<string, unknown>>((resolve) => {
    const onMessage = (data: RawData) => {
      const message = JSON.parse(data.toString()) as {
        method?: string;
        params?: Record<string, unknown>;
      };
      const params = message.params ?? {};

      if (message.method !== method || !predicate(params)) return;
      ws.off('message', onMessage);
      resolve(params);
    };

    ws.on('message', onMessage);
  });
}

function withTimeout<T>(promise: Promise<T>, label: string) {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`${label} timed out`)),
      5_000,
    );

    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}
