import type * as StandardEvents from "../../../vendor/standard-events";
import { getLogger } from "../logging";
import { withStandardEvents } from "../shopify-scripts/load-standard-events";
import { isSearchData, type CollectionData, type SearchCollectionData } from "./collection";
import type { CollectionState, ProductFilter } from "./state";

const log = getLogger("collection");

/** Time after which a pending update promise rejects with a `TimeoutError`. */
export const TIMEOUT_MS = 30_000;

/** The search term, filters, and sort of a collection store. */
export type BrowseState = Pick<CollectionState, "query" | "filters" | "sortKey" | "reverse">;

type PageData = CollectionData | SearchCollectionData;
type CollectionPayload = Omit<StandardEvents.CollectionUpdatePayload, "promise">;
type SearchPayload = Omit<StandardEvents.SearchUpdatePayload, "promise">;
type StandardProductFilter = NonNullable<CollectionPayload["productFilters"]>[number];

/**
 * What makes the update events of one page kind, such as `shopify:collection:update`. The event
 * class, the payload, and the result share their types, so a spec can't mix two kinds.
 */
interface UpdateEventsSpec<Payload, Result> {
  /** The name of the updates in log messages, such as `collection update`. */
  name: string;
  /** Returns the event class from the Standard Events module. */
  getEventClass: (
    module: typeof StandardEvents,
  ) => (new (payload: Payload & { promise: Promise<Result> }) => Event) | undefined;
  /** The message of the `AbortError` that rejects the pending promises. */
  abortMessage: string;
  /** Returns the payload, without the promise, for a change to `state`, or `undefined` for no event. */
  createPayload: (data: PageData, state: BrowseState) => Payload | undefined;
  /** Returns the result of the new data, or `undefined` when it has no count. */
  createResult: (data: PageData) => Result | undefined;
}

/** Sends update events and settles their promises. */
export interface UpdateEvents {
  /**
   * Sends one event with a promise for a change to `state`, and rejects the pending promises of
   * other search terms with an `AbortError`. The event waits for the Standard Events module, and
   * goes to the target that `getTarget` returns then. Without a payload, it sends no event and
   * rejects all pending promises.
   */
  send(data: PageData, state: BrowseState, getTarget: () => EventTarget): void;
  /**
   * Resolves the pending promises of the search term of `state` with the result of `data`, and
   * rejects the others with an `AbortError`.
   */
  resolve(data: PageData, state: BrowseState): void;
  /** Rejects the pending promises with an `AbortError`. */
  abort(): void;
  /** Rejects the pending promises, and drops the events that wait for the module. */
  stop(): void;
}

type Update<Result> = {
  key: string;
  resolve: (result: Result) => void;
  reject: (reason: unknown) => void;
};

/** The update lifecycle that collection and search update events share. */
export function createUpdateEvents<Payload, Result>(
  spec: UpdateEventsSpec<Payload, Result>,
): UpdateEvents {
  let pending: Update<Result>[] = [];
  // Changes on `stop()`, so the events that wait for the module are dropped.
  let generation = 0;

  const abort = (updates: Update<Result>[]) => {
    for (const update of updates) update.reject(new DOMException(spec.abortMessage, "AbortError"));
  };

  return {
    send(data, state, getTarget) {
      const payload = spec.createPayload(data, state);
      if (!payload) return abort(pending.slice());
      const key = state.query;
      // A new search term replaces the earlier one, so its pending updates can't finish.
      abort(pending.filter((update) => update.key !== key));
      const current = generation;
      const finish =
        <T>(settle: (value: T) => void) =>
        (value: T) => {
          clearTimeout(timer);
          pending = pending.filter((candidate) => candidate !== created);
          settle(value);
        };
      // The promise executor runs right away and sets both functions.
      const created: Update<Result> = { key, resolve: () => {}, reject: () => {} };
      // Not `Promise.withResolvers`, which older Safari versions don't have.
      const promise = new Promise<Result>((resolve, reject) => {
        created.resolve = finish(resolve);
        created.reject = finish(reject);
      });
      const timer = setTimeout(
        () => created.reject(new DOMException(`The ${spec.name} didn't finish.`, "TimeoutError")),
        TIMEOUT_MS,
      );
      // Listeners still see the rejection. The empty handler keeps an AbortError without listeners
      // from being reported as an unhandled rejection.
      promise.catch(() => {});
      pending.push(created);

      withStandardEvents(
        (module) => {
          if (current !== generation) return;
          try {
            const EventClass = spec.getEventClass(module);
            if (!EventClass) throw new TypeError(`Standard Events has no ${spec.name} event.`);
            getTarget().dispatchEvent(new EventClass({ ...payload, promise }));
          } catch (error) {
            created.reject(error);
            log.error(`${spec.name} event failed`, { error });
          }
        },
        (error) => created.reject(error),
      );
    },

    resolve(data, { query }) {
      const result = spec.createResult(data);
      // The store is idle when it settles, so without a result no later data resolves them.
      for (const update of pending.slice()) {
        if (result !== undefined && update.key === query) update.resolve(result);
        else abort([update]);
      }
    },

    abort: () => abort(pending.slice()),

    stop() {
      generation++;
      abort(pending.slice());
    },
  };
}

/** @internal */
export const collectionUpdateSpec: UpdateEventsSpec<
  CollectionPayload,
  StandardEvents.CollectionUpdateResult
> = {
  name: "collection update",
  getEventClass: (module) => module.CollectionUpdateEvent,
  abortMessage: "The collection changed, or the updates stopped, before the update finished.",
  // The collection's `productsCount` is the count before the change.
  createPayload(data, { filters, sortKey }) {
    if (isSearchData(data)) return undefined;
    const { id, handle, productsCount } = data;
    if (id === undefined || productsCount === undefined) return undefined;
    const payload: CollectionPayload = { collection: { id, handle, productsCount } };
    if (filters.length > 0) payload.productFilters = filters.map(toStandardProductFilter);
    if (sortKey !== undefined) payload.sortKey = sortKey;
    return payload;
  },
  createResult: (data) =>
    isSearchData(data) || data.productsCount === undefined
      ? undefined
      : { productsCount: data.productsCount },
};

/** @internal */
export const searchUpdateSpec: UpdateEventsSpec<SearchPayload, StandardEvents.SearchUpdateResult> =
  {
    name: "search update",
    getEventClass: (module) => module.SearchUpdateEvent,
    abortMessage: "The search term changed, or the updates stopped, before the update finished.",
    // An empty search term sends no event.
    createPayload: (data, state) =>
      isSearchData(data) && state.query ? { search: createSearchPayload(state) } : undefined,
    createResult: (data) =>
      isSearchData(data) && data.totalCount !== undefined
        ? { totalCount: data.totalCount }
        : undefined,
  };

/**
 * Returns the `search` payload of `shopify:search:update` for a search term, filters, and sort.
 *
 * @internal
 */
export function createSearchPayload({
  query,
  filters,
  sortKey,
}: BrowseState): SearchPayload["search"] {
  const search: SearchPayload["search"] = { query };
  if (filters.length > 0) search.productFilters = filters.map(toStandardProductFilter);
  // Search sorts only by relevance or price. Standard Events' `getSortKey` maps sort values the
  // same way.
  if (sortKey !== undefined) search.sortKey = sortKey === "PRICE" ? "PRICE" : "RELEVANCE";
  return search;
}

/**
 * Runs `run`, and logs `message` with the error when it throws. Analytics must never stop the
 * navigation or the store updates.
 *
 * @internal
 */
export function guard(run: () => void, message: string): void {
  try {
    run();
  } catch (error) {
    log.error(message, { error });
  }
}

/** Creates the collection update payload with filters in the Standard Events shape. */
export function createCollectionUpdatePayload(
  collection: CollectionPayload["collection"],
  { filters, sortKey }: BrowseState,
): CollectionPayload {
  const payload: CollectionPayload = { collection };
  if (filters.length > 0) payload.productFilters = filters.map(toStandardProductFilter);
  if (sortKey !== undefined) payload.sortKey = sortKey;
  return payload;
}

/** Converts Storefront API filters to the older Standard Events payload shape. */
function toStandardProductFilter(filter: ProductFilter): StandardProductFilter {
  return {
    ...optionalStandardField("available", filter.available),
    ...optionalStandardField("category", filter.category),
    ...optionalStandardField("price", toStandardPriceFilter(filter.price)),
    ...optionalStandardField("productMetafield", toStandardMetafield(filter.productMetafield)),
    ...optionalStandardField("productType", filter.productType),
    ...optionalStandardField("productVendor", filter.productVendor),
    ...optionalStandardField("tag", filter.tag),
    ...optionalStandardField(
      "taxonomyMetafield",
      toStandardTaxonomyMetafield(filter.taxonomyMetafield),
    ),
    ...optionalStandardField("variantMetafield", toStandardMetafield(filter.variantMetafield)),
    ...optionalStandardField("variantOption", filter.variantOption),
  };
}

function optionalStandardField<K extends keyof StandardProductFilter>(
  key: K,
  value: StandardProductFilter[K] | null | undefined,
): Partial<StandardProductFilter> {
  return value == null ? {} : { [key]: value };
}

function toStandardPriceFilter(
  price: ProductFilter["price"],
): StandardProductFilter["price"] | undefined {
  if (price == null || (price.min == null && price.max == null)) return undefined;

  return {
    ...(price.min == null ? {} : { min: price.min }),
    ...(price.max == null ? {} : { max: price.max }),
  };
}

function toStandardMetafield(
  metafield: ProductFilter["productMetafield"] | ProductFilter["variantMetafield"],
): StandardProductFilter["productMetafield"] | undefined {
  if (metafield == null) return undefined;

  return {
    namespace: metafield.namespace,
    key: metafield.key,
    ...(metafield.value == null ? {} : { value: metafield.value }),
  };
}

function toStandardTaxonomyMetafield(
  metafield: ProductFilter["taxonomyMetafield"],
): StandardProductFilter["taxonomyMetafield"] | undefined {
  if (metafield == null) return undefined;

  return {
    key: `${metafield.namespace}.${metafield.key}`,
    value: metafield.value,
  };
}
