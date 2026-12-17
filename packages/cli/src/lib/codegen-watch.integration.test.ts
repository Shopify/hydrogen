import {chmod} from 'node:fs/promises';
import {expect, it, vi} from 'vitest';
import {
  fileExists,
  inTemporaryDirectory,
  mkdir,
  readFile,
  writeFile,
} from '@shopify/cli-kit/node/fs';
import {joinPath} from '@shopify/cli-kit/node/path';
import {watchCodegen} from './codegen.js';
import type {CodegenWatchRecord} from './codegen/types.js';

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !isProcessAlive(pid);
}

async function createFakeReactRouterBin(
  rootDirectory: string,
  scriptBody: string,
) {
  const binDir = joinPath(rootDirectory, 'node_modules', '.bin');
  await mkdir(binDir);
  const binPath = joinPath(binDir, 'react-router');
  await writeFile(binPath, `#!${process.execPath}\n${scriptBody}\n`);
  await chmod(binPath, 0o755);
}

it.skipIf(process.platform === 'win32')(
  'waits for active react-router typegen writes to finish on abort without starting GraphQL generation',
  async () => {
    await inTemporaryDirectory(async (rootDirectory) => {
      const configFilePath = joinPath(rootDirectory, 'codegen.ts');
      const startedPath = joinPath(rootDirectory, 'typegen-started.pid');
      const routeTypesPath = joinPath(
        rootDirectory,
        '.react-router',
        'types.ts',
      );
      await writeFile(
        configFilePath,
        `export default {
          schema: 'type Query { hello: String }',
          pluginLoader: async () => ({plugin: () => 'export type Generated = string;'}),
          generates: {'generated.ts': {plugins: ['fixture']}},
        };`,
      );
      await createFakeReactRouterBin(
        rootDirectory,
        `
          const {mkdirSync, writeFileSync} = require('node:fs');
          const {dirname} = require('node:path');

          const command = process.argv[2];
          if (command === '--version') {
            process.stdout.write('7.0.0\\n');
            process.exit(0);
          }

          if (command === 'typegen') {
            const keepAlive = setInterval(() => {}, 1000);
            process.on('SIGTERM', () => {
              setTimeout(() => {
                mkdirSync(dirname(${JSON.stringify(routeTypesPath)}), {recursive: true});
                writeFileSync(${JSON.stringify(routeTypesPath)}, 'export type Routes = {};\\n');
                clearInterval(keepAlive);
                process.exit(0);
              }, 250);
            });
            writeFileSync(${JSON.stringify(startedPath)}, String(process.pid));
          }
        `,
      );

      const controller = new AbortController();
      const records: CodegenWatchRecord[] = [];
      let stopped = false;
      const running = watchCodegen(
        {rootDirectory, configFilePath},
        controller.signal,
        (record) => records.push(record),
      ).finally(() => {
        stopped = true;
      });

      let typegenPid: number | undefined;
      try {
        await vi.waitFor(
          async () => {
            expect(await fileExists(startedPath)).toBe(true);
          },
          {timeout: 10000},
        );
        typegenPid = Number((await readFile(startedPath)).trim());
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(stopped).toBe(false);
        await running;
        expect(await waitForProcessExit(typegenPid)).toBe(true);
      } finally {
        controller.abort();
        await running.catch(() => {});
        if (typegenPid !== undefined && isProcessAlive(typegenPid)) {
          try {
            process.kill(typegenPid, 'SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }

      expect(stopped).toBe(true);
      expect(await fileExists(routeTypesPath)).toBe(true);
      expect(await fileExists(joinPath(rootDirectory, 'generated.ts'))).toBe(
        false,
      );
      expect(records).toEqual([{type: 'generation-started', cycle: 1}]);
    });
  },
  20000,
);

it.skipIf(process.platform === 'win32')(
  'escalates to SIGKILL when react-router typegen ignores SIGTERM on abort',
  async () => {
    await inTemporaryDirectory(async (rootDirectory) => {
      const configFilePath = joinPath(rootDirectory, 'codegen.ts');
      const startedPath = joinPath(rootDirectory, 'typegen-started.pid');
      await writeFile(
        configFilePath,
        `export default {
          schema: 'type Query { hello: String }',
          pluginLoader: async () => ({plugin: () => 'export type Generated = string;'}),
          generates: {'generated.ts': {plugins: ['fixture']}},
        };`,
      );
      await createFakeReactRouterBin(
        rootDirectory,
        `
          const {writeFileSync} = require('node:fs');

          const command = process.argv[2];
          if (command === '--version') {
            process.stdout.write('7.0.0\\n');
            process.exit(0);
          }

          if (command === 'typegen') {
            setInterval(() => {}, 1000);
            process.on('SIGTERM', () => {});
            writeFileSync(${JSON.stringify(startedPath)}, String(process.pid));
          }
        `,
      );

      const controller = new AbortController();
      const records: CodegenWatchRecord[] = [];
      const running = watchCodegen(
        {rootDirectory, configFilePath},
        controller.signal,
        (record) => records.push(record),
      );

      let typegenPid: number | undefined;
      try {
        await vi.waitFor(
          async () => {
            expect(await fileExists(startedPath)).toBe(true);
          },
          {timeout: 10000},
        );
        typegenPid = Number((await readFile(startedPath)).trim());
        controller.abort();
        await running;
        expect(await waitForProcessExit(typegenPid)).toBe(true);
      } finally {
        controller.abort();
        await running.catch(() => {});
        if (typegenPid !== undefined && isProcessAlive(typegenPid)) {
          try {
            process.kill(typegenPid, 'SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }

      expect(await fileExists(joinPath(rootDirectory, 'generated.ts'))).toBe(
        false,
      );
      expect(records).toEqual([{type: 'generation-started', cycle: 1}]);
    });
  },
  20000,
);
