import type { Page } from "playwright-core";
import { z } from "zod";

export const CART_LINES_UPDATE_EVENT_NAME = "shopify:cart:lines-update";
export const COLLECTION_VIEW_EVENT_NAME = "shopify:collection:view";
export const COLLECTION_UPDATE_EVENT_NAME = "shopify:collection:update";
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
 *
 * It also listens, the same way, for `shopify:collection:update`. For each event it sends one
 * `input` message with `collection.handle` (never cut, as above), `collection.productsCount`,
 * a bounded copy of `productFilters` (`null` when it is not an array), whether a `sortKey` is
 * present, and whether `event.promise` is thenable. When it is, it sends one `settled` message
 * with the `productsCount` of the resolved value, or one `failed` message with the `name` of the
 * rejection reason (for example `AbortError`). The `input` and its outcome have the same
 * correlation `id`, as for the cart event. In the copy of each filter, a string is never cut: it
 * is sent whole, or as `null` when it is longer than `maxString`, because the verdict compares
 * whole filters. A filter, and an object in it, is a plain object of at most `maxArrayItems`
 * keys; other values (arrays, deeper objects, keys longer than `maxString`) are sent as `null`.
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
  const objectEntries = Object.entries;
  const fromEntries = Object.fromEntries;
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
  const recordCartLinesUpdate = (event: Event): void => {
    const id = `${prefix}-${++counter}`;
    const lines = field(event, "lines");
    const promise = field(event, "promise");
    const thenable = typeof field(promise, "then") === "function";
    post({
      name: event.type,
      phase: "input",
      id,
      action: text(field(event, "action")),
      lines: isArray(lines)
        ? lines.slice(0, maxArrayItems).map((line: unknown) => ({
            id: text(field(line, "id")),
            merchandiseId: text(field(line, "merchandiseId")),
            quantity: number(field(line, "quantity")),
          }))
        : [],
      hasPromise: thenable,
    });
    if (!thenable) return;
    toPromise(promise).then(
      (result) => {
        try {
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
          post({
            name: event.type,
            phase: "settled",
            id,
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
          });
        } catch {
          // Never throw into the page.
        }
      },
      () => post({ name: event.type, phase: "failed", id }),
    );
  };
  // A whole string or `null`, never cut: a cut filter value can equal another value.
  const filterScalar = (value: unknown): string | number | boolean | null => {
    if (typeof value === "string") return value.length <= maxString ? value : null;
    if (typeof value === "boolean") return value;
    return number(value);
  };
  const plainObject = (
    value: unknown,
    copyValue: (item: unknown) => unknown,
  ): Record<string, unknown> | null => {
    if (typeof value !== "object" || value === null || isArray(value)) return null;
    const entries = objectEntries(value).slice(0, maxArrayItems);
    if (entries.some(([key]) => key.length > maxString)) return null;
    return fromEntries(entries.map(([key, item]) => [key, copyValue(item)]));
  };
  // A filter is an object whose values are scalars or objects of scalars, such as
  // `{ variantOption: { name, value } }`.
  const productFilter = (value: unknown): Record<string, unknown> | null =>
    plainObject(value, (item) =>
      typeof item === "object" && item !== null
        ? plainObject(item, filterScalar)
        : filterScalar(item),
    );
  const recordCollectionUpdate = (event: Event): void => {
    const id = `${prefix}-${++counter}`;
    const collection = field(event, "collection");
    const filters = field(event, "productFilters");
    const promise = field(event, "promise");
    const thenable = typeof field(promise, "then") === "function";
    post({
      name: event.type,
      phase: "input",
      id,
      handle: handle(field(collection, "handle")),
      productsCount: number(field(collection, "productsCount")),
      productFilters: isArray(filters) ? filters.slice(0, maxArrayItems).map(productFilter) : null,
      hasSortKey: field(event, "sortKey") !== undefined,
      hasPromise: thenable,
    });
    if (!thenable) return;
    toPromise(promise).then(
      (result) => {
        try {
          const productsCount = number(field(result, "productsCount"));
          post({ name: event.type, phase: "settled", id, productsCount });
        } catch {
          // Never throw into the page.
        }
      },
      (reason) => {
        try {
          post({ name: event.type, phase: "failed", id, error: text(field(reason, "name")) });
        } catch {
          // Never throw into the page.
        }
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
  listen("shopify:collection:update", recordCollectionUpdate);
  listen("shopify:product:view", recordProductView);
}

const id = z.string().min(1).max(64);
const name = z.literal(CART_LINES_UPDATE_EVENT_NAME);
const text = z.string().max(MAX_STRING).nullable();
const handle = z.string().max(MAX_HANDLE_LENGTH).nullable();
const cartMessageSchema = z.discriminatedUnion("phase", [
  z.object({
    name,
    phase: z.literal("input"),
    id,
    action: text,
    lines: z
      .array(z.object({ id: text, merchandiseId: text, quantity: z.number().nullable() }))
      .max(MAX_ARRAY_ITEMS),
    hasPromise: z.boolean(),
  }),
  z.object({
    name,
    phase: z.literal("settled"),
    id,
    isObject: z.boolean(),
    hasCart: z.boolean(),
    userErrors: z.int().min(0).nullable(),
    warningCodes: z.array(text).max(MAX_ARRAY_ITEMS).nullable(),
    lines: z
      .array(z.object({ id: text, quantity: z.number().nullable() }))
      .max(MAX_ARRAY_ITEMS)
      .nullable(),
  }),
  z.object({ name, phase: z.literal("failed"), id }),
]);
const updateName = z.literal(COLLECTION_UPDATE_EVENT_NAME);
const filterKey = z.string().max(MAX_STRING);
const filterScalar = z.union([z.string().max(MAX_STRING), z.number(), z.boolean(), z.null()]);
const filterObject = <T extends z.ZodType>(value: T) =>
  z
    .record(filterKey, value)
    .refine((object) => Object.keys(object).length <= MAX_ARRAY_ITEMS)
    .nullable();
const productFilter = filterObject(z.union([filterScalar, filterObject(filterScalar)]));
const collectionUpdateMessageSchema = z.discriminatedUnion("phase", [
  z.object({
    name: updateName,
    phase: z.literal("input"),
    id,
    handle,
    productsCount: z.number().nullable(),
    productFilters: z.array(productFilter).max(MAX_ARRAY_ITEMS).nullable(),
    hasSortKey: z.boolean(),
    hasPromise: z.boolean(),
  }),
  z.object({
    name: updateName,
    phase: z.literal("settled"),
    id,
    productsCount: z.number().nullable(),
  }),
  z.object({ name: updateName, phase: z.literal("failed"), id, error: text }),
]);
const messageSchema = z.discriminatedUnion("name", [
  cartMessageSchema,
  collectionUpdateMessageSchema,
  z.object({ name: z.literal(COLLECTION_VIEW_EVENT_NAME), handle }),
  // `context` is any bounded string, also one that the Standard Events contract does not list.
  z.object({ name: z.literal(PRODUCT_VIEW_EVENT_NAME), context: text, handle }),
]);

/**
 * One recorded message: a cart message (`shopify:cart:lines-update`, with a `phase`), a collection
 * update message (`shopify:collection:update`, with a `phase`), or a collection or product view. `order` is its receive order in Node, from 0, shared by every kind.
 * A line `id` can hold the cart token: keep it in memory only, never in a result, a reason, or a
 * progress line.
 */
export type RecordedStandardEvent = z.infer<typeof messageSchema> & { order: number };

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
 * The in-memory list of recorded Standard Event messages from the main page (cart messages,
 * collection update messages, and collection and product views), in receive order.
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
