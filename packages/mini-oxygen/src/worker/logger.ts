import {basename, dirname, isAbsolute, resolve} from 'node:path';
import {readFile, realpath} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {PassThrough, type Readable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {type Protocol} from 'devtools-protocol';
import {SourceMapConsumer} from 'source-map';
import {parse as parseStackTrace} from 'stack-trace';
import type {
  ErrorProperties,
  InspectorConnection,
  MessageData,
} from './inspector.js';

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

/**
 * Adds event listeners for console messages and exceptions to the inspector connection.
 * Used when debugging (`debug: true`) is enabled so inspector-only terminal features
 * (such as `console.table`, rich object previews, and `Error.cause`) remain available.
 * @param inspector
 */
export function addInspectorConsoleLogger(inspector: InspectorConnection) {
  inspector.ws.addEventListener('message', async (event) => {
    try {
      if (typeof event.data !== 'string') {
        // We should never get here, but who knows...
        console.error('Unrecognised devtools event:', event);
        return;
      }

      const evt = JSON.parse(event.data) as MessageData;
      inspector.cleanupMessageQueue(evt);

      if (evt.method === 'Runtime.consoleAPICalled') {
        await logConsoleMessage(evt.params, inspector);
      } else if (evt.method === 'Runtime.exceptionThrown') {
        console.error(
          await createErrorFromException(
            evt.params.exceptionDetails,
            inspector,
          ),
        );
      }
    } catch (error) {
      console.error(error);
    }
  });
}

/**
 * Creates an Error instance in the Node.js process from an unhandled exception in workerd.
 * @param exceptionDetails
 * @param inspector
 * @returns Resolves to an actual Error instance with stack trace and message.
 */
export async function createErrorFromException(
  exceptionDetails: Protocol.Runtime.ExceptionDetails,
  inspector: InspectorConnection,
) {
  const errorProperties: ErrorProperties = {};

  const sourceMapConsumer = await inspector.getSourceMapConsumer();
  if (sourceMapConsumer !== undefined) {
    // Create the lines for the exception details log
    const message = exceptionDetails.exception?.description?.split('\n')[0];
    const stack = exceptionDetails.stackTrace?.callFrames;
    const formatted = formatStructuredError(sourceMapConsumer, message, stack);

    errorProperties.message = exceptionDetails.text;
    errorProperties.stack = formatted;
  } else {
    errorProperties.message =
      exceptionDetails.text +
      ' ' +
      (exceptionDetails.exception?.description ?? '');
  }

  return inspector.reconstructError(
    errorProperties,
    exceptionDetails.exception,
  );
}

/**
 * Creates an Error instance in the Node.js process from a logged error in workerd.
 * @param ro RemoteObject representing the error logged.
 * @param inspector
 * @returns Resolves to an actual Error instance with stack trace and message.
 */
export async function createErrorFromLog(
  ro: Protocol.Runtime.RemoteObject,
  inspector: InspectorConnection,
) {
  if (ro.subtype !== 'error') {
    throw new Error('Not an error object');
  }

  const description = ro.preview?.description ?? ro.description;
  const previewMessage = ro.preview?.properties.find(
    ({name}) => name === 'message',
  )?.value;
  const previewStack = ro.preview?.properties.find(
    ({name}) => name === 'stack',
  )?.value;

  const errorProperties = {
    message:
      typeof description === 'string'
        ? description
            .split('\n')
            .filter((line) => !STACK_FRAME_LINE_REGEX.test(line))
            .join('\n')
        : typeof previewMessage === 'string'
          ? previewMessage
          : '',
    stack:
      typeof description === 'string'
        ? description
        : typeof previewStack === 'string'
          ? previewStack
          : undefined,
    cause: ro.preview?.properties.find(({name}) => name === 'cause')
      ?.value as unknown,
  } satisfies ErrorProperties;

  // Even though we have gathered all the properties, they are likely
  // truncated so we need to fetch their full version.
  return inspector.reconstructError(errorProperties, ro);
}

const mapConsoleAPIMessageTypeToConsoleMethod: {
  [key in Protocol.Runtime.ConsoleAPICalledEvent['type']]: Exclude<
    keyof Console,
    'Console'
  >;
} = {
  log: 'log',
  debug: 'debug',
  info: 'info',
  warning: 'warn',
  error: 'error',
  dir: 'dir',
  dirxml: 'dirxml',
  table: 'table',
  trace: 'trace',
  clear: 'clear',
  count: 'count',
  assert: 'assert',
  profile: 'profile',
  profileEnd: 'profileEnd',
  timeEnd: 'timeEnd',
  startGroup: 'group',
  startGroupCollapsed: 'groupCollapsed',
  endGroup: 'groupEnd',
};

/**
 * Converts a serialized DevTools console event into arguments suitable for
 * Node's console methods and invokes the matching console method.
 */
async function logConsoleMessage(
  evt: Protocol.Runtime.ConsoleAPICalledEvent,
  inspector: InspectorConnection,
) {
  const args: Array<string | Error> = [];
  for (const ro of evt.args) {
    switch (ro.type) {
      case 'string':
      case 'number':
      case 'boolean':
      case 'undefined':
      case 'symbol':
      case 'bigint':
        // Simple types are just pushed as-is
        args.push(ro.value);
        break;
      case 'function':
        // Functions are displayed as "[Function: <name>]"
        args.push(`[Function: ${ro.description ?? '<no-description>'}]`);
        break;
      case 'object':
        if (!ro.preview && ro.subtype === 'error') {
          args.push(await createErrorFromLog(ro, inspector));
        } else if (!ro.preview) {
          args.push(
            ro.subtype === 'null'
              ? 'null'
              : (ro.description ?? '<no-description>'),
          );
        } else {
          if (ro.preview.description) args.push(ro.preview.description);

          switch (ro.preview.subtype) {
            case 'array':
              args.push(
                '[ ' +
                  ro.preview.properties
                    .map(({value}) => {
                      return value;
                    })
                    .join(', ') +
                  (ro.preview.overflow ? '...' : '') +
                  ' ]',
              );

              break;
            case 'weakmap':
            case 'map':
              ro.preview.entries === undefined
                ? args.push('{}')
                : args.push(
                    '{\n' +
                      ro.preview.entries
                        .map(({key, value}) => {
                          return `  ${key?.description ?? '<unknown>'} => ${
                            value.description
                          }`;
                        })
                        .join(',\n') +
                      (ro.preview.overflow ? '\n  ...' : '') +
                      '\n}',
                  );

              break;
            case 'weakset':
            case 'set':
              ro.preview.entries === undefined
                ? args.push('{}')
                : args.push(
                    '{ ' +
                      ro.preview.entries
                        .map(({value}) => {
                          return `${value.description}`;
                        })
                        .join(', ') +
                      (ro.preview.overflow ? ', ...' : '') +
                      ' }',
                  );
              break;
            case 'regexp':
              break;
            case 'date':
              break;
            case 'generator':
              args.push(ro.preview?.properties[0]?.value || '');
              break;
            case 'promise':
              if (ro.preview?.properties[0]?.value === 'pending') {
                args.push(`{<${ro.preview.properties[0].value}>}`);
              } else {
                args.push(
                  `{<${ro.preview?.properties[0]?.value}>: ${ro.preview?.properties[1]?.value}}`,
                );
              }
              break;
            case 'node':
            case 'iterator':
            case 'proxy':
            case 'typedarray':
            case 'arraybuffer':
            case 'dataview':
            case 'webassemblymemory':
            case 'wasmvalue':
              break;
            case 'error': {
              const error = await createErrorFromLog(ro, inspector);
              // Replace its description in args
              args.splice(-1, 1, error);

              break;
            }
            default:
              args.push(
                '{\n' +
                  ro.preview.properties
                    .map(({name, value}) => {
                      return `  ${name}: ${value}`;
                    })
                    .join(',\n') +
                  (ro.preview.overflow ? '\n  ...' : '') +
                  '\n}',
              );
          }
        }
        break;
      default:
        args.push(ro.description || ro.unserializableValue || '🦋');
        break;
    }
  }

  const method = mapConsoleAPIMessageTypeToConsoleMethod[evt.type];

  if (method in console) {
    switch (method) {
      case 'dir':
        console.dir(args);
        break;
      case 'table':
        console.table(args);
        break;
      default:
        // @ts-expect-error
        console[method].apply(console, args);
        break;
    }
  } else {
    console.warn(`Unsupported console method: ${method}`);
    console.warn('console event:', evt);
  }
}

/**
 * Converts a structured-error to a friendly, source-mapped error string.
 * @param sourceMapConsumer source-map to use for mapping locations
 * @param message first line of stack trace (e.g. `Error: message`)
 * @param frames structured stack entries for error location
 */
export function formatStructuredError(
  sourceMapConsumer: SourceMapConsumer,
  message?: string,
  frames?: Protocol.Runtime.CallFrame[],
): string {
  const lines: string[] = [];
  if (message !== undefined) lines.push(message);
  // Pass each of the callframes into the consumer, and format the error
  frames?.forEach(({functionName, lineNumber, columnNumber}, i) => {
    try {
      if (typeof lineNumber === 'number') {
        // `Protocol.Runtime.CallFrame` uses 0-indexed line and column
        // numbers, whereas `source-map` expects 1-indexing for lines and
        // 0-indexing for columns;
        const pos = sourceMapConsumer.originalPositionFor({
          line: lineNumber + 1,
          column: columnNumber,
        });

        // Print out line which caused error:
        if (i === 0 && pos.source && pos.line !== null) {
          const fileSource = sourceMapConsumer.sourceContentFor(pos.source);
          const fileSourceLine = fileSource?.split('\n')[pos.line - 1] || '';
          lines.push(fileSourceLine.trim());

          // If we have a column, we can mark the position underneath
          if (pos.column) {
            const leadingIndent = Math.max(0, fileSourceLine.search(/\S/));
            lines.push(
              `${' '.repeat(Math.max(0, pos.column - leadingIndent))}^`,
            );
          }
        }

        // From the way esbuild implements the "names" field:
        // > To save space, the original name is only recorded when it's different from the final name.
        // however, source-map consumer does not handle this
        if (pos && pos.line !== null && pos.column !== null) {
          const convertedFnName = pos.name || functionName || '';
          const convertedLocation = `${pos.source}:${pos.line}:${pos.column + 1}`;

          if (convertedFnName === '') {
            lines.push(`    at ${convertedLocation}`);
          } else {
            lines.push(`    at ${convertedFnName} (${convertedLocation})`);
          }
        }
      }
    } catch {
      // Line failed to parse through the sourcemap consumer
      // We should handle this better
    }
  });

  return lines.join('\n');
}

/**
 * Converts an unstructured-stack to a friendly, source-mapped error string.
 * @param sourceMapConsumer source-map to use for mapping locations
 * @param stack string stack trace from `Error#stack`
 */
export function formatStack(
  sourceMapConsumer: SourceMapConsumer,
  stack: string,
) {
  if (typeof stack !== 'string') {
    return String(stack);
  }

  const message = stack.split('\n')[0];
  // `stack-trace` requires an object with a `stack` property:
  // https://github.com/felixge/node-stack-trace/blob/ba06dcdb50d465cd440d84a563836e293b360427/index.js#L21-L23
  const callSites = parseStackTrace({stack} as Error);
  const frames = callSites.map<Protocol.Runtime.CallFrame>((site) => ({
    functionName: site.getFunctionName() ?? '',
    // `Protocol.Runtime.CallFrame`s line numbers are 0-indexed, hence `- 1`
    lineNumber: (site.getLineNumber() ?? 1) - 1,
    columnNumber: site.getColumnNumber() ?? 1,
    // Unused by `formattedError`
    scriptId: '',
    url: '',
  }));

  return formatStructuredError(sourceMapConsumer, message, frames);
}
