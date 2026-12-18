import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {
  writeFile,
  rm as remove,
  mkdir,
  mkdtemp,
  realpath,
} from 'node:fs/promises';
import http, {type IncomingMessage} from 'node:http';

import {it, vi, describe, beforeEach, expect, afterEach} from 'vitest';
import {EventSource} from 'eventsource';

import {startServer, Response, type MiniOxygenPreviewOptions} from './index.js';

describe('start()', () => {
  let fixture: Fixture;
  const defaultOptions: MiniOxygenPreviewOptions = {
    log: vi.fn(),
    port: 0, // Use port 0 to let OS assign a random available port
  };

  beforeEach(async () => {
    fixture = await createFixture('basic-fixture');
  });

  afterEach(async () => {
    await fixture.destroy();
  });

  const mockLogger = vi.fn();

  it('displays a message when the server is running', async () => {
    const mockLogger = vi.fn();
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      workerFile: fixture.paths.workerFile,
    });
    await miniOxygen.close();

    expect(mockLogger).toHaveBeenCalledWith(
      `\nStarted miniOxygen server. Listening at http://localhost:${miniOxygen.port}\n`,
    );
  });

  it('receives HTML from test worker', async () => {
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      workerFile: fixture.paths.workerFile,
    });

    let receivedData;
    let mimeType;
    await sendRequest(miniOxygen.port, '/html').then(async (response: any) => {
      receivedData = response.data;
      mimeType = response.mimeType;
      await miniOxygen.close();
    });

    expect(receivedData).toBe('<html><body>Hello, world</body>');
    expect(mimeType).toBe('text/html');
  });

  it('serves a static asset', async () => {
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      workerFile: fixture.paths.workerFile,
      assetsDir: fixture.paths.assets,
    });

    let receivedData;
    let mimeType;
    await sendRequest(miniOxygen.port, '/star.svg').then(
      async (response: any) => {
        receivedData = response.data;
        mimeType = response.mimeType;
        await miniOxygen.close();
      },
    );
    expect(receivedData).toBe(
      '<svg><polygon points="100,10 40,198 190,78 10,78 160,198" style="fill:gold;"/></svg>',
    );
  });

  it('includes the auto-reload script and sends reload event on worker change', async () => {
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      workerFile: fixture.paths.workerFile,
      autoReload: true,
      watch: true,
    });

    let eventStream: EventSource | undefined;

    try {
      let receivedData;
      await sendRequest(miniOxygen.port, '/html').then((response: any) => {
        receivedData = response.data;
      });
      expect(receivedData).toContain('// MiniOxygen Auto Reload');

      eventStream = new EventSource(
        `http://localhost:${miniOxygen.port}/__minioxygen_events`,
      );
      const eventsCaught: MessageEvent[] = [];
      let resolveConnected: (() => void) | undefined;
      let resolveReload: (() => void) | undefined;
      const connected = new Promise<void>((resolve) => {
        resolveConnected = resolve;
      });
      const reloaded = new Promise<void>((resolve) => {
        resolveReload = resolve;
      });

      eventStream.addEventListener('message', (event: MessageEvent) => {
        eventsCaught.push(event);
        if (event.data === 'connected') {
          resolveConnected?.();
        } else if (event.data === 'reload') {
          resolveReload?.();
        }
      });

      // Wait for the EventSource to connect and receive the first message
      await waitWithTimeout(connected, 10_000, 'connected');

      // Now that we're connected, update the worker and wait for the reload event
      await fixture.updateWorker();
      await waitWithTimeout(reloaded, 10_000, 'reload');

      // Keep listening past one file-watcher debounce interval (200ms) so duplicate
      // reload events from the same file change are still caught.
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(eventsCaught.length).toBe(2);
      expect(eventsCaught[0].data).toBe('connected');
      expect(eventsCaught[1].data).toBe('reload');
    } finally {
      eventStream?.close();
      await miniOxygen.close();
    }
  });

  it('adds the nonce found in response headers to the auto-reload scripts', async () => {
    const nonce = 'd1406e0c6f5f820878cf3f3af597365b';
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      autoReload: true,
      script:
        `export default { fetch: () =>` +
        `new Response("<div>foo</div>", {headers: {` +
        `"content-type": "text/html",` +
        `"content-security-policy": "base-uri 'self'; default-src 'self' 'nonce-${nonce}' https://cdn.shopify.com; frame-ancestors none; style-src 'self' 'unsafe-inline' https://cdn.shopify.com"` +
        `}}) }`,
    });

    let receivedData;
    await sendRequest(miniOxygen.port, '/').then((response: any) => {
      receivedData = response.data;
    });

    expect(receivedData).toContain(`<script nonce="${nonce}" `);

    await miniOxygen.close();
  });

  it('adds Oxygen request headers', async () => {
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      script:
        'export default { fetch: (req) =>' +
        ' new Response(JSON.stringify(Object.fromEntries(req.headers.entries())))' +
        '}',
    });

    let receivedData = '';
    await sendRequest(miniOxygen.port, '/').then((response: any) => {
      receivedData = response.data;
    });

    expect(receivedData.at(0)).toEqual(`{`);

    const headers = JSON.parse(receivedData);
    expect(headers['request-id']).toMatch(/^[a-z0-9-]{36}$/);
    expect(headers['oxygen-buyer-ip']).toEqual('127.0.0.1');

    await miniOxygen.close();
  });

  it('proxies requests to a proxy server', async () => {
    const mockLogger = vi.fn();
    const proxyServer = createMockProxyServer(0); // Use dynamic port

    // Get the actual port after server starts
    const proxyPort = await new Promise<number>((resolve) => {
      proxyServer.on('listening', () => {
        const addr = proxyServer.address();
        if (addr && typeof addr === 'object') {
          resolve(addr.port);
        }
      });
    });

    proxyServer.on('connection', () => {
      mockLogger('Proxy request received');
    });

    const miniOxygen = await startServer({
      ...defaultOptions,
      workerFile: fixture.paths.workerFile,
      proxyServer: `localhost:${proxyPort}`,
    });

    let receivedData;
    await sendRequest(miniOxygen.port, '/html').then((response: any) => {
      receivedData = response.data;
    });

    expect(mockLogger).toHaveBeenLastCalledWith(`Proxy request received`);
    expect(receivedData).toBe('bogus content');
    await miniOxygen.close();
    proxyServer.close();
  });

  it('reloads environment variables', async () => {
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      workerFile: fixture.paths.workerFile,
      env: {test: 'foo'},
    });

    let response = (await sendRequest(miniOxygen.port, '/')) as {data: string};
    expect(response.data).toEqual(JSON.stringify({test: 'foo'}));

    await miniOxygen.reload({env: {test: 'bar'}});

    response = (await sendRequest(miniOxygen.port, '/')) as {data: string};
    expect(response.data).toEqual(JSON.stringify({test: 'bar'}));

    await miniOxygen.close();
  });

  it('reloads script', async () => {
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      script: 'export default { fetch: () => new Response("foo") }',
    });

    let response = (await sendRequest(miniOxygen.port, '/')) as {data: string};
    expect(response.data).toEqual('foo');

    await miniOxygen.reload({
      script: 'export default { fetch: () => new Response("bar") }',
    });

    response = (await sendRequest(miniOxygen.port, '/')) as {data: string};
    expect(response.data).toEqual('bar');

    await miniOxygen.close();
  });

  it('stubs global fetch', async () => {
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      script:
        'export default { fetch: () => fetch("https://example.com/foo") }',
      globalFetch: (url) => {
        return Promise.resolve(new Response(`${url}bar`));
      },
    });

    const response = (await sendRequest(miniOxygen.port, '/')) as {
      data: string;
    };
    expect(response.data).toEqual('https://example.com/foobar');

    await miniOxygen.close();
  });

  it('can intercept and respond to requests in onRequest', async () => {
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      script: 'export default { fetch: () => new Response("foo") }',
      onRequest: (request) => {
        if (new URL(request.url).pathname === '/test') {
          return new Response('bar');
        }
      },
    });

    let response = (await sendRequest(miniOxygen.port, '/')) as {data: string};
    expect(response.data).toEqual('foo');

    response = (await sendRequest(miniOxygen.port, '/test')) as {data: string};
    expect(response.data).toEqual('bar');

    await miniOxygen.close();
  });

  it('forwards Sec-Fetch-Mode to the worker', async () => {
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      script:
        'export default { fetch: (req) =>' +
        ' Response.json({ secFetchMode: req.headers.get("sec-fetch-mode") })' +
        '}',
    });

    try {
      for (const mode of ['navigate', 'cors', 'no-cors']) {
        const response = (await sendRequest(miniOxygen.port, '/', {
          'Sec-Fetch-Mode': mode,
        })) as {data: string};
        expect(JSON.parse(response.data)).toEqual({secFetchMode: mode});
      }
    } finally {
      await miniOxygen.close();
    }
  });

  it('can call dispatchFetch from onRequest', async () => {
    const miniOxygen = await startServer({
      ...defaultOptions,
      log: mockLogger,
      script: 'export default { fetch: () => new Response("foo") }',
      onRequest: async (request, dispatchFetch) => {
        const response = await dispatchFetch(request);
        return new Response(`${await response.text()}bar`);
      },
    });

    const response = (await sendRequest(miniOxygen.port, '/')) as {
      data: string;
    };
    expect(response.data).toEqual('foobar');

    await miniOxygen.close();
  });
});

// ---- TEST UTILS

interface Fixture {
  destroy(): Promise<void>;
  paths: {
    root: string;
    config: string;
    assets: string;
    workerFile: string;
  };
  updateWorker: () => Promise<void>;
}

async function createFixture(name: string): Promise<Fixture> {
  // Resolve the system temporary directory's symlinks (macOS links it under
  // /private), so that the fixture paths are real paths.
  const directory = await mkdtemp(join(await realpath(tmpdir()), name));
  const paths = {
    root: directory,
    config: join(directory, 'mini-oxygen.config.json'),
    workerFile: join(directory, 'worker.mjs'),
    assets: join(directory, 'assets'),
  };

  await mkdir(paths.assets, {recursive: true});
  await writeFile(join(directory, '.gitignore'), '*');

  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify(
      {
        name: 'test-worker',
        version: '1.0.0',
        description: 'A test worker',
        main: 'worker.mjs',
        license: 'MIT',
        type: 'module',
      },
      null,
      2,
    ),
  );

  await writeFile(
    join(directory, 'worker.mjs'),
    `
export default {
  async fetch(request, environment, context) {
    if (new URL(request.url).pathname === '/html') {
      return new Response('<html><body>Hello, world</body>', {
        headers: {"Content-Type": "text/html"}
      });
    }

    return new Response(JSON.stringify(environment), {
      headers: {"Content-Type": "application/json"}
    });
  }
}
    `.trim(),
  );

  await writeFile(
    join(paths.assets, 'star.svg'),
    `<svg><polygon points="100,10 40,198 190,78 10,78 160,198" style="fill:gold;"/></svg>`.trim(),
  );

  return {
    paths,
    destroy: async () => {
      await remove(paths.assets, {force: true, recursive: true});
      await remove(directory, {force: true, recursive: true});
    },
    updateWorker: () => {
      return writeFile(
        join(directory, 'worker.mjs'),
        `
export default {
  async fetch(request, environment, context) {
    return new Response('<html><body><q>Forty-two</q> said Deep Thought, with infinite majesty and calm.</body>', {
      headers: {"Content-Type": "text/html"}
    });
  }
}
        `,
      );
    },
  };
}

async function sendRequest(
  port: number,
  path: string,
  headers?: http.OutgoingHttpHeaders,
) {
  return new Promise((resolve, _reject) => {
    http.get(`http://localhost:${port}${path}`, {headers}, (response) => {
      let data = '';
      response
        .on('data', (chunk) => {
          data += chunk;
        })
        .on('end', () => {
          resolve({
            mimeType: response.headers['content-type'],
            data,
          });
        });
    });
  });
}

function waitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label} event`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function createMockProxyServer(port: number): http.Server {
  const onRequest = (_req: IncomingMessage, res: any) => {
    res.writeHead(200, {'Content-Type': 'text/plain; charset=UTF-8'});
    res.end('bogus content', 'utf8');
  };

  return http.createServer(onRequest).listen(port);
}
