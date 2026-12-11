import type * as StandardEvents from "../../../vendor/standard-events";
import { getLogger } from "../logging";
import { withStandardEvents } from "../shopify-scripts/load-standard-events";
import type { CollectionState, ProductFilter } from "./state";

const log = getLogger("collection");

/** Time after which a pending update promise rejects with a `TimeoutError`. */
const TIMEOUT_MS = 30_000;

/** The filters and sort of a collection store. */
export type BrowseState = Pick<CollectionState, "filters" | "sortKey" | "reverse">;

type CollectionPayload = Omit<StandardEvents.CollectionUpdatePayload, "promise">;
type StandardProductFilter = NonNullable<CollectionPayload["productFilters"]>[number];

/** What makes one kind of update event, such as `shopify:collection:update`. */
interface UpdateEventsSpec<Payload, Result> {
  /** The name of the updates in log messages, such as `collection update`. */
  name: string;
  /** Returns the event class from the Standard Events module. */
  getEventClass: (
    module: typeof StandardEvents,
  ) => (new (payload: Payload & { promise: Promise<Result> }) => Event) | undefined;
  /** The message of the `AbortError` that rejects the pending promises. */
  abortMessage: string;
}

/** Sends update events and settles their promises. */
export interface UpdateEvents<Payload, Result> {
  /**
   * Sends one event with a promise. The event waits for the Standard Events module, and goes to
   * the target that `getTarget` returns then.
   */
  send(payload: Payload, getTarget: () => EventTarget): void;
  /** Resolves the pending promises with `result`. */
  resolve(result: Result): void;
  /** Rejects the pending promises with an `AbortError`. */
  abort(): void;
  /** Rejects the pending promises, and drops the events that wait for the module. */
  stop(): void;
}

type Update<Result> = {
  resolve: (result: Result) => void;
  reject: (reason: unknown) => void;
};

/** The update lifecycle of update events, such as `shopify:collection:update`. */
export function createUpdateEvents<Payload, Result>(
  spec: UpdateEventsSpec<Payload, Result>,
): UpdateEvents<Payload, Result> {
  let pending: Update<Result>[] = [];
  // Changes on `stop()`, so the events that wait for the module are dropped.
  let generation = 0;

  const abort = (updates: Update<Result>[]) => {
    for (const update of updates) update.reject(new DOMException(spec.abortMessage, "AbortError"));
  };

  return {
    send(payload, getTarget) {
      const current = generation;
      const finish =
        <T>(settle: (value: T) => void) =>
        (value: T) => {
          clearTimeout(timer);
          pending = pending.filter((candidate) => candidate !== created);
          settle(value);
        };
      // The promise executor runs right away and sets both functions.
      const created: Update<Result> = { resolve: () => {}, reject: () => {} };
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

    resolve(result) {
      for (const update of pending.slice()) update.resolve(result);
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
};

/**
 * Returns the `shopify:collection:update` payload, without the promise, for a change to `state`.
 * The collection's `productsCount` is the count before the change.
 *
 * @internal
 */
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
