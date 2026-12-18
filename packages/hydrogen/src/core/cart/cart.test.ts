// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished, type Mock } from "vitest";

import type { CartActionError } from "../../../vendor/standard-actions";
import { trackCartAnalytics } from "../analytics/cart-tracker";
import { AnalyticsEvent } from "../analytics/events";
import { configureLogging } from "../logging";
import {
  CONSENT_TRACKING_API_LOADED_EVENT,
  SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT,
  VISITOR_CONSENT_COLLECTED_EVENT,
} from "../shopify-scripts";
import { assert, createTestLogger } from "../test-utils";
import {
  configureCartEndpoint,
  configureCartRequests,
  getShopifyStandardActions,
  resetStandardActionsForTests,
  STANDARD_ACTION_TIMEOUT_IN_MS,
  createCartStore,
  CartNetworkError,
  revalidateConnectedCartCheckoutUrls,
  type CartStore,
} from "./cart";
import type { CartData, CartLine, CartPending, CartState } from "./state";
import {
  EMPTY_CART_DATA,
  EMPTY_CART_STATE,
  createEmptyPending,
  createEmptyCartErrors,
} from "./state";

function makeLine(overrides: Partial<CartLine> & { id: string }): CartLine {
  return {
    quantity: 1,
    cost: {
      totalAmount: { amount: "10", currencyCode: "USD" },
      subtotalAmount: { amount: "10", currencyCode: "USD" },
      amountPerQuantity: { amount: "10", currencyCode: "USD" },
      compareAtAmountPerQuantity: null,
    },
    ...overrides,
  };
}

const usd = (amount: string) => ({ amount, currencyCode: "USD" });

function makePending(overrides: Partial<CartPending> = {}): CartPending {
  return { ...createEmptyPending(), ...overrides };
}

const lineWithMerchandise = (id: string, quantity: number, merchandiseId: string) =>
  makeLine({
    id,
    quantity,
    merchandise: {
      id: merchandiseId,
      title: "Small",
      product: { title: "T-Shirt" },
    },
  });

const serverResult = (overrides: Record<string, unknown> = {}) => ({
  cart: {
    id: "gid://shopify/Cart/123",
    totalQuantity: 1,
    cost: { totalAmount: { amount: "10", currencyCode: "USD" } },
    lines: [
      { id: "line-1", quantity: 1, cost: { totalAmount: { amount: "10", currencyCode: "USD" } } },
    ],
    discountCodes: [],
    ...overrides,
  },
});

const productDetail = (merchandiseId: string, overrides: Record<string, unknown> = {}) => ({
  id: merchandiseId,
  title: "Small",
  product: { title: "T-Shirt" },
  ...overrides,
});

const withProducts = (...products: Array<Record<string, unknown>>) => ({
  event: { detail: { products } },
});

const macrotask = () => new Promise((resolve) => setTimeout(resolve));

const serverCart = (totalQuantity: number, lines: Array<{ id: string; quantity: number }>) => ({
  cart: {
    id: "gid://shopify/Cart/123",
    totalQuantity,
    cost: { totalAmount: { amount: String(totalQuantity * 10), currencyCode: "USD" } },
    lines: lines.map((l) => ({
      ...l,
      cost: { totalAmount: { amount: String(l.quantity * 10), currencyCode: "USD" } },
    })),
    discountCodes: [],
  },
});

type CartDataOverrides = Omit<Partial<CartData>, "lines"> & {
  lines?: CartLine[] | CartData["lines"];
};

function makeCartState(overrides: CartDataOverrides = {}): CartData {
  const { lines, ...rest } = overrides;

  return {
    ...EMPTY_CART_DATA,
    id: "gid://shopify/Cart/123",
    ...rest,
    ...(lines && { lines: Array.isArray(lines) ? { nodes: lines } : lines }),
  };
}

function getCartLines(cart: CartData): CartLine[] {
  return cart.lines.nodes;
}

function submitForm(
  fields: Record<string, string>,
  submitterName: string,
  submitterValue = "",
): SubmitEvent {
  const form = document.createElement("form");
  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }

  const button = document.createElement("button");
  button.type = "submit";
  button.name = submitterName;
  button.value = submitterValue;
  form.appendChild(button);

  document.body.appendChild(form);

  let capturedEvent!: SubmitEvent;
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    capturedEvent = e;
  });
  button.click();

  document.body.removeChild(form);
  return capturedEvent;
}

interface Deferred<T = unknown> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

interface UpdateDeferred extends Deferred {
  resolveEvent: (value: unknown) => void;
  resolveReturn: (value: unknown) => void;
}

function createDeferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const nextTick = () => Promise.resolve();

let updateDeferreds: UpdateDeferred[] = [];
let configuredUpdateCartHandler:
  | ((
      defaultHandler: () => Promise<unknown>,
      payload: unknown,
      options?: unknown,
    ) => Promise<unknown>)
  | null = null;
let configuredUpdateCartEventTarget: (() => EventTarget) | null = null;

function createStandardActionsMock({ dispatchEvents = true } = {}) {
  let isDefault = true;
  const mock = Object.assign(vi.fn(), {
    configure: vi.fn(),
    isDefault: vi.fn(() => isDefault),
  });

  mock.configure.mockImplementation(
    (config: {
      handler: NonNullable<typeof configuredUpdateCartHandler>;
      eventTarget?: () => EventTarget;
    }) => {
      configuredUpdateCartHandler = config.handler;
      configuredUpdateCartEventTarget = config.eventTarget ?? null;
      isDefault = false;
      return true;
    },
  );

  mock.mockImplementation((payload: any, options?: { signal?: AbortSignal }) => {
    const eventDeferred = createDeferred();
    const returnDeferred = createDeferred();

    // The event listener may skip awaiting event.promise (e.g. when it detects
    // an internal marker and returns early). Suppress unhandled rejections on
    // the event deferred — only the return deferred matters for callers.
    eventDeferred.promise.catch(() => {});

    if (dispatchEvents && payload.lines) {
      const action = payload.lines.some((l: any) => l.merchandiseId)
        ? "add"
        : payload.lines.some((l: any) => l.quantity === 0)
          ? "remove"
          : "update";

      const event = Object.assign(
        new Event("shopify:cart:lines-update", { bubbles: true, cancelable: true }),
        {
          action,
          context: "standard-action" as const,
          lines: (options as any)?.event?.lines ?? payload.lines,
          promise: eventDeferred.promise,
          detail: (options as any)?.event?.detail,
        },
      );
      document.dispatchEvent(event);
    } else if (dispatchEvents && payload.discountCodes !== undefined) {
      const event = Object.assign(
        new Event("shopify:cart:discount-update", { bubbles: true, cancelable: true }),
        {
          discountCodes: payload.discountCodes.map((c: string) => ({ code: c })),
          promise: eventDeferred.promise,
          detail: (options as any)?.event?.detail,
        },
      );
      document.dispatchEvent(event);
    } else if (dispatchEvents && payload.note !== undefined) {
      const event = Object.assign(
        new Event("shopify:cart:note-update", { bubbles: true, cancelable: true }),
        {
          note: payload.note,
          promise: eventDeferred.promise,
          detail: (options as any)?.event?.detail,
        },
      );
      document.dispatchEvent(event);
    } else if (dispatchEvents && payload.attributes !== undefined) {
      const event = Object.assign(
        new Event("shopify:cart:attributes-update", { bubbles: true, cancelable: true }),
        {
          attributes: payload.attributes,
          promise: eventDeferred.promise,
          detail: (options as any)?.event?.detail,
        },
      );
      document.dispatchEvent(event);
    }

    if (options?.signal) {
      options.signal.addEventListener("abort", () => {
        const err = new DOMException("The operation was aborted.", "AbortError");
        eventDeferred.reject(err);
        returnDeferred.reject(err);
      });
    }

    updateDeferreds.push({
      promise: returnDeferred.promise,
      resolveEvent: eventDeferred.resolve,
      resolveReturn: returnDeferred.resolve,
      resolve: (v: unknown) => {
        eventDeferred.resolve(v);
        returnDeferred.resolve(v);
      },
      reject: (e: unknown) => {
        eventDeferred.reject(e);
        returnDeferred.reject(e);
      },
    });

    return returnDeferred.promise;
  });

  return mock;
}

function resolveUpdate(index: number, value: unknown): void {
  updateDeferreds[index].resolve(value);
}

function rejectUpdate(index: number, error: unknown): void {
  updateDeferreds[index].reject(error);
}

function resolveUpdateEvent(index: number, value: unknown): void {
  updateDeferreds[index].resolveEvent(value);
}

function resolveUpdateReturn(index: number, value: unknown): void {
  updateDeferreds[index].resolveReturn(value);
}

function cartActionError(cause: CartActionError["cause"], message = "Cart action failed"): Error {
  return new Error(message, { cause });
}

function maximumExceeded(index: number) {
  return {
    code: "MAXIMUM_EXCEEDED",
    field: ["lines", String(index), "quantity"],
    message: "Only one available",
  };
}

let mockUpdateCart: ReturnType<typeof createStandardActionsMock>;
const mockGetCart = vi.fn();
let store: CartStore;

beforeEach(() => {
  updateDeferreds = [];
  configuredUpdateCartHandler = null;
  configuredUpdateCartEventTarget = null;
  mockUpdateCart = createStandardActionsMock();
  mockGetCart.mockReset();
  Object.defineProperty(window, "Shopify", {
    value: { actions: { updateCart: mockUpdateCart, getCart: mockGetCart } },
    configurable: true,
    writable: true,
  });
  resetStandardActionsForTests();
  mockGetCart.mockResolvedValue({ cart: null });
  store = createCartStore({ initialData: { cart: null } });
  store.connect();
});

afterEach(() => {
  configureLogging({});
  store.destroy();
  resetStandardActionsForTests();
  document
    .querySelectorAll(`script[src="${SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT}"]`)
    .forEach((script) => script.remove());
});

describe("createCartStore", () => {
  it("normalizes initialData as hydrated cart state", () => {
    const localStore = createCartStore({
      initialData: {
        cart: makeCartState({
          loading: true,
          pending: makePending({ lines: new Set(["line-1"]), discountCodes: new Set(["SAVE10"]) }),
          errors: {
            ...createEmptyCartErrors(),
            cart: { userErrors: [{ code: "INVALID", message: "old" }], warnings: [] },
          },
        }),
      },
    });

    const state = localStore.getState();
    expect(state.loading).toBe(false);
    expect(state.pending).toEqual({
      lines: new Set(),
      note: false,
      attributes: false,
      discountCodes: new Set(),
      cost: false,
    });
    expect(state.errors).toEqual(createEmptyCartErrors());
  });

  it("sets loading false when sync initialData has a null cart", () => {
    const localStore = createCartStore({ initialData: { cart: null } });

    expect(localStore.getState().loading).toBe(false);
    expect(localStore.getState().data).toEqual(EMPTY_CART_DATA);

    localStore.destroy();
  });

  it("does not expose a readyPromise when sync initialData has a cart", () => {
    const localStore = createCartStore({
      initialData: { cart: makeCartState({ totalQuantity: 5 }) },
    });

    expect(localStore.getState().readyPromise).toBeUndefined();

    localStore.destroy();
  });

  it("hydrates async initialData before connect", async () => {
    const deferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore({ initialData: deferred.promise });

    deferred.resolve({ cart: makeCartState({ totalQuantity: 5 }) });

    await vi.waitFor(() => {
      expect(localStore.getState().loading).toBe(false);
    });
    expect(localStore.getState().data.totalQuantity).toBe(5);

    localStore.destroy();
  });

  it("exposes connected async initialData readiness", async () => {
    const deferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore({ initialData: deferred.promise });

    localStore.connect();
    const readyPromise = localStore.getState().readyPromise;

    assert(readyPromise, "Expected async initialData to create a readyPromise");
    expect(mockGetCart).not.toHaveBeenCalled();

    deferred.resolve({ cart: makeCartState({ totalQuantity: 5 }) });
    await readyPromise;

    expect(localStore.getState().data.totalQuantity).toBe(5);
    expect(localStore.getState().readyPromise).toBeUndefined();

    localStore.destroy();
  });

  it("hydrates when connected async initialData resolves", async () => {
    const deferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore({ initialData: deferred.promise });

    localStore.connect();
    deferred.resolve({ cart: makeCartState({ totalQuantity: 5 }) });

    await vi.waitFor(() => {
      expect(localStore.getState().loading).toBe(false);
    });
    expect(localStore.getState().data.totalQuantity).toBe(5);

    localStore.destroy();
  });

  it("hydrates when connected thenable initialData resolves", async () => {
    const deferred = createDeferred<{ cart: CartData | null }>();
    const initialData: PromiseLike<{ cart: CartData | null }> = {
      // oxlint-disable-next-line unicorn/no-thenable -- verifies framework thenables that are not native Promise instances
      then(onfulfilled, onrejected) {
        return deferred.promise.then(onfulfilled, onrejected);
      },
    };
    const localStore = createCartStore({ initialData });

    localStore.connect();
    deferred.resolve({ cart: makeCartState({ totalQuantity: 7 }) });

    await vi.waitFor(() => {
      expect(localStore.getState().loading).toBe(false);
    });
    expect(localStore.getState().data.totalQuantity).toBe(7);

    localStore.destroy();
  });

  it("reuses connected async initialData for fetch while pending", async () => {
    const deferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore({ initialData: deferred.promise });

    localStore.connect();
    const fetchPromise = localStore.fetch();

    expect(mockGetCart).not.toHaveBeenCalled();

    deferred.resolve({ cart: makeCartState({ totalQuantity: 5 }) });
    await fetchPromise;

    expect(localStore.getState().loading).toBe(false);
    expect(localStore.getState().data.totalQuantity).toBe(5);

    localStore.destroy();
  });

  it("sets loading to false when connected async initialData rejects", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });

    const deferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore({ initialData: deferred.promise });
    const error = new Error("initial data failed");

    localStore.connect();
    deferred.reject(error);

    await vi.waitFor(() => {
      expect(localStore.getState().loading).toBe(false);
      expect(logger.error).toHaveBeenCalledWith("cart initial load failed", {
        scope: "cart",
        error,
      });
    });

    localStore.destroy();
  });

  it("allows fetch after connected async initialData rejects", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });

    const deferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore({ initialData: deferred.promise });

    localStore.connect();
    deferred.reject(new Error("initial data failed"));
    await vi.waitFor(() => {
      expect(logger.error).toHaveBeenCalled();
    });

    mockGetCart.mockResolvedValue({
      cart: makeCartState({ totalQuantity: 6 }),
    });

    await localStore.fetch();

    expect(mockGetCart).toHaveBeenCalledTimes(1);
    expect(localStore.getState().data.totalQuantity).toBe(6);

    localStore.destroy();
  });

  it("does not apply stale async initialData after state changes", async () => {
    const deferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore({ initialData: deferred.promise });
    const readyPromise = localStore.getState().readyPromise;

    assert(readyPromise, "Expected async initialData to create a readyPromise");
    localStore.connect();
    localStore.hydrate(makeCartState({ totalQuantity: 1 }));
    await readyPromise;

    deferred.resolve({ cart: makeCartState({ totalQuantity: 9 }) });
    await nextTick();

    expect(localStore.getState().data.totalQuantity).toBe(1);

    localStore.destroy();
  });

  it("keeps loading async initialData when a change starts before it lands", async () => {
    const initialDeferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore({ initialData: initialDeferred.promise });
    const readyPromise = localStore.getState().readyPromise;

    assert(readyPromise, "Expected async initialData to create a readyPromise");
    localStore.connect();
    const mutationPromise = localStore.handleFormSubmit(
      submitForm({ merchandiseId: "gid://shopify/ProductVariant/1" }, "intent", "add"),
    );
    await macrotask();

    expect(localStore.getState().readyPromise).toBe(readyPromise);
    expect(localStore.getState().loading).toBe(true);
    expect(mockUpdateCart).not.toHaveBeenCalled();

    initialDeferred.resolve({ cart: makeCartState({ totalQuantity: 9 }) });
    await readyPromise;
    expect(localStore.getState().readyPromise).toBeUndefined();
    expect(localStore.getState().loading).toBe(false);

    await vi.waitFor(() => {
      expect(updateDeferreds).toHaveLength(1);
    });
    expect(mockUpdateCart.mock.calls[0][0]).toMatchObject({ cartId: "gid://shopify/Cart/123" });
    resolveUpdate(0, serverCart(10, [{ id: "line-1", quantity: 1 }]));
    await mutationPromise;

    expect(localStore.getState().data.totalQuantity).toBe(10);

    localStore.destroy();
  });

  it("fetches omitted initialData on connect", async () => {
    const localStore = createCartStore();
    mockGetCart.mockResolvedValue({
      cart: makeCartState({
        id: "gid://shopify/Cart/connected",
        totalQuantity: 4,
      }),
    });

    localStore.connect();

    await vi.waitFor(() => {
      expect(localStore.getState().data.id).toBe("gid://shopify/Cart/connected");
    });
    expect(localStore.getState().data.totalQuantity).toBe(4);

    localStore.destroy();
  });

  it("exposes omitted initialData readiness", async () => {
    const deferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore();
    mockGetCart.mockReturnValue(deferred.promise);

    localStore.connect();
    const readyPromise = localStore.getState().readyPromise;

    assert(readyPromise, "Expected omitted initialData to create a readyPromise");
    await vi.waitFor(() => {
      expect(mockGetCart).toHaveBeenCalledTimes(1);
    });

    deferred.resolve({ cart: makeCartState({ totalQuantity: 3 }) });
    await readyPromise;

    expect(localStore.getState().data.totalQuantity).toBe(3);
    expect(localStore.getState().readyPromise).toBeUndefined();

    localStore.destroy();
  });

  it("starts omitted initialData fetch only once across reconnects", async () => {
    const deferred = createDeferred<{ cart: CartData }>();
    const localStore = createCartStore();
    mockGetCart.mockReturnValue(deferred.promise);

    localStore.connect();
    localStore.destroy();
    localStore.connect();

    await vi.waitFor(() => {
      expect(mockGetCart).toHaveBeenCalledTimes(1);
    });

    deferred.resolve({ cart: makeCartState({ totalQuantity: 3 }) });
    await vi.waitFor(() => {
      expect(localStore.getState().data.totalQuantity).toBe(3);
    });
    expect(mockGetCart).toHaveBeenCalledTimes(1);

    localStore.destroy();
  });

  it("dispatches standard cart events from document", () => {
    expect(configuredUpdateCartEventTarget?.()).toBe(document);
  });
});

describe("CartStore.hydrate", () => {
  it("sets state from initialData", () => {
    const data = makeCartState({ totalQuantity: 5 });
    store.hydrate(data);
    expect(store.getState().data.totalQuantity).toBe(5);
    expect(store.getState().data.id).toBe("gid://shopify/Cart/123");
  });

  it("sets loading to false", () => {
    const localStore = createCartStore();

    expect(localStore.getState().loading).toBe(true);
    localStore.hydrate(makeCartState());
    expect(localStore.getState().loading).toBe(false);

    localStore.destroy();
  });

  it("resets pending state on hydration", () => {
    store.hydrate(
      makeCartState({
        pending: makePending({ lines: new Set(["line-1"]), discountCodes: new Set(["SAVE10"]) }),
        errors: {
          ...createEmptyCartErrors(),
          cart: { userErrors: [{ code: "INVALID", message: "old" }], warnings: [] },
        },
      }),
    );
    expect(store.getState().pending.lines).toEqual(new Set());
    expect(store.getState().pending.discountCodes).toEqual(new Set());
    expect(store.getState().errors).toEqual(createEmptyCartErrors());
  });

  it("no-ops when same cart ID already hydrated", () => {
    store.hydrate(makeCartState({ totalQuantity: 3 }));
    store.hydrate(
      makeCartState({
        checkoutUrl: "https://example.com/checkouts/fresh",
        totalQuantity: 99,
      }),
    );

    expect(store.getState().data.checkoutUrl).toBeNull();
    expect(store.getState().data.totalQuantity).toBe(3);
  });

  it("no-ops when mutations are in-flight", async () => {
    const line = makeLine({ id: "line-1", quantity: 2 });
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 2 }));

    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    store.hydrate(makeCartState({ totalQuantity: 999 }));
    expect(store.getState().data.totalQuantity).toBe(3);

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 3,
        cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
    });
    await promise;
  });
});

describe("CartStore.getState", () => {
  it("returns EMPTY_CART_STATE before hydration", () => {
    const localStore = createCartStore();

    expect(localStore.getState()).toEqual(EMPTY_CART_STATE);

    localStore.destroy();
  });
});

describe("CartStore.subscribe", () => {
  it("fires on state change and returns unsubscribe", () => {
    const listener = vi.fn();
    const unsub = store.subscribe(listener);

    store.hydrate(makeCartState({ totalQuantity: 5 }));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ totalQuantity: 5 }) }),
    );

    unsub();
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/456",
        totalQuantity: 10,
      }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("CartStore.reset", () => {
  it("clears state back to EMPTY_CART_STATE", () => {
    store.hydrate(makeCartState({ totalQuantity: 5 }));
    store.reset();
    const readyPromise = store.getState().readyPromise;

    assert(readyPromise, "Expected reset to create a readyPromise");
    expect(store.getState()).toEqual({ ...EMPTY_CART_STATE, readyPromise });
  });

  it("hydrates with a fresh full-cart load after clearing connected state", async () => {
    mockGetCart.mockResolvedValueOnce({ cart: makeCartState({ totalQuantity: 7 }) });
    store.hydrate(makeCartState({ totalQuantity: 5 }));

    store.reset();
    const readyPromise = store.getState().readyPromise;

    expect(store.getState()).toEqual({ ...EMPTY_CART_STATE, readyPromise });
    assert(readyPromise, "Expected reset to create a readyPromise");

    await readyPromise;
    expect(store.getState().data.totalQuantity).toBe(7);
  });

  it("ignores async initialData that resolves after reset", async () => {
    const initialDeferred = createDeferred<{ cart: CartData | null }>();
    const resetDeferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore({ initialData: initialDeferred.promise });
    mockGetCart.mockReturnValue(resetDeferred.promise);

    localStore.connect();
    localStore.reset();
    const readyPromise = localStore.getState().readyPromise;
    const fetchPromise = localStore.fetch();
    let fetchSettled = false;
    fetchPromise.then(() => {
      fetchSettled = true;
    });

    assert(readyPromise, "Expected reset to create a readyPromise");

    initialDeferred.resolve({ cart: makeCartState({ totalQuantity: 9 }) });
    await nextTick();
    expect(fetchSettled).toBe(false);
    expect(localStore.getState().data.totalQuantity).toBe(0);

    resetDeferred.resolve({ cart: makeCartState({ totalQuantity: 7 }) });
    await fetchPromise;
    expect(localStore.getState().data.totalQuantity).toBe(7);

    localStore.destroy();
  });

  it("stops loading when it ends a load and starts no reload", async () => {
    const initialDeferred = createDeferred<{ cart: CartData | null }>();
    const localStore = createCartStore({ initialData: initialDeferred.promise });
    expect(localStore.getState().loading).toBe(true);

    localStore.reset();
    expect(localStore.getState().loading).toBe(false);
    expect(localStore.getState().readyPromise).toBeUndefined();

    initialDeferred.resolve({ cart: makeCartState({ totalQuantity: 9 }) });
    await macrotask();
    expect(localStore.getState().data.totalQuantity).toBe(0);
    expect(localStore.getState().loading).toBe(false);
    expect(mockGetCart).not.toHaveBeenCalled();
  });
});

describe("CartStore lifecycle", () => {
  it("notifies subscribers when readyPromise visibility changes", async () => {
    const deferred = createDeferred<{ cart: CartData }>();
    const localStore = createCartStore();
    let observedReadyPromise: PromiseLike<void> | undefined;
    const listener = vi.fn((state: CartState) => {
      observedReadyPromise = state.readyPromise;
    });

    mockGetCart.mockReturnValue(deferred.promise);
    const unsubscribe = localStore.subscribe(listener);

    localStore.connect();
    const readyPromise = localStore.getState().readyPromise;

    assert(readyPromise, "Expected connected store to expose readyPromise");
    expect(observedReadyPromise).toBe(readyPromise);

    localStore.destroy();
    expect(localStore.getState().readyPromise).toBe(readyPromise);

    deferred.resolve({ cart: makeCartState({ totalQuantity: 3 }) });
    await readyPromise;
    expect(observedReadyPromise).toBeUndefined();

    unsubscribe();
    localStore.destroy();
  });

  it("connect is idempotent and destroy removes cart event listeners", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const localStore = createCartStore();
    mockGetCart.mockResolvedValue({ cart: null });

    try {
      localStore.connect();
      localStore.connect();

      expect(
        addSpy.mock.calls.filter(([eventName]) => String(eventName).startsWith("shopify:cart:")),
      ).toHaveLength(4);

      localStore.destroy();
      localStore.destroy();

      expect(
        removeSpy.mock.calls.filter(([eventName]) => String(eventName).startsWith("shopify:cart:")),
      ).toHaveLength(4);
    } finally {
      localStore.destroy();
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it("destroy aborts pending line and discount submissions", async () => {
    const line = makeLine({ id: "line-1", quantity: 2 });
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 2 }));

    const linePromise = store.handleFormSubmit(
      submitForm({ lineId: "line-1" }, "intent", "increase"),
    );
    await nextTick();
    const lineSignal = mockUpdateCart.mock.calls[0][1].signal as AbortSignal;

    const discountPromise = store.handleFormSubmit(
      submitForm({ discountCode: "SAVE10" }, "intent", "discount-apply"),
    );
    await nextTick();
    const discountSignal = mockUpdateCart.mock.calls[1][1].signal as AbortSignal;

    store.destroy();

    expect(lineSignal.aborted).toBe(true);
    expect(discountSignal.aborted).toBe(true);
    await expect(linePromise).resolves.toBeUndefined();
    await expect(discountPromise).resolves.toBeUndefined();
  });
});

describe("CartStore.handleFormSubmit — line mutations", () => {
  const CART_RESULT = {
    cart: {
      id: "gid://shopify/Cart/123",
      totalQuantity: 4,
      cost: { totalAmount: { amount: "40", currencyCode: "USD" } },
      lines: [
        {
          id: "line-1",
          quantity: 4,
          cost: { totalAmount: { amount: "40", currencyCode: "USD" } },
        },
      ],
      discountCodes: [],
    },
  };

  beforeEach(() => {
    const line = makeLine({ id: "line-1", quantity: 3 });
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 3 }));
  });

  it("increase: optimistic +1 → Standard Action call → reconcile", async () => {
    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(getCartLines(store.getState().data)[0].quantity).toBe(4);
    expect(store.getState().data.totalQuantity).toBe(4);
    expect(store.getState().pending.lines).toContain("line-1");

    resolveUpdate(0, CART_RESULT);
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ id: "line-1", quantity: 4 }] },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(store.getState().pending.lines).not.toContain("line-1");
  });

  it("projects a line change before Standard Actions loads", async () => {
    resetStandardActionsForTests();
    Object.defineProperty(document, "readyState", { value: "loading", configurable: true });

    try {
      const promise = store.handleFormSubmit(
        submitForm({ lineId: "line-1" }, "intent", "increase"),
      );
      await new Promise((resolve) => setTimeout(resolve));

      expect(mockUpdateCart).not.toHaveBeenCalled();
      expect(getCartLines(store.getState().data)[0].quantity).toBe(4);
      expect(store.getState().pending.lines).toContain("line-1");

      document.dispatchEvent(new Event("DOMContentLoaded"));
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
      resolveUpdate(0, CART_RESULT);
      await promise;

      expect(store.getState().pending.lines).not.toContain("line-1");
    } finally {
      Object.defineProperty(document, "readyState", { value: "complete", configurable: true });
    }
  });

  it("decrease: optimistic -1", async () => {
    const event = submitForm({ lineId: "line-1" }, "intent", "decrease");
    const promise = store.handleFormSubmit(event);
    await nextTick();
    expect(getCartLines(store.getState().data)[0].quantity).toBe(2);

    resolveUpdate(0, {
      cart: {
        ...CART_RESULT.cart,
        totalQuantity: 2,
        lines: [
          {
            id: "line-1",
            quantity: 2,
            cost: { totalAmount: { amount: "20", currencyCode: "USD" } },
          },
        ],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ id: "line-1", quantity: 2 }] },
      expect.anything(),
    );
  });

  it("decrease to zero routes to remove (quantity: 0)", async () => {
    const line = makeLine({ id: "line-1", quantity: 1 });
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/456",
        lines: [line],
        totalQuantity: 1,
      }),
    );

    const event = submitForm({ lineId: "line-1" }, "intent", "decrease");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/456",
        totalQuantity: 0,
        cost: { totalAmount: { amount: "0", currencyCode: "USD" } },
        lines: [],
        discountCodes: [],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ id: "line-1", quantity: 0 }] },
      expect.anything(),
    );
  });

  it("remove: calls Standard Action with quantity 0", async () => {
    const event = submitForm({ lineId: "line-1" }, "intent", "remove");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        ...CART_RESULT.cart,
        totalQuantity: 0,
        lines: [],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ id: "line-1", quantity: 0 }] },
      expect.anything(),
    );
  });

  it("uses the server response to refresh other line costs after a removal", async () => {
    const discountedCost = {
      totalAmount: usd("90"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: null,
    };
    const cartId = "gid://shopify/Cart/discount-reprice";
    const lineA = makeLine({ id: "line-a", cost: discountedCost });
    const lineB = {
      ...makeLine({ id: "line-b", cost: discountedCost }),
      discountAllocations: [{ discountedAmount: usd("10") }],
    };
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB],
        totalQuantity: 2,
        cost: {
          subtotalAmount: usd("200"),
          totalAmount: usd("180"),
          checkoutChargeAmount: usd("180"),
        },
      }),
    );

    expect(getCartLines(store.getState().data)[1]).toMatchObject({
      cost: { totalAmount: usd("90") },
      discountAllocations: [{ discountedAmount: usd("10") }],
    });
    const promise = store.handleFormSubmit(submitForm({ lineId: "line-a" }, "intent", "remove"));
    await nextTick();

    const serverLineB = {
      ...lineB,
      cost: { ...discountedCost, totalAmount: usd("100") },
      discountAllocations: [],
    };
    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 1,
        cost: {
          subtotalAmount: usd("100"),
          totalAmount: usd("100"),
          checkoutChargeAmount: usd("100"),
        },
        lines: [serverLineB],
        discountCodes: [],
      },
    });
    await promise;

    expect(getCartLines(store.getState().data)).toMatchObject([
      { id: "line-b", cost: { totalAmount: usd("100") }, discountAllocations: [] },
    ]);
    expect(store.getState().data.cost.totalAmount).toEqual(usd("100"));
  });

  it("keeps a previously updated total-only line visible when another line is removed", async () => {
    const id = "gid://shopify/Cart/total-only-survivor";
    const lineA = makeLine({ id: "line-a" });
    const lineB = makeLine({ id: "line-b" });
    store.hydrate(makeCartState({ id, lines: [lineA, lineB], totalQuantity: 2 }));
    expect(getCartLines(store.getState().data)).toEqual([lineA, lineB]);
    const increase = mockUpdateCart({ lines: [{ id: lineB.id, quantity: 2 }] });
    const updated = { id: lineB.id, quantity: 2, cost: { totalAmount: usd("20") } };
    resolveUpdate(0, serverResult({ id, lines: [lineA, updated], totalQuantity: 3 }));
    await increase;
    expect(getCartLines(store.getState().data)).toEqual([lineA, updated]);

    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);
    const removal = mockUpdateCart({ lines: [{ id: lineA.id, quantity: 0 }] });
    const remaining = serverResult({ id, totalQuantity: 2, lines: [updated], cost: updated.cost });
    resolveUpdate(1, remaining);
    await removal;
    expect(getCartLines(store.getState().data)).toEqual([updated]);
    expect(store.getState().revalidating).toBe(true);

    refresh.resolve(remaining);
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(getCartLines(store.getState().data)).toEqual([updated]);
    expect(store.getState().data.totalQuantity).toBe(2);
    expect(store.getState().errors.network).toEqual([]);
    expect(mockGetCart).toHaveBeenCalledTimes(1);
  });

  it("invalidates omitted discounts on a repriced line until the refresh supplies them", async () => {
    const id = "gid://shopify/Cart/omitted-allocations";
    const lineA = makeLine({ id: "line-a" });
    const lineB = {
      ...makeLine({ id: "line-b" }),
      discountAllocations: [{ discountedAmount: usd("2") }],
    };
    lineB.cost.totalAmount = usd("8");
    store.hydrate(makeCartState({ id, lines: [lineA, lineB], totalQuantity: 2 }));
    expect(getCartLines(store.getState().data)[1]).toMatchObject({
      discountAllocations: [{ discountedAmount: usd("2") }],
    });
    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);
    const removal = mockUpdateCart({ lines: [{ id: lineA.id, quantity: 0 }] });
    const repriced = { id: lineB.id, quantity: 1, cost: { totalAmount: usd("9") } };
    resolveUpdate(0, serverResult({ id, lines: [repriced], cost: repriced.cost }));
    await removal;
    expect(getCartLines(store.getState().data)).toMatchObject([
      { ...repriced, discountAllocations: [] },
    ]);
    expect(store.getState().revalidating).toBe(true);

    const refreshed = {
      ...repriced,
      cost: { ...lineB.cost, ...repriced.cost },
      discountAllocations: [{ discountedAmount: usd("1") }],
    };
    refresh.resolve(serverResult({ id, lines: [refreshed], cost: refreshed.cost }));
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(getCartLines(store.getState().data)).toEqual([refreshed]);
    expect(store.getState().errors.network).toEqual([]);
    expect(mockGetCart).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "an updated line",
      mutation: [{ id: "line-b", quantity: 2 }],
      returned: { id: "line-b", quantity: 2, cost: { totalAmount: usd("18") } },
    },
    {
      label: "a repriced survivor",
      mutation: [{ id: "line-a", quantity: 0 }],
      returned: { id: "line-b", quantity: 1, cost: { totalAmount: usd("9") } },
    },
  ])(
    "reports a refresh error across retries when discount recovery for $label also omits allocations",
    async ({ mutation, returned }) => {
      const id = "gid://shopify/Cart/omitted-allocations-refresh";
      const lineA = makeLine({ id: "line-a" });
      const lineB = {
        ...makeLine({ id: "line-b" }),
        discountAllocations: [{ discountedAmount: usd("2") }],
      };
      lineB.cost.totalAmount = usd("8");
      store.hydrate(makeCartState({ id, lines: [lineA, lineB], totalQuantity: 2 }));

      const refresh = createDeferred();
      mockGetCart.mockReturnValue(refresh.promise);
      const update = mockUpdateCart({ lines: mutation });
      const lines = mutation[0].id === lineA.id ? [returned] : [lineA, returned];
      const totalQuantity = lines.reduce((sum, line) => sum + line.quantity, 0);
      const minimal = serverResult({ id, lines, totalQuantity, cost: returned.cost });
      resolveUpdate(0, minimal);
      await update;

      expect(store.getState().revalidating).toBe(true);
      refresh.resolve(minimal);
      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      expect(mockGetCart).toHaveBeenCalledTimes(1);
      expect(store.getState().errors.network).toEqual([
        { message: "Something went wrong refreshing your cart. Please try again." },
      ]);

      // Retrying a failed refresh must still reject a total-only response without allocations.
      const retry = createDeferred();
      mockGetCart.mockReturnValue(retry.promise);
      store.refresh();
      expect(store.getState().revalidating).toBe(true);
      retry.resolve(minimal);
      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      expect(mockGetCart).toHaveBeenCalledTimes(2);
      expect(store.getState().errors.network).toEqual([
        { message: "Something went wrong refreshing your cart. Please try again." },
      ]);

      // Once a retry supplies authoritative allocations, recovery completes and clears the error.
      const recoveredLine = {
        ...returned,
        cost: {
          amountPerQuantity: usd("10"),
          subtotalAmount: usd(returned.quantity === 2 ? "20" : "10"),
          totalAmount: returned.cost.totalAmount,
          compareAtAmountPerQuantity: null,
        },
        discountAllocations: [{ discountedAmount: usd(returned.quantity === 2 ? "2" : "1") }],
      };
      const recoveredLines = mutation[0].id === lineA.id ? [recoveredLine] : [lineA, recoveredLine];
      const recovered = createDeferred();
      mockGetCart.mockReturnValue(recovered.promise);
      store.refresh();
      expect(store.getState().revalidating).toBe(true);
      recovered.resolve(
        serverResult({ id, lines: recoveredLines, totalQuantity, cost: returned.cost }),
      );
      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      expect(mockGetCart).toHaveBeenCalledTimes(3);
      expect(store.getState().errors.network).toEqual([]);
      expect(
        getCartLines(store.getState().data).find((line) => line.id === "line-b"),
      ).toMatchObject({
        discountAllocations: recoveredLine.discountAllocations,
      });
    },
  );

  it("applies unrelated cart changes during retry refreshes while one line still lacks discount allocations", async () => {
    const id = "gid://shopify/Cart/partial-discount-recovery";
    const lineA = makeLine({ id: "line-a" });
    const lineB = {
      ...makeLine({ id: "line-b" }),
      discountAllocations: [{ discountedAmount: usd("2") }],
    };
    lineB.cost.totalAmount = usd("8");
    store.hydrate(makeCartState({ id, lines: [lineA, lineB], totalQuantity: 2 }));

    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);
    const update = mockUpdateCart({ lines: [{ id: "line-b", quantity: 2 }] });
    const minimalLineB = { id: "line-b", quantity: 2, cost: { totalAmount: usd("18") } };
    resolveUpdate(
      0,
      serverResult({
        id,
        lines: [lineA, minimalLineB],
        totalQuantity: 3,
        cost: { totalAmount: usd("28") },
      }),
    );
    await update;

    // Refresh confirms unrelated changes while line-b still omits allocations.
    refresh.resolve(
      serverResult({
        id,
        lines: [
          { id: "line-a", quantity: 3, cost: { totalAmount: usd("30") } },
          minimalLineB,
          { id: "line-c", quantity: 1, cost: { totalAmount: usd("10") } },
        ],
        totalQuantity: 6,
        cost: { totalAmount: usd("58") },
      }),
    );
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().errors.network).toHaveLength(1);
    expect(store.getState().data.totalQuantity).toBe(6);
    expect(store.getState().data.cost.totalAmount).toEqual(usd("58"));
    expect(getCartLines(store.getState().data)).toEqual([
      { id: "line-a", quantity: 3, cost: { totalAmount: usd("30") } },
      { ...minimalLineB, discountAllocations: [] },
      { id: "line-c", quantity: 1, cost: { totalAmount: usd("10") } },
    ]);

    // A retry recovers line-a prices and updates line-c, while line-b still omits allocations.
    const pricedLineA = makeLine({
      id: "line-a",
      quantity: 3,
      cost: {
        amountPerQuantity: usd("10"),
        subtotalAmount: usd("30"),
        totalAmount: usd("30"),
        compareAtAmountPerQuantity: null,
      },
    });
    const retry = createDeferred();
    mockGetCart.mockReturnValue(retry.promise);
    store.refresh();
    retry.resolve(
      serverResult({
        id,
        lines: [
          pricedLineA,
          minimalLineB,
          { id: "line-c", quantity: 2, cost: { totalAmount: usd("20") } },
        ],
        totalQuantity: 7,
        cost: { totalAmount: usd("68") },
      }),
    );
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().errors.network).toHaveLength(1);
    expect(store.getState().data.totalQuantity).toBe(7);
    expect(store.getState().data.cost.totalAmount).toEqual(usd("68"));
    expect(getCartLines(store.getState().data)).toEqual([
      pricedLineA,
      { ...minimalLineB, discountAllocations: [] },
      { id: "line-c", quantity: 2, cost: { totalAmount: usd("20") } },
    ]);

    // Once line-b supplies allocations, recovery completes and preserves line-a's prices.
    const recovered = createDeferred();
    mockGetCart.mockReturnValue(recovered.promise);
    store.refresh();
    recovered.resolve(
      serverResult({
        id,
        lines: [
          { id: "line-a", quantity: 3, cost: { totalAmount: usd("30") } },
          { ...minimalLineB, discountAllocations: [{ discountedAmount: usd("2") }] },
          { id: "line-c", quantity: 2, cost: { totalAmount: usd("20") } },
        ],
        totalQuantity: 7,
        cost: { totalAmount: usd("68") },
      }),
    );
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().errors.network).toEqual([]);
    expect(getCartLines(store.getState().data)).toEqual([
      pricedLineA,
      { ...minimalLineB, discountAllocations: [{ discountedAmount: usd("2") }] },
      { id: "line-c", quantity: 2, cost: { totalAmount: usd("20") } },
    ]);
  });

  it("clears the allocation requirement when a retry refresh confirms the line is gone", async () => {
    const id = "gid://shopify/Cart/omitted-allocations-removed-on-retry";
    const lineA = makeLine({ id: "line-a" });
    const lineB = {
      ...makeLine({ id: "line-b" }),
      discountAllocations: [{ discountedAmount: usd("2") }],
    };
    lineB.cost.totalAmount = usd("8");
    store.hydrate(makeCartState({ id, lines: [lineA, lineB], totalQuantity: 2 }));

    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);
    const update = mockUpdateCart({ lines: [{ id: "line-b", quantity: 2 }] });
    const minimal = serverResult({
      id,
      lines: [lineA, { id: "line-b", quantity: 2, cost: { totalAmount: usd("18") } }],
      totalQuantity: 3,
      cost: { totalAmount: usd("28") },
    });
    resolveUpdate(0, minimal);
    await update;

    refresh.resolve(minimal);
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().errors.network).toHaveLength(1);

    const retry = createDeferred();
    mockGetCart.mockReturnValue(retry.promise);
    store.refresh();
    retry.resolve(serverResult({ id, lines: [lineA], totalQuantity: 1, cost: lineA.cost }));
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().errors.network).toEqual([]);
    expect(getCartLines(store.getState().data)).toEqual([lineA]);
  });

  it("clears the recovery error when a mutation removes or resolves the last line missing allocations", async () => {
    const id = "gid://shopify/Cart/mutation-clears-recovery-error";
    const lineA = makeLine({ id: "line-a" });
    const lineB = {
      ...makeLine({ id: "line-b" }),
      discountAllocations: [{ discountedAmount: usd("2") }],
    };
    lineB.cost.totalAmount = usd("8");
    const lineC = {
      ...makeLine({ id: "line-c" }),
      discountAllocations: [{ discountedAmount: usd("1") }],
    };
    lineC.cost.totalAmount = usd("9");
    store.hydrate(makeCartState({ id, lines: [lineA, lineB, lineC], totalQuantity: 3 }));

    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);
    const batch = mockUpdateCart({
      lines: [
        { id: "line-b", quantity: 2 },
        { id: "line-c", quantity: 2 },
      ],
    });
    const minimalLineB = { id: "line-b", quantity: 2, cost: { totalAmount: usd("18") } };
    const minimalLineC = { id: "line-c", quantity: 2, cost: { totalAmount: usd("18") } };
    const minimal = serverResult({
      id,
      lines: [lineA, minimalLineB, minimalLineC],
      totalQuantity: 5,
      cost: { totalAmount: usd("46") },
    });
    resolveUpdate(0, minimal);
    await batch;

    refresh.resolve(minimal);
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().errors.network).toHaveLength(1);

    // Removing one tracked line while another still lacks allocations keeps the recovery error.
    const removeB = mockUpdateCart({ lines: [{ id: "line-b", quantity: 0 }] });
    resolveUpdate(
      1,
      serverResult({
        id,
        lines: [
          lineA,
          {
            ...makeLine({ id: "line-c", quantity: 2 }),
            cost: { ...lineC.cost, totalAmount: usd("18") },
          },
        ],
        totalQuantity: 3,
        cost: { totalAmount: usd("28") },
      }),
    );
    await removeB;
    expect(store.getState().errors.network).toHaveLength(1);

    // Removing the last tracked line with fully priced survivors clears the recovery error without another refresh.
    const removeC = mockUpdateCart({ lines: [{ id: "line-c", quantity: 0 }] });
    resolveUpdate(2, serverResult({ id, lines: [lineA], totalQuantity: 1, cost: lineA.cost }));
    await removeC;
    expect(store.getState().errors.network).toEqual([]);
    expect(getCartLines(store.getState().data)).toEqual([lineA]);
    expect(mockGetCart).toHaveBeenCalledTimes(1);
  });

  it("clears the recovery error when a mutation supplies the last missing discount allocations", async () => {
    const id = "gid://shopify/Cart/mutation-supplies-allocations";
    const lineA = makeLine({ id: "line-a" });
    const lineB = {
      ...makeLine({ id: "line-b" }),
      discountAllocations: [{ discountedAmount: usd("2") }],
    };
    lineB.cost.totalAmount = usd("8");
    store.hydrate(makeCartState({ id, lines: [lineA, lineB], totalQuantity: 2 }));

    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);
    const update = mockUpdateCart({ lines: [{ id: "line-b", quantity: 2 }] });
    const minimal = serverResult({
      id,
      lines: [lineA, { id: "line-b", quantity: 2, cost: { totalAmount: usd("18") } }],
      totalQuantity: 3,
      cost: { totalAmount: usd("28") },
    });
    resolveUpdate(0, minimal);
    await update;

    refresh.resolve(minimal);
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().errors.network).toHaveLength(1);

    const recoveredLineB = {
      ...makeLine({ id: "line-b", quantity: 3 }),
      cost: {
        amountPerQuantity: usd("10"),
        subtotalAmount: usd("30"),
        totalAmount: usd("27"),
        compareAtAmountPerQuantity: null,
      },
      discountAllocations: [{ discountedAmount: usd("3") }],
    };
    const nextUpdate = mockUpdateCart({ lines: [{ id: "line-b", quantity: 3 }] });
    resolveUpdate(
      1,
      serverResult({
        id,
        lines: [lineA, recoveredLineB],
        totalQuantity: 4,
        cost: { totalAmount: usd("37") },
      }),
    );
    await nextUpdate;
    expect(store.getState().errors.network).toEqual([]);
    expect(getCartLines(store.getState().data)).toEqual([lineA, recoveredLineB]);
    expect(mockGetCart).toHaveBeenCalledTimes(1);
  });

  it("clears allocation recovery when an overlapping single-line update supplies it", async () => {
    const id = "gid://shopify/Cart/overlapping-single-line-supplies-allocations";
    const lineA = makeLine({ id: "line-a" });
    const lineB = {
      ...makeLine({ id: "line-b" }),
      discountAllocations: [{ discountedAmount: usd("2") }],
    };
    lineB.cost.totalAmount = usd("8");
    store.hydrate(makeCartState({ id, lines: [lineA, lineB], totalQuantity: 2 }));

    const firstRefresh = createDeferred();
    const secondRefresh = createDeferred();
    mockGetCart
      .mockReturnValueOnce(firstRefresh.promise)
      .mockReturnValueOnce(secondRefresh.promise);

    // Removing A reprices B without discount allocations, starting recovery for B.
    const removeA = mockUpdateCart({ lines: [{ id: "line-a", quantity: 0 }] });
    resolveUpdate(
      0,
      serverResult({
        id,
        lines: [
          {
            id: "line-b",
            quantity: 1,
            cost: {
              amountPerQuantity: usd("10"),
              subtotalAmount: usd("10"),
              totalAmount: usd("10"),
            },
          },
        ],
        totalQuantity: 1,
        cost: { totalAmount: usd("10") },
      }),
    );
    await removeA;
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    // While the recovery refresh is in flight, a single-line update returns B's full breakdown.
    const recoveredLineB = {
      ...makeLine({ id: "line-b", quantity: 2 }),
      cost: {
        amountPerQuantity: usd("10"),
        subtotalAmount: usd("20"),
        totalAmount: usd("18"),
        compareAtAmountPerQuantity: null,
      },
      discountAllocations: [{ discountedAmount: usd("2") }],
    };
    const updateB = mockUpdateCart({ lines: [{ id: "line-b", quantity: 2 }] });
    resolveUpdate(
      1,
      serverResult({
        id,
        lines: [recoveredLineB],
        totalQuantity: 2,
        cost: { totalAmount: usd("18") },
      }),
    );
    await updateB;

    firstRefresh.resolve(
      serverResult({
        id,
        lines: [
          {
            id: "line-b",
            quantity: 1,
            cost: {
              amountPerQuantity: usd("10"),
              subtotalAmount: usd("10"),
              totalAmount: usd("10"),
            },
          },
        ],
        totalQuantity: 1,
        cost: { totalAmount: usd("10") },
      }),
    );
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(2));

    // The replacement refresh confirms the same quantity and prices, omitting allocations.
    secondRefresh.resolve(
      serverResult({
        id,
        lines: [
          {
            id: "line-b",
            quantity: 2,
            cost: {
              amountPerQuantity: usd("10"),
              subtotalAmount: usd("20"),
              totalAmount: usd("18"),
            },
          },
        ],
        totalQuantity: 2,
        cost: { totalAmount: usd("18") },
      }),
    );
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());

    expect(store.getState().errors.network).toEqual([]);
    expect(getCartLines(store.getState().data)).toEqual([recoveredLineB]);
  });

  it("clears the recovery error when a mutation removes the last line missing unit prices", async () => {
    const id = "gid://shopify/Cart/mutation-removes-missing-prices";
    const lineA = makeLine({ id: "line-a" });
    const lineB = makeLine({ id: "line-b" });
    const lineC = makeLine({ id: "line-c" });
    store.hydrate(makeCartState({ id, lines: [lineA, lineB, lineC], totalQuantity: 3 }));

    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);
    const removeA = mockUpdateCart({ lines: [{ id: "line-a", quantity: 0 }] });
    const partial = serverResult({
      id,
      lines: [lineC, { id: "line-b", quantity: 2, cost: { totalAmount: usd("20") } }],
      totalQuantity: 3,
      cost: { totalAmount: usd("30") },
    });
    resolveUpdate(0, partial);
    await removeA;

    refresh.resolve(partial);
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().errors.network).toHaveLength(1);

    const removeB = mockUpdateCart({ lines: [{ id: "line-b", quantity: 0 }] });
    resolveUpdate(1, serverResult({ id, lines: [lineC], totalQuantity: 1, cost: lineC.cost }));
    await removeB;
    expect(store.getState().errors.network).toEqual([]);
    expect(getCartLines(store.getState().data)).toEqual([lineC]);
    expect(mockGetCart).toHaveBeenCalledTimes(1);
  });

  it("clears the recovery error when a discount update supplies the last missing discount allocations", async () => {
    const id = "gid://shopify/Cart/discount-update-clears-recovery-error";
    const lineA = makeLine({ id: "line-a" });
    const lineB = {
      ...makeLine({ id: "line-b" }),
      discountAllocations: [{ discountedAmount: usd("2") }],
    };
    lineB.cost.totalAmount = usd("8");
    store.hydrate(makeCartState({ id, lines: [lineA, lineB], totalQuantity: 2 }));

    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);
    const update = mockUpdateCart({ lines: [{ id: "line-b", quantity: 2 }] });
    const minimal = serverResult({
      id,
      lines: [lineA, { id: "line-b", quantity: 2, cost: { totalAmount: usd("18") } }],
      totalQuantity: 3,
      cost: { totalAmount: usd("28") },
    });
    resolveUpdate(0, minimal);
    await update;

    refresh.resolve(minimal);
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().errors.network).toHaveLength(1);

    // A discount response that still omits allocations keeps the recovery error.
    const firstDiscount = mockUpdateCart({ discountCodes: ["TRY1"] });
    resolveUpdate(
      1,
      serverResult({
        id,
        lines: [lineA, { id: "line-b", quantity: 2, cost: { totalAmount: usd("18") } }],
        totalQuantity: 3,
        cost: { totalAmount: usd("28") },
        discountCodes: [{ code: "TRY1", applicable: false }],
      }),
    );
    await firstDiscount;
    expect(store.getState().errors.network).toHaveLength(1);

    // Once a discount update supplies the missing allocations, the recovery error clears without refreshing.
    const recoveredLineB = {
      ...makeLine({ id: "line-b", quantity: 2 }),
      cost: {
        amountPerQuantity: usd("10"),
        subtotalAmount: usd("20"),
        totalAmount: usd("15"),
        compareAtAmountPerQuantity: null,
      },
      discountAllocations: [{ discountedAmount: usd("5") }],
    };
    const secondDiscount = mockUpdateCart({ discountCodes: ["SAVE5"] });
    resolveUpdate(
      2,
      serverResult({
        id,
        lines: [lineA, recoveredLineB],
        totalQuantity: 3,
        cost: { totalAmount: usd("25") },
        discountCodes: [{ code: "SAVE5", applicable: true }],
      }),
    );
    await secondDiscount;
    expect(store.getState().errors.network).toEqual([]);
    expect(getCartLines(store.getState().data)).toEqual([lineA, recoveredLineB]);
    expect(mockGetCart).toHaveBeenCalledTimes(1);
  });

  it("clears the recovery error when adding to the last tracked line supplies its missing allocations", async () => {
    const id = "gid://shopify/Cart/add-clears-recovery-error";
    const variantB = "gid://shopify/ProductVariant/b";
    const lineA = makeLine({ id: "line-a" });
    const lineB = {
      ...lineWithMerchandise("line-b", 1, variantB),
      discountAllocations: [{ discountedAmount: usd("2") }],
    };
    lineB.cost.totalAmount = usd("8");
    store.hydrate(makeCartState({ id, lines: [lineA, lineB], totalQuantity: 2 }));

    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);
    const update = mockUpdateCart({ lines: [{ id: "line-b", quantity: 2 }] });
    const minimal = serverResult({
      id,
      lines: [lineA, { id: "line-b", quantity: 2, cost: { totalAmount: usd("18") } }],
      totalQuantity: 3,
      cost: { totalAmount: usd("28") },
    });
    resolveUpdate(0, minimal);
    await update;

    refresh.resolve(minimal);
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().errors.network).toHaveLength(1);

    const recoveredLineB = {
      ...lineWithMerchandise("line-b", 3, variantB),
      cost: {
        amountPerQuantity: usd("10"),
        subtotalAmount: usd("30"),
        totalAmount: usd("27"),
        compareAtAmountPerQuantity: null,
      },
      discountAllocations: [{ discountedAmount: usd("3") }],
    };
    const addMore = mockUpdateCart({ lines: [{ merchandiseId: variantB, quantity: 1 }] });
    resolveUpdate(
      1,
      serverResult({
        id,
        lines: [lineA, recoveredLineB],
        totalQuantity: 4,
        cost: { totalAmount: usd("37") },
      }),
    );
    await addMore;
    expect(store.getState().errors.network).toEqual([]);
    expect(getCartLines(store.getState().data)).toEqual([lineA, recoveredLineB]);
    expect(mockGetCart).toHaveBeenCalledTimes(1);
  });

  it("preserves existing line cost fields when adopting a minimal Standard Events response", async () => {
    const hydratedCost = {
      totalAmount: usd("90"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: usd("120"),
    };
    const cartId = "gid://shopify/Cart/minimal-event-reprice";
    const lineA = makeLine({ id: "line-a", cost: hydratedCost });
    const lineB = makeLine({ id: "line-b", cost: hydratedCost });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB],
        totalQuantity: 2,
        cost: {
          subtotalAmount: usd("200"),
          totalAmount: usd("180"),
          checkoutChargeAmount: usd("180"),
        },
      }),
    );

    const promise = store.handleFormSubmit(submitForm({ lineId: "line-a" }, "intent", "remove"));
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 1,
        cost: { totalAmount: usd("100") },
        lines: [{ id: "line-b", quantity: 1, cost: { totalAmount: usd("100") } }],
        discountCodes: [],
      },
    });
    await promise;

    const remainingLine = getCartLines(store.getState().data).find((line) => line.id === "line-b");
    assert(remainingLine, "expected the remaining cart line");
    expect(remainingLine.cost).toEqual({
      totalAmount: usd("100"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: usd("120"),
    });
  });

  it("preserves surviving line cost and merchandise when a removal canonicalizes line IDs", async () => {
    const hydratedCost = {
      totalAmount: usd("90"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: usd("120"),
    };
    const cartId = "gid://shopify/Cart/canonical-removal-reprice";
    const lineA = makeLine({ id: "line-a", cost: hydratedCost });
    const lineB = makeLine({
      id: "line-b",
      cost: hydratedCost,
      merchandise: { id: "variant-b", title: "Medium", product: { title: "Hoodie" } },
    });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB],
        totalQuantity: 2,
        cost: {
          subtotalAmount: usd("200"),
          totalAmount: usd("180"),
          checkoutChargeAmount: usd("180"),
        },
      }),
    );

    const promise = store.handleFormSubmit(submitForm({ lineId: "line-a" }, "intent", "remove"));
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 1,
        cost: { totalAmount: usd("100") },
        lines: [{ id: "line-b?cart=123", quantity: 1, cost: { totalAmount: usd("100") } }],
        discountCodes: [],
      },
    });
    await promise;

    const remainingLine = getCartLines(store.getState().data).find(
      (line) => line.id === "line-b?cart=123",
    );
    assert(remainingLine, "expected the canonicalized remaining cart line");
    expect(remainingLine.cost).toEqual({
      totalAmount: usd("100"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: usd("120"),
    });
    expect(remainingLine.merchandise).toEqual(lineB.merchandise);
  });

  it.each([
    {
      label: "unchanged quantity",
      quantity: 2,
      refreshedId: "line-b?cart=123",
      firstRefresh: "complete" as const,
    },
    {
      label: "canonical refresh",
      quantity: 3,
      refreshedId: "line-b?cart=123",
      firstRefresh: "complete" as const,
    },
    {
      label: "reverse-renamed refresh",
      quantity: 3,
      refreshedId: "line-b",
      firstRefresh: "complete" as const,
    },
    {
      label: "incomplete then reverse-renamed refresh",
      quantity: 3,
      refreshedId: "line-b",
      firstRefresh: "incomplete" as const,
    },
    {
      label: "failed then reverse-renamed refresh",
      quantity: 3,
      refreshedId: "line-b",
      firstRefresh: "failed" as const,
    },
  ])(
    "keeps errors clearable when a removal canonicalizes a survivor ($label)",
    async ({ quantity, refreshedId, firstRefresh }) => {
      const cartId = "gid://shopify/Cart/canonical-removal-error";
      const lineA = makeLine({ id: "line-a", quantity: 1 });
      const lineB = lineWithMerchandise("line-b", 2, "variant-b");
      store.hydrate(makeCartState({ id: cartId, lines: [lineA, lineB], totalQuantity: 3 }));

      const failedIncreaseB = store.handleFormSubmit(
        submitForm({ lineId: "line-b" }, "intent", "increase"),
      );
      await nextTick();
      resolveUpdate(0, {
        cart: {
          id: cartId,
          totalQuantity: 3,
          cost: { totalAmount: usd("30") },
          lines: [lineA, lineB],
          discountCodes: [],
        },
        userErrors: [{ code: "MAXIMUM_EXCEEDED", message: "Only 2 left", field: ["lines", "0"] }],
      });
      await failedIncreaseB;
      expect(store.getState().errors.lines.get("line-b")?.userErrors).toHaveLength(1);

      const refresh = createDeferred();
      mockGetCart.mockReturnValue(refresh.promise);
      const removeA = store.handleFormSubmit(submitForm({ lineId: "line-a" }, "intent", "remove"));
      await nextTick();
      const canonicalId = "line-b?cart=123";
      const totalAmount = usd(quantity === 2 ? "20" : "30");
      resolveUpdate(1, {
        cart: {
          id: cartId,
          totalQuantity: quantity,
          cost: { totalAmount },
          lines: [{ id: canonicalId, quantity, cost: { totalAmount } }],
          discountCodes: [],
        },
      });
      await removeA;

      expect(getCartLines(store.getState().data)[0].id).toBe(canonicalId);
      expect(store.getState().errors.lines.get(canonicalId)?.userErrors).toEqual([
        { code: "MAXIMUM_EXCEEDED", message: "Only 2 left", field: ["lines", "0"] },
      ]);
      expect(store.getState().errors.lines.has("line-b")).toBe(false);

      if (quantity !== lineB.quantity) {
        expect(store.getState().revalidating).toBe(true);
        const priced = makeLine({ id: refreshedId, quantity });
        priced.cost.totalAmount = totalAmount;
        priced.cost.subtotalAmount = totalAmount;
        if (firstRefresh !== "complete") {
          if (firstRefresh === "failed") {
            refresh.reject(new Error("offline"));
          } else {
            refresh.resolve(
              serverResult({
                id: cartId,
                totalQuantity: quantity,
                lines: [{ id: refreshedId, quantity, cost: { totalAmount } }],
              }),
            );
          }
          await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
          expect(store.getState().errors.network).toHaveLength(1);
          const expectedId = firstRefresh === "failed" ? canonicalId : refreshedId;
          expect(getCartLines(store.getState().data)[0].id).toBe(expectedId);
          expect(getCartLines(store.getState().data)[0].quantity).toBe(
            firstRefresh === "failed" ? lineB.quantity : quantity,
          );
          expect(store.getState().errors.lines.get(expectedId)?.userErrors).toEqual([
            { code: "MAXIMUM_EXCEEDED", message: "Only 2 left", field: ["lines", "0"] },
          ]);

          const retryRefresh = createDeferred();
          mockGetCart.mockReturnValue(retryRefresh.promise);
          store.refresh();
          expect(store.getState().revalidating).toBe(true);
          retryRefresh.resolve(
            serverResult({ id: cartId, totalQuantity: quantity, lines: [priced] }),
          );
        } else {
          refresh.resolve(serverResult({ id: cartId, totalQuantity: quantity, lines: [priced] }));
        }
        await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
        expect(store.getState().errors.network).toEqual([]);
        expect(getCartLines(store.getState().data)).toEqual([
          { ...priced, merchandise: lineB.merchandise },
        ]);
      }

      const activeId = quantity === lineB.quantity ? canonicalId : refreshedId;
      const inactiveId = activeId === canonicalId ? "line-b" : canonicalId;
      expect(store.getState().errors.lines.get(activeId)?.userErrors).toEqual([
        { code: "MAXIMUM_EXCEEDED", message: "Only 2 left", field: ["lines", "0"] },
      ]);
      expect(store.getState().errors.lines.has(inactiveId)).toBe(false);

      const retryB = store.handleFormSubmit(submitForm({ lineId: activeId }, "intent", "decrease"));
      await nextTick();
      expect(store.getState().errors.lines.has(activeId)).toBe(false);
      expect(store.getState().errors.lines.size).toBe(0);
      resolveUpdate(2, {
        cart: {
          id: cartId,
          totalQuantity: 1,
          cost: { totalAmount: usd("10") },
          lines: [{ id: activeId, quantity: 1, cost: { totalAmount: usd("10") } }],
          discountCodes: [],
        },
      });
      await retryB;
    },
  );

  it("uses the server response to refresh other line costs after a quantity change", async () => {
    const discountedCost = {
      totalAmount: usd("90"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: null,
    };
    const cartId = "gid://shopify/Cart/quantity-discount-reprice";
    const lineA = makeLine({ id: "line-a", quantity: 2, cost: discountedCost });
    const lineB = makeLine({ id: "line-b", quantity: 1, cost: discountedCost });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB],
        totalQuantity: 3,
        cost: {
          subtotalAmount: usd("300"),
          totalAmount: usd("270"),
          checkoutChargeAmount: usd("270"),
        },
      }),
    );

    const promise = store.handleFormSubmit(submitForm({ lineId: "line-a" }, "intent", "decrease"));
    await nextTick();

    const serverLineA = {
      ...lineA,
      quantity: 1,
      cost: { ...discountedCost, totalAmount: usd("100") },
    };
    const serverLineB = { ...lineB, cost: { ...discountedCost, totalAmount: usd("100") } };
    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 2,
        cost: {
          subtotalAmount: usd("200"),
          totalAmount: usd("200"),
          checkoutChargeAmount: usd("200"),
        },
        lines: [serverLineA, serverLineB],
        discountCodes: [],
      },
    });
    await promise;

    const remainingLineB = getCartLines(store.getState().data).find((line) => line.id === "line-b");
    assert(remainingLineB, "expected the untouched cart line");
    expect(remainingLineB.cost.totalAmount).toEqual(usd("100"));
    expect(store.getState().data.cost.totalAmount).toEqual(usd("200"));
  });

  it("preserves a pending update on another line when a single-line removal overlaps it", async () => {
    const cartId = "gid://shopify/Cart/overlapping-removal";
    const lineA = makeLine({ id: "line-a", quantity: 1 });
    const lineB = makeLine({ id: "line-b", quantity: 1 });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB],
        totalQuantity: 2,
      }),
    );
    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);

    const removeA = store.handleFormSubmit(submitForm({ lineId: "line-a" }, "intent", "remove"));
    await nextTick();
    const increaseB = store.handleFormSubmit(
      submitForm({ lineId: "line-b" }, "intent", "increase"),
    );
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 1,
        cost: { subtotalAmount: usd("10"), totalAmount: usd("10") },
        lines: [makeLine({ id: "line-b", quantity: 1 })],
        discountCodes: [],
      },
    });
    await removeA;

    const pendingLineB = getCartLines(store.getState().data).find((line) => line.id === "line-b");
    assert(pendingLineB, "expected line-b to stay in cart");
    expect(pendingLineB.quantity).toBe(2);
    expect(store.getState().pending.lines).toContain("line-b");

    const updatedLineB = makeLine({ id: "line-b", quantity: 2 });
    resolveUpdate(1, {
      cart: {
        id: cartId,
        totalQuantity: 2,
        cost: { subtotalAmount: usd("20"), totalAmount: usd("20") },
        lines: [updatedLineB],
        discountCodes: [],
      },
    });
    await increaseB;
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({
      cart: makeCartState({ id: cartId, lines: [updatedLineB], totalQuantity: 2 }),
    });
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(
      getCartLines(store.getState().data).map(({ id, quantity }) => ({ id, quantity })),
    ).toEqual([{ id: "line-b", quantity: 2 }]);
  });

  it("set: uses explicit quantity from FormData", async () => {
    const event = submitForm({ lineId: "line-1", quantity: "7" }, "intent", "set");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(getCartLines(store.getState().data)[0].quantity).toBe(7);

    resolveUpdate(0, {
      cart: {
        ...CART_RESULT.cart,
        totalQuantity: 7,
        lines: [
          {
            id: "line-1",
            quantity: 7,
            cost: { totalAmount: { amount: "70", currencyCode: "USD" } },
          },
        ],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ id: "line-1", quantity: 7 }] },
      expect.anything(),
    );
  });

  it("set followed by increase uses the typed optimistic quantity as the base", async () => {
    const setEvent = submitForm({ lineId: "line-1", quantity: "7" }, "intent", "set");
    const setPromise = store.handleFormSubmit(setEvent);
    await nextTick();

    expect(getCartLines(store.getState().data)[0].quantity).toBe(7);

    const firstSignal = mockUpdateCart.mock.calls[0][1].signal as AbortSignal;

    const increaseEvent = submitForm({ lineId: "line-1", quantity: "7" }, "intent", "increase");
    const increasePromise = store.handleFormSubmit(increaseEvent);
    await nextTick();

    expect(firstSignal.aborted).toBe(true);
    expect(getCartLines(store.getState().data)[0].quantity).toBe(8);
    expect(mockUpdateCart).toHaveBeenCalledTimes(2);
    expect(mockUpdateCart.mock.calls[0][0]).toEqual({
      lines: [{ id: "line-1", quantity: 7 }],
    });
    expect(mockUpdateCart.mock.calls[1][0]).toEqual({
      lines: [{ id: "line-1", quantity: 8 }],
    });

    resolveUpdate(1, {
      cart: {
        ...CART_RESULT.cart,
        totalQuantity: 8,
        lines: [
          {
            id: "line-1",
            quantity: 8,
            cost: { totalAmount: { amount: "80", currencyCode: "USD" } },
          },
        ],
      },
    });
    await Promise.all([setPromise, increasePromise]);

    expect(getCartLines(store.getState().data)[0].quantity).toBe(8);
    expect(store.getState().pending.lines).not.toContain("line-1");
  });

  it("set: clamps to quantityAvailable when present", async () => {
    const currentQuantity = 2;
    const quantityAvailable = 4;
    const requestedQuantity = 10;
    const clampedTotalAmount = "40";

    store.destroy();
    store = createCartStore();
    mockGetCart.mockResolvedValue({ cart: null });
    store.connect();

    const line = {
      ...makeLine({ id: "line-1", quantity: currentQuantity }),
      merchandise: {
        id: "gid://shopify/ProductVariant/1",
        title: "Small",
        product: { title: "T-Shirt" },
        quantityAvailable,
      },
    };
    store.hydrate(makeCartState({ lines: [line], totalQuantity: currentQuantity }));

    const event = submitForm(
      { lineId: "line-1", quantity: String(requestedQuantity) },
      "intent",
      "set",
    );
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(getCartLines(store.getState().data)[0].quantity).toBe(quantityAvailable);

    resolveUpdate(0, {
      cart: {
        ...CART_RESULT.cart,
        totalQuantity: quantityAvailable,
        lines: [
          {
            id: "line-1",
            quantity: quantityAvailable,
            cost: { totalAmount: { amount: clampedTotalAmount, currencyCode: "USD" } },
          },
        ],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ id: "line-1", quantity: quantityAvailable }] },
      expect.anything(),
    );
  });

  it("set: does not clamp to inventory when quantityAvailable is absent", async () => {
    const currentQuantity = 2;
    const requestedQuantity = 10;
    const requestedTotalAmount = "100";

    store.destroy();
    store = createCartStore();
    mockGetCart.mockResolvedValue({ cart: null });
    store.connect();

    const line = {
      ...makeLine({ id: "line-1", quantity: currentQuantity }),
      merchandise: {
        id: "gid://shopify/ProductVariant/1",
        title: "Small",
        product: { title: "T-Shirt" },
      },
    };
    store.hydrate(makeCartState({ lines: [line], totalQuantity: currentQuantity }));

    const event = submitForm(
      { lineId: "line-1", quantity: String(requestedQuantity) },
      "intent",
      "set",
    );
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(getCartLines(store.getState().data)[0].quantity).toBe(requestedQuantity);

    resolveUpdate(0, {
      cart: {
        ...CART_RESULT.cart,
        totalQuantity: requestedQuantity,
        lines: [
          {
            id: "line-1",
            quantity: requestedQuantity,
            cost: { totalAmount: { amount: requestedTotalAmount, currencyCode: "USD" } },
          },
        ],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ id: "line-1", quantity: requestedQuantity }] },
      expect.anything(),
    );
  });

  it.each([0, -2])(
    "set: a positive quantity is sent as-is when quantityAvailable is %i (untracked or oversold inventory is not a cap)",
    async (quantityAvailable) => {
      const currentQuantity = 2;
      const requestedQuantity = 3;

      store.destroy();
      store = createCartStore();
      mockGetCart.mockResolvedValue({ cart: null });
      store.connect();

      const line = {
        ...makeLine({ id: "line-1", quantity: currentQuantity }),
        merchandise: {
          id: "gid://shopify/ProductVariant/1",
          title: "Small",
          product: { title: "T-Shirt" },
          quantityAvailable,
        },
      };
      store.hydrate(makeCartState({ lines: [line], totalQuantity: currentQuantity }));

      const event = submitForm(
        { lineId: "line-1", quantity: String(requestedQuantity) },
        "intent",
        "set",
      );
      const promise = store.handleFormSubmit(event);
      await nextTick();

      const optimisticLines = getCartLines(store.getState().data);
      expect(optimisticLines.map((l) => ({ id: l.id, quantity: l.quantity }))).toEqual([
        { id: "line-1", quantity: requestedQuantity },
      ]);
      expect(mockUpdateCart).toHaveBeenCalledWith(
        { lines: [{ id: "line-1", quantity: requestedQuantity }] },
        expect.anything(),
      );

      resolveUpdate(
        0,
        serverCart(requestedQuantity, [{ id: "line-1", quantity: requestedQuantity }]),
      );
      await promise;
    },
  );

  it("set: quantity 0 routes to remove", async () => {
    const event = submitForm({ lineId: "line-1", quantity: "0" }, "intent", "set");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        ...CART_RESULT.cart,
        totalQuantity: 0,
        lines: [],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ id: "line-1", quantity: 0 }] },
      expect.anything(),
    );
  });

  it("set: negative quantity routes to remove", async () => {
    const event = submitForm({ lineId: "line-1", quantity: "-5" }, "intent", "set");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        ...CART_RESULT.cart,
        totalQuantity: 0,
        lines: [],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ id: "line-1", quantity: 0 }] },
      expect.anything(),
    );
  });

  it("set: NaN quantity falls back to default minimum", async () => {
    const event = submitForm({ lineId: "line-1", quantity: "abc" }, "intent", "set");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(getCartLines(store.getState().data)[0].quantity).toBe(1);

    resolveUpdate(0, {
      cart: {
        ...CART_RESULT.cart,
        totalQuantity: 1,
        lines: [
          {
            id: "line-1",
            quantity: 1,
            cost: { totalAmount: { amount: "10", currencyCode: "USD" } },
          },
        ],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ id: "line-1", quantity: 1 }] },
      expect.anything(),
    );
  });
});

describe("CartStore.handleFormSubmit — discount mutations", () => {
  beforeEach(() => {
    store.hydrate(
      makeCartState({
        discountCodes: [{ code: "EXISTING", applicable: true }],
      }),
    );
  });

  it("discount-apply sends string[] payload", async () => {
    const event = submitForm({ discountCode: "NEW10" }, "intent", "discount-apply");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 0,
        cost: { totalAmount: { amount: "0", currencyCode: "USD" } },
        lines: [],
        discountCodes: [
          { code: "EXISTING", applicable: true },
          { code: "NEW10", applicable: true },
        ],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { discountCodes: ["EXISTING", "NEW10"] },
      expect.anything(),
    );
  });

  it("discount-apply tracks pending.discountCodes", async () => {
    const event = submitForm({ discountCode: "NEW10" }, "intent", "discount-apply");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(store.getState().pending.discountCodes.size).toBeGreaterThan(0);

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 0,
        cost: { totalAmount: { amount: "0", currencyCode: "USD" } },
        lines: [],
        discountCodes: [
          { code: "EXISTING", applicable: true },
          { code: "NEW10", applicable: true },
        ],
      },
    });
    await promise;

    expect(store.getState().pending.discountCodes.size).toBe(0);
  });

  it("discount-apply tracks pending.cost", async () => {
    const event = submitForm({ discountCode: "NEW10" }, "intent", "discount-apply");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(store.getState().pending.cost).toBe(true);

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 0,
        cost: { totalAmount: { amount: "0", currencyCode: "USD" } },
        lines: [],
        discountCodes: [
          { code: "EXISTING", applicable: true },
          { code: "NEW10", applicable: true },
        ],
      },
    });
    await promise;

    expect(store.getState().pending.cost).toBe(false);
  });

  it("discount-apply settles line prices from the server cart", async () => {
    const originalAmount = "20";
    const discountedAmount = "15";
    const line = makeLine({
      id: "line-1",
      quantity: 1,
      cost: {
        totalAmount: { amount: originalAmount, currencyCode: "USD" },
        subtotalAmount: { amount: originalAmount, currencyCode: "USD" },
        amountPerQuantity: { amount: originalAmount, currencyCode: "USD" },
        compareAtAmountPerQuantity: null,
      },
    });
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 1 }));

    const event = submitForm({ discountCode: "NEW10" }, "intent", "discount-apply");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        ...makeCartState({
          lines: [
            makeLine({
              id: "line-1",
              quantity: 1,
              cost: {
                totalAmount: { amount: discountedAmount, currencyCode: "USD" },
                subtotalAmount: { amount: discountedAmount, currencyCode: "USD" },
                amountPerQuantity: { amount: discountedAmount, currencyCode: "USD" },
                compareAtAmountPerQuantity: null,
              },
            }),
          ],
          cost: {
            ...EMPTY_CART_DATA.cost,
            subtotalAmount: { amount: discountedAmount, currencyCode: "USD" },
          },
          discountCodes: [
            { code: "EXISTING", applicable: true },
            { code: "NEW10", applicable: true },
          ],
        }),
      },
    });
    await promise;

    const [settledLine] = getCartLines(store.getState().data);
    assert(settledLine, "expected discount response to settle a cart line");
    expect(settledLine.cost.totalAmount.amount).toBe(discountedAmount);
    expect(store.getState().data.cost.subtotalAmount.amount).toBe(discountedAmount);
  });

  it("discount-apply preserves applicable status for existing codes during optimistic phase", async () => {
    const event = submitForm({ discountCode: "NEW10" }, "intent", "discount-apply");
    store.handleFormSubmit(event);
    await nextTick();

    const optimistic = store.getState().data.discountCodes;
    const existing = optimistic.find((dc) => dc.code === "EXISTING");
    const added = optimistic.find((dc) => dc.code === "NEW10");

    expect(existing?.applicable).toBe(true);
    expect(added?.applicable).toBe(false);
  });

  it("discount-apply routes SFAPI warnings to the non-applicable code", async () => {
    const event = submitForm({ discountCode: "BOGUS" }, "intent", "discount-apply");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 0,
        cost: { totalAmount: { amount: "0", currencyCode: "USD" } },
        lines: [],
        discountCodes: [
          { code: "EXISTING", applicable: true },
          { code: "BOGUS", applicable: false },
        ],
      },
      warnings: [
        {
          code: "DISCOUNT_NOT_FOUND",
          message: "Discount code BOGUS was not found",
          target: "gid://shopify/Cart/123",
        },
      ],
    });
    await promise;

    const codeErrors = store.getState().errors.discountCodes.get("BOGUS");
    expect(codeErrors?.warnings).toHaveLength(1);
    expect(codeErrors?.warnings[0].message).toBe("Discount code BOGUS was not found");
    expect(codeErrors?.warnings[0].code).toBe("DISCOUNT_NOT_FOUND");

    expect(store.getState().errors.cart.warnings).toHaveLength(0);
  });

  it("discount-remove sends filtered string[] payload", async () => {
    const event = submitForm({ discountCode: "EXISTING" }, "intent", "discount-remove");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 0,
        cost: { totalAmount: { amount: "0", currencyCode: "USD" } },
        lines: [],
        discountCodes: [],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalledWith({ discountCodes: [] }, expect.anything());
  });
});

describe("CartStore.handleFormSubmit — concurrency", () => {
  beforeEach(() => {
    const line = makeLine({ id: "line-1", quantity: 3 });
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 3 }));
  });

  it("rapid clicks abort prior request, only last executes", async () => {
    const e1 = submitForm({ lineId: "line-1" }, "intent", "increase");
    const p1 = store.handleFormSubmit(e1);

    const e2 = submitForm({ lineId: "line-1" }, "intent", "increase");
    const p2 = store.handleFormSubmit(e2);
    await nextTick();

    resolveUpdate(1, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 5,
        cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 5,
            cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
    });

    await p1;
    await p2;

    expect(store.getState().pending.lines).not.toContain("line-1");
  });

  it("cross-line independence: line A mutation does not cancel line B", async () => {
    const lineA = makeLine({ id: "line-a", quantity: 2 });
    const lineB = makeLine({ id: "line-b", quantity: 3 });
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/789",
        lines: [lineA, lineB],
        totalQuantity: 5,
      }),
    );

    const eA = submitForm({ lineId: "line-a" }, "intent", "increase");
    const pA = store.handleFormSubmit(eA);

    const eB = submitForm({ lineId: "line-b" }, "intent", "increase");
    const pB = store.handleFormSubmit(eB);
    await nextTick();

    expect(mockUpdateCart).toHaveBeenCalledTimes(2);

    const sharedResult = {
      cart: {
        id: "gid://shopify/Cart/789",
        totalQuantity: 7,
        cost: { totalAmount: { amount: "70", currencyCode: "USD" } },
        lines: [
          {
            id: "line-a",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
          {
            id: "line-b",
            quantity: 4,
            cost: { totalAmount: { amount: "40", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
    };

    resolveUpdate(0, sharedResult);
    resolveUpdate(1, sharedResult);

    await pA;
    await pB;
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("concurrent rollback: failing line A does not clobber line B", async () => {
    const lineA = makeLine({ id: "line-a", quantity: 2 });
    const lineB = makeLine({ id: "line-b", quantity: 3 });
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/789",
        lines: [lineA, lineB],
        totalQuantity: 5,
      }),
    );

    const eA = submitForm({ lineId: "line-a" }, "intent", "increase");
    const pA = store.handleFormSubmit(eA);

    const eB = submitForm({ lineId: "line-b" }, "intent", "increase");
    const pB = store.handleFormSubmit(eB);
    await nextTick();

    expect(getCartLines(store.getState().data).find((l) => l.id === "line-a")?.quantity).toBe(3);
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-b")?.quantity).toBe(4);

    rejectUpdate(0, new Error("Network error"));

    await expect(pA).rejects.toThrow("Network error");

    expect(getCartLines(store.getState().data).find((l) => l.id === "line-a")?.quantity).toBe(2);
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-b")?.quantity).toBe(4);

    resolveUpdate(1, {
      cart: {
        id: "gid://shopify/Cart/789",
        totalQuantity: 6,
        cost: { totalAmount: { amount: "60", currencyCode: "USD" } },
        lines: [
          {
            id: "line-a",
            quantity: 2,
            cost: { totalAmount: { amount: "20", currencyCode: "USD" } },
          },
          {
            id: "line-b",
            quantity: 4,
            cost: { totalAmount: { amount: "40", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
    });
    await pB;
  });

  it("concurrent removes: a stale out-of-order snapshot does not resurrect removed lines", async () => {
    const lineA = makeLine({ id: "line-a", quantity: 1 });
    const lineB = makeLine({ id: "line-b", quantity: 1 });
    const lineC = makeLine({ id: "line-c", quantity: 1 });
    const cartId = "gid://shopify/Cart/789";
    const checkoutUrl = "https://checkout.example.test/cart";
    const note = "Keep this note";
    const pageInfo = { hasNextPage: false };
    const authoritativeCost = {
      ...EMPTY_CART_DATA.cost,
      totalAmount: { amount: "5", currencyCode: "USD" },
    };
    mockGetCart.mockResolvedValue({
      cart: {
        id: cartId,
        totalQuantity: 0,
        cost: authoritativeCost,
        lines: [],
        discountCodes: [],
      },
    });
    store.hydrate(
      makeCartState({
        id: cartId,
        checkoutUrl,
        note,
        lines: { nodes: [lineA, lineB, lineC], pageInfo },
        totalQuantity: 3,
        customField: "preserved",
      }),
    );

    const pA = store.handleFormSubmit(submitForm({ lineId: "line-a" }, "intent", "remove"));
    const pB = store.handleFormSubmit(submitForm({ lineId: "line-b" }, "intent", "remove"));
    const pC = store.handleFormSubmit(submitForm({ lineId: "line-c" }, "intent", "remove"));
    await nextTick();

    resolveUpdate(
      2,
      serverCart(2, [
        { id: "line-a", quantity: 1 },
        { id: "line-b", quantity: 1 },
      ]),
    );
    resolveUpdate(1, serverCart(1, [{ id: "line-a", quantity: 1 }]));
    resolveUpdate(
      0,
      serverCart(2, [
        { id: "line-b", quantity: 1 },
        { id: "line-c", quantity: 1 },
      ]),
    );

    await Promise.all([pA, pB, pC]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(store.getState().data.cost).toEqual(authoritativeCost));

    expect(getCartLines(store.getState().data)).toEqual([]);
    expect(store.getState().data.totalQuantity).toBe(0);
    expect(store.getState().data.checkoutUrl).toBe(checkoutUrl);
    expect(store.getState().data.note).toBe(note);
    expect(store.getState().data.lines.pageInfo).toEqual(pageInfo);
    expect(store.getState().data.customField).toBe("preserved");
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("coalesces mutations that start before an earlier transport settles", async () => {
    const initialLineQuantity = 1;
    const updatedLineQuantity = 2;
    const initialTotalQuantity = 2;
    const firstTotalQuantity = 3;
    const authoritativeTotalQuantity = 4;
    const lineA = makeLine({ id: "line-a", quantity: initialLineQuantity });
    const lineB = makeLine({ id: "line-b", quantity: initialLineQuantity });
    const authoritativeCart = makeCartState({
      lines: [
        { ...lineA, quantity: updatedLineQuantity },
        { ...lineB, quantity: updatedLineQuantity },
      ],
      totalQuantity: authoritativeTotalQuantity,
    });
    mockGetCart.mockResolvedValue({ cart: authoritativeCart });
    store.hydrate(makeCartState({ lines: [lineA, lineB], totalQuantity: initialTotalQuantity }));

    const firstMutation = store.handleFormSubmit(
      submitForm({ lineId: lineA.id }, "intent", "increase"),
    );
    await nextTick();

    const firstResult = serverCart(firstTotalQuantity, [
      { id: lineA.id, quantity: updatedLineQuantity },
      { id: lineB.id, quantity: initialLineQuantity },
    ]);
    const secondResult = serverCart(authoritativeTotalQuantity, [
      { id: lineA.id, quantity: updatedLineQuantity },
      { id: lineB.id, quantity: updatedLineQuantity },
    ]);
    resolveUpdateEvent(0, firstResult);
    await nextTick();
    await nextTick();

    const secondMutation = store.handleFormSubmit(
      submitForm({ lineId: lineB.id }, "intent", "increase"),
    );
    await nextTick();
    resolveUpdateEvent(1, secondResult);
    resolveUpdateReturn(1, secondResult);
    await nextTick();
    await nextTick();

    expect(mockGetCart).not.toHaveBeenCalled();

    resolveUpdateReturn(0, firstResult);
    await Promise.all([firstMutation, secondMutation]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(store.getState().data.totalQuantity).toBe(authoritativeTotalQuantity),
    );
  });

  it("a newer note snapshot does not double-count a pending quantity change", async () => {
    const initialQuantity = 1;
    const updatedQuantity = 2;
    const line = makeLine({ id: "line-a", quantity: initialQuantity });
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/quantity-note",
        lines: [line],
        totalQuantity: initialQuantity,
      }),
    );

    const quantityPromise = store.handleFormSubmit(
      submitForm({ lineId: line.id }, "intent", "increase"),
    );
    await nextTick();
    const notePromise = mockUpdateCart({ note: "Gift wrapping please" });

    const updatedCart = serverCart(updatedQuantity, [{ id: line.id, quantity: updatedQuantity }]);
    resolveUpdate(1, updatedCart);
    await notePromise;
    resolveUpdate(0, updatedCart);
    await quantityPromise;

    expect(getCartLines(store.getState().data)[0].quantity).toBe(updatedQuantity);
    expect(store.getState().data.totalQuantity).toBe(updatedQuantity);
  });

  it("stale overlapping discount snapshots do not remove a settled line", async () => {
    const cartId = "gid://shopify/Cart/discount-overlap";
    const variantId = "gid://shopify/ProductVariant/discounted";
    const discountCode = "SAVE10";
    const lineQuantity = 1;
    const revalidation = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValueOnce(revalidation.promise);
    store.hydrate(makeCartState({ id: cartId, lines: [], totalQuantity: 0 }));

    const addPromise = store.handleFormSubmit(
      submitForm({ merchandiseId: variantId, quantity: String(lineQuantity) }, "intent", "add"),
      { products: [productDetail(variantId)] },
    );
    await nextTick();

    const discountPromise = store.handleFormSubmit(
      submitForm({ discountCode }, "intent", "discount-apply"),
    );
    await nextTick();

    const settledLine = lineWithMerchandise("line-a", lineQuantity, variantId);
    resolveUpdate(0, {
      cart: makeCartState({ id: cartId, lines: [settledLine], totalQuantity: lineQuantity }),
    });
    await addPromise;

    resolveUpdate(1, {
      cart: makeCartState({
        id: cartId,
        lines: [],
        totalQuantity: 0,
        discountCodes: [{ code: discountCode, applicable: true }],
      }),
    });
    await discountPromise;

    expect(getCartLines(store.getState().data).map((line) => line.id)).toEqual([settledLine.id]);
    expect(store.getState().revalidating).toBe(true);

    revalidation.resolve({
      cart: makeCartState({ id: cartId, lines: [settledLine], totalQuantity: lineQuantity }),
    });
    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());
  });

  it("a mutation during revalidation discards stale data and triggers one trailing fetch", async () => {
    const firstRevalidation = createDeferred<{ cart: CartData }>();
    const secondRevalidation = createDeferred<{ cart: CartData }>();
    mockGetCart
      .mockReturnValueOnce(firstRevalidation.promise)
      .mockReturnValueOnce(secondRevalidation.promise);

    const lineA = makeLine({ id: "line-a", quantity: 1 });
    const lineB = makeLine({ id: "line-b", quantity: 1 });
    const cartId = "gid://shopify/Cart/revalidation";
    store.hydrate(makeCartState({ id: cartId, lines: [lineA, lineB], totalQuantity: 2 }));

    const removeA = store.handleFormSubmit(submitForm({ lineId: lineA.id }, "intent", "remove"));
    const removeB = store.handleFormSubmit(submitForm({ lineId: lineB.id }, "intent", "remove"));
    await nextTick();
    resolveUpdate(1, serverCart(1, [{ id: lineA.id, quantity: 1 }]));
    resolveUpdate(0, serverCart(1, [{ id: lineB.id, quantity: 1 }]));
    await Promise.all([removeA, removeB]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    expect(store.getState().pending.lines).toEqual(new Set());
    expect(store.getState().revalidating).toBe(true);

    const notePromise = mockUpdateCart({ note: "Gift wrapping please" });
    resolveUpdate(2, serverResult({ id: cartId, totalQuantity: 0, lines: [] }));
    await notePromise;

    firstRevalidation.resolve({
      cart: makeCartState({ id: cartId, lines: [lineA], totalQuantity: 1 }),
    });
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(2));

    const authoritativeCart = makeCartState({
      id: cartId,
      lines: [],
      note: "Gift wrapping please",
      totalQuantity: 0,
    });
    secondRevalidation.resolve({ cart: authoritativeCart });
    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());

    expect(getCartLines(store.getState().data)).toEqual([]);
    expect(store.getState().data.totalQuantity).toBe(0);
    expect(store.getState().data.note).toBe("Gift wrapping please");
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("sequential mutations do not trigger authoritative revalidation", async () => {
    const cartId = "gid://shopify/Cart/sequential";
    const lineId = "line-a";
    const initialQuantity = 1;
    const firstUpdatedQuantity = 2;
    const secondUpdatedQuantity = 3;
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [makeLine({ id: lineId, quantity: initialQuantity })],
        totalQuantity: initialQuantity,
      }),
    );

    const firstMutation = store.handleFormSubmit(submitForm({ lineId }, "intent", "increase"));
    await nextTick();
    resolveUpdate(
      0,
      serverResult({
        id: cartId,
        totalQuantity: firstUpdatedQuantity,
        lines: [{ id: lineId, quantity: firstUpdatedQuantity }],
      }),
    );
    await firstMutation;

    const secondMutation = store.handleFormSubmit(submitForm({ lineId }, "intent", "increase"));
    await nextTick();
    resolveUpdate(
      1,
      serverResult({
        id: cartId,
        totalQuantity: secondUpdatedQuantity,
        lines: [{ id: lineId, quantity: secondUpdatedQuantity }],
      }),
    );
    await secondMutation;
    await nextTick();

    expect(mockGetCart).not.toHaveBeenCalled();
    expect(store.getState().data.totalQuantity).toBe(secondUpdatedQuantity);
  });

  it("reset ignores an in-flight authoritative revalidation", async () => {
    const revalidation = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValueOnce(revalidation.promise);
    const cartId = "gid://shopify/Cart/reset-revalidation";
    const lineQuantity = 1;
    const removedQuantity = 0;
    const initialTotalQuantity = lineQuantity * 2;
    const lineA = makeLine({ id: "line-a", quantity: lineQuantity });
    const lineB = makeLine({ id: "line-b", quantity: lineQuantity });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB],
        totalQuantity: initialTotalQuantity,
      }),
    );

    const removeA = mockUpdateCart({ lines: [{ id: lineA.id, quantity: removedQuantity }] });
    const removeB = mockUpdateCart({ lines: [{ id: lineB.id, quantity: removedQuantity }] });
    resolveUpdate(1, serverCart(lineQuantity, [{ id: lineA.id, quantity: lineQuantity }]));
    resolveUpdate(0, serverCart(lineQuantity, [{ id: lineB.id, quantity: lineQuantity }]));
    await Promise.all([removeA, removeB]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    const revalidationOptions = mockGetCart.mock.calls[0][1] as { signal?: AbortSignal };
    assert(revalidationOptions.signal, "expected revalidation signal");

    store.reset();
    expect(revalidationOptions.signal.aborted).toBe(true);
    revalidation.resolve({
      cart: makeCartState({ id: cartId, lines: [lineA], totalQuantity: lineQuantity }),
    });
    await nextTick();

    expect(store.getState()).toEqual(EMPTY_CART_STATE);
    expect(mockGetCart).toHaveBeenCalledTimes(1);
  });

  it("hydrating a different cart cancels in-flight authoritative revalidation", async () => {
    const revalidation = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValueOnce(revalidation.promise);
    const initialCartId = "gid://shopify/Cart/hydrate-revalidation";
    const nextCartId = "gid://shopify/Cart/replaced";
    const lineQuantity = 1;
    const removedQuantity = 0;
    const lineA = makeLine({ id: "line-a", quantity: lineQuantity });
    const lineB = makeLine({ id: "line-b", quantity: lineQuantity });
    store.hydrate(
      makeCartState({
        id: initialCartId,
        lines: [lineA, lineB],
        totalQuantity: lineQuantity * 2,
      }),
    );

    const removeA = mockUpdateCart({ lines: [{ id: lineA.id, quantity: removedQuantity }] });
    const removeB = mockUpdateCart({ lines: [{ id: lineB.id, quantity: removedQuantity }] });
    resolveUpdate(1, serverCart(lineQuantity, [{ id: lineA.id, quantity: lineQuantity }]));
    resolveUpdate(0, serverCart(lineQuantity, [{ id: lineB.id, quantity: lineQuantity }]));
    await Promise.all([removeA, removeB]);
    await vi.waitFor(() => expect(store.getState().revalidating).toBe(true));
    const revalidationOptions = mockGetCart.mock.calls[0][1] as { signal?: AbortSignal };
    assert(revalidationOptions.signal, "expected revalidation signal");

    const nextCart = makeCartState({ id: nextCartId, lines: [], totalQuantity: removedQuantity });
    store.hydrate(nextCart);
    expect(revalidationOptions.signal.aborted).toBe(true);
    expect(store.getState().revalidating).toBeUndefined();

    revalidation.resolve({
      cart: makeCartState({
        id: initialCartId,
        lines: [lineA],
        totalQuantity: lineQuantity,
      }),
    });
    await nextTick();

    expect(store.getState().data).toEqual(nextCart);
  });

  it("surfaces authoritative revalidation failures without reverting local reconciliation", async () => {
    const cartId = "gid://shopify/Cart/failed-revalidation";
    const lineQuantity = 1;
    const removedQuantity = 0;
    const lineA = makeLine({ id: "line-a", quantity: lineQuantity });
    const lineB = makeLine({ id: "line-b", quantity: lineQuantity });
    const revalidationError = new Error("Authoritative cart revalidation failed");
    mockGetCart.mockRejectedValueOnce(revalidationError);
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB],
        totalQuantity: lineQuantity * 2,
        discountCodes: [{ code: "OLD", applicable: true }],
        buyerIdentity: { countryCode: "CA" },
      }),
    );

    const removeA = mockUpdateCart({ lines: [{ id: lineA.id, quantity: removedQuantity }] });
    const removeB = mockUpdateCart({ lines: [{ id: lineB.id, quantity: removedQuantity }] });
    resolveUpdate(1, {
      cart: {
        ...serverCart(lineQuantity, [{ id: lineA.id, quantity: lineQuantity }]).cart,
        discountCodes: [],
        buyerIdentity: { countryCode: "US" },
      },
    });
    resolveUpdate(0, serverCart(lineQuantity, [{ id: lineB.id, quantity: lineQuantity }]));
    await Promise.all([removeA, removeB]);
    await vi.waitFor(() => expect(store.getState().errors.network).toHaveLength(1));

    expect(store.getState().data).toMatchObject({
      discountCodes: [{ code: "OLD", applicable: true }],
      buyerIdentity: { countryCode: "CA" },
    });
    expect(getCartLines(store.getState().data)).toEqual([]);
    expect(store.getState().data.totalQuantity).toBe(removedQuantity);
    expect(store.getState().errors.network[0].message).toBe(
      "Something went wrong refreshing your cart. Please try again.",
    );

    const noteUpdateIndex = 2;
    const discountUpdateIndex = 3;
    mockGetCart.mockResolvedValueOnce({
      cart: makeCartState({ id: cartId, lines: [], totalQuantity: removedQuantity }),
    });
    const notePromise = mockUpdateCart({ note: "Gift wrapping please" });
    const discountPromise = mockUpdateCart({ discountCodes: ["SAVE"] });
    resolveUpdate(
      discountUpdateIndex,
      serverResult({ id: cartId, totalQuantity: removedQuantity, lines: [] }),
    );
    resolveUpdate(
      noteUpdateIndex,
      serverResult({ id: cartId, totalQuantity: removedQuantity, lines: [] }),
    );
    await Promise.all([notePromise, discountPromise]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.getState().pending.note).toBe(false));

    expect(store.getState().errors.network).toEqual([]);
  });

  it("chained cancellation: aborted request does NOT modify state", async () => {
    const e1 = submitForm({ lineId: "line-1" }, "intent", "increase");
    const p1 = store.handleFormSubmit(e1);
    await nextTick();

    expect(store.getState().pending.lines).toContain("line-1");

    const e2 = submitForm({ lineId: "line-1" }, "intent", "increase");
    const p2 = store.handleFormSubmit(e2);
    await nextTick();

    resolveUpdate(1, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 5,
        cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 5,
            cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
    });

    await p1;
    await p2;

    expect(store.getState().pending.lines).not.toContain("line-1");
    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);
  });

  it("pending.lines dedup: rapid clicks do not accumulate duplicates", async () => {
    const e1 = submitForm({ lineId: "line-1" }, "intent", "increase");
    const p1 = store.handleFormSubmit(e1);

    const e2 = submitForm({ lineId: "line-1" }, "intent", "increase");
    const p2 = store.handleFormSubmit(e2);
    await nextTick();

    expect(store.getState().pending.lines.has("line-1")).toBe(true);
    expect(store.getState().pending.lines.size).toBe(1);

    resolveUpdate(1, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 5,
        cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 5,
            cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
    });

    await p1;
    await p2;
  });
});

describe("CartStore.handleFormSubmit — error handling", () => {
  beforeEach(() => {
    const line = makeLine({ id: "line-1", quantity: 3 });
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 3 }));
  });

  it("AbortError on current controller triggers rollback and clears pending", async () => {
    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(0, new DOMException("The operation was aborted.", "AbortError"));
    await promise;

    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
    expect(store.getState().pending.lines).not.toContain("line-1");
  });

  it("scoped rollback on non-abort error reverts only failed line", async () => {
    const lineA = makeLine({ id: "line-a", quantity: 2 });
    const lineB = makeLine({ id: "line-b", quantity: 3 });
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/789",
        lines: [lineA, lineB],
        totalQuantity: 5,
      }),
    );

    const event = submitForm({ lineId: "line-a" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(0, new Error("Server error"));
    await expect(promise).rejects.toThrow("Server error");

    expect(getCartLines(store.getState().data).find((l) => l.id === "line-a")?.quantity).toBe(2);
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-b")?.quantity).toBe(3);
    expect(store.getState().data.totalQuantity).toBe(5);
    expect(store.getState().pending.lines).not.toContain("line-a");
  });

  it("scoped rollback for remove re-inserts the line", async () => {
    const event = submitForm({ lineId: "line-1" }, "intent", "remove");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(0, new Error("Server error"));
    await expect(promise).rejects.toThrow("Server error");

    expect(getCartLines(store.getState().data).find((l) => l.id === "line-1")).toBeDefined();
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-1")?.quantity).toBe(3);
  });

  it("scoped rollback for discount-apply reverts discountCodes", async () => {
    store.reset();
    store.hydrate(
      makeCartState({
        discountCodes: [{ code: "EXISTING", applicable: true }],
      }),
    );

    const event = submitForm({ discountCode: "BAD" }, "intent", "discount-apply");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(0, new Error("Server error"));
    await expect(promise).rejects.toThrow("Server error");

    expect(store.getState().data.discountCodes).toEqual([{ code: "EXISTING", applicable: true }]);
    expect(store.getState().pending.discountCodes.size).toBe(0);
  });

  it("maps discount userErrors to discountCodes scope", async () => {
    const event = submitForm({ discountCode: "BAD" }, "intent", "discount-apply");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 3,
        cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
      userErrors: [{ code: "INVALID", message: "Bad code", field: ["discountCodes", "0"] }],
    });
    await promise;

    const errors = store.getState().errors;
    const badGroup = errors.discountCodes.get("BAD");
    expect(badGroup?.userErrors).toEqual([
      { code: "INVALID", message: "Bad code", field: ["discountCodes", "0"] },
    ]);
    expect(errors.lines.size).toBe(0);
    expect(errors.note).toEqual(createEmptyCartErrors().note);
  });

  it("stores non-abort discount failures as network errors", async () => {
    const event = submitForm({ discountCode: "BAD" }, "intent", "discount-apply");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(0, new Error("Server error"));
    await expect(promise).rejects.toThrow("Server error");

    const errors = store.getState().errors;
    expect(errors.network).toEqual([{ message: "Server error" }]);
    expect(errors.discountCodes.size).toBe(0);
  });

  it("populates CartState.errors from userErrors", async () => {
    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 3,
        cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
      userErrors: [{ code: "INVALID", message: "Something went wrong", field: ["lines", "0"] }],
    });
    await promise;

    const errors = store.getState().errors;
    const lineGroup = errors.lines.get("line-1");
    expect(lineGroup?.userErrors).toEqual([
      { code: "INVALID", message: "Something went wrong", field: ["lines", "0"] },
    ]);
    expect(errors.discountCodes.size).toBe(0);
    expect(errors.note).toEqual(createEmptyCartErrors().note);
  });

  it("stores non-abort mutation failures as network errors", async () => {
    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(0, new Error("Server error"));
    await expect(promise).rejects.toThrow("Server error");

    const errors = store.getState().errors;
    expect(errors.network).toEqual([{ message: "Server error" }]);
    expect(errors.lines.size).toBe(0);
  });

  it("surfaces rejected line userErrors and warnings from Error.cause", async () => {
    const lineId = "gid://shopify/CartLine/line-1";
    store.hydrate(
      makeCartState({ lines: [makeLine({ id: lineId, quantity: 2 })], totalQuantity: 2 }),
    );

    const event = submitForm({ lineId }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(
      0,
      cartActionError({
        userErrors: [
          {
            code: "MAXIMUM_EXCEEDED",
            message: "Only one unit allowed",
            field: ["lines", "0", "quantity"],
          },
        ],
        warnings: [{ code: "LOW_STOCK", message: "Limited stock", target: lineId }],
      }),
    );
    await expect(promise).rejects.toThrow("Cart action failed");

    const errors = store.getState().errors;
    const lineGroup = errors.lines.get(lineId);
    expect(lineGroup?.userErrors).toEqual([
      {
        code: "MAXIMUM_EXCEEDED",
        message: "Only one unit allowed",
        field: ["lines", "0", "quantity"],
      },
    ]);
    expect(lineGroup?.warnings).toEqual([{ code: "LOW_STOCK", message: "Limited stock" }]);
    expect(errors.network).toEqual([]);
  });

  it("routes line network errors to errors.network instead of errors.lines", async () => {
    store.hydrate(
      makeCartState({ lines: [makeLine({ id: "line-1", quantity: 2 })], totalQuantity: 2 }),
    );
    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(0, new CartNetworkError(502));
    await expect(promise).rejects.toThrow(CartNetworkError);

    const errors = store.getState().errors;
    expect(errors.network).toEqual([
      {
        message: "Something went wrong updating your cart. Please try again.",
        status: 502,
      },
    ]);
    expect(errors.lines.size).toBe(0);
    expect(errors.networkUpdatedAt).toBeGreaterThan(0);
    expect(errors.linesUpdatedAt).toBe(0);
  });

  it("routes discount network errors to errors.network", async () => {
    const event = submitForm({ discountCode: "BAD" }, "intent", "discount-apply");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(0, new CartNetworkError(502));
    await expect(promise).rejects.toThrow(CartNetworkError);

    const errors = store.getState().errors;
    expect(errors.network).toEqual([
      {
        message: "Something went wrong updating your cart. Please try again.",
        status: 502,
      },
    ]);
    expect(errors.discountCodes.size).toBe(0);
    expect(errors.networkUpdatedAt).toBeGreaterThan(0);
    expect(errors.discountCodesUpdatedAt).toBe(0);
  });

  it("surfaces rejected discount userErrors from Error.cause", async () => {
    const event = submitForm({ discountCode: "BAD" }, "intent", "discount-apply");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(
      0,
      cartActionError({
        userErrors: [{ code: "INVALID", message: "Bad code", field: ["discountCodes", "0"] }],
      }),
    );
    await expect(promise).rejects.toThrow("Cart action failed");

    const errors = store.getState().errors;
    expect(errors.discountCodes.get("BAD")?.userErrors).toEqual([
      { code: "INVALID", message: "Bad code", field: ["discountCodes", "0"] },
    ]);
    expect(errors.network).toEqual([]);
  });

  it("routes note network errors to errors.network", async () => {
    store.hydrate(makeCartState({ note: "old note" }));
    const event = submitForm({ note: "new note" }, "intent", "note-update");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(0, new CartNetworkError(502));
    await expect(promise).rejects.toThrow(CartNetworkError);

    const errors = store.getState().errors;
    expect(errors.network).toEqual([
      {
        message: "Something went wrong updating your cart. Please try again.",
        status: 502,
      },
    ]);
    expect(errors.networkUpdatedAt).toBeGreaterThan(0);
    expect(errors.noteUpdatedAt).toBe(0);
  });

  it("surfaces rejected note userErrors and warnings from Error.cause", async () => {
    store.hydrate(makeCartState({ note: "old note" }));
    const event = submitForm({ note: "new note" }, "intent", "note-update");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(
      0,
      cartActionError({
        userErrors: [{ code: "NOTE_TOO_LONG", message: "Note is too long" }],
        warnings: [{ code: "LOW_STOCK", message: "Limited stock" }],
      }),
    );
    await expect(promise).rejects.toThrow("Cart action failed");

    const errors = store.getState().errors;
    expect(errors.note.userErrors).toEqual([
      { code: "NOTE_TOO_LONG", message: "Note is too long" },
    ]);
    expect(errors.note.warnings).toEqual([{ code: "LOW_STOCK", message: "Limited stock" }]);
    expect(errors.network).toEqual([]);
  });

  it("optimistically updates cart attributes from a form and reconciles the result", async () => {
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/attributes-success",
        attributes: [{ key: "gift-message", value: "Old" }],
      }),
    );
    expect(store.getState().data.attributes).toEqual([{ key: "gift-message", value: "Old" }]);
    const event = submitForm(
      { "attributes.gift-message": "Happy birthday!" },
      "intent",
      "attributes-update",
    );
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { attributes: [{ key: "gift-message", value: "Happy birthday!" }] },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(store.getState().data.attributes).toEqual([
      { key: "gift-message", value: "Happy birthday!" },
    ]);
    expect(store.getState().pending.attributes).toBe(true);

    // Resolved standard-event carts intentionally omit attributes; the
    // event's top-level attributes describe the resulting state.
    resolveUpdate(0, serverResult());
    await promise;

    expect(store.getState().pending.attributes).toBe(false);
    expect(store.getState().data.attributes).toEqual([
      { key: "gift-message", value: "Happy birthday!" },
    ]);
  });

  it("restores baseline attributes when the result resolves with userErrors", async () => {
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/attributes-user-errors",
        attributes: [{ key: "gift-message", value: "Old" }],
      }),
    );
    const event = submitForm({ "attributes.gift-message": "New" }, "intent", "attributes-update");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(store.getState().data.attributes).toEqual([{ key: "gift-message", value: "New" }]);

    resolveUpdate(0, {
      ...serverResult(),
      userErrors: [
        {
          code: "INVALID",
          message: "Invalid gift message",
          field: ["attributes", "0"],
        },
      ],
    });
    await promise;

    const state = store.getState();
    expect(state.data.attributes).toEqual([{ key: "gift-message", value: "Old" }]);
    expect(state.pending.attributes).toBe(false);
    expect(state.errors.attributes.get("gift-message")?.userErrors).toEqual([
      {
        code: "INVALID",
        message: "Invalid gift message",
        field: ["attributes", "0"],
      },
    ]);
  });

  it("preserves attributes when other cart mutations resolve", async () => {
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/attributes-preserved",
        attributes: [{ key: "gift-message", value: "Keep me" }],
      }),
    );
    const event = submitForm({ note: "new note" }, "intent", "note-update");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    // Resolved standard-event carts omit attributes entirely.
    resolveUpdate(0, serverResult());
    await promise;

    expect(store.getState().data.note).toBe("new note");
    expect(store.getState().data.attributes).toEqual([{ key: "gift-message", value: "Keep me" }]);
  });

  it("rolls back rejected attributes and scopes errors by attribute key", async () => {
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/attributes-failure",
        attributes: [{ key: "gift-message", value: "Old" }],
      }),
    );
    expect(store.getState().data.attributes).toEqual([{ key: "gift-message", value: "Old" }]);
    const event = submitForm({ "attributes.gift-message": "New" }, "intent", "attributes-update");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(
      0,
      cartActionError({
        userErrors: [
          {
            code: "INVALID",
            message: "Invalid gift message",
            field: ["attributes", "0"],
          },
        ],
      }),
    );
    await expect(promise).rejects.toThrow("Cart action failed");

    const state = store.getState();
    expect(state.data.attributes).toEqual([{ key: "gift-message", value: "Old" }]);
    expect(state.pending.attributes).toBe(false);
    expect(state.errors.attributes.get("gift-message")?.userErrors).toEqual([
      {
        code: "INVALID",
        message: "Invalid gift message",
        field: ["attributes", "0"],
      },
    ]);
  });

  it("routes note business errors to errors.network", async () => {
    store.hydrate(makeCartState({ note: "old note" }));
    const event = submitForm({ note: "new note" }, "intent", "note-update");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    rejectUpdate(0, new Error("Validation failed"));
    await expect(promise).rejects.toThrow("Validation failed");

    const errors = store.getState().errors;
    expect(errors.network).toEqual([{ message: "Validation failed" }]);
    expect(errors.networkUpdatedAt).toBeGreaterThan(0);
  });

  it("maps line warnings as scoped warning entries with the target lineId", async () => {
    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    const targetId = "gid://shopify/CartLine/abc?cart=hWNBaydr6u1UzPji738NviE5";

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 26,
        cost: { totalAmount: { amount: "260", currencyCode: "USD" } },
        lines: [
          {
            id: targetId,
            quantity: 26,
            cost: { totalAmount: { amount: "260", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
      warnings: [
        {
          code: "MERCHANDISE_NOT_ENOUGH_STOCK",
          message: "Only 26 items were added to your cart due to availability.",
          target: targetId,
        },
      ],
    });
    await promise;

    const errors = store.getState().errors;
    const targetGroup = errors.lines.get(targetId);
    expect(targetGroup?.warnings).toEqual([
      {
        code: "MERCHANDISE_NOT_ENOUGH_STOCK",
        message: "Only 26 items were added to your cart due to availability.",
      },
    ]);
    expect(targetGroup?.userErrors).toEqual([]);
  });

  it("keeps userErrors and warnings together in errors", async () => {
    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    const targetId = "gid://shopify/CartLine/abc?cart=tok";

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 3,
        cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
        lines: [
          {
            id: targetId,
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
      userErrors: [{ code: "INVALID", message: "Bad", field: ["lines", "0"] }],
      warnings: [{ code: "STOCK", message: "Limited", target: targetId }],
    });
    await promise;

    const errors = store.getState().errors;
    const lineGroup = errors.lines.get("line-1");
    const targetGroup = errors.lines.get(targetId);

    expect(lineGroup?.userErrors).toHaveLength(1);
    expect(lineGroup?.userErrors[0]).toMatchObject({ code: "INVALID", message: "Bad" });

    expect(targetGroup?.warnings).toHaveLength(1);
    expect(targetGroup?.warnings[0]).toMatchObject({ code: "STOCK", message: "Limited" });
  });

  it("throws descriptive error when Standard Actions not available", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    Object.defineProperty(window, "Shopify", {
      value: {},
      configurable: true,
      writable: true,
    });
    resetStandardActionsForTests();

    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    await expect(store.handleFormSubmit(event)).rejects.toThrow("Standard Actions not available");
    expect(logger.error).toHaveBeenCalledWith("standard actions setup failed", {
      scope: "cart",
      error: expect.any(Error),
    });
  });

  it("throws for missing lineId", async () => {
    const event = submitForm({}, "intent", "increase");
    await expect(store.handleFormSubmit(event)).rejects.toThrow("lineId");
  });

  it("throws for unknown intent", async () => {
    const event = submitForm({}, "intent", "unknown-action");
    await expect(store.handleFormSubmit(event)).rejects.toThrow("Unknown cart form intent");
  });

  it("throws for non-HTMLFormElement target", async () => {
    const event = new Event("submit") as SubmitEvent;
    await expect(store.handleFormSubmit(event)).rejects.toThrow("HTMLFormElement");
  });

  it("throws for null submitter", async () => {
    const form = document.createElement("form");
    document.body.appendChild(form);
    const event = new SubmitEvent("submit", { submitter: null });
    Object.defineProperty(event, "target", { value: form });
    document.body.removeChild(form);

    await expect(store.handleFormSubmit(event)).rejects.toThrow("HTMLElement");
  });

  it("accepts non-button submitter (input type=submit)", async () => {
    const form = document.createElement("form");
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = "lineId";
    input.value = "line-1";
    form.appendChild(input);

    const submitter = document.createElement("input");
    submitter.type = "submit";
    submitter.name = "intent";
    submitter.value = "increase";
    form.appendChild(submitter);

    document.body.appendChild(form);

    let capturedEvent!: SubmitEvent;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      capturedEvent = e;
    });
    submitter.click();
    document.body.removeChild(form);

    const promise = store.handleFormSubmit(capturedEvent);
    await nextTick();
    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 4,
        cost: { totalAmount: { amount: "40", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 4,
            cost: { totalAmount: { amount: "40", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
    });
    await promise;

    expect(mockUpdateCart).toHaveBeenCalled();
  });

  it("stamps scope and root timestamps when errors are written", async () => {
    const fakeNow = 1700000000000;
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(fakeNow);

    store.hydrate(makeCartState({ totalQuantity: 3 }));

    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 3,
        cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
      userErrors: [{ code: "INVALID", message: "Line error", field: ["lines", "0"] }],
    });
    await promise;

    const errors = store.getState().errors;
    expect(errors.linesUpdatedAt).toBe(fakeNow);
    expect(errors.cartUpdatedAt).toBe(fakeNow);
    expect(errors.lastUpdatedAt).toBe(fakeNow);
    expect(errors.discountCodesUpdatedAt).toBe(0);
    expect(errors.noteUpdatedAt).toBe(0);
    expect(errors.networkUpdatedAt).toBe(0);

    dateNowSpy.mockRestore();
  });
});

describe("CartStore.handleFormSubmit — reconciliation", () => {
  it("preserves extended fields (title, image) through reconciliation", async () => {
    const line = {
      ...makeLine({ id: "line-1", quantity: 3 }),
      title: "Cool T-Shirt",
      imageUrl: "https://example.com/img.jpg",
    };
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 3 }));

    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 4,
        cost: { totalAmount: { amount: "40", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 4,
            cost: { totalAmount: { amount: "40", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
    });
    await promise;

    const reconciledLine = getCartLines(store.getState().data).find((l) => l.id === "line-1");
    expect(reconciledLine?.quantity).toBe(4);
    expect((reconciledLine as any).title).toBe("Cool T-Shirt");
    expect((reconciledLine as any).imageUrl).toBe("https://example.com/img.jpg");
  });

  it("preserves quantityAvailable in merchandise through reconciliation", async () => {
    const line = {
      ...makeLine({ id: "line-1", quantity: 2 }),
      merchandise: {
        id: "gid://shopify/ProductVariant/1",
        title: "Small",
        product: { title: "T-Shirt" },
        quantityAvailable: 5,
      },
    };
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 2 }));

    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 3,
        cost: {
          subtotalAmount: { amount: "30", currencyCode: "USD" },
          totalAmount: { amount: "30", currencyCode: "USD" },
          checkoutChargeAmount: { amount: "30", currencyCode: "USD" },
        },
        lines: [
          {
            id: "line-1",
            quantity: 3,
            cost: {
              totalAmount: { amount: "30", currencyCode: "USD" },
              subtotalAmount: { amount: "30", currencyCode: "USD" },
              amountPerQuantity: { amount: "10", currencyCode: "USD" },
              compareAtAmountPerQuantity: null,
            },
          },
        ],
        discountCodes: [],
      },
    });
    await promise;

    const reconciledLine = getCartLines(store.getState().data).find((l) => l.id === "line-1");
    expect(reconciledLine?.quantity).toBe(3);
    expect((reconciledLine?.merchandise as any)?.quantityAvailable).toBe(5);
  });

  it("server-side line removal: lines removed by server disappear from state", async () => {
    const lineA = makeLine({ id: "line-a", quantity: 2 });
    const lineB = makeLine({ id: "line-b", quantity: 3 });
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/789",
        lines: [lineA, lineB],
        totalQuantity: 5,
      }),
    );

    const event = submitForm({ lineId: "line-a" }, "intent", "remove");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/789",
        totalQuantity: 3,
        cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
        lines: [
          {
            id: "line-b",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
    });
    await promise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe("line-b");
  });
});

describe("CartStore.handleFormSubmit — timeout", () => {
  const SHORT_TIMEOUT_IN_MS = 50;
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);

  beforeEach(() => {
    const line = makeLine({ id: "line-1", quantity: 3 });
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 3 }));
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => nativeTimeout(SHORT_TIMEOUT_IN_MS));
  });

  afterEach(() => {
    vi.mocked(AbortSignal.timeout).mockRestore();
  });

  it("request exceeding timeout is aborted and state rolls back", async () => {
    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(getCartLines(store.getState().data)[0].quantity).toBe(4);
    expect(store.getState().pending.lines).toContain("line-1");

    await promise;

    expect(AbortSignal.timeout).toHaveBeenCalledWith(STANDARD_ACTION_TIMEOUT_IN_MS);
    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
    expect(store.getState().pending.lines).not.toContain("line-1");
  });

  it("discount timeout rolls back to baseline, not intermediate optimistic state", async () => {
    store.reset();
    store.hydrate(makeCartState({ discountCodes: [] }));

    const e1 = submitForm({ discountCode: "CODE1" }, "intent", "discount-apply");
    const p1 = store.handleFormSubmit(e1);

    const e2 = submitForm({ discountCode: "CODE2" }, "intent", "discount-apply");
    const p2 = store.handleFormSubmit(e2);

    await p1;
    await p2;

    expect(store.getState().data.discountCodes).toEqual([]);
    expect(store.getState().pending.discountCodes.size).toBe(0);
  });
});

describe("CartStore.refresh", () => {
  it("refreshes custom fields on the existing cart", async () => {
    store.hydrate(
      makeCartState({
        metafields: [{ key: "custom.instructions", value: "Front door" }],
      }),
    );
    mockGetCart.mockResolvedValueOnce({
      cart: makeCartState({
        metafields: [{ key: "custom.instructions", value: "Back door" }],
      }),
    });

    store.refresh();

    expect(store.getState().revalidating).toBe(true);
    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());
    expect(store.getState().data.metafields).toEqual([
      { key: "custom.instructions", value: "Back door" },
    ]);
  });

  it("uses the configured cart endpoint", async () => {
    store.hydrate(makeCartState({ note: "before refresh" }));
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        cart: makeCartState({ note: "after refresh" }),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    configureCartEndpoint("/api/cart");

    store.refresh();

    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/cart",
      expect.objectContaining({ cache: "no-store", signal: expect.any(AbortSignal) }),
    );
    expect(store.getState().data.note).toBe("after refresh");
  });

  it("loads the cart when none exists yet (e.g. created out of band)", async () => {
    mockGetCart.mockResolvedValueOnce({
      cart: makeCartState({ id: "gid://shopify/Cart/created", totalQuantity: 1 }),
    });

    store.refresh();

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(store.getState().data.id).toBe("gid://shopify/Cart/created"));
  });

  it("reports revalidating progress without suspending while discovering a cart", async () => {
    const discovery = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValueOnce(discovery.promise);

    store.refresh();

    // Progress shows, but no readyPromise (must not suspend useSuspenseCart).
    expect(store.getState().revalidating).toBe(true);
    expect(store.getState().readyPromise).toBeUndefined();
    expect(store.getState().data.id).toBeNull();

    discovery.resolve({
      cart: makeCartState({ id: "gid://shopify/Cart/created", totalQuantity: 1 }),
    });
    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());
    expect(store.getState().readyPromise).toBeUndefined();
    expect(store.getState().data.id).toBe("gid://shopify/Cart/created");
  });

  it("treats a null discovery result as no cart yet, not an error", async () => {
    mockGetCart.mockResolvedValueOnce({ cart: null });

    store.refresh();

    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());
    expect(store.getState().errors.network).toHaveLength(0);
    expect(store.getState().data.id).toBeNull();
  });

  it("surfaces network failures during discovery instead of only logging", async () => {
    mockGetCart.mockRejectedValueOnce(new Error("discovery failed"));

    store.refresh();

    await vi.waitFor(() => expect(store.getState().errors.network).toHaveLength(1));
    expect(store.getState().revalidating).toBeUndefined();
    expect(store.getState().data.id).toBeNull();
  });

  it("during an initial add, waits for cart creation then revalidates instead of discarding it", async () => {
    const cartId = "gid://shopify/Cart/created";
    const event = submitForm(
      { merchandiseId: "gid://shopify/ProductVariant/1", quantity: "1" },
      "intent",
      "add",
    );
    const mutation = store.handleFormSubmit(event);
    await nextTick();

    // Refresh mid-creation: the queue must wait, not observe pre-creation state.
    store.refresh();
    expect(store.getState().revalidating).toBe(true);
    expect(store.getState().readyPromise).toBeUndefined();
    expect(mockGetCart).not.toHaveBeenCalled();

    // After settlement the requested reconciliation runs and is not lost.
    mockGetCart.mockResolvedValueOnce({
      cart: makeCartState({
        id: cartId,
        totalQuantity: 1,
        metafields: [{ key: "custom.instructions", value: "Back door" }],
      }),
    });
    resolveUpdate(0, serverResult({ id: cartId, totalQuantity: 1 }));
    await mutation;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());
    expect(store.getState().data.metafields).toEqual([
      { key: "custom.instructions", value: "Back door" },
    ]);
  });

  it("waits for an active mutation before refreshing", async () => {
    const line = makeLine({ id: "line-1", quantity: 1 });
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 1 }));
    mockGetCart.mockResolvedValueOnce({
      cart: makeCartState({ lines: [line], totalQuantity: 1 }),
    });

    const mutation = store.handleFormSubmit(submitForm({ lineId: "line-1" }, "intent", "increase"));
    await nextTick();

    store.refresh();

    expect(store.getState().revalidating).toBe(true);
    expect(mockGetCart).not.toHaveBeenCalled();

    resolveUpdate(0, serverResult({ totalQuantity: 2 }));
    await mutation;
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());
  });

  it("does not apply an aborted refresh response", async () => {
    const firstRefresh = createDeferred<{ cart: CartData }>();
    const secondRefresh = createDeferred<{ cart: CartData }>();
    store.hydrate(makeCartState({ note: "current" }));
    mockGetCart
      .mockReturnValueOnce(firstRefresh.promise)
      .mockReturnValueOnce(secondRefresh.promise);

    store.refresh();
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    store.refresh();

    firstRefresh.resolve({ cart: makeCartState({ note: "stale" }) });
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(2));
    expect(store.getState().data.note).toBe("current");

    secondRefresh.resolve({ cart: makeCartState({ note: "fresh" }) });
    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());
    expect(store.getState().data.note).toBe("fresh");
  });

  it("surfaces refresh failures without replacing cart data", async () => {
    store.hydrate(makeCartState({ note: "keep me" }));
    mockGetCart.mockRejectedValueOnce(new Error("refresh failed"));

    store.refresh();

    await vi.waitFor(() => expect(store.getState().errors.network).toHaveLength(1));
    expect(store.getState().data.note).toBe("keep me");
    expect(store.getState().revalidating).toBeUndefined();
  });

  it("adopts a replacement cart when the endpoint returns a different id", async () => {
    const originalCartId = "gid://shopify/Cart/original";
    const replacementCartId = "gid://shopify/Cart/replacement";
    store.hydrate(makeCartState({ id: originalCartId }));
    // A configured endpoint resolves the cart from its cookie; an external
    // operation swapped it, so the response carries a brand-new cart id.
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        Response.json({ cart: makeCartState({ id: replacementCartId, note: "replaced" }) }),
      );
    vi.stubGlobal("fetch", fetchMock);
    configureCartEndpoint("/api/cart");

    store.refresh();

    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());
    expect(store.getState().data.id).toBe(replacementCartId);
    expect(store.getState().data.note).toBe("replaced");
    expect(store.getState().errors.network).toHaveLength(0);
  });

  it("keeps the fetched cart when refresh runs during the initial fetch", async () => {
    const fetchedCartId = "gid://shopify/Cart/fetched";
    const initialFetch = createDeferred<{ cart: CartData }>();
    const revalidation = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValueOnce(initialFetch.promise).mockReturnValueOnce(revalidation.promise);

    const fetchPromise = store.fetch();
    // Refresh while the initial load is in flight: it must queue behind the
    // load instead of publishing over it and discarding the fetched cart.
    store.refresh();
    expect(store.getState().readyPromise).toBeDefined();
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    initialFetch.resolve({ cart: makeCartState({ id: fetchedCartId, totalQuantity: 2 }) });
    await fetchPromise;
    expect(store.getState().data.id).toBe(fetchedCartId);

    // The queued refresh runs after the load settles, revalidating the cart
    // the fetch applied rather than starting an id-less discovery.
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(2));
    revalidation.resolve({ cart: makeCartState({ id: fetchedCartId, totalQuantity: 2 }) });
    await vi.waitFor(() => expect(store.getState().revalidating).toBeUndefined());
    expect(store.getState().data.id).toBe(fetchedCartId);
    expect(store.getState().data.totalQuantity).toBe(2);
    expect(store.getState().errors.network).toHaveLength(0);
  });
});

describe("CartStore.fetch", () => {
  it("reuses an in-flight fetch while state is unchanged", async () => {
    const deferred = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValueOnce(deferred.promise);

    const firstPromise = store.fetch();
    const secondPromise = store.fetch();

    expect(secondPromise).toBe(firstPromise);
    await nextTick();
    expect(mockGetCart).toHaveBeenCalledTimes(1);

    deferred.resolve({ cart: makeCartState({ totalQuantity: 2 }) });
    await firstPromise;

    mockGetCart.mockResolvedValueOnce({
      cart: makeCartState({
        id: "gid://shopify/Cart/fresh",
        totalQuantity: 3,
      }),
    });

    await store.fetch();

    expect(mockGetCart).toHaveBeenCalledTimes(2);
    expect(store.getState().data.id).toBe("gid://shopify/Cart/fresh");
    expect(store.getState().data.totalQuantity).toBe(3);
  });

  it("hydrates the store from getCart result", async () => {
    const cart = {
      id: "gid://shopify/Cart/abc",
      totalQuantity: 2,
      cost: { totalAmount: { amount: "50.00", currencyCode: "USD" } },
      lines: { nodes: [makeLine({ id: "line-1", quantity: 2 })] },
      discountCodes: [],
    };
    mockGetCart.mockResolvedValue({ cart });

    await store.fetch();

    const state = store.getState();
    expect(state.data.id).toBe("gid://shopify/Cart/abc");
    expect(state.data.totalQuantity).toBe(2);
    expect(getCartLines(state.data)).toHaveLength(1);
    expect(state.pending.lines).toEqual(new Set());
    expect(state.pending.discountCodes).toEqual(new Set());
    expect(state.errors).toEqual(createEmptyCartErrors());
  });

  it("sets loading to false when getCart returns null cart", async () => {
    const localStore = createCartStore();
    mockGetCart.mockResolvedValue({ cart: null });

    expect(localStore.getState().loading).toBe(true);
    await localStore.fetch();

    expect(localStore.getState().loading).toBe(false);
    expect(localStore.getState().data.id).toBeNull();
    expect(getCartLines(localStore.getState().data)).toEqual([]);

    localStore.destroy();
  });

  it("does not apply stale fetch result after state changes", async () => {
    const deferred = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(deferred.promise);

    const promise = store.fetch();
    store.hydrate(makeCartState({ totalQuantity: 1 }));

    expect(store.getState().readyPromise).toBeUndefined();

    deferred.resolve({
      cart: makeCartState({
        id: "gid://shopify/Cart/stale",
        totalQuantity: 9,
      }),
    });
    await promise;

    expect(store.getState().data.totalQuantity).toBe(1);
    expect(store.getState().data.id).toBe("gid://shopify/Cart/123");
  });

  it("starts a fresh fetch when the in-flight load is stale", async () => {
    const staleDeferred = createDeferred<{ cart: CartData }>();
    const freshDeferred = createDeferred<{ cart: CartData }>();
    mockGetCart
      .mockReturnValueOnce(staleDeferred.promise)
      .mockReturnValueOnce(freshDeferred.promise);

    const stalePromise = store.fetch();
    store.hydrate(makeCartState({ totalQuantity: 1 }));
    const freshPromise = store.fetch();

    expect(freshPromise).not.toBe(stalePromise);
    await nextTick();
    expect(mockGetCart).toHaveBeenCalledTimes(2);

    staleDeferred.resolve({
      cart: makeCartState({
        id: "gid://shopify/Cart/stale",
        totalQuantity: 9,
      }),
    });
    await stalePromise;

    expect(store.getState().data.id).toBe("gid://shopify/Cart/123");
    expect(store.getState().data.totalQuantity).toBe(1);

    freshDeferred.resolve({
      cart: makeCartState({
        id: "gid://shopify/Cart/fresh",
        totalQuantity: 4,
      }),
    });
    await freshPromise;

    expect(store.getState().data.id).toBe("gid://shopify/Cart/fresh");
    expect(store.getState().data.totalQuantity).toBe(4);
  });

  it("respects hydrate same-ID guard", async () => {
    const cart = {
      id: "gid://shopify/Cart/abc",
      totalQuantity: 1,
      cost: { totalAmount: { amount: "10.00", currencyCode: "USD" } },
      lines: { nodes: [makeLine({ id: "line-1" })] },
      discountCodes: [],
    };
    store.hydrate(makeCartState({ id: "gid://shopify/Cart/abc", totalQuantity: 5 }));
    mockGetCart.mockResolvedValue({ cart });

    await store.fetch();

    expect(store.getState().data.totalQuantity).toBe(5);
  });

  it("keeps an active fetch when a change that started before it settles", async () => {
    const fetched = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(fetched.promise);
    store.hydrate(makeCartState({ totalQuantity: 1 }));

    const change = mockUpdateCart({ note: "Gift" });
    const fetchPromise = store.fetch();
    resolveUpdate(0, serverResult({ note: "Gift" }));
    await change;
    await nextTick();
    expect(store.getState().readyPromise).toBeDefined();

    fetched.resolve({
      cart: makeCartState({ id: "gid://shopify/Cart/fetched", totalQuantity: 4 }),
    });
    await fetchPromise;

    expect(store.getState().data.id).toBe("gid://shopify/Cart/fetched");
    expect(store.getState().data.totalQuantity).toBe(4);
    expect(store.getState().readyPromise).toBeUndefined();
  });

  it("does not swap the cart under a change that is still in flight", async () => {
    const fetched = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(fetched.promise);
    store.hydrate(makeCartState({ totalQuantity: 1 }));

    const change = mockUpdateCart({ note: "Gift" });
    const fetchPromise = store.fetch();
    fetched.resolve({
      cart: makeCartState({ id: "gid://shopify/Cart/fetched", totalQuantity: 4 }),
    });
    await fetchPromise;

    expect(store.getState().data.id).toBe("gid://shopify/Cart/123");
    expect(store.getState().data.note).toBe("Gift");
    expect(store.getState().readyPromise).toBeUndefined();

    resolveUpdate(0, serverResult({ note: "Gift" }));
    await change;
    expect(store.getState().data.id).toBe("gid://shopify/Cart/123");
  });

  it("revalidates checkoutUrl from Standard Actions for connected cart stores", async () => {
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/abc",
        checkoutUrl: "https://example.com/checkouts/old?_shopify_y=old",
        note: "keep this note",
        totalQuantity: 1,
      }),
    );
    mockGetCart.mockResolvedValue({
      cart: {
        id: "gid://shopify/Cart/abc",
        checkoutUrl: "https://example.com/checkouts/new?_shopify_y=new",
        note: "revalidated note",
        totalQuantity: 1,
        cost: { totalAmount: { amount: "10.00", currencyCode: "USD" } },
        lines: { nodes: [makeLine({ id: "line-1" })] },
        discountCodes: [],
      },
    });

    revalidateConnectedCartCheckoutUrls();

    await vi.waitFor(() => {
      expect(store.getState().data.checkoutUrl).toBe(
        "https://example.com/checkouts/new?_shopify_y=new",
      );
    });
    expect(store.getState().data.note).toBe("keep this note");
  });

  it("keeps an active fetch when checkoutUrl revalidation does not change state", async () => {
    const checkoutUrl = "https://example.com/checkouts/current";
    const fetchDeferred = createDeferred<{ cart: CartData }>();
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/abc",
        checkoutUrl,
        totalQuantity: 1,
      }),
    );
    mockGetCart.mockReturnValueOnce(fetchDeferred.promise).mockResolvedValueOnce({
      cart: makeCartState({
        id: "gid://shopify/Cart/abc",
        checkoutUrl,
        totalQuantity: 1,
      }),
    });

    const fetchPromise = store.fetch();
    const readyPromise = store.getState().readyPromise;
    assert(readyPromise, "Expected fetch to create a readyPromise");
    await vi.waitFor(() => {
      expect(mockGetCart).toHaveBeenCalledTimes(1);
    });

    revalidateConnectedCartCheckoutUrls();
    await vi.waitFor(() => {
      expect(mockGetCart).toHaveBeenCalledTimes(2);
    });
    expect(store.getState().readyPromise).toBe(readyPromise);

    fetchDeferred.resolve({
      cart: makeCartState({
        id: "gid://shopify/Cart/fresh",
        checkoutUrl,
        totalQuantity: 4,
      }),
    });
    await fetchPromise;

    expect(store.getState().data.id).toBe("gid://shopify/Cart/fresh");
    expect(store.getState().data.totalQuantity).toBe(4);
  });

  it.each([CONSENT_TRACKING_API_LOADED_EVENT, VISITOR_CONSENT_COLLECTED_EVENT])(
    "revalidates checkoutUrl when connected carts observe %s",
    async (consentEvent) => {
      store.hydrate(
        makeCartState({
          id: "gid://shopify/Cart/abc",
          checkoutUrl: "https://example.com/checkouts/old?_shopify_y=old",
          totalQuantity: 1,
        }),
      );
      mockGetCart.mockResolvedValue({
        cart: {
          id: "gid://shopify/Cart/abc",
          checkoutUrl: "https://example.com/checkouts/new?_shopify_y=new",
          totalQuantity: 1,
          cost: { totalAmount: { amount: "10.00", currencyCode: "USD" } },
          lines: { nodes: [makeLine({ id: "line-1" })] },
          discountCodes: [],
        },
      });

      document.dispatchEvent(new CustomEvent(consentEvent));

      await vi.waitFor(() => {
        expect(store.getState().data.checkoutUrl).toBe(
          "https://example.com/checkouts/new?_shopify_y=new",
        );
      });
    },
  );

  it("revalidates checkoutUrl when consent became ready before the cart connected", async () => {
    store.destroy();
    (window as any).Shopify.customerPrivacy = { consentStatus: "loaded" };
    store = createCartStore();
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/abc",
        checkoutUrl: "https://example.com/checkouts/old?_shopify_y=old",
        totalQuantity: 1,
      }),
    );
    mockGetCart.mockResolvedValue({
      cart: {
        id: "gid://shopify/Cart/abc",
        checkoutUrl: "https://example.com/checkouts/new?_shopify_y=new",
        totalQuantity: 1,
        cost: { totalAmount: { amount: "10.00", currencyCode: "USD" } },
        lines: { nodes: [makeLine({ id: "line-1" })] },
        discountCodes: [],
      },
    });

    store.connect();

    await vi.waitFor(() => {
      expect(store.getState().data.checkoutUrl).toBe(
        "https://example.com/checkouts/new?_shopify_y=new",
      );
    });
  });

  it("stops listening for consent collection after the last cart store disconnects", () => {
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/abc",
        checkoutUrl: "https://example.com/checkouts/old?_shopify_y=old",
        totalQuantity: 1,
      }),
    );

    store.destroy();
    document.dispatchEvent(new CustomEvent(CONSENT_TRACKING_API_LOADED_EVENT));
    document.dispatchEvent(new CustomEvent(VISITOR_CONSENT_COLLECTED_EVENT));

    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("revalidates checkoutUrl per connected store cart ID", async () => {
    const secondStore = createCartStore();
    secondStore.connect();
    try {
      store.hydrate(
        makeCartState({
          id: "gid://shopify/Cart/abc",
          checkoutUrl: "https://example.com/checkouts/abc-old",
          totalQuantity: 1,
        }),
      );
      secondStore.hydrate(
        makeCartState({
          id: "gid://shopify/Cart/def",
          checkoutUrl: "https://example.com/checkouts/def-old",
          totalQuantity: 2,
        }),
      );
      mockGetCart.mockImplementation((payload: { cartId?: string } | undefined) =>
        Promise.resolve({
          cart: {
            id: payload?.cartId,
            checkoutUrl: `https://example.com/checkouts/${payload?.cartId?.split("/").pop()}-new`,
            totalQuantity: 1,
            cost: { totalAmount: { amount: "10.00", currencyCode: "USD" } },
            lines: { nodes: [makeLine({ id: "line-1" })] },
            discountCodes: [],
          },
        }),
      );

      revalidateConnectedCartCheckoutUrls();

      await vi.waitFor(() => {
        expect(store.getState().data.checkoutUrl).toBe("https://example.com/checkouts/abc-new");
        expect(secondStore.getState().data.checkoutUrl).toBe(
          "https://example.com/checkouts/def-new",
        );
      });
      expect(mockGetCart).toHaveBeenCalledWith(
        { cartId: "gid://shopify/Cart/abc" },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(mockGetCart).toHaveBeenCalledWith(
        { cartId: "gid://shopify/Cart/def" },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    } finally {
      secondStore.destroy();
    }
  });

  it("does not revalidate checkoutUrl for empty connected cart stores", async () => {
    store.hydrate(
      makeCartState({
        checkoutUrl: "https://example.com/checkouts/old?_shopify_y=old",
        totalQuantity: 0,
      }),
    );

    revalidateConnectedCartCheckoutUrls();

    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("throws when Standard Actions not available", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    Object.defineProperty(window, "Shopify", {
      value: { actions: undefined },
      configurable: true,
      writable: true,
    });
    resetStandardActionsForTests();

    await expect(store.fetch()).rejects.toThrow("Standard Actions not available");
    expect(store.getState().loading).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("standard actions setup failed", {
      scope: "cart",
      error: expect.any(Error),
    });
  });

  it("fetches from configured endpoint instead of getCart", async () => {
    const keyBearingCartId = "gid://shopify/Cart/existing?key=secret";
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          cart: {
            id: "gid://shopify/Cart/endpoint-cart",
            totalQuantity: 3,
            cost: { totalAmount: { amount: "30.00", currencyCode: "USD" } },
            lines: { nodes: [makeLine({ id: "line-1", quantity: 3 })] },
            discountCodes: [],
          },
        }),
        { headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", mockFetch);
    store.hydrate(makeCartState({ id: keyBearingCartId }));

    configureCartEndpoint("/api/cart");
    await store.fetch();

    expect(mockGetCart).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/cart",
      expect.objectContaining({ cache: "no-store", signal: expect.any(AbortSignal) }),
    );

    const state = store.getState();
    expect(state.data.id).toBe("gid://shopify/Cart/endpoint-cart");
    expect(state.data.totalQuantity).toBe(3);
  });

  it("replaces readyPromise when reset starts a fresh endpoint fetch", async () => {
    const firstFetchDeferred = createDeferred<Response>();
    const resetFetchDeferred = createDeferred<Response>();
    const mockFetch = vi
      .fn()
      .mockReturnValueOnce(firstFetchDeferred.promise)
      .mockReturnValueOnce(resetFetchDeferred.promise);
    vi.stubGlobal("fetch", mockFetch);

    configureCartEndpoint("/api/cart");
    const firstFetchPromise = store.fetch();
    const firstReadyPromise = store.getState().readyPromise;

    assert(firstReadyPromise, "Expected fetch to create a readyPromise");

    store.reset();
    const resetReadyPromise = store.getState().readyPromise;

    assert(resetReadyPromise, "Expected reset to create a readyPromise");
    expect(resetReadyPromise).not.toBe(firstReadyPromise);
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      "/api/cart",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    firstFetchDeferred.resolve(new Response(JSON.stringify({ cart: null })));
    resetFetchDeferred.resolve(new Response(JSON.stringify({ cart: null })));

    await firstFetchPromise;
    await resetReadyPromise;
    expect(store.getState().readyPromise).toBeUndefined();
  });

  it("sets loading to false when endpoint returns null cart", async () => {
    const localStore = createCartStore();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ cart: null }), {
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    configureCartEndpoint("/api/cart");
    expect(localStore.getState().loading).toBe(true);
    await localStore.fetch();

    expect(localStore.getState().loading).toBe(false);
    expect(mockGetCart).not.toHaveBeenCalled();

    localStore.destroy();
  });

  it("throws CartNetworkError when endpoint returns non-OK response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("Server Error", { status: 500 })),
    );

    configureCartEndpoint("/api/cart");
    await expect(store.fetch()).rejects.toThrow(CartNetworkError);
    expect(store.getState().loading).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Event-driven sync — tests verifying that ANY updateCart caller (external
// code, MCP tools, theme scripts) syncs the cart store through DOM events.
// ---------------------------------------------------------------------------

describe("event-driven sync", () => {
  it("external updateCart call syncs state via events", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const externalPromise = mockUpdateCart({ lines: [{ id: "line-1", quantity: 5 }] });

    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);
    expect(store.getState().pending.lines).toContain("line-1");

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 5,
        cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 5,
            cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);
    expect(store.getState().data.cost.totalAmount.amount).toBe("50");
    expect(store.getState().pending.lines).not.toContain("line-1");
  });

  it("uses the server response to refresh other line costs after a multi-line update", async () => {
    const cartId = "gid://shopify/Cart/multi-line-reprice";
    const discountedCost = {
      totalAmount: usd("90"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: null,
    };
    const lineA = makeLine({ id: "line-a" });
    const lineB = {
      ...makeLine({ id: "line-b", cost: discountedCost }),
      discountAllocations: [{ discountedAmount: usd("10") }],
    };
    const lineC = makeLine({ id: "line-c" });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB, lineC],
        totalQuantity: 3,
        cost: { subtotalAmount: usd("300"), totalAmount: usd("270") },
      }),
    );

    expect(getCartLines(store.getState().data)[1]).toMatchObject({
      cost: { totalAmount: usd("90") },
      discountAllocations: [{ discountedAmount: usd("10") }],
    });
    const externalPromise = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 2 },
        { id: "line-c", quantity: 2 },
      ],
    });
    const serverLineB = {
      ...lineB,
      cost: { ...discountedCost, totalAmount: usd("100") },
      discountAllocations: [],
    };
    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 5,
        cost: { subtotalAmount: usd("400"), totalAmount: usd("400") },
        lines: [{ ...lineA, quantity: 2 }, serverLineB, { ...lineC, quantity: 2 }],
        discountCodes: [],
      },
    });
    await externalPromise;

    expect(getCartLines(store.getState().data).find((line) => line.id === "line-b")).toMatchObject({
      cost: { totalAmount: usd("100") },
      discountAllocations: [],
    });
  });

  it("preserves existing line cost fields when adopting a minimal multi-line Standard Events response", async () => {
    const cartId = "gid://shopify/Cart/minimal-multi-line-reprice";
    const hydratedCost = {
      totalAmount: usd("90"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: usd("120"),
    };
    const lineA = makeLine({ id: "line-a", cost: hydratedCost });
    const lineB = makeLine({ id: "line-b", cost: hydratedCost });
    const lineC = makeLine({ id: "line-c", cost: hydratedCost });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB, lineC],
        totalQuantity: 3,
        cost: { subtotalAmount: usd("300"), totalAmount: usd("270") },
      }),
    );

    const externalPromise = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 2 },
        { id: "line-c", quantity: 2 },
      ],
    });
    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 5,
        cost: { totalAmount: usd("460") },
        lines: [
          { id: "line-a", quantity: 2, cost: { totalAmount: usd("160") } },
          { id: "line-b", quantity: 1, cost: { totalAmount: usd("100") } },
          { id: "line-c", quantity: 2, cost: { totalAmount: usd("200") } },
        ],
        discountCodes: [],
      },
    });
    await externalPromise;

    const untouchedLineB = getCartLines(store.getState().data).find((line) => line.id === "line-b");
    assert(untouchedLineB, "expected line-b to remain in cart");
    expect(untouchedLineB.cost).toEqual({
      totalAmount: usd("100"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: usd("120"),
    });

    const updatedLineA = getCartLines(store.getState().data).find((line) => line.id === "line-a");
    assert(updatedLineA, "expected line-a to remain in cart");
    expect(updatedLineA.cost).toEqual({ totalAmount: usd("160") });
    expect(updatedLineA.cost.amountPerQuantity).toBeUndefined();
    expect(updatedLineA.cost.compareAtAmountPerQuantity).toBeUndefined();
    expect(updatedLineA.cost.subtotalAmount).toBeUndefined();
  });

  it.each([
    { outcome: "complete", batch: false },
    { outcome: "incomplete", batch: true },
    { outcome: "failed", batch: false },
  ])(
    "recovers prices for changes in another tab with one $outcome refresh",
    async ({ outcome, batch }) => {
      const survivor = makeLine({ id: "line-b" });
      const removed = batch ? ["line-a", "line-c"] : ["line-a"];
      const initial = [...removed.map((id) => makeLine({ id })), survivor];
      const id = "gid://shopify/Cart/123";
      store.hydrate(makeCartState({ id, lines: initial, totalQuantity: initial.length }));
      const refresh = createDeferred();
      mockGetCart.mockReturnValue(refresh.promise);
      const removal = mockUpdateCart({
        lines: removed.map((lineId) => ({ id: lineId, quantity: 0 })),
      });
      const partial = serverCart(3, [
        { id: "line-b", quantity: 2 },
        { id: "line-new", quantity: 1 },
      ]);
      resolveUpdate(0, partial);
      await removal;

      expect(getCartLines(store.getState().data)).toEqual([survivor]);
      expect(store.getState().revalidating).toBe(true);
      const priced = [
        makeLine({
          id: "line-b",
          quantity: 2,
          cost: {
            ...survivor.cost,
            subtotalAmount: usd("16"),
            totalAmount: usd("16"),
            amountPerQuantity: usd("8"),
          },
        }),
        makeLine({ id: "line-new" }),
      ];
      if (outcome === "failed") refresh.reject(new Error("offline"));
      else if (outcome === "incomplete") refresh.resolve(partial);
      else refresh.resolve({ cart: makeCartState({ id, lines: priced, totalQuantity: 3 }) });

      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      expect(mockGetCart).toHaveBeenCalledTimes(1);
      const expectedIncomplete = [
        { id: "line-b", quantity: 2, cost: { totalAmount: usd("20") } },
        { id: "line-new", quantity: 1, cost: { totalAmount: usd("10") } },
      ];
      expect(getCartLines(store.getState().data)).toEqual(
        outcome === "complete"
          ? priced
          : outcome === "incomplete"
            ? expectedIncomplete
            : [survivor],
      );
      expect(store.getState().errors.network).toHaveLength(outcome === "complete" ? 0 : 1);

      if (outcome === "incomplete") {
        expect(store.getState().data.totalQuantity).toBe(3);
        expect(store.getState().data.cost.totalAmount).toEqual(usd("30"));

        // Retrying with the same total-only payload keeps recovery open only for line-b.
        const stillIncomplete = createDeferred();
        mockGetCart.mockReturnValue(stillIncomplete.promise);
        store.refresh();
        stillIncomplete.resolve(partial);
        await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
        expect(getCartLines(store.getState().data)).toEqual(expectedIncomplete);
        expect(store.getState().errors.network).toHaveLength(1);

        // Once line-b receives unit prices, recovery completes even if line-new stays total-only.
        const recovered = createDeferred();
        mockGetCart.mockReturnValue(recovered.promise);
        store.refresh();
        recovered.resolve(
          serverResult({
            id,
            totalQuantity: 3,
            cost: { totalAmount: usd("26") },
            lines: [priced[0], { id: "line-new", quantity: 1, cost: { totalAmount: usd("10") } }],
          }),
        );
        await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
        expect(getCartLines(store.getState().data)).toEqual([
          priced[0],
          { id: "line-new", quantity: 1, cost: { totalAmount: usd("10") } },
        ]);
        expect(store.getState().errors.network).toEqual([]);
      }
    },
  );

  it("accepts a newly added total-only line when refresh confirms it", async () => {
    const id = "gid://shopify/Cart/123";
    const lineA = makeLine({ id: "line-a" });
    const survivor = makeLine({ id: "line-b" });
    store.hydrate(makeCartState({ id, lines: [lineA, survivor], totalQuantity: 2 }));

    const firstRefresh = createDeferred();
    mockGetCart.mockReturnValue(firstRefresh.promise);
    const removal = mockUpdateCart({ lines: [{ id: "line-a", quantity: 0 }] });
    const partial = serverCart(2, [
      { id: "line-b", quantity: 1 },
      { id: "line-new", quantity: 1 },
    ]);
    resolveUpdate(0, partial);
    await removal;

    expect(getCartLines(store.getState().data)).toEqual([survivor]);
    expect(store.getState().revalidating).toBe(true);

    // If the automatic refresh fails, a manual retry with a valid total-only Standard Actions
    // response must still adopt the newly added line and clear the refresh error.
    firstRefresh.reject(new Error("offline"));
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(getCartLines(store.getState().data)).toEqual([survivor]);
    expect(store.getState().errors.network).toHaveLength(1);

    const retryRefresh = createDeferred();
    mockGetCart.mockReturnValue(retryRefresh.promise);
    store.refresh();
    expect(store.getState().revalidating).toBe(true);
    retryRefresh.resolve(partial);
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());

    expect(mockGetCart).toHaveBeenCalledTimes(2);
    expect(getCartLines(store.getState().data)).toEqual([
      survivor,
      { id: "line-new", quantity: 1, cost: { totalAmount: usd("10") } },
    ]);
    expect(store.getState().data.totalQuantity).toBe(2);
    expect(store.getState().errors.network).toEqual([]);
  });

  it("refreshes remaining prices when a successful batch removal invalidates a discount", async () => {
    const cartId = "gid://shopify/Cart/multi-line-removal-reprice";
    const discountedCost = {
      totalAmount: usd("90"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: null,
    };
    const lineA = makeLine({ id: "line-a", cost: discountedCost });
    const lineB = makeLine({ id: "line-b", cost: discountedCost });
    const lineC = makeLine({ id: "line-c", cost: discountedCost });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB, lineC],
        totalQuantity: 3,
        cost: { subtotalAmount: usd("300"), totalAmount: usd("270") },
      }),
    );

    expect(getCartLines(store.getState().data)[2].cost.totalAmount).toEqual(usd("90"));
    const warning = { code: "DISCOUNT_NO_ENTITLED_LINE_ITEMS", message: "No eligible items" };
    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });
    const serverLineC = {
      ...lineC,
      cost: { ...discountedCost, totalAmount: usd("100") },
    };
    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 1,
        cost: { subtotalAmount: usd("100"), totalAmount: usd("100") },
        lines: [serverLineC],
        discountCodes: [],
      },
      warnings: [warning],
    });
    await removal;

    expect(getCartLines(store.getState().data).map((line) => line.id)).toEqual(["line-c"]);
    expect(getCartLines(store.getState().data)[0]?.cost).toEqual(serverLineC.cost);
    expect(store.getState().errors.cart.warnings).toEqual([warning]);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("preserves surviving line cost fields when an accepted multi-line removal canonicalizes line IDs", async () => {
    const cartId = "gid://shopify/Cart/canonical-multi-line-removal";
    const hydratedCost = {
      totalAmount: usd("90"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: usd("120"),
    };
    const lineA = makeLine({ id: "line-a", cost: hydratedCost });
    const lineB = makeLine({ id: "line-b", cost: hydratedCost });
    const lineC = makeLine({
      id: "line-c",
      cost: hydratedCost,
      merchandise: { id: "variant-c", title: "Large", product: { title: "Jacket" } },
    });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB, lineC],
        totalQuantity: 3,
        cost: { subtotalAmount: usd("300"), totalAmount: usd("270") },
      }),
    );

    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });
    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 1,
        cost: { totalAmount: usd("100") },
        lines: [{ id: "line-c?cart=123", quantity: 1, cost: { totalAmount: usd("100") } }],
        discountCodes: [],
      },
    });
    await removal;

    const remainingLine = getCartLines(store.getState().data).find(
      (line) => line.id === "line-c?cart=123",
    );
    assert(remainingLine, "expected the canonicalized remaining cart line");
    expect(remainingLine.cost).toEqual({
      totalAmount: usd("100"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: usd("120"),
    });
    expect(remainingLine.merchandise).toEqual(lineC.merchandise);
  });

  it("keeps surviving line errors attached when an accepted multi-line removal canonicalizes line IDs", async () => {
    const cartId = "gid://shopify/Cart/canonical-multi-line-removal-error";
    const lineA = makeLine({ id: "line-a", quantity: 1 });
    const lineB = makeLine({ id: "line-b", quantity: 1 });
    const lineC = makeLine({ id: "line-c", quantity: 2 });
    store.hydrate(makeCartState({ id: cartId, lines: [lineA, lineB, lineC], totalQuantity: 4 }));

    const failedIncreaseC = store.handleFormSubmit(
      submitForm({ lineId: "line-c" }, "intent", "increase"),
    );
    await nextTick();
    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 4,
        cost: { totalAmount: usd("40") },
        lines: [lineA, lineB, lineC],
        discountCodes: [],
      },
      userErrors: [{ code: "MAXIMUM_EXCEEDED", message: "Only 2 left", field: ["lines", "0"] }],
    });
    await failedIncreaseC;
    expect(store.getState().errors.lines.get("line-c")?.userErrors).toHaveLength(1);

    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });
    resolveUpdate(1, {
      cart: {
        id: cartId,
        totalQuantity: 2,
        cost: { totalAmount: usd("20") },
        lines: [{ id: "line-c?cart=123", quantity: 2, cost: { totalAmount: usd("20") } }],
        discountCodes: [],
      },
    });
    await removal;

    expect(store.getState().errors.lines.get("line-c?cart=123")?.userErrors).toEqual([
      { code: "MAXIMUM_EXCEEDED", message: "Only 2 left", field: ["lines", "0"] },
    ]);
    expect(store.getState().errors.lines.has("line-c")).toBe(false);
  });

  it.each([
    ["line-b", "line-b?cart=123"],
    ["line-b?cart=123", "line-b?cart=456"],
    ["line-b?other=123"],
  ])("does not copy merchandise or redirect errors to an unrelated sibling %s", async (...ids) => {
    const lineB = lineWithMerchandise("line-b", 1, "variant-b");
    store.hydrate(
      makeCartState({
        id: "gid://shopify/Cart/123",
        lines: [makeLine({ id: "line-a" }), lineB],
        totalQuantity: 2,
      }),
    );
    const failed = mockUpdateCart({ lines: [{ id: "line-b", quantity: 2 }] });
    resolveUpdate(0, { cart: null, userErrors: [maximumExceeded(0)] });
    await failed;
    expect(store.getState().errors.lines.has("line-b")).toBe(true);

    const removal = mockUpdateCart({ lines: [{ id: "line-a", quantity: 0 }] });
    resolveUpdate(
      1,
      serverResult({ lines: ids.map((id) => makeLine({ id })), totalQuantity: ids.length }),
    );
    await removal;
    const lines = getCartLines(store.getState().data);
    expect(lines.map((line) => line.id)).toEqual(ids);
    for (const line of lines) {
      expect(line.merchandise).toEqual(line.id === "line-b" ? lineB.merchandise : undefined);
      expect(store.getState().errors.lines.has(line.id)).toBe(line.id === "line-b");
    }
  });

  it("preserves a pending update on another line when a multi-line update overlaps it", async () => {
    const cartId = "gid://shopify/Cart/multi-line-overlap";
    const lineA = makeLine({ id: "line-a", quantity: 1 });
    const lineB = makeLine({ id: "line-b", quantity: 1 });
    const lineC = makeLine({ id: "line-c", quantity: 1 });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineA, lineB, lineC],
        totalQuantity: 3,
      }),
    );
    const refresh = createDeferred();
    mockGetCart.mockReturnValue(refresh.promise);

    const batch = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 2 },
        { id: "line-c", quantity: 2 },
      ],
    });
    const pendingB = mockUpdateCart({
      lines: [{ id: "line-b", quantity: 5 }],
    });

    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 5,
        cost: { subtotalAmount: usd("50"), totalAmount: usd("50") },
        lines: [{ ...lineA, quantity: 2 }, lineB, { ...lineC, quantity: 2 }],
        discountCodes: [],
      },
    });
    await batch;

    expect(getCartLines(store.getState().data).find((line) => line.id === "line-b")?.quantity).toBe(
      5,
    );
    expect(store.getState().pending.lines).toContain("line-b");

    const settledLines = [
      { ...lineA, quantity: 2 },
      { ...lineB, quantity: 5 },
      { ...lineC, quantity: 2 },
    ];
    resolveUpdate(1, {
      cart: {
        id: cartId,
        totalQuantity: 9,
        cost: { subtotalAmount: usd("90"), totalAmount: usd("90") },
        lines: settledLines,
        discountCodes: [],
      },
    });
    await pendingB;
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({
      cart: makeCartState({ id: cartId, lines: settledLines, totalQuantity: 9 }),
    });
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(
      getCartLines(store.getState().data).map(({ id, quantity }) => ({ id, quantity })),
    ).toEqual([
      { id: "line-a", quantity: 2 },
      { id: "line-b", quantity: 5 },
      { id: "line-c", quantity: 2 },
    ]);
  });

  it("does not consume a matching external event as a delayed internal event", async () => {
    const initialQuantity = 1;
    const updatedQuantity = 2;
    const line = makeLine({ id: "line-1", quantity: initialQuantity });
    mockUpdateCart = createStandardActionsMock({ dispatchEvents: false });
    Object.defineProperty(window, "Shopify", {
      value: { actions: { updateCart: mockUpdateCart, getCart: mockGetCart } },
      configurable: true,
      writable: true,
    });
    resetStandardActionsForTests();
    mockGetCart.mockResolvedValue({
      cart: makeCartState({ lines: [{ ...line, quantity: updatedQuantity }] }),
    });
    store.hydrate(makeCartState({ lines: [line], totalQuantity: initialQuantity }));

    const internalMutation = store.handleFormSubmit(
      submitForm({ lineId: line.id }, "intent", "increase"),
    );
    await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

    const externalMutation = createDeferred();
    const externalEvent = Object.assign(
      new Event("shopify:cart:lines-update", { bubbles: true, cancelable: true }),
      {
        action: "update" as const,
        context: "standard-action" as const,
        lines: [{ id: line.id, quantity: updatedQuantity }],
        promise: externalMutation.promise,
      },
    );
    document.dispatchEvent(externalEvent);
    const externalError = new Error("External cart update failed");
    externalMutation.reject(externalError);
    resolveUpdate(0, serverCart(updatedQuantity, [{ id: line.id, quantity: updatedQuantity }]));

    await internalMutation;
    await vi.waitFor(() =>
      expect(store.getState().errors.network).toContainEqual({ message: externalError.message }),
    );
  });

  it("external event during pending kit line mutation preserves optimistic", async () => {
    const lineA = makeLine({ id: "line-a", quantity: 3 });
    const lineB = makeLine({ id: "line-b", quantity: 2 });
    store.hydrate(makeCartState({ lines: [lineA, lineB], totalQuantity: 5 }));

    const submitEvent = submitForm({ lineId: "line-a" }, "intent", "increase");
    store.handleFormSubmit(submitEvent);
    await nextTick();
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-a")?.quantity).toBe(4);

    const externalPromise = mockUpdateCart({ lines: [{ id: "line-b", quantity: 7 }] });
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-b")?.quantity).toBe(7);

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 10,
        lines: [
          {
            id: "line-a",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
          {
            id: "line-b",
            quantity: 7,
            cost: { totalAmount: { amount: "70", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data).find((l) => l.id === "line-a")?.quantity).toBe(4);
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-b")?.quantity).toBe(7);
    expect(store.getState().pending.lines).toContain("line-a");
    expect(store.getState().pending.lines).not.toContain("line-b");
  });

  it("external event during optimistic remove does not re-add the line", async () => {
    const lineA = makeLine({ id: "line-a", quantity: 3 });
    const lineB = makeLine({ id: "line-b", quantity: 2 });
    store.hydrate(makeCartState({ lines: [lineA, lineB], totalQuantity: 5 }));

    const submitEvent = submitForm({ lineId: "line-a" }, "intent", "remove");
    store.handleFormSubmit(submitEvent);
    await nextTick();
    expect(getCartLines(store.getState().data).some((l) => l.id === "line-a")).toBe(false);

    const externalPromise = mockUpdateCart({ lines: [{ id: "line-b", quantity: 5 }] });

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 8,
        lines: [
          {
            id: "line-a",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
          {
            id: "line-b",
            quantity: 5,
            cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data).some((l) => l.id === "line-a")).toBe(false);
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-b")?.quantity).toBe(5);
  });

  it("external event during pending discount preserves optimistic codes", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const submitEvent = submitForm({ discountCode: "SAVE10" }, "intent", "discount-apply");
    store.handleFormSubmit(submitEvent);
    await nextTick();
    expect(store.getState().data.discountCodes).toEqual([{ code: "SAVE10", applicable: false }]);

    const externalPromise = mockUpdateCart({ lines: [{ id: "line-1", quantity: 5 }] });

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 5,
        lines: [
          {
            id: "line-1",
            quantity: 5,
            cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      }),
    );
    await externalPromise;

    expect(store.getState().data.discountCodes).toEqual([{ code: "SAVE10", applicable: false }]);
    expect(store.getState().pending.discountCodes.size).toBeGreaterThan(0);
  });

  it("rejected event promise triggers baseline rollback", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const externalPromise = mockUpdateCart({ lines: [{ id: "line-1", quantity: 10 }] });
    expect(getCartLines(store.getState().data)[0].quantity).toBe(10);

    rejectUpdate(0, new Error("Server error"));
    await externalPromise.catch(() => {});

    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
    expect(store.getState().pending.lines).not.toContain("line-1");
  });

  it("rapid clicks: baseline tracks original server state, not intermediate optimistic", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const e1 = submitForm({ lineId: "line-1" }, "intent", "increase");
    store.handleFormSubmit(e1);
    await nextTick();
    expect(getCartLines(store.getState().data)[0].quantity).toBe(4);

    const e2 = submitForm({ lineId: "line-1" }, "intent", "increase");
    store.handleFormSubmit(e2);
    await nextTick();
    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 5,
        cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 5,
            cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await vi.waitFor(() => {
      expect(store.getState().pending.lines).not.toContain("line-1");
    });

    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);
  });

  it("replaced mutation abort is silently ignored (no rollback)", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const e1 = submitForm({ lineId: "line-1" }, "intent", "increase");
    const p1 = store.handleFormSubmit(e1);
    await nextTick();
    expect(getCartLines(store.getState().data)[0].quantity).toBe(4);

    const e2 = submitForm({ lineId: "line-1" }, "intent", "increase");
    store.handleFormSubmit(e2);
    await nextTick();
    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);

    await p1;

    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);
    expect(store.getState().pending.lines).toContain("line-1");
  });
});

describe("custom cart fields in mutation responses", () => {
  const giftCards = [{ id: "gift-card-1", lastCharacters: "ABCD", amountUsed: { amount: "5.0" } }];

  it("refreshes and clears returned non-line fields across sequential mutations", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 1 })],
        totalQuantity: 1,
        checkoutUrl: "https://shop.example/checkout",
        note: "Leave at the door",
        discountCodes: [{ code: "OLD", applicable: true }],
        buyerIdentity: { countryCode: "CA" },
      }),
    );
    const first = mockUpdateCart({ lines: [{ id: "line-1", quantity: 2 }] });
    resolveUpdate(0, {
      cart: {
        ...serverCart(2, [{ id: "line-1", quantity: 2 }]).cart,
        appliedGiftCards: giftCards,
        buyerIdentity: { countryCode: "US" },
        discountCodes: [{ code: "NEW", applicable: false }],
      },
    });
    await first;
    expect(store.getState().data).toMatchObject({
      appliedGiftCards: giftCards,
      buyerIdentity: { countryCode: "US" },
      discountCodes: [{ code: "NEW", applicable: false }],
      checkoutUrl: "https://shop.example/checkout",
      note: "Leave at the door",
    });
    const second = mockUpdateCart({ lines: [{ id: "line-1", quantity: 3 }] });
    resolveUpdate(1, {
      cart: {
        ...serverCart(3, [{ id: "line-1", quantity: 3 }]).cart,
        appliedGiftCards: [],
        buyerIdentity: null,
        discountCodes: [],
      },
    });
    await second;
    expect(store.getState().data).toMatchObject({
      appliedGiftCards: [],
      buyerIdentity: null,
      discountCodes: [],
    });
  });

  it("fills custom fields for a cart created by the first add", async () => {
    const add = mockUpdateCart({
      lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
    });
    resolveUpdate(0, {
      cart: {
        ...serverCart(1, [{ id: "line-1", quantity: 1 }]).cart,
        appliedGiftCards: [],
      },
    });
    await add;

    const data = store.getState().data as CartData & Record<string, unknown>;
    expect(data.appliedGiftCards).toEqual([]);
  });
});

describe("variant swap", () => {
  const OLD = "gid://shopify/ProductVariant/old";
  const NEW = "gid://shopify/ProductVariant/new";
  const OTHER = "gid://shopify/ProductVariant/other";

  // Standard Actions update events carry only the line id and quantity, even for a swap.
  function dispatchSwapEvent() {
    const response = createDeferred<unknown>();
    document.dispatchEvent(
      Object.assign(new Event("shopify:cart:lines-update"), {
        action: "update",
        context: "standard-action",
        lines: [{ id: "line-1", quantity: 1 }],
        promise: response.promise,
      }),
    );
    return response;
  }

  function swappedCart(swappedLineId: string, otherQuantity = 1) {
    return makeCartState({
      lines: [
        lineWithMerchandise(swappedLineId, 1, NEW),
        lineWithMerchandise("line-2", otherQuantity, OTHER),
      ],
      totalQuantity: 1 + otherQuantity,
    });
  }

  const merchandise = () =>
    getCartLines(store.getState().data).map((line) => [
      line.id,
      line.merchandise?.id,
      line.quantity,
    ]);

  beforeEach(() => {
    store.hydrate(
      makeCartState({
        lines: [lineWithMerchandise("line-1", 1, OLD), lineWithMerchandise("line-2", 1, OTHER)],
        totalQuantity: 2,
      }),
    );
  });

  it.each(["line-1", "line-replacement"])(
    "shows the swapped variant when Shopify returns it as %s",
    async (responseId) => {
      const response = dispatchSwapEvent();
      response.resolve({ cart: swappedCart(responseId) });
      await response.promise;
      await nextTick();

      expect(merchandise()).toEqual([
        [responseId, NEW, 1],
        ["line-2", OTHER, 1],
      ]);
      expect(store.getState().pending.lines.size).toBe(0);
      expect(mockGetCart).not.toHaveBeenCalled();
    },
  );

  it("keeps a total-only replacement line visible immediately after a variant swap", async () => {
    const hydratedLine2 = getCartLines(store.getState().data)[1];
    assert(hydratedLine2, "expected surviving line-2");
    const response = dispatchSwapEvent();
    response.resolve({
      cart: {
        id: store.getState().data.id,
        totalQuantity: 2,
        cost: { totalAmount: usd("25") },
        lines: [
          {
            id: "line-replacement",
            quantity: 1,
            merchandise: { id: NEW },
            cost: { totalAmount: usd("15") },
          },
          {
            id: "line-2",
            quantity: 1,
            cost: { totalAmount: usd("10") },
          },
        ],
        discountCodes: [],
      },
    });
    await response.promise;
    await nextTick();

    expect(merchandise()).toEqual([
      ["line-replacement", NEW, 1],
      ["line-2", OTHER, 1],
    ]);
    expect(getCartLines(store.getState().data)[0].cost).toEqual({ totalAmount: usd("15") });
    expect(getCartLines(store.getState().data)[1].cost).toEqual(hydratedLine2.cost);
    expect(store.getState().data.totalQuantity).toBe(2);
    expect(store.getState().pending.lines.size).toBe(0);
    expect(store.getState().revalidating).toBeFalsy();
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("applies the confirmed quantity immediately when a variant swap merges into an existing total-only line", async () => {
    const THIRD = "gid://shopify/ProductVariant/third";
    const id = "gid://shopify/Cart/merged-swap";
    const line3 = lineWithMerchandise("line-3", 1, THIRD);
    store.hydrate(
      makeCartState({
        id,
        lines: [
          lineWithMerchandise("line-1", 1, OLD),
          lineWithMerchandise("line-2", 1, OTHER),
          line3,
        ],
        totalQuantity: 3,
      }),
    );

    const response = dispatchSwapEvent();
    response.resolve({
      cart: {
        id,
        totalQuantity: 3,
        cost: { totalAmount: usd("30") },
        lines: [
          { id: "line-2", quantity: 2, cost: { totalAmount: usd("20") } },
          { id: "line-3", quantity: 1, cost: { totalAmount: usd("10") } },
        ],
        discountCodes: [],
      },
    });
    await response.promise;
    await nextTick();

    expect(merchandise()).toEqual([
      ["line-2", OTHER, 2],
      ["line-3", THIRD, 1],
    ]);
    expect(getCartLines(store.getState().data)[0].cost).toEqual({ totalAmount: usd("20") });
    expect(getCartLines(store.getState().data)[1].cost).toEqual(line3.cost);
    expect(store.getState().data.totalQuantity).toBe(3);
    expect(store.getState().pending.lines.size).toBe(0);
    expect(store.getState().revalidating).toBeFalsy();
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("does not carry old unit prices into a total-only same-ID variant swap", async () => {
    const hydratedLine2 = getCartLines(store.getState().data)[1];
    assert(hydratedLine2, "expected surviving line-2");
    const response = dispatchSwapEvent();
    response.resolve({
      cart: {
        id: store.getState().data.id,
        totalQuantity: 2,
        cost: { totalAmount: usd("30") },
        lines: [
          {
            id: "line-1",
            quantity: 1,
            cost: { totalAmount: usd("20") },
          },
          {
            id: "line-2",
            quantity: 1,
            cost: { totalAmount: usd("10") },
          },
        ],
        discountCodes: [],
      },
    });
    await response.promise;
    await nextTick();

    const [swapped, survivor] = getCartLines(store.getState().data);
    expect(swapped.cost).toEqual({ totalAmount: usd("20") });
    expect(swapped.cost.amountPerQuantity).toBeUndefined();
    expect(swapped.cost.subtotalAmount).toBeUndefined();
    expect(survivor.cost).toEqual(hydratedLine2.cost);
    expect(store.getState().pending.lines.size).toBe(0);
    expect(store.getState().revalidating).toBeFalsy();
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("drops the old variant's fields when Shopify returns the swap under the same line ID", async () => {
    const id = "gid://shopify/Cart/same-id-swap";
    store.hydrate(
      makeCartState({
        id,
        lines: [
          makeLine({
            id: "line-1",
            quantity: 1,
            merchandise: {
              id: OLD,
              title: "Small",
              product: { title: "T-Shirt" },
              quantityAvailable: 1,
            },
          }),
          lineWithMerchandise("line-2", 1, OTHER),
        ],
        totalQuantity: 2,
      }),
    );
    const response = dispatchSwapEvent();
    response.resolve({ cart: { ...swappedCart("line-1"), id } });
    await response.promise;
    await nextTick();

    const [swapped] = getCartLines(store.getState().data);
    expect(swapped.merchandise).toEqual({
      id: NEW,
      title: "Small",
      product: { title: "T-Shirt" },
    });
  });

  it("revalidates a swap that returns a new line ID while another change is in flight", async () => {
    mockGetCart.mockResolvedValue({ cart: swappedCart("line-replacement", 2) });
    const other = mockUpdateCart({ lines: [{ id: "line-2", quantity: 2 }] });
    const response = dispatchSwapEvent();

    response.resolve({ cart: swappedCart("line-replacement") });
    resolveUpdate(0, { cart: swappedCart("line-replacement", 2) });
    await Promise.all([response.promise, other]);

    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(mockGetCart).toHaveBeenCalledTimes(1);
    expect(merchandise()).toEqual([
      ["line-replacement", NEW, 1],
      ["line-2", OTHER, 2],
    ]);
  });

  it("keeps the swapped line when its new ID overlaps other work and the revalidation fails", async () => {
    mockGetCart.mockRejectedValue(new Error("Refresh failed"));
    const other = mockUpdateCart({ lines: [{ id: "line-2", quantity: 2 }] });
    const response = dispatchSwapEvent();

    response.resolve({ cart: swappedCart("line-replacement") });
    resolveUpdate(0, { cart: swappedCart("line-replacement", 2) });
    await Promise.all([response.promise, other]);

    await vi.waitFor(() => expect(store.getState().errors.network).toHaveLength(1));
    expect(merchandise()).toEqual([
      ["line-1", OLD, 1],
      ["line-2", OTHER, 2],
    ]);
  });

  it("keeps the only line when its swap overlaps other work and the revalidation fails", async () => {
    const id = "gid://shopify/Cart/one-line";
    store.hydrate(
      makeCartState({ id, lines: [lineWithMerchandise("line-1", 1, OLD)], totalQuantity: 1 }),
    );
    mockGetCart.mockRejectedValue(new Error("Refresh failed"));
    const note = mockUpdateCart({ note: "Gift" });
    const response = dispatchSwapEvent();

    response.resolve({
      cart: makeCartState({
        id,
        lines: [lineWithMerchandise("line-replacement", 1, NEW)],
        totalQuantity: 1,
      }),
    });
    resolveUpdate(0, {
      cart: makeCartState({ id, lines: [lineWithMerchandise("line-1", 1, OLD)], totalQuantity: 1 }),
    });
    await Promise.all([response.promise, note]);

    await vi.waitFor(() => expect(store.getState().errors.network).toHaveLength(1));
    expect(merchandise()).toEqual([["line-1", OLD, 1]]);
  });

  it("takes the lines connection from a discount response", async () => {
    const id = "gid://shopify/Cart/paginated";
    const lines = getCartLines(store.getState().data);
    store.hydrate(
      makeCartState({
        id,
        lines: { nodes: lines, pageInfo: { hasNextPage: true } } as CartData["lines"],
        totalQuantity: 2,
      }),
    );
    const discount = mockUpdateCart({ discountCodes: ["SAVE"] });
    resolveUpdate(0, {
      cart: makeCartState({
        id,
        lines: { nodes: lines, pageInfo: { hasNextPage: false } } as CartData["lines"],
        totalQuantity: 2,
        discountCodes: [{ code: "SAVE", applicable: true }],
      }),
    });
    await discount;
    await nextTick();

    expect(store.getState().data.lines).toMatchObject({ pageInfo: { hasNextPage: false } });
    expect(store.getState().data.discountCodes).toEqual([{ code: "SAVE", applicable: true }]);
  });

  it("does not restore a removed line from a merged swap response that settles after the removal", async () => {
    mockGetCart.mockRejectedValue(new Error("Refresh failed"));
    const response = dispatchSwapEvent();
    const removal = mockUpdateCart({ lines: [{ id: "line-2", quantity: 0 }] });

    resolveUpdate(0, serverCart(0, []));
    await removal;
    response.resolve({
      cart: makeCartState({ lines: [lineWithMerchandise("line-2", 2, OTHER)], totalQuantity: 2 }),
    });
    await response.promise;

    await vi.waitFor(() => expect(store.getState().errors.network).toHaveLength(1));
    expect(merchandise()).toEqual([["line-1", OLD, 1]]);
  });
});

// ---------------------------------------------------------------------------
// Add-to-cart optimistic updates — tests verifying that add events match
// existing lines by merchandiseId and create optimistic placeholders for new items.
// ---------------------------------------------------------------------------

describe("add-to-cart optimistic updates", () => {
  const VARIANT_123 = "gid://shopify/ProductVariant/123";
  const VARIANT_456 = "gid://shopify/ProductVariant/456";

  it("prepends multiple optimistic lines in server order", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-existing", quantity: 1 })],
        totalQuantity: 1,
      }),
    );

    const externalPromise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1 },
          { merchandiseId: VARIANT_456, quantity: 2 },
        ],
      },
      withProducts(productDetail(VARIANT_123), productDetail(VARIANT_456)),
    );

    expect(getCartLines(store.getState().data).map((line) => line.id)).toEqual([
      `optimistic:${VARIANT_456}`,
      `optimistic:${VARIANT_123}`,
      "line-existing",
    ]);

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 4,
        lines: [
          lineWithMerchandise("line-456", 2, VARIANT_456),
          lineWithMerchandise("line-123", 1, VARIANT_123),
          makeLine({ id: "line-existing", quantity: 1 }),
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data).map((line) => line.id)).toEqual([
      "line-456",
      "line-123",
      "line-existing",
    ]);
  });

  it("keeps attributed additions when the standard action event omits their identity details", async () => {
    const attributes = [{ key: "Notice", value: "Non-refundable" }];
    const line123 = {
      ...lineWithMerchandise("line-123?cart=123", 1, VARIANT_123),
      attributes,
      sellingPlanAllocation: null,
    };
    const line456 = {
      ...lineWithMerchandise("line-456?cart=123", 2, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-existing", quantity: 1 })],
        totalQuantity: 1,
      }),
    );

    const externalPromise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes },
          { merchandiseId: VARIANT_456, quantity: 2 },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_456, quantity: 2 },
          ],
        },
      },
    );

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 4,
        lines: [line123, line456, makeLine({ id: "line-existing", quantity: 1 })],
      }),
    );
    await externalPromise;

    const lines = getCartLines(store.getState().data);
    expect(lines.map((line) => line.id).toSorted()).toEqual(
      ["line-123?cart=123", "line-456?cart=123", "line-existing"].toSorted(),
    );
    expect(lines.find((line) => line.id === "line-123?cart=123")?.attributes).toEqual(attributes);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("revalidates when omitted identity details leave same-merchandise additions ambiguous", async () => {
    const firstAttributes = [{ key: "Notice", value: "Non-refundable" }];
    const secondAttributes = [{ key: "Gift wrap", value: "Yes" }];
    const line123 = {
      ...lineWithMerchandise("line-123?cart=123", 1, VARIANT_123),
      attributes: firstAttributes,
      sellingPlanAllocation: null,
    };
    const line123Again = {
      ...lineWithMerchandise("line-123-gift?cart=123", 1, VARIANT_123),
      attributes: secondAttributes,
      sellingPlanAllocation: null,
    };
    const authoritativeCart = makeCartState({
      totalQuantity: 2,
      lines: [line123, line123Again],
    });
    mockGetCart.mockResolvedValue({ cart: authoritativeCart });
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const externalPromise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes: firstAttributes },
          { merchandiseId: VARIANT_123, quantity: 1, attributes: secondAttributes },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_123, quantity: 1 },
          ],
        },
      },
    );
    resolveUpdate(0, serverResult({ totalQuantity: 2, lines: [line123, line123Again] }));
    await externalPromise;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(
        getCartLines(store.getState().data)
          .map((line) => line.id)
          .toSorted(),
      ).toEqual(["line-123?cart=123", "line-123-gift?cart=123"].toSorted()),
    );
    expect(getCartLines(store.getState().data).map((line) => line.attributes)).toEqual([
      firstAttributes,
      secondAttributes,
    ]);
  });

  it("matches two attributed additions with distinct merchandise and omitted event identities", async () => {
    const attributes = [{ key: "Gift", value: "Yes" }];
    const first = {
      ...lineWithMerchandise("first", 1, VARIANT_123),
      attributes,
      sellingPlanAllocation: null,
    };
    const second = {
      ...lineWithMerchandise("second", 2, VARIANT_456),
      attributes,
      sellingPlanAllocation: null,
    };
    const existing = makeLine({ id: "existing", quantity: 1 });
    store.hydrate(makeCartState({ lines: [existing], totalQuantity: 1 }));
    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes },
          { merchandiseId: VARIANT_456, quantity: 2, attributes },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_456, quantity: 2 },
          ],
        },
      },
    );
    resolveUpdate(0, serverResult({ lines: [first, second, existing], totalQuantity: 4 }));
    await promise;
    expect(getCartLines(store.getState().data)).toEqual([second, first, existing]);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("projects indexed errors onto attributed lines recovered by unique merchandise", async () => {
    const attributes = [{ key: "Gift", value: "Yes" }];
    const firstId = "gid://shopify/CartLine/first";
    const secondId = "gid://shopify/CartLine/second";
    const first = {
      ...lineWithMerchandise(firstId, 1, VARIANT_123),
      attributes,
      sellingPlanAllocation: null,
    };
    const second = {
      ...lineWithMerchandise(secondId, 2, VARIANT_456),
      attributes,
      sellingPlanAllocation: null,
    };
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes },
          { merchandiseId: VARIANT_456, quantity: 2, attributes },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_456, quantity: 2 },
          ],
        },
      },
    );
    resolveUpdate(0, {
      ...serverResult({ lines: [first, second], totalQuantity: 3 }),
      userErrors: [{ code: "INVALID", message: "Limited quantity", field: ["lines", "0"] }],
    });
    await promise;

    expect(getCartLines(store.getState().data)).toEqual([second, first]);
    expect(store.getState().errors.lines.get(firstId)?.userErrors).toEqual([
      { code: "INVALID", message: "Limited quantity", field: ["lines", "0"] },
    ]);
    expect(store.getState().errors.cart.userErrors).toEqual([]);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it.each([1, 2])(
    "does not infer attributed identities from %i explicitly plain additions",
    async (count) => {
      const attributes = [{ key: "Gift", value: "Yes" }];
      const first = {
        ...lineWithMerchandise("first", 1, VARIANT_123),
        attributes,
        sellingPlanAllocation: null,
      };
      const second = {
        ...lineWithMerchandise("second", 2, VARIANT_456),
        attributes,
        sellingPlanAllocation: null,
      };
      const lines = [first, second].slice(0, count);
      const authoritativeCart = makeCartState({ lines, totalQuantity: count === 1 ? 1 : 3 });
      mockGetCart.mockResolvedValue({ cart: authoritativeCart });
      store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));
      const promise = mockUpdateCart({
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes: [] },
          { merchandiseId: VARIANT_456, quantity: 2, attributes: [] },
        ].slice(0, count),
      });
      resolveUpdate(0, { cart: authoritativeCart });
      await promise;
      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(getCartLines(store.getState().data)).toEqual(lines));
    },
  );

  it.each(["success", "partial rejection", "warning"])(
    "revalidates an unclaimed attributed line beside an existing plain line after %s",
    async (outcome) => {
      const attributes = [{ key: "Gift", value: "Yes" }];
      const existing = {
        ...lineWithMerchandise("existing", 3, VARIANT_123),
        attributes: [],
        sellingPlanAllocation: null,
      };
      const attributed = {
        ...lineWithMerchandise("attributed", 1, VARIANT_123),
        attributes,
        sellingPlanAllocation: null,
      };
      const second = {
        ...lineWithMerchandise("second", 1, VARIANT_456),
        attributes: [],
        sellingPlanAllocation: null,
      };
      const responseLines =
        outcome === "partial rejection" ? [existing, attributed] : [existing, attributed, second];
      const authoritativeCart = makeCartState({
        lines: responseLines,
        totalQuantity: outcome === "partial rejection" ? 4 : 5,
      });
      mockGetCart.mockResolvedValue({ cart: authoritativeCart });
      store.hydrate(makeCartState({ lines: [existing], totalQuantity: 3 }));
      const promise = mockUpdateCart(
        {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1, attributes },
            { merchandiseId: VARIANT_456, quantity: 1 },
          ],
        },
        {
          event: {
            lines: [
              { merchandiseId: VARIANT_123, quantity: 1 },
              { merchandiseId: VARIANT_456, quantity: 1 },
            ],
          },
        },
      );
      resolveUpdate(0, {
        cart: authoritativeCart,
        ...(outcome === "partial rejection"
          ? { userErrors: [{ code: "INVALID", message: "Unavailable", field: ["lines", "1"] }] }
          : {}),
        ...(outcome === "warning"
          ? {
              warnings: [
                {
                  code: "MERCHANDISE_NOT_ENOUGH_STOCK",
                  message: "Limited stock",
                  target: "attributed",
                },
              ],
            }
          : {}),
      });
      await promise;
      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(getCartLines(store.getState().data)).toEqual(responseLines));
      if (outcome === "partial rejection") {
        expect(store.getState().errors.cart.userErrors).toEqual([
          { code: "INVALID", message: "Unavailable", field: ["lines", "1"] },
        ]);
        expect(store.getState().errors.lines.has("attributed")).toBe(false);
      }
      if (outcome === "warning") {
        expect(store.getState().errors.cart.warnings).toEqual([
          { code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Limited stock" },
        ]);
      }
      expect(
        getCartLines(store.getState().data).find((line) => line.id === "existing")?.quantity,
      ).toBe(3);
    },
  );

  it("keeps both an existing plain line and a new attributed line when only one omits identity", async () => {
    const attributes = [{ key: "Gift", value: "Yes" }];
    const existing = {
      ...lineWithMerchandise("existing", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const updatedExisting = { ...existing, quantity: 2 };
    const attributed = {
      ...lineWithMerchandise("attributed", 1, VARIANT_123),
      attributes,
      sellingPlanAllocation: null,
    };
    store.hydrate(makeCartState({ lines: [existing], totalQuantity: 1 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes: [] },
          { merchandiseId: VARIANT_123, quantity: 1, attributes },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1, attributes: [] },
            { merchandiseId: VARIANT_123, quantity: 1 },
          ],
        },
      },
    );
    resolveUpdate(0, serverResult({ lines: [updatedExisting, attributed], totalQuantity: 3 }));
    await promise;

    expect(getCartLines(store.getState().data)).toEqual([attributed, updatedExisting]);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("keeps indexed errors cart-wide when omitted identities make same-variant additions ambiguous", async () => {
    const attributes = [{ key: "Gift", value: "Yes" }];
    const plainId = "gid://shopify/CartLine/plain";
    const attributedId = "gid://shopify/CartLine/attributed";
    const secondId = "gid://shopify/CartLine/second";
    const plain = {
      ...lineWithMerchandise(plainId, 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const attributed = {
      ...lineWithMerchandise(attributedId, 1, VARIANT_123),
      attributes,
      sellingPlanAllocation: null,
    };
    const second = {
      ...lineWithMerchandise(secondId, 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const authoritativeCart = makeCartState({
      lines: [plain, attributed, second],
      totalQuantity: 3,
    });
    mockGetCart.mockResolvedValue({ cart: authoritativeCart });
    store.hydrate(makeCartState({ lines: [plain], totalQuantity: 1 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes },
          { merchandiseId: VARIANT_123, quantity: 1 },
          { merchandiseId: VARIANT_456, quantity: 1 },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_456, quantity: 1 },
          ],
        },
      },
    );
    resolveUpdate(0, {
      cart: authoritativeCart,
      userErrors: [{ code: "INVALID", message: "Unavailable", field: ["lines", "1"] }],
    });
    await promise;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)).toEqual([plain, attributed, second]),
    );
    expect(store.getState().errors.lines.has(attributedId)).toBe(false);
    expect(store.getState().errors.lines.has(plainId)).toBe(false);
    expect(store.getState().errors.cart.userErrors).toEqual([
      { code: "INVALID", message: "Unavailable", field: ["lines", "1"] },
    ]);
  });

  it("keeps an indexed error cart-wide when an omitted-identity add leaves an unclaimed new line for the same variant", async () => {
    const attributes = [{ key: "Gift", value: "Yes" }];
    const plainId = "gid://shopify/CartLine/plain";
    const attributedId = "gid://shopify/CartLine/attributed";
    const secondId = "gid://shopify/CartLine/second";
    const plain = {
      ...lineWithMerchandise(plainId, 3, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const attributed = {
      ...lineWithMerchandise(attributedId, 1, VARIANT_123),
      attributes,
      sellingPlanAllocation: null,
    };
    const second = {
      ...lineWithMerchandise(secondId, 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const authoritativeCart = makeCartState({
      lines: [plain, attributed, second],
      totalQuantity: 5,
    });
    mockGetCart.mockResolvedValue({ cart: authoritativeCart });
    store.hydrate(makeCartState({ lines: [plain], totalQuantity: 3 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes },
          { merchandiseId: VARIANT_456, quantity: 1 },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_456, quantity: 1 },
          ],
        },
      },
    );
    resolveUpdate(0, {
      cart: authoritativeCart,
      userErrors: [{ code: "INVALID", message: "Limited stock", field: ["lines", "0"] }],
    });
    await promise;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)).toEqual([plain, attributed, second]),
    );
    expect(store.getState().errors.lines.has(plainId)).toBe(false);
    expect(store.getState().errors.lines.has(attributedId)).toBe(false);
    expect(store.getState().errors.cart.userErrors).toEqual([
      { code: "INVALID", message: "Limited stock", field: ["lines", "0"] },
    ]);
  });

  it("revalidates when an omitted-identity add increments an existing attributed line in a multi-line cart", async () => {
    const attributes = [{ key: "Gift", value: "Yes" }];
    const attributed = {
      ...lineWithMerchandise("attributed", 1, VARIANT_123),
      attributes,
      sellingPlanAllocation: null,
    };
    const updatedAttributed = { ...attributed, quantity: 2 };
    const other = {
      ...lineWithMerchandise("other", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const authoritativeCart = makeCartState({
      lines: [updatedAttributed, other],
      totalQuantity: 3,
    });
    mockGetCart.mockResolvedValue({ cart: authoritativeCart });
    store.hydrate(makeCartState({ lines: [attributed, other], totalQuantity: 2 }));

    const promise = mockUpdateCart(
      {
        lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes }],
      },
      {
        event: {
          lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
        },
      },
    );
    resolveUpdate(0, { cart: authoritativeCart });
    await promise;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)).toEqual([updatedAttributed, other]),
    );
  });

  it.each(["gid://shopify/CartLine/1?cart=123", "gid://shopify/CartLine/renamed"])(
    "revalidates without duplicating when an omitted-identity add increments an existing attributed line under %s",
    async (returnedId) => {
      const attributes = [{ key: "Gift", value: "Yes" }];
      const existingAttributed = {
        ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
        attributes,
        sellingPlanAllocation: null,
      };
      const updatedAttributed = {
        ...lineWithMerchandise(returnedId, 2, VARIANT_123),
        attributes,
        sellingPlanAllocation: null,
      };
      const addedPlain = {
        ...lineWithMerchandise("gid://shopify/CartLine/2?cart=123", 1, VARIANT_456),
        attributes: [],
        sellingPlanAllocation: null,
      };
      const authoritativeCart = makeCartState({
        lines: [updatedAttributed, addedPlain],
        totalQuantity: 3,
      });
      let resolveRevalidation: ((value: { cart: CartData }) => void) | undefined;
      mockGetCart.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveRevalidation = resolve;
          }),
      );
      store.hydrate(makeCartState({ lines: [existingAttributed], totalQuantity: 1 }));

      const promise = mockUpdateCart(
        {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1, attributes },
            { merchandiseId: VARIANT_456, quantity: 1 },
          ],
        },
        {
          event: {
            lines: [
              { merchandiseId: VARIANT_123, quantity: 1 },
              { merchandiseId: VARIANT_456, quantity: 1 },
            ],
          },
        },
      );
      resolveUpdate(0, { cart: authoritativeCart });
      await promise;

      expect(getCartLines(store.getState().data)).toEqual([addedPlain, updatedAttributed]);
      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

      resolveRevalidation?.({ cart: authoritativeCart });
      await vi.waitFor(() =>
        expect(getCartLines(store.getState().data)).toEqual([updatedAttributed, addedPlain]),
      );
    },
  );

  it.each(["gid://shopify/CartLine/1?cart=123", "gid://shopify/CartLine/renamed"])(
    "replaces a single incremented attributed line in place when it returns under %s",
    async (returnedId) => {
      const attributes = [{ key: "Gift", value: "Yes" }];
      const existingAttributed = {
        ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
        attributes,
        sellingPlanAllocation: null,
      };
      const updatedAttributed = {
        ...lineWithMerchandise(returnedId, 2, VARIANT_123),
        attributes,
        sellingPlanAllocation: null,
      };
      store.hydrate(makeCartState({ lines: [existingAttributed], totalQuantity: 1 }));

      const promise = mockUpdateCart(
        {
          lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes }],
        },
        {
          event: {
            lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
          },
        },
      );
      resolveUpdate(0, serverResult({ lines: [updatedAttributed], totalQuantity: 2 }));
      await promise;

      expect(getCartLines(store.getState().data)).toEqual([updatedAttributed]);
      expect(mockGetCart).not.toHaveBeenCalled();
    },
  );

  it.each(["gid://shopify/CartLine/1?cart=123", "gid://shopify/CartLine/renamed"])(
    "keeps an indexed error cart-wide when an unchanged existing attributed line returns under %s",
    async (returnedId) => {
      const existingAttributes = [{ key: "Gift", value: "Yes" }];
      const rejectedAttributes = [{ key: "Gift", value: "No" }];
      const existingAttributed = {
        ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
        attributes: existingAttributes,
        sellingPlanAllocation: null,
      };
      const returnedExisting = {
        ...lineWithMerchandise(returnedId, 1, VARIANT_123),
        attributes: existingAttributes,
        sellingPlanAllocation: null,
      };
      const addedPlain = {
        ...lineWithMerchandise("gid://shopify/CartLine/2?cart=123", 1, VARIANT_456),
        attributes: [],
        sellingPlanAllocation: null,
      };
      const authoritativeCart = makeCartState({
        lines: [returnedExisting, addedPlain],
        totalQuantity: 2,
      });
      mockGetCart.mockResolvedValue({ cart: authoritativeCart });
      store.hydrate(makeCartState({ lines: [existingAttributed], totalQuantity: 1 }));

      const promise = mockUpdateCart(
        {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1, attributes: rejectedAttributes },
            { merchandiseId: VARIANT_456, quantity: 1 },
          ],
        },
        {
          event: {
            lines: [
              { merchandiseId: VARIANT_123, quantity: 1 },
              { merchandiseId: VARIANT_456, quantity: 1 },
            ],
          },
        },
      );
      resolveUpdate(0, {
        cart: authoritativeCart,
        userErrors: [{ code: "INVALID", message: "Unavailable", field: ["lines", "0"] }],
      });
      await promise;

      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(getCartLines(store.getState().data)).toEqual([returnedExisting, addedPlain]),
      );
      expect(store.getState().errors.lines.has("gid://shopify/CartLine/1")).toBe(false);
      expect(store.getState().errors.lines.has(returnedId)).toBe(false);
      expect(store.getState().errors.cart.userErrors).toEqual([
        { code: "INVALID", message: "Unavailable", field: ["lines", "0"] },
      ]);
    },
  );

  it("keeps an indexed error cart-wide when a hydrated line without attributes returns attributed under a suffixed ID", async () => {
    const existingWithoutIdentity = lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123);
    const returnedAttributed = {
      ...lineWithMerchandise("gid://shopify/CartLine/1?cart=123", 1, VARIANT_123),
      attributes: [{ key: "Gift", value: "Yes" }],
      sellingPlanAllocation: null,
    };
    const addedPlain = {
      ...lineWithMerchandise("gid://shopify/CartLine/2?cart=123", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const authoritativeCart = makeCartState({
      lines: [returnedAttributed, addedPlain],
      totalQuantity: 2,
    });
    mockGetCart.mockResolvedValue({ cart: authoritativeCart });
    store.hydrate(makeCartState({ lines: [existingWithoutIdentity], totalQuantity: 1 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes: [{ key: "Gift", value: "No" }] },
          { merchandiseId: VARIANT_456, quantity: 1 },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_456, quantity: 1 },
          ],
        },
      },
    );
    resolveUpdate(0, {
      cart: authoritativeCart,
      userErrors: [{ code: "INVALID", message: "Unavailable", field: ["lines", "0"] }],
    });
    await promise;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)).toEqual([returnedAttributed, addedPlain]),
    );
    expect(store.getState().errors.lines.has("gid://shopify/CartLine/1")).toBe(false);
    expect(store.getState().errors.lines.has("gid://shopify/CartLine/1?cart=123")).toBe(false);
    expect(store.getState().errors.cart.userErrors).toEqual([
      { code: "INVALID", message: "Unavailable", field: ["lines", "0"] },
    ]);
  });

  it.each(["gid://shopify/CartLine/1", "gid://shopify/CartLine/1?cart=123"])(
    "does not assign a rejected omitted-identity add to a single unchanged attributed line under %s",
    async (returnedId) => {
      const existingAttributes = [{ key: "Gift", value: "Yes" }];
      const rejectedAttributes = [{ key: "Gift", value: "No" }];
      const existingAttributed = {
        ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
        attributes: existingAttributes,
        sellingPlanAllocation: null,
      };
      const returnedExisting = {
        ...lineWithMerchandise(returnedId, 1, VARIANT_123),
        attributes: existingAttributes,
        sellingPlanAllocation: null,
      };
      const authoritativeCart = makeCartState({
        lines: [returnedExisting],
        totalQuantity: 1,
      });
      mockGetCart.mockResolvedValue({ cart: authoritativeCart });
      store.hydrate(makeCartState({ lines: [existingAttributed], totalQuantity: 1 }));

      const promise = mockUpdateCart(
        {
          lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes: rejectedAttributes }],
        },
        {
          event: {
            lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
          },
        },
      );
      resolveUpdate(0, {
        cart: authoritativeCart,
        userErrors: [{ code: "INVALID", message: "Unavailable", field: ["lines", "0"] }],
      });
      await promise;

      if (returnedId === existingAttributed.id) {
        await nextTick();
        expect(mockGetCart).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
      }
      expect(getCartLines(store.getState().data)).toEqual([returnedExisting]);
      expect(store.getState().errors.lines.has("gid://shopify/CartLine/1")).toBe(false);
      expect(store.getState().errors.lines.has(returnedId)).toBe(false);
      expect(store.getState().errors.cart.userErrors).toEqual([
        { code: "INVALID", message: "Unavailable", field: ["lines", "0"] },
      ]);
    },
  );

  it("keeps a rejected omitted-identity error cart-wide when a suffixed existing plain line was claimed", async () => {
    const attributes = [{ key: "Gift", value: "Yes" }];
    const existingPlain = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const updatedPlain = {
      ...lineWithMerchandise("gid://shopify/CartLine/1?cart=123", 2, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    store.hydrate(makeCartState({ lines: [existingPlain], totalQuantity: 1 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes: [] },
          { merchandiseId: VARIANT_123, quantity: 1, attributes },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1, attributes: [] },
            { merchandiseId: VARIANT_123, quantity: 1 },
          ],
        },
      },
    );
    resolveUpdate(0, {
      ...serverResult({ lines: [updatedPlain], totalQuantity: 2 }),
      userErrors: [{ code: "INVALID", message: "Unavailable", field: ["lines", "1"] }],
    });
    await promise;

    expect(getCartLines(store.getState().data)).toEqual([updatedPlain]);
    expect(store.getState().errors.lines.has("gid://shopify/CartLine/1")).toBe(false);
    expect(store.getState().errors.lines.has("gid://shopify/CartLine/1?cart=123")).toBe(false);
    expect(store.getState().errors.cart.userErrors).toEqual([
      { code: "INVALID", message: "Unavailable", field: ["lines", "1"] },
    ]);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("keeps both lines when an omitted-identity attributed add precedes an explicit plain add with a suffixed ID", async () => {
    const attributes = [{ key: "Gift", value: "Yes" }];
    const existingPlain = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const updatedPlain = {
      ...lineWithMerchandise("gid://shopify/CartLine/1?cart=123", 2, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const addedAttributed = {
      ...lineWithMerchandise("gid://shopify/CartLine/2?cart=123", 1, VARIANT_123),
      attributes,
      sellingPlanAllocation: null,
    };
    store.hydrate(makeCartState({ lines: [existingPlain], totalQuantity: 1 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes },
          { merchandiseId: VARIANT_123, quantity: 1, attributes: [] },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_123, quantity: 1, attributes: [] },
          ],
        },
      },
    );
    resolveUpdate(0, {
      ...serverResult({ lines: [updatedPlain, addedAttributed], totalQuantity: 3 }),
      userErrors: [{ code: "INVALID", message: "Limited stock", field: ["lines", "0"] }],
    });
    await promise;

    expect(getCartLines(store.getState().data)).toEqual([addedAttributed, updatedPlain]);
    expect(store.getState().errors.lines.get(addedAttributed.id)?.userErrors).toEqual([
      { code: "INVALID", message: "Limited stock", field: ["lines", "0"] },
    ]);
    expect(store.getState().errors.lines.has(updatedPlain.id)).toBe(false);
    expect(store.getState().errors.cart.userErrors).toEqual([]);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("recovers a new attributed line alongside an unchanged suffixed attributed line of the same variant", async () => {
    const existingAttributes = [{ key: "Gift", value: "Yes" }];
    const addedAttributes = [{ key: "Gift", value: "No" }];
    const existingAttributed = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: existingAttributes,
      sellingPlanAllocation: null,
    };
    const returnedExisting = {
      ...lineWithMerchandise("gid://shopify/CartLine/1?cart=123", 1, VARIANT_123),
      attributes: existingAttributes,
      sellingPlanAllocation: null,
    };
    const addedAttributed = {
      ...lineWithMerchandise("gid://shopify/CartLine/3?cart=123", 1, VARIANT_123),
      attributes: addedAttributes,
      sellingPlanAllocation: null,
    };
    const addedPlain = {
      ...lineWithMerchandise("gid://shopify/CartLine/2?cart=123", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const authoritativeCart = makeCartState({
      lines: [returnedExisting, addedAttributed, addedPlain],
      totalQuantity: 3,
    });
    let resolveRevalidation: ((value: { cart: CartData }) => void) | undefined;
    mockGetCart.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRevalidation = resolve;
        }),
    );
    store.hydrate(makeCartState({ lines: [existingAttributed], totalQuantity: 1 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes: addedAttributes },
          { merchandiseId: VARIANT_456, quantity: 1 },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_456, quantity: 1 },
          ],
        },
      },
    );
    resolveUpdate(0, { cart: authoritativeCart });
    await promise;

    expect(getCartLines(store.getState().data)).toEqual([
      addedPlain,
      addedAttributed,
      existingAttributed,
    ]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    resolveRevalidation?.({ cart: authoritativeCart });
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)).toEqual([
        returnedExisting,
        addedAttributed,
        addedPlain,
      ]),
    );
  });

  it("does not assign a sparse attributed line to a rejected product beside an unchanged plain line", async () => {
    const plain = {
      ...lineWithMerchandise("plain", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const returnedPlain = { ...plain, id: "plain?cart=123" };
    const gift = {
      ...plain,
      id: "gift?cart=123",
      attributes: [{ key: "Gift", value: "Yes" }],
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plain], totalQuantity: 1 }));

    const lines = [
      { merchandiseId: VARIANT_123, quantity: 1 },
      { merchandiseId: VARIANT_456, quantity: 1 },
    ];
    const promise = mockUpdateCart(
      { lines: [{ ...lines[0], attributes: gift.attributes }, lines[1]] },
      { event: { lines, detail: { products: [productDetail(VARIANT_456)] } } },
    );
    const error = maximumExceeded(1);
    resolveUpdate(0, {
      ...serverCart(2, [
        { id: returnedPlain.id, quantity: 1 },
        { id: gift.id, quantity: 1 },
      ]),
      userErrors: [error],
    });
    await promise;

    expect(getCartLines(store.getState().data).map((line) => line.merchandise?.id)).toEqual([
      VARIANT_123,
    ]);
    expect(store.getState().errors.cart.userErrors).toEqual([error]);
    expect(store.getState().errors.lines.size).toBe(0);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.resolve({ cart: makeCartState({ lines: [returnedPlain, gift], totalQuantity: 2 }) });
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)).toEqual([returnedPlain, gift]),
    );
    expect(store.getState().errors.cart.userErrors).toEqual([error]);
    expect(store.getState().errors.lines.size).toBe(0);
  });

  it.each([
    { label: "exact ID", returnedId: "gid://shopify/CartLine/1", sparse: false },
    { label: "suffixed ID", returnedId: "gid://shopify/CartLine/1?cart=123", sparse: false },
    { label: "sparse suffixed ID", returnedId: "gid://shopify/CartLine/1?cart=123", sparse: true },
  ])(
    "applies confirmed quantity for duplicate plain adds under $label even when revalidation fails",
    async ({ returnedId, sparse }) => {
      const existing = {
        ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
        attributes: [],
        sellingPlanAllocation: null,
      };
      const updated = { ...existing, id: returnedId, quantity: 4 };
      const expected = sparse
        ? { ...updated, cost: { totalAmount: { amount: "40", currencyCode: "USD" } } }
        : updated;
      const refresh = createDeferred<{ cart: CartData }>();
      mockGetCart.mockReturnValue(refresh.promise);
      store.hydrate(makeCartState({ lines: [existing], totalQuantity: 1 }));

      const promise = mockUpdateCart({
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1 },
          { merchandiseId: VARIANT_123, quantity: 2 },
        ],
      });
      expect(getCartLines(store.getState().data)).toEqual([{ ...existing, quantity: 4 }]);
      expect(store.getState().data.totalQuantity).toBe(4);

      resolveUpdate(
        0,
        sparse
          ? serverCart(4, [{ id: returnedId, quantity: 4 }])
          : serverResult({ lines: [updated], totalQuantity: 4 }),
      );
      await promise;

      expect(getCartLines(store.getState().data)).toEqual([expected]);
      expect(store.getState().data.totalQuantity).toBe(4);

      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
      refresh.reject(new Error("Refresh failed"));
      await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

      expect(getCartLines(store.getState().data)).toEqual([expected]);
      expect(store.getState().data.totalQuantity).toBe(4);
    },
  );

  it.each(["complete", "sparse"])(
    "applies a confirmed new line for duplicate plain adds on an empty cart (%s response)",
    async (response) => {
      const added = {
        ...lineWithMerchandise("gid://shopify/CartLine/1", 3, VARIANT_123),
        attributes: [],
        sellingPlanAllocation: null,
      };
      const refresh = createDeferred<{ cart: CartData }>();
      mockGetCart.mockReturnValue(refresh.promise);
      store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

      const promise = mockUpdateCart(
        {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_123, quantity: 2 },
          ],
        },
        withProducts(productDetail(VARIANT_123)),
      );
      resolveUpdate(
        0,
        response === "complete"
          ? serverResult({ lines: [added], totalQuantity: 3 })
          : serverCart(3, [{ id: added.id, quantity: 3 }]),
      );
      await promise;

      const settledLines = getCartLines(store.getState().data);
      expect(settledLines).toHaveLength(1);
      expect(settledLines[0].id).toBe(added.id);
      expect(settledLines[0].quantity).toBe(3);
      expect(settledLines[0].merchandise?.id).toBe(VARIANT_123);
      expect(store.getState().data.totalQuantity).toBe(3);

      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
      refresh.reject(new Error("Refresh failed"));
      await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

      expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
      expect(store.getState().data.totalQuantity).toBe(3);
    },
  );

  it("does not assign the added variant to multiple unidentified lines in a sparse single-add response", async () => {
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const promise = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123)),
    );
    resolveUpdate(
      0,
      serverCart(2, [
        { id: "line-a", quantity: 1 },
        { id: "line-b", quantity: 1 },
      ]),
    );
    await promise;

    expect(getCartLines(store.getState().data)).toEqual([]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({
      cart: makeCartState({
        lines: [makeLine({ id: "line-a", quantity: 1 }), makeLine({ id: "line-b", quantity: 1 })],
        totalQuantity: 2,
      }),
    });
    await vi.waitFor(() => expect(getCartLines(store.getState().data)).toHaveLength(2));
    expect(getCartLines(store.getState().data).map((line) => line.merchandise)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("does not assign the added variant to an unidentified line beside an updated existing line on duplicate adds", async () => {
    const existing = {
      ...lineWithMerchandise("line-a", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const updated = { ...existing, quantity: 4 };
    const otherTab = lineWithMerchandise("line-b", 1, VARIANT_456);
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [existing], totalQuantity: 1 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1 },
          { merchandiseId: VARIANT_123, quantity: 2 },
        ],
      },
      withProducts(productDetail(VARIANT_123)),
    );
    resolveUpdate(
      0,
      serverCart(5, [
        { id: existing.id, quantity: 4 },
        { id: otherTab.id, quantity: 1 },
      ]),
    );
    await promise;

    expect(
      getCartLines(store.getState().data).map((line) => ({
        id: line.id,
        quantity: line.quantity,
        merchandiseId: line.merchandise?.id,
      })),
    ).toEqual([{ id: existing.id, quantity: 4, merchandiseId: VARIANT_123 }]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({ cart: makeCartState({ lines: [updated, otherTab], totalQuantity: 5 }) });
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)).toEqual([updated, otherTab]),
    );
  });

  it("does not assign the added variant to multiple unidentified lines in a sparse duplicate-add response", async () => {
    const added = lineWithMerchandise("line-a", 3, VARIANT_123);
    const otherTab = lineWithMerchandise("line-b", 1, VARIANT_456);
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1 },
          { merchandiseId: VARIANT_123, quantity: 2 },
        ],
      },
      withProducts(productDetail(VARIANT_123)),
    );
    resolveUpdate(
      0,
      serverCart(4, [
        { id: added.id, quantity: 3 },
        { id: otherTab.id, quantity: 1 },
      ]),
    );
    await promise;

    expect(getCartLines(store.getState().data)).toEqual([]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({ cart: makeCartState({ lines: [added, otherTab], totalQuantity: 4 }) });
    await vi.waitFor(() => expect(getCartLines(store.getState().data)).toEqual([added, otherTab]));
  });

  it("does not assign the added variant to an unidentified line when duplicate adds return an error", async () => {
    const otherTab = lineWithMerchandise("line-b", 1, VARIANT_456);
    const error = maximumExceeded(0);
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1 },
          { merchandiseId: VARIANT_123, quantity: 1 },
        ],
      },
      withProducts(productDetail(VARIANT_123)),
    );
    resolveUpdate(0, {
      ...serverCart(1, [{ id: otherTab.id, quantity: 1 }]),
      userErrors: [error],
    });
    await promise;

    expect(getCartLines(store.getState().data)).toEqual([]);
    expect(store.getState().errors.cart.userErrors).toEqual([error]);
    expect(store.getState().errors.lines.size).toBe(0);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({ cart: makeCartState({ lines: [otherTab], totalQuantity: 1 }) });
    await vi.waitFor(() => expect(getCartLines(store.getState().data)).toEqual([otherTab]));
  });

  it("applies confirmed plain quantity while keeping an ambiguous indexed error cart-wide", async () => {
    const plain = {
      ...lineWithMerchandise("gid://shopify/CartLine/plain", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const updatedPlain = { ...plain, quantity: 2 };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plain], totalQuantity: 1 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes: [{ key: "Gift", value: "Yes" }] },
          { merchandiseId: VARIANT_123, quantity: 1 },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_123, quantity: 1 },
          ],
        },
      },
    );
    const error = maximumExceeded(0);
    resolveUpdate(0, {
      ...serverResult({ lines: [updatedPlain], totalQuantity: 2 }),
      userErrors: [error],
    });
    await promise;

    expect(getCartLines(store.getState().data)).toEqual([updatedPlain]);
    expect(store.getState().data.totalQuantity).toBe(2);
    expect(store.getState().errors.lines.size).toBe(0);
    expect(store.getState().errors.cart.userErrors).toEqual([error]);

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(getCartLines(store.getState().data)).toEqual([updatedPlain]);
    expect(store.getState().errors.lines.size).toBe(0);
    expect(store.getState().errors.cart.userErrors).toEqual([error]);
  });

  it("shows both attributed lines immediately on ambiguous same-variant adds even before revalidation", async () => {
    const first = {
      ...lineWithMerchandise("line-1", 1, VARIANT_123),
      attributes: [{ key: "Notice", value: "Non-refundable" }],
      sellingPlanAllocation: null,
    };
    const second = {
      ...lineWithMerchandise("line-2", 1, VARIANT_123),
      attributes: [{ key: "Gift", value: "Yes" }],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const promise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes: first.attributes },
          { merchandiseId: VARIANT_123, quantity: 1, attributes: second.attributes },
        ],
      },
      {
        event: {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 1 },
            { merchandiseId: VARIANT_123, quantity: 1 },
          ],
        },
      },
    );
    resolveUpdate(0, serverResult({ lines: [first, second], totalQuantity: 2 }));
    await promise;

    expect(
      getCartLines(store.getState().data)
        .map((line) => line.id)
        .toSorted(),
    ).toEqual(["line-1", "line-2"]);
    expect(store.getState().data.totalQuantity).toBe(2);

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(
      getCartLines(store.getState().data)
        .map((line) => line.id)
        .toSorted(),
    ).toEqual(["line-1", "line-2"]);
  });

  it("does not double-count a pending attributed add when an overlapping duplicate plain add settles first", async () => {
    const giftAttributes = [{ key: "Gift", value: "Yes" }];
    const plain = {
      ...lineWithMerchandise("plain", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const updatedPlain = { ...plain, quantity: 4 };
    const gift = {
      ...lineWithMerchandise("gift", 1, VARIANT_123),
      attributes: giftAttributes,
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plain], totalQuantity: 1 }));

    const first = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_123, quantity: 2 },
      ],
    });
    const second = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes: giftAttributes }] },
      withProducts(productDetail(VARIANT_123)),
    );

    resolveUpdate(0, serverResult({ lines: [updatedPlain, gift], totalQuantity: 5 }));
    await first;

    const midLines = getCartLines(store.getState().data);
    expect(midLines.find((line) => line.id === "plain")?.quantity).toBe(4);
    expect(midLines.filter((line) => line.id !== "plain").map((line) => line.quantity)).toEqual([
      1,
    ]);

    resolveUpdate(1, serverResult({ lines: [updatedPlain, gift], totalQuantity: 5 }));
    await second;
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.resolve({ cart: makeCartState({ lines: [updatedPlain, gift], totalQuantity: 5 }) });
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)).toEqual([updatedPlain, gift]),
    );
  });

  it("does not double-count a pending attributed add when an overlapping multi-variant batch settles first", async () => {
    const giftAttributes = [{ key: "Gift", value: "Yes" }];
    const variant789 = "gid://shopify/ProductVariant/789";
    const existing = {
      ...lineWithMerchandise("existing", 1, variant789),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const attributedA = {
      ...lineWithMerchandise("gift-a", 2, VARIANT_123),
      attributes: giftAttributes,
      sellingPlanAllocation: null,
    };
    const plainB = {
      ...lineWithMerchandise("plain-b", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [existing], totalQuantity: 1 }));

    const batch = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_456, quantity: 1 },
      ],
    });
    const single = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes: giftAttributes }] },
      withProducts(productDetail(VARIANT_123)),
    );

    resolveUpdate(0, serverResult({ lines: [existing, attributedA, plainB], totalQuantity: 4 }));
    await batch;

    const midState = store.getState();
    expect(midState.data.totalQuantity).toBe(3);
    expect(
      getCartLines(midState.data)
        .map((line) => ({
          merchandiseId: line.merchandise?.id,
          quantity: line.quantity,
        }))
        .toSorted((left, right) =>
          (left.merchandiseId ?? "").localeCompare(right.merchandiseId ?? ""),
        ),
    ).toEqual([
      { merchandiseId: VARIANT_123, quantity: 1 },
      { merchandiseId: VARIANT_456, quantity: 1 },
      { merchandiseId: variant789, quantity: 1 },
    ]);

    resolveUpdate(1, serverResult({ lines: [existing, attributedA, plainB], totalQuantity: 4 }));
    await single;

    expect(store.getState().data.totalQuantity).toBe(4);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: "existing", quantity: 1 },
      { id: "gift-a", quantity: 2 },
      { id: "plain-b", quantity: 1 },
    ]);

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.resolve({
      cart: makeCartState({ lines: [existing, attributedA, plainB], totalQuantity: 4 }),
    });
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)).toEqual([existing, attributedA, plainB]),
    );
  });

  it("recovers an attributed line when the second overlapping omitted-identity add settles", async () => {
    const giftAttributes = [{ key: "Gift", value: "Yes" }];
    const attributedA = {
      ...lineWithMerchandise("gift-a", 2, VARIANT_123),
      attributes: giftAttributes,
      sellingPlanAllocation: null,
    };
    const plainB = {
      ...lineWithMerchandise("plain-b", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const batch = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_456, quantity: 1 },
      ],
    });
    const single = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123)),
    );

    resolveUpdate(0, serverResult({ lines: [attributedA, plainB], totalQuantity: 3 }));
    await batch;

    expect(store.getState().data.totalQuantity).toBe(2);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({
          merchandiseId: line.merchandise?.id,
          quantity: line.quantity,
        }))
        .toSorted((left, right) =>
          (left.merchandiseId ?? "").localeCompare(right.merchandiseId ?? ""),
        ),
    ).toEqual([
      { merchandiseId: VARIANT_123, quantity: 1 },
      { merchandiseId: VARIANT_456, quantity: 1 },
    ]);

    resolveUpdate(1, serverResult({ lines: [attributedA, plainB], totalQuantity: 3 }));
    await single;

    expect(store.getState().data.totalQuantity).toBe(3);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: "gift-a", quantity: 2 },
      { id: "plain-b", quantity: 1 },
    ]);
  });

  it("does not double-count an older pending attributed add when a newer omitted-identity batch settles first", async () => {
    const giftAttributes = [{ key: "Gift", value: "Yes" }];
    const attributedA = {
      ...lineWithMerchandise("gift-a", 2, VARIANT_123),
      attributes: giftAttributes,
      sellingPlanAllocation: null,
    };
    const plainB = {
      ...lineWithMerchandise("plain-b", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const first = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes: giftAttributes }] },
      withProducts(productDetail(VARIANT_123)),
    );
    const second = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_456, quantity: 1 },
      ],
    });

    resolveUpdate(1, serverResult({ lines: [attributedA, plainB], totalQuantity: 3 }));
    await second;

    expect(store.getState().data.totalQuantity).toBe(2);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({
          merchandiseId: line.merchandise?.id,
          quantity: line.quantity,
        }))
        .toSorted((left, right) =>
          (left.merchandiseId ?? "").localeCompare(right.merchandiseId ?? ""),
        ),
    ).toEqual([
      { merchandiseId: VARIANT_123, quantity: 1 },
      { merchandiseId: VARIANT_456, quantity: 1 },
    ]);

    resolveUpdate(0, serverResult({ lines: [attributedA, plainB], totalQuantity: 3 }));
    await first;

    expect(store.getState().data.totalQuantity).toBe(3);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: "gift-a", quantity: 2 },
      { id: "plain-b", quantity: 1 },
    ]);
  });

  it("does not double-count a pending attributed add when a single-line omitted add settles first with both writes", async () => {
    const giftAttributes = [{ key: "Gift", value: "Yes" }];
    const attributedA = {
      ...lineWithMerchandise("gift-a", 2, VARIANT_123),
      attributes: giftAttributes,
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const first = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
    });
    const second = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes: giftAttributes }] },
      withProducts(productDetail(VARIANT_123)),
    );

    resolveUpdate(0, serverResult({ lines: [attributedA], totalQuantity: 2 }));
    await first;

    expect(store.getState().data.totalQuantity).toBe(1);
    expect(getCartLines(store.getState().data).map((line) => line.quantity)).toEqual([1]);

    resolveUpdate(1, serverResult({ lines: [attributedA], totalQuantity: 2 }));
    await second;

    expect(store.getState().data.totalQuantity).toBe(2);
    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: "gift-a", quantity: 2 }]);
  });

  it("does not double-count a pending same-variant add when a batch settles a sparse suffixed line with both writes", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const plainB = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const suffixedA = `${plainA.id}?cart=c1`;
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA, plainB], totalQuantity: 2 }));

    const batch = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_456, quantity: 1 },
      ],
    });
    const single = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
    });

    resolveUpdate(
      0,
      serverCart(5, [
        { id: suffixedA, quantity: 3 },
        { ...plainB, quantity: 2 },
      ]),
    );
    await batch;

    expect(store.getState().data.totalQuantity).toBe(4);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: plainA.id, quantity: 2 },
      { id: plainB.id, quantity: 2 },
    ]);

    resolveUpdate(
      1,
      serverCart(5, [
        { id: suffixedA, quantity: 3 },
        { ...plainB, quantity: 2 },
      ]),
    );
    await single;

    expect(store.getState().data.totalQuantity).toBe(5);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: suffixedA, quantity: 3 },
      { id: plainB.id, quantity: 2 },
    ]);

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.resolve({
      cart: makeCartState({
        lines: [
          { ...plainA, id: suffixedA, quantity: 3 },
          { ...plainB, quantity: 2 },
        ],
        totalQuantity: 5,
      }),
    });
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)).toEqual([
        { ...plainA, id: suffixedA, quantity: 3 },
        { ...plainB, quantity: 2 },
      ]),
    );
  });

  it("does not double-count a pending explicit add when a batch settles a combined quantity for the same line", async () => {
    const giftAttributes = [{ key: "Gift", value: "Yes" }];
    const plainB = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const attributedA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 2, VARIANT_123),
      attributes: giftAttributes,
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainB], totalQuantity: 1 }));

    const batch = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1, attributes: giftAttributes },
        { merchandiseId: VARIANT_456, quantity: 1, attributes: [] },
      ],
    });
    const single = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes: giftAttributes }] },
      withProducts(productDetail(VARIANT_123)),
    );

    resolveUpdate(
      0,
      serverResult({ lines: [attributedA, { ...plainB, quantity: 2 }], totalQuantity: 4 }),
    );
    await batch;

    expect(store.getState().data.totalQuantity).toBe(3);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ merchandiseId: line.merchandise?.id, quantity: line.quantity }))
        .toSorted((left, right) =>
          (left.merchandiseId ?? "").localeCompare(right.merchandiseId ?? ""),
        ),
    ).toEqual([
      { merchandiseId: VARIANT_123, quantity: 1 },
      { merchandiseId: VARIANT_456, quantity: 2 },
    ]);

    resolveUpdate(
      1,
      serverResult({ lines: [attributedA, { ...plainB, quantity: 2 }], totalQuantity: 4 }),
    );
    await single;

    expect(store.getState().data.totalQuantity).toBe(4);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: attributedA.id, quantity: 2 },
      { id: plainB.id, quantity: 2 },
    ]);
  });

  it("keeps a confirmed sparse suffixed plain quantity when a pending add targets a different attributed line of the same variant", async () => {
    const giftAttributes = [{ key: "Gift", value: "Yes" }];
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const suffixedPlainA = `${plainA.id}?cart=c1`;
    const attributedA = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_123),
      attributes: giftAttributes,
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const plainAdd = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
    });
    const attributedAdd = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes: giftAttributes }] },
      withProducts(productDetail(VARIANT_123)),
    );

    resolveUpdate(0, serverCart(2, [{ id: suffixedPlainA, quantity: 2 }]));
    await plainAdd;

    expect(store.getState().data.totalQuantity).toBe(3);
    expect(
      getCartLines(store.getState().data).map((line) => ({
        id: line.id,
        quantity: line.quantity,
      })),
    ).toEqual([expect.objectContaining({ quantity: 1 }), { id: suffixedPlainA, quantity: 2 }]);

    resolveUpdate(
      1,
      serverResult({
        lines: [{ ...plainA, id: suffixedPlainA, quantity: 2 }, attributedA],
        totalQuantity: 3,
      }),
    );
    await attributedAdd;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(store.getState().data.totalQuantity).toBe(3);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: suffixedPlainA, quantity: 2 },
      { id: attributedA.id, quantity: 1 },
    ]);
  });

  it("keeps a confirmed sparse duplicate-add plain quantity when a pending add targets a different attributed line", async () => {
    const giftAttributes = [{ key: "Gift", value: "Yes" }];
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const attributedA = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_123),
      attributes: giftAttributes,
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const duplicateAdd = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_123, quantity: 2 },
      ],
    });
    const attributedAdd = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes: giftAttributes }] },
      withProducts(productDetail(VARIANT_123)),
    );

    resolveUpdate(0, serverCart(4, [{ id: plainA.id, quantity: 4 }]));
    await duplicateAdd;

    expect(store.getState().data.totalQuantity).toBe(5);
    expect(
      getCartLines(store.getState().data).map((line) => ({
        id: line.id,
        quantity: line.quantity,
      })),
    ).toEqual([expect.objectContaining({ quantity: 1 }), { id: plainA.id, quantity: 4 }]);

    resolveUpdate(
      1,
      serverResult({
        lines: [{ ...plainA, quantity: 4 }, attributedA],
        totalQuantity: 5,
      }),
    );
    await attributedAdd;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(store.getState().data.totalQuantity).toBe(5);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: plainA.id, quantity: 4 },
      { id: attributedA.id, quantity: 1 },
    ]);
  });

  it("keeps a confirmed duplicate-add quantity when the fragment selects attributes without sellingPlanAllocation", async () => {
    const giftAttributes = [{ key: "Gift", value: "Yes" }];
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
    };
    const attributedA = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_123),
      attributes: giftAttributes,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const duplicateAdd = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_123, quantity: 2 },
      ],
    });
    const attributedAdd = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes: giftAttributes }] },
      withProducts(productDetail(VARIANT_123)),
    );

    resolveUpdate(
      0,
      serverResult({
        lines: [{ ...plainA, quantity: 4 }],
        totalQuantity: 4,
      }),
    );
    await duplicateAdd;

    expect(store.getState().data.totalQuantity).toBe(5);
    expect(
      getCartLines(store.getState().data).map((line) => ({
        id: line.id,
        quantity: line.quantity,
      })),
    ).toEqual([expect.objectContaining({ quantity: 1 }), { id: plainA.id, quantity: 4 }]);

    resolveUpdate(
      1,
      serverResult({
        lines: [{ ...plainA, quantity: 4 }, attributedA],
        totalQuantity: 5,
      }),
    );
    await attributedAdd;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(store.getState().data.totalQuantity).toBe(5);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: plainA.id, quantity: 4 },
      { id: attributedA.id, quantity: 1 },
    ]);
  });

  it("keeps a confirmed duplicate-add quantity when the fragment selects sellingPlanAllocation without attributes", async () => {
    const sellingPlanId = "gid://shopify/SellingPlan/1";
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      sellingPlanAllocation: null,
    };
    const planA = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_123),
      sellingPlanAllocation: { sellingPlan: { id: sellingPlanId } },
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const duplicateAdd = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_123, quantity: 2 },
      ],
    });
    const planAdd = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1, sellingPlanId }] },
      withProducts(productDetail(VARIANT_123)),
    );

    resolveUpdate(
      0,
      serverResult({
        lines: [{ ...plainA, quantity: 4 }],
        totalQuantity: 4,
      }),
    );
    await duplicateAdd;

    expect(store.getState().data.totalQuantity).toBe(5);
    expect(
      getCartLines(store.getState().data).map((line) => ({
        id: line.id,
        quantity: line.quantity,
      })),
    ).toEqual([expect.objectContaining({ quantity: 1 }), { id: plainA.id, quantity: 4 }]);

    resolveUpdate(
      1,
      serverResult({
        lines: [{ ...plainA, quantity: 4 }, planA],
        totalQuantity: 5,
      }),
    );
    await planAdd;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(store.getState().data.totalQuantity).toBe(5);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: plainA.id, quantity: 4 },
      { id: planA.id, quantity: 1 },
    ]);
  });

  it("keeps a confirmed distinct attributed line when a pending explicit add targets different attributes of the same variant", async () => {
    const redAttributes = [{ key: "Color", value: "Red" }];
    const giftAttributes = [{ key: "Gift", value: "Yes" }];
    const redA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: redAttributes,
      sellingPlanAllocation: null,
    };
    const giftA = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_123),
      attributes: giftAttributes,
      sellingPlanAllocation: null,
    };
    const plainB = {
      ...lineWithMerchandise("gid://shopify/CartLine/3", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const batch = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_456, quantity: 1 },
      ],
    });
    const pendingGift = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1, attributes: giftAttributes }] },
      withProducts(productDetail(VARIANT_123)),
    );

    resolveUpdate(0, serverResult({ lines: [redA, plainB], totalQuantity: 2 }));
    await batch;

    expect(store.getState().data.totalQuantity).toBe(3);
    expect(
      getCartLines(store.getState().data).map((line) => ({
        attributes: line.attributes,
        quantity: line.quantity,
      })),
    ).toEqual([
      { attributes: giftAttributes, quantity: 1 },
      { attributes: [], quantity: 1 },
      { attributes: redAttributes, quantity: 1 },
    ]);

    resolveUpdate(1, serverResult({ lines: [redA, giftA, plainB], totalQuantity: 3 }));
    await pendingGift;

    expect(store.getState().data.totalQuantity).toBe(3);
    expect(
      getCartLines(store.getState().data)
        .map((line) => ({ id: line.id, quantity: line.quantity }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: redA.id, quantity: 1 },
      { id: giftA.id, quantity: 1 },
      { id: plainB.id, quantity: 1 },
    ]);
  });

  it("keeps a newer line quantity when an older overlapping duplicate plain add settles late", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const lineB = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA, lineB], totalQuantity: 2 }));

    const olderAdd = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_123, quantity: 2 },
      ],
    });
    const newerBatchUpdate = mockUpdateCart({
      lines: [
        { id: plainA.id, quantity: 2 },
        { id: lineB.id, quantity: 3 },
      ],
    });

    resolveUpdate(
      1,
      serverCart(5, [
        { id: `${plainA.id}?cart=c2`, quantity: 2 },
        { id: `${lineB.id}?cart=c2`, quantity: 3 },
      ]),
    );
    await newerBatchUpdate;

    resolveUpdate(
      0,
      serverCart(5, [
        { id: `${plainA.id}?cart=c1`, quantity: 4 },
        { id: `${lineB.id}?cart=c1`, quantity: 1 },
      ]),
    );
    await olderAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([
      { id: plainA.id, quantity: 2 },
      { id: lineB.id, quantity: 3 },
    ]);
    expect(store.getState().data.totalQuantity).toBe(5);

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([
      { id: plainA.id, quantity: 2 },
      { id: lineB.id, quantity: 3 },
    ]);
    expect(store.getState().data.totalQuantity).toBe(5);
  });

  it("keeps a newer line quantity when an older overlapping single add matches a suffixed line late", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const lineB = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA, lineB], totalQuantity: 2 }));

    const olderAdd = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 3 }],
    });
    const newerBatchUpdate = mockUpdateCart({
      lines: [
        { id: plainA.id, quantity: 2 },
        { id: lineB.id, quantity: 3 },
      ],
    });

    resolveUpdate(
      1,
      serverCart(5, [
        { id: `${plainA.id}?cart=c2`, quantity: 2 },
        { id: `${lineB.id}?cart=c2`, quantity: 3 },
      ]),
    );
    await newerBatchUpdate;

    resolveUpdate(
      0,
      serverCart(5, [
        { id: `${plainA.id}?cart=c1`, quantity: 4 },
        { id: `${lineB.id}?cart=c1`, quantity: 1 },
      ]),
    );
    await olderAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([
      { id: plainA.id, quantity: 2 },
      { id: lineB.id, quantity: 3 },
    ]);
    expect(store.getState().data.totalQuantity).toBe(5);

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([
      { id: plainA.id, quantity: 2 },
      { id: lineB.id, quantity: 3 },
    ]);
    expect(store.getState().data.totalQuantity).toBe(5);
  });

  it("keeps a newer line quantity while still adding an untouched line from an older batch", async () => {
    const variantC = "gid://shopify/ProductVariant/789";
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const lineB = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const newLineC = {
      ...lineWithMerchandise("gid://shopify/CartLine/3", 1, variantC),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA, lineB], totalQuantity: 2 }));

    const olderAdd = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 3 },
        { merchandiseId: variantC, quantity: 1 },
      ],
    });
    const newerBatchUpdate = mockUpdateCart({
      lines: [
        { id: plainA.id, quantity: 2 },
        { id: lineB.id, quantity: 3 },
      ],
    });

    resolveUpdate(
      1,
      serverCart(5, [
        { id: `${plainA.id}?cart=c2`, quantity: 2 },
        { id: `${lineB.id}?cart=c2`, quantity: 3 },
      ]),
    );
    await newerBatchUpdate;

    resolveUpdate(
      0,
      serverResult({
        lines: [
          { ...plainA, id: `${plainA.id}?cart=c1`, quantity: 4 },
          { ...lineB, id: `${lineB.id}?cart=c1`, quantity: 1 },
          newLineC,
        ],
        totalQuantity: 6,
      }),
    );
    await olderAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([
      { id: newLineC.id, quantity: 1 },
      { id: plainA.id, quantity: 2 },
      { id: lineB.id, quantity: 3 },
    ]);
    expect(store.getState().data.totalQuantity).toBe(6);
  });

  it("preserves a pending quantity update when an earlier add settles first with a suffixed ID", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const olderAdd = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 3 }],
    });
    const newerUpdate = mockUpdateCart({
      lines: [{ id: plainA.id, quantity: 2 }],
    });

    resolveUpdate(0, serverCart(4, [{ id: `${plainA.id}?cart=c1`, quantity: 4 }]));
    await olderAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: plainA.id, quantity: 2 }]);
    expect(store.getState().data.totalQuantity).toBe(2);

    resolveUpdate(1, serverCart(2, [{ id: `${plainA.id}?cart=c2`, quantity: 2 }]));
    await newerUpdate;
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
  });

  it("does not let a rejected quantity change supersede a later-settling successful add", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const olderAdd = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
    });
    const newerRejectedUpdate = mockUpdateCart({
      lines: [{ id: plainA.id, quantity: 99 }],
    });

    resolveUpdate(1, {
      ...serverCart(1, [{ id: plainA.id, quantity: 1 }]),
      userErrors: [
        {
          code: "INVALID",
          field: ["lines", "0", "quantity"],
          message: "Exceeds available stock",
        },
      ],
    });
    await newerRejectedUpdate;

    resolveUpdate(0, serverCart(2, [{ id: plainA.id, quantity: 2 }]));
    await olderAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: plainA.id, quantity: 2 }]);
    expect(store.getState().data.totalQuantity).toBe(2);

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: plainA.id, quantity: 2 }]);
    expect(store.getState().data.totalQuantity).toBe(2);
  });

  it("projects indexed add errors onto the retained line ID when a pending quantity update owns it", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const olderAdd = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 3 }],
    });
    const newerUpdate = mockUpdateCart({
      lines: [{ id: plainA.id, quantity: 2 }],
    });

    resolveUpdate(0, {
      ...serverCart(1, [{ id: `${plainA.id}?cart=c1`, quantity: 1 }]),
      userErrors: [
        {
          code: "INVALID",
          field: ["lines", "0", "quantity"],
          message: "Maximum quantity reached",
        },
      ],
    });
    await olderAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: plainA.id, quantity: 2 }]);
    expect(store.getState().errors.lines.get(plainA.id)?.userErrors).toEqual([
      expect.objectContaining({ message: "Maximum quantity reached" }),
    ]);
    expect(store.getState().errors.lines.get(`${plainA.id}?cart=c1`)).toBeUndefined();

    resolveUpdate(1, serverCart(2, [{ id: `${plainA.id}?cart=c2`, quantity: 2 }]));
    await newerUpdate;
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
  });

  it("routes add warnings onto the retained line ID when a pending quantity update owns it", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const olderAdd = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 3 }],
    });
    const newerUpdate = mockUpdateCart({
      lines: [{ id: plainA.id, quantity: 2 }],
    });

    resolveUpdate(0, {
      ...serverCart(2, [{ id: `${plainA.id}?cart=c1`, quantity: 2 }]),
      warnings: [
        {
          code: "MERCHANDISE_NOT_ENOUGH_STOCK",
          target: `${plainA.id}?cart=c1`,
          message: "Only 2 available",
        },
      ],
    });
    await olderAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: plainA.id, quantity: 2 }]);
    expect(store.getState().errors.lines.get(plainA.id)?.warnings).toEqual([
      { code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 2 available" },
    ]);
    expect(store.getState().errors.lines.get(`${plainA.id}?cart=c1`)).toBeUndefined();
    expect(store.getState().errors.cart.warnings).toEqual([]);

    resolveUpdate(1, serverCart(2, [{ id: `${plainA.id}?cart=c2`, quantity: 2 }]));
    await newerUpdate;
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(store.getState().errors.lines.get(plainA.id)?.warnings).toEqual([
      { code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 2 available" },
    ]);

    const followUp = mockUpdateCart({
      lines: [{ id: plainA.id, quantity: 1 }],
    });
    expect(store.getState().errors.lines.get(plainA.id)).toBeUndefined();
    resolveUpdate(2, serverCart(1, [{ id: plainA.id, quantity: 1 }]));
    await followUp;
  });

  it("routes duplicate-add warnings onto the retained line ID when the server suffixes the line ID", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const duplicateAdd = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_123, quantity: 2 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(1, [{ id: `${plainA.id}?cart=c1`, quantity: 1 }]),
      warnings: [
        {
          code: "MERCHANDISE_NOT_ENOUGH_STOCK",
          target: `${plainA.id}?cart=c1`,
          message: "Only 1 available",
        },
      ],
    });
    await duplicateAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: plainA.id, quantity: 1 }]);
    expect(store.getState().errors.lines.get(plainA.id)?.warnings).toEqual([
      { code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 1 available" },
    ]);
    expect(store.getState().errors.lines.get(`${plainA.id}?cart=c1`)).toBeUndefined();

    const followUp = mockUpdateCart({
      lines: [{ id: plainA.id, quantity: 1 }],
    });
    expect(store.getState().errors.lines.get(plainA.id)).toBeUndefined();
    resolveUpdate(1, serverCart(1, [{ id: plainA.id, quantity: 1 }]));
    await followUp;
  });

  it("keeps duplicate-add stock warnings attached when revalidation adopts the suffixed server line ID", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const suffixedId = `${plainA.id}?cart=c1`;
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const duplicateAdd = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_123, quantity: 2 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(1, [{ id: suffixedId, quantity: 1 }]),
      warnings: [
        {
          code: "MERCHANDISE_NOT_ENOUGH_STOCK",
          target: suffixedId,
          message: "Only 1 available",
        },
      ],
    });
    await duplicateAdd;

    expect(store.getState().errors.lines.get(plainA.id)?.warnings).toEqual([
      { code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 1 available" },
    ]);

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.resolve({
      cart: makeCartState({
        lines: [{ ...plainA, id: suffixedId }],
        totalQuantity: 1,
      }),
    });
    await vi.waitFor(() =>
      expect(
        getCartLines(store.getState().data).map((line) => ({
          id: line.id,
          quantity: line.quantity,
        })),
      ).toEqual([{ id: suffixedId, quantity: 1 }]),
    );

    expect(store.getState().errors.lines.get(suffixedId)?.warnings).toEqual([
      { code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 1 available" },
    ]);
    expect(store.getState().errors.lines.get(plainA.id)).toBeUndefined();
    expect(store.getState().errors.cart.warnings).toEqual([]);

    const followUp = mockUpdateCart({
      lines: [{ id: suffixedId, quantity: 1 }],
    });
    expect(store.getState().errors.lines.get(suffixedId)).toBeUndefined();
    resolveUpdate(1, serverCart(1, [{ id: suffixedId, quantity: 1 }]));
    await followUp;
  });

  it("keeps and clears add warnings and indexed errors when revalidation adopts a new cart suffix", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const addSuffixedId = `${plainA.id}?cart=c1`;
    const refreshedId = `${plainA.id}?cart=c2`;
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const olderAdd = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 3 }],
    });
    const newerUpdate = mockUpdateCart({
      lines: [{ id: plainA.id, quantity: 2 }],
    });

    resolveUpdate(0, {
      ...serverCart(1, [{ id: addSuffixedId, quantity: 1 }]),
      userErrors: [
        {
          code: "INVALID",
          field: ["lines", "0", "quantity"],
          message: "Maximum quantity reached",
        },
      ],
      warnings: [
        {
          code: "MERCHANDISE_NOT_ENOUGH_STOCK",
          target: addSuffixedId,
          message: "Only 2 available",
        },
      ],
    });
    await olderAdd;

    expect(store.getState().errors.lines.get(plainA.id)).toEqual({
      userErrors: [expect.objectContaining({ message: "Maximum quantity reached" })],
      warnings: [{ code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 2 available" }],
    });

    resolveUpdate(1, serverCart(2, [{ id: refreshedId, quantity: 2 }]));
    await newerUpdate;
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({
      cart: makeCartState({
        lines: [{ ...plainA, id: refreshedId, quantity: 2 }],
        totalQuantity: 2,
      }),
    });
    await vi.waitFor(() =>
      expect(
        getCartLines(store.getState().data).map((line) => ({
          id: line.id,
          quantity: line.quantity,
        })),
      ).toEqual([{ id: refreshedId, quantity: 2 }]),
    );

    expect(store.getState().errors.lines.get(refreshedId)).toEqual({
      userErrors: [expect.objectContaining({ message: "Maximum quantity reached" })],
      warnings: [{ code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 2 available" }],
    });
    expect(store.getState().errors.lines.get(plainA.id)).toBeUndefined();
    expect(store.getState().errors.lines.get(addSuffixedId)).toBeUndefined();

    const followUp = mockUpdateCart({
      lines: [{ id: refreshedId, quantity: 1 }],
    });
    expect(store.getState().errors.lines.get(refreshedId)).toBeUndefined();
    resolveUpdate(2, serverCart(1, [{ id: refreshedId, quantity: 1 }]));
    await followUp;
  });

  it("keeps and clears add warnings and indexed errors when revalidation adopts a renamed server line ID", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const renamedId = "gid://shopify/CartLine/renamed";
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const olderAdd = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 3 }],
    });
    const newerUpdate = mockUpdateCart({
      lines: [{ id: plainA.id, quantity: 2 }],
    });

    resolveUpdate(0, {
      ...serverCart(1, [{ ...plainA, id: renamedId, quantity: 1 }]),
      userErrors: [
        {
          code: "INVALID",
          field: ["lines", "0", "quantity"],
          message: "Maximum quantity reached",
        },
      ],
      warnings: [
        {
          code: "MERCHANDISE_NOT_ENOUGH_STOCK",
          target: renamedId,
          message: "Only 2 available",
        },
      ],
    });
    await olderAdd;

    expect(store.getState().errors.lines.get(plainA.id)).toEqual({
      userErrors: [expect.objectContaining({ message: "Maximum quantity reached" })],
      warnings: [{ code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 2 available" }],
    });

    resolveUpdate(1, serverCart(2, [{ ...plainA, id: renamedId, quantity: 2 }]));
    await newerUpdate;
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({
      cart: makeCartState({
        lines: [{ ...plainA, id: renamedId, quantity: 2 }],
        totalQuantity: 2,
      }),
    });
    await vi.waitFor(() =>
      expect(
        getCartLines(store.getState().data).map((line) => ({
          id: line.id,
          quantity: line.quantity,
        })),
      ).toEqual([{ id: renamedId, quantity: 2 }]),
    );

    expect(store.getState().errors.lines.get(renamedId)).toEqual({
      userErrors: [expect.objectContaining({ message: "Maximum quantity reached" })],
      warnings: [{ code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 2 available" }],
    });
    expect(store.getState().errors.lines.get(plainA.id)).toBeUndefined();

    const followUp = mockUpdateCart({
      lines: [{ id: renamedId, quantity: 1 }],
    });
    expect(store.getState().errors.lines.get(renamedId)).toBeUndefined();
    resolveUpdate(2, serverCart(1, [{ ...plainA, id: renamedId, quantity: 1 }]));
    await followUp;
  });

  it("routes late superseded add warnings onto the retained line ID", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const olderAdd = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 3 }],
    });
    const newerUpdate = mockUpdateCart({
      lines: [{ id: plainA.id, quantity: 2 }],
    });

    resolveUpdate(1, serverCart(2, [{ id: plainA.id, quantity: 2 }]));
    await newerUpdate;

    resolveUpdate(0, {
      ...serverCart(2, [{ id: `${plainA.id}?cart=c1`, quantity: 2 }]),
      warnings: [
        {
          code: "MERCHANDISE_NOT_ENOUGH_STOCK",
          target: `${plainA.id}?cart=c1`,
          message: "Only 2 available",
        },
      ],
    });
    await olderAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: plainA.id, quantity: 2 }]);
    expect(store.getState().errors.lines.get(plainA.id)?.warnings).toEqual([
      { code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 2 available" },
    ]);
    expect(store.getState().errors.lines.get(`${plainA.id}?cart=c1`)).toBeUndefined();
  });

  it("keeps add warnings on the adopted suffixed line ID when no pending update retains the old ID", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const add = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 3 }],
    });

    resolveUpdate(0, {
      ...serverCart(2, [{ id: `${plainA.id}?cart=c1`, quantity: 2 }]),
      warnings: [
        {
          code: "MERCHANDISE_NOT_ENOUGH_STOCK",
          target: `${plainA.id}?cart=c1`,
          message: "Only 2 available",
        },
      ],
    });
    await add;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: `${plainA.id}?cart=c1`, quantity: 2 }]);
    expect(store.getState().errors.lines.get(`${plainA.id}?cart=c1`)?.warnings).toEqual([
      { code: "MERCHANDISE_NOT_ENOUGH_STOCK", message: "Only 2 available" },
    ]);
    expect(store.getState().errors.lines.get(plainA.id)).toBeUndefined();
  });

  it("does not let an overlapping single-line update with a suffixed ID supersede a delayed add", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const olderAdd = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
    });
    const newerUpdate = mockUpdateCart({
      lines: [{ id: plainA.id, quantity: 2 }],
    });

    resolveUpdate(1, serverCart(2, [{ id: `${plainA.id}?cart=c2`, quantity: 2 }]));
    await newerUpdate;

    resolveUpdate(0, serverCart(2, [{ id: `${plainA.id}?cart=c1`, quantity: 2 }]));
    await olderAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: `${plainA.id}?cart=c1`, quantity: 2 }]);
    expect(store.getState().data.totalQuantity).toBe(2);

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: `${plainA.id}?cart=c1`, quantity: 2 }]);
    expect(store.getState().data.totalQuantity).toBe(2);
  });

  it("applies confirmed duplicate plain add quantities while an unrelated cart note save is in flight", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const updatedPlainA = { ...plainA, quantity: 4 };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA], totalQuantity: 1 }));

    const noteSave = mockUpdateCart({ note: "Leave at door" });
    const duplicateAdd = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_123, quantity: 2 },
      ],
    });

    resolveUpdate(1, serverResult({ lines: [updatedPlainA], totalQuantity: 4 }));
    await duplicateAdd;

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: plainA.id, quantity: 4 }]);
    expect(store.getState().data.totalQuantity).toBe(4);
    expect(store.getState().data.note).toBe("Leave at door");

    resolveUpdate(
      0,
      serverResult({ note: "Leave at door", lines: [updatedPlainA], totalQuantity: 4 }),
    );
    await noteSave;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([{ id: plainA.id, quantity: 4 }]);
    expect(store.getState().data.totalQuantity).toBe(4);
    expect(store.getState().data.note).toBe("Leave at door");
  });

  it("applies confirmed duplicate plain add quantities while updating a different line's quantity", async () => {
    const plainA = {
      ...lineWithMerchandise("gid://shopify/CartLine/1", 1, VARIANT_123),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const lineB = {
      ...lineWithMerchandise("gid://shopify/CartLine/2", 1, VARIANT_456),
      attributes: [],
      sellingPlanAllocation: null,
    };
    const updatedPlainA = { ...plainA, quantity: 4 };
    const updatedLineB = { ...lineB, quantity: 3 };
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [plainA, lineB], totalQuantity: 2 }));

    const updateB = mockUpdateCart({
      lines: [{ id: lineB.id, quantity: 3 }],
    });
    const duplicateAdd = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_123, quantity: 2 },
      ],
    });

    resolveUpdate(1, serverResult({ lines: [updatedPlainA, lineB], totalQuantity: 5 }));
    await duplicateAdd;

    resolveUpdate(0, serverResult({ lines: [updatedPlainA, updatedLineB], totalQuantity: 7 }));
    await updateB;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(store.getState().errors.network).not.toBeNull());

    expect(
      getCartLines(store.getState().data).map((line) => ({ id: line.id, quantity: line.quantity })),
    ).toEqual([
      { id: plainA.id, quantity: 4 },
      { id: lineB.id, quantity: 3 },
    ]);
    expect(store.getState().data.totalQuantity).toBe(7);
  });

  it("revalidates a sparse batch rather than duplicating a renamed attributed line", async () => {
    const gift = {
      ...lineWithMerchandise("gift", 1, VARIANT_123),
      attributes: [{ key: "Gift", value: "Yes" }],
      sellingPlanAllocation: null,
    };
    const other = lineWithMerchandise("other", 1, VARIANT_456);
    const refreshed = [
      { ...gift, id: "renamed", quantity: 2 },
      { ...other, quantity: 2 },
    ];
    const refresh = createDeferred<{ cart: CartData }>();
    mockGetCart.mockReturnValue(refresh.promise);
    store.hydrate(makeCartState({ lines: [gift, other], totalQuantity: 2 }));

    const promise = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_456, quantity: 1 },
      ],
    });
    resolveUpdate(
      0,
      serverCart(4, [
        { id: "renamed", quantity: 2 },
        { id: "other", quantity: 2 },
      ]),
    );
    await promise;

    expect(getCartLines(store.getState().data).map((line) => line.id)).toEqual(["gift", "other"]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    refresh.resolve({ cart: makeCartState({ lines: refreshed, totalQuantity: 4 }) });
    await vi.waitFor(() => expect(getCartLines(store.getState().data)).toEqual(refreshed));
  });

  it("keeps a rejected add cart-wide when a sparse response only changes the existing gift line's ID suffix", async () => {
    const gift = {
      ...lineWithMerchandise("gift", 1, VARIANT_123),
      attributes: [{ key: "Gift", value: "Yes" }],
      sellingPlanAllocation: null,
    };
    const returned = { ...gift, id: "gift?cart=123" };
    mockGetCart.mockResolvedValue({ cart: makeCartState({ lines: [returned], totalQuantity: 1 }) });
    store.hydrate(makeCartState({ lines: [gift], totalQuantity: 1 }));
    const promise = mockUpdateCart({ lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] });
    const error = maximumExceeded(0);
    resolveUpdate(0, {
      ...serverCart(1, [{ id: returned.id, quantity: 1 }]),
      userErrors: [error],
    });
    await promise;

    expect(store.getState().errors.cart.userErrors).toEqual([error]);
    expect(store.getState().errors.lines.size).toBe(0);
    await vi.waitFor(() => expect(getCartLines(store.getState().data)).toEqual([returned]));
  });

  it.each(["complete", "sparse"])(
    "keeps an error cart-wide when a %s response increments an unclaimed attributed line beside a plain line",
    async (response) => {
      const attributes = [{ key: "Gift", value: "Yes" }];
      const plainId = "gid://shopify/CartLine/plain";
      const attributedId = "gid://shopify/CartLine/attributed";
      const secondId = "gid://shopify/CartLine/second";
      const plain = {
        ...lineWithMerchandise(plainId, 3, VARIANT_123),
        attributes: [],
        sellingPlanAllocation: null,
      };
      const attributed = {
        ...lineWithMerchandise(attributedId, 1, VARIANT_123),
        attributes,
        sellingPlanAllocation: null,
      };
      const updatedAttributed = { ...attributed, quantity: 2 };
      const second = {
        ...lineWithMerchandise(secondId, 1, VARIANT_456),
        attributes: [],
        sellingPlanAllocation: null,
      };
      const authoritativeCart = makeCartState({
        lines: [plain, updatedAttributed, second],
        totalQuantity: 6,
      });
      mockGetCart.mockResolvedValue({ cart: authoritativeCart });
      store.hydrate(makeCartState({ lines: [plain, attributed], totalQuantity: 4 }));

      const promise = mockUpdateCart(
        {
          lines: [
            { merchandiseId: VARIANT_123, quantity: 5, attributes },
            { merchandiseId: VARIANT_456, quantity: 1 },
          ],
        },
        {
          event: {
            lines: [
              { merchandiseId: VARIANT_123, quantity: 5 },
              { merchandiseId: VARIANT_456, quantity: 1 },
            ],
          },
        },
      );
      resolveUpdate(0, {
        cart:
          response === "complete"
            ? authoritativeCart
            : makeCartState({
                lines: [plain, makeLine({ id: attributedId, quantity: 2 }), second],
                totalQuantity: 6,
              }),
        userErrors: [{ code: "INVALID", message: "Limited stock", field: ["lines", "0"] }],
      });
      await promise;

      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(getCartLines(store.getState().data)).toEqual([plain, updatedAttributed, second]),
      );
      expect(store.getState().errors.lines.has(plainId)).toBe(false);
      expect(store.getState().errors.lines.has(attributedId)).toBe(false);
      expect(store.getState().errors.cart.userErrors).toEqual([
        { code: "INVALID", message: "Limited stock", field: ["lines", "0"] },
      ]);
    },
  );

  it("keeps empty attributes equivalent to omitted attributes for optimistic additions", async () => {
    const existing = lineWithMerchandise("existing", 3, VARIANT_123);
    const other = lineWithMerchandise("other", 1, VARIANT_456);
    store.hydrate(makeCartState({ lines: [existing, other], totalQuantity: 4 }));
    const promise = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 2, attributes: [] }],
    });
    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);
    expect(store.getState().data.totalQuantity).toBe(6);
    expect(store.getState().pending.lines).toContain("existing");
    resolveUpdate(
      0,
      serverResult({ lines: [{ ...existing, quantity: 5 }, other], totalQuantity: 6 }),
    );
    await promise;
    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("does not revalidate a rejected addition when the response has no new lines", async () => {
    const lines = [
      lineWithMerchandise("existing", 1, VARIANT_456),
      makeLine({ id: "other", quantity: 1 }),
    ];
    store.hydrate(makeCartState({ lines, totalQuantity: 2 }));
    const promise = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1, attributes: [{ key: "Gift", value: "Yes" }] },
      ],
    });
    resolveUpdate(0, {
      ...serverResult({ lines, totalQuantity: 2 }),
      userErrors: [{ code: "INVALID", message: "Unavailable", field: ["lines", "0"] }],
    });
    await promise;
    await nextTick();
    expect(getCartLines(store.getState().data)).toEqual(lines);
    expect(store.getState().data.totalQuantity).toBe(2);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it.each(["existing", "new"])(
    "still infers a single response line without merchandise under an %s ID",
    async (responseId) => {
      const existing = responseId === "existing" ? [makeLine({ id: "existing", quantity: 3 })] : [];
      store.hydrate(makeCartState({ lines: existing, totalQuantity: existing.length ? 3 : 0 }));
      const promise = mockUpdateCart({
        lines: [
          { merchandiseId: VARIANT_123, quantity: 2, attributes: [{ key: "Gift", value: "Yes" }] },
        ],
      });
      const returned = makeLine({ id: responseId, quantity: existing.length ? 5 : 2 });
      resolveUpdate(0, serverResult({ lines: [returned], totalQuantity: returned.quantity }));
      await promise;
      expect(getCartLines(store.getState().data)).toEqual([returned]);
      expect(mockGetCart).not.toHaveBeenCalled();
    },
  );

  it("does not assign a rejected addition to a single response line with different merchandise", async () => {
    const existing = lineWithMerchandise("existing", 3, VARIANT_456);
    store.hydrate(makeCartState({ lines: [existing], totalQuantity: 3 }));
    const promise = mockUpdateCart({ lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] });
    resolveUpdate(0, {
      ...serverResult({ lines: [existing], totalQuantity: 3 }),
      userErrors: [{ code: "INVALID", message: "Unavailable", field: ["lines", "0"] }],
    });
    await promise;
    expect(getCartLines(store.getState().data)).toEqual([existing]);
    expect(store.getState().errors.lines.has("existing")).toBe(false);
    expect(store.getState().errors.cart.userErrors).toEqual([
      { code: "INVALID", message: "Unavailable", field: ["lines", "0"] },
    ]);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it.each(["gid://shopify/CartLine/1", "gid://shopify/CartLine/1?cart=123"])(
    "does not assign a rejected attributed addition to a single existing plain line of the same merchandise under %s",
    async (returnedId) => {
      const existing = {
        ...lineWithMerchandise("gid://shopify/CartLine/1", 3, VARIANT_123),
        attributes: [],
        sellingPlanAllocation: null,
      };
      const returnedExisting = {
        ...lineWithMerchandise(returnedId, 3, VARIANT_123),
        attributes: [],
        sellingPlanAllocation: null,
      };
      const authoritativeCart = makeCartState({ lines: [returnedExisting], totalQuantity: 3 });
      mockGetCart.mockResolvedValue({ cart: authoritativeCart });
      store.hydrate(makeCartState({ lines: [existing], totalQuantity: 3 }));
      const promise = mockUpdateCart({
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1, attributes: [{ key: "Gift", value: "Yes" }] },
        ],
      });
      resolveUpdate(0, {
        cart: authoritativeCart,
        userErrors: [{ code: "INVALID", message: "Unavailable", field: ["lines", "0"] }],
      });
      await promise;
      if (returnedId === existing.id) {
        await nextTick();
        expect(mockGetCart).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
      }
      expect(getCartLines(store.getState().data)).toEqual([returnedExisting]);
      expect(store.getState().errors.lines.has("gid://shopify/CartLine/1")).toBe(false);
      expect(store.getState().errors.lines.has(returnedId)).toBe(false);
      expect(store.getState().errors.cart.userErrors).toEqual([
        { code: "INVALID", message: "Unavailable", field: ["lines", "0"] },
      ]);
    },
  );

  it("matching merchandiseId: optimistically increments quantity and marks pending", async () => {
    store.hydrate(
      makeCartState({
        lines: [lineWithMerchandise("line-1", 3, VARIANT_123)],
        totalQuantity: 3,
      }),
    );

    const externalPromise = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 2 }],
    });

    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);
    expect(store.getState().pending.lines).toContain("line-1");
    expect(store.getState().data.totalQuantity).toBe(5);

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 5,
        cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 5,
            cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);
    expect(store.getState().pending.lines).not.toContain("line-1");
  });

  it("unknown merchandiseId without detail.products: totalQuantity bump only", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const externalPromise = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_456, quantity: 1 }],
    });

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(store.getState().data.totalQuantity).toBe(4);
    expect(store.getState().pending.lines).toEqual(new Set());

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 4,
        lines: [
          {
            id: "line-1",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
          {
            id: "line-new",
            quantity: 1,
            cost: { totalAmount: { amount: "10", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(2);
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-new")).toBeDefined();
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("accepts an authoritative total when an added line is outside the loaded connection", async () => {
    const loadedQuantity = 250;
    const unloadedQuantity = 1;
    const addedQuantity = 1;
    const initialTotalQuantity = loadedQuantity + unloadedQuantity;
    const updatedTotalQuantity = initialTotalQuantity + addedQuantity;
    const loadedLine = makeLine({ id: "line-loaded", quantity: loadedQuantity });
    store.hydrate(
      makeCartState({
        lines: [loadedLine],
        totalQuantity: initialTotalQuantity,
      }),
    );

    const externalPromise = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_456, quantity: addedQuantity }],
    });
    resolveUpdate(
      0,
      serverResult({
        totalQuantity: updatedTotalQuantity,
        lines: [loadedLine],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data)).toEqual([loadedLine]);
    expect(store.getState().data.totalQuantity).toBe(updatedTotalQuantity);
    expect(mockGetCart).not.toHaveBeenCalled();
  });

  it("unknown merchandiseId with detail.products: creates optimistic line with merchandise", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const optimisticId = `optimistic:${VARIANT_456}`;

    const externalPromise = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_456, quantity: 1 }] },
      withProducts(
        productDetail(VARIANT_456, {
          product: { title: "T-Shirt", handle: "t-shirt" },
          selectedOptions: [{ name: "Size", value: "Small" }],
          price: { amount: "10", currencyCode: "USD" },
        }),
      ),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(2);
    const optimisticLine = getCartLines(store.getState().data).find((l) => l.id === optimisticId);
    assert(optimisticLine, "expected optimistic line to exist");
    expect(optimisticLine.quantity).toBe(1);
    expect(optimisticLine.merchandise?.product.title).toBe("T-Shirt");
    expect(optimisticLine.merchandise?.product.handle).toBe("t-shirt");
    expect(optimisticLine.merchandise?.selectedOptions).toEqual([{ name: "Size", value: "Small" }]);
    expect(optimisticLine.cost.totalAmount.amount).toBe("10");
    expect(store.getState().pending.lines).toContain(optimisticId);
    expect(store.getState().data.totalQuantity).toBe(4);

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 4,
        lines: [
          {
            id: "line-1",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
          {
            id: "line-new",
            quantity: 1,
            cost: { totalAmount: { amount: "10", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(2);
    expect(getCartLines(store.getState().data).every((l) => !l.id.startsWith("optimistic:"))).toBe(
      true,
    );
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-new")).toBeDefined();
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("mixed matched and new: optimistic for matched, placeholder for new", async () => {
    store.hydrate(
      makeCartState({
        lines: [lineWithMerchandise("line-1", 2, VARIANT_123)],
        totalQuantity: 2,
      }),
    );

    const optimisticId = `optimistic:${VARIANT_456}`;

    const externalPromise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 3 },
          { merchandiseId: VARIANT_456, quantity: 1 },
        ],
      },
      withProducts(productDetail(VARIANT_456)),
    );

    const optimisticLines = getCartLines(store.getState().data);
    expect(optimisticLines.map((line) => line.id)).toEqual([optimisticId, "line-1"]);
    expect(optimisticLines[1].quantity).toBe(5);
    expect(store.getState().data.totalQuantity).toBe(6);
    expect(store.getState().pending.lines).toContain("line-1");
    expect(store.getState().pending.lines).toContain(optimisticId);

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 6,
        cost: { totalAmount: { amount: "60", currencyCode: "USD" } },
        lines: [
          {
            id: "line-1",
            quantity: 5,
            cost: { totalAmount: { amount: "50", currencyCode: "USD" } },
          },
          {
            id: "line-2",
            quantity: 1,
            cost: { totalAmount: { amount: "10", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(2);
    expect(getCartLines(store.getState().data).every((l) => !l.id.startsWith("optimistic:"))).toBe(
      true,
    );
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("reject: rolls back matched lines to baseline and removes optimistic lines", async () => {
    store.hydrate(
      makeCartState({
        lines: [lineWithMerchandise("line-1", 3, VARIANT_123)],
        totalQuantity: 3,
      }),
    );

    const optimisticId = `optimistic:${VARIANT_456}`;

    const externalPromise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 2 },
          { merchandiseId: VARIANT_456, quantity: 1 },
        ],
      },
      withProducts(productDetail(VARIANT_456)),
    );

    expect(getCartLines(store.getState().data).find((l) => l.id === "line-1")?.quantity).toBe(5);
    expect(getCartLines(store.getState().data).find((l) => l.id === optimisticId)).toBeDefined();
    expect(store.getState().data.totalQuantity).toBe(6);

    rejectUpdate(0, new Error("Server error"));
    await externalPromise.catch(() => {});

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe("line-1");
    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
    expect(getCartLines(store.getState().data).every((l) => !l.id.startsWith("optimistic:"))).toBe(
      true,
    );
    expect(store.getState().data.totalQuantity).toBe(3);
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("add during pending kit mutation preserves kit optimistic state on resolve", async () => {
    store.hydrate(
      makeCartState({
        lines: [
          lineWithMerchandise("line-a", 3, VARIANT_123),
          makeLine({ id: "line-b", quantity: 2 }),
        ],
        totalQuantity: 5,
      }),
    );

    const submitEvent = submitForm({ lineId: "line-b" }, "intent", "increase");
    store.handleFormSubmit(submitEvent);
    await nextTick();
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-b")?.quantity).toBe(3);

    const externalPromise = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
    });
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-a")?.quantity).toBe(4);

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 6,
        lines: [
          {
            id: "line-a",
            quantity: 4,
            cost: { totalAmount: { amount: "40", currencyCode: "USD" } },
          },
          {
            id: "line-b",
            quantity: 2,
            cost: { totalAmount: { amount: "20", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data).find((l) => l.id === "line-a")?.quantity).toBe(4);
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-b")?.quantity).toBe(3);
    expect(store.getState().pending.lines).toContain("line-b");
    expect(store.getState().pending.lines).not.toContain("line-a");
  });

  it("empty cart: optimistic placeholder line appears immediately on add", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const optimisticId = `optimistic:${VARIANT_123}`;

    const externalPromise = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "25", currencyCode: "USD" } })),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    const optimisticLine = getCartLines(store.getState().data)[0];
    expect(optimisticLine.id).toBe(optimisticId);
    expect(optimisticLine.merchandise?.product.title).toBe("T-Shirt");
    expect(optimisticLine.merchandise?.title).toBe("Small");
    expect(optimisticLine.quantity).toBe(1);
    expect(optimisticLine.cost.totalAmount.amount).toBe("25");
    expect(store.getState().pending.lines).toContain(optimisticId);
    expect(store.getState().data.totalQuantity).toBe(1);

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 1,
        lines: [
          {
            id: "line-real",
            quantity: 1,
            cost: { totalAmount: { amount: "25", currencyCode: "USD" } },
            merchandise: {
              id: VARIANT_123,
              title: "Small",
              product: { title: "T-Shirt" },
            },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe("line-real");
    expect(getCartLines(store.getState().data).every((l) => !l.id.startsWith("optimistic:"))).toBe(
      true,
    );
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("empty cart add: optimistic line removed on reject", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const externalPromise = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123)),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(store.getState().data.totalQuantity).toBe(1);

    rejectUpdate(0, new Error("Server error"));
    await externalPromise.catch(() => {});

    expect(getCartLines(store.getState().data)).toHaveLength(0);
    expect(store.getState().data.totalQuantity).toBe(0);
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("optimistic line preserved during concurrent discount resolve", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const optimisticId = `optimistic:${VARIANT_123}`;

    const addPromise = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123)),
    );
    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe(optimisticId);

    const discountPromise = mockUpdateCart({ discountCodes: ["SAVE10"] });

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 0,
        lines: [],
        discountCodes: [{ code: "SAVE10", applicable: true }],
      }),
    );
    await discountPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe(optimisticId);

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 1,
        lines: [
          {
            id: "line-real",
            quantity: 1,
            cost: { totalAmount: { amount: "25", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await addPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe("line-real");
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("optimistic line preserved during concurrent note update resolve", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const optimisticId = `optimistic:${VARIANT_123}`;

    const addPromise = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123)),
    );
    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe(optimisticId);

    const notePromise = mockUpdateCart({ note: "Gift wrapping please" });

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 1,
        lines: [
          {
            id: "line-real",
            quantity: 1,
            cost: { totalAmount: { amount: "25", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await notePromise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe(optimisticId);

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 1,
        lines: [
          {
            id: "line-real",
            quantity: 1,
            cost: { totalAmount: { amount: "25", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await addPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe("line-real");
    expect(store.getState().data.totalQuantity).toBe(1);
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("optimistic line preserved during concurrent line update resolve", async () => {
    const existingLine = lineWithMerchandise("line-existing", 2, VARIANT_123);
    store.hydrate(makeCartState({ lines: [existingLine], totalQuantity: 2 }));

    const optimisticId = `optimistic:${VARIANT_456}`;

    const addPromise = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_456, quantity: 1 }] },
      withProducts(productDetail(VARIANT_456)),
    );
    expect(getCartLines(store.getState().data)).toHaveLength(2);
    expect(getCartLines(store.getState().data).find((l) => l.id === optimisticId)).toBeDefined();

    const updateEvent = submitForm({ lineId: "line-existing" }, "intent", "increase");
    store.handleFormSubmit(updateEvent);
    await nextTick();
    expect(
      getCartLines(store.getState().data).find((l) => l.id === "line-existing")?.quantity,
    ).toBe(3);

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 3,
        lines: [
          {
            id: "line-existing",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await vi.waitFor(() => {
      expect(store.getState().pending.lines).not.toContain("line-existing");
    });

    expect(getCartLines(store.getState().data).find((l) => l.id === optimisticId)).toBeDefined();

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 4,
        lines: [
          {
            id: "line-existing",
            quantity: 3,
            cost: { totalAmount: { amount: "30", currencyCode: "USD" } },
          },
          {
            id: "line-new",
            quantity: 1,
            cost: { totalAmount: { amount: "10", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await addPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(2);
    expect(getCartLines(store.getState().data).every((l) => !l.id.startsWith("optimistic:"))).toBe(
      true,
    );
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("rapid same-variant adds merge into existing optimistic line", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const optimisticId = `optimistic:${VARIANT_123}`;

    mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123)),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].quantity).toBe(1);

    const secondAddPromise = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 2 }] },
      withProducts(productDetail(VARIANT_123)),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe(optimisticId);
    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
    expect(store.getState().data.totalQuantity).toBe(3);

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 3,
        lines: [
          {
            id: "line-real",
            quantity: 3,
            cost: { totalAmount: { amount: "75", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await secondAddPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe("line-real");
    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
  });

  it("no detail.products: falls back to totalQuantity bump only", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const externalPromise = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
    });

    expect(getCartLines(store.getState().data)).toHaveLength(0);
    expect(store.getState().data.totalQuantity).toBe(1);
    expect(store.getState().pending.lines).toEqual(new Set());

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 1,
        lines: [
          {
            id: "line-real",
            quantity: 1,
            cost: { totalAmount: { amount: "25", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe("line-real");
  });

  it("detail.products with no matching id: no optimistic line", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const unrelatedVariant = "gid://shopify/ProductVariant/999";

    const externalPromise = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(unrelatedVariant)),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(0);
    expect(store.getState().data.totalQuantity).toBe(1);

    resolveUpdate(
      0,
      serverResult({
        totalQuantity: 1,
        lines: [
          {
            id: "line-real",
            quantity: 1,
            cost: { totalAmount: { amount: "25", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await externalPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe("line-real");
  });

  it("detail.products with price: optimistic line has cost from price", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "49.99", currencyCode: "CAD" } })),
    );

    const line = getCartLines(store.getState().data)[0];
    expect(line.cost.totalAmount).toEqual({ amount: "49.99", currencyCode: "CAD" });
  });

  it("detail.products without price: optimistic line has zero cost", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123)),
    );

    const line = getCartLines(store.getState().data)[0];
    expect(line.cost.totalAmount).toEqual({ amount: "0", currencyCode: "" });
  });

  it("detail.products passes merchandise fields as-is", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(
        productDetail(VARIANT_123, {
          image: { url: "https://cdn.example.com/img.jpg", altText: "A shirt" },
          customField: "preserved",
        }),
      ),
    );

    const merchandise = getCartLines(store.getState().data)[0].merchandise as any;
    expect(merchandise.id).toBe(VARIANT_123);
    expect(merchandise.title).toBe("Small");
    expect(merchandise.product.title).toBe("T-Shirt");
    expect(merchandise.image).toEqual({
      url: "https://cdn.example.com/img.jpg",
      altText: "A shirt",
    });
    expect(merchandise.customField).toBe("preserved");
  });

  it("add reject skips rollback for matched line when kit mutation superseded it", async () => {
    store.hydrate(
      makeCartState({
        lines: [lineWithMerchandise("line-1", 3, VARIANT_123)],
        totalQuantity: 3,
      }),
    );

    const externalPromise = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 2 }],
    });
    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);

    const submitEvent = submitForm({ lineId: "line-1" }, "intent", "increase");
    store.handleFormSubmit(submitEvent);
    await nextTick();
    expect(getCartLines(store.getState().data)[0].quantity).toBe(6);

    rejectUpdate(0, new Error("Server error"));
    await externalPromise.catch(() => {});

    expect(getCartLines(store.getState().data)[0].quantity).toBe(6);
    expect(store.getState().pending.lines).toContain("line-1");
  });
});

// ---------------------------------------------------------------------------
// Add-to-cart concurrency — tests verifying that rapid adds for the same
// merchandiseId supersede each other and don't cause state flickering.
// ---------------------------------------------------------------------------

describe("add-to-cart concurrency", () => {
  const VARIANT_123 = "gid://shopify/ProductVariant/123";
  const VARIANT_456 = "gid://shopify/ProductVariant/456";

  it("concurrent first-cart adds preserve submission order and created identity", async () => {
    store.reset();
    const cartId = "gid://shopify/Cart/created-concurrently";
    const lineQuantity = 1;
    const concurrentAddCount = 3;
    const authoritativeCart = makeCartState({
      id: cartId,
      lines: [lineWithMerchandise("line-a", lineQuantity * concurrentAddCount, VARIANT_123)],
      totalQuantity: lineQuantity * concurrentAddCount,
    });
    mockGetCart.mockResolvedValue({ cart: authoritativeCart });

    const addA = store.handleFormSubmit(
      submitForm({ merchandiseId: VARIANT_123, quantity: String(lineQuantity) }, "intent", "add"),
      { products: [productDetail(VARIANT_123)] },
    );
    const addB = store.handleFormSubmit(
      submitForm({ merchandiseId: VARIANT_123, quantity: String(lineQuantity) }, "intent", "add"),
      { products: [productDetail(VARIANT_123)] },
    );
    const addC = store.handleFormSubmit(
      submitForm({ merchandiseId: VARIANT_123, quantity: String(lineQuantity) }, "intent", "add"),
      { products: [productDetail(VARIANT_123)] },
    );
    await nextTick();
    expect(mockUpdateCart).toHaveBeenCalledTimes(1);
    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].quantity).toBe(lineQuantity * concurrentAddCount);

    resolveUpdate(
      0,
      serverResult({
        id: cartId,
        totalQuantity: lineQuantity,
        lines: [{ id: "line-a", quantity: lineQuantity }],
      }),
    );
    await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(concurrentAddCount));
    expect(mockUpdateCart.mock.calls[1][0]).toEqual({
      cartId,
      lines: [{ merchandiseId: VARIANT_123, quantity: lineQuantity }],
    });
    expect(mockUpdateCart.mock.calls[2][0]).toEqual({
      cartId,
      lines: [{ merchandiseId: VARIANT_123, quantity: lineQuantity }],
    });
    resolveUpdate(
      2,
      serverResult({
        id: cartId,
        totalQuantity: lineQuantity * concurrentAddCount,
        lines: [{ id: "line-a", quantity: lineQuantity * concurrentAddCount }],
      }),
    );
    await nextTick();
    expect(mockGetCart).not.toHaveBeenCalled();
    resolveUpdate(
      1,
      serverResult({
        id: cartId,
        totalQuantity: lineQuantity * 2,
        lines: [{ id: "line-a", quantity: lineQuantity * 2 }],
      }),
    );
    await Promise.all([addA, addB, addC]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(store.getState().data.id).toBe(cartId));
    await vi.waitFor(() =>
      expect(getCartLines(store.getState().data)[0].quantity).toBe(
        lineQuantity * concurrentAddCount,
      ),
    );

    expect(store.getState().data.totalQuantity).toBe(authoritativeCart.totalQuantity);
  });

  it("rapid same-variant adds: stale success responses are ignored", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );
    mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );
    const p3 = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);

    // Stale response from first add must NOT regress the optimistic quantity
    resolveUpdate(0, serverCart(1, [{ id: "line-real", quantity: 1 }]));
    await vi.waitFor(() => {});
    expect(getCartLines(store.getState().data)[0].quantity).not.toBe(1);

    resolveUpdate(1, serverCart(2, [{ id: "line-real", quantity: 2 }]));
    await vi.waitFor(() => {});
    expect(getCartLines(store.getState().data)[0].quantity).not.toBe(2);

    resolveUpdate(2, serverCart(3, [{ id: "line-real", quantity: 3 }]));
    await p3;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("rapid same-variant adds: correct regardless of resolution order", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );
    mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );
    const p3 = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );

    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);

    resolveUpdate(2, serverCart(3, [{ id: "line-real", quantity: 3 }]));
    resolveUpdate(0, serverCart(1, [{ id: "line-real", quantity: 1 }]));
    resolveUpdate(1, serverCart(2, [{ id: "line-real", quantity: 2 }]));
    await p3;

    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("rejected relative add rolls back only its own optimistic payload", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const optimisticId = `optimistic:${VARIANT_123}`;

    const p1 = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );

    expect(getCartLines(store.getState().data)[0].id).toBe(optimisticId);
    expect(getCartLines(store.getState().data)[0].quantity).toBe(1);

    const p2 = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );

    expect(getCartLines(store.getState().data)[0].quantity).toBe(2);

    rejectUpdate(0, new Error("Server error"));
    await p1.catch(() => {});

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].quantity).toBe(1);

    resolveUpdate(1, serverCart(2, [{ id: "line-real", quantity: 2 }]));
    await p2;

    expect(getCartLines(store.getState().data)[0].id).toBe("line-real");
    expect(getCartLines(store.getState().data)[0].quantity).toBe(2);
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("non-superseded add rejection still rolls back", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const p1 = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(store.getState().data.totalQuantity).toBe(1);

    rejectUpdate(0, new Error("Server error"));
    await p1.catch(() => {});

    expect(getCartLines(store.getState().data)).toHaveLength(0);
    expect(store.getState().data.totalQuantity).toBe(0);
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("non-superseded add rejection without detail.products rolls back the quantity bump", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const p1 = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_456, quantity: 2 }],
    });

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(store.getState().data.totalQuantity).toBe(5);

    rejectUpdate(0, new Error("Server error"));
    await p1.catch(() => {});

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(store.getState().data.totalQuantity).toBe(3);
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("multi-variant add: partial supersession rolls back only non-superseded", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const p1 = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1 },
          { merchandiseId: VARIANT_456, quantity: 1 },
        ],
      },
      withProducts(
        productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } }),
        productDetail(VARIANT_456, { price: { amount: "20", currencyCode: "USD" } }),
      ),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(2);

    const p2 = mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );

    expect(
      getCartLines(store.getState().data).find((l) => l.id === `optimistic:${VARIANT_123}`)
        ?.quantity,
    ).toBe(2);

    rejectUpdate(0, new Error("Server error"));
    await p1.catch(() => {});

    expect(
      getCartLines(store.getState().data).find((l) => l.id === `optimistic:${VARIANT_123}`),
    ).toBeDefined();
    expect(
      getCartLines(store.getState().data).find((l) => l.id === `optimistic:${VARIANT_456}`),
    ).toBeUndefined();

    resolveUpdate(1, serverCart(2, [{ id: "line-real", quantity: 2 }]));
    await p2;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].quantity).toBe(2);
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("reset aborts in-flight merchandise adds", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ cart: null }), { status: 200 })),
    );
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] },
      withProducts(productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } })),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(1);

    store.reset();

    resolveUpdate(0, serverCart(1, [{ id: "line-real", quantity: 1 }]));
    await vi.waitFor(() => {
      const state = store.getState();
      expect(getCartLines(state.data)).toEqual([]);
      expect(state).toEqual(
        expect.objectContaining({
          data: expect.objectContaining({ totalQuantity: 0 }),
          pending: expect.objectContaining({ lines: new Set() }),
        }),
      );
    });
  });

  it("rapid relative adds do not abort earlier endpoint requests", async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    configureCartEndpoint("/api/cart");

    const dummyLine = makeLine({ id: "line-setup", quantity: 1 });
    store.hydrate(makeCartState({ lines: [dummyLine], totalQuantity: 1 }));

    const setupEvent = submitForm({ lineId: "line-setup" }, "intent", "increase");
    store.handleFormSubmit(setupEvent);

    const handler = configuredUpdateCartHandler;
    if (!handler) throw new Error("Expected configure handler");

    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ cart: null }), { status: 200 }));
    store.reset();
    configureCartEndpoint("/api/cart");
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    mockFetch.mockReset();
    mockFetch.mockImplementation(() => new Promise(() => {}));

    const addPayload = { lines: [{ merchandiseId: VARIANT_123, quantity: 1 }] };
    const addOptions = withProducts(
      productDetail(VARIANT_123, { price: { amount: "10", currencyCode: "USD" } }),
    );

    mockUpdateCart(addPayload, addOptions);
    handler(vi.fn(), addPayload, { signal: new AbortController().signal });

    mockUpdateCart(addPayload, addOptions);
    handler(vi.fn(), addPayload, { signal: new AbortController().signal });

    const [, init1] = mockFetch.mock.calls[0];
    expect(init1.signal.aborted).toBe(false);

    const [, init2] = mockFetch.mock.calls[1];
    expect(init2.signal.aborted).toBe(false);

    vi.unstubAllGlobals();
    Object.defineProperty(window, "Shopify", {
      value: { actions: { updateCart: mockUpdateCart, getCart: mockGetCart } },
      configurable: true,
      writable: true,
    });
    resetStandardActionsForTests();
  });
});

// ---------------------------------------------------------------------------
// cart: null resolution — when the server resolves a mutation with no cart
// (e.g. all merchandiseIds were invalid), optimistic state must be rolled
// back and any userErrors surfaced. A successful resolve with cart: null is
// not "do nothing": it's a fully failed mutation that needs cleanup just
// like a rejection, plus error surfacing.
// ---------------------------------------------------------------------------

describe("pending state of a superseded single change", () => {
  it.each([
    [
      "line",
      { lines: [{ id: "line-1", quantity: 5 }] },
      { lines: [{ id: "line-1", quantity: 3 }] },
      serverCart(3, [{ id: "line-1", quantity: 3 }]),
      (state: CartState) => state.pending.lines.has("line-1"),
    ],
    [
      "note",
      { note: "old draft" },
      { note: "new confirmed" },
      serverResult({ note: "new confirmed" }),
      (state: CartState) => state.pending.note,
    ],
    [
      "attributes",
      { attributes: [{ key: "gift", value: "old draft" }] },
      { attributes: [{ key: "gift", value: "new confirmed" }] },
      serverResult({ attributes: [{ key: "gift", value: "new confirmed" }] }),
      (state: CartState) => state.pending.attributes,
    ],
  ])(
    "keeps the older %s change pending while its projection is still shown",
    async (_kind, older, newer, newerResponse, isPending) => {
      store.hydrate(
        makeCartState({ lines: [makeLine({ id: "line-1", quantity: 1 })], totalQuantity: 1 }),
      );
      mockUpdateCart(older).catch(() => {});
      const settled = mockUpdateCart(newer);
      resolveUpdate(1, newerResponse);
      await settled;

      expect(isPending(store.getState())).toBe(true);
    },
  );
});

// A line ID as Standard Actions may return it after canonicalizing it.
const renamed = (id: string) => `${id}?cart=123`;

describe("multi-line update and remove events", () => {
  const lineA = () => makeLine({ id: "line-a", quantity: 2 });
  const lineB = () => makeLine({ id: "line-b", quantity: 1 });
  const lineC = () => makeLine({ id: "line-c", quantity: 1 });
  const lines = () =>
    getCartLines(store.getState().data).map(({ id, quantity }) => ({ id, quantity }));

  beforeEach(() => {
    store.hydrate(makeCartState({ lines: [lineA(), lineB(), lineC()], totalQuantity: 4 }));
  });

  it.each([
    { kind: "remove", quantity: 0, expected: [{ id: "line-c", quantity: 1 }] },
    {
      kind: "update",
      quantity: 4,
      expected: [
        { id: "line-a", quantity: 4 },
        { id: "line-b", quantity: 4 },
        { id: "line-c", quantity: 1 },
      ],
    },
  ])(
    "projects a multi-line $kind and settles it from the response",
    async ({ quantity, expected }) => {
      const total = expected.reduce((sum, line) => sum + line.quantity, 0);
      const change = mockUpdateCart({
        lines: [
          { id: "line-a", quantity },
          { id: "line-b", quantity },
        ],
      });

      expect(lines()).toEqual(expected);
      expect(store.getState().data.totalQuantity).toBe(total);
      expect([...store.getState().pending.lines].toSorted()).toEqual(["line-a", "line-b"]);

      resolveUpdate(0, serverCart(total, expected));
      await change;

      expect(lines()).toEqual(expected);
      expect(store.getState().data.cost.totalAmount.amount).toBe(String(total * 10));
      expect(store.getState().pending.lines.size).toBe(0);
    },
  );

  it("rolls back every line of a failed multi-line change", async () => {
    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });
    removal.catch(() => {});
    expect(getCartLines(store.getState().data)).toHaveLength(1);

    rejectUpdate(0, new Error("Network down"));
    await expect(removal).rejects.toThrow("Network down");

    expect(lines()).toEqual([
      { id: "line-a", quantity: 2 },
      { id: "line-b", quantity: 1 },
      { id: "line-c", quantity: 1 },
    ]);
    expect(store.getState().pending.lines.size).toBe(0);
    expect(store.getState().errors.network).toContainEqual({ message: "Network down" });
  });

  it("scopes a userError to the line at its field index", async () => {
    const update = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 5 },
        { id: "line-b", quantity: 6 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(4, [
        { id: "line-a", quantity: 2 },
        { id: "line-b", quantity: 1 },
        { id: "line-c", quantity: 1 },
      ]),
      userErrors: [maximumExceeded(1)],
    });
    await update;

    expect(store.getState().errors.lines.get("line-b")?.userErrors).toEqual([maximumExceeded(1)]);
    expect(store.getState().errors.lines.has("line-a")).toBe(false);
    expect(getCartLines(store.getState().data).find((l) => l.id === "line-b")?.quantity).toBe(1);
  });

  it("refreshes remaining line costs on a partial multi-line removal when IDs match", async () => {
    const discountedCost = {
      totalAmount: usd("90"),
      subtotalAmount: usd("100"),
      amountPerQuantity: usd("100"),
      compareAtAmountPerQuantity: null,
    };
    const cartId = "gid://shopify/Cart/partial-removal-reprice";
    const lineARejected = makeLine({ id: "line-a", quantity: 2, cost: discountedCost });
    const lineBRemoved = makeLine({ id: "line-b", quantity: 1, cost: discountedCost });
    const lineCRemaining = makeLine({ id: "line-c", quantity: 1, cost: discountedCost });
    store.hydrate(
      makeCartState({
        id: cartId,
        lines: [lineARejected, lineBRemoved, lineCRemaining],
        totalQuantity: 4,
        cost: { subtotalAmount: usd("300"), totalAmount: usd("270") },
      }),
    );

    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });
    const repricedLineC = {
      ...lineCRemaining,
      cost: { ...discountedCost, totalAmount: usd("100") },
    };
    resolveUpdate(0, {
      cart: {
        id: cartId,
        totalQuantity: 3,
        cost: { subtotalAmount: usd("300"), totalAmount: usd("300") },
        lines: [
          { ...lineARejected, cost: { ...discountedCost, totalAmount: usd("200") } },
          repricedLineC,
        ],
        discountCodes: [],
      },
      userErrors: [maximumExceeded(0)],
    });
    await removal;

    expect(lines()).toEqual([
      { id: "line-a", quantity: 2 },
      { id: "line-c", quantity: 1 },
    ]);
    expect(store.getState().errors.lines.get("line-a")?.userErrors).toEqual([maximumExceeded(0)]);
    expect(getCartLines(store.getState().data).find((line) => line.id === "line-c")?.cost).toEqual(
      repricedLineC.cost,
    );
  });

  describe("when the response returns canonical line IDs", () => {
    const canonical = [
      { id: "line-a?cart=123", quantity: 4 },
      { id: "line-b?cart=123", quantity: 4 },
      { id: "line-c?cart=123", quantity: 1 },
    ];
    const requested = [
      { id: "line-a", quantity: 4 },
      { id: "line-b", quantity: 4 },
      { id: "line-c", quantity: 1 },
    ];
    const updateBoth = async () => {
      const update = mockUpdateCart({
        lines: [
          { id: "line-a", quantity: 4 },
          { id: "line-b", quantity: 4 },
        ],
      });
      resolveUpdate(0, serverCart(9, canonical));
      await update;
      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    };
    const expectRequestedCart = () => {
      expect(lines()).toEqual(requested);
      expect(store.getState().data.totalQuantity).toBe(9);
      expect(store.getState().data.cost.totalAmount.amount).toBe("90");
      expect(store.getState().pending.lines.size).toBe(0);
    };

    it("keeps the requested quantities while the refresh is pending, then adopts the refresh", async () => {
      const refresh = createDeferred();
      mockGetCart.mockReturnValue(refresh.promise);

      await updateBoth();
      expectRequestedCart();
      expect(store.getState().revalidating).toBe(true);

      refresh.resolve(serverCart(9, canonical));
      await vi.waitFor(() => expect(lines()).toEqual(canonical));
      expect(getCartLines(store.getState().data)[0].cost).toEqual({ totalAmount: usd("40") });
      expect(store.getState().revalidating).toBeFalsy();
    });

    it("keeps the successful update when the refresh fails", async () => {
      mockGetCart.mockRejectedValue(new Error("Refresh failed"));

      await updateBoth();
      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());

      expectRequestedCart();
      expect(store.getState().errors.network).toHaveLength(1);
    });

    it.each([
      ["is pending", (refresh: ReturnType<typeof createDeferred>) => refresh],
      [
        "fails",
        (refresh: ReturnType<typeof createDeferred>) => {
          refresh.reject(new Error("Refresh failed"));
          return refresh;
        },
      ],
    ])(
      "keeps the server quantity for a line the response rejects while the refresh %s",
      async (outcome, settleRefresh) => {
        const refresh = createDeferred();
        refresh.promise.catch(() => {});
        mockGetCart.mockReturnValue(refresh.promise);
        const update = mockUpdateCart({
          lines: [
            { id: "line-a", quantity: 999 },
            { id: "line-b", quantity: 3 },
          ],
        });

        resolveUpdate(0, {
          ...serverCart(6, [
            { id: "line-a?cart=123", quantity: 2 },
            { id: "line-b?cart=123", quantity: 3 },
            { id: "line-c?cart=123", quantity: 1 },
          ]),
          userErrors: [maximumExceeded(0)],
        });
        await update;
        await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
        settleRefresh(refresh);
        if (outcome === "fails") {
          await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
          expect(store.getState().errors.network).toHaveLength(1);
        } else {
          expect(store.getState().revalidating).toBe(true);
        }

        expect(lines()).toEqual([
          { id: "line-a", quantity: 2 },
          { id: "line-b", quantity: 3 },
          { id: "line-c", quantity: 1 },
        ]);
        expect(store.getState().data.totalQuantity).toBe(6);
        expect(store.getState().data.cost.totalAmount.amount).toBe("60");
        expect(store.getState().errors.lines.get("line-a")?.userErrors).toEqual([
          maximumExceeded(0),
        ]);
      },
    );

    it("keeps the server quantity for a line the response warns about when the refresh fails", async () => {
      // Warnings scope to a line by its `gid://shopify/CartLine/` target, so this cart uses real IDs.
      const warned = "gid://shopify/CartLine/a";
      const accepted = "gid://shopify/CartLine/b";
      const untouched = "gid://shopify/CartLine/c";
      const notEnoughStock = {
        code: "MERCHANDISE_NOT_ENOUGH_STOCK",
        message: "Only 2 available",
        target: warned,
      };
      store.destroy();
      store = createCartStore({ initialData: { cart: null } });
      store.connect();
      store.hydrate(
        makeCartState({
          lines: [
            makeLine({ id: warned, quantity: 2 }),
            makeLine({ id: accepted, quantity: 1 }),
            makeLine({ id: untouched, quantity: 1 }),
          ],
          totalQuantity: 4,
        }),
      );
      mockGetCart.mockRejectedValue(new Error("Refresh failed"));
      const update = mockUpdateCart({
        lines: [
          { id: warned, quantity: 5 },
          { id: accepted, quantity: 4 },
        ],
      });

      resolveUpdate(0, {
        ...serverCart(7, [
          { id: renamed(warned), quantity: 2 },
          { id: renamed(accepted), quantity: 4 },
          { id: renamed(untouched), quantity: 1 },
        ]),
        warnings: [notEnoughStock],
      });
      await update;
      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());

      expect(lines()).toEqual([
        { id: warned, quantity: 2 },
        { id: accepted, quantity: 4 },
        { id: untouched, quantity: 1 },
      ]);
      expect(store.getState().data.totalQuantity).toBe(7);
      expect(store.getState().data.cost.totalAmount.amount).toBe("70");
      expect(store.getState().pending.lines.size).toBe(0);
      expect(store.getState().errors.lines.get(warned)?.warnings).toEqual([
        { code: notEnoughStock.code, message: notEnoughStock.message },
      ]);
      expect(store.getState().errors.lines.has(accepted)).toBe(false);
      expect(store.getState().errors.network).toHaveLength(1);
    });

    it("keeps every line's previous quantity when the response has a cart-level userError", async () => {
      mockGetCart.mockRejectedValue(new Error("Refresh failed"));
      const update = mockUpdateCart({
        lines: [
          { id: "line-a", quantity: 4 },
          { id: "line-b", quantity: 4 },
        ],
      });

      resolveUpdate(0, {
        ...serverCart(4, [
          { id: "line-a?cart=123", quantity: 2 },
          { id: "line-b?cart=123", quantity: 1 },
          { id: "line-c?cart=123", quantity: 1 },
        ]),
        userErrors: [{ code: "INVALID", field: ["input"], message: "Cart could not be updated" }],
      });
      await update;
      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());

      expect(lines()).toEqual([
        { id: "line-a", quantity: 2 },
        { id: "line-b", quantity: 1 },
        { id: "line-c", quantity: 1 },
      ]);
      expect(store.getState().data.totalQuantity).toBe(4);
    });

    it.each([
      {
        label: "a line userError",
        userErrors: [maximumExceeded(0)],
        canonicalRemaining: [
          { id: "line-a?cart=123", quantity: 2 },
          { id: "line-c?cart=123", quantity: 1 },
        ],
        totalQuantity: 3,
      },
      {
        label: "an unscoped userError",
        userErrors: [{ code: "INVALID", message: "Cart update failed" }],
        canonicalRemaining: [
          { id: "line-a?cart=123", quantity: 2 },
          { id: "line-b?cart=123", quantity: 1 },
          { id: "line-c?cart=123", quantity: 1 },
        ],
        totalQuantity: 4,
      },
    ])(
      "does not adopt canonical line IDs early when a multi-line removal has $label",
      async ({ userErrors, canonicalRemaining, totalQuantity }) => {
        expect(store.getState().errors.lines.size).toBe(0);
        expect(store.getState().errors.cart.userErrors).toEqual([]);
        const removal = mockUpdateCart({
          lines: [
            { id: "line-a", quantity: 0 },
            { id: "line-b", quantity: 0 },
          ],
        });

        expect(store.getState().pending.lines.size).toBe(2);
        resolveUpdate(0, {
          ...serverCart(totalQuantity, canonicalRemaining),
          userErrors,
        });
        await removal;

        const { pending, errors } = store.getState();
        expect(pending.lines.size).toBe(0);
        const group = "field" in userErrors[0] ? errors.lines.get("line-a") : errors.cart;
        expect(group?.userErrors).toEqual(userErrors);
        expect(getCartLines(store.getState().data).some((line) => line.id.includes("?cart="))).toBe(
          false,
        );
        expect(getCartLines(store.getState().data).some((line) => line.id === "line-c")).toBe(true);
      },
    );
  });

  it("keeps rejected removals and revalidates when the response canonicalizes line IDs", async () => {
    const canonical = [
      { id: "line-a?cart=123", quantity: 2 },
      { id: "line-b?cart=123", quantity: 1 },
      { id: "line-c?cart=123", quantity: 1 },
    ];
    const refresh = createDeferred<ReturnType<typeof serverCart>>();
    mockGetCart.mockReturnValue(refresh.promise);
    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(4, canonical),
      userErrors: [maximumExceeded(0), maximumExceeded(1)],
    });
    await removal;

    expect(lines()).toEqual([
      { id: "line-a", quantity: 2 },
      { id: "line-b", quantity: 1 },
      { id: "line-c", quantity: 1 },
    ]);
    expect(store.getState().data.totalQuantity).toBe(4);
    expect(store.getState().revalidating).toBe(true);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({ cart: serverCart(4, canonical).cart });
    await vi.waitFor(() => expect(lines()).toEqual(canonical));
    expect(store.getState().revalidating).toBeFalsy();
  });

  it("only preserves the rejected removal in a partially rejected batch", async () => {
    const canonical = [
      { id: "line-a?cart=123", quantity: 2 },
      { id: "line-c?cart=123", quantity: 1 },
    ];
    const refresh = createDeferred<ReturnType<typeof serverCart>>();
    mockGetCart.mockReturnValue(refresh.promise);
    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(3, canonical),
      userErrors: [maximumExceeded(0)],
    });
    await removal;

    expect(lines()).toEqual([
      { id: "line-a", quantity: 2 },
      { id: "line-c", quantity: 1 },
    ]);
    expect(store.getState().errors.lines.get("line-a")?.userErrors).toEqual([maximumExceeded(0)]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({ cart: serverCart(3, canonical).cart });
    await vi.waitFor(() => expect(lines()).toEqual(canonical));
  });

  it("keeps missing removals when a batch has an unscoped userError", async () => {
    const canonical = [
      { id: "line-a?cart=123", quantity: 2 },
      { id: "line-b?cart=123", quantity: 1 },
      { id: "line-c?cart=123", quantity: 1 },
    ];
    const refresh = createDeferred<ReturnType<typeof serverCart>>();
    mockGetCart.mockReturnValue(refresh.promise);
    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(4, canonical),
      userErrors: [{ code: "INVALID", message: "Cart update failed" }],
    });
    await removal;

    expect(lines()).toEqual([
      { id: "line-a", quantity: 2 },
      { id: "line-b", quantity: 1 },
      { id: "line-c", quantity: 1 },
    ]);
    expect(store.getState().revalidating).toBe(true);

    refresh.resolve({ cart: serverCart(4, canonical).cart });
    await vi.waitFor(() => expect(lines()).toEqual(canonical));
  });

  it("settles successful removals immediately when the response includes a non-blocking cart warning", async () => {
    const remaining = [{ id: "line-c", quantity: 1 }];
    const discountWarning = {
      code: "DISCOUNT_NO_ENTITLED_LINE_ITEMS",
      message: "No entitled line items remain for this discount",
      target: "gid://shopify/Cart/123",
    };
    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(1, remaining),
      warnings: [discountWarning],
    });
    await removal;

    expect(lines()).toEqual(remaining);
    expect(store.getState().data.totalQuantity).toBe(1);
    expect(store.getState().revalidating).toBeFalsy();
    expect(mockGetCart).not.toHaveBeenCalled();
    expect(store.getState().errors.cart.warnings).toEqual([
      { code: discountWarning.code, message: discountWarning.message },
    ]);
  });

  it("settles a removal immediately while keeping an updated line's previous quantity on a cart-level warning", async () => {
    const canonical = [
      { id: "line-b?cart=123", quantity: 2 },
      { id: "line-c?cart=123", quantity: 1 },
    ];
    const discountWarning = {
      code: "DISCOUNT_NO_ENTITLED_LINE_ITEMS",
      message: "No entitled line items remain for this discount",
      target: "gid://shopify/Cart/123",
    };
    const refresh = createDeferred<ReturnType<typeof serverCart>>();
    mockGetCart.mockReturnValue(refresh.promise);
    const update = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 4 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(3, canonical),
      warnings: [discountWarning],
    });
    await update;

    expect(lines()).toEqual([
      { id: "line-b", quantity: 1 },
      { id: "line-c", quantity: 1 },
    ]);
    expect(store.getState().data.totalQuantity).toBe(3);
    expect(store.getState().revalidating).toBe(true);
    expect(store.getState().errors.cart.warnings).toEqual([
      { code: discountWarning.code, message: discountWarning.message },
    ]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({ cart: serverCart(3, canonical).cart });
    await vi.waitFor(() => expect(lines()).toEqual(canonical));
    expect(store.getState().revalidating).toBeFalsy();
  });

  it("keeps rejected removals and revalidates when the response canonicalizes line IDs", async () => {
    const canonical = [
      { id: "line-a?cart=123", quantity: 2 },
      { id: "line-b?cart=123", quantity: 1 },
      { id: "line-c?cart=123", quantity: 1 },
    ];
    const refresh = createDeferred<ReturnType<typeof serverCart>>();
    mockGetCart.mockReturnValue(refresh.promise);
    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(4, canonical),
      userErrors: [maximumExceeded(0), maximumExceeded(1)],
    });
    await removal;

    expect(lines()).toEqual([
      { id: "line-a", quantity: 2 },
      { id: "line-b", quantity: 1 },
      { id: "line-c", quantity: 1 },
    ]);
    expect(store.getState().data.totalQuantity).toBe(4);
    expect(store.getState().revalidating).toBe(true);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({ cart: serverCart(4, canonical).cart });
    await vi.waitFor(() => expect(lines()).toEqual(canonical));
    expect(store.getState().revalidating).toBeFalsy();
  });

  it("only preserves the rejected removal in a partially rejected batch", async () => {
    const canonical = [
      { id: "line-a?cart=123", quantity: 2 },
      { id: "line-c?cart=123", quantity: 1 },
    ];
    const refresh = createDeferred<ReturnType<typeof serverCart>>();
    mockGetCart.mockReturnValue(refresh.promise);
    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(3, canonical),
      userErrors: [maximumExceeded(0)],
    });
    await removal;

    expect(lines()).toEqual([
      { id: "line-a", quantity: 2 },
      { id: "line-c", quantity: 1 },
    ]);
    expect(store.getState().errors.lines.get("line-a")?.userErrors).toEqual([maximumExceeded(0)]);
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

    refresh.resolve({ cart: serverCart(3, canonical).cart });
    await vi.waitFor(() => expect(lines()).toEqual(canonical));
  });

  it("keeps missing removals when a batch has an unscoped userError", async () => {
    const canonical = [
      { id: "line-a?cart=123", quantity: 2 },
      { id: "line-b?cart=123", quantity: 1 },
      { id: "line-c?cart=123", quantity: 1 },
    ];
    const refresh = createDeferred<ReturnType<typeof serverCart>>();
    mockGetCart.mockReturnValue(refresh.promise);
    const removal = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 0 },
        { id: "line-b", quantity: 0 },
      ],
    });

    resolveUpdate(0, {
      ...serverCart(4, canonical),
      userErrors: [{ code: "INVALID", message: "Cart update failed" }],
    });
    await removal;

    expect(lines()).toEqual([
      { id: "line-a", quantity: 2 },
      { id: "line-b", quantity: 1 },
      { id: "line-c", quantity: 1 },
    ]);
    expect(store.getState().revalidating).toBe(true);

    refresh.resolve({ cart: serverCart(4, canonical).cart });
    await vi.waitFor(() => expect(lines()).toEqual(canonical));
  });

  describe("when a newer change supersedes one line", () => {
    const superseded = [
      { id: "line-a", quantity: 5 },
      { id: "line-b", quantity: 3 },
      { id: "line-c", quantity: 1 },
    ];
    const batchResponse = () =>
      serverCart(11, [
        { id: "line-a", quantity: 5 },
        { id: "line-b", quantity: 5 },
        { id: "line-c", quantity: 1 },
      ]);
    const newerResponse = () => serverCart(9, superseded);
    const startBatch = (quantity: number, options?: { signal: AbortSignal }) => {
      const batch = mockUpdateCart(
        {
          lines: [
            { id: "line-a", quantity },
            { id: "line-b", quantity },
          ],
        },
        options,
      );
      batch.catch(() => {});
      const newer = mockUpdateCart({ lines: [{ id: "line-b", quantity: 3 }] });
      return { batch, newer };
    };

    it("waits for the batch without aborting it and refreshes once", async () => {
      const external = new AbortController();
      mockGetCart.mockResolvedValue(newerResponse());
      const { batch, newer } = startBatch(5, { signal: external.signal });

      resolveUpdate(1, newerResponse());
      await newer;
      expect(mockGetCart).not.toHaveBeenCalled();
      resolveUpdate(0, batchResponse());
      await batch;

      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      expect(external.signal.aborted).toBe(false);
      expect(mockGetCart).toHaveBeenCalledTimes(1);
      expect(lines()).toEqual(superseded);
      expect(store.getState().pending.lines.size).toBe(0);
    });

    it.each([
      ["the batch settles first", [0, 1], ["line-b"]],
      ["the newer change settles first", [1, 0], ["line-a"]],
    ])(
      "keeps each change's own lines when the refresh fails and %s",
      async (_order, [first, second], pendingBetween) => {
        mockGetCart.mockRejectedValue(new Error("Refresh failed"));
        const { batch, newer } = startBatch(5);

        const responses = [batchResponse(), newerResponse()];
        resolveUpdate(first, responses[first]);
        await nextTick();
        expect(lines()).toEqual(superseded);
        expect([...store.getState().pending.lines]).toEqual(pendingBetween);
        resolveUpdate(second, responses[second]);
        await nextTick();
        expect(lines()).toEqual(superseded);
        await Promise.all([batch, newer]);

        await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
        expect(mockGetCart).toHaveBeenCalledTimes(1);
        expect(lines()).toEqual(superseded);
      },
    );

    describe("and the batch response renames its lines", () => {
      const canonicalBatchResponse = () =>
        serverCart(11, [
          { id: renamed("line-a"), quantity: 5 },
          { id: renamed("line-b"), quantity: 5 },
          { id: renamed("line-c"), quantity: 1 },
        ]);
      const lineCost = (id: string) =>
        getCartLines(store.getState().data).find((line) => line.id === id)?.cost.totalAmount.amount;
      const settleRefresh = async (
        refresh: ReturnType<typeof createDeferred>,
        outcome: "succeeds" | "fails",
        refreshed: Array<{ id: string; quantity: number }>,
      ) => {
        const total = refreshed.reduce((sum, line) => sum + line.quantity, 0);
        if (outcome === "succeeds") refresh.resolve(serverCart(total, refreshed));
        else refresh.reject(new Error("Refresh failed"));
        await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      };

      it.each([
        ["the batch settles first", "succeeds", [0, 1], ["line-b"]],
        ["the batch settles first", "fails", [0, 1], ["line-b"]],
        ["the newer change settles first", "succeeds", [1, 0], ["line-a"]],
        ["the newer change settles first", "fails", [1, 0], ["line-a"]],
      ] as const)(
        "keeps the batch's requested quantity when %s and the refresh %s",
        async (_order, outcome, [first, second], pendingBetween) => {
          const refresh = createDeferred();
          refresh.promise.catch(() => {});
          mockGetCart.mockReturnValue(refresh.promise);
          const { batch, newer } = startBatch(5);

          const responses = [canonicalBatchResponse(), newerResponse()];
          resolveUpdate(first, responses[first]);
          await nextTick();
          expect(lines()).toEqual(superseded);
          expect([...store.getState().pending.lines]).toEqual(pendingBetween);
          expect(store.getState().revalidating).toBe(true);

          resolveUpdate(second, responses[second]);
          await Promise.all([batch, newer]);
          await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
          expect(lines()).toEqual(superseded);
          expect(store.getState().pending.lines.size).toBe(0);
          expect(store.getState().revalidating).toBe(true);
          // Disclosed: the renamed batch line keeps its old per-line cost until the refresh lands.
          expect(lineCost("line-a")).toBe("10");
          expect(lineCost("line-b")).toBe("30");

          const refreshed = superseded.map((line) => ({ ...line, id: renamed(line.id) }));
          await settleRefresh(refresh, outcome, refreshed);
          if (outcome === "succeeds") {
            expect(lines()).toEqual(refreshed);
            expect(store.getState().data.totalQuantity).toBe(9);
            expect(store.getState().data.cost.totalAmount.amount).toBe("90");
            expect(lineCost(renamed("line-a"))).toBe("50");
            expect(store.getState().errors.network).toHaveLength(0);
          } else {
            expect(lines()).toEqual(superseded);
            expect(lineCost("line-a")).toBe("10");
            expect(store.getState().errors.network).toHaveLength(1);
          }
          expect(store.getState().pending.lines.size).toBe(0);
          expect(mockGetCart).toHaveBeenCalledTimes(1);
        },
      );

      it.each([
        ["the batch settles first", "succeeds", [0, 1]],
        ["the batch settles first", "fails", [0, 1]],
        ["the newer change is rejected first", "succeeds", [1, 0]],
        ["the newer change is rejected first", "fails", [1, 0]],
      ] as const)(
        "keeps the batch's line when the newer change is rejected, %s, and the refresh %s",
        async (_order, outcome, order) => {
          const refresh = createDeferred();
          refresh.promise.catch(() => {});
          mockGetCart.mockReturnValue(refresh.promise);
          const { batch, newer } = startBatch(5);
          newer.catch(() => {});

          for (const index of order) {
            if (index === 0) resolveUpdate(0, canonicalBatchResponse());
            else rejectUpdate(1, new Error("Network down"));
            await nextTick();
          }
          await Promise.allSettled([batch, newer]);
          await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

          // The batch still owns line A, so A keeps its requested quantity. Line B was superseded,
          // so the rejected newer change returns it to its previous quantity until the refresh.
          const settledLines = [
            { id: "line-a", quantity: 5 },
            { id: "line-b", quantity: 1 },
            { id: "line-c", quantity: 1 },
          ];
          expect(lines()).toEqual(settledLines);
          expect(store.getState().pending.lines.size).toBe(0);
          expect(store.getState().revalidating).toBe(true);
          expect(store.getState().errors.network).toContainEqual({ message: "Network down" });
          expect(lineCost("line-a")).toBe("10");

          const refreshed = [
            { id: renamed("line-a"), quantity: 5 },
            { id: renamed("line-b"), quantity: 5 },
            { id: renamed("line-c"), quantity: 1 },
          ];
          await settleRefresh(refresh, outcome, refreshed);
          if (outcome === "succeeds") {
            expect(lines()).toEqual(refreshed);
            expect(store.getState().data.totalQuantity).toBe(11);
            expect(store.getState().data.cost.totalAmount.amount).toBe("110");
          } else {
            expect(lines()).toEqual(settledLines);
          }
          expect(store.getState().pending.lines.size).toBe(0);
        },
      );

      it("preserves a rejected removal alongside an overlapping superseding update", async () => {
        const canonical = [
          { id: renamed("line-a"), quantity: 2 },
          { id: renamed("line-b"), quantity: 3 },
          { id: renamed("line-c"), quantity: 1 },
        ];
        const refresh = createDeferred<ReturnType<typeof serverCart>>();
        mockGetCart.mockReturnValue(refresh.promise);
        const { batch, newer } = startBatch(0);

        resolveUpdate(0, {
          ...serverCart(6, canonical),
          userErrors: [maximumExceeded(0)],
        });
        await nextTick();
        resolveUpdate(
          1,
          serverCart(6, [
            { id: "line-a", quantity: 2 },
            { id: "line-b", quantity: 3 },
            { id: "line-c", quantity: 1 },
          ]),
        );
        await Promise.all([batch, newer]);

        expect(lines()).toEqual([
          { id: "line-a", quantity: 2 },
          { id: "line-b", quantity: 3 },
          { id: "line-c", quantity: 1 },
        ]);
        expect(store.getState().errors.lines.get("line-a")?.userErrors).toEqual([
          maximumExceeded(0),
        ]);
        expect(store.getState().revalidating).toBe(true);
        await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

        refresh.resolve({ cart: serverCart(6, canonical).cart });
        await vi.waitFor(() => expect(lines()).toEqual(canonical));
        expect(store.getState().revalidating).toBeFalsy();
      });
    });

    it.each([
      [
        "resolves",
        (failure: { userErrors: unknown[] }) =>
          resolveUpdate(0, {
            ...serverCart(4, [
              { id: "line-a", quantity: 2 },
              { id: "line-b", quantity: 1 },
              { id: "line-c", quantity: 1 },
            ]),
            ...failure,
          }),
      ],
      [
        "is rejected",
        (failure: { userErrors: unknown[] }) =>
          rejectUpdate(0, cartActionError(failure as CartActionError["cause"])),
      ],
    ])(
      "keeps indexed userErrors only for lines that were not superseded when the batch %s",
      async (_outcome, settleBatch) => {
        mockGetCart.mockReturnValue(createDeferred().promise);
        const { batch, newer } = startBatch(500);

        settleBatch({ userErrors: [maximumExceeded(0), maximumExceeded(1)] });
        resolveUpdate(
          1,
          serverCart(6, [
            { id: "line-a", quantity: 2 },
            { id: "line-b", quantity: 3 },
            { id: "line-c", quantity: 1 },
          ]),
        );
        await Promise.allSettled([batch, newer]);
        await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));

        expect(lines()).toEqual([
          { id: "line-a", quantity: 2 },
          { id: "line-b", quantity: 3 },
          { id: "line-c", quantity: 1 },
        ]);
        expect(store.getState().pending.lines.size).toBe(0);
        expect(store.getState().errors.lines.get("line-a")?.userErrors).toEqual([
          maximumExceeded(0),
        ]);
        expect(store.getState().errors.lines.has("line-b")).toBe(false);
      },
    );
  });

  it("keeps one line's batch errors when only another line changes later", async () => {
    const batch = mockUpdateCart({
      lines: [
        { id: "line-a", quantity: 500 },
        { id: "line-b", quantity: 5 },
      ],
    });
    resolveUpdate(0, {
      ...serverCart(7, [
        { id: "line-a", quantity: 2 },
        { id: "line-b", quantity: 5 },
        { id: "line-c", quantity: 1 },
      ]),
      userErrors: [maximumExceeded(0)],
    });
    await batch;
    expect(store.getState().errors.lines.get("line-a")?.userErrors).toHaveLength(1);

    const later = mockUpdateCart({ lines: [{ id: "line-b", quantity: 3 }] });
    resolveUpdate(
      1,
      serverCart(6, [
        { id: "line-a", quantity: 2 },
        { id: "line-b", quantity: 3 },
        { id: "line-c", quantity: 1 },
      ]),
    );
    await later;

    expect(store.getState().errors.lines.get("line-a")?.userErrors).toHaveLength(1);
  });
});

describe("changes during the first cart load", () => {
  const existing = { id: "line-existing", quantity: 1 };
  const added = { id: "line-added", quantity: 1 };
  const VARIANT_ADDED = "gid://shopify/ProductVariant/2";
  const loadedCart = () => makeCartState({ totalQuantity: 1, lines: [makeLine(existing)] });
  const sortedLineIds = () =>
    getCartLines(store.getState().data)
      .map((line) => line.id)
      .toSorted();
  const codeAdd = () =>
    mockUpdateCart(
      { lines: [{ merchandiseId: VARIANT_ADDED, quantity: 1 }] },
      withProducts(productDetail(VARIANT_ADDED)),
    );

  function addedServerCart() {
    const cart = serverCart(2, [existing, added]).cart;
    return {
      cart: {
        ...cart,
        lines: cart.lines.map((line) =>
          line.id === added.id ? { ...line, merchandise: { id: VARIANT_ADDED } } : line,
        ),
      },
    };
  }

  async function connectWithPendingLoad() {
    store.destroy();
    const firstLoad = createDeferred<{ cart: CartData | null }>();
    mockGetCart.mockReset();
    mockGetCart.mockReturnValueOnce(firstLoad.promise);
    mockGetCart.mockResolvedValue({
      cart: makeCartState({ totalQuantity: 2, lines: [makeLine(existing), makeLine(added)] }),
    });
    store = createCartStore();
    store.connect();
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    return firstLoad;
  }

  it("revalidates after a code-driven add that lands while the first load is in flight", async () => {
    const firstLoad = await connectWithPendingLoad();

    const change = codeAdd();
    await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
    firstLoad.resolve({ cart: loadedCart() });
    resolveUpdate(0, addedServerCart());
    await change;

    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(sortedLineIds()).toEqual(["line-added", "line-existing"]);
    expect(store.getState().data.totalQuantity).toBe(2);
    expect(store.getState().loading).toBe(false);
  });

  it("restores the loaded cart after a change that fails while the first load is in flight", async () => {
    const firstLoad = await connectWithPendingLoad();
    mockGetCart.mockResolvedValue({ cart: loadedCart() });

    const add = codeAdd();
    add.catch(() => {});
    firstLoad.resolve({ cart: loadedCart() });
    rejectUpdate(0, new Error("Network down"));
    await expect(add).rejects.toThrow("Network down");

    await vi.waitFor(() => expect(sortedLineIds()).toEqual(["line-existing"]));
    expect(mockGetCart).toHaveBeenCalledTimes(2);
    expect(store.getState().loading).toBe(false);
  });

  describe("across destroy() and connect()", () => {
    it.each([
      ["an add", codeAdd],
      [
        "a multi-line change",
        () =>
          mockUpdateCart({
            lines: [
              { id: existing.id, quantity: 1 },
              { id: added.id, quantity: 1 },
            ],
          }),
      ],
    ])(
      "recovers the cart after %s that outlives teardown and reconnect settles",
      async (_label, change) => {
        const firstLoad = await connectWithPendingLoad();
        const after = makeCartState({
          totalQuantity: 2,
          lines: [makeLine(existing), makeLine(added)],
        });
        let changeSettled = false;
        mockGetCart.mockImplementation(() =>
          Promise.resolve({ cart: changeSettled ? after : loadedCart() }),
        );

        const mutation = change();
        store.destroy();
        store.connect();
        firstLoad.resolve({ cart: loadedCart() });
        await nextTick();
        await nextTick();
        expect(mockGetCart).toHaveBeenCalledTimes(1);
        expect(store.getState().revalidating).toBe(true);

        changeSettled = true;
        resolveUpdate(0, addedServerCart());
        await mutation;

        await vi.waitFor(() => expect(sortedLineIds()).toEqual(["line-added", "line-existing"]));
        await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
        expect(mockGetCart).toHaveBeenCalledTimes(2);
        expect(store.getState().loading).toBe(false);
      },
    );

    it("stops waiting for a change that never settles once the Standard Actions timeout passes", async () => {
      const firstLoad = await connectWithPendingLoad();
      mockGetCart.mockResolvedValue({ cart: loadedCart() });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      try {
        const mutation = codeAdd();
        mutation.catch(() => {});
        store.destroy();
        store.connect();
        firstLoad.resolve({ cart: loadedCart() });
        await nextTick();
        await nextTick();
        expect(mockGetCart).toHaveBeenCalledTimes(1);
        expect(store.getState().revalidating).toBe(true);

        await vi.advanceTimersByTimeAsync(STANDARD_ACTION_TIMEOUT_IN_MS);
      } finally {
        vi.useRealTimers();
      }

      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      expect(mockGetCart).toHaveBeenCalledTimes(2);
      expect(sortedLineIds()).toEqual(["line-existing"]);
      expect(store.getState().loading).toBe(false);
    });

    it("recovers the cart when the store reconnects while the replacement refresh is pending", async () => {
      const firstLoad = await connectWithPendingLoad();
      const staleRefresh = createDeferred<{ cart: CartData | null }>();
      mockGetCart.mockReturnValueOnce(staleRefresh.promise);

      const add = codeAdd();
      firstLoad.resolve({ cart: loadedCart() });
      resolveUpdate(0, addedServerCart());
      await add;
      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(2));

      store.destroy();
      store.connect();
      await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(3));
      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      expect(sortedLineIds()).toEqual(["line-added", "line-existing"]);

      staleRefresh.resolve({ cart: loadedCart() });
      await nextTick();
      await nextTick();
      expect(sortedLineIds()).toEqual(["line-added", "line-existing"]);
    });

    it("does not fetch or apply obsolete results while the store stays destroyed", async () => {
      const firstLoad = await connectWithPendingLoad();

      const add = codeAdd();
      store.destroy();
      firstLoad.resolve({ cart: loadedCart() });
      resolveUpdate(0, addedServerCart());
      await add;
      await nextTick();
      await nextTick();

      expect(mockGetCart).toHaveBeenCalledTimes(1);
      expect(getCartLines(store.getState().data)).toEqual([]);
    });
  });

  describe("held behind the load", () => {
    const LOADED_QUANTITY = 3;
    const VARIANT_OTHER = "gid://shopify/ProductVariant/3";
    const CART_ID = "gid://shopify/Cart/123";
    const loadedLine = { ...existing, quantity: LOADED_QUANTITY };
    const threeItemCart = () =>
      makeCartState({ totalQuantity: LOADED_QUANTITY, lines: [makeLine(loadedLine)] });
    const formAdd = (merchandiseId = VARIANT_ADDED) =>
      store.handleFormSubmit(submitForm({ merchandiseId, quantity: "1" }, "intent", "add"), {
        products: [productDetail(merchandiseId)],
      });
    const sentPayload = (index: number) => mockUpdateCart.mock.calls[index][0];

    function addedToLoadedCart() {
      const cart = serverCart(LOADED_QUANTITY + 1, [loadedLine, added]).cart;
      return {
        cart: {
          ...cart,
          lines: cart.lines.map((line) =>
            line.id === added.id ? { ...line, merchandise: { id: VARIANT_ADDED } } : line,
          ),
        },
      };
    }

    it("holds a form add until the first load lands", async () => {
      await connectWithPendingLoad();
      const readyPromise = store.getState().readyPromise;
      assert(readyPromise, "Expected the first load to create a readyPromise");
      let ready = false;
      void readyPromise.then(() => {
        ready = true;
      });

      void formAdd();
      await macrotask();

      expect(mockUpdateCart).not.toHaveBeenCalled();
      expect(store.getState().data.totalQuantity).toBe(1);
      expect(store.getState().loading).toBe(true);
      expect(store.getState().readyPromise).toBe(readyPromise);
      expect(ready).toBe(false);
    });

    it("replays a held add on the loaded cart and sends it once", async () => {
      const firstLoad = await connectWithPendingLoad();
      const change = formAdd();
      await macrotask();

      firstLoad.resolve({ cart: threeItemCart() });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

      expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY + 1);
      expect(store.getState().loading).toBe(false);
      expect(store.getState().readyPromise).toBeUndefined();
      expect(store.getState().pending.lines.size).toBe(1);
      expect(sentPayload(0)).toMatchObject({ cartId: CART_ID });

      resolveUpdate(0, addedToLoadedCart());
      await change;

      expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY + 1);
      expect(sortedLineIds()).toEqual(["line-added", "line-existing"]);
      expect(store.getState().pending.lines.size).toBe(0);
      expect(store.getState().revalidating).toBeFalsy();
      expect(mockGetCart).toHaveBeenCalledTimes(1);
      expect(mockUpdateCart).toHaveBeenCalledTimes(1);
    });

    it("never shows a count the buyer did not have", async () => {
      const firstLoad = await connectWithPendingLoad();
      const seen: Array<[number, boolean]> = [];
      const unsubscribe = store.subscribe((state) =>
        seen.push([state.data.totalQuantity, state.loading]),
      );

      const change = formAdd();
      await macrotask();
      firstLoad.resolve({ cart: threeItemCart() });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
      resolveUpdate(0, addedToLoadedCart());
      await change;
      unsubscribe();

      expect(seen).toContainEqual([1, true]);
      expect(seen).not.toContainEqual([1, false]);
      expect(seen.map(([quantity]) => quantity)).not.toContain(LOADED_QUANTITY + 2);
      expect(seen.at(-1)).toEqual([LOADED_QUANTITY + 1, false]);
    });

    it("sends a held add without a cart ID when the first load finds no cart", async () => {
      const firstLoad = await connectWithPendingLoad();
      const change = formAdd();
      await macrotask();
      expect(mockUpdateCart).not.toHaveBeenCalled();

      const published: CartState[] = [];
      const unsubscribe = store.subscribe((state) => published.push(state));
      firstLoad.resolve({ cart: null });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
      unsubscribe();
      expect(sentPayload(0)).not.toHaveProperty("cartId");
      expect(published.every((state) => state.pending.lines.size > 0)).toBe(true);

      resolveUpdate(0, serverCart(1, [added]));
      await change;

      expect(store.getState().data.id).toBe(CART_ID);
      expect(store.getState().data.totalQuantity).toBe(1);
      expect(store.getState().loading).toBe(false);
      expect(mockUpdateCart).toHaveBeenCalledTimes(1);
    });

    it("sends a held add after the first load fails", async () => {
      configureLogging({ logger: createTestLogger() });
      const firstLoad = await connectWithPendingLoad();
      const change = formAdd();
      await macrotask();
      expect(mockUpdateCart).not.toHaveBeenCalled();

      firstLoad.reject(new Error("Network down"));
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
      expect(store.getState().loading).toBe(false);
      expect(store.getState().readyPromise).toBeUndefined();

      resolveUpdate(0, serverCart(1, [added]));
      await change;

      expect(store.getState().data.id).toBe(CART_ID);
      expect(store.getState().data.totalQuantity).toBe(1);
    });

    it.each([
      [
        "a discount",
        () => submitForm({ discountCode: "SAVE10" }, "intent", "discount-apply"),
        { discountCodes: ["SAVE10"] },
      ],
      ["a note", () => submitForm({ note: "Gift" }, "intent", "note-update"), { note: "Gift" }],
      [
        "an attribute",
        () => submitForm({ "attributes.gift-message": "Hi" }, "intent", "attributes-update"),
        { attributes: [{ key: "gift-message", value: "Hi" }] },
      ],
    ])("holds %s until the first load lands", async (_label, createEvent, expected) => {
      const firstLoad = await connectWithPendingLoad();

      void store.handleFormSubmit(createEvent());
      await macrotask();
      expect(mockUpdateCart).not.toHaveBeenCalled();
      expect(store.getState().loading).toBe(true);

      firstLoad.resolve({ cart: threeItemCart() });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
      await macrotask();

      expect(mockUpdateCart).toHaveBeenCalledTimes(1);
      expect(sentPayload(0)).toMatchObject(expected);
      expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY);
    });

    it("keeps the loaded cart's codes when a code is applied during the first load", async () => {
      const firstLoad = await connectWithPendingLoad();
      void store.handleFormSubmit(
        submitForm({ discountCode: "SAVE10" }, "intent", "discount-apply"),
      );
      await macrotask();

      firstLoad.resolve({
        cart: makeCartState({
          totalQuantity: LOADED_QUANTITY,
          lines: [makeLine(loadedLine)],
          discountCodes: [{ code: "VIP", applicable: true }],
        }),
      });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

      expect(sentPayload(0)).toEqual({ discountCodes: ["VIP", "SAVE10"] });
      expect(store.getState().data.discountCodes.map(({ code }) => code)).toEqual([
        "VIP",
        "SAVE10",
      ]);
    });

    it("sends a code once when the loaded cart already has the code applied during the first load", async () => {
      const firstLoad = await connectWithPendingLoad();
      void store.handleFormSubmit(submitForm({ discountCode: "VIP" }, "intent", "discount-apply"));
      await macrotask();

      firstLoad.resolve({
        cart: makeCartState({ discountCodes: [{ code: "VIP", applicable: true }] }),
      });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

      expect(sentPayload(0)).toEqual({ discountCodes: ["VIP"] });
      expect(store.getState().data.discountCodes).toEqual([{ code: "VIP", applicable: true }]);
    });

    it("keeps both codes and the loaded cart's codes when two codes are applied during the first load", async () => {
      const firstLoad = await connectWithPendingLoad();
      const first = store.handleFormSubmit(
        submitForm({ discountCode: "SAVE10" }, "intent", "discount-apply"),
      );
      void store.handleFormSubmit(
        submitForm({ discountCode: "WELCOME" }, "intent", "discount-apply"),
      );
      await macrotask();
      await expect(first).resolves.toBeUndefined();

      firstLoad.resolve({
        cart: makeCartState({ discountCodes: [{ code: "VIP", applicable: true }] }),
      });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
      await macrotask();

      expect(mockUpdateCart).toHaveBeenCalledTimes(1);
      expect(sentPayload(0)).toEqual({ discountCodes: ["VIP", "SAVE10", "WELCOME"] });
      expect([...store.getState().pending.discountCodes].toSorted()).toEqual(["SAVE10", "WELCOME"]);
    });

    it("keeps the loaded cart's codes when a code applied during the first load is removed again", async () => {
      const firstLoad = await connectWithPendingLoad();
      void store.handleFormSubmit(
        submitForm({ discountCode: "SAVE10" }, "intent", "discount-apply"),
      );
      void store.handleFormSubmit(
        submitForm({ discountCode: "SAVE10" }, "intent", "discount-remove"),
      );
      await macrotask();

      firstLoad.resolve({
        cart: makeCartState({ discountCodes: [{ code: "VIP", applicable: true }] }),
      });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

      expect(sentPayload(0)).toEqual({ discountCodes: ["VIP"] });
      expect(store.getState().pending.discountCodes.size).toBe(0);
    });

    it("drops a code removed during a load that lands a different cart", async () => {
      store.destroy();
      store = createCartStore();
      store.hydrate(
        makeCartState({
          id: "gid://shopify/Cart/A",
          discountCodes: [{ code: "VIP", applicable: true }],
        }),
      );
      const load = createDeferred<{ cart: CartData | null }>();
      mockGetCart.mockReset();
      mockGetCart.mockReturnValueOnce(load.promise);
      void store.fetch();
      void store.handleFormSubmit(submitForm({ discountCode: "VIP" }, "intent", "discount-remove"));
      await macrotask();
      expect(mockUpdateCart).not.toHaveBeenCalled();

      load.resolve({
        cart: makeCartState({
          id: "gid://shopify/Cart/B",
          discountCodes: [
            { code: "VIP", applicable: true },
            { code: "OTHER", applicable: true },
          ],
        }),
      });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

      expect(sentPayload(0)).toEqual({ discountCodes: ["OTHER"] });
    });

    it("keeps the codes of the cart that hydrate() supplies during the load", async () => {
      await connectWithPendingLoad();
      void store.handleFormSubmit(
        submitForm({ discountCode: "SAVE10" }, "intent", "discount-apply"),
      );
      await macrotask();

      store.hydrate(makeCartState({ discountCodes: [{ code: "VIP", applicable: true }] }));
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

      expect(sentPayload(0)).toEqual({ discountCodes: ["VIP", "SAVE10"] });
    });

    it("puts an error on the code the server rejected after a code applied during the first load joins the loaded codes", async () => {
      const firstLoad = await connectWithPendingLoad();
      const change = store.handleFormSubmit(
        submitForm({ discountCode: "BAD" }, "intent", "discount-apply"),
      );
      await macrotask();
      firstLoad.resolve({
        cart: makeCartState({ discountCodes: [{ code: "VIP", applicable: true }] }),
      });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

      resolveUpdate(0, {
        cart: {
          ...serverCart(0, []).cart,
          discountCodes: [{ code: "VIP", applicable: true }],
        },
        userErrors: [{ code: "INVALID", message: "Bad code", field: ["discountCodes", "1"] }],
      });
      await change;

      const { discountCodes } = store.getState().errors;
      expect([...discountCodes.keys()]).toEqual(["BAD"]);
      expect(store.getState().data.discountCodes).toEqual([{ code: "VIP", applicable: true }]);
    });

    it("sends only the latest of two note changes made during the first load", async () => {
      const firstLoad = await connectWithPendingLoad();
      const first = store.handleFormSubmit(submitForm({ note: "One" }, "intent", "note-update"));
      const second = store.handleFormSubmit(submitForm({ note: "Two" }, "intent", "note-update"));
      await macrotask();
      expect(mockUpdateCart).not.toHaveBeenCalled();
      expect(store.getState().revalidating).toBeFalsy();

      firstLoad.resolve({ cart: threeItemCart() });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
      await expect(first).resolves.toBeUndefined();
      resolveUpdate(0, {
        cart: { ...serverCart(LOADED_QUANTITY, [loadedLine]).cart, note: "Two" },
      });
      await second;

      expect(mockUpdateCart).toHaveBeenCalledTimes(1);
      expect(sentPayload(0)).toMatchObject({ note: "Two" });
      expect(store.getState().data.note).toBe("Two");
      expect(store.getState().pending.note).toBe(false);
      expect(store.getState().revalidating).toBeFalsy();
      expect(mockGetCart).toHaveBeenCalledTimes(1);
    });

    it("adopts the cart hydrate() passes right after a held change is replaced", async () => {
      await connectWithPendingLoad();
      void store.handleFormSubmit(submitForm({ note: "One" }, "intent", "note-update"));
      void store.handleFormSubmit(submitForm({ note: "Two" }, "intent", "note-update"));
      expect(store.getState().data.id).toBeNull();

      store.hydrate(threeItemCart());

      expect(store.getState().data.id).toBe(CART_ID);
      expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY);
    });

    it("holds a note behind the add that creates the cart", async () => {
      const firstLoad = await connectWithPendingLoad();
      const change = formAdd();
      const note = store.handleFormSubmit(submitForm({ note: "Gift" }, "intent", "note-update"));
      await macrotask();

      firstLoad.resolve({ cart: null });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
      await macrotask();
      expect(mockUpdateCart).toHaveBeenCalledTimes(1);
      expect(sentPayload(0)).toMatchObject({ lines: [{ merchandiseId: VARIANT_ADDED }] });

      resolveUpdate(0, serverCart(1, [added]));
      await change;
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(2));
      expect(sentPayload(1)).toMatchObject({ note: "Gift" });
      resolveUpdate(1, { cart: { ...serverCart(1, [added]).cart, note: "Gift" } });
      await note;

      expect(store.getState().data.note).toBe("Gift");
    });

    it("names no placeholder line as pending once a held add replays onto a loaded line", async () => {
      const firstLoad = await connectWithPendingLoad();
      void formAdd(VARIANT_ADDED);
      await macrotask();
      expect([...store.getState().pending.lines]).toEqual([`optimistic:${VARIANT_ADDED}`]);

      firstLoad.resolve({
        cart: makeCartState({
          totalQuantity: LOADED_QUANTITY,
          lines: [lineWithMerchandise("line-existing", LOADED_QUANTITY, VARIANT_ADDED)],
        }),
      });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

      expect(getCartLines(store.getState().data).map((line) => line.id)).toEqual(["line-existing"]);
      expect([...store.getState().pending.lines]).toEqual(["line-existing"]);
    });

    it("holds a form add submitted before connect() until the first load lands", async () => {
      store.destroy();
      const firstLoad = createDeferred<{ cart: CartData | null }>();
      mockGetCart.mockReset();
      mockGetCart.mockReturnValueOnce(firstLoad.promise);
      store = createCartStore();
      await getShopifyStandardActions();

      void formAdd();
      store.connect();
      await macrotask();

      expect(mockUpdateCart).not.toHaveBeenCalled();
      expect(mockGetCart).toHaveBeenCalledTimes(1);

      firstLoad.resolve({
        cart: makeCartState({
          totalQuantity: LOADED_QUANTITY,
          lines: [lineWithMerchandise("line-existing", LOADED_QUANTITY, VARIANT_ADDED)],
        }),
      });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

      expect(getCartLines(store.getState().data).map((line) => [line.id, line.quantity])).toEqual([
        ["line-existing", LOADED_QUANTITY + 1],
      ]);
      expect(sentPayload(0)).toMatchObject({ cartId: CART_ID });
    });

    it("lets the analytics tracker take the loaded cart as its baseline", async () => {
      const publish = vi.fn();
      Object.assign(window.Shopify as object, {
        analytics: { publish, getConfig: () => ({ shop: null }) },
      });
      localStorage.setItem("cartLastUpdatedAt", JSON.stringify({ id: CART_ID, updatedAt: "U0" }));
      const firstLoad = await connectWithPendingLoad();
      const published: CartState[] = [];
      const unsubscribe = store.subscribe((state) => published.push(state));
      const stopTracking = trackCartAnalytics(store);
      const loaded = lineWithMerchandise("line-existing", LOADED_QUANTITY, VARIANT_OTHER);
      const change = formAdd();
      await macrotask();

      firstLoad.resolve({
        cart: makeCartState({ totalQuantity: LOADED_QUANTITY, updatedAt: "U0", lines: [loaded] }),
      });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
      publish.mockClear();
      resolveUpdate(0, {
        cart: {
          ...serverCart(LOADED_QUANTITY + 1, []).cart,
          updatedAt: "U1",
          lines: [loaded, lineWithMerchandise(added.id, 1, VARIANT_ADDED)],
        },
      });
      await change;
      stopTracking();
      unsubscribe();

      const addedLineIds = publish.mock.calls
        .filter(([event]) => event === AnalyticsEvent.PRODUCT_ADD_TO_CART)
        .map(([, payload]) => payload.currentLine.id);
      expect(addedLineIds).toEqual([added.id]);
      expect(published.every((state) => state.loading || state.data.id === CART_ID)).toBe(true);
      const [, updated] =
        publish.mock.calls.find(([event]) => event === AnalyticsEvent.CART_UPDATED) ?? [];
      expect(updated?.prevCart?.updatedAt).toBe("U0");
    });

    it("sends two held adds with the loaded cart ID", async () => {
      const firstLoad = await connectWithPendingLoad();
      const other = { id: "line-other", quantity: 1 };
      const finalLines = [loadedLine, added, other];
      mockGetCart.mockResolvedValue({
        cart: makeCartState({
          totalQuantity: LOADED_QUANTITY + 2,
          lines: finalLines.map((line) => makeLine(line)),
        }),
      });

      const changes = [formAdd(), formAdd(VARIANT_OTHER)];
      await macrotask();
      expect(mockUpdateCart).not.toHaveBeenCalled();
      expect(store.getState().data.totalQuantity).toBe(2);

      firstLoad.resolve({ cart: threeItemCart() });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(2));
      expect(sentPayload(0)).toMatchObject({ cartId: CART_ID });
      expect(sentPayload(1)).toMatchObject({ cartId: CART_ID });
      expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY + 2);

      resolveUpdate(0, addedToLoadedCart());
      resolveUpdate(1, serverCart(LOADED_QUANTITY + 2, finalLines));
      await Promise.all(changes);

      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      expect(mockGetCart).toHaveBeenCalledTimes(2);
      expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY + 2);
      expect(sortedLineIds()).toEqual(["line-added", "line-existing", "line-other"]);
    });

    it("drops a held add on destroy()", async () => {
      const firstLoad = await connectWithPendingLoad();
      const change = formAdd();
      await macrotask();

      store.destroy();
      await expect(change).resolves.toBeUndefined();
      firstLoad.resolve({ cart: threeItemCart() });
      await macrotask();

      expect(sortedLineIds()).toEqual(["line-existing"]);
      expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY);
      expect(store.getState().loading).toBe(false);

      store.connect();
      await macrotask();
      expect(mockUpdateCart).not.toHaveBeenCalled();
    });

    it("drops a held add on reset()", async () => {
      const firstLoad = await connectWithPendingLoad();
      const change = formAdd();
      await macrotask();

      store.reset();
      await expect(change).resolves.toBeUndefined();
      firstLoad.resolve({ cart: threeItemCart() });

      await vi.waitFor(() => expect(store.getState().data.totalQuantity).toBe(2));
      await macrotask();
      expect(sortedLineIds()).toEqual(["line-added", "line-existing"]);
      expect(mockGetCart).toHaveBeenCalledTimes(2);
      expect(mockUpdateCart).not.toHaveBeenCalled();
    });

    it("gives a held add its full timeout after the load lands", async () => {
      const SHORT_TIMEOUT_IN_MS = 50;
      const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation(() => nativeTimeout(SHORT_TIMEOUT_IN_MS));

      try {
        const firstLoad = await connectWithPendingLoad();
        void formAdd();
        await new Promise((resolve) => setTimeout(resolve, SHORT_TIMEOUT_IN_MS * 2));
        expect(mockUpdateCart).not.toHaveBeenCalled();
        expect(store.getState().data.totalQuantity).toBe(1);

        firstLoad.resolve({ cart: threeItemCart() });
        await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

        const signal = mockUpdateCart.mock.calls[0][1].signal as AbortSignal;
        expect(signal.aborted).toBe(false);
        expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY + 1);
      } finally {
        timeout.mockRestore();
      }
    });

    it("sends a held add when a change the store cannot hold ends the load", async () => {
      const firstLoad = await connectWithPendingLoad();
      const readyPromise = store.getState().readyPromise;
      const held = formAdd(VARIANT_OTHER);
      await macrotask();
      expect(mockUpdateCart).not.toHaveBeenCalled();

      const external = codeAdd();
      await readyPromise;
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(2));
      expect(sentPayload(1)).toMatchObject({
        lines: [{ merchandiseId: VARIANT_OTHER, quantity: 1 }],
      });
      expect(store.getState().loading).toBe(false);
      expect(store.getState().readyPromise).toBeUndefined();

      firstLoad.resolve({ cart: threeItemCart() });
      await macrotask();
      expect(store.getState().data.totalQuantity).toBe(2);
      expect(mockGetCart).toHaveBeenCalledTimes(1);

      resolveUpdate(0, addedServerCart());
      resolveUpdate(1, addedServerCart());
      await Promise.all([held, external]);

      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      expect(mockGetCart).toHaveBeenCalledTimes(2);
      expect(sortedLineIds()).toEqual(["line-added", "line-existing"]);
      expect(store.getState().data.totalQuantity).toBe(2);
    });

    it("sends a held add to the cart that hydrate() supplies during the load", async () => {
      const firstLoad = await connectWithPendingLoad();
      const change = formAdd();
      await macrotask();

      store.hydrate(threeItemCart());
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));

      expect(sentPayload(0)).toMatchObject({ cartId: CART_ID });
      expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY + 1);
      expect(store.getState().loading).toBe(false);
      expect(store.getState().readyPromise).toBeUndefined();

      firstLoad.resolve({ cart: makeCartState({ id: "gid://shopify/Cart/stale" }) });
      resolveUpdate(0, addedToLoadedCart());
      await change;

      expect(store.getState().data.id).toBe(CART_ID);
      expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY + 1);
    });

    it("holds a change made before Standard Actions loads when the first load starts meanwhile", async () => {
      store.destroy();
      resetStandardActionsForTests();
      const firstLoad = createDeferred<{ cart: CartData | null }>();
      mockGetCart.mockReturnValueOnce(firstLoad.promise);
      Object.defineProperty(document, "readyState", { value: "loading", configurable: true });

      try {
        store = createCartStore();
        const change = formAdd();
        store.connect();
        document.dispatchEvent(new Event("DOMContentLoaded"));
        await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
        await macrotask();
        expect(mockUpdateCart).not.toHaveBeenCalled();
        expect(store.getState().loading).toBe(true);

        firstLoad.resolve({ cart: threeItemCart() });
        await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
        expect(sentPayload(0)).toMatchObject({ cartId: CART_ID });
        expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY + 1);

        resolveUpdate(0, addedToLoadedCart());
        await change;
        expect(store.getState().data.totalQuantity).toBe(LOADED_QUANTITY + 1);
        expect(mockGetCart).toHaveBeenCalledTimes(1);
      } finally {
        Object.defineProperty(document, "readyState", { value: "complete", configurable: true });
      }
    });

    it("gives up on streamed initialData after the timeout and sends the held add", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      const streamed = createDeferred<{ cart: CartData | null }>();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      try {
        store.destroy();
        store = createCartStore({ initialData: streamed.promise });
        store.connect();
        const change = formAdd();
        await vi.advanceTimersByTimeAsync(STANDARD_ACTION_TIMEOUT_IN_MS - 1);
        expect(mockUpdateCart).not.toHaveBeenCalled();
        expect(store.getState().loading).toBe(true);

        await vi.advanceTimersByTimeAsync(1);
        expect(mockUpdateCart).toHaveBeenCalledTimes(1);
        expect(store.getState().loading).toBe(false);
        expect(store.getState().readyPromise).toBeUndefined();
        expect(logger.error).toHaveBeenCalledWith(
          "cart initial load failed",
          expect.objectContaining({ scope: "cart" }),
        );

        resolveUpdate(0, serverCart(1, [added]));
        await change;
      } finally {
        vi.useRealTimers();
      }

      streamed.resolve({
        cart: makeCartState({ id: "gid://shopify/Cart/stale", totalQuantity: 9 }),
      });
      await macrotask();
      expect(store.getState().data.id).toBe(CART_ID);
      expect(store.getState().data.totalQuantity).toBe(1);
    });

    it("keeps a held add pending when a change sent before it lands first", async () => {
      const addedQuantity = () =>
        getCartLines(store.getState().data).find((line) => line.merchandise?.id === VARIANT_ADDED)
          ?.quantity;
      const bothAddsCart = () => {
        const cart = serverCart(3, [existing, { ...added, quantity: 2 }]).cart;
        return {
          cart: {
            ...cart,
            lines: cart.lines.map((line) =>
              line.id === added.id ? { ...line, merchandise: { id: VARIANT_ADDED } } : line,
            ),
          },
        };
      };
      store.destroy();
      store = createCartStore({ initialData: { cart: loadedCart() } });
      store.connect();
      const refresh = createDeferred<{ cart: CartData | null }>();
      mockGetCart.mockReturnValueOnce(refresh.promise);
      mockGetCart.mockResolvedValue({
        cart: makeCartState({
          totalQuantity: 3,
          lines: [makeLine(existing), lineWithMerchandise(added.id, 2, VARIANT_ADDED)],
        }),
      });
      void store.fetch().catch(() => {});
      await macrotask();

      const held = formAdd();
      await macrotask();
      expect(mockUpdateCart).not.toHaveBeenCalled();
      const external = codeAdd();
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(2));

      // The held add is sent from inside the external call, so it takes index 0, but its request
      // goes out second.
      resolveUpdate(1, addedServerCart());
      await external;
      await macrotask();
      expect(addedQuantity()).toBe(2);
      expect(store.getState().pending.lines.size).toBeGreaterThan(0);

      resolveUpdate(0, bothAddsCart());
      await held;
      await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
      expect(addedQuantity()).toBe(2);
      refresh.resolve({ cart: null });
    });

    it("drops a held change at once when a subscriber replaces it while it is published", async () => {
      const firstLoad = await connectWithPendingLoad();
      let replaced: Promise<void> | undefined;
      const unsubscribe = store.subscribe(() => {
        replaced ??= store.handleFormSubmit(submitForm({ note: "Two" }, "intent", "note-update"));
      });
      const first = store.handleFormSubmit(submitForm({ note: "One" }, "intent", "note-update"));
      unsubscribe();
      let firstSettled = false;
      void first.then(() => {
        firstSettled = true;
      });
      await macrotask();
      expect(firstSettled).toBe(true);

      firstLoad.resolve({ cart: threeItemCart() });
      await vi.waitFor(() => expect(mockUpdateCart).toHaveBeenCalledTimes(1));
      expect(sentPayload(0)).toMatchObject({ note: "Two" });
      assert(replaced, "Expected the subscriber to replace the note change");
      resolveUpdate(0, {
        cart: { ...serverCart(LOADED_QUANTITY, [loadedLine]).cart, note: "Two" },
      });
      await replaced;
      expect(mockUpdateCart).toHaveBeenCalledTimes(1);
    });
  });
});

describe("fetch() during a revalidation", () => {
  it("does not stay revalidating when it adopts a different cart", async () => {
    store.destroy();
    const revalidation = createDeferred<{ cart: CartData | null }>();
    const load = createDeferred<{ cart: CartData | null }>();
    const otherCart = makeCartState({ id: "gid://shopify/Cart/other", totalQuantity: 2 });
    mockGetCart.mockReset();
    mockGetCart
      .mockReturnValueOnce(revalidation.promise)
      .mockReturnValueOnce(load.promise)
      .mockResolvedValue({ cart: otherCart });
    store = createCartStore({ initialData: { cart: makeCartState({ totalQuantity: 1 }) } });
    store.connect();
    store.refresh();
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(1));
    expect(store.getState().revalidating).toBe(true);

    const fetched = store.fetch();
    await vi.waitFor(() => expect(mockGetCart).toHaveBeenCalledTimes(2));
    load.resolve({ cart: otherCart });
    await fetched;
    revalidation.resolve({ cart: makeCartState({ totalQuantity: 1 }) });

    await vi.waitFor(() => expect(store.getState().revalidating).toBeFalsy());
    expect(store.getState().data.id).toBe("gid://shopify/Cart/other");
    expect(store.getState().data.totalQuantity).toBe(2);
    expect(mockGetCart).toHaveBeenCalledTimes(2);
  });
});

describe("cart: null resolution", () => {
  const VARIANT_123 = "gid://shopify/ProductVariant/123";
  const VARIANT_456 = "gid://shopify/ProductVariant/456";

  it("lines add: invalid merchandise rolls back optimistic lines and surfaces errors", async () => {
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const externalPromise = mockUpdateCart(
      {
        lines: [
          { merchandiseId: VARIANT_123, quantity: 1 },
          { merchandiseId: VARIANT_456, quantity: 2 },
        ],
      },
      withProducts(productDetail(VARIANT_123), productDetail(VARIANT_456)),
    );

    expect(getCartLines(store.getState().data)).toHaveLength(2);
    expect(store.getState().pending.lines.size).toBe(2);
    expect(store.getState().data.totalQuantity).toBe(3);

    resolveUpdate(0, {
      cart: null,
      userErrors: [
        {
          code: "INVALID",
          message: `The merchandise with id ${VARIANT_123} does not exist.`,
          field: ["input", "lines", "0", "merchandiseId"],
        },
        {
          code: "INVALID",
          message: `The merchandise with id ${VARIANT_456} does not exist.`,
          field: ["input", "lines", "1", "merchandiseId"],
        },
      ],
    });
    await externalPromise;

    expect(getCartLines(store.getState().data)).toEqual([]);
    expect(store.getState().data.totalQuantity).toBe(0);
    expect(store.getState().pending.lines).toEqual(new Set());

    const errors = store.getState().errors;
    expect(errors.cart.userErrors).toHaveLength(2);
    expect(errors.cart.userErrors[0]).toMatchObject({
      code: "INVALID",
      message: `The merchandise with id ${VARIANT_123} does not exist.`,
    });
  });

  it("lines add: unknown merchandise without detail.products undoes the totalQuantity bump and surfaces errors", async () => {
    // Without `detail.products`, the add path bumps totalQuantity without creating
    // an optimistic line or matched line. cart: null must still undo that bump
    // and surface the userErrors.
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const externalPromise = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_456, quantity: 2 }],
    });

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(store.getState().data.totalQuantity).toBe(5);

    resolveUpdate(0, {
      cart: null,
      userErrors: [
        {
          code: "INVALID",
          message: `The merchandise with id ${VARIANT_456} does not exist.`,
          field: ["input", "lines", "0", "merchandiseId"],
        },
      ],
    });
    await externalPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(store.getState().data.totalQuantity).toBe(3);
    expect(store.getState().pending.lines).toEqual(new Set());

    const errors = store.getState().errors;
    expect(errors.cart.userErrors).toHaveLength(1);
    expect(errors.cart.userErrors[0]).toMatchObject({
      code: "INVALID",
      message: `The merchandise with id ${VARIANT_456} does not exist.`,
    });
  });

  it("lines add: failed unkeyed add removes only its quantity bump", async () => {
    // Relative adds remain independent while pending. If A fails, its quantity
    // is removed while B's still-pending quantity remains projected.
    store.hydrate(makeCartState({ lines: [], totalQuantity: 0 }));

    const promiseA = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 2 }],
    });
    expect(store.getState().data.totalQuantity).toBe(2);

    const promiseB = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 1 }],
    });
    expect(store.getState().data.totalQuantity).toBe(3);

    resolveUpdate(0, {
      cart: null,
      userErrors: [
        {
          code: "INVALID",
          message: "Bad",
          field: ["input", "lines", "0", "merchandiseId"],
        },
      ],
    });
    await promiseA;

    expect(store.getState().data.totalQuantity).toBe(1);

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 1,
        lines: [
          {
            id: "line-real",
            quantity: 1,
            cost: { totalAmount: { amount: "10", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await promiseB;

    expect(store.getState().data.totalQuantity).toBe(1);
  });

  it("lines add: mixed rollback preserves the other relative transaction", async () => {
    store.hydrate(
      makeCartState({
        lines: [lineWithMerchandise("line-1", 2, VARIANT_123)],
        totalQuantity: 2,
      }),
    );

    const promiseA = mockUpdateCart({
      lines: [
        { merchandiseId: VARIANT_123, quantity: 1 },
        { merchandiseId: VARIANT_456, quantity: 2 },
      ],
    });

    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
    expect(store.getState().data.totalQuantity).toBe(5);

    const promiseB = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_456, quantity: 1 }],
    });
    expect(store.getState().data.totalQuantity).toBe(6);

    resolveUpdate(0, {
      cart: null,
      userErrors: [
        {
          code: "INVALID",
          message: "Existing line rejected",
          field: ["input", "lines", "0", "merchandiseId"],
        },
        {
          code: "INVALID",
          message: "Unknown merchandise rejected",
          field: ["input", "lines", "1", "merchandiseId"],
        },
      ],
    });
    await promiseA;

    expect(getCartLines(store.getState().data)[0].quantity).toBe(2);
    expect(store.getState().data.totalQuantity).toBe(3);
    expect(store.getState().errors.lines.get("line-1")?.userErrors).toHaveLength(1);
    expect(store.getState().errors.cart.userErrors).toHaveLength(1);

    resolveUpdate(
      1,
      serverResult({
        totalQuantity: 3,
        lines: [
          {
            id: "line-1",
            quantity: 2,
            cost: { totalAmount: { amount: "20", currencyCode: "USD" } },
          },
          {
            id: "line-new",
            quantity: 1,
            cost: { totalAmount: { amount: "10", currencyCode: "USD" } },
          },
        ],
      }),
    );
    await promiseB;

    expect(store.getState().data.totalQuantity).toBe(3);
  });

  it("lines add: matched line rolled back to baseline when cart is null", async () => {
    store.hydrate(
      makeCartState({
        lines: [lineWithMerchandise("line-1", 2, VARIANT_123)],
        totalQuantity: 2,
      }),
    );

    const externalPromise = mockUpdateCart({
      lines: [{ merchandiseId: VARIANT_123, quantity: 3 }],
    });

    expect(getCartLines(store.getState().data)[0].quantity).toBe(5);
    expect(store.getState().pending.lines).toContain("line-1");

    resolveUpdate(0, {
      cart: null,
      userErrors: [{ code: "INVALID", message: "Bad", field: ["lines", "0"] }],
    });
    await externalPromise;

    expect(getCartLines(store.getState().data)[0].quantity).toBe(2);
    expect(store.getState().pending.lines).toEqual(new Set());
    expect(store.getState().data.totalQuantity).toBe(2);
    expect(store.getState().errors.lines.get("line-1")?.userErrors).toEqual([
      { code: "INVALID", message: "Bad", field: ["lines", "0"] },
    ]);
  });

  it("lines update: cart: null rolls back quantity to baseline and surfaces line errors", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const externalPromise = mockUpdateCart({ lines: [{ id: "line-1", quantity: 10 }] });
    expect(getCartLines(store.getState().data)[0].quantity).toBe(10);
    expect(store.getState().pending.lines).toContain("line-1");

    resolveUpdate(0, {
      cart: null,
      userErrors: [{ code: "INVALID", message: "Line bad", field: ["lines", "0"] }],
    });
    await externalPromise;

    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
    expect(store.getState().pending.lines).not.toContain("line-1");
    expect(store.getState().errors.lines.get("line-1")?.userErrors).toHaveLength(1);
  });

  it("lines remove: cart: null restores the optimistically-removed line", async () => {
    store.hydrate(
      makeCartState({
        lines: [makeLine({ id: "line-1", quantity: 3 })],
        totalQuantity: 3,
      }),
    );

    const externalPromise = mockUpdateCart({ lines: [{ id: "line-1", quantity: 0 }] });
    expect(getCartLines(store.getState().data)).toHaveLength(0);

    resolveUpdate(0, {
      cart: null,
      userErrors: [{ code: "INVALID", message: "Cannot remove", field: ["lines", "0"] }],
    });
    await externalPromise;

    expect(getCartLines(store.getState().data)).toHaveLength(1);
    expect(getCartLines(store.getState().data)[0].id).toBe("line-1");
    expect(getCartLines(store.getState().data)[0].quantity).toBe(3);
    expect(store.getState().pending.lines).toEqual(new Set());
  });

  it("discount: cart: null rolls back to baseline and surfaces discount errors", async () => {
    store.hydrate(
      makeCartState({
        discountCodes: [{ code: "ORIGINAL", applicable: true }],
      }),
    );

    const externalPromise = mockUpdateCart({ discountCodes: ["NEW"] });
    expect(store.getState().data.discountCodes.map((d) => d.code)).toEqual(["NEW"]);
    expect(store.getState().pending.discountCodes.size).toBeGreaterThan(0);

    resolveUpdate(0, {
      cart: null,
      userErrors: [{ code: "INVALID", message: "Bad code", field: ["discountCodes", "0"] }],
    });
    await externalPromise;

    expect(store.getState().data.discountCodes).toEqual([{ code: "ORIGINAL", applicable: true }]);
    expect(store.getState().pending.discountCodes).toEqual(new Set());
    expect(store.getState().errors.discountCodes.get("NEW")?.userErrors).toHaveLength(1);
  });

  it("note: cart: null rolls back to baseline and surfaces note errors", async () => {
    store.hydrate(
      makeCartState({
        note: "Original note",
      }),
    );

    const externalPromise = mockUpdateCart({ note: "Bad note" });
    expect(store.getState().data.note).toBe("Bad note");
    expect(store.getState().pending.note).toBe(true);

    resolveUpdate(0, {
      cart: null,
      userErrors: [{ code: "INVALID", message: "Note too long" }],
    });
    await externalPromise;

    expect(store.getState().data.note).toBe("Original note");
    expect(store.getState().pending.note).toBe(false);
    expect(store.getState().errors.note.userErrors).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// handleFormSubmit — add intent
// ---------------------------------------------------------------------------

describe("CartStore.handleFormSubmit — add intent", () => {
  it("calls updateCart with merchandiseId and quantity from form", async () => {
    store.hydrate(makeCartState());

    const event = submitForm(
      { merchandiseId: "gid://shopify/ProductVariant/1", quantity: "2" },
      "intent",
      "add",
    );
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(mockUpdateCart).toHaveBeenCalledTimes(1);
    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 2 }] },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 2,
        cost: { totalAmount: { amount: "20", currencyCode: "USD" } },
        lines: [
          {
            id: "line-new",
            quantity: 2,
            merchandise: { id: "gid://shopify/ProductVariant/1" },
            cost: { totalAmount: { amount: "20", currencyCode: "USD" } },
          },
        ],
        discountCodes: [],
      },
    });

    await promise;
  });

  it("defaults quantity to 1 when field is missing", async () => {
    store.hydrate(makeCartState());

    const event = submitForm({ merchandiseId: "gid://shopify/ProductVariant/1" }, "intent", "add");
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 1,
        cost: {},
        lines: [],
        discountCodes: [],
      },
    });
    await promise;
  });

  it("throws when merchandiseId is missing", async () => {
    store.hydrate(makeCartState());

    const event = submitForm({}, "intent", "add");
    await expect(store.handleFormSubmit(event)).rejects.toThrow("merchandiseId");
  });

  it("forwards sellingPlanId when present", async () => {
    store.hydrate(makeCartState());

    const event = submitForm(
      {
        merchandiseId: "gid://shopify/ProductVariant/1",
        quantity: "1",
        sellingPlanId: "gid://shopify/SellingPlan/1",
      },
      "intent",
      "add",
    );
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(mockUpdateCart).toHaveBeenCalledWith(
      {
        lines: [
          {
            merchandiseId: "gid://shopify/ProductVariant/1",
            quantity: 1,
            sellingPlanId: "gid://shopify/SellingPlan/1",
          },
        ],
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 1,
        cost: {},
        lines: [],
        discountCodes: [],
      },
    });
    await promise;
  });

  it("rapid add form submissions both dispatch updateCart calls", async () => {
    store.hydrate(makeCartState());

    const e1 = submitForm(
      { merchandiseId: "gid://shopify/ProductVariant/1", quantity: "1" },
      "intent",
      "add",
    );
    store.handleFormSubmit(e1);

    const e2 = submitForm(
      { merchandiseId: "gid://shopify/ProductVariant/1", quantity: "3" },
      "intent",
      "add",
    );
    store.handleFormSubmit(e2);
    await nextTick();

    expect(mockUpdateCart).toHaveBeenCalledTimes(2);
    expect(mockUpdateCart.mock.calls[0][0]).toEqual({
      lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
    });
    expect(mockUpdateCart.mock.calls[1][0]).toEqual({
      lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 3 }],
    });
  });

  it("triggers add path when intent is empty but merchandiseId is present", async () => {
    store.hydrate(makeCartState());

    const event = submitForm(
      { merchandiseId: "gid://shopify/ProductVariant/1", quantity: "1" },
      "intent",
      "",
    );
    const promise = store.handleFormSubmit(event);
    await nextTick();

    expect(mockUpdateCart).toHaveBeenCalledWith(
      { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 1,
        cost: {},
        lines: [],
        discountCodes: [],
      },
    });
    await promise;
  });
});

// ---------------------------------------------------------------------------
// Standard Actions readiness
// ---------------------------------------------------------------------------

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve));

function setShopify(value: object) {
  Object.defineProperty(window, "Shopify", { value, configurable: true, writable: true });
}

function exposeActions() {
  const updateCart = createStandardActionsMock();
  setShopify({ actions: { updateCart, getCart: vi.fn() } });
  return updateCart;
}

describe("getShopifyStandardActions", () => {
  afterEach(() => {
    Object.defineProperty(document, "readyState", {
      value: "complete",
      configurable: true,
    });
  });

  it("explains how to add the Standard Actions script when the tag is missing", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    Object.defineProperty(window, "Shopify", {
      value: {},
      configurable: true,
      writable: true,
    });
    resetStandardActionsForTests();

    await expect(getShopifyStandardActions()).rejects.toThrow(
      `include ${SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT}`,
    );
    expect(logger.error).toHaveBeenCalledWith("standard actions setup failed", {
      scope: "cart",
      error: expect.any(Error),
    });
  });

  it("explains that Standard Actions has not loaded when the script tag is present", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    Object.defineProperty(window, "Shopify", {
      value: {},
      configurable: true,
      writable: true,
    });
    const script = document.createElement("script");
    script.type = "application/json";
    script.src = SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT;
    document.head.append(script);
    resetStandardActionsForTests();

    await expect(getShopifyStandardActions()).rejects.toThrow(
      "Ensure the Shopify script tag has loaded before calling cart actions.",
    );
    expect(logger.error).toHaveBeenCalledWith("standard actions setup failed", {
      scope: "cart",
      error: expect.any(Error),
    });
  });

  it("waits for DOMContentLoaded before configuring Standard Actions", async () => {
    const updateCart = createStandardActionsMock();
    const getCart = vi.fn();
    Object.defineProperty(window, "Shopify", {
      value: { actions: { updateCart, getCart } },
      configurable: true,
      writable: true,
    });
    resetStandardActionsForTests();
    Object.defineProperty(document, "readyState", {
      value: "loading",
      configurable: true,
    });

    const actionsPromise = getShopifyStandardActions();
    await Promise.resolve();

    expect(updateCart.configure).not.toHaveBeenCalled();

    document.dispatchEvent(new Event("DOMContentLoaded"));

    await expect(actionsPromise).resolves.toBe(window.Shopify?.actions);
    expect(updateCart.configure).toHaveBeenCalledTimes(1);
  });

  it("logs a failed Standard Actions setup once, however many stores connect", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    setShopify({});
    resetStandardActionsForTests();
    const stores = [createCartStore(), createCartStore()];
    onTestFinished(() => stores.forEach((localStore) => localStore.destroy()));

    // StrictMode-style connect -> destroy -> connect, plus a second store.
    stores[0].connect();
    stores[0].destroy();
    stores[0].connect();
    stores[1].connect();
    await flushMicrotasks();

    const setupFailures = logger.error.mock.calls.filter(
      ([message]) => message === "standard actions setup failed",
    );
    expect(setupFailures).toEqual([
      [
        "standard actions setup failed",
        {
          scope: "cart",
          error: expect.objectContaining({
            message: expect.stringContaining(
              `include ${SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT}`,
            ),
          }),
        },
      ],
    ]);
  });

  describe("while the document is interactive", () => {
    beforeEach(() => {
      Object.defineProperty(document, "readyState", { value: "interactive", configurable: true });
      setShopify({});
      resetStandardActionsForTests();
    });

    it("configures Standard Actions that run before DOMContentLoaded", async () => {
      const actionsPromise = getShopifyStandardActions();
      const settled = vi.fn();
      void actionsPromise.then(settled, settled);
      await flushMicrotasks();
      expect(settled).not.toHaveBeenCalled();

      const updateCart = exposeActions();
      document.dispatchEvent(new Event("DOMContentLoaded"));

      await expect(actionsPromise).resolves.toBe(window.Shopify?.actions);
      expect(updateCart.configure).toHaveBeenCalledTimes(1);
    });

    it("rejects when updateCart can't be configured once the script has run", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      const actionsPromise = getShopifyStandardActions();
      const updateCart = exposeActions();
      updateCart.configure.mockReturnValueOnce(false);
      document.dispatchEvent(new Event("DOMContentLoaded"));

      await expect(actionsPromise).rejects.toThrow(
        "Standard Actions updateCart could not be configured.",
      );
      expect(logger.error).toHaveBeenCalledWith("standard actions setup failed", {
        scope: "cart",
        error: expect.objectContaining({
          message: "Standard Actions updateCart could not be configured.",
        }),
      });
      const retry = getShopifyStandardActions();
      expect(retry).not.toBe(actionsPromise);
      await expect(retry).resolves.toBe(window.Shopify?.actions);
    });

    it("configures Standard Actions that already ran without waiting", async () => {
      const updateCart = exposeActions();

      await expect(getShopifyStandardActions()).resolves.toBe(window.Shopify?.actions);
      expect(updateCart.configure).toHaveBeenCalledTimes(1);
    });

    it("rejects when the script still has not run at window load", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      const script = document.createElement("script");
      script.type = "application/json";
      script.src = SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT;
      document.head.append(script);
      onTestFinished(() => script.remove());

      const actionsPromise = getShopifyStandardActions();
      const settled = vi.fn();
      void actionsPromise.then(settled, settled);
      await flushMicrotasks();
      expect(settled).not.toHaveBeenCalled();

      window.dispatchEvent(new Event("load"));

      await expect(actionsPromise).rejects.toThrow(
        "Ensure the Shopify script tag has loaded before calling cart actions.",
      );
      expect(logger.error).toHaveBeenCalledWith("standard actions setup failed", {
        scope: "cart",
        error: expect.any(Error),
      });
    });
  });

  it("form submissions wait for configured Standard Actions", async () => {
    const updateCart = createStandardActionsMock();
    const getCart = vi.fn();
    Object.defineProperty(window, "Shopify", {
      value: { actions: { updateCart, getCart } },
      configurable: true,
      writable: true,
    });
    resetStandardActionsForTests();
    Object.defineProperty(document, "readyState", {
      value: "loading",
      configurable: true,
    });

    const localStore = createCartStore();
    const event = submitForm({ merchandiseId: "gid://shopify/ProductVariant/1" }, "intent", "add");
    const promise = localStore.handleFormSubmit(event);
    await nextTick();

    expect(updateCart).not.toHaveBeenCalled();

    document.dispatchEvent(new Event("DOMContentLoaded"));

    await vi.waitFor(() => expect(updateCart).toHaveBeenCalledTimes(1));
    expect(updateCart).toHaveBeenCalledWith(
      { lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }] },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    resolveUpdate(0, {
      cart: {
        id: "gid://shopify/Cart/123",
        totalQuantity: 1,
        cost: {},
        lines: [],
        discountCodes: [],
      },
    });
    await promise;
    localStore.destroy();
  });
});

// ---------------------------------------------------------------------------
// Trampoline handler + configureCartEndpoint
// ---------------------------------------------------------------------------

describe("configureCartEndpoint", () => {
  let mockFetch: Mock;

  function triggerConfigure() {
    const line = makeLine({ id: "line-1", quantity: 3 });
    store.hydrate(makeCartState({ lines: [line], totalQuantity: 3 }));
    const event = submitForm({ lineId: "line-1" }, "intent", "increase");
    store.handleFormSubmit(event);
  }

  function extractConfiguredHandler() {
    triggerConfigure();
    if (!configuredUpdateCartHandler) {
      throw new Error("Expected updateCart.configure handler to be installed");
    }
    return configuredUpdateCartHandler;
  }

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(window, "Shopify", {
      value: { actions: { updateCart: mockUpdateCart, getCart: mockGetCart } },
      configurable: true,
      writable: true,
    });
    resetStandardActionsForTests();
  });

  it("configure is called once with a handler when cart sync attaches", () => {
    triggerConfigure();
    expect(configuredUpdateCartHandler).toBeTypeOf("function");
  });

  it("with configureCartEndpoint, handler POSTs to the configured endpoint", async () => {
    configureCartEndpoint("/api/cart");
    const handler = extractConfiguredHandler();

    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ cart: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const defaultHandler = vi.fn();
    const payload = { lines: [{ id: "line-1", quantity: 4 }] };
    await handler(defaultHandler, payload, {});

    expect(defaultHandler).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/cart",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: expect.any(AbortSignal),
      }),
    );

    const fetchBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(fetchBody.lines).toEqual([{ id: "line-1", quantity: 4 }]);
  });

  it("reset does not affect endpoint configuration", async () => {
    configureCartEndpoint("/api/cart");
    const handler = extractConfiguredHandler();
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ cart: null }), { status: 200 }));
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ cart: null }), { status: 200 }));

    store.reset();

    await handler(vi.fn(), { lines: [{ id: "x", quantity: 1 }] });
    expect(mockFetch).toHaveBeenNthCalledWith(2, "/api/cart", expect.anything());
  });

  it("destroy does not affect app endpoint configuration", async () => {
    configureCartEndpoint("/api/cart");
    const handler = extractConfiguredHandler();
    store.destroy();

    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ cart: null }), { status: 200 }));

    await handler(vi.fn(), { lines: [{ id: "x", quantity: 1 }] });
    expect(mockFetch).toHaveBeenCalledWith("/api/cart", expect.anything());
  });

  it("handler includes timeout signal", async () => {
    configureCartEndpoint("/api/cart");
    const handler = extractConfiguredHandler();

    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ cart: null }), { status: 200 }));

    await handler(vi.fn(), { lines: [{ id: "x", quantity: 1 }] });

    const [, init] = mockFetch.mock.calls[0];
    expect(init.signal).toBeDefined();
  });

  it("handler composes caller signal with timeout", async () => {
    configureCartEndpoint("/api/cart");
    const handler = extractConfiguredHandler();

    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ cart: null }), { status: 200 }));

    const callerController = new AbortController();
    await handler(
      vi.fn(),
      { lines: [{ id: "x", quantity: 1 }] },
      { signal: callerController.signal },
    );

    const [, init] = mockFetch.mock.calls[0];
    expect(init.signal).toBeDefined();
  });

  it("handler throws CartNetworkError on non-2xx response", async () => {
    configureCartEndpoint("/api/cart");
    const handler = extractConfiguredHandler();

    mockFetch.mockResolvedValueOnce(new Response("Internal Server Error", { status: 500 }));

    await expect(handler(vi.fn(), { lines: [{ id: "x", quantity: 1 }] })).rejects.toThrow(
      CartNetworkError,
    );
  });

  it("handler rejects with the user errors when a refused first add returns no cart", async () => {
    configureCartEndpoint("/api/cart");
    const handler = extractConfiguredHandler();
    const userErrors = [
      {
        code: "INVALID_MERCHANDISE_LINE",
        field: ["input", "lines", "0", "merchandiseId"],
        message: "The merchandise with id gid://shopify/ProductVariant/1 does not exist.",
      },
    ];
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ cart: null, userErrors, warnings: [] }), { status: 200 }),
    );

    const result = handler(vi.fn(), {
      lines: [{ merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1 }],
    });

    await expect(result).rejects.toThrow(userErrors[0].message);
    await expect(result).rejects.toMatchObject({
      cause: { cartId: null, userErrors, warnings: [] },
    });
  });

  it("same endpoint is a no-op", () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    configureCartEndpoint("/api/cart");
    configureCartEndpoint("/api/cart");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("different endpoint warns and replaces handler", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    configureCartEndpoint("/api/cart");
    configureCartEndpoint("/custom/cart");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("/custom/cart"), {
      scope: "cart",
    });

    const handler = extractConfiguredHandler();
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ cart: null }), { status: 200 }));
    await handler(vi.fn(), { lines: [{ id: "x", quantity: 1 }] });
    expect(mockFetch).toHaveBeenCalledWith("/custom/cart", expect.anything());
  });

  describe("under a locale path prefix", () => {
    const PREFIXED_CART_ENDPOINT = "/fr-ca/api/cart";
    const cart = makeCartState({
      checkoutUrl: "https://example.com/checkouts/1",
      totalQuantity: 1,
      lines: [makeLine({ id: "line-1", quantity: 1 })],
    });

    beforeEach(() => {
      mockFetch.mockImplementation(async () => Response.json({ cart }));
    });

    async function expectRequestTo(endpoint: string, method = "GET") {
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalled());
      for (const [url, init] of mockFetch.mock.calls) {
        expect(url).toBe(endpoint);
        expect(init.method ?? "GET").toBe(method);
      }
    }

    it("loads a new store's cart from the prefixed endpoint", async () => {
      configureCartRequests("/fr-ca");
      const localStore = createCartStore();
      localStore.connect();

      await expectRequestTo(PREFIXED_CART_ENDPOINT);
      localStore.destroy();
    });

    it("fetches the cart from the prefixed endpoint", async () => {
      configureCartRequests("/fr-ca");

      await store.fetch();

      await expectRequestTo(PREFIXED_CART_ENDPOINT);
    });

    it("refreshes the cart from the prefixed endpoint", async () => {
      configureCartRequests("/fr-ca");
      store.hydrate(cart);

      store.refresh();

      await expectRequestTo(PREFIXED_CART_ENDPOINT);
    });

    it("refreshes the checkout URL from the prefixed endpoint when consent loads", async () => {
      configureCartRequests("/fr-ca");
      store.hydrate(cart);

      document.dispatchEvent(new CustomEvent(CONSENT_TRACKING_API_LOADED_EVENT));

      await expectRequestTo(PREFIXED_CART_ENDPOINT);
    });

    it("posts cart changes to the prefixed endpoint", async () => {
      configureCartRequests("/fr-ca");
      const handler = extractConfiguredHandler();

      await handler(vi.fn(), { lines: [{ id: "line-1", quantity: 2 }] });

      await expectRequestTo(PREFIXED_CART_ENDPOINT, "POST");
    });

    it("keeps an endpoint that the app configured, without a warning", async () => {
      const logger = createTestLogger();
      configureLogging({ logger });
      configureCartEndpoint("/storefront/cart");
      configureCartRequests("/fr-ca");

      await store.fetch();

      await expectRequestTo("/fr-ca/storefront/cart");
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("updates quantity inputs in forms that post to the prefixed endpoint", () => {
      configureCartRequests("/fr-ca");
      const form = document.createElement("form");
      form.setAttribute("action", PREFIXED_CART_ENDPOINT);
      form.innerHTML =
        '<input type="hidden" name="lineId" value="line-1" /><input name="quantity" value="1" />';
      document.body.append(form);

      store.hydrate(makeCartState({ lines: [makeLine({ id: "line-1", quantity: 3 })] }));

      expect(form.querySelector<HTMLInputElement>('input[name="quantity"]')?.value).toBe("3");
      form.remove();
    });
  });
});
