import type { ProductFilter } from "../shopify/catalog.ts";
import {
  COLLECTION_UPDATE_EVENT_NAME,
  COLLECTION_VIEW_EVENT_NAME,
  PRODUCT_VIEW_EVENT_NAME,
  promiseEvents,
  type PromiseEvent,
  type RecordedStandardEvent,
} from "../shopify/standard-events.ts";
import {
  EVENT_OUTCOME_WAIT_MS,
  fail,
  noEvent,
  type Verdict,
  type VerifyEventsInput,
} from "./verdict.ts";

/** A recorded `shopify:product:view` message. */
type ProductView = Extract<RecordedStandardEvent, { name: typeof PRODUCT_VIEW_EVENT_NAME }>;
/** A recorded `shopify:collection:view` message. */
type CollectionView = Extract<RecordedStandardEvent, { name: typeof COLLECTION_VIEW_EVENT_NAME }>;

/** No promise to wait for: `waitForOutcomes` is not read. */
type VerifyBrowseInput = Omit<VerifyEventsInput, "waitForOutcomes"> & {
  /** The pinned collection. */
  collectionHandle: string;
  /** The pinned product in it. */
  productHandle: string;
};

/**
 * The first `shopify:product:view` with `context: "page"` at or after `agentStart`, or
 * `undefined`. Views with another context (cards, recommendations, dialogs) never count.
 */
export function firstProductPageView(
  events: readonly RecordedStandardEvent[],
  agentStart: number,
): ProductView | undefined {
  return events.find(
    (event): event is ProductView =>
      event.order >= agentStart &&
      event.name === PRODUCT_VIEW_EVENT_NAME &&
      event.context === "page",
  );
}

/**
 * Decides the result of `browse-from-collection` from the recorded collection and product views
 * and, only when no product page view was recorded, from whether the agent confirmed completion.
 * These events have no promise, so nothing is awaited. The caller stops the agent at the first
 * product page view (see {@link firstProductPageView}) and confirms the detach first. First match
 * decides:
 *
 * 1. No product page view: fail when the agent confirmed completion, else indeterminate.
 * 2. Its product handle is not the pinned product's: fail.
 * 3. No `shopify:collection:view` was recorded before it (before or after the agent start): fail.
 * 4. The last `shopify:collection:view` before it is not for the pinned collection: fail. This
 *    catches a detour through another collection after the pinned collection page loaded.
 * 5. Else pass.
 */
export function verifyBrowseFromCollection({
  events,
  agentStart,
  collectionHandle,
  productHandle,
  agentCompleted,
}: VerifyBrowseInput): Verdict {
  const opened = firstProductPageView(events, agentStart);
  if (opened === undefined) {
    return noEvent(
      agentCompleted,
      'The agent reports that it opened the product page, but no shopify:product:view event with context "page" was dispatched.',
      'No shopify:product:view event with context "page" was recorded by the time Stagehand was disconnected.',
    );
  }
  if (opened.handle !== productHandle) {
    return fail("The product page that opened is not the pinned product.");
  }
  const lastCollectionView = events.findLast(
    (event): event is CollectionView =>
      event.order < opened.order && event.name === COLLECTION_VIEW_EVENT_NAME,
  );
  if (lastCollectionView === undefined) {
    return fail(
      "No shopify:collection:view event for the pinned collection was dispatched before the product page opened.",
    );
  }
  if (lastCollectionView.handle !== collectionHandle) {
    return fail(
      "The last shopify:collection:view event before the product page opened is not for the pinned collection.",
    );
  }
  return {
    status: "pass",
    reason:
      "The collection page dispatched shopify:collection:view for the pinned collection, and then the pinned product's page dispatched shopify:product:view.",
  };
}

/** One recorded `shopify:collection:update` event and its outcome so far. */
type CollectionUpdate = PromiseEvent<typeof COLLECTION_UPDATE_EVENT_NAME>;

type VerifyFilterInput = VerifyEventsInput & {
  /** The pinned collection. */
  collectionHandle: string;
  /** The pinned filter value, as a Storefront API `ProductFilter`. */
  productFilter: ProductFilter;
  /** The pinned value's `count`: the number of the collection's products that match it. */
  count: number;
};

/**
 * The first `shopify:collection:update` event at or after `agentStart`, with its outcome so far, or
 * `undefined`.
 */
export function firstCollectionUpdate(
  events: readonly RecordedStandardEvent[],
  agentStart: number,
): CollectionUpdate | undefined {
  const [first] = promiseEvents(events, COLLECTION_UPDATE_EVENT_NAME, agentStart);
  return first;
}

/**
 * Decides the result of `filter-collection` from the first collection update and its outcome
 * and, only when no collection update was recorded, from whether the agent confirmed completion.
 * The caller stops the agent at the first collection update (see {@link firstCollectionUpdate})
 * and confirms the detach first. First match decides:
 *
 * 1. No collection update: fail when the agent confirmed completion, else indeterminate.
 * 2. Its collection handle is not the pinned collection's: fail.
 * 3. Its `productFilters` are not exactly the pinned filter (one filter, equal as JSON data in any
 *    key order): fail.
 * 4. It has a `sortKey`: fail.
 * 5. It has no promise: fail.
 * 6. It waits (through `waitForOutcomes`) for the outcome. The promise was rejected, also with
 *    `AbortError`: fail.
 * 7. No outcome in time: fail.
 * 8. The resolved `productsCount` is not an integer from 1 to the pinned `count`: fail. It is the
 *    number of loaded products, not the total, so the check is an upper bound (see TECH_DEBT.md).
 * 9. Else pass.
 */
export async function verifyFilterCollection({
  events,
  agentStart,
  agentCompleted,
  waitForOutcomes,
  collectionHandle,
  productFilter,
  count,
}: VerifyFilterInput): Promise<Verdict> {
  const update = firstCollectionUpdate(events, agentStart);
  if (update === undefined) {
    return noEvent(
      agentCompleted,
      "The agent reports that it applied the filter, but no shopify:collection:update event was dispatched.",
      "No shopify:collection:update event was recorded by the time Stagehand was disconnected.",
    );
  }
  const problem = updateProblem(update, collectionHandle, productFilter);
  if (problem !== undefined) return fail(problem);
  // The same first update, with its outcome so far: the list only grows.
  const outcome = (): CollectionUpdate | undefined => firstCollectionUpdate(events, agentStart);
  await waitForOutcomes(() => outcome()?.outcome !== undefined);
  return outcomeVerdict(outcome(), count);
}

/** A fail reason of rules 2 to 5 of {@link verifyFilterCollection}, or `undefined`. */
function updateProblem(
  update: CollectionUpdate,
  collectionHandle: string,
  productFilter: ProductFilter,
): string | undefined {
  const { input } = update;
  if (input.handle !== collectionHandle) {
    return "The first collection update is not for the pinned collection.";
  }
  const [only, ...others] = input.productFilters ?? [];
  if (only === undefined || others.length > 0 || !sameJson(only, productFilter)) {
    return "The product filters of the first collection update are not exactly the pinned filter value.";
  }
  if (input.hasSortKey) return "The first collection update has a sort key.";
  if (!input.hasPromise) {
    return "The first collection update had no promise, so its outcome is unknown.";
  }
  return undefined;
}

/** Rules 6 to 9 of {@link verifyFilterCollection}, from the outcome of the first update. */
function outcomeVerdict(update: CollectionUpdate | undefined, count: number): Verdict {
  if (update?.rejection !== undefined) {
    const { error } = update.rejection;
    const name = error === null ? "" : ` with ${error}`;
    return fail(`The first collection update promise was rejected${name}.`);
  }
  if (update?.result === undefined) {
    return fail(`The first collection update had no outcome within ${EVENT_OUTCOME_WAIT_MS} ms.`);
  }
  const loaded = update.result.productsCount;
  if (loaded === null || !Number.isInteger(loaded) || loaded < 1 || loaded > count) {
    return fail(
      `The first collection update promise resolved with ${loaded ?? "no"} loaded products. Expected from 1 to ${count}, the count of the filter value.`,
    );
  }
  return {
    status: "pass",
    reason: `The first collection update had only the pinned filter value and no sort key. Its promise resolved with ${loaded} loaded ${loaded === 1 ? "product" : "products"}, from 1 to ${count}, the count of the filter value. This is an upper bound, not an exact count.`,
  };
}

/** Equal as JSON data: the same keys and values, in any key order. */
function sameJson(first: unknown, second: unknown): boolean {
  if (!isPlainObject(first) || !isPlainObject(second)) return first === second;
  const keys = Object.keys(first);
  return (
    keys.length === Object.keys(second).length &&
    keys.every((key) => sameJson(first[key], second[key]))
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
