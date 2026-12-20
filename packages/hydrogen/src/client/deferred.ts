import { getLogger } from "../core/logging";
import { createDeferPlan, typesInclude, type DeferPlan } from "./deferred-plan";
import { StorefrontApiError, type StorefrontApiErrorOptions } from "./errors";
import type { GraphQLFormattedError, StorefrontDeferredResult } from "./types";

const log = getLogger("storefront-api");
const noop = () => {};

type ResponsePath = readonly (string | number)[];
type Payload = Record<string, unknown>;
type Result = { data: unknown; errors?: GraphQLFormattedError[] };

type PendingField = {
  /** The path of the object that the field belongs to, as JSON. */
  parent: string;
  key: string;
  plan: DeferPlan;
  resolve: (result: StorefrontDeferredResult<unknown>) => void;
  reject: (error: unknown) => void;
};

/** Settles the promises of the deferred fields that a response hasn't sent yet. */
type Pending = Map<string, PendingField>;

type ReadResponseOptions = {
  /** Turns a failure while reading the body into the error that `graphql()` throws for it. */
  toRequestError: (error: unknown) => Error;
  errorOptions: StorefrontApiErrorOptions;
};

/** The streaming half of a query with `@defer`, which the client loads only for such queries. */
export type DeferredQuery = {
  /** The `accept` header that asks the Storefront API for a `multipart/mixed` response. */
  accept: string;
  /**
   * Reads the first part of a `multipart/mixed` response and returns its result, with a promise in
   * place of each deferred field. The rest of the body streams in the background and settles each
   * promise when its part arrives.
   */
  readResponse: (response: Response, options: ReadResponseOptions) => Promise<Result>;
  /**
   * Puts a settled promise in place of each deferred field of a result that the Storefront API
   * answered in one JSON body, with every deferred field inline.
   */
  resolveInline: (
    result: { data?: unknown; errors?: GraphQLFormattedError[] },
    errorOptions: StorefrontApiErrorOptions,
  ) => void;
};

/**
 * Returns the streaming half of a query, or `undefined` when the query defers nothing. Throws a
 * `StorefrontDeferRuleError` for a `@defer` that the client can't stream.
 */
export function createDeferredQuery(queryText: string): DeferredQuery | undefined {
  const plan = createDeferPlan(queryText);
  if (!plan) return undefined;

  return {
    accept: "multipart/mixed; deferSpec=20220824, application/json",
    readResponse: async (response, options) => readDeferredResponse(response, plan, options),
    resolveInline: ({ data, errors }, errorOptions) => {
      const pending: Pending = new Map();
      placeDeferredFields(data, plan, [], pending, errors);
      rejectPending(pending, notDeliveredError(errorOptions));
    },
  };
}

async function readDeferredResponse(
  response: Response,
  plan: DeferPlan,
  { toRequestError, errorOptions }: ReadResponseOptions,
): Promise<Result> {
  const parts = readParts(response, errorOptions);
  const first = await parts.next();
  if (first.done === true) {
    throw new StorefrontApiError("SFAPI ended the response before its first part", errorOptions);
  }

  const data = first.value.data ?? null;
  const errors = getErrors(first.value);
  const pending: Pending = new Map();
  placeDeferredFields(data, plan, [], pending, errors);

  if (first.value.hasNext === true && pending.size > 0) {
    void streamRemainingParts(parts, pending, toRequestError, errorOptions);
  } else {
    void parts.return(undefined);
    rejectPending(pending, notDeliveredError(errorOptions));
  }

  return errors ? { data, errors } : { data };
}

async function streamRemainingParts(
  parts: AsyncGenerator<Payload>,
  pending: Pending,
  toRequestError: (error: unknown) => Error,
  errorOptions: StorefrontApiErrorOptions,
) {
  try {
    for await (const part of parts) {
      settlePart(part, pending, errorOptions);
      if (part.hasNext !== true || pending.size === 0) break;
    }
    rejectPending(pending, notDeliveredError(errorOptions));
  } catch (error) {
    rejectPending(pending, toRequestError(error));
  }
}

function settlePart(part: Payload, pending: Pending, errorOptions: StorefrontApiErrorOptions) {
  if (Array.isArray(part.incremental)) {
    for (const item of part.incremental) settleIncrementalItem(item, pending, errorOptions);
  }

  // A later part has errors outside an incremental item only when the request failed, so the
  // errors fail every field still on its way.
  const errors = getErrors(part);
  if (!errors) return;
  for (const field of pending.values()) field.resolve({ data: null, errors });
  pending.clear();
}

function settleIncrementalItem(
  item: unknown,
  pending: Pending,
  errorOptions: StorefrontApiErrorOptions,
) {
  if (!isRecord(item) || !isResponsePath(item.path)) {
    throw new StorefrontApiError("SFAPI sent a deferred part without a path", errorOptions);
  }

  const path = item.path;
  const data = isRecord(item.data) ? item.data : null;
  const errors = getErrors(item);
  let ids = [...getDeferredKeys(path, data, errors)].map((key) => pendingId(path, key));
  // The errors name no field. Each deferred fragment has one field, but an item can't say which,
  // so every error fails every deferred field still on its way to the object.
  const errorsNameNoField = ids.length === 0 && errors !== undefined;
  if (errorsNameNoField) {
    const parent = JSON.stringify(path);
    ids = [...pending].filter(([, field]) => field.parent === parent).map(([id]) => id);
  }

  let settled = false;
  for (const id of ids) {
    const field = pending.get(id);
    if (!field) continue;

    pending.delete(id);
    settled = true;
    const fieldPath = [...path, field.key];
    const value = data?.[field.key] ?? null;
    placeDeferredFields(value, field.plan, fieldPath, pending, errors);
    field.resolve(createResult(value, errorsNameNoField ? errors : errorsUnder(errors, fieldPath)));
  }

  if (!settled) log.warn("ignored a deferred part that matches no deferred field", { path });
}

/**
 * The response keys of the deferred fields that an incremental item settles. Each deferred
 * fragment selects one field, so the item's data names it, or its errors' paths do when the
 * fragment failed.
 */
function getDeferredKeys(
  path: ResponsePath,
  data: Payload | null,
  errors: GraphQLFormattedError[] | undefined,
): Set<string> {
  if (data) return new Set(Object.keys(data));

  const keys = new Set<string>();
  for (const error of errors ?? []) {
    const key = error.path?.[path.length];
    if (typeof key === "string") keys.add(key);
  }
  return keys;
}

/**
 * Puts a promise in place of each deferred field in `value`. A field that the response already
 * holds, because the Storefront API answered it inline, gets a settled promise. Otherwise, the
 * field's promise waits in `pending` for its part.
 */
function placeDeferredFields(
  value: unknown,
  plan: DeferPlan,
  path: ResponsePath,
  pending: Pending,
  errors: GraphQLFormattedError[] | undefined,
) {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      placeDeferredFields(item, plan, [...path, index], pending, errors),
    );
    return;
  }
  if (!isRecord(value)) return;

  for (const { key, plan: child, types } of plan.fields) {
    if (typesInclude(types, value.__typename)) {
      placeDeferredFields(value[key], child, [...path, key], pending, errors);
    }
  }

  for (const { key, plan: child, types } of plan.deferred) {
    if (!typesInclude(types, value.__typename)) continue;

    const fieldPath = [...path, key];
    if (Object.hasOwn(value, key)) {
      const inline = value[key];
      placeDeferredFields(inline, child, fieldPath, pending, errors);
      setOwn(value, key, Promise.resolve(createResult(inline, errorsUnder(errors, fieldPath))));
    } else {
      // `Promise.withResolvers` is too new for some browsers that run the public client.
      let resolve: PendingField["resolve"] = noop;
      let reject: PendingField["reject"] = noop;
      const promise = new Promise<StorefrontDeferredResult<unknown>>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
      });
      // A field that the app never awaits must not report an unhandled rejection.
      promise.catch(() => {});
      setOwn(value, key, promise);
      pending.set(pendingId(path, key), {
        parent: JSON.stringify(path),
        key,
        plan: child,
        resolve,
        reject,
      });
    }
  }
}

/** Sets an own property, so a field aliased `__proto__` can't replace the object's prototype. */
function setOwn(object: Payload, key: string, value: unknown) {
  Object.defineProperty(object, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function createResult(
  data: unknown,
  errors: GraphQLFormattedError[] | undefined,
): StorefrontDeferredResult<unknown> {
  return errors && errors.length > 0 ? { data, errors } : { data };
}

/** The errors at or below `path`, or with no path. */
function errorsUnder(errors: GraphQLFormattedError[] | undefined, path: ResponsePath) {
  return errors?.filter(
    (error) => !error.path || path.every((segment, index) => error.path?.[index] === segment),
  );
}

function rejectPending(pending: Pending, error: unknown) {
  for (const field of pending.values()) field.reject(error);
  pending.clear();
}

function notDeliveredError(errorOptions: StorefrontApiErrorOptions) {
  return new StorefrontApiError(
    "SFAPI finished the response without sending this deferred field",
    errorOptions,
  );
}

function pendingId(path: ResponsePath, key: string) {
  return JSON.stringify(path) + JSON.stringify(key);
}

function getErrors(payload: Payload): GraphQLFormattedError[] | undefined {
  const { errors } = payload;
  return Array.isArray(errors) && errors.length > 0 && errors.every(isFormattedError)
    ? errors
    : undefined;
}

function isFormattedError(value: unknown): value is GraphQLFormattedError {
  return isRecord(value) && typeof value.message === "string";
}

function isResponsePath(value: unknown): value is ResponsePath {
  return (
    Array.isArray(value) &&
    value.every((segment) => typeof segment === "string" || typeof segment === "number")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HEADERS_END = encoder.encode("\r\n\r\n");
const DASH = 0x2d;

/** Yields the JSON body of each part of a `multipart/mixed` response, as soon as the part is complete. */
async function* readParts(
  response: Response,
  errorOptions: StorefrontApiErrorOptions,
): AsyncGenerator<Payload> {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(
    response.headers.get("content-type") ?? "",
  );
  const boundary = match?.[1] ?? match?.[2] ?? "-";
  const parser = createPartParser(boundary);
  const reader = response.body?.getReader();
  if (!reader) return;

  try {
    for (;;) {
      const part = parser.take();
      if (part === "end") return;
      if (part !== undefined) {
        yield parsePart(part, errorOptions);
        continue;
      }

      const { done, value } = await reader.read();
      if (done) return;
      parser.append(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

type ParserState = {
  phase: "delimiter" | "headers" | "body";
  /** Where the next search starts, in the unread bytes, to skip bytes an earlier search ruled out. */
  scanFrom: number;
  headersStart: number;
  bodyStart: number;
  contentLength: number | undefined;
};

/** What a parser step found: a part's body, the closing delimiter, more to parse, or nothing yet. */
type ParserStep = { body: string } | "end" | "continue" | "wait";

/**
 * Splits a `multipart/mixed` body into parts. A part with a `Content-Length` header is complete
 * once its body arrives, so the parser doesn't wait for the next delimiter, which the Storefront
 * API sends only with the next part.
 */
function createPartParser(boundary: string) {
  const delimiter = encoder.encode(`\r\n--${boundary}`);
  // A body may open with the delimiter itself, without the CRLF that precedes later delimiters.
  const buffer = createByteBuffer(HEADERS_END.subarray(0, 2));
  const state: ParserState = {
    phase: "delimiter",
    scanFrom: 0,
    headersStart: 0,
    bodyStart: 0,
    contentLength: undefined,
  };

  const step = (): ParserStep => {
    const bytes = buffer.unread();
    if (state.phase === "delimiter") return findDelimiter(bytes, delimiter, state);
    if (state.phase === "headers") return findHeadersEnd(bytes, state);
    const body = findBody(bytes, delimiter, state);
    if (typeof body === "object") {
      buffer.consume(state.bodyStart + body.length);
      state.phase = "delimiter";
      state.scanFrom = 0;
      return { body: decoder.decode(body) };
    }
    return body;
  };

  return {
    append: (chunk: Uint8Array) => buffer.append(chunk),
    /** The next complete part's body, `"end"` after the closing delimiter, or `undefined` until more bytes arrive. */
    take: (): string | "end" | undefined => {
      for (;;) {
        const result = step();
        if (result === "continue") continue;
        if (result === "wait") return undefined;
        return result === "end" ? "end" : result.body;
      }
    },
  };
}

function findDelimiter(bytes: Uint8Array, delimiter: Uint8Array, state: ParserState): ParserStep {
  const start = indexOfBytes(bytes, delimiter, state.scanFrom);
  if (start === -1) {
    state.scanFrom = Math.max(0, bytes.length - delimiter.length + 1);
    return "wait";
  }
  const headersStart = start + delimiter.length;
  if (bytes.length < headersStart + 2) {
    state.scanFrom = start;
    return "wait";
  }
  if (bytes[headersStart] === DASH && bytes[headersStart + 1] === DASH) return "end";

  state.phase = "headers";
  state.headersStart = headersStart;
  state.scanFrom = headersStart;
  return "continue";
}

function findHeadersEnd(bytes: Uint8Array, state: ParserState): ParserStep {
  const end = indexOfBytes(bytes, HEADERS_END, state.scanFrom);
  if (end === -1) {
    state.scanFrom = Math.max(state.headersStart, bytes.length - HEADERS_END.length + 1);
    return "wait";
  }

  const headers = decoder.decode(bytes.subarray(state.headersStart, end));
  const length = Number(/(?:^|\r\n)content-length:[ \t]*(\d+)[ \t]*(?=\r\n|$)/i.exec(headers)?.[1]);
  state.contentLength = Number.isSafeInteger(length) ? length : undefined;
  state.bodyStart = end + HEADERS_END.length;
  state.phase = "body";
  state.scanFrom = state.bodyStart;
  return "continue";
}

/** The part's body bytes once they're all in, or `"wait"`. */
function findBody(
  bytes: Uint8Array,
  delimiter: Uint8Array,
  state: ParserState,
): Uint8Array | "wait" {
  const bodyEnd =
    state.contentLength === undefined
      ? indexOfBytes(bytes, delimiter, state.scanFrom)
      : state.bodyStart + state.contentLength;
  if (bodyEnd !== -1 && bodyEnd <= bytes.length) return bytes.subarray(state.bodyStart, bodyEnd);

  if (state.contentLength === undefined) {
    state.scanFrom = Math.max(state.bodyStart, bytes.length - delimiter.length + 1);
  }
  return "wait";
}

/** A byte buffer that grows by doubling, so appending a stream's chunks stays linear. */
function createByteBuffer(initial: Uint8Array) {
  let bytes = new Uint8Array(Math.max(64 * 1024, initial.length));
  bytes.set(initial);
  let start = 0;
  let end = initial.length;

  return {
    unread: () => bytes.subarray(start, end),
    consume: (count: number) => {
      start += count;
    },
    append: (chunk: Uint8Array) => {
      if (end + chunk.length > bytes.length) {
        const unread = end - start;
        if (unread + chunk.length > bytes.length) {
          const next = new Uint8Array(Math.max(bytes.length * 2, unread + chunk.length));
          next.set(bytes.subarray(start, end));
          bytes = next;
        } else {
          bytes.copyWithin(0, start, end);
        }
        start = 0;
        end = unread;
      }
      bytes.set(chunk, end);
      end += chunk.length;
    },
  };
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  outer: for (let index = from; index <= haystack.length - needle.length; index++) {
    for (let offset = 0; offset < needle.length; offset++) {
      if (haystack[index + offset] !== needle[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

function parsePart(body: string, errorOptions: StorefrontApiErrorOptions): Payload {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch (cause) {
    throw new StorefrontApiError("Failed to parse a part of the SFAPI response as JSON", {
      ...errorOptions,
      cause,
    });
  }
  if (!isRecord(payload)) {
    throw new StorefrontApiError(
      "SFAPI sent a response part that isn't a JSON object",
      errorOptions,
    );
  }
  return payload;
}
