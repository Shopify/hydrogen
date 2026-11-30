import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { verifyBrowseFromCollection } from "../verdict.ts";
import {
  CART_LINES_UPDATE_EVENT_NAME,
  StandardEventLog,
  COLLECTION_VIEW_EVENT_NAME,
  MAX_HANDLE_LENGTH,
  MAX_ARRAY_ITEMS,
  MAX_STRING,
  parseStandardEventMessage,
  PRODUCT_VIEW_EVENT_NAME,
  recordStandardEvents,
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
  it("parses collection and product view messages with the receive order", () => {
    expect(parseStandardEventMessage(JSON.stringify(collectionView), 2)).toEqual({
      ...collectionView,
      order: 2,
    });
    expect(parseStandardEventMessage(JSON.stringify(productView), 3)).toEqual({
      ...productView,
      order: 3,
    });
  });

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

  it("drops an oversized view message", () => {
    const padded = JSON.stringify({ ...productView, padding: "x".repeat(40_000) });

    expect(parseStandardEventMessage(padded, 0)).toBeUndefined();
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

  it("does not call onFirstAdd for view messages", () => {
    const log = new StandardEventLog();
    const calls: number[] = [];
    log.onFirstAdd(0, () => calls.push(log.events.length));

    log.receive(JSON.stringify(collectionView));
    log.receive(JSON.stringify(productView));
    expect(calls).toEqual([]);
    log.receive(JSON.stringify(input));

    expect(calls).toEqual([3]);
  });

  it("calls onFirstAdd once, for the first add input at or after the given order", () => {
    const log = new StandardEventLog();
    log.receive(JSON.stringify(input));
    const calls: number[] = [];
    log.onFirstAdd(1, () => calls.push(log.events.length));

    // Before `from`, an update, and an outcome do not count.
    log.receive(JSON.stringify({ ...input, id: "u", action: "update" }));
    log.receive(JSON.stringify({ ...settled, userErrors: 0 }));
    expect(calls).toEqual([]);
    log.receive(JSON.stringify({ ...input, id: "b" }));
    log.receive(JSON.stringify({ ...input, id: "c" }));

    expect(calls).toEqual([4]);
  });

  it("calls onFirstAdd at once when the add is already in the log", () => {
    const log = new StandardEventLog();
    log.receive(JSON.stringify(input));
    const calls: number[] = [];

    log.onFirstAdd(0, () => calls.push(1));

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
