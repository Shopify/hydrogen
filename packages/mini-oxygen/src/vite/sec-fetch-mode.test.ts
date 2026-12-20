import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer, preview} from 'vite';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {oxygen} from './plugin.js';

const workerEntrySource = fileURLToPath(
  new URL('./worker-entry.ts', import.meta.url),
);
const distWorkerEntry = fileURLToPath(
  new URL('../../dist/vite/worker-entry.js', import.meta.url),
);

const WORKER_SCRIPT = `
export default {
  fetch(request) {
    return Response.json({
      secFetchMode: request.headers.get('sec-fetch-mode'),
      hasSecFetchMode: request.headers.has('sec-fetch-mode'),
      mfSecFetchMode: request.headers.get('mf-sec-fetch-mode'),
      omitHeader: request.headers.get('x-mini-oxygen-omit-sec-fetch-mode'),
    });
  },
};
`.trim();

type EchoResponse = {
  secFetchMode: string | null;
  hasSecFetchMode: boolean;
  mfSecFetchMode: string | null;
  omitHeader: string | null;
};

function requestJson(
  url: string,
  headers: Record<string, string> = {},
): Promise<{status: number; body: EchoResponse}> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, {method: 'GET', headers}, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(data) as EchoResponse,
          });
        } catch (error) {
          reject(
            new Error(
              `Expected JSON response (status ${res.statusCode}), got: ${data}`,
              {cause: error},
            ),
          );
        }
      });
    });

    req.on('error', reject);
    req.end();
  });
}

function getBaseUrl(server: http.Server): string {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected HTTP server to listen on a TCP port.');
  }
  return `http://127.0.0.1:${address.port}`;
}

describe('MiniOxygen Sec-Fetch-Mode forwarding', () => {
  let tmpDir: string;

  beforeAll(async () => {
    if (!existsSync(distWorkerEntry)) {
      const {build} = await import('tsup');
      await build({
        entry: [workerEntrySource],
        outDir: dirname(distWorkerEntry),
        format: ['esm'],
        noExternal: [/./],
        dts: false,
        clean: false,
        silent: true,
      });
    }

    tmpDir = await mkdtemp(
      join(await realpath(tmpdir()), 'mini-oxygen-sec-fetch-mode-'),
    );
    await mkdir(join(tmpDir, 'dist/client'), {recursive: true});
    await mkdir(join(tmpDir, 'dist/server'), {recursive: true});
    await writeFile(join(tmpDir, 'server.js'), WORKER_SCRIPT, 'utf8');
    await writeFile(
      join(tmpDir, 'dist/server/index.js'),
      WORKER_SCRIPT,
      'utf8',
    );
  });

  afterAll(async () => {
    if (tmpDir) {
      await rm(tmpDir, {recursive: true, force: true});
    }
  });

  describe('vite dev', () => {
    let baseUrl: string;
    let closeServer: () => Promise<void>;

    beforeAll(async () => {
      const server = await createServer({
        root: tmpDir,
        configFile: false,
        logLevel: 'silent',
        plugins: [oxygen({entry: './server.js', logRequestLine: null})],
        server: {host: '127.0.0.1', port: 0, strictPort: false},
      });
      await server.listen();
      baseUrl = getBaseUrl(server.httpServer as http.Server);
      closeServer = () => server.close();
    });

    afterAll(async () => {
      await closeServer?.();
    });

    it.each(['navigate', 'cors', 'no-cors'])(
      'forwards Sec-Fetch-Mode: %s to the worker',
      async (mode) => {
        const {status, body} = await requestJson(`${baseUrl}/test`, {
          'Sec-Fetch-Mode': mode,
        });

        expect(status).toBe(200);
        expect(body).toEqual({
          secFetchMode: mode,
          hasSecFetchMode: true,
          mfSecFetchMode: null,
          omitHeader: null,
        });
      },
    );

    it('keeps Sec-Fetch-Mode absent when the caller omits it', async () => {
      const {status, body} = await requestJson(`${baseUrl}/test`);

      expect(status).toBe(200);
      expect(body).toEqual({
        secFetchMode: null,
        hasSecFetchMode: false,
        mfSecFetchMode: null,
        omitHeader: null,
      });
    });

    it('ignores a spoofed MF-Sec-Fetch-Mode header when Sec-Fetch-Mode is absent', async () => {
      const {status, body} = await requestJson(`${baseUrl}/test`, {
        'MF-Sec-Fetch-Mode': 'navigate',
      });

      expect(status).toBe(200);
      expect(body).toEqual({
        secFetchMode: null,
        hasSecFetchMode: false,
        mfSecFetchMode: null,
        omitHeader: null,
      });
    });

    it('ignores spoofed internal headers when Sec-Fetch-Mode is present', async () => {
      const {status, body} = await requestJson(`${baseUrl}/test`, {
        'Sec-Fetch-Mode': 'navigate',
        'MF-Sec-Fetch-Mode': 'cors',
        'x-mini-oxygen-omit-sec-fetch-mode': 'spoofed',
      });

      expect(status).toBe(200);
      expect(body).toEqual({
        secFetchMode: 'navigate',
        hasSecFetchMode: true,
        mfSecFetchMode: null,
        omitHeader: null,
      });
    });
  });

  describe('vite preview', () => {
    let baseUrl: string;
    let closeServer: () => Promise<void>;

    beforeAll(async () => {
      const server = await preview({
        root: tmpDir,
        configFile: false,
        logLevel: 'silent',
        plugins: [oxygen({logRequestLine: null})],
        preview: {host: '127.0.0.1', port: 0, strictPort: false},
      });
      baseUrl = getBaseUrl(server.httpServer as http.Server);
      closeServer = () => server.close();
    });

    afterAll(async () => {
      await closeServer?.();
    });

    it.each(['navigate', 'cors', 'no-cors'])(
      'forwards Sec-Fetch-Mode: %s to the worker',
      async (mode) => {
        const {status, body} = await requestJson(`${baseUrl}/test`, {
          'Sec-Fetch-Mode': mode,
        });

        expect(status).toBe(200);
        expect(body).toEqual({
          secFetchMode: mode,
          hasSecFetchMode: true,
          mfSecFetchMode: null,
          omitHeader: null,
        });
      },
    );

    it('keeps Sec-Fetch-Mode absent when the caller omits it', async () => {
      const {status, body} = await requestJson(`${baseUrl}/test`);

      expect(status).toBe(200);
      expect(body).toEqual({
        secFetchMode: null,
        hasSecFetchMode: false,
        mfSecFetchMode: null,
        omitHeader: null,
      });
    });

    it('ignores a spoofed MF-Sec-Fetch-Mode header when Sec-Fetch-Mode is absent', async () => {
      const {status, body} = await requestJson(`${baseUrl}/test`, {
        'MF-Sec-Fetch-Mode': 'navigate',
      });

      expect(status).toBe(200);
      expect(body).toEqual({
        secFetchMode: null,
        hasSecFetchMode: false,
        mfSecFetchMode: null,
        omitHeader: null,
      });
    });

    it('ignores spoofed internal headers when Sec-Fetch-Mode is present', async () => {
      const {status, body} = await requestJson(`${baseUrl}/test`, {
        'Sec-Fetch-Mode': 'navigate',
        'MF-Sec-Fetch-Mode': 'cors',
        'x-mini-oxygen-omit-sec-fetch-mode': 'spoofed',
      });

      expect(status).toBe(200);
      expect(body).toEqual({
        secFetchMode: 'navigate',
        hasSecFetchMode: true,
        mfSecFetchMode: null,
        omitHeader: null,
      });
    });
  });
});
