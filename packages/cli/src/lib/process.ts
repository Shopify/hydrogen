import {
  exec,
  spawn,
  type ExecOptionsWithStringEncoding,
} from 'node:child_process';
import {promisify} from 'node:util';

const execPromisified = promisify(exec);

const ABORT_KILL_GRACE_MS = 3000;

function createAbortError(cause?: unknown): Error {
  const error = new Error('The operation was aborted', {cause});
  error.name = 'AbortError';
  return error;
}

type ExecAsyncOptions = Omit<ExecOptionsWithStringEncoding, 'encoding'> & {
  encoding?: BufferEncoding;
  signal?: AbortSignal;
};

function execWithSignal(
  command: string,
  options: ExecAsyncOptions & {signal: AbortSignal},
): Promise<{stdout: string; stderr: string}> {
  const {signal, ...execOptions} = options;
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }

  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn(command, {
      cwd: execOptions.cwd,
      env: execOptions.env,
      shell: execOptions.shell ?? true,
      detached: useProcessGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const killTarget = (killSignal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        if (useProcessGroup) {
          process.kill(-child.pid, killSignal);
        } else {
          child.kill(killSignal);
        }
      } catch {
        // Process or process group already exited.
      }
    };

    const cleanup = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      signal.removeEventListener('abort', onAbort);
      process.removeListener('exit', killOnParentExit);
    };

    const killOnParentExit = () => {
      killTarget('SIGKILL');
    };

    const onAbort = () => {
      if (aborted || settled) return;
      aborted = true;
      killTarget('SIGTERM');
      killTimer = setTimeout(() => {
        killTarget('SIGKILL');
      }, ABORT_KILL_GRACE_MS);
      killTimer.unref();
    };

    signal.addEventListener('abort', onAbort, {once: true});
    process.once('exit', killOnParentExit);

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    // Wait for 'close' rather than rejecting immediately on abort so the child
    // process group finishes any active file writes and exits before callers
    // report shutdown complete.
    child.once('close', (code, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        reject(createAbortError(signal.reason));
        return;
      }
      if (code === 0) {
        resolve({stdout, stderr});
        return;
      }
      const error = Object.assign(
        new Error(`Command failed: ${command}${stderr ? `\n${stderr}` : ''}`),
        {code, signal: exitSignal, stdout, stderr},
      );
      reject(error);
    });
  });
}

export function execAsync(
  command: string,
  options?: ExecAsyncOptions,
): Promise<{stdout: string; stderr: string}> {
  if (options?.signal) {
    return execWithSignal(command, {...options, signal: options.signal});
  }
  return execPromisified(command, {encoding: 'utf8', ...options});
}

export function supressNodeExperimentalWarnings() {
  const warningListener = process.listeners('warning')[0]!;
  if (warningListener) {
    process.removeAllListeners('warning');
    process.prependListener('warning', (warning) => {
      if (warning.name != 'ExperimentalWarning') {
        warningListener(warning);
      }
    });
  }
}
