import type {
  CartActionError,
  ShopifyStandardActions,
  UpdateCartOptions,
  UpdateCartPayload,
  UpdateCartResult,
} from "../../../vendor/standard-actions";
import type {
  CartAttributesUpdateEvent,
  CartAttributesUpdateResult,
  CartDiscountUpdateEvent,
  CartDiscountUpdateResult,
  CartLinesUpdateEvent,
  CartLinesUpdateResult,
  CartNoteUpdateEvent,
  CartNoteUpdateResult,
} from "../../../vendor/standard-events";
import type { CartErrorCode, CartWarningCode } from "../../graphql/generated/storefront-api-types";
import { getLogger } from "../logging";
import { createObservable } from "../observable";
import {
  CONSENT_TRACKING_API_LOADED_EVENT,
  SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT,
  VISITOR_CONSENT_COLLECTED_EVENT,
} from "../shopify-scripts/index";
import { applyI18nPathPrefix } from "../standard-routes/path";
import { getCartAttributeFormEntries } from "./form";
import { DEFAULT_MINIMUM_QUANTITY, sanitizeQuantity } from "./quantity";
import type {
  CartCost,
  CartData,
  CartErrorGroup,
  CartLine,
  CartNetworkEntry,
  CartState,
  CartUserError,
  CartWarning,
} from "./state";
import { createCartState, createEmptyCartState, createEmptyErrorGroup } from "./state";
import { syncQuantityInputs } from "./sync-quantity-inputs";

const log = getLogger("cart");

interface CartResponse extends CartData {
  id: string;
  cost: CartCost;
  checkoutUrl?: string | null;
}

type CartMutationResult =
  | UpdateCartResult
  | CartAttributesUpdateResult
  | CartLinesUpdateResult
  | CartDiscountUpdateResult
  | CartNoteUpdateResult;

type StandardEventCart = NonNullable<CartMutationResult["cart"]>;
type CartActionFailure = CartActionError["cause"];
type VendorUserError = NonNullable<CartActionFailure["userErrors"]>[number];
type VendorWarning = NonNullable<CartActionFailure["warnings"]>[number];
type KeyResult = string | string[] | undefined;
type ErrorProjector = (state: CartState, timestampMs: number) => CartState;
type AddError = (project: ErrorProjector, keys?: string[]) => void;
type LineRecoveryUpdate = {
  prior: CartLine | undefined;
  server: CartLine;
  merged: CartLine;
};
type TransactionSettlementOptions = {
  mergeServerCart: boolean;
  adoptQuantityLines(cart: CartData, requested: ChangeLineQuantityPayload[]): CartData;
  adoptServerLines(cart: CartData): CartData;
  reconcileLineRecovery(updates: LineRecoveryUpdate[], removedIds?: string[]): void;
  ownsKey(key: string): boolean;
  requestRevalidation(): void;
  recordLineSettlement(lineId: string): void;
  isLineSuperseded(lineId: string): boolean;
  hasPendingLineOwner(lineId: string): boolean;
  overlapsCartLoad: boolean;
  hasPendingAddForLine(merchandiseId: string, line: CartLine): boolean;
};
type UpdateCartTransport = (
  payload: UpdateCartPayload,
  options?: UpdateCartOptions,
) => Promise<UpdateCartResult>;

const OPTIMISTIC_LINE_ID_PREFIX = "optimistic:";
const LINE_KEY_PREFIX = "line:";
const MERCHANDISE_KEY_PREFIX = "merchandise:";
const DISCOUNT_KEY_PREFIX = "discount:";
const NOTE_KEY = "note";
const ATTRIBUTES_KEY = "attributes";
const DISCOUNT_CODES_KEY = "discount-codes";
const REVALIDATION_ERROR_KEY = "cart-revalidation";
const TRANSACTION_EVENT_TOKEN_KEY = "__shopifyHydrogenCartTransaction";
const DEFAULT_ADD_QUANTITY = 1;
const NOOP = () => {};
const EMPTY_QUANTITY = 0;
const FNV1A_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_PRIME = 0x01000193;
const CART_REVALIDATION_ERROR_MESSAGE =
  "Something went wrong refreshing your cart. Please try again.";
const DEFAULT_CART_ENDPOINT = "/api/cart";

/** The timeout in milliseconds for cart loads and mutations. */
export const STANDARD_ACTION_TIMEOUT_IN_MS = 30_000;

/**
 * The error that a cart load or cart change throws when your cart endpoint responds with a non-2xx status. Read `status` to handle specific failures.
 *
 * Without a cart endpoint from `configureCartEndpoint`, cart requests fail with other error types.
 *
 * @publicDocs
 */
export class CartNetworkError extends Error {
  /** The HTTP status code that the cart endpoint returned. */
  readonly status: number;

  /** Always `CartNetworkError`. */
  declare name: string;
  /** Always `"Something went wrong updating your cart. Please try again."`, including for a failed cart load. */
  declare message: string;
  /** The stack trace, when the JavaScript runtime records one. */
  declare stack?: string;

  constructor(status: number) {
    super("Something went wrong updating your cart. Please try again.");
    this.name = "CartNetworkError";
    this.status = status;
  }
}

/**
 * Holds the customer's cart and runs cart changes in any framework. In React, `CartProvider` creates the store for you.
 *
 * The store shows line and discount code changes before the server responds, then updates the cart from each server response. Cart costs change only when the server responds.
 *
 * Cart changes start from cart form submissions or from Standard Actions `shopify:cart:*` events. Cart changes need the Standard Actions script, which `ShopifyScripts` adds to the page. Cart loads and changes time out after 30 seconds.
 *
 * @example
 * ```ts
 * const store = createCartStore({
 *   initialData: { cart: loaderData.cart },
 * });
 *
 * store.connect();
 *
 * const unsubscribe = store.subscribe((state) => {
 *   renderCart(state.data);
 * });
 *
 * store.destroy();
 * ```
 */
export type CartStore = {
  /**
   * Starts handling cart events, and loads the cart when you created the store without initial data. Repeated calls have no effect. During server rendering, the method does nothing.
   */
  connect(): void;

  /** Stops the store. Cancels in-flight cart requests and stops handling cart events. */
  destroy(): void;

  /** Replaces the store's cart with a different cart that the server loaded. The method ignores data for the cart that the store already holds, and ignores data while a cart change request is in flight. Changes that wait for a cart load to finish show on top of the new cart and are then sent to it. */
  hydrate(data: CartData): void;

  /** Returns the current cart state, including changes that the server hasn't confirmed yet. */
  getState(): CartState;

  /**
   * Calls the listener on every state change and returns a function that removes the listener. The method works with React's `useSyncExternalStore`.
   *
   * @param listener - The function that receives each new state.
   */
  subscribe(listener: (state: CartState) => void): () => void;

  /**
   * Loads the full cart from the server.
   *
   * The promise rejects when the load fails, with a `CartNetworkError` when your cart endpoint returns a non-2xx status.
   */
  fetch(): Promise<void>;

  /**
   * Reloads the cart after a cart change that skipped the store, such as a server action. When the store has no cart yet, the method picks up the cart that the server created.
   *
   * A failed reload adds an entry to the network errors in the cart state.
   */
  refresh(): void;

  /** Clears the cart data and errors and cancels in-flight cart requests. After you connect the store, the method also loads the cart again when the store held a cart. */
  reset(): void;

  /**
   * Runs the cart change that a cart form submission describes. Pass the form's submit event, and call `event.preventDefault()` to stop the browser's own form submission. The method connects the store when you haven't connected it.
   *
   * The submit button's value sets the change: `add`, `increase`,
   * `decrease`, `remove`, `set`, `discount-apply`, `discount-remove`,
   * `note-update`, or `attributes-update`. A button without a value adds
   * the line when the form has a `merchandiseId` field. A `set` with an empty or
   * zero quantity removes the line. When your cart fragment selects the variant's
   * available quantity, the store caps a `set` quantity at that number.
   *
   * The promise rejects with a type error when the event target isn't a form or
   * the event has no submitter. The promise rejects with an error when the button's
   * value isn't a recognized change, or when the form lacks a required field
   * such as the line ID.
   */
  handleFormSubmit(event: SubmitEvent, eventDetail?: Record<string, unknown>): Promise<void>;
};

/** The store action that reloads the cart after a cart change outside the store. */
export type CartActions = Pick<CartStore, "refresh">;

/** The cart that the server loaded for the first render. */
type CartInitialData<TData extends CartData = CartData> = {
  /** The loaded cart, or `null` when the server found no cart. */
  cart: TData | null;
  /** Load errors from the server. The store ignores the errors. */
  errors?: Array<{ message: string }>;
};

/** Options for creating a cart store. */
export type CreateCartStoreOptions<TData extends CartData = CartData> = {
  /**
   * The cart that the server loaded, or a promise of the cart for streamed data.
   *
   * Pass the `data` property of the cart GET handler's result. A `null` cart
   * tells the store that no cart exists yet. Without initial data, the store starts empty and loads the cart when you call `connect()`.
   */
  initialData?: CartInitialData<TData> | PromiseLike<CartInitialData<TData>>;
};

type AddLinePayload = {
  merchandiseId: string;
  quantity: number;
  attributes?: AddLineAttribute[];
  sellingPlanId?: string;
};
type AddLineIdentity = Pick<AddLinePayload, "merchandiseId" | "attributes" | "sellingPlanId">;
type AddLineAttribute = { key: string; value: string };
type LineAttribute = { key: string; value: string | null };

type AddToCartPayload = {
  lines: AddLinePayload[];
  products: Array<Record<string, unknown>>;
  eventDetail?: Record<string, unknown>;
};

type ChangeLineQuantityPayload = {
  lineId: string;
  quantity: number;
};

type ChangeLinesQuantityPayload = {
  lines: ChangeLineQuantityPayload[];
};

type SetDiscountCodesPayload = {
  discountCodes: string[];
};

type SetNotePayload = {
  note: string;
};

type SetAttributesPayload = {
  attributes: Array<{ key: string; value: string }>;
};

type TransactionDefinition<TPayload> = {
  payload: TPayload;
  // Only `add_to_cart` reads `cartId`: an add made without a cart joins the cart the store has
  // by the time the request is sent.
  transport(
    payload: TPayload,
    signal: AbortSignal,
    updateCart: UpdateCartTransport,
    cartId?: string,
  ): Promise<UpdateCartResult>;
  projectPayload(state: CartState, payload: TPayload, ownsKey: (key: string) => boolean): CartState;
  projectPromise(
    state: CartState,
    result: CartMutationResult,
    payload: TPayload,
    addError: AddError,
    options: TransactionSettlementOptions,
  ): CartState;
  getSignalKeys?(state: CartState, payload: TPayload): KeyResult;
  getPendingKeys?(state: CartState, payload: TPayload): KeyResult;
  getErrorKeys?(state: CartState, payload: TPayload): KeyResult;
  removeSupersededPayload?(older: TPayload, successful: TPayload): TPayload | undefined;
  // A held payload that restates cart data was built on the settled cart `from`. When the store
  // adopts the cart `to` before sending it, this moves the payload onto `to`. Without it, the
  // payload replays unchanged.
  rebasePayload?(payload: TPayload, from: CartState, to: CartState): TPayload;
};

function defineTransactionTypes<const TPayloads extends Record<string, unknown>>(definitions: {
  [TType in keyof TPayloads]: TransactionDefinition<TPayloads[TType]>;
}): { [TType in keyof TPayloads]: TransactionDefinition<TPayloads[TType]> } {
  return definitions;
}

type TransactionRegistry = typeof CART_TRANSACTION_TYPES;
type TransactionType = keyof TransactionRegistry;
type TransactionPayload<TType extends TransactionType> = TransactionRegistry[TType]["payload"];

function getTransactionDefinition<TType extends TransactionType>(
  type: TType,
): TransactionDefinition<TransactionPayload<TType>> {
  return CART_TRANSACTION_TYPES[type] as TransactionDefinition<TransactionPayload<TType>>;
}

type TransactionOwner = {
  controller: AbortController;
  token: object;
};

type PendingTransaction = {
  id: number;
  sequence: number;
  generation: number;
  type: TransactionType;
  payload: unknown;
  signalKeys: string[];
  pendingKeys: string[];
  errorKeys: string[];
  requiresRevalidation: boolean;
  overlapsCartLoad: boolean;
  owner: TransactionOwner | null;
  promise: PromiseLike<CartMutationResult>;
  projectPayload(state: CartState, ownsKey: (key: string) => boolean): CartState;
  projectPromise(
    state: CartState,
    result: CartMutationResult,
    addError: AddError,
    ownsKey: (key: string) => boolean,
    requestRevalidation: () => void,
  ): CartState;
  trimAfter(successful: PendingTransaction): PendingTransaction | undefined;
  rebaseOnto(from: CartState, to: CartState): PendingTransaction;
  send(
    signal: AbortSignal,
    updateCart: UpdateCartTransport,
    cartId?: string,
  ): Promise<UpdateCartResult>;
};

type ProjectedError = {
  keys: string[];
  lineAliases?: Map<string, string>;
  project(state: CartState): CartState;
};

type ActiveCartLoad = {
  /** Rejects when the load fails. `fetch()` returns it. */
  promise: Promise<void>;
  /** Published as `CartState.readyPromise`. Never rejects. */
  readyPromise: Promise<void>;
  resolveReadyPromise: () => void;
};

type ActiveCartRevalidation = {
  // Null for a discovery load (no local cart to target).
  cartId: string | null;
  controller: AbortController;
  generation: number;
  mutationRevision: number;
  promise: Promise<void>;
};

type CartRevalidation = {
  requested: boolean;
  preserveLineCosts?: boolean;
  hasDeferredLines?: boolean;
  needsLineCosts?: Set<string>;
  needsDiscountAllocations?: Set<string>;
  active: ActiveCartRevalidation | null;
  visible: boolean;
};

type DeferredCartMutation = {
  promise: Promise<CartMutationResult>;
  resolve(result: CartMutationResult): void;
  reject(error: unknown): void;
};

/** A projected change whose request the store has not sent yet. */
type HeldTransport = {
  deferred: DeferredCartMutation;
  generation: number;
  owner: TransactionOwner | null;
  // An add made while the store had no cart ID. It must not start while another add is creating
  // the cart, and it joins the cart the store has by then.
  awaitsCartId: boolean;
};

type TransportGate = {
  held: HeldTransport[];
  /** The add that is creating the cart. */
  creatingCart: HeldTransport | null;
};

type TransactionReservation = {
  signalKeys: string[];
  pendingKeys: string[];
  errorKeys: string[];
  owner: TransactionOwner | null;
};

type ExpectedTransactionEvent = {
  token: string;
};

type TransactionIdentity = Pick<
  PendingTransaction,
  | "id"
  | "sequence"
  | "generation"
  | "owner"
  | "signalKeys"
  | "requiresRevalidation"
  | "overlapsCartLoad"
> & { pendingKeys?: string[]; errorKeys?: string[] };

type CartStoreContext = {
  observable: ReturnType<typeof createObservable<CartState>>;
  settled: CartState;
  transactions: PendingTransaction[];
  projectedErrors: ProjectedError[];
  observedPromises: Set<PromiseLike<CartMutationResult>>;
  activeMutationTransports: Set<PromiseLike<CartMutationResult>>;
  expectedEvents: ExpectedTransactionEvent[];
  nextTransactionId: number;
  generation: number;
  lifecycleController: AbortController;
  keyedOwners: Map<string, TransactionOwner>;
  activeCartLoad: ActiveCartLoad | null;
  revalidation: CartRevalidation;
  mutationRevision: number;
  transportGate: TransportGate;
  cartSyncAttached: boolean;
  revalidateOnConnect: boolean;
  loadOnConnect: boolean;
  lastSnapshotSequence: number;
};

const settledLineSequencesByStore = new WeakMap<CartStoreContext, Map<string, number>>();

function getSettledLineSequences(store: CartStoreContext): Map<string, number> {
  let sequences = settledLineSequencesByStore.get(store);
  if (!sequences) {
    sequences = new Map();
    settledLineSequencesByStore.set(store, sequences);
  }
  return sequences;
}

type CartEventHandlers = {
  lines: EventListener;
  discount: EventListener;
  note: EventListener;
  attributes: EventListener;
};

// The cart route as the app configured it: without a locale prefix under the framework cart
// providers, already prefixed without them. Requests go to `getCartRequestUrl()`.
let configuredCartEndpoint: string | null = null;
// The locale path prefix of the document. The framework cart providers set it in the browser
// only, so server renders for different locales never share it. A document has one cart
// provider, as it has one Standard Actions `updateCart` handler: the last provider to mount
// decides where the document's cart requests go.
let cartPathPrefix: string | undefined;
let hasConfiguredUpdateCart = false;
let standardActionsPromise: Promise<ShopifyStandardActions> | null = null;
// Set once Standard Actions has loaded, so a change can send its request in the task that made it.
let standardActions: ShopifyStandardActions | null = null;
const connectedCartStores = new Set<CartStoreContext>();
let cartConsentListenerAttached = false;

function getLines(cart: CartData): CartLine[] {
  return cart.lines.nodes;
}

function setLines<TData extends CartData>(cart: TData, lines: CartLine[]): TData {
  if (cart.lines.nodes === lines) return cart;
  return { ...cart, lines: { ...cart.lines, nodes: lines } };
}

function reconcileCartLines<TData extends CartData>(cart: TData, lines: CartLine[]): TData {
  const currentLines = getLines(cart);
  if (currentLines === lines) return cart;

  // Preserve quantities outside the loaded lines connection by applying only its visible delta.
  const currentLoadedQuantity = currentLines.reduce(
    (total, line) => total + line.quantity,
    EMPTY_QUANTITY,
  );
  const nextLoadedQuantity = lines.reduce((total, line) => total + line.quantity, EMPTY_QUANTITY);
  const totalQuantity = cart.totalQuantity + nextLoadedQuantity - currentLoadedQuantity;
  return setLines({ ...cart, totalQuantity }, lines);
}

function normalizeKeys(keys: KeyResult): string[] {
  if (keys === undefined) return [];
  return typeof keys === "string" ? [keys] : [...new Set(keys)];
}

function lineKey(lineId: string): string {
  return `${LINE_KEY_PREFIX}${lineId}`;
}

function compareAttributes(left: LineAttribute, right: LineAttribute): number {
  if (left.key !== right.key) return left.key < right.key ? -1 : 1;
  if (left.value === null) return right.value === null ? 0 : -1;
  if (right.value === null) return 1;
  if (left.value !== right.value) return left.value < right.value ? -1 : 1;
  return 0;
}

function normalizeAttributes<TAttribute extends LineAttribute>(
  attributes: readonly TAttribute[] | undefined,
): TAttribute[] {
  if (!attributes?.length) return [];
  return attributes.toSorted(compareAttributes);
}

function sameAttributes(
  left: readonly LineAttribute[] | undefined,
  right: readonly LineAttribute[] | undefined,
): boolean {
  const normalizedLeft = normalizeAttributes(left);
  const normalizedRight = normalizeAttributes(right);
  if (normalizedLeft.length !== normalizedRight.length) return false;
  return normalizedLeft.every(
    (attribute, index) =>
      attribute.key === normalizedRight[index].key &&
      attribute.value === normalizedRight[index].value,
  );
}

function hashString(value: string): string {
  let hash = FNV1A_OFFSET_BASIS;
  for (const character of value) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, FNV1A_PRIME);
  }
  return (hash >>> 0).toString(36);
}

function merchandiseKey(line: AddLineIdentity): string {
  return `${MERCHANDISE_KEY_PREFIX}${JSON.stringify({
    merchandiseId: line.merchandiseId,
    sellingPlanId: line.sellingPlanId ?? null,
    attributes: normalizeAttributes(line.attributes),
  })}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isAttribute(value: unknown): value is AddLineAttribute {
  return isRecord(value) && typeof value.key === "string" && typeof value.value === "string";
}

function parseMerchandiseKey(key: string): AddLineIdentity | undefined {
  if (!key.startsWith(MERCHANDISE_KEY_PREFIX)) return undefined;
  const value = key.slice(MERCHANDISE_KEY_PREFIX.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed) || typeof parsed.merchandiseId !== "string") return undefined;
  if (parsed.sellingPlanId !== null && typeof parsed.sellingPlanId !== "string") return undefined;
  if (!Array.isArray(parsed.attributes) || !parsed.attributes.every(isAttribute)) return undefined;
  const attributes = normalizeAttributes(parsed.attributes);
  return {
    merchandiseId: parsed.merchandiseId,
    ...(parsed.sellingPlanId ? { sellingPlanId: parsed.sellingPlanId } : {}),
    ...(attributes.length > 0 ? { attributes } : {}),
  };
}

function optimisticLineId(line: AddLineIdentity): string {
  const sellingPlanSuffix = line.sellingPlanId ? `:${line.sellingPlanId}` : "";
  const attributes = normalizeAttributes(line.attributes);
  const attributesSuffix =
    attributes.length > 0 ? `:${hashString(JSON.stringify(attributes))}` : "";
  return `${OPTIMISTIC_LINE_ID_PREFIX}${line.merchandiseId}${sellingPlanSuffix}${attributesSuffix}`;
}

function cartResponseFromStandardEvent(cart: StandardEventCart): CartResponse {
  const response = cart as unknown as CartResponse;
  const lines = Array.isArray(cart.lines) ? cart.lines : response.lines.nodes;
  const connection = Array.isArray(cart.lines)
    ? { nodes: lines as CartLine[] }
    : { ...response.lines, nodes: lines as CartLine[] };
  return { ...response, lines: connection };
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function shallowEqualRecord(left: object, right: object): boolean {
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  if (leftKeys.length !== Object.keys(rightRecord).length) return false;
  return leftKeys.every((key) => Object.is(leftRecord[key], rightRecord[key]));
}

function reuseLineReferences(previous: CartLine[], next: CartLine[]): CartLine[] {
  const previousById = new Map(previous.map((line) => [line.id, line]));
  let changed = previous.length !== next.length;
  const shared = next.map((line, index) => {
    const prior = previousById.get(line.id);
    const value = prior && shallowEqualRecord(prior, line) ? prior : line;
    if (previous[index] !== value) changed = true;
    return value;
  });
  return changed ? shared : previous;
}

function sameSet<T>(left: Set<T>, right: Set<T>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function reuseVisibleReferences(previous: CartState, next: CartState): CartState {
  const lines = reuseLineReferences(getLines(previous.data), getLines(next.data));
  const dataWithLines = setLines(next.data, lines);
  const data = shallowEqualRecord(previous.data, dataWithLines) ? previous.data : dataWithLines;
  const pendingLines = sameSet(previous.pending.lines, next.pending.lines)
    ? previous.pending.lines
    : next.pending.lines;
  const pendingDiscountCodes = sameSet(previous.pending.discountCodes, next.pending.discountCodes)
    ? previous.pending.discountCodes
    : next.pending.discountCodes;
  const nextPending = {
    lines: pendingLines,
    note: next.pending.note,
    attributes: next.pending.attributes,
    discountCodes: pendingDiscountCodes,
    cost: next.pending.cost,
  };
  const pending = shallowEqualRecord(previous.pending, nextPending)
    ? previous.pending
    : nextPending;

  if (
    previous.data === data &&
    previous.loading === next.loading &&
    previous.readyPromise === next.readyPromise &&
    previous.revalidating === next.revalidating &&
    previous.errors === next.errors &&
    previous.pending === pending
  ) {
    return previous;
  }

  return { ...next, data, pending };
}

// Only batches stop projecting lines a newer change superseded, so only they drop those keys.
function getVisiblePendingKeys(store: CartStoreContext, transaction: PendingTransaction): string[] {
  if (transaction.type !== "change_lines_quantity") return transaction.pendingKeys;
  const ownedKeys = getOwnedSignalKeys(store, transaction);
  return transaction.pendingKeys.filter(
    (key) => !transaction.signalKeys.includes(key) || ownedKeys.includes(key),
  );
}

// An add's placeholder line is gone once the add replays onto a line the load brought.
function isReplacedPlaceholderKey(state: CartState, key: string): boolean {
  if (!key.startsWith(`${LINE_KEY_PREFIX}${OPTIMISTIC_LINE_ID_PREFIX}`)) return false;
  const lineId = key.slice(LINE_KEY_PREFIX.length);
  return !getLines(state.data).some((line) => line.id === lineId);
}

function derivePending(store: CartStoreContext, state: CartState): CartState["pending"] {
  const lines = new Set<string>();
  const discountCodes = new Set<string>();
  let note = false;
  let attributes = false;
  let cost = false;

  for (const transaction of store.transactions) {
    for (const key of getVisiblePendingKeys(store, transaction)) {
      if (isReplacedPlaceholderKey(state, key)) continue;
      if (key === NOTE_KEY) note = true;
      if (key === ATTRIBUTES_KEY) attributes = true;
      if (key.startsWith(LINE_KEY_PREFIX)) {
        lines.add(key.slice(LINE_KEY_PREFIX.length));
        cost = true;
      }
      if (key.startsWith(DISCOUNT_KEY_PREFIX)) {
        discountCodes.add(key.slice(DISCOUNT_KEY_PREFIX.length));
        cost = true;
      }
      const addition = parseMerchandiseKey(key);
      if (!addition) continue;
      const line = findLineForAddition(getLines(state.data), addition);
      if (line) lines.add(line.id);
      cost = true;
    }
  }

  return { lines, note, attributes, discountCodes, cost };
}

function projectVisibleState(store: CartStoreContext): CartState {
  let state = store.settled;
  for (const transaction of store.transactions) {
    const ownedKeys = getOwnedSignalKeys(store, transaction);
    state = transaction.projectPayload(state, (key) => ownedKeys.includes(key));
  }
  state = { ...state, pending: derivePending(store, state) };
  for (const error of store.projectedErrors) {
    state = error.project(state);
    if (error.lineAliases) {
      const lines = remapLineErrorMap(state.errors.lines, error.lineAliases);
      state = { ...state, errors: { ...state.errors, lines } };
    }
  }
  if (store.revalidation.visible) state = { ...state, revalidating: true };
  if (store.activeCartLoad) state = { ...state, readyPromise: store.activeCartLoad.readyPromise };
  return state;
}

function publishVisibleState(
  store: CartStoreContext,
  visible: CartState = projectVisibleState(store),
): void {
  const previous = store.observable.state;
  const next = reuseVisibleReferences(previous, visible);
  // The server publishes state too, when streamed initial data resolves, and has no inputs to sync.
  const cartRequestUrl =
    previous === next || typeof document === "undefined" ? null : getCartRequestUrl();
  if (cartRequestUrl) {
    const previousLines = new Map(getLines(previous.data).map((line) => [line.id, line]));
    const changedQuantities = getLines(next.data)
      .filter((line) => previousLines.get(line.id)?.quantity !== line.quantity)
      .map((line) => ({ id: line.id, quantity: line.quantity }));
    if (changedQuantities.length > 0) {
      syncQuantityInputs(changedQuantities, cartRequestUrl);
    }
  }
  store.observable.setState(next);
}

function normalizeErrorKey(key: string): string {
  if (!key.startsWith(LINE_KEY_PREFIX)) return key;
  const lineId = key.slice(LINE_KEY_PREFIX.length);
  return lineId.startsWith(OPTIMISTIC_LINE_ID_PREFIX) ? key : lineKey(getBaseLineId(lineId));
}

function sharesKey(left: string[], right: string[]): boolean {
  const rightKeys = new Set(right.map(normalizeErrorKey));
  return left.some((key) => rightKeys.has(normalizeErrorKey(key)));
}

function clearProjectedErrors(store: CartStoreContext, keys: string[]): void {
  if (keys.length === 0) return;
  store.projectedErrors = store.projectedErrors.filter((error) => !sharesKey(error.keys, keys));
}

function addProjectedError(
  store: CartStoreContext,
  keys: string[],
  projector: ErrorProjector,
): void {
  const timestampMs = Date.now();
  store.projectedErrors.push({
    keys,
    project: (state) => projector(state, timestampMs),
  });
}

function createOwner(store: CartStoreContext, keys: string[]): TransactionOwner | null {
  if (keys.length === 0) return null;
  const owner = { controller: new AbortController(), token: {} };
  for (const key of keys) {
    store.keyedOwners.get(key)?.controller.abort();
    store.keyedOwners.set(key, owner);
  }
  return owner;
}

function getOwnedSignalKeys(store: CartStoreContext, transaction: PendingTransaction): string[] {
  if (!transaction.owner) return transaction.signalKeys;
  return transaction.signalKeys.filter(
    (key) => store.keyedOwners.get(key)?.token === transaction.owner?.token,
  );
}

function releaseSignalKeys(store: CartStoreContext, transaction: PendingTransaction): void {
  if (!transaction.owner) return;
  for (const key of transaction.signalKeys) {
    if (store.keyedOwners.get(key)?.token === transaction.owner.token) {
      store.keyedOwners.delete(key);
    }
  }
}

function getErrorGroup(map: Map<string, CartErrorGroup>, key: string): CartErrorGroup {
  const existing = map.get(key);
  if (existing) return existing;
  const group = createEmptyErrorGroup();
  map.set(key, group);
  return group;
}

function toCartUserError(error: VendorUserError): CartUserError {
  return {
    code: (error.code as CartErrorCode) ?? null,
    message: error.message,
    ...(error.field ? { field: error.field } : {}),
  };
}

function toCartWarning(warning: VendorWarning): CartWarning {
  return {
    code: (warning.code as CartWarningCode) ?? ("UNKNOWN" as CartWarningCode),
    message: warning.message,
  };
}

function findFieldIndex(field: string[] | undefined, ...keys: string[]): number | undefined {
  if (!field) return undefined;
  const index = field.findIndex(
    (part, fieldIndex) => keys.includes(part) && /^\d+$/.test(field[fieldIndex + 1] ?? ""),
  );
  return index === -1 ? undefined : Number(field[index + 1]);
}

function isCartLineId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("gid://shopify/CartLine/");
}

function groupLineErrors(
  failure: CartActionFailure | undefined,
  lineIds: string[],
  resolveLineId: (target: string) => string = (target) => target,
): { lines: Map<string, CartErrorGroup>; cart: CartErrorGroup } {
  const lines = new Map<string, CartErrorGroup>();
  const cart = createEmptyErrorGroup();

  for (const error of failure?.userErrors ?? []) {
    const lineIndex = findFieldIndex(error.field, "lines", "lineIds");
    const lineId = lineIndex === undefined ? undefined : lineIds[lineIndex];
    const group = lineId ? getErrorGroup(lines, resolveLineId(lineId)) : cart;
    group.userErrors.push(toCartUserError(error));
  }

  for (const warning of failure?.warnings ?? []) {
    const group = isCartLineId(warning.target)
      ? getErrorGroup(lines, resolveLineId(warning.target))
      : cart;
    group.warnings.push(toCartWarning(warning));
  }

  return { lines, cart };
}

function isDiscountWarning(code: string | undefined): boolean {
  return typeof code === "string" && code.startsWith("DISCOUNT_");
}

function addDiscountWarning(
  codes: Map<string, CartErrorGroup>,
  cart: CartErrorGroup,
  warning: VendorWarning,
  nonApplicableCodes: string[],
): void {
  if (!isDiscountWarning(warning.code) || nonApplicableCodes.length === 0) {
    cart.warnings.push(toCartWarning(warning));
    return;
  }
  for (const code of nonApplicableCodes) {
    getErrorGroup(codes, code).warnings.push(toCartWarning(warning));
  }
}

function groupDiscountErrors(
  failure: CartActionFailure | undefined,
  discountCodes: string[],
  resolvedDiscountCodes?: Array<{ code: string; applicable: boolean }>,
): { discountCodes: Map<string, CartErrorGroup>; cart: CartErrorGroup } {
  const codes = new Map<string, CartErrorGroup>();
  const cart = createEmptyErrorGroup();

  for (const error of failure?.userErrors ?? []) {
    const codeIndex = findFieldIndex(error.field, "discountCodes");
    const code = codeIndex === undefined ? undefined : discountCodes[codeIndex];
    const group = code ? getErrorGroup(codes, code) : cart;
    group.userErrors.push(toCartUserError(error));
  }

  const nonApplicableCodes =
    resolvedDiscountCodes?.filter((code) => !code.applicable).map((code) => code.code) ?? [];
  for (const warning of failure?.warnings ?? []) {
    addDiscountWarning(codes, cart, warning, nonApplicableCodes);
  }

  return { discountCodes: codes, cart };
}

function groupAttributeErrors(
  failure: CartActionFailure | undefined,
  attributes: CartData["attributes"],
): { attributes: Map<string, CartErrorGroup>; cart: CartErrorGroup } {
  const attributeErrors = new Map<string, CartErrorGroup>();
  const cart = createEmptyErrorGroup();

  for (const error of failure?.userErrors ?? []) {
    const attributeIndex = findFieldIndex(error.field, "attributes");
    const key = attributeIndex === undefined ? undefined : attributes[attributeIndex]?.key;
    const group = key ? getErrorGroup(attributeErrors, key) : cart;
    group.userErrors.push(toCartUserError(error));
  }
  for (const warning of failure?.warnings ?? []) cart.warnings.push(toCartWarning(warning));
  return { attributes: attributeErrors, cart };
}

function toCartErrorGroup(failure: CartActionFailure | undefined): CartErrorGroup {
  return {
    userErrors: (failure?.userErrors ?? []).map(toCartUserError),
    warnings: (failure?.warnings ?? []).map(toCartWarning),
  };
}

function extractCartActionFailure(error: unknown): CartActionFailure | undefined {
  const cause = (error as CartActionError | null)?.cause;
  return Array.isArray(cause?.userErrors) || Array.isArray(cause?.warnings) ? cause : undefined;
}

function createNetworkEntry(error: unknown): CartNetworkEntry {
  if (error instanceof CartNetworkError) {
    return { message: error.message, status: error.status };
  }
  return {
    message: error instanceof Error ? error.message : "Cart update failed",
  };
}

function mergeErrorGroups(left: CartErrorGroup, right: CartErrorGroup): CartErrorGroup {
  return {
    userErrors: [...left.userErrors, ...right.userErrors],
    warnings: [...left.warnings, ...right.warnings],
  };
}

function writeNetworkError(state: CartState, error: unknown, timestampMs: number): CartState {
  return {
    ...state,
    errors: {
      ...state.errors,
      network: [...state.errors.network, createNetworkEntry(error)],
      networkUpdatedAt: timestampMs,
      lastUpdatedAt: timestampMs,
    },
  };
}

function projectLineErrors(
  state: CartState,
  failure: CartActionFailure | undefined,
  lineIds: string[],
  timestampMs: number,
  resolveLineId?: (target: string) => string,
): CartState {
  if (!failure) return state;
  return writeLineErrors(state, groupLineErrors(failure, lineIds, resolveLineId), timestampMs);
}

function writeLineErrors(
  state: CartState,
  grouped: { lines: Map<string, CartErrorGroup>; cart: CartErrorGroup },
  timestampMs: number,
): CartState {
  return {
    ...state,
    errors: {
      ...state.errors,
      lines: new Map([...state.errors.lines, ...grouped.lines]),
      cart: mergeErrorGroups(state.errors.cart, grouped.cart),
      linesUpdatedAt: timestampMs,
      cartUpdatedAt: timestampMs,
      lastUpdatedAt: timestampMs,
    },
  };
}

function projectDiscountErrors(
  state: CartState,
  failure: CartActionFailure | undefined,
  discountCodes: string[],
  timestampMs: number,
  resolvedDiscountCodes?: Array<{ code: string; applicable: boolean }>,
): CartState {
  if (!failure) return state;
  const grouped = groupDiscountErrors(failure, discountCodes, resolvedDiscountCodes);
  return {
    ...state,
    errors: {
      ...state.errors,
      discountCodes: new Map([...state.errors.discountCodes, ...grouped.discountCodes]),
      cart: mergeErrorGroups(state.errors.cart, grouped.cart),
      discountCodesUpdatedAt: timestampMs,
      cartUpdatedAt: timestampMs,
      lastUpdatedAt: timestampMs,
    },
  };
}

function projectNoteErrors(
  state: CartState,
  failure: CartActionFailure | undefined,
  timestampMs: number,
): CartState {
  if (!failure) return state;
  return {
    ...state,
    errors: {
      ...state.errors,
      note: toCartErrorGroup(failure),
      noteUpdatedAt: timestampMs,
      lastUpdatedAt: timestampMs,
    },
  };
}

function projectAttributeErrors(
  state: CartState,
  failure: CartActionFailure | undefined,
  attributes: CartData["attributes"],
  timestampMs: number,
): CartState {
  if (!failure) return state;
  const grouped = groupAttributeErrors(failure, attributes);
  return {
    ...state,
    errors: {
      ...state.errors,
      attributes: new Map([...state.errors.attributes, ...grouped.attributes]),
      cart: mergeErrorGroups(state.errors.cart, grouped.cart),
      attributesUpdatedAt: timestampMs,
      cartUpdatedAt: timestampMs,
      lastUpdatedAt: timestampMs,
    },
  };
}

function extractProductDetails(
  detail: Record<string, unknown> | undefined,
): Array<Record<string, unknown>> {
  const products = detail?.products;
  if (!Array.isArray(products)) return [];
  return products.filter(
    (product): product is Record<string, unknown> =>
      typeof product === "object" &&
      product !== null &&
      "id" in product &&
      typeof product.id === "string",
  );
}

function getLineSellingPlanId(line: CartLine): string | undefined {
  return line.sellingPlanAllocation?.sellingPlan.id;
}

function hasKnownLineIdentity(line: CartLine): boolean {
  return Object.hasOwn(line, "attributes") && Object.hasOwn(line, "sellingPlanAllocation");
}

function hasAdditionIdentityDetails(addition: AddLineIdentity): boolean {
  return (
    addition.sellingPlanId !== undefined || normalizeAttributes(addition.attributes).length > 0
  );
}

function lineIdentityMatchesAddition(line: CartLine, addition: AddLineIdentity): boolean {
  if (getLineSellingPlanId(line) !== addition.sellingPlanId) return false;
  return sameAttributes(line.attributes, addition.attributes);
}

function lineMatchesAddition(line: CartLine, addition: AddLineIdentity): boolean {
  if (line.id === optimisticLineId(addition)) return true;
  if (line.merchandise?.id !== addition.merchandiseId) return false;
  if (!hasKnownLineIdentity(line)) return !hasAdditionIdentityDetails(addition);
  return lineIdentityMatchesAddition(line, addition);
}

function findLineForAddition(lines: CartLine[], addition: AddLineIdentity): CartLine | undefined {
  return lines.find((line) => lineMatchesAddition(line, addition));
}

function findAvailableLineForAddition(
  lines: CartLine[],
  addition: AddLineIdentity,
  usedLineIds: Set<string>,
): CartLine | undefined {
  return lines.find((line) => !usedLineIds.has(line.id) && lineMatchesAddition(line, addition));
}

function hasOmittedAdditionIdentity(addition: AddLineIdentity): boolean {
  return addition.sellingPlanId === undefined && addition.attributes === undefined;
}

function getAmbiguousOmittedMerchandiseIds(additions: AddLineIdentity[]): Set<string> {
  const counts = new Map<string, number>();
  for (const addition of additions) {
    if (!hasOmittedAdditionIdentity(addition)) continue;
    counts.set(addition.merchandiseId, (counts.get(addition.merchandiseId) ?? 0) + 1);
  }
  const ambiguous = new Set<string>();
  for (const [merchandiseId, count] of counts) {
    if (count > 1) ambiguous.add(merchandiseId);
  }
  return ambiguous;
}

function isAmbiguousOmittedAddition(
  addition: AddLineIdentity,
  ambiguousMerchandiseIds: Set<string>,
): boolean {
  return (
    hasOmittedAdditionIdentity(addition) && ambiguousMerchandiseIds.has(addition.merchandiseId)
  );
}

function getBaseLineId(id: string): string {
  const queryIndex = id.indexOf("?");
  return queryIndex === -1 ? id : id.slice(0, queryIndex);
}

function sameLineIdentity(left: CartLine, right: CartLine): boolean {
  if (!left.merchandise?.id || left.merchandise.id !== right.merchandise?.id) return false;
  if (!hasKnownLineIdentity(left) || !hasKnownLineIdentity(right)) return false;
  if (getLineSellingPlanId(left) !== getLineSellingPlanId(right)) return false;
  return sameAttributes(left.attributes, right.attributes);
}

function mapExistingCurrentLines(
  currentLines: CartLine[],
  serverLines: CartLine[],
): Map<string, CartLine> {
  const existingByServerId = new Map<string, CartLine>();
  const claimedCurrentLines = new Set<CartLine>();
  const claim = (predicate: (currentLine: CartLine, serverLine: CartLine) => boolean): void => {
    for (const serverLine of serverLines) {
      if (existingByServerId.has(serverLine.id)) continue;
      const match = currentLines.find(
        (line) => !claimedCurrentLines.has(line) && predicate(line, serverLine),
      );
      if (!match) continue;
      existingByServerId.set(serverLine.id, match);
      claimedCurrentLines.add(match);
    }
  };

  claim((currentLine, serverLine) => currentLine.id === serverLine.id);
  claim(
    (currentLine, serverLine) => getBaseLineId(currentLine.id) === getBaseLineId(serverLine.id),
  );
  claim((currentLine, serverLine) => sameLineIdentity(currentLine, serverLine));
  return existingByServerId;
}

function canMatchOverlappingAddition(
  responseLine: CartLine,
  enrichedLine: CartLine,
  addition: AddLinePayload,
  existingLine: CartLine | undefined,
): boolean {
  if (enrichedLine.quantity > (existingLine?.quantity ?? 0) + addition.quantity) return false;
  if (existingLine && responseLine.id === existingLine.id) return true;
  return Boolean(responseLine.merchandise?.id) && lineMatchesAddition(responseLine, addition);
}

function matchExactResponseLines(
  serverLines: CartLine[],
  responseLinesById: Map<string, CartLine>,
  existingByServerId: Map<string, CartLine>,
  additions: AddLinePayload[],
  matches: Array<CartLine | undefined>,
  usedLineIds: Set<string>,
  hasPendingAddForLine: (merchandiseId: string, line: CartLine) => boolean,
  shouldMatch: (addition: AddLinePayload) => boolean,
): void {
  for (const [index, addition] of additions.entries()) {
    if (matches[index] || !shouldMatch(addition)) continue;
    const line = findAvailableLineForAddition(serverLines, addition, usedLineIds);
    if (!line) continue;
    if (
      hasPendingAddForLine(addition.merchandiseId, line) &&
      !canMatchOverlappingAddition(
        responseLinesById.get(line.id) ?? line,
        line,
        addition,
        existingByServerId.get(line.id),
      )
    ) {
      continue;
    }
    matches[index] = line;
    usedLineIds.add(line.id);
  }
}

function findUniqueNewResponseLineForAddition(
  existingByServerId: Map<string, CartLine>,
  serverLines: CartLine[],
  additions: AddLineIdentity[],
  matches: Array<CartLine | undefined>,
  addition: AddLineIdentity,
  usedLineIds: Set<string>,
): CartLine | undefined {
  if (!hasOmittedAdditionIdentity(addition)) return undefined;

  const candidates = serverLines.filter(
    (line) =>
      !usedLineIds.has(line.id) &&
      !existingByServerId.has(line.id) &&
      line.merchandise?.id === addition.merchandiseId,
  );
  const sameMerchandiseAdditions = additions.filter(
    (candidate, candidateIndex) =>
      matches[candidateIndex] === undefined && candidate.merchandiseId === addition.merchandiseId,
  );
  return candidates.length === 1 && sameMerchandiseAdditions.length === 1
    ? candidates[0]
    : undefined;
}

function canInferOverlappingSingleLine(
  line: CartLine,
  addition: AddLinePayload,
  existingLine: CartLine | undefined,
): boolean {
  return (
    hasOmittedAdditionIdentity(addition) &&
    !hasKnownLineIdentity(line) &&
    line.quantity <= (existingLine?.quantity ?? 0) + addition.quantity
  );
}

function canInferResponseLineForAddition(
  line: CartLine,
  addition: AddLinePayload,
  existingLine?: CartLine,
  hasPendingAdd = false,
): boolean {
  if (line.merchandise?.id && line.merchandise.id !== addition.merchandiseId) return false;
  if (hasPendingAdd) return canInferOverlappingSingleLine(line, addition, existingLine);
  if (!hasKnownLineIdentity(line)) return true;
  if (!hasOmittedAdditionIdentity(addition)) return lineIdentityMatchesAddition(line, addition);
  return !existingLine || line.quantity > existingLine.quantity;
}

function hasUnchangedOmittedMatch(
  existingByServerId: Map<string, CartLine>,
  additions: AddLineIdentity[],
  matches: Array<CartLine | undefined>,
): boolean {
  return matches.some(
    (line, index) =>
      line &&
      hasOmittedAdditionIdentity(additions[index]) &&
      existingByServerId.get(line.id)?.quantity === line.quantity,
  );
}

function inferSingleResponseLineForAddition(
  existingByServerId: Map<string, CartLine>,
  serverLines: CartLine[],
  additions: AddLinePayload[],
  matches: Array<CartLine | undefined>,
  usedLineIds: Set<string>,
  ambiguousMerchandiseIds: Set<string>,
  hasPendingAddForLine: (merchandiseId: string, line: CartLine) => boolean,
): void {
  const unmatched = matches.flatMap((line, index) => (line ? [] : [index]));
  if (unmatched.length !== 1) return;
  const unmatchedAddition = additions[unmatched[0]];
  if (isAmbiguousOmittedAddition(unmatchedAddition, ambiguousMerchandiseIds)) return;

  const newLines = serverLines.filter(
    (line) => !usedLineIds.has(line.id) && !existingByServerId.has(line.id),
  );
  if (
    newLines.length === 1 &&
    !hasPendingAddForLine(unmatchedAddition.merchandiseId, newLines[0]) &&
    canInferResponseLineForAddition(newLines[0], unmatchedAddition)
  ) {
    // An unchanged plain line can match an add whose attributes were omitted.
    // The new line could belong to that add rather than the last unmatched one.
    if (
      !newLines[0].merchandise?.id &&
      hasUnchangedOmittedMatch(existingByServerId, additions, matches)
    ) {
      return;
    }
    matches[unmatched[0]] = newLines[0];
    return;
  }

  if (
    additions.length === 1 &&
    serverLines.length === 1 &&
    canInferResponseLineForAddition(
      serverLines[0],
      additions[0],
      existingByServerId.get(serverLines[0].id),
      hasPendingAddForLine(additions[0].merchandiseId, serverLines[0]),
    )
  ) {
    matches[0] = serverLines[0];
  }
}

function matchResponseLinesForAdditions(
  serverLines: CartLine[],
  responseLines: CartLine[],
  additions: AddLinePayload[],
  existingByServerId: Map<string, CartLine>,
  currentLines: CartLine[],
  hasPendingAddForLine: (merchandiseId: string, line: CartLine) => boolean,
): Array<CartLine | undefined> {
  const matches = Array<CartLine | undefined>(additions.length).fill(undefined);
  const usedLineIds = new Set<string>();
  const responseLinesById = new Map(responseLines.map((line) => [line.id, line]));
  const ambiguousMerchandiseIds = getAmbiguousOmittedMerchandiseIds(additions);

  // Resolve complete identities first so an incomplete event cannot steal a line
  // that a later addition can match exactly.
  matchExactResponseLines(
    serverLines,
    responseLinesById,
    existingByServerId,
    additions,
    matches,
    usedLineIds,
    hasPendingAddForLine,
    (addition) => !hasOmittedAdditionIdentity(addition),
  );
  matchExactResponseLines(
    serverLines,
    responseLinesById,
    existingByServerId,
    additions,
    matches,
    usedLineIds,
    hasPendingAddForLine,
    (addition) =>
      hasOmittedAdditionIdentity(addition) &&
      !isAmbiguousOmittedAddition(addition, ambiguousMerchandiseIds),
  );

  // Standard Actions currently omits attributes and sellingPlanId from add
  // events. When that leaves an addition with no identity details, a unique
  // new line for its merchandise is still an unambiguous match unless another
  // pending add for that line can still replay onto it.
  for (const [index, addition] of additions.entries()) {
    if (matches[index] || isAmbiguousOmittedAddition(addition, ambiguousMerchandiseIds)) continue;
    const line = findUniqueNewResponseLineForAddition(
      existingByServerId,
      serverLines,
      additions,
      matches,
      addition,
      usedLineIds,
    );
    if (!line || hasPendingAddForLine(addition.merchandiseId, line)) continue;
    matches[index] = line;
    usedLineIds.add(line.id);
  }

  inferSingleResponseLineForAddition(
    existingByServerId,
    serverLines,
    additions,
    matches,
    usedLineIds,
    ambiguousMerchandiseIds,
    hasPendingAddForLine,
  );
  if (existingByServerId.size === currentLines.length) return matches;

  // A sparse line with a new ID may be a renamed item. Leave it unclaimed
  // for revalidation rather than showing both IDs or guessing its errors.
  const accounted = new Set(existingByServerId.values());
  const missing = currentLines.filter((line) => !accounted.has(line));
  return matches.map((line, index) => {
    if (!line || existingByServerId.has(line.id)) return line;
    if (line.merchandise?.id && hasKnownLineIdentity(line)) return line;
    const variant = additions[index].merchandiseId;
    return missing.some((old) => !old.merchandise?.id || old.merchandise.id === variant)
      ? undefined
      : line;
  });
}

function withAdditionMerchandise(
  line: CartLine,
  addition: AddLineIdentity,
  products: Array<Record<string, unknown>>,
): CartLine {
  if (line.merchandise) return line;
  const product = products.find((candidate) => candidate.id === addition.merchandiseId);
  if (!product) return line;
  const { price: _price, ...merchandise } = product;
  return {
    ...line,
    merchandise: merchandise as unknown as CartLine["merchandise"],
  };
}

function replaceOrPrependLine(
  lines: CartLine[],
  previous: CartLine | undefined,
  next: CartLine,
): CartLine[] {
  if (previous) return lines.map((line) => (line === previous ? next : line));
  if (lines.some((line) => line.id === next.id)) {
    return lines.map((line) => (line.id === next.id ? next : line));
  }
  return [next, ...lines];
}

type AddResponseMergeContext = {
  currentLines: CartLine[];
  responseLines: CartLine[];
  serverLines: CartLine[];
  payload: AddToCartPayload;
  matchedServerLines: Array<CartLine | undefined>;
  existingByServerId: Map<string, CartLine>;
  retainedLineIds: Map<string, string>;
  recoveryUpdates: LineRecoveryUpdate[];
  mergeServerCart: boolean;
  hasErrors: boolean;
  recordLineSettlement(lineId: string): void;
  isLineSuperseded(lineId: string): boolean;
  hasPendingLineOwner(lineId: string): boolean;
  overlapsCartLoad: boolean;
  hasPendingAddForLine(merchandiseId: string, line: CartLine): boolean;
};

function hasSingleUnidentifiedUnclaimedLine(
  context: AddResponseMergeContext,
  appliedServerIds: Set<string>,
): boolean {
  let singleIndex: number | undefined;
  for (const [index, responseLine] of context.responseLines.entries()) {
    if (appliedServerIds.has(responseLine.id)) continue;
    const previous = context.existingByServerId.get(responseLine.id);
    if (previous && responseLine.quantity === previous.quantity) continue;
    if (singleIndex !== undefined) return false;
    singleIndex = index;
  }
  if (singleIndex === undefined) return false;
  const candidate = context.responseLines[singleIndex];
  if (context.existingByServerId.has(candidate.id) && context.responseLines.length > 1) {
    return false;
  }
  return !context.serverLines[singleIndex].merchandise?.id;
}

function getUnclaimedSparseMerchandiseId(
  additions: AddLineIdentity[],
  matchedServerLines: Array<CartLine | undefined>,
  existingByServerId: Map<string, CartLine>,
): string | undefined {
  let merchandiseId: string | undefined;
  let unmatchedCount = 0;
  for (const [index, addition] of additions.entries()) {
    const matched = matchedServerLines[index];
    if (matched) {
      if (
        hasOmittedAdditionIdentity(addition) &&
        existingByServerId.get(matched.id)?.quantity === matched.quantity
      ) {
        return undefined;
      }
      continue;
    }
    if (!hasOmittedAdditionIdentity(addition)) return undefined;
    if (merchandiseId && merchandiseId !== addition.merchandiseId) return undefined;
    merchandiseId = addition.merchandiseId;
    unmatchedCount += 1;
  }
  return unmatchedCount >= 2 ? merchandiseId : undefined;
}

function resolveUnclaimedSparseMerchandiseId(
  context: AddResponseMergeContext,
  appliedServerIds: Set<string>,
): string | undefined {
  if (!context.mergeServerCart || context.hasErrors) return undefined;
  if (!hasSingleUnidentifiedUnclaimedLine(context, appliedServerIds)) return undefined;
  return getUnclaimedSparseMerchandiseId(
    context.payload.lines,
    context.matchedServerLines,
    context.existingByServerId,
  );
}

function couldBeRenamedMissingLine(line: CartLine, missing: CartLine[], variant: string): boolean {
  const hasCompleteLine = Boolean(line.merchandise?.id && hasKnownLineIdentity(line));
  return missing.some((old) => {
    if (old.merchandise?.id && old.merchandise.id !== variant) return false;
    // When both lines carry complete identity, mapExistingCurrentLines already paired identical items.
    return !hasCompleteLine || !old.merchandise?.id || !hasKnownLineIdentity(old);
  });
}

function findUnclaimedAddLineAddition(
  responseLine: CartLine,
  enriched: CartLine,
  previous: CartLine | undefined,
  omittedByMerchandise: Map<string, AddLineIdentity>,
  missing: CartLine[],
  sparseMerchandiseId: string | undefined,
): AddLineIdentity | undefined {
  if (previous && responseLine.quantity === previous.quantity) return undefined;
  const variant = enriched.merchandise?.id ?? sparseMerchandiseId;
  const addition = variant ? omittedByMerchandise.get(variant) : undefined;
  if (!addition || !variant) return undefined;
  if (!previous && couldBeRenamedMissingLine(responseLine, missing, variant)) return undefined;
  return addition;
}

function recordAddLineSettlement(
  context: AddResponseMergeContext,
  previous: CartLine | undefined,
  settledLine: CartLine,
  serverLineId?: string,
): void {
  if (context.hasErrors && settledLine.quantity === previous?.quantity) return;
  context.recordLineSettlement(settledLine.id);
  if (serverLineId) context.recordLineSettlement(serverLineId);
  if (previous) context.recordLineSettlement(previous.id);
}

function collectUnclaimedOmittedAdditions(
  additions: AddLineIdentity[],
): Map<string, AddLineIdentity> {
  const omittedByMerchandise = new Map<string, AddLineIdentity>();
  for (const addition of additions) {
    if (hasOmittedAdditionIdentity(addition) && !omittedByMerchandise.has(addition.merchandiseId)) {
      omittedByMerchandise.set(addition.merchandiseId, addition);
    }
  }
  return omittedByMerchandise;
}

function mergeUnclaimedAddResponseLines(
  lines: CartLine[],
  context: AddResponseMergeContext,
  appliedServerIds: Set<string>,
): CartLine[] {
  if (context.overlapsCartLoad) return lines;
  const omittedByMerchandise = collectUnclaimedOmittedAdditions(context.payload.lines);
  if (omittedByMerchandise.size === 0) return lines;

  const accounted = new Set(context.existingByServerId.values());
  const missing = context.currentLines.filter((line) => !accounted.has(line));
  const sparseMerchandiseId = resolveUnclaimedSparseMerchandiseId(context, appliedServerIds);

  let nextLines = lines;
  for (const [index, responseLine] of context.responseLines.entries()) {
    if (appliedServerIds.has(responseLine.id)) continue;
    const previous = context.existingByServerId.get(responseLine.id);
    const enriched = context.serverLines[index];
    const addition = findUnclaimedAddLineAddition(
      responseLine,
      enriched,
      previous,
      omittedByMerchandise,
      missing,
      sparseMerchandiseId,
    );
    if (
      !addition ||
      isAddLineSuperseded(responseLine.id, previous, context.isLineSuperseded) ||
      context.hasPendingAddForLine(addition.merchandiseId, enriched)
    ) {
      continue;
    }
    const next = previous
      ? responseLine
      : withAdditionMerchandise(responseLine, addition, context.payload.products);
    nextLines = applyMergedAddLine(
      nextLines,
      context,
      previous,
      mergeServerLine(previous, next),
      responseLine,
    );
  }
  return nextLines;
}

function isAddLineSuperseded(
  serverLineId: string,
  previous: CartLine | undefined,
  isLineSuperseded: (lineId: string) => boolean,
): boolean {
  return isLineSuperseded(serverLineId) || (previous ? isLineSuperseded(previous.id) : false);
}

function findPreviousAddLine(
  lines: CartLine[],
  responseLinesById: Map<string, CartLine>,
  accountedCurrentLines: Set<CartLine>,
  existingByServerId: Map<string, CartLine>,
  serverLine: CartLine,
  addition: AddLineIdentity,
): CartLine | undefined {
  return (
    existingByServerId.get(serverLine.id) ??
    lines.find(
      (line) =>
        !responseLinesById.has(line.id) &&
        !accountedCurrentLines.has(line) &&
        (!hasKnownLineIdentity(line) || !hasKnownLineIdentity(serverLine)) &&
        lineMatchesAddition(line, addition),
    )
  );
}

function getRetainedAddLineId(
  serverLineId: string,
  previous: CartLine | undefined,
  isLineSuperseded: (lineId: string) => boolean,
  hasPendingLineOwner: (lineId: string) => boolean,
): string {
  if (!previous || previous.id === serverLineId) return serverLineId;
  return hasPendingLineOwner(previous.id) ||
    isAddLineSuperseded(serverLineId, previous, isLineSuperseded)
    ? previous.id
    : serverLineId;
}

function applyMergedAddLine(
  lines: CartLine[],
  context: AddResponseMergeContext,
  previous: CartLine | undefined,
  merged: CartLine,
  serverLine: CartLine,
): CartLine[] {
  const retainedId = getRetainedAddLineId(
    serverLine.id,
    previous,
    context.isLineSuperseded,
    context.hasPendingLineOwner,
  );
  const settledLine = merged.id === retainedId ? merged : { ...merged, id: retainedId };
  const nextLines = replaceOrPrependLine(lines, previous, settledLine);
  context.retainedLineIds.set(serverLine.id, retainedId);
  context.recoveryUpdates.push({
    prior: previous,
    server: serverLine.id === retainedId ? serverLine : { ...serverLine, id: retainedId },
    merged: settledLine,
  });
  recordAddLineSettlement(context, previous, settledLine, serverLine.id);
  return nextLines;
}

function mergeAddResponseLines(context: AddResponseMergeContext): CartLine[] {
  const { currentLines, responseLines, payload, matchedServerLines, existingByServerId } = context;
  let lines = currentLines;
  const responseLinesById = new Map(responseLines.map((line) => [line.id, line]));
  const accountedCurrentLines = new Set(existingByServerId.values());
  const appliedServerIds = new Set<string>();

  for (const [index, addition] of payload.lines.entries()) {
    // Use the original response so product details can still fill missing merchandise.
    const matched = matchedServerLines[index];
    const serverLine = matched && responseLinesById.get(matched.id);
    if (!serverLine) continue;

    const previous = findPreviousAddLine(
      lines,
      responseLinesById,
      accountedCurrentLines,
      existingByServerId,
      serverLine,
      addition,
    );
    if (isAddLineSuperseded(serverLine.id, previous, context.isLineSuperseded)) {
      if (previous) context.retainedLineIds.set(serverLine.id, previous.id);
      appliedServerIds.add(serverLine.id);
      continue;
    }
    const next = withAdditionMerchandise(serverLine, addition, payload.products);
    lines = applyMergedAddLine(
      lines,
      context,
      previous,
      mergeServerLine(previous, next),
      serverLine,
    );
    appliedServerIds.add(serverLine.id);
  }

  return mergeUnclaimedAddResponseLines(lines, context, appliedServerIds);
}

function resolveAddLineIds(
  currentLines: CartLine[],
  serverLines: CartLine[],
  additions: AddLineIdentity[],
  matchedServerLines: Array<CartLine | undefined>,
  existingByServerId: Map<string, CartLine>,
): string[] {
  const claimedLineIds = new Set(matchedServerLines.flatMap((line) => (line ? [line.id] : [])));
  const excludedCurrentLineIds = new Set(claimedLineIds);
  for (const existing of existingByServerId.values()) {
    excludedCurrentLineIds.add(existing.id);
  }
  const ambiguousMerchandiseIds = getAmbiguousOmittedMerchandiseIds(additions);
  for (const line of serverLines) {
    if (claimedLineIds.has(line.id) || !line.merchandise?.id) continue;
    const existing = existingByServerId.get(line.id);
    if (!existing || existing.quantity !== line.quantity) {
      ambiguousMerchandiseIds.add(line.merchandise.id);
    }
  }
  return additions.map((addition, index) => {
    if (isAmbiguousOmittedAddition(addition, ambiguousMerchandiseIds)) return "";
    const serverLine = matchedServerLines[index];
    if (serverLine) return serverLine.id;
    return findAvailableLineForAddition(currentLines, addition, excludedCurrentLineIds)?.id ?? "";
  });
}

function findLineIdByBaseIds(cartLines: CartLine[], candidateIds: string[]): string | undefined {
  for (const candidateId of candidateIds) {
    const baseId = getBaseLineId(candidateId);
    const match = cartLines.find((line) => getBaseLineId(line.id) === baseId);
    if (match) return match.id;
  }
  return undefined;
}

function resolveAddErrorLineId(
  target: string,
  cartLines: CartLine[],
  retainedLineIds: Map<string, string>,
  existingByServerId: Map<string, CartLine>,
): string {
  const retainedId = retainedLineIds.get(target);
  const existingId = existingByServerId.get(target)?.id;
  const candidates = [target, retainedId, existingId].filter((id): id is string => Boolean(id));
  const exactMatch = candidates.find((id) => cartLines.some((line) => line.id === id));
  return (
    exactMatch ?? findLineIdByBaseIds(cartLines, candidates) ?? retainedId ?? existingId ?? target
  );
}

function shouldRevalidateAddResponse(
  currentLines: CartLine[],
  serverLines: CartLine[],
  matchedServerLines: Array<CartLine | undefined>,
  hasErrors: boolean,
): boolean {
  if (!hasErrors && matchedServerLines.some((line) => !line)) return true;
  const currentLinesById = new Map(currentLines.map((line) => [line.id, line]));
  const claimedLineIds = new Set(matchedServerLines.flatMap((line) => (line ? [line.id] : [])));
  return serverLines.some((line) => {
    if (claimedLineIds.has(line.id)) return false;
    const currentLine = currentLinesById.get(line.id);
    return !currentLine || currentLine.quantity !== line.quantity;
  });
}

function getAddErrorKeys(
  payload: AddToCartPayload,
  lineIds: string[],
  failure: CartActionFailure | undefined,
  resolveLineId: (target: string) => string = (target) => target,
): string[] {
  const keys = new Set(payload.lines.map(merchandiseKey));
  for (const lineId of lineIds) {
    if (!lineId) continue;
    keys.add(lineKey(lineId));
    keys.add(lineKey(resolveLineId(lineId)));
  }
  for (const warning of failure?.warnings ?? []) {
    if (!isCartLineId(warning.target)) continue;
    keys.add(lineKey(warning.target));
    keys.add(lineKey(resolveLineId(warning.target)));
  }
  return [...keys];
}

// Minimal events can omit every cost except the total. A quantity change can cross a
// price break, so only fill in missing fields when the pricing inputs still match.
function mergeQuantityLine(previous: CartLine | undefined, next: CartLine): CartLine {
  const merged = mergeServerLine(previous, next);
  if (!previous || previous.quantity !== next.quantity || variantChanged(previous, next)) {
    return merged;
  }
  if (
    Object.hasOwn(next, "sellingPlanAllocation") &&
    getLineSellingPlanId(previous) !== getLineSellingPlanId(next)
  ) {
    return merged;
  }
  const previousCurrency = previous.cost?.totalAmount?.currencyCode;
  const nextCurrency = next.cost?.totalAmount?.currencyCode;
  if (previousCurrency !== nextCurrency) return merged;
  return { ...merged, cost: { ...previous.cost, ...next.cost } };
}

function variantChanged(previous: CartLine, next: CartLine): boolean {
  return (
    previous.merchandise?.id !== undefined &&
    next.merchandise?.id !== undefined &&
    previous.merchandise.id !== next.merchandise.id
  );
}

function mergeServerLine(previous: CartLine | undefined, next: CartLine): CartLine {
  if (!previous) return next;
  // A swap keeps the line ID but changes the variant; fields from the old variant don't carry over.
  const merchandise =
    next.merchandise && !variantChanged(previous, next)
      ? { ...previous.merchandise, ...next.merchandise }
      : (next.merchandise ?? previous.merchandise);
  return { ...previous, ...next, ...(merchandise ? { merchandise } : {}) };
}

// Keys each line's errors to that line alone, so a later change to one line keeps the others'
// errors. Errors for lines a newer change has superseded are dropped.
function addOwnedLineErrors(
  grouped: ReturnType<typeof groupLineErrors>,
  lineIds: string[],
  ownedLineIds: Set<string>,
  addError: AddError,
): void {
  for (const [lineId, group] of grouped.lines) {
    if (lineIds.includes(lineId) && !ownedLineIds.has(lineId)) continue;
    const lines = new Map([[lineId, group]]);
    addError(
      (current, timestampMs) =>
        writeLineErrors(current, { lines, cart: createEmptyErrorGroup() }, timestampMs),
      [lineKey(lineId)],
    );
  }
  if (grouped.cart.userErrors.length === 0 && grouped.cart.warnings.length === 0) return;
  addError(
    (current, timestampMs) =>
      writeLineErrors(current, { lines: new Map(), cart: grouped.cart }, timestampMs),
    [...ownedLineIds].map(lineKey),
  );
}

function hasProjectedErrors(result: CartActionFailure | undefined): boolean {
  return (result?.userErrors?.length ?? 0) > 0 || (result?.warnings?.length ?? 0) > 0;
}

function transportAddToCart(
  payload: AddToCartPayload,
  signal: AbortSignal,
  updateCart: UpdateCartTransport,
  cartId?: string,
): Promise<UpdateCartResult> {
  return updateCart(
    { ...(cartId && { cartId }), lines: payload.lines },
    {
      signal,
      ...(payload.eventDetail && { event: { detail: payload.eventDetail } }),
    },
  );
}

function projectLineQuantity(state: CartState, payload: ChangeLineQuantityPayload): CartState {
  const previous = getLines(state.data);
  if (!previous.some((line) => line.id === payload.lineId)) return state;
  const lines =
    payload.quantity === 0
      ? previous.filter((line) => line.id !== payload.lineId)
      : previous.map((line) =>
          line.id === payload.lineId ? { ...line, quantity: payload.quantity } : line,
        );
  return { ...state, data: reconcileCartLines(state.data, lines) };
}

function isLineAbsentByBaseId(lines: CartLine[], lineId: string): boolean {
  const baseId = getBaseLineId(lineId);
  return !lines.some((line) => getBaseLineId(line.id) === baseId);
}

function shouldRecordQuantitySettlement(
  lines: CartLine[],
  payload: ChangeLineQuantityPayload,
  prior: CartLine | undefined,
  matching: CartLine | undefined,
  accepted: boolean,
): boolean {
  if (matching) return prior !== undefined && (accepted || matching.quantity !== prior.quantity);
  return accepted && payload.quantity === 0 && isLineAbsentByBaseId(lines, payload.lineId);
}

// A response can return a line under another ID (Standard Actions may add a `?cart=` suffix), so a
// missing line only confirms removal for an accepted removal. Otherwise revalidate to pick up its
// new ID. Until then, a line the server accepted keeps its requested quantity, since the response's
// totals already include it. A line the response reports a problem for keeps its previous state,
// because the server may have rejected or adjusted the change.
function settleLineQuantity(
  state: CartState,
  serverLines: CartLine[],
  payload: ChangeLineQuantityPayload,
  requestRevalidation: () => void,
  accepted: boolean,
  recordLineSettlement: (lineId: string) => void,
  updates: LineRecoveryUpdate[],
  removedIds: string[],
): CartState {
  const previous = getLines(state.data);
  const prior = previous.find((line) => line.id === payload.lineId);
  const matching = serverLines.find((line) => line.id === payload.lineId);
  if (!matching && (payload.quantity > 0 || !accepted)) {
    requestRevalidation();
    if (!accepted) return state;
    if (prior) recordLineSettlement(payload.lineId);
    return projectLineQuantity(state, payload);
  }
  if (!matching && accepted) removedIds.push(payload.lineId);
  const lines = matching
    ? previous.map((line) => {
        if (line.id !== payload.lineId) return line;
        const merged = mergeServerLine(line, matching);
        updates.push({ prior: line, server: matching, merged });
        return merged;
      })
    : previous.filter((line) => line.id !== payload.lineId);
  if (shouldRecordQuantitySettlement(lines, payload, prior, matching, accepted)) {
    recordLineSettlement(payload.lineId);
  }
  return { ...state, data: reconcileCartLines(state.data, lines) };
}

function recordAdoptedQuantitySettlements(
  serverLines: CartLine[],
  requested: ChangeLineQuantityPayload[],
  isAccepted: (lineId: string) => boolean,
  recordLineSettlement: (lineId: string) => void,
): void {
  for (const line of serverLines) {
    if (isAccepted(line.id)) recordLineSettlement(line.id);
  }
  for (const { lineId, quantity } of requested) {
    if (quantity === 0 && isAccepted(lineId) && isLineAbsentByBaseId(serverLines, lineId)) {
      recordLineSettlement(lineId);
    }
  }
}

function settleSingleLineQuantity(
  state: CartState,
  cart: CartData,
  payload: ChangeLineQuantityPayload,
  accepted: boolean,
  options: TransactionSettlementOptions,
): CartState {
  const serverLines = getLines(cart);
  // With no overlapping work the response is the whole cart, so adopt every server line to
  // refresh prices, discounts, and any renamed or swapped line IDs. Otherwise settle only the
  // changed line until the scheduled revalidation replaces it.
  if (options.mergeServerCart) {
    if (accepted) {
      recordAdoptedQuantitySettlements(
        serverLines,
        [payload],
        () => true,
        options.recordLineSettlement,
      );
    }
    return { ...state, data: options.adoptQuantityLines(cart, [payload]) };
  }
  const matching = serverLines.find((line) => line.id === payload.lineId);
  const previous = getLines(state.data);
  const prior = previous.find((line) => line.id === payload.lineId);
  const updates: LineRecoveryUpdate[] = [];
  const removedIds = !matching && payload.quantity === 0 && accepted ? [payload.lineId] : [];
  const lines = matching
    ? previous.map((line) => {
        if (line.id !== payload.lineId) return line;
        const merged = mergeServerLine(line, matching);
        updates.push({ prior: line, server: matching, merged });
        return merged;
      })
    : payload.quantity === 0
      ? previous.filter((line) => line.id !== payload.lineId)
      : previous;
  if (shouldRecordQuantitySettlement(lines, payload, prior, matching, accepted)) {
    options.recordLineSettlement(payload.lineId);
  }
  options.reconcileLineRecovery(updates, removedIds);
  return { ...state, data: reconcileCartLines(state.data, lines) };
}

// Warnings can signal an adjusted quantity, but don't reject a removal. For example, removing
// the last eligible item can make a discount inapplicable.
function getAcceptedLineCheck(
  result: CartActionFailure,
  lines: ChangeLineQuantityPayload[],
): (lineId: string) => boolean {
  if (!hasProjectedErrors(result)) return () => true;
  const lineIds = lines.map(({ lineId }) => lineId);
  const grouped = groupLineErrors(result, lineIds);
  if (grouped.cart.userErrors.length) return () => false;
  const hasUnscopedWarning =
    grouped.cart.warnings.length > 0 ||
    [...grouped.lines.keys()].some((lineId) => !lineIds.includes(lineId));
  const accepted = new Set<string>();
  for (const { lineId, quantity } of lines) {
    const lineErrors = grouped.lines.get(lineId);
    if (lineErrors?.userErrors.length) continue;
    if (quantity === 0 || (!hasUnscopedWarning && !lineErrors?.warnings.length)) {
      accepted.add(lineId);
    }
  }
  return (lineId) => accepted.has(lineId);
}

export const CART_TRANSACTION_TYPES = defineTransactionTypes({
  add_to_cart: {
    payload: {} as AddToCartPayload,
    transport: transportAddToCart,
    projectPayload: (state, payload) => {
      let lines = getLines(state.data);
      let linesChanged = false;

      for (const addition of payload.lines) {
        const existing = findLineForAddition(lines, addition);
        if (existing) {
          lines = lines.map((line) =>
            line === existing ? { ...line, quantity: line.quantity + addition.quantity } : line,
          );
          linesChanged = true;
          continue;
        }

        const product = payload.products.find(
          (candidate) => candidate.id === addition.merchandiseId,
        );
        if (!product) continue;
        const { price, ...merchandise } = product;
        const amount = (price as CartLine["cost"]["totalAmount"] | undefined) ?? {
          amount: "0",
          currencyCode: "",
        };
        lines = [
          {
            id: optimisticLineId(addition),
            quantity: addition.quantity,
            attributes: addition.attributes ?? [],
            sellingPlanAllocation: addition.sellingPlanId
              ? { sellingPlan: { id: addition.sellingPlanId } }
              : null,
            merchandise: merchandise as unknown as CartLine["merchandise"],
            cost: {
              totalAmount: amount,
              subtotalAmount: amount,
              amountPerQuantity: amount,
              compareAtAmountPerQuantity: null,
            },
          },
          ...lines,
        ];
        linesChanged = true;
      }

      const addedQuantity = payload.lines.reduce((total, line) => total + line.quantity, 0);
      const data = setLines(
        {
          ...state.data,
          totalQuantity: state.data.totalQuantity + addedQuantity,
        },
        linesChanged ? lines : getLines(state.data),
      );
      return { ...state, data };
    },
    projectPromise: (
      state,
      result,
      payload,
      addError,
      {
        mergeServerCart,
        reconcileLineRecovery,
        requestRevalidation,
        recordLineSettlement,
        isLineSuperseded,
        hasPendingLineOwner,
        overlapsCartLoad,
        hasPendingAddForLine,
      },
    ) => {
      const currentLines = getLines(state.data);
      const cart = result.cart ? cartResponseFromStandardEvent(result.cart) : undefined;
      const responseLines = cart ? getLines(cart) : [];
      const existingByServerId = mapExistingCurrentLines(currentLines, responseLines);
      // Custom fragments can omit identity fields. Use the same known details
      // for exact matches, single-line inference and indexed errors.
      const serverLines = responseLines.map((line) =>
        line.merchandise?.id && hasKnownLineIdentity(line)
          ? line
          : mergeServerLine(existingByServerId.get(line.id), line),
      );
      const matchedServerLines = matchResponseLinesForAdditions(
        serverLines,
        responseLines,
        payload.lines,
        existingByServerId,
        currentLines,
        hasPendingAddForLine,
      );
      const lineIds = resolveAddLineIds(
        currentLines,
        serverLines,
        payload.lines,
        matchedServerLines,
        existingByServerId,
      );
      const hasErrors = hasProjectedErrors(result);
      const retainedLineIds = new Map<string, string>();
      const recoveryUpdates: LineRecoveryUpdate[] = [];
      const lines = cart
        ? mergeAddResponseLines({
            currentLines,
            responseLines,
            serverLines,
            payload,
            matchedServerLines,
            existingByServerId,
            retainedLineIds,
            recoveryUpdates,
            mergeServerCart,
            hasErrors,
            recordLineSettlement,
            isLineSuperseded,
            hasPendingLineOwner,
            overlapsCartLoad,
            hasPendingAddForLine,
          })
        : currentLines;
      if (hasErrors) {
        const resolveErrorLineId = (target: string, targetLines: CartLine[]): string =>
          resolveAddErrorLineId(target, targetLines, retainedLineIds, existingByServerId);
        addError(
          (current, timestampMs) =>
            projectLineErrors(current, result, lineIds, timestampMs, (target) =>
              resolveErrorLineId(target, getLines(current.data)),
            ),
          getAddErrorKeys(payload, lineIds, result, (target) => resolveErrorLineId(target, lines)),
        );
      }
      if (!cart) return state;

      if (shouldRevalidateAddResponse(currentLines, serverLines, matchedServerLines, hasErrors)) {
        requestRevalidation();
      }
      reconcileLineRecovery(recoveryUpdates);
      return { ...state, data: reconcileCartLines(state.data, lines) };
    },
    getPendingKeys: (state, payload) => {
      const keys: string[] = [];
      const lines = getLines(state.data);
      for (const addition of payload.lines) {
        keys.push(merchandiseKey(addition));
        const existing = findLineForAddition(lines, addition);
        if (existing) keys.push(lineKey(existing.id));
        if (
          !existing &&
          payload.products.some((product) => product.id === addition.merchandiseId)
        ) {
          keys.push(lineKey(optimisticLineId(addition)));
        }
      }
      return keys;
    },
    getErrorKeys: (_state, payload) => payload.lines.map(merchandiseKey),
    removeSupersededPayload: (older, successful) => {
      const successfulKeys = new Set(successful.lines.map(merchandiseKey));
      const lines = older.lines.filter((line) => !successfulKeys.has(merchandiseKey(line)));
      return lines.length > 0 ? { ...older, lines } : undefined;
    },
  },
  change_line_quantity: {
    payload: {} as ChangeLineQuantityPayload,
    transport: (payload, signal, updateCart) =>
      updateCart({ lines: [{ id: payload.lineId, quantity: payload.quantity }] }, { signal }),
    projectPayload: (state, payload) => projectLineQuantity(state, payload),
    projectPromise: (state, result, payload, addError, options) => {
      if (hasProjectedErrors(result)) {
        addError((current, timestampMs) =>
          projectLineErrors(current, result, [payload.lineId], timestampMs),
        );
      }
      if (!result.cart) return state;

      return settleSingleLineQuantity(
        state,
        cartResponseFromStandardEvent(result.cart),
        payload,
        !hasProjectedErrors(result),
        options,
      );
    },
    getSignalKeys: (_state, payload) => lineKey(payload.lineId),
  },
  // Created only from Standard Actions events, so the store never owns this transport. A newer
  // change can supersede some of its lines; the rest still project and settle, and the overlap
  // revalidates.
  change_lines_quantity: {
    payload: {} as ChangeLinesQuantityPayload,
    transport: (payload, signal, updateCart) =>
      updateCart(
        { lines: payload.lines.map(({ lineId, quantity }) => ({ id: lineId, quantity })) },
        { signal },
      ),
    projectPayload: (state, payload, ownsKey) =>
      payload.lines
        .filter(({ lineId }) => ownsKey(lineKey(lineId)))
        .reduce(projectLineQuantity, state),
    projectPromise: (state, result, payload, addError, options) => {
      const { mergeServerCart, ownsKey, requestRevalidation, recordLineSettlement } = options;
      const owned = payload.lines.filter(({ lineId }) => ownsKey(lineKey(lineId)));
      const ids = payload.lines.map(({ lineId }) => lineId);
      const errors = hasProjectedErrors(result) ? groupLineErrors(result, ids) : undefined;
      if (errors) {
        addOwnedLineErrors(errors, ids, new Set(owned.map(({ lineId }) => lineId)), addError);
      }
      if (!result.cart) return state;

      const cart = cartResponseFromStandardEvent(result.cart);
      const serverLines = getLines(cart);
      const isAccepted = getAcceptedLineCheck(
        result,
        // Error indices refer to the original batch, including superseded lines.
        payload.lines,
      );
      if (mergeServerCart) {
        // A discount warning can follow a successful removal. Only a user error makes a
        // missing removal ambiguous. Leave those and unmatched updates to per-line settlement.
        const returned = new Set(serverLines.map((line) => line.id));
        const unmatched = owned.some(
          ({ lineId, quantity }) => !returned.has(lineId) && (quantity > 0 || !isAccepted(lineId)),
        );
        if (!unmatched) {
          recordAdoptedQuantitySettlements(serverLines, owned, isAccepted, recordLineSettlement);
          return { ...state, data: options.adoptQuantityLines(cart, payload.lines) };
        }
      }
      const updates: LineRecoveryUpdate[] = [];
      const removedIds: string[] = [];
      const nextState = owned.reduce(
        (current, line) =>
          settleLineQuantity(
            current,
            serverLines,
            line,
            requestRevalidation,
            isAccepted(line.lineId),
            recordLineSettlement,
            updates,
            removedIds,
          ),
        state,
      );
      options.reconcileLineRecovery(updates, removedIds);
      return nextState;
    },
    getSignalKeys: (_state, payload) => payload.lines.map(({ lineId }) => lineKey(lineId)),
  },
  set_discount_codes: {
    payload: {} as SetDiscountCodesPayload,
    transport: (payload, signal, updateCart) =>
      updateCart({ discountCodes: payload.discountCodes }, { signal }),
    projectPayload: (state, payload) => {
      const discountCodes = payload.discountCodes.map((code) => {
        const existing = state.data.discountCodes.find((discount) => discount.code === code);
        return { code, applicable: existing?.applicable ?? false };
      });
      return { ...state, data: { ...state.data, discountCodes } };
    },
    projectPromise: (state, result, payload, addError, options) => {
      const resolvedCodes = result.cart
        ? cartResponseFromStandardEvent(result.cart).discountCodes
        : undefined;
      if (hasProjectedErrors(result)) {
        addError((current, timestampMs) =>
          projectDiscountErrors(current, result, payload.discountCodes, timestampMs, resolvedCodes),
        );
      }
      if (!result.cart) return state;
      const cart = cartResponseFromStandardEvent(result.cart);
      // Discount changes reprice lines, so a response with no overlapping work also settles them.
      const data = options.mergeServerCart ? options.adoptServerLines(cart) : state.data;
      return { ...state, data: { ...data, discountCodes: cart.discountCodes } };
    },
    getSignalKeys: () => DISCOUNT_CODES_KEY,
    // The list replaces the cart's codes, so keep what the change did to the codes it saw.
    rebasePayload: (payload, from, to): SetDiscountCodesPayload => {
      const fromCodes = from.data.discountCodes.map(({ code }) => code);
      const removed = fromCodes.filter((code) => !payload.discountCodes.includes(code));
      const kept = to.data.discountCodes
        .map(({ code }) => code)
        .filter((code) => !removed.includes(code));
      // The loaded cart can already have a code the shopper applied before they could see it.
      const added = payload.discountCodes.filter(
        (code) => !fromCodes.includes(code) && !kept.includes(code),
      );
      return { discountCodes: [...kept, ...added] };
    },
    getPendingKeys: (state, payload) => {
      const current = new Set(state.data.discountCodes.map((discount) => discount.code));
      const next = new Set(payload.discountCodes);
      return [...new Set([...current, ...next])]
        .filter((code) => current.has(code) !== next.has(code))
        .map((code) => `${DISCOUNT_KEY_PREFIX}${code}`);
    },
  },
  set_note: {
    payload: {} as SetNotePayload,
    transport: (payload, signal, updateCart) => updateCart({ note: payload.note }, { signal }),
    projectPayload: (state, payload) => ({
      ...state,
      data: { ...state.data, note: payload.note },
    }),
    projectPromise: (state, result, payload, addError) => {
      if (hasProjectedErrors(result)) {
        addError((current, timestampMs) => projectNoteErrors(current, result, timestampMs));
      }
      if (!result.cart) return state;
      return { ...state, data: { ...state.data, note: payload.note } };
    },
    getSignalKeys: () => NOTE_KEY,
  },
  set_attributes: {
    payload: {} as SetAttributesPayload,
    transport: (payload, signal, updateCart) =>
      updateCart({ attributes: payload.attributes }, { signal }),
    projectPayload: (state, payload) => ({
      ...state,
      data: { ...state.data, attributes: payload.attributes },
    }),
    projectPromise: (state, result, payload, addError) => {
      if (hasProjectedErrors(result)) {
        addError((current, timestampMs) =>
          projectAttributeErrors(current, result, payload.attributes, timestampMs),
        );
      }
      if (!result.cart || (result.userErrors?.length ?? 0) > 0) return state;
      return {
        ...state,
        data: { ...state.data, attributes: payload.attributes },
      };
    },
    getSignalKeys: () => ATTRIBUTES_KEY,
  },
});

function getTransactionProjectionKeys<TType extends TransactionType>(
  definition: TransactionDefinition<TransactionPayload<TType>>,
  state: CartState,
  payload: TransactionPayload<TType>,
  signalKeys: string[],
): { pendingKeys: string[]; errorKeys: string[] } {
  return {
    pendingKeys: normalizeKeys(definition.getPendingKeys?.(state, payload) ?? signalKeys),
    errorKeys: normalizeKeys(definition.getErrorKeys?.(state, payload) ?? signalKeys),
  };
}

function resolveTransactionIdentity<TType extends TransactionType>(
  store: CartStoreContext,
  definition: TransactionDefinition<TransactionPayload<TType>>,
  payload: TransactionPayload<TType>,
  reservation: TransactionReservation | undefined,
  identity: TransactionIdentity | undefined,
): TransactionIdentity & { pendingKeys: string[]; errorKeys: string[] } {
  const state = store.observable.state;
  if (identity) {
    const projectedKeys = getTransactionProjectionKeys(
      definition,
      state,
      payload,
      identity.signalKeys,
    );
    const pendingKeys = identity.pendingKeys ?? projectedKeys.pendingKeys;
    const errorKeys = identity.errorKeys ?? projectedKeys.errorKeys;
    return { ...identity, pendingKeys, errorKeys };
  }
  if (reservation) {
    // No response can include a request that does not exist yet. The real sequence is assigned
    // when the request is sent.
    return {
      ...reservation,
      id: store.nextTransactionId++,
      sequence: Number.POSITIVE_INFINITY,
      generation: store.generation,
      requiresRevalidation: false,
      overlapsCartLoad: false,
    };
  }
  const signalKeys = normalizeKeys(definition.getSignalKeys?.(state, payload));
  const { pendingKeys, errorKeys } = getTransactionProjectionKeys(
    definition,
    state,
    payload,
    signalKeys,
  );
  const id = store.nextTransactionId++;
  return {
    id,
    sequence: id,
    generation: store.generation,
    owner: createOwner(store, signalKeys),
    signalKeys,
    pendingKeys,
    errorKeys,
    requiresRevalidation: false,
    overlapsCartLoad: false,
  };
}

function createPendingTransaction<TType extends TransactionType>(
  store: CartStoreContext,
  type: TType,
  definition: TransactionDefinition<TransactionPayload<TType>>,
  payload: TransactionPayload<TType>,
  promise: PromiseLike<CartMutationResult>,
  reservation?: TransactionReservation,
  identity?: TransactionIdentity,
): PendingTransaction {
  const metadata = resolveTransactionIdentity(store, definition, payload, reservation, identity);
  const {
    id,
    sequence,
    generation,
    owner,
    signalKeys,
    pendingKeys,
    errorKeys,
    requiresRevalidation,
    overlapsCartLoad,
  } = metadata;

  const transaction: PendingTransaction = {
    id,
    sequence,
    generation,
    type,
    payload,
    signalKeys,
    pendingKeys,
    errorKeys,
    requiresRevalidation,
    overlapsCartLoad,
    owner,
    promise,
    projectPayload: (current, ownsKey) => definition.projectPayload(current, payload, ownsKey),
    projectPromise: (current, result, addError, ownsKey, requestRevalidation) =>
      definition.projectPromise(current, result, payload, addError, {
        mergeServerCart: !transaction.requiresRevalidation,
        adoptQuantityLines: (cart, requested) =>
          adoptQuantityLines(store, current.data, cart, requested),
        adoptServerLines: (cart) => adoptServerLines(store, current.data, cart),
        reconcileLineRecovery: (updates, removedIds) =>
          reconcilePartialLineRecovery(store, updates, removedIds),
        ownsKey,
        requestRevalidation: () => {
          store.revalidation.preserveLineCosts = false;
          requestRevalidation();
        },
        recordLineSettlement: (lineId) => {
          const sequences = getSettledLineSequences(store);
          const baseId = getBaseLineId(lineId);
          const previous = sequences.get(baseId) ?? 0;
          if (transaction.sequence > previous) {
            sequences.set(baseId, transaction.sequence);
          }
        },
        isLineSuperseded: (lineId) =>
          transaction.sequence <
          (settledLineSequencesByStore.get(store)?.get(getBaseLineId(lineId)) ?? 0),
        hasPendingLineOwner: (lineId) => store.keyedOwners.has(lineKey(lineId)),
        overlapsCartLoad: transaction.overlapsCartLoad,
        hasPendingAddForLine: (merchandiseId, line) =>
          hasSurvivingPendingAdd(store, transaction, merchandiseId, line),
      }),
    trimAfter: (successful) =>
      trimPendingTransaction(
        store,
        type,
        definition,
        payload,
        promise,
        currentIdentity(),
        successful,
      ),
    rebaseOnto: (from, to) => {
      if (!definition.rebasePayload) return transaction;
      const rebased = definition.rebasePayload(payload, from, to);
      return createPendingTransaction(store, type, definition, rebased, promise, undefined, {
        ...currentIdentity(),
        ...getTransactionProjectionKeys(definition, to, rebased, signalKeys),
      });
    },
    send: (signal, updateCart, cartId) => definition.transport(payload, signal, updateCart, cartId),
  };
  function currentIdentity(): TransactionIdentity {
    return {
      id,
      sequence: transaction.sequence,
      generation,
      owner,
      signalKeys,
      pendingKeys,
      errorKeys,
      requiresRevalidation: transaction.requiresRevalidation,
      overlapsCartLoad: transaction.overlapsCartLoad,
    };
  }
  return transaction;
}

function trimPendingTransaction<TType extends TransactionType>(
  store: CartStoreContext,
  type: TType,
  definition: TransactionDefinition<TransactionPayload<TType>>,
  payload: TransactionPayload<TType>,
  promise: PromiseLike<CartMutationResult>,
  identity: TransactionIdentity,
  successful: PendingTransaction,
): PendingTransaction | undefined {
  let remaining = payload;
  let nextIdentity = identity;
  if (successful.type === type && definition.removeSupersededPayload) {
    const trimmed = definition.removeSupersededPayload(
      payload,
      successful.payload as TransactionPayload<TType>,
    );
    if (!trimmed) return undefined;
    remaining = trimmed;
    nextIdentity = {
      ...identity,
      pendingKeys: undefined,
      errorKeys: undefined,
    };
  }
  return createPendingTransaction(
    store,
    type,
    definition,
    remaining,
    promise,
    undefined,
    nextIdentity,
  );
}

// Lines settle per transaction. Every other field is the cart as of this mutation, including
// fields selected by a custom CartFragment.
function addSnapshotFields(state: CartState, result: CartMutationResult): CartState {
  if (!result.cart) return state;
  const {
    lines: _lines,
    checkoutUrl,
    updatedAt,
    ...fields
  } = cartResponseFromStandardEvent(result.cart);
  return {
    ...state,
    data: {
      ...state.data,
      ...fields,
      checkoutUrl: checkoutUrl ?? state.data.checkoutUrl,
      updatedAt: updatedAt ?? state.data.updatedAt,
    },
  };
}

function addSnapshotIdentity(state: CartState, result: CartMutationResult): CartState {
  if (!result.cart || state.data.id) return state;
  const cart = cartResponseFromStandardEvent(result.cart);
  return { ...state, data: { ...state.data, id: cart.id } };
}

function removeTransaction(
  store: CartStoreContext,
  transactionId: number,
): PendingTransaction | null {
  const index = store.transactions.findIndex((transaction) => transaction.id === transactionId);
  if (index === -1) return null;
  const [transaction] = store.transactions.splice(index, 1);
  return transaction;
}

function trimOlderRelativeTransactions(
  store: CartStoreContext,
  successful: PendingTransaction,
): void {
  store.transactions = store.transactions.flatMap((transaction) => {
    if (transaction.sequence >= successful.sequence) return [transaction];
    const trimmed = transaction.trimAfter(successful);
    return trimmed ? [trimmed] : [];
  });
}

function fulfillTransaction(
  store: CartStoreContext,
  transactionId: number,
  result: CartMutationResult,
): void {
  const transaction = store.transactions.find((candidate) => candidate.id === transactionId);
  if (!transaction || transaction.generation !== store.generation) return;
  store.observedPromises.delete(transaction.promise);
  const ownedKeys = getOwnedSignalKeys(store, transaction);
  if (ownedKeys.length === 0 && transaction.signalKeys.length > 0) {
    removeTransaction(store, transactionId);
    publishVisibleState(store);
    revalidateCartWhenIdle(store);
    return;
  }

  store.settled = transaction.projectPromise(
    store.settled,
    result,
    (projector, keys) => addProjectedError(store, keys ?? transaction.errorKeys, projector),
    (key) => ownedKeys.includes(key),
    () => requestCartRevalidation(store),
  );
  store.settled = addSnapshotIdentity(store.settled, result);
  if (
    result.cart &&
    ownedKeys.length === transaction.signalKeys.length &&
    !transaction.requiresRevalidation &&
    transaction.sequence >= store.lastSnapshotSequence
  ) {
    store.settled = addSnapshotFields(store.settled, result);
    store.lastSnapshotSequence = transaction.sequence;
  }
  removeTransaction(store, transactionId);
  if (result.cart) trimOlderRelativeTransactions(store, transaction);
  releaseSignalKeys(store, transaction);
  publishVisibleState(store);
  revalidateCartWhenIdle(store);
}

function rejectedResult(failure: CartActionFailure): CartMutationResult {
  return { cart: null, ...failure } as CartMutationResult;
}

function rejectTransaction(store: CartStoreContext, transactionId: number, error: unknown): void {
  const transaction = store.transactions.find((candidate) => candidate.id === transactionId);
  if (!transaction || transaction.generation !== store.generation) return;
  store.observedPromises.delete(transaction.promise);
  const ownedKeys = getOwnedSignalKeys(store, transaction);
  const ownsAllKeys = ownedKeys.length === transaction.signalKeys.length;
  removeTransaction(store, transactionId);
  releaseSignalKeys(store, transaction);

  if (ownedKeys.length > 0 || ownsAllKeys) {
    const failure = extractCartActionFailure(error);
    if (failure) {
      transaction.projectPromise(
        store.settled,
        rejectedResult(failure),
        (projector, keys) => addProjectedError(store, keys ?? transaction.errorKeys, projector),
        (key) => ownedKeys.includes(key),
        NOOP,
      );
    }
    if (!failure && !isAbortError(error)) {
      const errorKeys = ownsAllKeys ? transaction.errorKeys : ownedKeys;
      addProjectedError(store, errorKeys, (state, timestampMs) =>
        writeNetworkError(state, error, timestampMs),
      );
    }
  }
  publishVisibleState(store);
  revalidateCartWhenIdle(store);
}

function enqueueTransaction<TType extends TransactionType>(
  store: CartStoreContext,
  type: TType,
  payload: TransactionPayload<TType>,
  promise: PromiseLike<CartMutationResult>,
  // Present exactly when the store holds the transport.
  reservation?: TransactionReservation,
  eventToken?: string,
): void {
  const expectedEventIndex = store.expectedEvents.findIndex(
    (expected) => expected.token === eventToken,
  );
  if (expectedEventIndex !== -1) {
    store.expectedEvents.splice(expectedEventIndex, 1);
    // Prevent request cancellation from becoming an unhandled rejection.
    promise.then(NOOP, NOOP);
    return;
  }
  if (store.observedPromises.has(promise)) return;
  store.observedPromises.add(promise);
  const releaseObservedPromise = () => {
    store.observedPromises.delete(promise);
  };
  promise.then(releaseObservedPromise, releaseObservedPromise);
  const transaction = createPendingTransaction(
    store,
    type,
    getTransactionDefinition(type),
    payload,
    promise,
    reservation,
  );
  store.mutationRevision += 1;
  markOverlappingTransactionForRevalidation(store, transaction, reservation !== undefined);
  clearProjectedErrors(store, transaction.errorKeys);
  store.transactions.push(transaction);
  if (!reservation) {
    observeMutationTransport(store, promise);
    finishCartLoad(store, store.activeCartLoad);
  }
  publishVisibleState(store);
  promise.then(
    (result) => fulfillTransaction(store, transaction.id, result),
    (error: unknown) => rejectTransaction(store, transaction.id, error),
  );
}

function lineIdentityConflictsWithAddition(line: CartLine, addition: AddLineIdentity): boolean {
  if (Object.hasOwn(line, "attributes") && !sameAttributes(line.attributes, addition.attributes)) {
    return true;
  }
  return (
    Object.hasOwn(line, "sellingPlanAllocation") &&
    getLineSellingPlanId(line) !== addition.sellingPlanId
  );
}

function canPendingAddAffectLine(line: CartLine, pendingLine: AddLineIdentity): boolean {
  if (lineMatchesAddition(line, pendingLine)) return true;
  if (line.merchandise?.id && line.merchandise.id !== pendingLine.merchandiseId) return false;
  if (hasOmittedAdditionIdentity(pendingLine)) return true;
  return !lineIdentityConflictsWithAddition(line, pendingLine);
}

function hasSurvivingPendingAdd(
  store: CartStoreContext,
  transaction: PendingTransaction,
  merchandiseId: string,
  targetLine: CartLine,
): boolean {
  const successfulKeys =
    transaction.type === "add_to_cart"
      ? new Set((transaction.payload as AddToCartPayload).lines.map(merchandiseKey))
      : undefined;
  for (const pending of store.transactions) {
    if (pending.id === transaction.id || pending.type !== "add_to_cart") continue;
    const lines = (pending.payload as AddToCartPayload).lines;
    const survives = lines.some(
      (line) =>
        line.merchandiseId === merchandiseId &&
        canPendingAddAffectLine(targetLine, line) &&
        (pending.sequence >= transaction.sequence || !successfulKeys?.has(merchandiseKey(line))),
    );
    if (survives) return true;
  }
  return false;
}

function markOverlappingTransactionForRevalidation(
  store: CartStoreContext,
  transaction: PendingTransaction,
  transportHeld: boolean,
): void {
  // A held request starts after the load, so only a request the store could not hold overlaps it.
  const overlapsLoad = store.activeCartLoad !== null && !transportHeld;
  if (
    store.transactions.length === 0 &&
    !store.revalidation.active &&
    store.activeMutationTransports.size === 0 &&
    !overlapsLoad
  ) {
    return;
  }
  // The store cannot tell whether the load read the cart before or after this request, so the
  // caller ends the load and the revalidation stands in for it.
  if (overlapsLoad) {
    store.settled = { ...store.settled, loading: false };
    transaction.overlapsCartLoad = true;
    for (const pending of store.transactions) pending.overlapsCartLoad = true;
  }
  transaction.requiresRevalidation = true;
  for (const pending of store.transactions) pending.requiresRevalidation = true;
  requestCartRevalidation(store);
}

function requestCartRevalidation(store: CartStoreContext): void {
  store.revalidation.requested = true;
  store.revalidation.visible = true;
  store.revalidation.active?.controller.abort();
}

function observeMutationTransport(
  store: CartStoreContext,
  promise: PromiseLike<CartMutationResult>,
): void {
  if (store.activeMutationTransports.has(promise)) return;
  store.activeMutationTransports.add(promise);
  let released = false;
  // Teardown keeps observing requests the store doesn't own, so revalidation waits for them after a
  // reconnect. A request that never settles would block it forever, so stop waiting once it has
  // outlived the timeout the store gives its own requests.
  const releaseTransport = () => {
    if (released) return;
    released = true;
    clearTimeout(timeout);
    store.activeMutationTransports.delete(promise);
    revalidateCartWhenIdle(store);
  };
  const timeout = setTimeout(releaseTransport, STANDARD_ACTION_TIMEOUT_IN_MS);
  promise.then(releaseTransport, releaseTransport);
}

function createTransactionEventToken(): string {
  return crypto.randomUUID();
}

function withTransactionEventToken(
  updateCart: UpdateCartTransport,
  token: string,
): UpdateCartTransport {
  return (payload, options) =>
    updateCart(payload, {
      ...options,
      event: {
        ...options?.event,
        detail: {
          ...options?.event?.detail,
          [TRANSACTION_EVENT_TOKEN_KEY]: token,
        },
      },
    });
}

function getTransactionEventToken(detail: Record<string, unknown> | undefined): string | undefined {
  const token = detail?.[TRANSACTION_EVENT_TOKEN_KEY];
  return typeof token === "string" ? token : undefined;
}

function reserveTransaction<TType extends TransactionType>(
  store: CartStoreContext,
  type: TType,
  payload: TransactionPayload<TType>,
): TransactionReservation {
  const definition = getTransactionDefinition(type);
  const state = store.observable.state;
  const signalKeys = normalizeKeys(definition.getSignalKeys?.(state, payload));
  const pendingKeys = normalizeKeys(definition.getPendingKeys?.(state, payload) ?? signalKeys);
  const errorKeys = normalizeKeys(definition.getErrorKeys?.(state, payload) ?? signalKeys);
  clearProjectedErrors(store, errorKeys);
  return { signalKeys, pendingKeys, errorKeys, owner: createOwner(store, signalKeys) };
}

function createTransactionSignal(
  store: CartStoreContext,
  owner: TransactionOwner | null,
): AbortSignal {
  const signals = [
    store.lifecycleController.signal,
    AbortSignal.timeout(STANDARD_ACTION_TIMEOUT_IN_MS),
  ];
  if (owner) signals.push(owner.controller.signal);
  return AbortSignal.any(signals);
}

function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

// Every change the store starts projects at once and sends its request when the gate lets it.
async function dispatchTransaction<TType extends TransactionType>(
  store: CartStoreContext,
  type: TType,
  payload: TransactionPayload<TType>,
): Promise<void> {
  const gate = store.transportGate;
  const deferred = createDeferredCartMutation();
  const awaitsCartId = type === "add_to_cart" && !store.observable.state.data.id;
  const reservation = reserveTransaction(store, type, payload);
  const held: HeldTransport = {
    deferred,
    generation: store.generation,
    owner: reservation.owner,
    awaitsCartId,
  };
  // A newer change to the same key replaces this one before its request exists. A subscriber can
  // make that change while this one is published, so listen and hold before enqueueing.
  reservation.owner?.controller.signal.addEventListener(
    "abort",
    () => {
      const index = gate.held.indexOf(held);
      if (index === -1) return;
      gate.held.splice(index, 1);
      // Drop it now rather than a microtask later, so the change replacing it, or a cart that
      // `hydrate()` passes in the same task, doesn't count it as a request in flight. The
      // replacing change publishes, so this doesn't, and a subscriber can't re-enter here.
      const transaction = store.transactions.find(
        (candidate) => candidate.promise === deferred.promise,
      );
      if (transaction) {
        removeTransaction(store, transaction.id);
        releaseSignalKeys(store, transaction);
        store.observedPromises.delete(deferred.promise);
      }
      deferred.reject(createAbortError());
    },
    { once: true },
  );
  gate.held.push(held);
  enqueueTransaction(store, type, payload, deferred.promise, reservation);
  releaseHeldTransports(store);

  try {
    await deferred.promise;
  } catch (error) {
    if (isAbortError(error)) return;
    throw error;
  }
}

function createDeferredCartMutation(): DeferredCartMutation {
  let resolveMutation: ((result: CartMutationResult) => void) | undefined;
  let rejectMutation: ((error: unknown) => void) | undefined;
  const promise = new Promise<CartMutationResult>((resolve, reject) => {
    resolveMutation = resolve;
    rejectMutation = reject;
  });
  return {
    promise,
    resolve: (result) => resolveMutation?.(result),
    reject: (error) => rejectMutation?.(error),
  };
}

function startHeldTransport(
  store: CartStoreContext,
  held: HeldTransport,
  { updateCart }: ShopifyStandardActions,
  cartId?: string,
): void {
  const transaction = store.transactions.find(
    (candidate) => candidate.promise === held.deferred.promise,
  );
  if (
    !transaction ||
    held.generation !== store.generation ||
    held.owner?.controller.signal.aborted
  ) {
    held.deferred.reject(createAbortError());
    return;
  }
  // Requests reach the server in the order they are sent, not the order they were made.
  transaction.sequence = store.nextTransactionId++;
  const eventToken = createTransactionEventToken();
  const expectedEvent = { token: eventToken };
  store.expectedEvents.push(expectedEvent);
  let transport: Promise<UpdateCartResult>;
  try {
    // The timeout starts here, so time spent held does not count against the request.
    transport = transaction.send(
      createTransactionSignal(store, held.owner),
      withTransactionEventToken(updateCart, eventToken),
      cartId,
    );
  } catch (error) {
    const expectedIndex = store.expectedEvents.indexOf(expectedEvent);
    if (expectedIndex !== -1) store.expectedEvents.splice(expectedIndex, 1);
    held.deferred.reject(error);
    return;
  }
  observeMutationTransport(store, transport);
  transport.then(held.deferred.resolve, held.deferred.reject);
}

/**
 * Sends every held transport that may start. None may start while a cart load is active: the
 * store could not tell whether the load read the cart before or after the request. They also
 * stay held until Standard Actions loads, so a load that starts in the meantime still holds
 * them. While the store has no cart ID, one add that awaits a cart ID starts alone and every
 * other change waits for it, so two adds never create two carts and a note or discount doesn't
 * reach the cart route before a cart exists.
 */
function releaseHeldTransports(store: CartStoreContext): void {
  if (store.activeCartLoad) return;
  const gate = store.transportGate;
  if (gate.held.length === 0) return;
  const actions = standardActions;
  if (!actions) {
    void getShopifyStandardActions().then(
      () => releaseHeldTransports(store),
      (error: unknown) => {
        if (store.activeCartLoad) return;
        for (const held of gate.held.splice(0)) held.deferred.reject(error);
      },
    );
    return;
  }
  const cartId = store.settled.data.id ?? undefined;
  const creator = cartId || gate.creatingCart ? undefined : gate.held.find((h) => h.awaitsCartId);
  if (creator) {
    gate.held.splice(gate.held.indexOf(creator), 1);
    gate.creatingCart = creator;
    const releaseNext = () => {
      if (gate.creatingCart !== creator) return;
      gate.creatingCart = null;
      releaseHeldTransports(store);
    };
    creator.deferred.promise.then(releaseNext, releaseNext);
    startHeldTransport(store, creator, actions);
  }
  if (!cartId && gate.creatingCart) return;
  for (const held of gate.held.splice(0)) {
    startHeldTransport(store, held, actions, held.awaitsCartId ? cartId : undefined);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function payloadFromAddEvent(event: CartLinesUpdateEvent): AddToCartPayload {
  return {
    lines: event.lines as AddLinePayload[],
    products: extractProductDetails(event.detail),
    ...(event.detail ? { eventDetail: event.detail } : {}),
  };
}

function handleLinesEvent(store: CartStoreContext, event: CartLinesUpdateEvent): void {
  const eventToken = getTransactionEventToken(event.detail);
  if (event.action === "add") {
    enqueueTransaction(
      store,
      "add_to_cart",
      payloadFromAddEvent(event),
      event.promise,
      undefined,
      eventToken,
    );
    return;
  }
  const lines = (event.lines as Array<{ id: string; quantity: number }>).map((line) => ({
    lineId: line.id,
    quantity: line.quantity,
  }));
  if (lines.length === 0) return;
  if (lines.length === 1) {
    enqueueTransaction(
      store,
      "change_line_quantity",
      lines[0],
      event.promise,
      undefined,
      eventToken,
    );
    return;
  }
  enqueueTransaction(
    store,
    "change_lines_quantity",
    { lines },
    event.promise,
    undefined,
    eventToken,
  );
}

function handleDiscountEvent(store: CartStoreContext, event: CartDiscountUpdateEvent): void {
  enqueueTransaction(
    store,
    "set_discount_codes",
    { discountCodes: event.discountCodes.map((discount) => discount.code) },
    event.promise,
    undefined,
    getTransactionEventToken(event.detail),
  );
}

function handleNoteEvent(store: CartStoreContext, event: CartNoteUpdateEvent): void {
  enqueueTransaction(
    store,
    "set_note",
    { note: event.note },
    event.promise,
    undefined,
    getTransactionEventToken(event.detail),
  );
}

function handleAttributesEvent(store: CartStoreContext, event: CartAttributesUpdateEvent): void {
  enqueueTransaction(
    store,
    "set_attributes",
    { attributes: event.attributes },
    event.promise,
    undefined,
    getTransactionEventToken(event.detail),
  );
}

function connectCartStore(store: CartStoreContext, handlers: CartEventHandlers): boolean {
  if (typeof document === "undefined") return false;
  if (store.lifecycleController.signal.aborted) store.lifecycleController = new AbortController();
  if (store.cartSyncAttached) return true;
  store.cartSyncAttached = true;
  connectedCartStores.add(store);
  attachCartConsentListener();
  document.addEventListener("shopify:cart:lines-update", handlers.lines);
  document.addEventListener("shopify:cart:discount-update", handlers.discount);
  document.addEventListener("shopify:cart:note-update", handlers.note);
  document.addEventListener("shopify:cart:attributes-update", handlers.attributes);
  void getShopifyStandardActions().catch(() => {});
  if (store.revalidateOnConnect) {
    store.revalidateOnConnect = false;
    refreshCartInStore(store);
  }
  // A form can submit before the provider's effect calls connect(). Starting the load here holds
  // that change behind it instead of building it on the empty cart.
  if (store.loadOnConnect) {
    store.loadOnConnect = false;
    loadCartInStore(store).catch((error: unknown) =>
      log.error("cart initial load failed", { error }),
    );
  }
  return true;
}

function clearCartRecovery(store: CartStoreContext): void {
  store.revalidation.preserveLineCosts = false;
  store.revalidation.hasDeferredLines = false;
  store.revalidation.needsLineCosts = undefined;
  store.revalidation.needsDiscountAllocations = undefined;
}

function cancelCartRevalidation(store: CartStoreContext): void {
  store.revalidation.active?.controller.abort();
  store.revalidation.active = null;
  store.revalidation.requested = false;
  store.revalidation.visible = false;
}

function clearPendingTransactions(store: CartStoreContext): void {
  store.generation += 1;
  store.lifecycleController.abort();
  store.lifecycleController = new AbortController();
  for (const owner of new Set(store.keyedOwners.values())) owner.controller.abort();
  store.keyedOwners.clear();
  store.transactions = [];
  store.projectedErrors = [];
  store.observedPromises.clear();
  store.expectedEvents = [];
  store.transportGate.creatingCart = null;
  for (const held of store.transportGate.held.splice(0)) held.deferred.reject(createAbortError());
  cancelCartRevalidation(store);
}

function destroyCartStore(store: CartStoreContext, handlers: CartEventHandlers): void {
  // Teardown cancels a needed revalidation, which may be the only way back to the server cart
  // (for example after a change the store could not hold ended the initial load), so resume it
  // on reconnect. Mutation transports stay observed: requests the store doesn't own keep
  // running, and the resumed revalidation must wait for them.
  store.revalidateOnConnect ||= store.revalidation.requested || store.revalidation.active !== null;
  clearPendingTransactions(store);
  if (typeof document !== "undefined" && store.cartSyncAttached) {
    document.removeEventListener("shopify:cart:lines-update", handlers.lines);
    document.removeEventListener("shopify:cart:discount-update", handlers.discount);
    document.removeEventListener("shopify:cart:note-update", handlers.note);
    document.removeEventListener("shopify:cart:attributes-update", handlers.attributes);
  }
  connectedCartStores.delete(store);
  detachCartConsentListenerIfIdle();
  store.cartSyncAttached = false;
  publishVisibleState(store);
}

function handleConsentStateChanged(): void {
  revalidateConnectedCartCheckoutUrls();
}

function attachCartConsentListener(): void {
  if (cartConsentListenerAttached) return;
  document.addEventListener(CONSENT_TRACKING_API_LOADED_EVENT, handleConsentStateChanged);
  document.addEventListener(VISITOR_CONSENT_COLLECTED_EVENT, handleConsentStateChanged);
  cartConsentListenerAttached = true;
  if (window.Shopify?.customerPrivacy?.consentStatus === "loaded") {
    revalidateConnectedCartCheckoutUrls();
  }
}

function detachCartConsentListenerIfIdle(): void {
  if (!cartConsentListenerAttached || connectedCartStores.size > 0) return;
  document.removeEventListener(CONSENT_TRACKING_API_LOADED_EVENT, handleConsentStateChanged);
  document.removeEventListener(VISITOR_CONSENT_COLLECTED_EVENT, handleConsentStateChanged);
  cartConsentListenerAttached = false;
}

function hasLocalCartData(state: CartState): boolean {
  return (
    state.data.id !== null ||
    state.data.totalQuantity > EMPTY_QUANTITY ||
    getLines(state.data).length > 0
  );
}

function isHeldTransaction(store: CartStoreContext, transaction: PendingTransaction): boolean {
  return store.transportGate.held.some((held) => held.deferred.promise === transaction.promise);
}

/**
 * Makes `data` the settled cart and returns whether it did. Held changes move onto it and replay
 * there. It declines the cart the store already has, and any cart while a request is in flight:
 * that request targets the current cart.
 */
function adoptCart(store: CartStoreContext, data: CartData): boolean {
  const current = store.settled;
  if (current.data.id !== null && current.data.id === data.id) return false;
  if (!store.transactions.every((transaction) => isHeldTransaction(store, transaction))) {
    return false;
  }
  store.settled = createCartState(data);
  settledLineSequencesByStore.delete(store);
  store.transactions = store.transactions.map((transaction) =>
    transaction.rebaseOnto(current, store.settled),
  );
  store.projectedErrors = [];
  clearCartRecovery(store);
  // A running revalidation started before this cart was read, so the cart supersedes it. A
  // revalidation requested since then still runs.
  if (store.revalidation.active) {
    store.revalidation.active.controller.abort();
    store.revalidation.active = null;
    store.revalidation.visible = store.revalidation.requested;
  }
  // Subscribers such as the analytics tracker take the adopted cart as their baseline, which they
  // can't do once held changes show on it. Publish it on its own first, in the same task.
  if (store.transactions.length > 0) publishVisibleState(store, store.settled);
  return true;
}

/**
 * Ends `load` if it is still the active one: publishes, resolves the ready promise, sends the
 * held transports, and runs a revalidation that was waiting. Calling it twice, or with a load
 * that `reset()` or `hydrate()` already ended, does nothing.
 */
function finishCartLoad(store: CartStoreContext, load: ActiveCartLoad | null): void {
  if (!load || store.activeCartLoad !== load) return;
  store.activeCartLoad = null;
  publishVisibleState(store);
  load.resolveReadyPromise();
  releaseHeldTransports(store);
  revalidateCartWhenIdle(store);
}

function hydrateCartInStore(store: CartStoreContext, data: CartData): void {
  if (adoptCart(store, data)) {
    // A held change that needs the revalidation still needs it on the new cart.
    if (store.transactions.length === 0) cancelCartRevalidation(store);
  } else if (store.activeCartLoad) {
    store.settled = { ...store.settled, loading: false };
  }
  // Explicit data supersedes a running load.
  finishCartLoad(store, store.activeCartLoad);
  publishVisibleState(store);
}

function resetCartStore(store: CartStoreContext): void {
  const hadActiveCartLoad = store.activeCartLoad !== null;
  const hadActiveRevalidation = store.revalidation.active !== null;
  const shouldReloadAfterReset =
    store.cartSyncAttached &&
    !hadActiveRevalidation &&
    (hadActiveCartLoad || hasLocalCartData(store.observable.state));

  clearPendingTransactions(store);
  store.activeMutationTransports.clear();
  cancelCartRevalidation(store);
  clearCartRecovery(store);
  store.lastSnapshotSequence = 0;
  settledLineSequencesByStore.delete(store);
  // Without a reload, nothing would end `loading` for the load this reset ends.
  store.settled = createEmptyCartState({
    loading: shouldReloadAfterReset || !hadActiveCartLoad,
  });
  finishCartLoad(store, store.activeCartLoad);
  publishVisibleState(store);

  if (shouldReloadAfterReset) {
    loadCartInStore(store).catch((error: unknown) =>
      log.error("cart reset load failed", { error }),
    );
  }
}

// Changes wait for the load, so a streamed cart that never arrives would hold them forever. It
// gets the same limit as a browser read of the cart.
function withLoadTimeout<T>(promise: PromiseLike<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      reject,
      STANDARD_ACTION_TIMEOUT_IN_MS,
      new DOMException("The cart load timed out.", "TimeoutError"),
    );
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => clearTimeout(timeout));
  });
}

function loadCartInStore(
  store: CartStoreContext,
  cartPromise?: PromiseLike<CartData | null>,
): Promise<void> {
  if (store.activeCartLoad) return store.activeCartLoad.promise;

  let resolveReadyPromise = NOOP;
  const readyPromise = new Promise<void>((resolve) => {
    resolveReadyPromise = resolve;
  });
  let request: ActiveCartLoad;
  const promise = (
    cartPromise ? withLoadTimeout(cartPromise) : fetchCartData(store.settled.data.id)
  )
    .then((data) => {
      if (store.activeCartLoad !== request) return;
      if (data && adoptCart(store, data)) return;
      store.settled = { ...store.settled, loading: false };
    })
    .catch((error) => {
      if (store.activeCartLoad === request) {
        store.settled = { ...store.settled, loading: false };
      }
      throw error;
    })
    .finally(() => finishCartLoad(store, request));
  request = { promise, readyPromise, resolveReadyPromise };
  store.activeCartLoad = request;
  publishVisibleState(store);
  return promise;
}

/**
 * Creates a cart store that holds the cart and applies cart changes before the server responds.
 *
 * Call `connect()` to start the store and `destroy()` to stop it. The React and Vue cart providers call both for you.
 *
 * @example
 * ```ts
 * // With synchronous loader data
 * const store = createCartStore({
 *   initialData: { cart: loaderData.cart },
 * });
 *
 * // With deferred/streamed data
 * const store = createCartStore({
 *   initialData: cartPromise,
 * });
 *
 * // Empty — loads the cart on connect()
 * const store = createCartStore();
 * ```
 * @param options The cart that the server loaded for the first render.
 * @returns The cart store. Read the cart with `getState()` and listen for changes with `subscribe()`.
 * @publicDocs
 */
export function createCartStore<TData extends CartData = CartData>(
  options: CreateCartStoreOptions<TData> = {},
): CartStore {
  const initialData = options.initialData;
  const asyncInitialData = isPromiseLike<CartInitialData<TData>>(initialData);
  const syncInitialData = initialData !== undefined && !asyncInitialData;
  const initialCart = syncInitialData ? initialData.cart : null;
  const settled = initialCart
    ? createCartState(initialCart)
    : syncInitialData
      ? createEmptyCartState({ loading: false })
      : createEmptyCartState();
  const store: CartStoreContext = {
    observable: createObservable(settled),
    settled,
    transactions: [],
    projectedErrors: [],
    observedPromises: new Set(),
    activeMutationTransports: new Set(),
    expectedEvents: [],
    nextTransactionId: 1,
    generation: 0,
    lifecycleController: new AbortController(),
    keyedOwners: new Map(),
    activeCartLoad: null,
    revalidation: { requested: false, active: null, visible: false },
    mutationRevision: 0,
    transportGate: { held: [], creatingCart: null },
    cartSyncAttached: false,
    revalidateOnConnect: false,
    loadOnConnect: !syncInitialData && !asyncInitialData,
    lastSnapshotSequence: 0,
  };
  const handlers: CartEventHandlers = {
    lines: ((event: Event) =>
      handleLinesEvent(store, event as CartLinesUpdateEvent)) as EventListener,
    discount: ((event: Event) =>
      handleDiscountEvent(store, event as CartDiscountUpdateEvent)) as EventListener,
    note: ((event: Event) => handleNoteEvent(store, event as CartNoteUpdateEvent)) as EventListener,
    attributes: ((event: Event) =>
      handleAttributesEvent(store, event as CartAttributesUpdateEvent)) as EventListener,
  };
  if (asyncInitialData) {
    loadCartInStore(
      store,
      Promise.resolve(initialData).then((data) => data.cart),
    ).catch((error: unknown) => log.error("cart initial load failed", { error }));
  }

  return {
    connect: () => {
      connectCartStore(store, handlers);
    },
    destroy: () => destroyCartStore(store, handlers),
    hydrate: (data) => hydrateCartInStore(store, data),
    getState: () => store.observable.state,
    subscribe: (listener) => store.observable.subscribe(listener),
    fetch: () => loadCartInStore(store),
    refresh: () => refreshCartInStore(store),
    reset: () => resetCartStore(store),
    handleFormSubmit: (event, eventDetail) =>
      handleFormSubmitInStore(store, handlers, event, eventDetail),
  };
}

const LINE_INTENTS = new Set(["increase", "decrease", "remove", "set"]);
const DISCOUNT_INTENTS = new Set(["discount-apply", "discount-remove"]);

function requireFormEvent(event: SubmitEvent): {
  form: HTMLFormElement;
  submitter: HTMLElement;
} {
  if (!(event.target instanceof HTMLFormElement)) {
    throw new TypeError(`Expected event.target to be an HTMLFormElement, got ${event.target}`);
  }
  if (!(event.submitter instanceof HTMLElement)) {
    throw new TypeError(`Expected event.submitter to be an HTMLElement, got ${event.submitter}`);
  }
  return { form: event.target, submitter: event.submitter };
}

function getLineQuantityPayload(
  state: CartState,
  intent: string,
  lineId: string,
  formData: FormData,
): ChangeLineQuantityPayload {
  const line = getLines(state.data).find((candidate) => candidate.id === lineId);
  const currentQuantity = line?.quantity ?? 0;
  if (intent === "remove") return { lineId, quantity: 0 };
  if (intent === "increase") return { lineId, quantity: currentQuantity + 1 };
  if (intent === "decrease") return { lineId, quantity: Math.max(0, currentQuantity - 1) };

  const rawQuantity = Number(formData.get("quantity"));
  const explicitQuantity = Number.isNaN(rawQuantity) ? DEFAULT_MINIMUM_QUANTITY : rawQuantity;
  if (explicitQuantity <= 0) return { lineId, quantity: 0 };
  const quantityAvailable = line?.merchandise?.quantityAvailable;
  const maxQuantity =
    typeof quantityAvailable === "number" && quantityAvailable > 0 ? quantityAvailable : undefined;
  return {
    lineId,
    quantity: sanitizeQuantity(explicitQuantity, {
      min: DEFAULT_MINIMUM_QUANTITY,
      max: maxQuantity,
    }),
  };
}

function getAddPayload(
  formData: FormData,
  eventDetail?: Record<string, unknown>,
): AddToCartPayload {
  const merchandiseId = formData.get("merchandiseId") as string | null;
  if (!merchandiseId) throw new Error('Add intent requires a "merchandiseId" field.');
  const rawQuantity = Number.parseInt(formData.get("quantity") as string, 10);
  const quantity = Number.isNaN(rawQuantity)
    ? DEFAULT_ADD_QUANTITY
    : Math.max(DEFAULT_ADD_QUANTITY, rawQuantity);
  const rawSellingPlanId = formData.get("sellingPlanId") as string | null;
  const sellingPlanId = rawSellingPlanId || undefined;
  const rawAttributes = getCartAttributeFormEntries(formData);
  const attributes: AddLineAttribute[] | undefined =
    rawAttributes.length > 0
      ? rawAttributes
          .filter(({ key }) => key !== "")
          .map(({ key, value }) => ({ key, value: String(value) }))
      : undefined;
  return {
    lines: [
      {
        merchandiseId,
        quantity,
        ...(sellingPlanId ? { sellingPlanId } : {}),
        ...(attributes ? { attributes } : {}),
      },
    ],
    products: extractProductDetails(eventDetail),
    ...(eventDetail ? { eventDetail } : {}),
  };
}

function submitLineIntent(
  store: CartStoreContext,
  intent: string,
  formData: FormData,
): Promise<void> {
  const lineId = formData.get("lineId") as string | null;
  if (!lineId) throw new Error('Missing "lineId" in form data');
  const payload = getLineQuantityPayload(store.observable.state, intent, lineId, formData);
  return dispatchTransaction(store, "change_line_quantity", payload);
}

function submitDiscountIntent(
  store: CartStoreContext,
  intent: string,
  formData: FormData,
): Promise<void> {
  const code = (formData.get("discountCode") as string) ?? "";
  const currentCodes = store.observable.state.data.discountCodes.map((discount) => discount.code);
  const discountCodes =
    intent === "discount-apply"
      ? [...currentCodes, code]
      : currentCodes.filter((current) => current !== code);
  return dispatchTransaction(store, "set_discount_codes", { discountCodes });
}

async function handleFormSubmitInStore(
  store: CartStoreContext,
  handlers: CartEventHandlers,
  event: SubmitEvent,
  eventDetail?: Record<string, unknown>,
): Promise<void> {
  const { form, submitter } = requireFormEvent(event);
  connectCartStore(store, handlers);
  const intent = submitter.getAttribute("value") ?? "";
  const formData = new FormData(form);

  if (intent === "add" || (!intent && formData.has("merchandiseId"))) {
    return dispatchTransaction(store, "add_to_cart", getAddPayload(formData, eventDetail));
  }
  if (LINE_INTENTS.has(intent)) return submitLineIntent(store, intent, formData);
  if (DISCOUNT_INTENTS.has(intent)) return submitDiscountIntent(store, intent, formData);
  if (intent === "note-update") {
    const note = (formData.get("note") as string) ?? "";
    return dispatchTransaction(store, "set_note", { note });
  }
  if (intent === "attributes-update") {
    const attributes = getCartAttributeFormEntries(formData)
      .filter(({ key }) => key !== "")
      .map(({ key, value }) => ({
        key,
        value: String(value),
      }));
    return dispatchTransaction(store, "set_attributes", { attributes });
  }
  throw new Error(`Unknown cart form intent: "${intent}"`);
}

/**
 * Sends every cart load and cart change on the page to your cart endpoint. Without an endpoint, Standard Actions handles cart requests with its default handler.
 *
 * Call the function before you connect a cart store. The first cart load then goes to your endpoint. A later call with a different endpoint replaces the first endpoint and logs a warning.
 *
 * The React and Vue cart providers use `/api/cart` unless you set an endpoint first. They render the endpoint as the cart form action and put a path that starts with `/` under the locale path prefix from `LocaleProvider`. With those providers, pass the path without a locale prefix, and call the function at module scope in code that runs on the server and in the browser, so the server-rendered form action matches.
 *
 * Without those providers, call the function in the browser only and include the page's locale path prefix in the endpoint, such as `/fr-ca/api/cart`.
 *
 * @param endpoint The URL path of your cart route.
 * @returns Nothing. Later cart loads and changes on the page go to the endpoint.
 * @example
 * ```ts
 * configureCartEndpoint("/storefront/cart");
 * ```
 * @publicDocs
 */
export function configureCartEndpoint(endpoint: string): void {
  if (configuredCartEndpoint === endpoint) return;
  if (configuredCartEndpoint !== null) {
    log.warn(
      `configureCartEndpoint called with "${endpoint}" but already configured with "${configuredCartEndpoint}".`,
    );
  }
  configuredCartEndpoint = endpoint;
}

/**
 * The URL that cart forms post to under a locale path prefix: the configured endpoint, or
 * `/api/cart`. The framework cart providers render it as the form action.
 */
export function getCartEndpoint(pathPrefix: string | undefined): string {
  return applyI18nPathPrefix(configuredCartEndpoint ?? DEFAULT_CART_ENDPOINT, pathPrefix);
}

/**
 * Sends the document's cart requests to the cart route under its locale path prefix. The
 * framework cart providers call it when they mount, which also moves cart requests from the
 * Standard Actions default handler to `/api/cart` unless the app configured an endpoint.
 */
export function configureCartRequests(pathPrefix: string | undefined): void {
  configuredCartEndpoint ??= DEFAULT_CART_ENDPOINT;
  cartPathPrefix = pathPrefix;
}

function getCartRequestUrl(): string | null {
  return configuredCartEndpoint === null ? null : getCartEndpoint(cartPathPrefix);
}

async function postCartUpdateToEndpoint(
  endpoint: string,
  payload: UpdateCartPayload,
  options?: UpdateCartOptions,
): Promise<UpdateCartResult> {
  const timeoutSignal = AbortSignal.timeout(STANDARD_ACTION_TIMEOUT_IN_MS);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) throw new CartNetworkError(response.status);
  const result: UpdateCartResult = await response.json();
  // A first add that the Storefront API refuses returns `cart: null`, and Standard Actions results
  // need a cart. Standard Actions' default handler creates an empty cart and retries the add, but
  // we reject so a refused add creates no cart. The store reads the user errors from the cause.
  if (!result.cart && result.userErrors?.length) {
    throw new Error(result.userErrors.map(({ message }) => message).join(", "), {
      cause: { cartId: null, userErrors: result.userErrors, warnings: result.warnings },
    });
  }
  return result;
}

function configureUpdateCartOnce(actions: ShopifyStandardActions): void {
  if (hasConfiguredUpdateCart) return;
  const configured = actions.updateCart.configure({
    eventTarget: () => document,
    handler: (defaultHandler, payload, options) => {
      const cartRequestUrl = getCartRequestUrl();
      if (!cartRequestUrl || !payload) return defaultHandler();
      return postCartUpdateToEndpoint(cartRequestUrl, payload, options);
    },
  });
  if (configured === false) {
    throw new Error("Standard Actions updateCart could not be configured.");
  }
  hasConfiguredUpdateCart = true;
}

function hasShopifyStandardActionsScript(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.querySelector(`script[src="${SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT}"]`) !== null
  );
}

function getStandardActionsGlobal(): ShopifyStandardActions | undefined {
  return typeof window === "undefined" ? undefined : window.Shopify?.actions;
}

export function getShopifyStandardActions(): Promise<ShopifyStandardActions> {
  return (standardActionsPromise ??= new Promise<ShopifyStandardActions>((resolve, reject) => {
    const configure = () => {
      const actions = getStandardActionsGlobal();
      if (actions?.updateCart) {
        configureUpdateCartOnce(actions);
        standardActions = actions;
        resolve(actions);
        return;
      }
      const message = hasShopifyStandardActionsScript()
        ? "Standard Actions not available. Ensure the Shopify script tag has loaded before calling cart actions."
        : `Standard Actions not available. Add ShopifyScripts to your document head or include ${SHOPIFY_STOREFRONT_STANDARD_ACTIONS_SCRIPT} before calling cart actions.`;
      reject(new Error(message));
    };

    // Deferred scripts run after readyState turns "interactive" but before DOMContentLoaded.
    // If DOMContentLoaded already fired, the script has failed and window load only ends the wait.
    if (
      typeof document !== "undefined" &&
      (document.readyState === "loading" ||
        (document.readyState === "interactive" && !getStandardActionsGlobal()?.updateCart))
    ) {
      const listeners = new AbortController();
      const onReady = () => {
        listeners.abort();
        try {
          configure();
        } catch (error) {
          reject(error);
        }
      };
      document.addEventListener("DOMContentLoaded", onReady, { signal: listeners.signal });
      window.addEventListener("load", onReady, { signal: listeners.signal });
      return;
    }
    configure();
  }).catch((error: unknown) => {
    standardActionsPromise = null;
    log.error("standard actions setup failed", { error });
    throw error;
  }));
}

/** @internal */
export function resetStandardActionsForTests(): void {
  configuredCartEndpoint = null;
  cartPathPrefix = undefined;
  hasConfiguredUpdateCart = false;
  standardActionsPromise = null;
  standardActions = null;
}

function extractNoteFromCart(cart: CartResponse): string {
  return ((cart as unknown as Record<string, unknown>).note as string) ?? "";
}

async function fetchCart(
  cartId?: string | null,
  callerSignal?: AbortSignal,
): Promise<{ cart: CartResponse | null }> {
  const timeoutSignal = AbortSignal.timeout(STANDARD_ACTION_TIMEOUT_IN_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  const cartRequestUrl = getCartRequestUrl();
  if (cartRequestUrl) {
    const response = await fetch(cartRequestUrl, {
      cache: "no-store",
      signal,
    });
    if (!response.ok) throw new CartNetworkError(response.status);
    const result = (await response.json()) as { cart: CartResponse | null };
    return { cart: result.cart };
  }

  const { getCart } = await getShopifyStandardActions();
  if (!getCart) {
    throw new Error(
      "Standard Actions not available. Ensure the Shopify script tag is loaded before calling fetchCart.",
    );
  }
  const result = (await getCart(cartId ? { cartId } : undefined, {
    signal,
  })) as { cart: CartResponse | null };
  return { cart: result.cart };
}

function fetchCartData(cartId?: string | null, signal?: AbortSignal): Promise<CartData | null> {
  return fetchCart(cartId, signal).then(({ cart }) =>
    cart
      ? {
          ...cart,
          checkoutUrl: cart.checkoutUrl ?? null,
          note: extractNoteFromCart(cart),
          attributes: cart.attributes ?? [],
        }
      : null,
  );
}

// Standard Actions can add or remove a cart suffix. If either snapshot contains siblings
// with the same base, only exact IDs can tell us which line owns the fields and errors.
function uniqueLineIds(lines: CartLine[]): Map<string, string | null> {
  const unique = new Map<string, string | null>();
  for (const { id } of lines) {
    const base = id.replace(/^([^?]+)\?cart=[^?&#]+$/, "$1");
    unique.set(base, unique.has(base) ? null : id);
  }
  return unique;
}

function remapLineErrorMap(
  lines: Map<string, CartErrorGroup>,
  renames: Map<string, string>,
): Map<string, CartErrorGroup> {
  let changed = false;
  const remapped = new Map<string, CartErrorGroup>();
  for (const [id, group] of lines) {
    const nextId = renames.get(id) ?? id;
    if (nextId !== id) changed = true;
    const existing = remapped.get(nextId);
    remapped.set(nextId, existing ? mergeErrorGroups(existing, group) : group);
  }
  return changed ? remapped : lines;
}

// Keep projected line errors attached and clearable when adopting a canonicalized `?cart=` ID.
function remapCanonicalLineErrors(store: CartStoreContext, renames: Map<string, string>): void {
  for (const error of store.projectedErrors) {
    error.keys = error.keys.map((key) => {
      if (!key.startsWith(LINE_KEY_PREFIX)) return key;
      const current = key.slice(LINE_KEY_PREFIX.length);
      const renamed = renames.get(current);
      if (!renamed) return key;
      // The projector still emits its original ID. Collapse successive renames into one hop.
      const aliases = (error.lineAliases ??= new Map());
      const original = [...aliases].find(([, id]) => id === current)?.[0] ?? current;
      if (original === renamed) aliases.delete(original);
      else aliases.set(original, renamed);
      return lineKey(renamed);
    });
    if (error.lineAliases?.size === 0) error.lineAliases = undefined;
  }
}

function hasLinePrices(line: CartLine): boolean {
  return Boolean(line.cost?.amountPerQuantity && line.cost.subtotalAmount && line.cost.totalAmount);
}

function previousLinesByServerId(previous: CartData, cart: CartData): Map<string, CartLine> {
  const before = getLines(previous);
  const byId = new Map(before.map((line) => [line.id, line]));
  if (previous.id !== cart.id) return byId;
  const oldIds = uniqueLineIds(before);
  for (const [base, id] of uniqueLineIds(getLines(cart))) {
    const oldId = oldIds.get(base);
    if (!oldId || !id || id === oldId || (base !== id && base !== oldId)) continue;
    const prior = byId.get(oldId);
    if (prior) byId.set(id, prior);
  }
  return byId;
}

// A custom cart fragment can include allocations that a minimal event omits. A changed
// quantity or total invalidates the old breakdown, but doesn't tell us what replaced it.
function missingUpdatedDiscounts(previous: CartLine | undefined, next: CartLine): boolean {
  if (!previous || "discountAllocations" in next || !("discountAllocations" in previous)) {
    return false;
  }
  const allocations = previous.discountAllocations;
  if (!Array.isArray(allocations) || allocations.length === 0) return false;
  const before = previous.cost.totalAmount;
  const after = next.cost.totalAmount;
  return (
    previous.quantity !== next.quantity ||
    before.amount !== after.amount ||
    before.currencyCode !== after.currencyCode
  );
}

function hasCartRecovery(revalidation: CartRevalidation): boolean {
  return (
    revalidation.preserveLineCosts === true ||
    revalidation.hasDeferredLines === true ||
    (revalidation.needsLineCosts?.size ?? 0) > 0 ||
    (revalidation.needsDiscountAllocations?.size ?? 0) > 0
  );
}

function hasTrackedLine(
  pending: Set<string> | undefined,
  prior: CartLine | undefined,
  line: CartLine,
): boolean {
  return Boolean(pending?.has(line.id) || (prior !== undefined && pending?.has(prior.id)));
}

function prunePendingLineIds(
  pending: Set<string> | undefined,
  surviving: Set<string>,
): Set<string> | undefined {
  if (!pending) return undefined;
  for (const id of pending) {
    if (!surviving.has(id)) pending.delete(id);
  }
  return pending.size > 0 ? pending : undefined;
}

function trackLineCostRecovery(
  store: CartStoreContext,
  prior: CartLine | undefined,
  line: CartLine,
  merged: CartLine,
  requested: boolean,
): void {
  const pending = store.revalidation.needsLineCosts;
  const trackedPrior = prior !== undefined && pending?.delete(prior.id) === true;
  if (hasLinePrices(merged)) {
    pending?.delete(line.id);
    return;
  }
  if ((!requested && prior !== undefined && hasLinePrices(prior)) || trackedPrior) {
    (store.revalidation.needsLineCosts ??= new Set()).add(line.id);
  }
}

function trackDiscountAllocationRecovery(
  store: CartStoreContext,
  prior: CartLine | undefined,
  line: CartLine,
  staleDiscounts: boolean,
): void {
  const pending = store.revalidation.needsDiscountAllocations;
  const trackedPrior = prior !== undefined && pending?.delete(prior.id) === true;
  if (staleDiscounts) {
    (store.revalidation.needsDiscountAllocations ??= new Set()).add(line.id);
    return;
  }
  if (!pending) return;
  if ("discountAllocations" in line) pending.delete(line.id);
  else if (trackedPrior) pending.add(line.id);
}

function quantityResponseLine(
  prior: CartLine | undefined,
  line: CartLine,
  targeted: boolean,
  acceptIncomplete: boolean,
  store: CartStoreContext,
): CartLine | undefined {
  // Targeted lines may have changed variant or selling plan under the same ID and quantity,
  // so only untouched survivors inherit omitted cost fields from their previous snapshot.
  const merged = targeted ? mergeServerLine(prior, line) : mergeQuantityLine(prior, line);
  const staleDiscounts = missingUpdatedDiscounts(prior, line);
  trackLineCostRecovery(store, prior, line, merged, acceptIncomplete);
  trackDiscountAllocationRecovery(store, prior, line, staleDiscounts);
  const incomplete = !acceptIncomplete && !hasLinePrices(merged);
  if (!incomplete && !staleDiscounts) return merged;

  store.revalidation.preserveLineCosts = true;
  requestCartRevalidation(store);
  if (incomplete) {
    // Only defer a new line. Keep a hydrated survivor usable, but don't hide a line
    // that already had only a total (e.g. from a previous Standard Actions update).
    if (!prior) return undefined;
    if (hasLinePrices(prior)) return { ...prior, id: line.id };
  }
  return { ...merged, ...(staleDiscounts && { discountAllocations: [] }) };
}

function clearRecoveryIfComplete(store: CartStoreContext): void {
  if (
    store.revalidation.hasDeferredLines ||
    store.revalidation.requested ||
    store.revalidation.needsLineCosts ||
    store.revalidation.needsDiscountAllocations
  ) {
    return;
  }
  store.revalidation.preserveLineCosts = false;
  clearProjectedErrors(store, [REVALIDATION_ERROR_KEY]);
}

function settlePendingCartRecovery(
  store: CartStoreContext,
  nodes: CartLine[],
  hadRecovery: boolean,
): void {
  const surviving = new Set(nodes.map((node) => node.id));
  store.revalidation.needsLineCosts = prunePendingLineIds(
    store.revalidation.needsLineCosts,
    surviving,
  );
  store.revalidation.needsDiscountAllocations = prunePendingLineIds(
    store.revalidation.needsDiscountAllocations,
    surviving,
  );
  if (hadRecovery) clearRecoveryIfComplete(store);
}

function deletePendingLineIds(
  pending: Set<string> | undefined,
  removedIds: string[],
): Set<string> | undefined {
  if (!pending) return undefined;
  for (const id of removedIds) pending.delete(id);
  return pending.size > 0 ? pending : undefined;
}

function reconcilePartialLineRecovery(
  store: CartStoreContext,
  updates: LineRecoveryUpdate[],
  removedIds: string[] = [],
): void {
  const { revalidation } = store;
  if (!revalidation.needsLineCosts && !revalidation.needsDiscountAllocations) return;
  for (const { prior, server, merged } of updates) {
    trackLineCostRecovery(store, prior, server, merged, true);
    trackDiscountAllocationRecovery(store, prior, server, false);
  }
  revalidation.needsLineCosts = deletePendingLineIds(revalidation.needsLineCosts, removedIds);
  revalidation.needsDiscountAllocations = deletePendingLineIds(
    revalidation.needsDiscountAllocations,
    removedIds,
  );
  clearRecoveryIfComplete(store);
}

function adoptQuantityLines(
  store: CartStoreContext,
  previous: CartData,
  cart: CartData,
  requested: ChangeLineQuantityPayload[],
): CartData {
  const hadRecovery = hasCartRecovery(store.revalidation);
  const serverLines = getLines(cart);
  const byId = previousLinesByServerId(previous, cart);
  const renames = new Map<string, string>();
  const targets = new Set(requested.map(({ lineId }) => lineId));
  const matched = new Set(serverLines.map((line) => byId.get(line.id)?.id ?? line.id));
  // A single-line update (such as a variant swap) can return the updated line under a new ID or
  // merge it into an existing line. Adopt returned lines immediately so confirmed changes stay visible.
  const hasUnmatchedUpdate = requested.some(
    ({ lineId, quantity }) => quantity > 0 && !matched.has(lineId),
  );
  const nodes: CartLine[] = [];
  let deferredNewLine = false;
  for (const line of serverLines) {
    const prior = byId.get(line.id);
    const targeted = targets.has(prior?.id ?? line.id);
    const merged = quantityResponseLine(
      prior,
      line,
      targeted,
      targeted || hasUnmatchedUpdate,
      store,
    );
    if (!merged) {
      deferredNewLine = true;
      continue;
    }
    if (prior && prior.id !== line.id) renames.set(prior.id, line.id);
    nodes.push(merged);
  }
  store.revalidation.hasDeferredLines = deferredNewLine;
  settlePendingCartRecovery(store, nodes, hadRecovery);
  if (renames.size) remapCanonicalLineErrors(store, renames);
  return { ...previous, lines: { ...previous.lines, ...cart.lines, nodes } };
}

// Lines settle per transaction; every other field of a mutation response comes from
// addSnapshotFields, which applies the snapshot ordering guards.
function adoptServerLines<TData extends CartData>(
  store: CartStoreContext,
  previous: TData,
  authoritative: CartData,
): TData {
  const hadRecovery = hasCartRecovery(store.revalidation);
  const previousLines = hadRecovery
    ? previousLinesByServerId(previous, authoritative)
    : new Map(getLines(previous).map((line) => [line.id, line]));
  const renames = new Map<string, string>();
  const nodes = getLines(authoritative).map((line) => {
    const prior = previousLines.get(line.id);
    const merged = mergeServerLine(prior, line);
    if (hadRecovery) {
      trackLineCostRecovery(store, prior, line, merged, true);
      trackDiscountAllocationRecovery(store, prior, line, false);
      if (prior && prior.id !== line.id) renames.set(prior.id, line.id);
    }
    return merged;
  });
  if (hadRecovery) {
    store.revalidation.hasDeferredLines = false;
    settlePendingCartRecovery(store, nodes, true);
    if (renames.size) remapCanonicalLineErrors(store, renames);
  }
  return { ...previous, lines: { ...previous.lines, ...authoritative.lines, nodes } };
}

function revalidatedLine(
  prior: CartLine | undefined,
  line: CartLine,
  recovering: boolean,
  revalidation: CartRevalidation,
  missingLineCosts: Set<string>,
  missingDiscountAllocations: Set<string>,
): CartLine {
  const merged = revalidation.preserveLineCosts
    ? mergeQuantityLine(prior, line)
    : mergeServerLine(prior, line);
  if (!recovering) return merged;
  const staleDiscounts = missingUpdatedDiscounts(prior, line);
  const resolved = staleDiscounts ? { ...merged, discountAllocations: [] } : merged;

  // getCart can return totals only. Keep confirmed quantities, totals, and line membership,
  // and leave recovery scoped to lines that lost previously displayed prices.
  if (
    !hasLinePrices(resolved) &&
    (hasTrackedLine(revalidation.needsLineCosts, prior, line) ||
      (revalidation.preserveLineCosts && prior !== undefined && hasLinePrices(prior)))
  ) {
    missingLineCosts.add(line.id);
  }
  if (
    (hasTrackedLine(revalidation.needsDiscountAllocations, prior, line) &&
      !("discountAllocations" in line)) ||
    staleDiscounts
  ) {
    missingDiscountAllocations.add(line.id);
  }
  return resolved;
}

function mergeAuthoritativeCartData(
  previous: CartData,
  authoritative: CartData,
  revalidation: CartRevalidation,
): {
  data: CartData;
  renames: Map<string, string>;
  missingLineCosts: Set<string>;
  missingDiscountAllocations: Set<string>;
} {
  const previousLines = previousLinesByServerId(previous, authoritative);
  const renames = new Map<string, string>();
  const missingLineCosts = new Set<string>();
  const missingDiscountAllocations = new Set<string>();
  const recovering = hasCartRecovery(revalidation);
  const lines = getLines(authoritative).map((line) => {
    const prior = previousLines.get(line.id);
    const merged = revalidatedLine(
      prior,
      line,
      recovering,
      revalidation,
      missingLineCosts,
      missingDiscountAllocations,
    );
    if (prior && prior.id !== line.id) renames.set(prior.id, line.id);
    return merged;
  });
  const {
    checkoutUrl,
    cost,
    lines: authoritativeConnection,
    note,
    ...authoritativeFields
  } = authoritative;
  return {
    data: {
      ...previous,
      ...authoritativeFields,
      cost: { ...previous.cost, ...cost },
      lines: { ...previous.lines, ...authoritativeConnection, nodes: lines },
      ...(checkoutUrl !== undefined && { checkoutUrl }),
      ...(note !== undefined && { note }),
    },
    renames,
    missingLineCosts,
    missingDiscountAllocations,
  };
}

function fetchCartRevalidationData(cartId: string, signal: AbortSignal): Promise<CartData | null> {
  return fetchCart(cartId, signal).then(({ cart }) =>
    cart ? cartResponseFromStandardEvent(cart as unknown as StandardEventCart) : null,
  );
}

function isCurrentCartRevalidationRequest(
  store: CartStoreContext,
  request: ActiveCartRevalidation,
): boolean {
  return (
    !request.controller.signal.aborted &&
    store.revalidation.active === request &&
    store.generation === request.generation &&
    store.mutationRevision === request.mutationRevision &&
    store.transactions.length === 0 &&
    store.settled.data.id === request.cartId
  );
}

// Merges authoritative fields for a same-cart revalidation, or adopts a
// discovered cart when the refresh had no cart id.
function applyCartRevalidation(
  store: CartStoreContext,
  request: ActiveCartRevalidation,
  cart: CartData | null,
): void {
  if (!isCurrentCartRevalidationRequest(store, request)) return;

  if (request.cartId === null) {
    // A null result isn't an error (an out-of-band creation hasn't propagated
    // yet); adopt the cart once it appears. hydrateCartInStore resets
    // revalidation state.
    if (cart) {
      hydrateCartInStore(store, cart);
      return;
    }
    store.revalidation.visible = false;
    publishVisibleState(store);
    return;
  }

  if (!cart) throw new Error(CART_REVALIDATION_ERROR_MESSAGE);
  if (cart.id !== request.cartId) {
    // A configured endpoint resolves the cart from its cookie, which an external
    // operation can swap for a different cart. Treat the response as an
    // authoritative replacement; hydrateCartInStore adopts it and clears
    // revalidation state so clients don't stay stuck with revalidating: true.
    hydrateCartInStore(store, cart);
    return;
  }
  const { data, renames, missingLineCosts, missingDiscountAllocations } =
    mergeAuthoritativeCartData(store.settled.data, cart, store.revalidation);
  if (renames.size) remapCanonicalLineErrors(store, renames);
  store.settled = { ...store.settled, data };
  settledLineSequencesByStore.delete(store);
  store.revalidation.hasDeferredLines = false;
  store.revalidation.needsLineCosts = missingLineCosts.size > 0 ? missingLineCosts : undefined;
  store.revalidation.needsDiscountAllocations =
    missingDiscountAllocations.size > 0 ? missingDiscountAllocations : undefined;
  const incompleteRecovery = missingLineCosts.size > 0 || missingDiscountAllocations.size > 0;
  store.revalidation.preserveLineCosts = incompleteRecovery;
  if (incompleteRecovery) {
    addProjectedError(store, [REVALIDATION_ERROR_KEY], (state, timestampMs) =>
      writeNetworkError(state, new Error(CART_REVALIDATION_ERROR_MESSAGE), timestampMs),
    );
  }
  store.revalidation.visible = false;
  publishVisibleState(store);
}

function refreshCartInStore(store: CartStoreContext): void {
  // Reconcile through the queue so the refresh stays non-blocking. revalidateCartWhenIdle
  // waits for a running load and in-flight work, then revalidates the cart the store has by
  // then, or with no cart id discovers a cart created out of band.
  requestCartRevalidation(store);
  publishVisibleState(store);
  revalidateCartWhenIdle(store);
}

function revalidateCartWhenIdle(store: CartStoreContext): void {
  if (
    !store.revalidation.requested ||
    store.revalidation.active ||
    store.activeCartLoad ||
    store.transactions.length > 0 ||
    store.activeMutationTransports.size > 0
  ) {
    return;
  }

  store.revalidation.requested = false;
  clearProjectedErrors(store, [REVALIDATION_ERROR_KEY]);
  publishVisibleState(store);

  // No cart id: discover one with a full-cart load instead of revalidating.
  const cartId = store.settled.data.id;
  const controller = new AbortController();
  let request: ActiveCartRevalidation;
  const revalidationFetch = cartId
    ? fetchCartRevalidationData(cartId, controller.signal)
    : fetchCartData(null, controller.signal);
  const promise = revalidationFetch
    .then((cart) => applyCartRevalidation(store, request, cart))
    .catch((error: unknown) => {
      if (isAbortError(error) || !isCurrentCartRevalidationRequest(store, request)) return;
      store.revalidation.visible = false;
      addProjectedError(store, [REVALIDATION_ERROR_KEY], (state, timestampMs) =>
        writeNetworkError(state, new Error(CART_REVALIDATION_ERROR_MESSAGE), timestampMs),
      );
      publishVisibleState(store);
    })
    .finally(() => {
      if (store.revalidation.active === request) store.revalidation.active = null;
      revalidateCartWhenIdle(store);
    });
  request = {
    cartId,
    controller,
    generation: store.generation,
    mutationRevision: store.mutationRevision,
    promise,
  };
  store.revalidation.active = request;
}

async function refreshCheckoutUrl(store: CartStoreContext): Promise<void> {
  const { cart } = await fetchCart(store.observable.state.data.id);
  const current = store.observable.state;
  if (!cart || (current.data.id && current.data.id !== cart.id)) return;
  const checkoutUrl = cart.checkoutUrl ?? null;
  if (current.data.checkoutUrl === checkoutUrl) return;
  store.settled = {
    ...store.settled,
    data: { ...store.settled.data, checkoutUrl },
  };
  publishVisibleState(store);
}

/** @internal */
export function revalidateConnectedCartCheckoutUrls(): void {
  if (typeof window === "undefined") return;
  for (const store of connectedCartStores) {
    const state = store.observable.state;
    if (!state.data.checkoutUrl || state.data.totalQuantity === 0) continue;
    refreshCheckoutUrl(store).catch(() => {});
  }
}

/**
 * Creates a cart store that holds the cart and applies cart changes before the server responds.
 *
 * Call `connect()` to start the store and `destroy()` to stop it. The React and Vue cart providers call both for you.
 *
 * @example
 * ```ts
 * // With synchronous loader data
 * const store = createCartStore({
 *   initialData: { cart: loaderData.cart },
 * });
 *
 * // With deferred/streamed data
 * const store = createCartStore({
 *   initialData: cartPromise,
 * });
 *
 * // Empty — loads the cart on connect()
 * const store = createCartStore();
 * ```
 * @publicDocs
 */
export type CreateCartStoreForDocs =
  /**
   * @param options - The cart that the server loaded for the first render.
   * @returns The cart store. Read the cart with `getState()` and listen for changes with `subscribe()`.
   */
  (options?: CreateCartStoreOptions) => CartStore;
