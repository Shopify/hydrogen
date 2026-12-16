import {basename, dirname, isAbsolute, resolve} from 'node:path';
import {readFile, realpath} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {PassThrough, type Readable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {SourceMapConsumer} from 'source-map';
import {parse as parseStackTrace} from 'stack-trace';

export interface WorkerException {
  name?: string;
  message?: string;
  stack?: string;
  timestamp?: number;
}

export interface RuntimeLoggerSourceMap {
  sourceMapPath: string;
  scriptPath?: string;
}

interface LoadedSourceMap {
  consumer: SourceMapConsumer;
  bundlePaths: Set<string>;
}

interface StructuredLogEntry {
  timestamp: number;
  level: string;
  message: string;
}

type ConsoleLogMethod = 'log' | 'debug' | 'info' | 'warn' | 'error';

const CONSOLE_LEVEL_MAP: Record<string, ConsoleLogMethod> = {
  log: 'log',
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  warning: 'warn',
  error: 'error',
};

const STACK_FRAME_LINE_REGEX = /^\s+at\s/;
const ERROR_HEADER_REGEX = /^([A-Za-z_$][\w$]*)(?:: ([\s\S]*))?$/;

export type RuntimeLogger = ReturnType<typeof createRuntimeLogger>;

/**
 * Ingests structured logs and uncaught exceptions from workerd without
 * requiring an open CDP inspector socket, applying source maps to error stack
 * traces when a source map file is available.
 */
export function createRuntimeLogger(initialSourceMap: RuntimeLoggerSourceMap) {
  let isDisposed = false;
  let sourceMapTarget = initialSourceMap;
  let sourceMapAbortController = new AbortController();
  let loadedSourceMapPromise: Promise<LoadedSourceMap | undefined> | undefined;
  let logQueue = Promise.resolve();

  function getLoadedSourceMap() {
    const {sourceMapPath, scriptPath} = sourceMapTarget;
    if (!sourceMapPath || isDisposed) {
      return Promise.resolve(undefined);
    }

    const abortController = sourceMapAbortController;

    return (loadedSourceMapPromise ??= (async () => {
      if (abortController.signal.aborted) {
        return undefined;
      }

      try {
        const mapContent = await readFile(sourceMapPath, 'utf-8');
        if (abortController.signal.aborted) return undefined;
        const map = JSON.parse(mapContent);
        map.sourceRoot = dirname(sourceMapPath);

        const [consumer, bundlePaths] = await Promise.all([
          new SourceMapConsumer(map),
          resolveBundlePaths(sourceMapPath, scriptPath, map.file),
        ]);
        if (abortController.signal.aborted) {
          consumer.destroy();
          return undefined;
        }

        abortController.signal.addEventListener(
          'abort',
          () => {
            consumer.destroy();
          },
          {once: true},
        );
        return {consumer, bundlePaths};
      } catch {
        return undefined;
      }
    })());
  }

  function enqueue(task: () => Promise<void> | void) {
    logQueue = logQueue.then(task).catch(() => {});
  }

  function handleLine(
    line: string,
    stream: 'stdout' | 'stderr',
    verbose: boolean,
  ) {
    if (!line || isDisposed) return;

    const entry = parseStructuredLogLine(line);
    if (entry) {
      const method = CONSOLE_LEVEL_MAP[entry.level] ?? 'log';
      const parsedError = parseSerializedError(entry.message);

      if (parsedError) {
        enqueue(async () => {
          const error = buildLoggedError(
            parsedError,
            await getLoadedSourceMap(),
          );
          console[method](error);
        });
      } else {
        enqueue(() => {
          console[method](entry.message);
        });
      }
      return;
    }

    if (verbose) {
      enqueue(() => {
        if (stream === 'stderr') {
          console.error(line);
        } else {
          console.log(line);
        }
      });
    }
  }

  return {
    handleRuntimeStdio(
      stdout: Readable,
      stderr?: Readable,
      {verbose = false} = {},
    ) {
      // Read both streams instead of destroying them: Miniflare buffers
      // startup output from these streams to explain why workerd failed to start.
      // workerd emits worker console.* JSON logs on stdout and runtime
      // diagnostics (including startup errors) on stderr.
      createInterface({input: stdout, crlfDelay: Infinity}).on('line', (line) =>
        handleLine(line, 'stdout', verbose),
      );
      stdout.on('error', () => {});
      if (!stderr) return;

      if (verbose) {
        createInterface({input: stderr, crlfDelay: Infinity}).on(
          'line',
          (line) => {
            if (!line || isDisposed) return;
            enqueue(() => {
              console.error(line);
            });
          },
        );
      } else {
        stderr.resume();
      }
    },

    logExceptions(exceptions: WorkerException[]) {
      if (isDisposed || exceptions.length === 0) return;

      enqueue(async () => {
        const sourceMap = await getLoadedSourceMap();

        for (const exception of exceptions) {
          const errorName = exception.name || 'Error';
          const errorMessage = exception.message ?? '';
          const error = new Error(errorMessage);
          if (errorName !== 'Error') {
            error.name = errorName;
          }

          if (exception.stack) {
            const header = errorMessage
              ? `${errorName}: ${errorMessage}`
              : errorName;
            const rawStack = `${header}\n${exception.stack}`;
            error.stack = sourceMap
              ? formatBundleStack(sourceMap, rawStack)
              : rawStack;
          }

          console.error(error);
        }
      });
    },

    reset(nextSourceMap?: RuntimeLoggerSourceMap) {
      if (nextSourceMap) {
        sourceMapTarget = nextSourceMap;
      }
      sourceMapAbortController.abort();
      sourceMapAbortController = new AbortController();
      loadedSourceMapPromise = undefined;
    },

    dispose() {
      isDisposed = true;
      sourceMapAbortController.abort();
      loadedSourceMapPromise = undefined;
    },
  };
}

export function teeReadable(
  source: Readable,
  attachPrimary: (stream: Readable) => void,
  attachSecondary: (stream: Readable) => void,
) {
  const primary = new PassThrough();
  const secondary = new PassThrough();

  attachPrimary(primary);
  attachSecondary(secondary);

  if (!primary.destroyed) {
    source.pipe(primary);
  }
  if (!secondary.destroyed) {
    source.pipe(secondary);
  }
  source.once('error', (error) => {
    if (!primary.destroyed) primary.destroy(error);
    if (!secondary.destroyed) secondary.destroy(error);
  });
}

function parseStructuredLogLine(line: string): StructuredLogEntry | undefined {
  if (!line.startsWith('{')) return undefined;

  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null) return undefined;

    const record = parsed as Record<string, unknown>;
    const rawTimestamp = record.timestamp;
    const timestamp =
      typeof rawTimestamp === 'number'
        ? rawTimestamp
        : typeof rawTimestamp === 'string' && rawTimestamp.length > 0
          ? Number(rawTimestamp)
          : NaN;
    if (
      !Number.isFinite(timestamp) ||
      typeof record.level !== 'string' ||
      typeof record.message !== 'string'
    ) {
      return undefined;
    }

    return {
      timestamp,
      level: record.level,
      message: record.message,
    };
  } catch {
    return undefined;
  }
}

interface ParsedSerializedError {
  name: string;
  message: string;
  stack: string;
  suffix: string;
}

function parseSerializedError(
  text: string,
): ParsedSerializedError | undefined {
  const lines = text.split('\n');
  const firstFrameIndex = lines.findIndex((line) =>
    STACK_FRAME_LINE_REGEX.test(line),
  );
  if (firstFrameIndex <= 0) return undefined;

  const header = lines.slice(0, firstFrameIndex).join('\n');
  const match = ERROR_HEADER_REGEX.exec(header);
  const name = match?.[1];
  if (!name) return undefined;

  const message = match[2] ?? '';
  const frameLines: string[] = [];
  let suffix = '';

  for (let i = firstFrameIndex; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    if (STACK_FRAME_LINE_REGEX.test(line)) {
      if (line.endsWith(' {')) {
        frameLines.push(line.slice(0, -2));
        suffix = ` {\n${lines.slice(i + 1).join('\n')}`;
        break;
      }
      frameLines.push(line);
    } else {
      suffix = `\n${lines.slice(i).join('\n')}`;
      break;
    }
  }

  const stack = `${header}\n${frameLines.join('\n')}`;
  const hasLocationFrame = parseStackTrace({stack} as Error).some(
    (site) => site.getLineNumber() !== null,
  );
  if (!hasLocationFrame) return undefined;

  return {
    name,
    message,
    stack,
    suffix,
  };
}

function buildLoggedError(
  parsed: ParsedSerializedError,
  sourceMap: LoadedSourceMap | undefined,
) {
  const error = new Error(parsed.message);
  if (parsed.name !== 'Error') {
    error.name = parsed.name;
  }

  const formattedStack = sourceMap
    ? formatBundleStack(sourceMap, parsed.stack)
    : parsed.stack;
  error.stack = parsed.suffix ? `${formattedStack}${parsed.suffix}` : formattedStack;

  return error;
}

async function resolveBundlePaths(
  sourceMapPath: string,
  scriptPath: string | undefined,
  mapFile: unknown,
): Promise<Set<string>> {
  const candidates: string[] = [];
  if (scriptPath) {
    candidates.push(scriptPath);
  }
  if (sourceMapPath.endsWith('.map')) {
    candidates.push(sourceMapPath.slice(0, -4));
  }
  if (typeof mapFile === 'string' && mapFile.length > 0) {
    candidates.push(resolve(dirname(sourceMapPath), mapFile));
  }

  const bundlePaths = new Set<string>();
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    bundlePaths.add(resolved);
    try {
      bundlePaths.add(await realpath(resolved));
    } catch {
      try {
        const realDir = await realpath(dirname(resolved));
        bundlePaths.add(resolve(realDir, basename(resolved)));
      } catch {
        // Ignore non-existent parent directories.
      }
    }
  }

  return bundlePaths;
}

function normalizeFrameFilePath(fileName: string | null | undefined) {
  if (!fileName) return undefined;

  if (fileName.startsWith('file://')) {
    try {
      return resolve(fileURLToPath(fileName));
    } catch {
      return undefined;
    }
  }

  if (isAbsolute(fileName)) {
    return resolve(fileName);
  }

  return undefined;
}

function formatBundleStack(
  sourceMap: LoadedSourceMap,
  rawStack: string,
): string {
  const lines = rawStack.split('\n');
  const firstFrameIndex = lines.findIndex((line) =>
    STACK_FRAME_LINE_REGEX.test(line),
  );
  if (firstFrameIndex < 0) return rawStack;

  const header = lines.slice(0, firstFrameIndex).join('\n');
  const rawFrameLines = lines.slice(firstFrameIndex);
  const outputLines: string[] = [header];
  let mappedAny = false;

  for (let i = 0; i < rawFrameLines.length; i++) {
    const rawFrameLine = rawFrameLines[i];
    if (rawFrameLine === undefined) continue;

    const mappedFrame = mapBundleFrame(sourceMap, rawFrameLine, i === 0);
    if (mappedFrame) {
      outputLines.push(...mappedFrame);
      mappedAny = true;
    } else {
      outputLines.push(rawFrameLine);
    }
  }

  return mappedAny ? outputLines.join('\n') : rawStack;
}

function mapBundleFrame(
  sourceMap: LoadedSourceMap,
  rawFrameLine: string,
  includeSourceLine: boolean,
): string[] | undefined {
  const [site] = parseStackTrace({stack: `Error\n${rawFrameLine}`} as Error);
  if (!site) return undefined;

  const frameFilePath = normalizeFrameFilePath(site.getFileName());
  if (!frameFilePath || !sourceMap.bundlePaths.has(frameFilePath)) {
    return undefined;
  }

  const lineNumber = site.getLineNumber();
  const columnNumber = site.getColumnNumber();
  if (typeof lineNumber !== 'number') {
    return undefined;
  }

  try {
    const pos = sourceMap.consumer.originalPositionFor({
      line: lineNumber,
      column: columnNumber ?? 1,
    });

    if (!pos || pos.line === null || pos.column === null) {
      return undefined;
    }

    const lines: string[] = [];
    if (includeSourceLine && pos.source) {
      const fileSource = sourceMap.consumer.sourceContentFor(pos.source);
      const fileSourceLine = fileSource?.split('\n')[pos.line - 1] || '';
      lines.push(fileSourceLine.trim());

      if (pos.column) {
        const leadingIndent = Math.max(0, fileSourceLine.search(/\S/));
        lines.push(`${' '.repeat(Math.max(0, pos.column - leadingIndent))}^`);
      }
    }

    const convertedFnName = pos.name || site.getFunctionName() || '';
    const convertedLocation = `${pos.source}:${pos.line}:${pos.column + 1}`;
    if (convertedFnName === '') {
      lines.push(`    at ${convertedLocation}`);
    } else {
      lines.push(`    at ${convertedFnName} (${convertedLocation})`);
    }

    return lines;
  } catch {
    return undefined;
  }
}
