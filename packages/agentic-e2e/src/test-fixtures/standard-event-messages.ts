// Test only. Builds Standard Event messages in the shape that the page script sends.
import {
  CART_LINES_UPDATE_EVENT_NAME,
  COLLECTION_UPDATE_EVENT_NAME,
  COLLECTION_VIEW_EVENT_NAME,
  PRODUCT_VIEW_EVENT_NAME,
  SEARCH_UPDATE_EVENT_NAME,
  type RecordedStandardEvent,
} from "../shopify/standard-events.ts";

/** One page message: a recorded message without its receive order. */
export type Message = RecordedStandardEvent extends infer T
  ? T extends RecordedStandardEvent
    ? Omit<T, "order">
    : never
  : never;
type Settled = Extract<Message, { name: typeof CART_LINES_UPDATE_EVENT_NAME; phase: "settled" }>;
type UpdateInput = Extract<Message, { name: typeof COLLECTION_UPDATE_EVENT_NAME; phase: "input" }>;
/** One product filter as the page script copies it. */
export type RecordedFilter = NonNullable<NonNullable<UpdateInput["productFilters"]>[number]>;
type SearchInput = Extract<Message, { name: typeof SEARCH_UPDATE_EVENT_NAME; phase: "input" }>;
type Line = { id?: string | null; merchandiseId: string | null; quantity: number | null };

/** The variant that the cart messages add by default. */
export const VARIANT = "gid://shopify/ProductVariant/1";

/** An `add` input with a promise. Each line `id` is `null` unless given. */
export function add(
  id: string,
  lines: Line[] = [{ merchandiseId: VARIANT, quantity: 1 }],
): Message {
  return {
    name: CART_LINES_UPDATE_EVENT_NAME,
    phase: "input",
    id,
    action: "add",
    lines: lines.map((line) => ({ id: null, ...line })),
    hasPromise: true,
  };
}

/** An `update` (or `remove` for 0) input with a promise, which sets `line` to `quantity`. */
export function change(id: string, quantity: number, line: string): Message {
  return {
    name: CART_LINES_UPDATE_EVENT_NAME,
    phase: "input",
    id,
    action: quantity === 0 ? "remove" : "update",
    lines: [{ id: line, merchandiseId: null, quantity }],
    hasPromise: true,
  };
}

/** A resolved result with a cart, no warnings, and no cart lines unless given. */
export function settled(
  id: string,
  userErrors: number | null = 0,
  fields: Partial<Pick<Settled, "isObject" | "hasCart" | "warningCodes" | "lines">> = {},
): Message {
  return {
    name: CART_LINES_UPDATE_EVENT_NAME,
    phase: "settled",
    id,
    isObject: true,
    hasCart: true,
    userErrors,
    warningCodes: [],
    lines: null,
    ...fields,
  };
}

/** A rejected promise. */
export function failed(id: string): Message {
  return { name: CART_LINES_UPDATE_EVENT_NAME, phase: "failed", id };
}

export function collectionView(handle: string | null): Message {
  return { name: COLLECTION_VIEW_EVENT_NAME, handle };
}

export function productView(context: string | null, handle: string | null): Message {
  return { name: PRODUCT_VIEW_EVENT_NAME, context, handle };
}

/**
 * A collection update input of `handle` with `productFilters`, 9 products, no sort key, and a
 * promise, unless `fields` says otherwise.
 */
export function collectionUpdate(
  id: string,
  handle: string | null,
  productFilters: UpdateInput["productFilters"],
  fields: Partial<Pick<UpdateInput, "productsCount" | "hasSortKey" | "hasPromise">> = {},
): Message {
  return {
    name: COLLECTION_UPDATE_EVENT_NAME,
    phase: "input",
    id,
    handle,
    productsCount: 9,
    productFilters,
    hasSortKey: false,
    hasPromise: true,
    ...fields,
  };
}

/**
 * A search update input for `query` with no product filters, no sort key, and a promise, unless
 * `fields` says otherwise.
 */
export function searchUpdate(
  id: string,
  query: string | null,
  fields: Partial<Pick<SearchInput, "hasProductFilters" | "hasSortKey" | "hasPromise">> = {},
): Message {
  return {
    name: SEARCH_UPDATE_EVENT_NAME,
    phase: "input",
    id,
    query,
    hasProductFilters: false,
    hasSortKey: false,
    hasPromise: true,
    ...fields,
  };
}

/** A collection update promise that resolved with `productsCount` loaded products. */
export function collectionUpdateSettled(id: string, productsCount: number | null): Message {
  return { name: COLLECTION_UPDATE_EVENT_NAME, phase: "settled", id, productsCount };
}

/** A collection update promise that was rejected with an error named `error`. */
export function collectionUpdateFailed(id: string, error: string | null): Message {
  return { name: COLLECTION_UPDATE_EVENT_NAME, phase: "failed", id, error };
}

/** A search update promise that resolved with `totalCount`. */
export function searchSettled(id: string, totalCount: number | null): Message {
  return { name: SEARCH_UPDATE_EVENT_NAME, phase: "settled", id, totalCount };
}

/** A search update promise that was rejected with an error named `error`. */
export function searchFailed(id: string, error: string | null): Message {
  return { name: SEARCH_UPDATE_EVENT_NAME, phase: "failed", id, error };
}

/** A live event list, in receive order. */
export function log(...messages: Message[]): RecordedStandardEvent[] {
  return messages.map((message, order) => ({ ...message, order }));
}
