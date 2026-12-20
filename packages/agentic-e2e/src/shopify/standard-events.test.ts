import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { verifyBrowseFromCollection } from "../verdict/browse.ts";
import {
  CART_LINES_UPDATE_EVENT_NAME,
  StandardEventLog,
  COLLECTION_UPDATE_EVENT_NAME,
  COLLECTION_VIEW_EVENT_NAME,
  MAX_HANDLE_LENGTH,
  MAX_ARRAY_ITEMS,
  MAX_STRING,
  parseStandardEventMessage,
  PRODUCT_VIEW_EVENT_NAME,
  recordStandardEvents,
  SEARCH_UPDATE_EVENT_NAME,
} from "./standard-events.ts";

const VARIANT = "gid://shopify/ProductVariant/1";
const LINE = "gid://shopify/CartLine/1?cart=secret-token";
const BINDING = "__testBinding";

const input = {
  name: CART_LINES_UPDATE_EVENT_NAME,
  phase: "input",
  id: "abc-1",
  action: "add",
  lines: [{ id: null, merchandiseId: VARIANT, quantity: 1 }],
  hasPromise: true,
};
const settled = {
  name: CART_LINES_UPDATE_EVENT_NAME,
  phase: "settled",
  id: "abc-1",
  isObject: true,
  hasCart: true,
  userErrors: 2,
  warningCodes: ["MERCHANDISE_OUT_OF_STOCK", null],
  lines: [{ id: LINE, quantity: 1 }],
};
const collectionView = { name: COLLECTION_VIEW_EVENT_NAME, handle: "frontpage" };
const productView = { name: PRODUCT_VIEW_EVENT_NAME, context: "page", handle: "board" };

describe("parseStandardEventMessage for view messages", () => {
  it("keeps null fields", () => {
    const nullCollection = { ...collectionView, handle: null };
    const nullProduct = { ...productView, context: null, handle: null };

    expect(parseStandardEventMessage(JSON.stringify(nullCollection), 0)).toEqual({
      ...nullCollection,
      order: 0,
    });
    expect(parseStandardEventMessage(JSON.stringify(nullProduct), 0)).toEqual({
      ...nullProduct,
      order: 0,
    });
  });

  it("keeps a product view context that the contract does not list, as a string", () => {
    const message = { ...productView, context: "quick-buy" };

    expect(parseStandardEventMessage(JSON.stringify(message), 0)).toEqual({ ...message, order: 0 });
  });

  it.each([
    ["a too long collection handle", { ...collectionView, handle: "x".repeat(4097) }],
    ["a missing collection handle", { name: COLLECTION_VIEW_EVENT_NAME }],
    ["a numeric collection handle", { ...collectionView, handle: 1 }],
    ["a too long product handle", { ...productView, handle: "x".repeat(4097) }],
    ["a too long product context", { ...productView, context: "x".repeat(MAX_STRING + 1) }],
    ["a missing product context", { name: PRODUCT_VIEW_EVENT_NAME, handle: "board" }],
    ["a numeric product context", { ...productView, context: 1 }],
    ["an unknown view event name", { ...collectionView, name: "shopify:page:view" }],
  ])("drops a view message with %s", (_case, message) => {
    expect(parseStandardEventMessage(JSON.stringify(message), 0)).toBeUndefined();
  });
});

const update = {
  name: COLLECTION_UPDATE_EVENT_NAME,
  phase: "input",
  id: "abc-1",
  handle: "frontpage",
  productsCount: 9,
  productFilters: [{ variantOption: { name: "color", value: "Blue" } }],
  hasSortKey: false,
  hasPromise: true,
};

const searchInput = {
  name: SEARCH_UPDATE_EVENT_NAME,
  phase: "input",
  id: "abc-2",
  query: "Desk Lamp",
  hasProductFilters: false,
  hasSortKey: false,
  hasPromise: true,
};

describe("parseStandardEventMessage for collection update messages", () => {
  it.each([
    [
      "a too long filter string",
      { ...update, productFilters: [{ tag: "x".repeat(MAX_STRING + 1) }] },
    ],
    [
      "too many filters",
      {
        ...update,
        productFilters: Array.from({ length: MAX_ARRAY_ITEMS + 1 }, () => ({ tag: "x" })),
      },
    ],
    [
      "a filter nested deeper than two objects",
      { ...update, productFilters: [{ a: { b: { c: 1 } } }] },
    ],
    ["an array in a filter", { ...update, productFilters: [{ tag: ["x"] }] }],
  ])("drops a collection update input with %s", (_case, message) => {
    expect(parseStandardEventMessage(JSON.stringify(message), 0)).toBeUndefined();
  });
});

describe("parseStandardEventMessage for search messages", () => {
  it("parses input, settled, and failed messages, with null fields", () => {
    const settledSearch = { name: SEARCH_UPDATE_EVENT_NAME, phase: "settled", id: "abc-2" };
    const failedSearch = { name: SEARCH_UPDATE_EVENT_NAME, phase: "failed", id: "abc-2" };
    for (const message of [
      searchInput,
      { ...searchInput, query: null, hasProductFilters: true, hasSortKey: true, hasPromise: false },
      // A query is kept whole up to the handle limit, not cut to `MAX_STRING`.
      { ...searchInput, query: "q".repeat(MAX_HANDLE_LENGTH) },
      { ...settledSearch, totalCount: 4 },
      { ...settledSearch, totalCount: null },
      { ...failedSearch, error: "AbortError" },
      { ...failedSearch, error: null },
    ]) {
      expect(parseStandardEventMessage(JSON.stringify(message), 2)).toEqual({
        ...message,
        order: 2,
      });
    }
  });

  it.each([
    ["a too long query", { ...searchInput, query: "q".repeat(MAX_HANDLE_LENGTH + 1) }],
    ["a numeric query", { ...searchInput, query: 1 }],
    ["no filters flag", { ...searchInput, hasProductFilters: undefined }],
    ["no sort key flag", { ...searchInput, hasSortKey: undefined }],
    ["no promise flag", { ...searchInput, hasPromise: undefined }],
    [
      "a string total count",
      { name: SEARCH_UPDATE_EVENT_NAME, phase: "settled", id: "x", totalCount: "4" },
    ],
    [
      "a too long error name",
      { name: SEARCH_UPDATE_EVENT_NAME, phase: "failed", id: "x", error: "e".repeat(201) },
    ],
    ["a cart field in place of the query", { ...searchInput, query: undefined, action: "add" }],
  ])("drops a search message with %s", (_case, message) => {
    expect(parseStandardEventMessage(JSON.stringify(message), 0)).toBeUndefined();
  });
});

describe("parseStandardEventMessage", () => {
  it("parses input, settled, and failed messages with the receive order", () => {
    expect(parseStandardEventMessage(JSON.stringify(input), 3)).toEqual({ ...input, order: 3 });
    expect(parseStandardEventMessage(JSON.stringify(settled), 4)).toEqual({ ...settled, order: 4 });
    expect(
      parseStandardEventMessage(
        JSON.stringify({ ...settled, userErrors: null, warningCodes: null }),
        6,
      ),
    ).toEqual({ ...settled, userErrors: null, warningCodes: null, order: 6 });
    expect(
      parseStandardEventMessage(
        JSON.stringify({ name: CART_LINES_UPDATE_EVENT_NAME, phase: "failed", id: "x" }),
        5,
      ),
    ).toEqual({ name: CART_LINES_UPDATE_EVENT_NAME, phase: "failed", id: "x", order: 5 });
  });

  it.each([
    ["an unknown event name", { ...input, name: "shopify:cart:view" }],
    ["an unknown phase", { ...input, phase: "unsettled" }],
    [
      "a string quantity",
      { ...input, lines: [{ id: null, merchandiseId: VARIANT, quantity: "1" }] },
    ],
    ["no lines array", { ...input, lines: undefined }],
    ["an empty ID", { ...input, id: "" }],
    ["a negative user error count", { ...settled, userErrors: -1 }],
    ["no cart flag", { ...settled, hasCart: undefined }],
    [
      "too many warning codes",
      { ...settled, warningCodes: Array.from({ length: MAX_ARRAY_ITEMS + 1 }, () => "X") },
    ],
    ["a settled message without lines", { ...settled, lines: undefined }],
    ["a settled line with a string quantity", { ...settled, lines: [{ id: LINE, quantity: "1" }] }],
    [
      "too many settled lines",
      { ...settled, lines: Array.from({ length: MAX_ARRAY_ITEMS + 1 }, () => settled.lines[0]) },
    ],
    [
      "a too long settled line ID",
      { ...settled, lines: [{ id: "x".repeat(MAX_STRING + 1), quantity: 1 }] },
    ],
    [
      "a too long input line ID",
      {
        ...input,
        lines: [{ id: "x".repeat(MAX_STRING + 1), merchandiseId: VARIANT, quantity: 1 }],
      },
    ],
    ["a too long warning code", { ...settled, warningCodes: ["x".repeat(MAX_STRING + 1)] }],
    [
      "too many lines",
      { ...input, lines: Array.from({ length: MAX_ARRAY_ITEMS + 1 }, () => input.lines[0]) },
    ],
    [
      "a too long merchandise ID",
      { ...input, lines: [{ id: null, merchandiseId: "x".repeat(MAX_STRING + 1), quantity: 1 }] },
    ],
  ])("drops a message with %s", (_case, message) => {
    expect(parseStandardEventMessage(JSON.stringify(message), 0)).toBeUndefined();
  });

  it("drops an oversized message, invalid JSON, and a non-string message", () => {
    const padded = JSON.stringify({ ...input, padding: "x".repeat(40_000) });
    expect(parseStandardEventMessage(padded, 0)).toBeUndefined();
    expect(parseStandardEventMessage("{", 0)).toBeUndefined();
    expect(parseStandardEventMessage(input, 0)).toBeUndefined();
  });
});

describe("StandardEventLog", () => {
  it("keeps valid messages in receive order and drops invalid ones", () => {
    const log = new StandardEventLog();

    log.receive("not json");
    log.receive(JSON.stringify(input));
    log.receive(
      JSON.stringify({ name: CART_LINES_UPDATE_EVENT_NAME, phase: "failed", id: "abc-1" }),
    );

    expect(log.events).toEqual([
      expect.objectContaining({ order: 0, phase: "input" }),
      expect.objectContaining({ order: 1, phase: "failed" }),
    ]);
  });

  it("gives view messages a receive order in the same sequence as cart messages", () => {
    const log = new StandardEventLog();

    log.receive(JSON.stringify(collectionView));
    log.receive(JSON.stringify(input));
    log.receive(JSON.stringify(productView));

    expect(log.events).toEqual([
      { ...collectionView, order: 0 },
      { ...input, order: 1 },
      { ...productView, order: 2 },
    ]);
  });

  it("calls onceWhen once, at the first message that makes the condition true", () => {
    const log = new StandardEventLog();
    log.receive(JSON.stringify(input));
    const calls: number[] = [];
    log.onceWhen(
      () => log.events.length >= 3,
      () => calls.push(log.events.length),
    );

    log.receive(JSON.stringify({ ...input, id: "b" }));
    expect(calls).toEqual([]);
    log.receive(JSON.stringify({ ...input, id: "c" }));
    log.receive(JSON.stringify({ ...input, id: "d" }));

    expect(calls).toEqual([3]);
  });

  it("calls onceWhen at once when the condition is already true", () => {
    const log = new StandardEventLog();
    log.receive(JSON.stringify(input));
    const calls: number[] = [];

    log.onceWhen(
      () => log.events.length > 0,
      () => calls.push(1),
    );

    expect(calls).toEqual([1]);
  });

  it("resolves waitFor when a new message makes the condition true", async () => {
    const log = new StandardEventLog();
    const waiting = log.waitFor(() => log.events.length > 0, 60_000, new AbortController().signal);

    log.receive(JSON.stringify(input));

    await expect(waiting).resolves.toBeUndefined();
  });

  it("resolves waitFor when the signal aborts", async () => {
    const log = new StandardEventLog();
    const interrupt = new AbortController();
    const waiting = log.waitFor(() => false, 60_000, interrupt.signal);

    interrupt.abort();

    await expect(waiting).resolves.toBeUndefined();
  });

  it("resolves waitFor at once when the signal already aborted", async () => {
    const interrupt = new AbortController();
    interrupt.abort();

    await expect(
      new StandardEventLog().waitFor(() => false, 60_000, interrupt.signal),
    ).resolves.toBe(undefined);
  });

  it("resolves waitFor after the time limit", async () => {
    vi.useFakeTimers();
    try {
      const log = new StandardEventLog();
      let done = false;
      const waiting = log
        .waitFor(() => false, 5_000, new AbortController().signal)
        .then(() => {
          done = true;
        });

      await vi.advanceTimersByTimeAsync(4_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** Lets settled promise callbacks run. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("recordStandardEvents", () => {
  let messages: unknown[];
  let sent: string[];
  let target: EventTarget;

  beforeEach(() => {
    messages = [];
    sent = [];
    target = new EventTarget();
    vi.stubGlobal("document", target);
    vi.stubGlobal(BINDING, (message: string) => {
      sent.push(message);
      messages.push(JSON.parse(message));
    });
    recordStandardEvents({
      binding: BINDING,
      maxArrayItems: MAX_ARRAY_ITEMS,
      maxString: MAX_STRING,
      maxHandle: MAX_HANDLE_LENGTH,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function dispatch(fields: Record<string, unknown>, name = CART_LINES_UPDATE_EVENT_NAME): void {
    target.dispatchEvent(Object.assign(new Event(name), fields));
  }

  it("sends an input message and one settled message with the result fields", async () => {
    dispatch({
      action: "add",
      context: "standard-action",
      lines: [{ merchandiseId: VARIANT, quantity: 1, attributes: [{ key: "secret" }] }],
      promise: Promise.resolve({
        cart: { id: "secret" },
        userErrors: [{ message: "No" }],
        warnings: [{ code: "MERCHANDISE_OUT_OF_STOCK", message: "secret" }, { message: "secret" }],
      }),
      detail: { products: [] },
    });
    await flush();

    // The result's cart has no `lines` array: `lines` is null.
    expect(messages).toEqual([
      {
        name: CART_LINES_UPDATE_EVENT_NAME,
        phase: "input",
        id: expect.any(String),
        action: "add",
        lines: [{ id: null, merchandiseId: VARIANT, quantity: 1 }],
        hasPromise: true,
      },
      {
        name: CART_LINES_UPDATE_EVENT_NAME,
        phase: "settled",
        id: expect.any(String),
        isObject: true,
        hasCart: true,
        userErrors: 1,
        warningCodes: ["MERCHANDISE_OUT_OF_STOCK", null],
        lines: null,
      },
    ]);
    const [first, second] = messages as Array<{ id: string }>;
    expect(second?.id).toBe(first?.id);
  });

  it.each([
    [
      "absent userErrors and warnings as empty",
      { cart: {} },
      { isObject: true, hasCart: true, userErrors: 0, warningCodes: [] },
    ],
    [
      "a null cart",
      { cart: null, userErrors: [], warnings: [] },
      { isObject: true, hasCart: false, userErrors: 0, warningCodes: [] },
    ],
    [
      "userErrors and warnings that are not arrays as null",
      { cart: {}, userErrors: "No", warnings: { code: "MERCHANDISE_OUT_OF_STOCK" } },
      { isObject: true, hasCart: true, userErrors: null, warningCodes: null },
    ],
    [
      "an undefined value",
      undefined,
      { isObject: false, hasCart: false, userErrors: 0, warningCodes: [] },
    ],
    ["a string value", "ok", { isObject: false, hasCart: false, userErrors: 0, warningCodes: [] }],
  ])("records %s", async (_case, value, fields) => {
    dispatch({ action: "add", lines: [], promise: Promise.resolve(value) });
    await flush();

    expect(messages[1]).toEqual({
      name: CART_LINES_UPDATE_EVENT_NAME,
      phase: "settled",
      id: expect.any(String),
      lines: null,
      ...fields,
    });
    expect(parseStandardEventMessage(JSON.stringify(messages[1]), 0)).toBeDefined();
  });

  it("bounds the warning count and code length, and the message parses", async () => {
    const warnings = Array.from({ length: MAX_ARRAY_ITEMS + 10 }, () => ({
      code: "c".repeat(MAX_STRING + 50),
    }));
    dispatch({ action: "add", lines: [], promise: Promise.resolve({ cart: {}, warnings }) });
    await flush();

    const [, message] = messages as Array<{ warningCodes: string[] }>;
    expect(message?.warningCodes).toHaveLength(MAX_ARRAY_ITEMS);
    expect(message?.warningCodes[0]).toBe("c".repeat(MAX_STRING));
    expect(parseStandardEventMessage(JSON.stringify(message), 0)).toBeDefined();
  });

  it("sends no settled message when reading the resolved value throws", async () => {
    const value = {
      get cart() {
        throw new Error("getter");
      },
    };
    dispatch({ action: "add", lines: [], promise: Promise.resolve(value) });
    await flush();

    expect(messages).toEqual([expect.objectContaining({ phase: "input" })]);
  });

  it("sends the input line ID and the result cart lines of an update, without other fields", async () => {
    dispatch({
      action: "update",
      context: "cart",
      lines: [{ id: LINE, quantity: 2 }],
      // Horizon-shaped: no `userErrors` key.
      promise: Promise.resolve({
        cart: {
          id: "secret-cart",
          checkoutUrl: "secret-url",
          lines: [{ id: LINE, quantity: 2, cost: {} }],
        },
      }),
    });
    await flush();

    expect(messages).toEqual([
      expect.objectContaining({
        action: "update",
        lines: [{ id: LINE, merchandiseId: null, quantity: 2 }],
      }),
      {
        name: CART_LINES_UPDATE_EVENT_NAME,
        phase: "settled",
        id: expect.any(String),
        isObject: true,
        hasCart: true,
        userErrors: 0,
        warningCodes: [],
        lines: [{ id: LINE, quantity: 2 }],
      },
    ]);
    expect(JSON.stringify(messages)).not.toContain("secret-cart");
    expect(JSON.stringify(messages)).not.toContain("secret-url");
  });

  it("sends empty result lines for a remove, and null lines for a result without a cart", async () => {
    dispatch({
      action: "remove",
      lines: [{ id: LINE, quantity: 0 }],
      promise: Promise.resolve({ cart: { lines: [] }, userErrors: [] }),
    });
    dispatch({
      action: "remove",
      lines: [{ id: LINE, quantity: 0 }],
      promise: Promise.resolve(null),
    });
    dispatch({
      action: "remove",
      lines: [{ id: LINE, quantity: 0 }],
      promise: Promise.resolve({ cart: null }),
    });
    await flush();

    expect(
      (messages as Array<{ phase: string; lines: unknown }>)
        .filter((message) => message.phase === "settled")
        .map((message) => message.lines),
    ).toEqual([[], null, null]);
  });

  it("does not throw into the page when the result throws on read", async () => {
    const hostile = {};
    Object.defineProperty(hostile, "cart", {
      get() {
        throw new Error("getter");
      },
    });
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      dispatch({ action: "update", lines: [], promise: Promise.resolve(hostile) });
      await flush();
      await flush();
    } finally {
      process.off("unhandledRejection", onRejection);
    }

    expect(rejections).toEqual([]);
    expect(messages).toEqual([expect.objectContaining({ phase: "input" })]);
  });

  it("sends a failed message for a rejected promise", async () => {
    dispatch({ action: "add", lines: [], promise: Promise.reject(new Error("down")) });
    await flush();

    expect(messages).toEqual([
      expect.objectContaining({ phase: "input", hasPromise: true }),
      expect.objectContaining({ phase: "failed" }),
    ]);
  });

  it("sends only an input message when there is no thenable promise", async () => {
    dispatch({ action: "add", lines: [{ merchandiseId: VARIANT, quantity: 1 }], promise: {} });
    await flush();

    expect(messages).toEqual([expect.objectContaining({ phase: "input", hasPromise: false })]);
  });

  it("bounds the line count and string length, and every message parses", async () => {
    const longLine = "l".repeat(MAX_STRING + 50);
    dispatch({
      action: "a".repeat(MAX_STRING + 50),
      lines: Array.from({ length: MAX_ARRAY_ITEMS + 10 }, () => ({
        id: longLine,
        merchandiseId: "m".repeat(MAX_STRING + 50),
        quantity: Number.NaN,
      })),
      promise: Promise.resolve({
        cart: {
          lines: Array.from({ length: MAX_ARRAY_ITEMS + 10 }, () => ({
            id: longLine,
            quantity: "2",
          })),
        },
      }),
    });
    await flush();

    const [message, result] = messages as Array<{
      action: string;
      lines: Array<{ id: string }>;
    }>;
    expect(message?.action).toHaveLength(MAX_STRING);
    expect(message?.lines).toHaveLength(MAX_ARRAY_ITEMS);
    expect(message?.lines[0]).toEqual({
      id: "l".repeat(MAX_STRING),
      merchandiseId: "m".repeat(MAX_STRING),
      quantity: null,
    });
    expect(result?.lines).toHaveLength(MAX_ARRAY_ITEMS);
    expect(result?.lines[0]).toEqual({ id: "l".repeat(MAX_STRING), quantity: null });
    // The same truncation on both sides: the IDs compare equal.
    expect(result?.lines[0]?.id).toBe(message?.lines[0]?.id);
    expect(parseStandardEventMessage(JSON.stringify(message), 0)).toBeDefined();
    expect(parseStandardEventMessage(JSON.stringify(result), 1)).toBeDefined();
  });

  it("ignores other event names and never throws into the page", async () => {
    dispatch({ action: "add" }, "shopify:cart:view");
    const hostile = new Event(CART_LINES_UPDATE_EVENT_NAME);
    Object.defineProperty(hostile, "lines", {
      get() {
        throw new Error("getter");
      },
    });

    expect(target.dispatchEvent(hostile)).toBe(true);
    await flush();
    expect(messages).toEqual([]);
  });

  it("sends only the collection handle of a collection view, and the message parses", () => {
    dispatch(
      { collection: { id: "gid://shopify/Collection/1", handle: "frontpage", productsCount: 3 } },
      COLLECTION_VIEW_EVENT_NAME,
    );

    expect(messages).toEqual([{ name: COLLECTION_VIEW_EVENT_NAME, handle: "frontpage" }]);
    expect(parseStandardEventMessage(JSON.stringify(messages[0]), 0)).toBeDefined();
  });

  it("sends only the context and product handle of a product view, and the message parses", () => {
    dispatch(
      {
        context: "page",
        product: { id: "gid://shopify/Product/1", title: "Board", handle: "board" },
        promise: Promise.resolve({}),
      },
      PRODUCT_VIEW_EVENT_NAME,
    );

    expect(messages).toEqual([{ name: PRODUCT_VIEW_EVENT_NAME, context: "page", handle: "board" }]);
    expect(parseStandardEventMessage(JSON.stringify(messages[0]), 0)).toBeDefined();
  });

  it("sends null for missing or non-string view fields, bounds a long context, and keeps a long handle whole", () => {
    dispatch({}, COLLECTION_VIEW_EVENT_NAME);
    dispatch({ collection: { handle: 7 } }, COLLECTION_VIEW_EVENT_NAME);
    dispatch({ context: 1, product: null }, PRODUCT_VIEW_EVENT_NAME);
    dispatch(
      { context: "c".repeat(MAX_STRING + 5), product: { handle: "h".repeat(MAX_STRING + 5) } },
      PRODUCT_VIEW_EVENT_NAME,
    );

    expect(messages).toEqual([
      { name: COLLECTION_VIEW_EVENT_NAME, handle: null },
      { name: COLLECTION_VIEW_EVENT_NAME, handle: null },
      { name: PRODUCT_VIEW_EVENT_NAME, context: null, handle: null },
      {
        name: PRODUCT_VIEW_EVENT_NAME,
        context: "c".repeat(MAX_STRING),
        handle: "h".repeat(MAX_STRING + 5),
      },
    ]);
    for (const message of messages) {
      expect(parseStandardEventMessage(JSON.stringify(message), 0)).toBeDefined();
    }
  });

  it("sends the search fields of a search update and its resolved total count, and the messages parse", async () => {
    dispatch(
      {
        search: { query: "Desk Lamp", other: "secret" },
        promise: Promise.resolve({ totalCount: 4, detail: { secret: true } }),
        detail: { secret: true },
      },
      SEARCH_UPDATE_EVENT_NAME,
    );
    await flush();

    expect(messages).toEqual([
      {
        name: SEARCH_UPDATE_EVENT_NAME,
        phase: "input",
        id: expect.any(String),
        query: "Desk Lamp",
        hasProductFilters: false,
        hasSortKey: false,
        hasPromise: true,
      },
      { name: SEARCH_UPDATE_EVENT_NAME, phase: "settled", id: expect.any(String), totalCount: 4 },
    ]);
    const [first, second] = messages as Array<{ id: string }>;
    expect(second?.id).toBe(first?.id);
    expect(JSON.stringify(messages)).not.toContain("secret");
    for (const message of messages) {
      expect(parseStandardEventMessage(JSON.stringify(message), 0)).toBeDefined();
    }
  });

  it("records whether productFilters and sortKey are present, also when empty", async () => {
    dispatch(
      { search: { query: "lamp", productFilters: [{ available: true }], sortKey: "PRICE" } },
      SEARCH_UPDATE_EVENT_NAME,
    );
    dispatch({ search: { query: "lamp", productFilters: [] } }, SEARCH_UPDATE_EVENT_NAME);
    dispatch({ search: { query: "lamp", sortKey: null } }, SEARCH_UPDATE_EVENT_NAME);
    await flush();

    expect(
      (messages as Array<{ hasProductFilters: boolean; hasSortKey: boolean }>).map(
        ({ hasProductFilters, hasSortKey }) => ({ hasProductFilters, hasSortKey }),
      ),
    ).toEqual([
      { hasProductFilters: true, hasSortKey: true },
      { hasProductFilters: true, hasSortKey: false },
      { hasProductFilters: false, hasSortKey: true },
    ]);
  });

  it("sends a failed message with the name of the rejection reason", async () => {
    dispatch(
      {
        search: { query: "lamp" },
        promise: Promise.reject(new DOMException("A new search started.", "AbortError")),
      },
      SEARCH_UPDATE_EVENT_NAME,
    );
    dispatch(
      { search: { query: "lamp" }, promise: Promise.reject(new Error("down")) },
      SEARCH_UPDATE_EVENT_NAME,
    );
    dispatch(
      { search: { query: "lamp" }, promise: Promise.reject("down") },
      SEARCH_UPDATE_EVENT_NAME,
    );
    await flush();

    expect(
      (messages as Array<{ phase: string; error?: unknown }>)
        .filter((message) => message.phase === "failed")
        .map((message) => message.error),
    ).toEqual(["AbortError", "Error", null]);
    for (const message of messages) {
      expect(parseStandardEventMessage(JSON.stringify(message), 0)).toBeDefined();
    }
  });

  it.each([
    ["a missing total count", {}, null],
    ["a string total count", { totalCount: "4" }, null],
    ["an infinite total count", { totalCount: Number.POSITIVE_INFINITY }, null],
    ["a fractional total count", { totalCount: 1.5 }, 1.5],
    ["an undefined value", undefined, null],
  ])("records %s", async (_case, value, totalCount) => {
    dispatch(
      { search: { query: "lamp" }, promise: Promise.resolve(value) },
      SEARCH_UPDATE_EVENT_NAME,
    );
    await flush();

    expect(messages[1]).toEqual({
      name: SEARCH_UPDATE_EVENT_NAME,
      phase: "settled",
      id: expect.any(String),
      totalCount,
    });
  });

  it("sends only an input message, with null fields, without a search or a thenable promise", async () => {
    dispatch({ promise: {} }, SEARCH_UPDATE_EVENT_NAME);
    dispatch({ search: { query: 7 } }, SEARCH_UPDATE_EVENT_NAME);
    await flush();

    expect(messages).toEqual([
      {
        name: SEARCH_UPDATE_EVENT_NAME,
        phase: "input",
        id: expect.any(String),
        query: null,
        hasProductFilters: false,
        hasSortKey: false,
        hasPromise: false,
      },
      expect.objectContaining({ query: null, hasPromise: false }),
    ]);
  });

  it("keeps a long query whole, and sends null for a query over the limit, so every message parses", () => {
    // JSON escapes each control character as 6 characters: the largest search message.
    const longest = "\u0001".repeat(MAX_HANDLE_LENGTH);
    dispatch({ search: { query: "q".repeat(MAX_STRING + 5) } }, SEARCH_UPDATE_EVENT_NAME);
    dispatch({ search: { query: longest } }, SEARCH_UPDATE_EVENT_NAME);
    dispatch({ search: { query: "q".repeat(MAX_HANDLE_LENGTH + 1) } }, SEARCH_UPDATE_EVENT_NAME);

    expect((messages as Array<{ query: unknown }>).map((message) => message.query)).toEqual([
      "q".repeat(MAX_STRING + 5),
      longest,
      null,
    ]);
    const log = new StandardEventLog();
    for (const message of sent) log.receive(message);
    expect(log.events).toHaveLength(3);
  });

  it("does not throw into the page when a search field throws on read", async () => {
    const hostile = new Event(SEARCH_UPDATE_EVENT_NAME);
    Object.defineProperty(hostile, "search", {
      get() {
        throw new Error("getter");
      },
    });
    const value = {
      get totalCount() {
        throw new Error("getter");
      },
    };
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      expect(target.dispatchEvent(hostile)).toBe(true);
      dispatch(
        { search: { query: "lamp" }, promise: Promise.resolve(value) },
        SEARCH_UPDATE_EVENT_NAME,
      );
      await flush();
      await flush();
    } finally {
      process.off("unhandledRejection", onRejection);
    }

    expect(rejections).toEqual([]);
    expect(messages).toEqual([expect.objectContaining({ phase: "input", query: "lamp" })]);
  });

  /**
   * Dispatches a collection view and then a product page view, passes each page message to a log,
   * and returns the browse verdict for the pinned handles.
   */
  function browse(
    viewed: { collection: string; product: string },
    pinned: { collection: string; product: string },
  ): string {
    dispatch({ collection: { handle: viewed.collection } }, COLLECTION_VIEW_EVENT_NAME);
    dispatch({ context: "page", product: { handle: viewed.product } }, PRODUCT_VIEW_EVENT_NAME);
    const log = new StandardEventLog();
    for (const message of sent) log.receive(message);
    return verifyBrowseFromCollection({
      events: log.events,
      agentStart: 0,
      collectionHandle: pinned.collection,
      productHandle: pinned.product,
      agentCompleted: false,
    }).status;
  }

  it.each([
    // JSON escapes each control character as 6 characters: the largest page message.
    ["4096-character handles", "pass", "\u0001".repeat(4096), "\u0002".repeat(4096)],
    // Over the limit, the handle is null, but the product page view still decides.
    ["4097-character handles", "fail", "c".repeat(4097), "p".repeat(4097)],
  ])("gives views with the pinned %s the verdict %s", (_case, status, collection, product) => {
    const handles = { collection, product };

    expect(browse(handles, handles)).toBe(status);
  });

  const pin200 = { collection: "c".repeat(200), product: "p".repeat(200) };
  const pin4096 = { collection: "c".repeat(4096), product: "p".repeat(4096) };
  it.each([
    ["another product", pin200, { ...pin200, product: `${pin200.product}-2` }],
    ["another collection", pin200, { ...pin200, collection: `${pin200.collection}-2` }],
    ["an over-limit product", pin4096, { ...pin4096, product: `${pin4096.product}-2` }],
    ["an over-limit collection", pin4096, { ...pin4096, collection: `${pin4096.collection}-2` }],
  ])("fails for %s whose handle starts with the pinned handle", (_case, pinned, viewed) => {
    expect(browse(viewed, pinned)).toBe("fail");
  });

  it("sends a collection update input and a settled message with the loaded count, under one ID", async () => {
    dispatch(
      {
        collection: { id: "gid://shopify/Collection/1", handle: "frontpage", productsCount: 9 },
        productFilters: [{ variantOption: { name: "color", value: "Blue" } }, { available: true }],
        promise: Promise.resolve({ productsCount: 2 }),
      },
      COLLECTION_UPDATE_EVENT_NAME,
    );
    await flush();

    expect(messages).toEqual([
      {
        name: COLLECTION_UPDATE_EVENT_NAME,
        phase: "input",
        id: expect.any(String),
        handle: "frontpage",
        productsCount: 9,
        productFilters: [{ variantOption: { name: "color", value: "Blue" } }, { available: true }],
        hasSortKey: false,
        hasPromise: true,
      },
      {
        name: COLLECTION_UPDATE_EVENT_NAME,
        phase: "settled",
        id: expect.any(String),
        productsCount: 2,
      },
    ]);
    const [first, second] = messages as Array<{ id: string }>;
    expect(second?.id).toBe(first?.id);
    for (const message of sent) expect(parseStandardEventMessage(message, 0)).toBeDefined();
  });

  it("records a sort key, missing filters, and a failed message with the rejection name", async () => {
    dispatch(
      {
        collection: { handle: "frontpage" },
        sortKey: "PRICE",
        promise: Promise.reject(new DOMException("Navigation changed.", "AbortError")),
      },
      COLLECTION_UPDATE_EVENT_NAME,
    );
    await flush();

    expect(messages).toEqual([
      expect.objectContaining({ productFilters: null, hasSortKey: true, productsCount: null }),
      {
        name: COLLECTION_UPDATE_EVENT_NAME,
        phase: "failed",
        id: expect.any(String),
        error: "AbortError",
      },
    ]);
    for (const message of sent) expect(parseStandardEventMessage(message, 0)).toBeDefined();
  });

  it("keeps a long handle whole, sends long filter strings and unsupported values as null, and bounds the filter count", async () => {
    const long = "x".repeat(MAX_STRING + 1);
    dispatch(
      {
        collection: { handle: "h".repeat(MAX_HANDLE_LENGTH) },
        productFilters: [
          { tag: long },
          { [long]: "x" },
          { variantOption: { name: "color", value: { deep: true } } },
          { tag: ["x"] },
          "tag",
          ...Array.from({ length: MAX_ARRAY_ITEMS }, () => ({ tag: "x" })),
        ],
        promise: {},
      },
      COLLECTION_UPDATE_EVENT_NAME,
    );
    await flush();

    const [message] = messages as Array<{ handle: string; productFilters: unknown[] }>;
    expect(messages).toHaveLength(1);
    expect(message?.handle).toBe("h".repeat(MAX_HANDLE_LENGTH));
    expect(message?.productFilters).toHaveLength(MAX_ARRAY_ITEMS);
    expect(message?.productFilters.slice(0, 6)).toEqual([
      { tag: null },
      null,
      { variantOption: { name: "color", value: null } },
      { tag: null },
      null,
      { tag: "x" },
    ]);
    expect(message).toMatchObject({ hasPromise: false });
    expect(parseStandardEventMessage(sent[0], 0)).toBeDefined();
  });

  it("does not throw into the page when a view field throws on read", () => {
    const hostile = new Event(PRODUCT_VIEW_EVENT_NAME);
    Object.defineProperty(hostile, "product", {
      get() {
        throw new Error("getter");
      },
    });

    expect(target.dispatchEvent(hostile)).toBe(true);
    expect(messages).toEqual([]);
  });
});
