import {spawn} from 'node:child_process';
import {constants} from 'node:os';
import type {Hook} from '@oclif/core';
import {outputDebug} from '@shopify/cli-kit/node/output';
import {isTruthy} from '@shopify/cli-kit/node/context/utilities';
import {setupResourceCleanup} from '../lib/resource-cleanup.js';

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = [
  'SIGINT',
  'SIGTERM',
  'SIGQUIT',
];

const hook: Hook<'init'> = async function (options) {
  // Check if this is a Hydrogen command to avoid running this
  // hook for commands in other plugins such as themes or apps.
  if (!options.id?.startsWith('hydrogen:') || options.id === 'hydrogen:init') {
    return;
  }

  const separatorIndex = options.argv.indexOf('--');
  const argv =
    separatorIndex < 0 ? options.argv : options.argv.slice(0, separatorIndex);
  if (
    argv.some((arg) => ['--help', '-h', '--json-schema'].includes(arg)) ||
    isTruthy(process.env.SHOPIFY_FLAG_JSON_SCHEMA)
  )
    return;

  if (
    commandNeedsVM(options.id) &&
    !process.execArgv.includes(EXPERIMENTAL_VM_MODULES_FLAG) &&
    !(process.env.NODE_OPTIONS ?? '').includes(EXPERIMENTAL_VM_MODULES_FLAG)
  ) {
    outputDebug(
      `Restarting CLI process with ${EXPERIMENTAL_VM_MODULES_FLAG} flag.`,
    );

    const exitCode = await respawnWithVmModules();
    process.exit(exitCode);
  }
};

const EXPERIMENTAL_VM_MODULES_FLAG = '--experimental-vm-modules';

function commandNeedsVM(id = '') {
  // All the commands that rely on MiniOxygen's Node sandbox:
  return id === 'hydrogen:debug:cpu';
}

function exitCodeFromSignal(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const signalNumber =
    constants.signals[signal as keyof typeof constants.signals];
  return typeof signalNumber === 'number' ? 128 + signalNumber : 1;
}

async function respawnWithVmModules(): Promise<number> {
  const [command, ...args] = process.argv;
  args.unshift(EXPERIMENTAL_VM_MODULES_FLAG);

  const child = spawn(command!, args, {stdio: 'inherit'});
  // @shopify/cli's bootstrap registers SIGINT/SIGTERM/SIGQUIT listeners before
  // hooks run and emits custom 'shopify:signal' events synchronously; claiming
  // that event prevents bootstrap from calling process.exit(1) while the child
  // flushes output.
  const processEvents: NodeJS.EventEmitter = process;
  let lastHandledViaShopifySignal: NodeJS.Signals | undefined;
  let receivedSignal: NodeJS.Signals | undefined;
  let resolvedExitCode: number | undefined;

  const killChild = (signal: NodeJS.Signals) => {
    if (
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      try {
        child.kill(signal);
      } catch {
        // Child exited between the status check and kill().
      }
    }
  };

  const forwardSignal = (signal: NodeJS.Signals) => {
    receivedSignal = signal;
    // On Windows, Ctrl+C delivers CTRL_C_EVENT to the shared console group,
    // whereas child.kill('SIGINT') calls TerminateProcess and would abort
    // the child mid-cleanup.
    if (process.platform === 'win32' && signal === 'SIGINT') {
      return;
    }
    killChild(signal);
  };

  const onShopifySignal = (signal: string) => {
    if (!FORWARDED_SIGNALS.includes(signal as NodeJS.Signals)) return;
    const typedSignal = signal as NodeJS.Signals;
    // Suppress the duplicate native process.on(signal) listener firing later
    // in the same synchronous dispatch, while clearing in a microtask so a
    // subsequent signal from the user/caller is still forwarded.
    lastHandledViaShopifySignal = typedSignal;
    queueMicrotask(() => {
      if (lastHandledViaShopifySignal === typedSignal) {
        lastHandledViaShopifySignal = undefined;
      }
    });
    forwardSignal(typedSignal);
  };

  const signalHandlers = FORWARDED_SIGNALS.map((signal) => {
    const handler = () => {
      if (lastHandledViaShopifySignal === signal) return;
      forwardSignal(signal);
    };
    return [signal, handler] as const;
  });

  // If the parent force-exits (for example on setupResourceCleanup's timeout
  // or an uncaught exception), ensure the respawned child is not orphaned.
  const killChildOnParentExit = () => {
    killChild('SIGKILL');
  };

  processEvents.on('shopify:signal', onShopifySignal);
  for (const [signal, handler] of signalHandlers) {
    process.on(signal, handler);
  }
  process.once('exit', killChildOnParentExit);

  let onChildError: ((error: Error) => void) | undefined;
  const childExited = new Promise<number>((resolve) => {
    onChildError = (error: Error) => {
      outputDebug(
        `Failed to respawn CLI with ${EXPERIMENTAL_VM_MODULES_FLAG}: ${error.message}`,
      );
      if (child.pid === undefined) {
        resolve(1);
      }
    };
    child.on('error', onChildError);
    child.once('exit', (code, signal) => {
      resolve(code ?? exitCodeFromSignal(signal));
    });
  }).then((code) => {
    resolvedExitCode = code;
    return code;
  });

  const restoreExit = setupResourceCleanup(
    async () => {
      if (!receivedSignal) {
        forwardSignal('SIGTERM');
      }
      await childExited;
    },
    () => resolvedExitCode,
  );

  try {
    return await childExited;
  } finally {
    if (onChildError) {
      child.removeListener('error', onChildError);
    }
    processEvents.removeListener('shopify:signal', onShopifySignal);
    for (const [signal, handler] of signalHandlers) {
      process.removeListener(signal, handler);
    }
    process.removeListener('exit', killChildOnParentExit);
    restoreExit();
  }
}

export default hook;
