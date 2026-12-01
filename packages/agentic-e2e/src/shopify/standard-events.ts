import type { Page } from "playwright-core";
import { z } from "zod";

export const CART_LINES_UPDATE_EVENT_NAME = "shopify:cart:lines-update";
export const COLLECTION_VIEW_EVENT_NAME = "shopify:collection:view";
export const PRODUCT_VIEW_EVENT_NAME = "shopify:product:view";
const STANDARD_EVENT_BINDING = "__agenticE2eStandardEvent";
export const MAX_ARRAY_ITEMS = 50;
export const MAX_STRING = 200;
/**
 * The longest view handle that is recorded, in JavaScript string code units. A longer handle is
 * recorded as `null`, never cut: the verdict compares whole handles. This is a safety bound of the
 * recorder, not a Shopify handle limit. Escaped as JSON (at most 6 characters for each code unit),
 * a view message with it still fits in `MAX_MESSAGE_LENGTH`.
 */
export const MAX_HANDLE_LENGTH = 4096;
// 50 lines of 2 strings of 200 characters fit in it.
const MAX_MESSAGE_LENGTH = 32_768;

export type ScriptLimits = {
  binding: string;
  maxArrayItems: number;
  maxString: number;
  maxHandle: number;
};

/**
 * Runs in the page before page scripts, on each document of the main page. It listens for
 * `shopify:cart:lines-update` in the capture phase on `document`, so events dispatched on the
 * document or on an element in it are seen. Events dispatched directly on `window` are not
 * recorded. For each event it sends one `input` message with a bounded copy of `action` and of
 * each line's `id` (the cart line ID), `merchandiseId`, and `quantity`, and whether
 * `event.promise` is thenable. When it is, it sends one `settled` or `failed` message. `settled`
 * tells whether the resolved value and its `cart` are non-null objects, the `userErrors` count, a
 * bounded copy of each warning's `code`, and a bounded copy of the `id` and `quantity` of each line
 * of the result's `cart.lines` (`null` when the result has no `cart` or no `lines` array).
 * `userErrors` or `warningCodes` is `null` when that field is present but not an array. It does not
 * dispatch events or throw into the page. Its rejection handler marks a native `event.promise` as
 * handled, so the storefront may not get an `unhandledrejection` for it.
 *
 * It also listens, the same way, for `shopify:collection:view` and `shopify:product:view`, which
 * have no promise. For each it sends one message: `collection.handle`, or `product.handle` and a
 * bounded copy of `context`. A handle is never cut: it is sent whole, or as `null` when it is
 * longer than `maxHandle`.
 */
export function recordStandardEvents({
  binding,
  maxArrayItems,
  maxString,
  maxHandle,
}: ScriptLimits): void {
  const send: unknown = Reflect.get(globalThis, binding);
  if (typeof send !== "function") return;
  // Captured now: page scripts that run later can replace these globals.
  const stringify = JSON.stringify;
  const toPromise = Promise.resolve.bind(Promise);
  const isArray = Array.isArray;
  const prefix = Math.random().toString(36).slice(2, 10);
  let counter = 0;
  const post = (message: Record<string, unknown>): void => {
    try {
      Promise.resolve(Reflect.apply(send, undefined, [stringify(message)])).catch(() => undefined);
    } catch {
      // Never throw into the page.
    }
  };
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- addInitScript sends only this function to the page.
  const field = (value: unknown, name: string): unknown =>
    typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
  const text = (value: unknown): string | null =>
    typeof value === "string" ? value.slice(0, maxString) : null;
  // Never cut: a cut handle can equal another product's or collection's handle.
  const handle = (value: unknown): string | null =>
    typeof value === "string" && value.length <= maxHandle ? value : null;
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- addInitScript sends only this function to the page.
  const number = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  /**
   * Sends one `input` message with `inputFields()` and whether `event.promise` is thenable. When it
   * is, sends one `settled` message with `settledFields` of the resolved value, or one `failed`
   * message. The messages share one correlation ID. `event.promise` is read before `inputFields()`
   * runs, in the same order as the reads before this helper existed.
   */
  const recordPromiseEvent = (
    event: Event,
    inputFields: () => Record<string, unknown>,
    settledFields: (result: unknown) => Record<string, unknown>,
  ): void => {
    const id = `${prefix}-${++counter}`;
    const promise = field(event, "promise");
    const thenable = typeof field(promise, "then") === "function";
    post({ name: event.type, phase: "input", id, ...inputFields(), hasPromise: thenable });
    if (!thenable) return;
    toPromise(promise).then(
      (result) => {
        try {
          post({ name: event.type, phase: "settled", id, ...settledFields(result) });
        } catch {
          // Never throw into the page.
        }
      },
      () => post({ name: event.type, phase: "failed", id }),
    );
  };
  const recordCartLinesUpdate = (event: Event): void => {
    const lines = field(event, "lines");
    recordPromiseEvent(
      event,
      () => ({
        action: text(field(event, "action")),
        lines: isArray(lines)
          ? lines.slice(0, maxArrayItems).map((line: unknown) => ({
              id: text(field(line, "id")),
              merchandiseId: text(field(line, "merchandiseId")),
              quantity: number(field(line, "quantity")),
            }))
          : [],
      }),
      (result) => {
        const errors = field(result, "userErrors");
        const warnings = field(result, "warnings");
        const cart = field(result, "cart");
        const cartLines = field(cart, "lines");
        // Absent lists count as empty: Standard Actions add them only when there are any.
        let userErrors: number | null = null;
        if (errors === undefined) userErrors = 0;
        else if (isArray(errors)) userErrors = errors.length;
        let warningCodes: Array<string | null> | null = null;
        if (warnings === undefined) warningCodes = [];
        else if (isArray(warnings)) {
          warningCodes = warnings
            .slice(0, maxArrayItems)
            .map((warning: unknown) => text(field(warning, "code")));
        }
        return {
          isObject: typeof result === "object" && result !== null,
          hasCart: typeof cart === "object" && cart !== null,
          userErrors,
          warningCodes,
          // The same `text` bound as the input lines, so a line ID compares equal in both.
          lines: isArray(cartLines)
            ? cartLines.slice(0, maxArrayItems).map((line: unknown) => ({
                id: text(field(line, "id")),
                quantity: number(field(line, "quantity")),
              }))
            : null,
        };
      },
    );
  };
  const recordCollectionView = (event: Event): void => {
    post({ name: event.type, handle: handle(field(field(event, "collection"), "handle")) });
  };
  const recordProductView = (event: Event): void => {
    post({
      name: event.type,
      context: text(field(event, "context")),
      handle: handle(field(field(event, "product"), "handle")),
    });
  };
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- addInitScript sends only this function to the page.
  const listen = (type: string, handler: (event: Event) => void): void => {
    document.addEventListener(
      type,
      (event) => {
        try {
          handler(event);
        } catch {
          // Never throw into the page.
        }
      },
      true,
    );
  };
  listen("shopify:cart:lines-update", recordCartLinesUpdate);
  listen("shopify:collection:view", recordCollectionView);
  listen("shopify:product:view", recordProductView);
}

const id = z.string().min(1).max(64);
const text = z.string().max(MAX_STRING).nullable();
const handle = z.string().max(MAX_HANDLE_LENGTH).nullable();

/**
 * The messages of one event with a promise: an `input` message with `inputShape` and
 * `hasPromise`, then at most one `settled` message with `settledShape`, or one `failed` message.
 */
function promiseEventSchema<
  Name extends string,
  Input extends z.ZodRawShape,
  Settled extends z.ZodRawShape,
>(name: Name, inputShape: Input, settledShape: Settled) {
  const eventName = z.literal(name);
  return z.discriminatedUnion("phase", [
    z.object({
      name: eventName,
      phase: z.literal("input"),
      id,
      ...inputShape,
      hasPromise: z.boolean(),
    }),
    z.object({ name: eventName, phase: z.literal("settled"), id, ...settledShape }),
    z.object({ name: eventName, phase: z.literal("failed"), id }),
  ]);
}

const cartMessageSchema = promiseEventSchema(
  CART_LINES_UPDATE_EVENT_NAME,
  {
    action: text,
    lines: z
      .array(z.object({ id: text, merchandiseId: text, quantity: z.number().nullable() }))
      .max(MAX_ARRAY_ITEMS),
  },
  {
    isObject: z.boolean(),
    hasCart: z.boolean(),
    userErrors: z.int().min(0).nullable(),
    warningCodes: z.array(text).max(MAX_ARRAY_ITEMS).nullable(),
    lines: z
      .array(z.object({ id: text, quantity: z.number().nullable() }))
      .max(MAX_ARRAY_ITEMS)
      .nullable(),
  },
);
const messageSchema = z.discriminatedUnion("name", [
  cartMessageSchema,
  z.object({ name: z.literal(COLLECTION_VIEW_EVENT_NAME), handle }),
  // `context` is any bounded string, also one that the Standard Events contract does not list.
  z.object({ name: z.literal(PRODUCT_VIEW_EVENT_NAME), context: text, handle }),
]);

/**
 * One recorded message: a cart message (`shopify:cart:lines-update`, with a `phase`), or a
 * collection or product view. `order` is its receive order in Node, from 0, shared by every kind.
 * A line `id` can hold the cart token: keep it in memory only, never in a result, a reason, or a
 * progress line.
 */
export type RecordedStandardEvent = z.infer<typeof messageSchema> & { order: number };

/** A message of an event with a promise: it has a `phase`. */
type PromiseMessage = Extract<RecordedStandardEvent, { phase: string }>;
/** The fields of a message, without the fields that only match it to its event. */
type Fields<Message> = Omit<Message, "name" | "phase" | "id" | "order">;

/** One recorded event with a promise, and its outcome so far. */
export type PromiseEvent = {
  /** Receive order of the `input` message. */
  order: number;
  input: Fields<Extract<PromiseMessage, { phase: "input" }>>;
  outcome: "resolved" | "rejected" | undefined;
  /** What the promise resolved with, when it resolved. */
  result: Fields<Extract<PromiseMessage, { phase: "settled" }>> | undefined;
};

/**
 * The `name` events whose `input` message is at or after `from` (a receive order), in receive
 * order, each with the first outcome at or after `from` that has its correlation ID.
 */
export function promiseEvents(
  events: readonly RecordedStandardEvent[],
  name: PromiseMessage["name"],
  from: number,
): PromiseEvent[] {
  const recent = events.filter(
    (event): event is PromiseMessage => event.order >= from && event.name === name,
  );
  const inputs = new Map<string, PromiseEvent>();
  for (const event of recent) {
    if (event.phase !== "input") continue;
    const { name: _name, phase: _phase, id: eventId, order, ...input } = event;
    inputs.set(eventId, { order, input, outcome: undefined, result: undefined });
  }
  for (const event of recent) {
    const recorded = inputs.get(event.id);
    if (event.phase === "input" || recorded === undefined || recorded.outcome !== undefined) {
      continue;
    }
    recorded.outcome = event.phase === "settled" ? "resolved" : "rejected";
    if (event.phase === "settled") {
      const { name: _name, phase: _phase, id: _id, order: _order, ...result } = event;
      recorded.result = result;
    }
  }
  return [...inputs.values()];
}

/** Parses one page message. Returns `undefined` for an oversized or invalid message. */
export function parseStandardEventMessage(
  message: unknown,
  order: number,
): RecordedStandardEvent | undefined {
  if (typeof message !== "string" || message.length > MAX_MESSAGE_LENGTH) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(message);
  } catch {
    return undefined;
  }
  const parsed = messageSchema.safeParse(raw);
  return parsed.success ? { ...parsed.data, order } : undefined;
}

/**
 * The in-memory list of recorded Standard Event messages from the main page (cart messages and
 * collection and product views), in receive order.
 */
export class StandardEventLog {
  readonly events: RecordedStandardEvent[] = [];
  readonly #listeners = new Set<() => void>();

  receive(message: unknown): void {
    const event = parseStandardEventMessage(message, this.events.length);
    if (event === undefined) return;
    this.events.push(event);
    for (const listener of this.#listeners) listener();
  }

  /** Calls `listener` once, as soon as `condition` is true: now, or after a new message. */
  onceWhen(condition: () => boolean, listener: () => void): void {
    const check = (): void => {
      if (!condition()) return;
      this.#listeners.delete(check);
      listener();
    };
    this.#listeners.add(check);
    check();
  }

  /**
   * Resolves when `condition` is true, checked on each new message, after `ms`, or when `signal`
   * aborts.
   */
  async waitFor(condition: () => boolean, ms: number, signal: AbortSignal): Promise<void> {
    if (condition() || signal.aborted) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const check = (): void => {
      if (condition()) resolve();
    };
    const onAbort = (): void => resolve();
    const timer = setTimeout(resolve, ms);
    this.#listeners.add(check);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await promise;
    } finally {
      clearTimeout(timer);
      this.#listeners.delete(check);
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Starts recording on `page`. Call it before the first navigation: the script then runs before
 * page scripts on each document of this page. Messages from frames are dropped: only the main
 * page is observed.
 */
export async function observeStandardEvents(page: Page): Promise<StandardEventLog> {
  const log = new StandardEventLog();
  await page.exposeBinding(STANDARD_EVENT_BINDING, (source, message: unknown) => {
    if (source.frame === page.mainFrame()) log.receive(message);
  });
  await page.addInitScript(recordStandardEvents, {
    binding: STANDARD_EVENT_BINDING,
    maxArrayItems: MAX_ARRAY_ITEMS,
    maxString: MAX_STRING,
    maxHandle: MAX_HANDLE_LENGTH,
  });
  return log;
}
