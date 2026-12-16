import {spawn} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {symlink} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import type {Config, Hook} from '@oclif/core';
import {build} from 'esbuild';
import {inTemporaryDirectory, writeFile} from '@shopify/cli-kit/node/fs';
import {joinPath} from '@shopify/cli-kit/node/path';
import {expect, it, vi} from 'vitest';
import hook from './init.js';

it('leaves project validation to the command lifecycle', async () => {
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('process.exit');
  });
  const context: Hook.Context = {
    config: {} as Config,
    debug: vi.fn(),
    error: vi.fn(),
    exit: vi.fn(),
    log: vi.fn(),
    warn: vi.fn(),
  };
  try {
    await hook.call(context, {
      id: 'hydrogen:build',
      argv: ['--json'],
      config: context.config,
      context,
    });
    expect(exit).not.toHaveBeenCalled();
  } finally {
    exit.mockRestore();
  }
});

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

function killIfAlive(pid: number | undefined) {
  if (pid === undefined || !isProcessAlive(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Process exited between the liveness check and SIGKILL.
  }
}

async function runRespawnFixture(
  directory: string,
  env: Record<string, string>,
  onReady?: (parentPid: number, childPid: number) => void,
) {
  const cliDirectory = fileURLToPath(new URL('../../', import.meta.url));
  await symlink(
    joinPath(cliDirectory, 'node_modules'),
    joinPath(directory, 'node_modules'),
    'junction',
  );
  const sourceDirectory = joinPath(cliDirectory, 'src');
  const stoppedMarkerPath = joinPath(directory, 'stopped-marker');
  const forwardedSignalsPath = joinPath(directory, 'forwarded-signals.json');
  await build({
    stdin: {
      contents: `
        export {default as hook} from ${JSON.stringify(joinPath(sourceDirectory, 'hooks/init.ts'))};
        export {runWatchCommand} from ${JSON.stringify(joinPath(sourceDirectory, 'lib/watch.ts'))};
      `,
      resolveDir: cliDirectory,
    },
    outfile: joinPath(directory, 'runtime.mjs'),
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
  });
  await writeFile(
    joinPath(directory, 'runner.mjs'),
    `
      import {ChildProcess} from 'node:child_process';
      import {writeFileSync} from 'node:fs';
      import {hook, runWatchCommand} from './runtime.mjs';

      // Safety net so a fixture process can never linger if the test runner dies.
      setTimeout(() => process.exit(1), 30000).unref();

      const isParent = !process.execArgv.includes('--experimental-vm-modules');
      if (isParent && process.env.TEST_PLATFORM) {
        Object.defineProperty(process, 'platform', {
          value: process.env.TEST_PLATFORM,
          configurable: true,
        });
      }

      if (isParent && process.env.TEST_BAD_ARGV0) {
        process.argv[0] = process.env.TEST_BAD_ARGV0;
      }

      if (isParent) {
        const forwardedSignals = [];
        const originalKill = ChildProcess.prototype.kill;
        writeFileSync(
          ${JSON.stringify(forwardedSignalsPath)},
          JSON.stringify(forwardedSignals),
        );
        ChildProcess.prototype.kill = function (signal) {
          forwardedSignals.push(signal ?? null);
          writeFileSync(
            ${JSON.stringify(forwardedSignalsPath)},
            JSON.stringify(forwardedSignals),
          );
          return originalKill.call(this, signal);
        };
      }

      const hostMode = process.env.TEST_HOST_MODE;
      if (isParent || process.env.TEST_HANG_ON_SIGNAL !== '1') {
        if (hostMode === 'shopify-cli') {
          let shutdownRequested = false;
          for (const signal of ['SIGINT', 'SIGTERM', 'SIGQUIT']) {
            process.on(signal, () => {
              if (shutdownRequested) return;
              shutdownRequested = process.emit('shopify:signal', signal);
              if (!shutdownRequested) {
                if (isParent) {
                  process.stderr.write('UNCLAIMED_SIGNAL:' + signal + '\\n');
                }
                process.exit(1);
              }
            });
          }
        } else if (hostMode === 'legacy-cli') {
          process.on('SIGINT', () => process.exit(1));
          process.on('SIGTERM', () => process.exit(1));
        }
      }

      const context = {
        config: {},
        debug() {},
        error() {},
        exit() {},
        log() {},
        warn() {},
      };

      await hook.call(context, {
        id: 'hydrogen:debug:cpu',
        argv: ['--json'],
        config: context.config,
        context,
      });

      if (process.env.TEST_EXIT_CODE !== undefined) {
        process.stdout.write(JSON.stringify({type: 'exiting', pid: process.pid}) + '\\n');
        process.exit(Number(process.env.TEST_EXIT_CODE));
      }

      if (process.env.TEST_IGNORE_WATCH === '1') {
        const keepAlive = setInterval(() => {}, 1000);
        process.stdout.write(JSON.stringify({type: 'ready', pid: process.pid}) + '\\n');
        await new Promise(() => {});
        clearInterval(keepAlive);
      }

      if (process.env.TEST_HANG_ON_SIGNAL === '1') {
        const keepAlive = setInterval(() => {}, 1000);
        process.on('SIGTERM', () => {});
        process.on('SIGINT', () => {});
        process.stdout.write(JSON.stringify({type: 'ready', pid: process.pid}) + '\\n');
        await new Promise(() => {});
        clearInterval(keepAlive);
      }

      await runWatchCommand(async (signal) => {
        const keepAlive = setInterval(() => {}, 1000);
        process.stdout.write(JSON.stringify({type: 'ready', pid: process.pid}) + '\\n');
        try {
          await new Promise((resolve) =>
            signal.addEventListener('abort', () => resolve(), {once: true}),
          );
          await new Promise((resolve) => setTimeout(resolve, 100));
          writeFileSync(${JSON.stringify(stoppedMarkerPath)}, String(process.pid));
          process.stdout.write(
            JSON.stringify({type: 'watch-stopped', pid: process.pid}) + '\\n',
          );
        } finally {
          clearInterval(keepAlive);
        }
      });
    `,
  );

  const child = spawn(process.execPath, [joinPath(directory, 'runner.mjs')], {
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      SHOPIFY_UNIT_TEST: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let lineBuffer = '';
  let stderr = '';
  let readyHandled = false;
  let spawnedChildPid: number | undefined;
  let childAliveAtParentExit: boolean | undefined;
  let stoppedMarkerAtParentExit: boolean | undefined;
  let parseError: Error | undefined;
  let completed = false;
  const records: Array<{type: string; pid: number}> = [];

  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  child.stdout.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stdout += text;
    lineBuffer += text;
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let record: {type: string; pid: number};
      try {
        record = JSON.parse(line) as {type: string; pid: number};
      } catch (error) {
        parseError = new Error(
          `Non-JSON fixture stdout line ${JSON.stringify(line)}: ${String(error)}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        );
        return;
      }
      records.push(record);
      if (record.type === 'ready' && !readyHandled) {
        readyHandled = true;
        spawnedChildPid = record.pid;
        onReady?.(child.pid!, record.pid);
      }
    }
  });

  // Check child state on the parent's own 'exit' event rather than 'close',
  // because 'close' waits until every process holding the inherited stdout
  // pipe has exited and would hide a parent exiting before the child.
  child.once('exit', () => {
    stoppedMarkerAtParentExit = existsSync(stoppedMarkerPath);
    if (spawnedChildPid !== undefined) {
      childAliveAtParentExit = isProcessAlive(spawnedChildPid);
    }
  });

  try {
    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        killIfAlive(spawnedChildPid);
        child.kill('SIGKILL');
        reject(
          new Error(
            `Timed out waiting for respawned CLI to exit.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
      }, 10000);
      child.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once('close', (code, signal) => {
        clearTimeout(timeout);
        resolve({code, signal});
      });
    });

    if (parseError) throw parseError;

    const forwardedSignals: Array<string | null> = existsSync(
      forwardedSignalsPath,
    )
      ? (JSON.parse(readFileSync(forwardedSignalsPath, 'utf8')) as Array<
          string | null
        >)
      : [];

    completed = true;
    return {
      ...result,
      stdout,
      stderr,
      records,
      parentPid: child.pid!,
      childAliveAtParentExit,
      stoppedMarkerAtParentExit,
      forwardedSignals,
    };
  } finally {
    if (!completed) {
      killIfAlive(spawnedChildPid);
    }
  }
}

it.skipIf(process.platform === 'win32').each([
  ['shopify-cli', 'SIGTERM', 143],
  ['shopify-cli', 'SIGINT', 130],
  ['legacy-cli', 'SIGTERM', 143],
  ['legacy-cli', 'SIGINT', 130],
  ['standalone', 'SIGTERM', 143],
  ['standalone', 'SIGINT', 130],
] as const)(
  'forwards %s %s to the respawned watcher until it stops cleanly',
  async (hostMode, signal, expectedCode) => {
    await inTemporaryDirectory(async (directory) => {
      let childPid: number | undefined;
      const result = await runRespawnFixture(
        directory,
        {TEST_HOST_MODE: hostMode},
        (parentPid, spawnedChildPid) => {
          childPid = spawnedChildPid;
          process.kill(parentPid, signal);
        },
      );

      expect(result.code, result.stdout + '\n' + result.stderr).toBe(
        expectedCode,
      );
      expect(result.stderr).not.toContain('UNCLAIMED_SIGNAL:');
      expect(result.forwardedSignals).toEqual([signal]);
      expect(result.stoppedMarkerAtParentExit).toBe(true);
      expect(result.childAliveAtParentExit).toBe(false);
      expect(childPid).toBeDefined();
      expect(childPid).not.toBe(result.parentPid);
      expect(result.records).toEqual([
        {type: 'ready', pid: childPid},
        {type: 'watch-stopped', pid: childPid},
      ]);
      expect(isProcessAlive(childPid!)).toBe(false);
    });
  },
  20000,
);

it.skipIf(process.platform === 'win32').each([
  ['shopify-cli', 1],
  ['standalone', 131],
] as const)(
  'forwards %s SIGQUIT to the respawned child and waits for exit',
  async (hostMode, expectedCode) => {
    await inTemporaryDirectory(async (directory) => {
      let childPid: number | undefined;
      const result = await runRespawnFixture(
        directory,
        {TEST_HOST_MODE: hostMode},
        (parentPid, spawnedChildPid) => {
          childPid = spawnedChildPid;
          process.kill(parentPid, 'SIGQUIT');
        },
      );

      expect(result.code, result.stdout + '\n' + result.stderr).toBe(
        expectedCode,
      );
      expect(result.stderr).not.toContain('UNCLAIMED_SIGNAL:');
      expect(result.forwardedSignals).toEqual(['SIGQUIT']);
      expect(result.childAliveAtParentExit).toBe(false);
      expect(childPid).toBeDefined();
      expect(isProcessAlive(childPid!)).toBe(false);
    });
  },
  20000,
);

it.skipIf(process.platform === 'win32')(
  'forwards a subsequent identical signal after the same-tick dedup window clears',
  async () => {
    await inTemporaryDirectory(async (directory) => {
      let childPid: number | undefined;
      const result = await runRespawnFixture(
        directory,
        {TEST_HOST_MODE: 'shopify-cli'},
        (parentPid, spawnedChildPid) => {
          childPid = spawnedChildPid;
          process.kill(parentPid, 'SIGINT');
          setTimeout(() => {
            if (isProcessAlive(parentPid)) {
              process.kill(parentPid, 'SIGINT');
            }
          }, 30);
        },
      );

      expect(result.code, result.stdout + '\n' + result.stderr).toBe(130);
      expect(result.stderr).not.toContain('UNCLAIMED_SIGNAL:');
      expect(result.forwardedSignals).toEqual(['SIGINT', 'SIGINT']);
      expect(result.stoppedMarkerAtParentExit).toBe(true);
      expect(result.childAliveAtParentExit).toBe(false);
      expect(childPid).toBeDefined();
      expect(isProcessAlive(childPid!)).toBe(false);
    });
  },
  20000,
);

it.skipIf(process.platform === 'win32')(
  'does not call child.kill(SIGINT) on Windows while waiting for the child to stop',
  async () => {
    await inTemporaryDirectory(async (directory) => {
      let childPid: number | undefined;
      const result = await runRespawnFixture(
        directory,
        {TEST_HOST_MODE: 'shopify-cli', TEST_PLATFORM: 'win32'},
        (parentPid, spawnedChildPid) => {
          childPid = spawnedChildPid;
          // Simulate Windows console Ctrl+C delivering SIGINT to both parent and child.
          process.kill(parentPid, 'SIGINT');
          process.kill(spawnedChildPid, 'SIGINT');
        },
      );

      expect(result.code, result.stdout + '\n' + result.stderr).toBe(130);
      expect(result.stderr).not.toContain('UNCLAIMED_SIGNAL:');
      expect(result.forwardedSignals).toEqual([]);
      expect(result.stoppedMarkerAtParentExit).toBe(true);
      expect(result.childAliveAtParentExit).toBe(false);
      expect(childPid).toBeDefined();
      expect(result.records).toEqual([
        {type: 'ready', pid: childPid},
        {type: 'watch-stopped', pid: childPid},
      ]);
      expect(isProcessAlive(childPid!)).toBe(false);
    });
  },
  20000,
);

it.skipIf(process.platform === 'win32')(
  'still forwards SIGTERM on Windows',
  async () => {
    await inTemporaryDirectory(async (directory) => {
      let childPid: number | undefined;
      const result = await runRespawnFixture(
        directory,
        {TEST_HOST_MODE: 'shopify-cli', TEST_PLATFORM: 'win32'},
        (parentPid, spawnedChildPid) => {
          childPid = spawnedChildPid;
          process.kill(parentPid, 'SIGTERM');
        },
      );

      expect(result.code, result.stdout + '\n' + result.stderr).toBe(143);
      expect(result.stderr).not.toContain('UNCLAIMED_SIGNAL:');
      expect(result.forwardedSignals).toEqual(['SIGTERM']);
      expect(result.stoppedMarkerAtParentExit).toBe(true);
      expect(result.childAliveAtParentExit).toBe(false);
      expect(childPid).toBeDefined();
      expect(isProcessAlive(childPid!)).toBe(false);
    });
  },
  20000,
);

it('propagates normal exit codes from the respawned process', async () => {
  await inTemporaryDirectory(async (directory) => {
    const result = await runRespawnFixture(directory, {
      TEST_HOST_MODE: 'shopify-cli',
      TEST_EXIT_CODE: '42',
    });

    expect(result.code, result.stdout + '\n' + result.stderr).toBe(42);
    expect(result.forwardedSignals).toEqual([]);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.type).toBe('exiting');
    expect(result.records[0]?.pid).not.toBe(result.parentPid);
  });
}, 20000);

it('exits with code 1 when respawning fails with a spawn error', async () => {
  await inTemporaryDirectory(async (directory) => {
    const result = await runRespawnFixture(directory, {
      TEST_HOST_MODE: 'shopify-cli',
      TEST_BAD_ARGV0: joinPath(directory, 'missing-node-binary'),
    });

    expect(result.code, result.stdout + '\n' + result.stderr).toBe(1);
    expect(result.records).toEqual([]);
  });
}, 20000);

it.skipIf(process.platform === 'win32')(
  'maps direct signal termination of the respawned child to 128 + signal',
  async () => {
    await inTemporaryDirectory(async (directory) => {
      let childPid: number | undefined;
      const result = await runRespawnFixture(
        directory,
        {TEST_HOST_MODE: 'standalone', TEST_IGNORE_WATCH: '1'},
        (parentPid, spawnedChildPid) => {
          childPid = spawnedChildPid;
          process.kill(parentPid, 'SIGTERM');
        },
      );

      expect(result.code, result.stdout + '\n' + result.stderr).toBe(143);
      expect(result.forwardedSignals).toEqual(['SIGTERM']);
      expect(result.childAliveAtParentExit).toBe(false);
      expect(childPid).toBeDefined();
      expect(isProcessAlive(childPid!)).toBe(false);
    });
  },
  20000,
);

it.skipIf(process.platform === 'win32')(
  'kills a hung child with SIGKILL when the parent cleanup timeout force-exits',
  async () => {
    await inTemporaryDirectory(async (directory) => {
      let childPid: number | undefined;
      const result = await runRespawnFixture(
        directory,
        {TEST_HOST_MODE: 'legacy-cli', TEST_HANG_ON_SIGNAL: '1'},
        (parentPid, spawnedChildPid) => {
          childPid = spawnedChildPid;
          process.kill(parentPid, 'SIGTERM');
        },
      );

      expect(result.code, result.stdout + '\n' + result.stderr).toBe(1);
      expect(result.forwardedSignals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(childPid).toBeDefined();
      expect(await waitForProcessExit(childPid!)).toBe(true);
    });
  },
  20000,
);
