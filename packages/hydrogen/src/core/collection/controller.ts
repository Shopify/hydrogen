import { getLogger } from "../logging";
import { loadStandardEvents } from "../shopify-scripts/load-standard-events";
import { VIEW_EVENT_TAG_NAME } from "../shopify-scripts/view-event-element";
import {
  createControlledStore,
  type CollectionData,
  type CollectionHistoryStrategy,
  type CollectionStore,
} from "./collection";
import { createCollectionReconciler } from "./reconciler";
import {
  collectionUpdateSpec,
  createCollectionUpdatePayload,
  createUpdateEvents,
  type BrowseState,
} from "./update-events";
import { browseStateEqual } from "./url";

const log = getLogger("collection");

/** Options for `createCollectionController`. */
export interface CreateCollectionControllerOptions {
  /** The collection that your loader fetched. */
  data: CollectionData;
  /** Current URL search string from your router, with or without a leading `?`. */
  urlSearch: string;
  /**
   * Navigates your router to the search string after the customer changes the filters or the
   * sort. The string starts with `?`, or is empty when no params remain. Push a new history entry
   * for `push`, and replace the current entry for `replace`.
   */
  navigate: (searchString: string, strategy: CollectionHistoryStrategy) => void;
}

/**
 * The store of a controller. The controller syncs it with the URL and your loader data, so it has
 * no methods that do the same.
 */
export type CollectionControllerStore = Omit<
  CollectionStore,
  "setOnBrowseChange" | "syncFromParams" | "settle" | "matchesParams"
>;

/** The collection store of a page, kept in sync with the URL and your loader data. */
export interface CollectionController {
  /** The store of the page. It stays the same for the life of the controller. */
  store: CollectionControllerStore;
  /**
   * Gives the controller the current URL search and loader data. Call it on the client after the
   * controller is created, such as on mount, and each time the URL or the data changes. Without
   * it, the controller sends no events and doesn't sync the store with the URL. Give the new data
   * and its count together.
   *
   * The first call starts the events, and a call after `destroy()` starts them again.
   *
   * The view event uses the data of the first call and of the first call for each new handle. If
   * that data has no `id` and `productsCount`, no view is sent for the handle, so call it after
   * your data arrives.
   *
   * It can call `navigate` before it returns. With signals, call it outside a tracked scope, such
   * as in Svelte `untrack` or Solid `on`.
   */
  update(input: { urlSearch: string; data: CollectionData }): void;
  /**
   * Stops the events and rejects the pending update promises with an `AbortError`.
   *
   * Call it when the page unmounts or is hidden. Don't call it in the cleanup of the effect that
   * calls `update()`: each rerun would reject the pending promises, and the next `update()` sends
   * `shopify:collection:view` again.
   */
  destroy(): void;
}

// The `CollectionView` elements that send the collection view event in place of the controller.
const viewSuppressions = new WeakMap<CollectionControllerStore, { count: number }>();

/**
 * Stops the controller of `store` from sending `shopify:collection:view` until the returned
 * function runs. The controller checks it when it dispatches the event.
 *
 * @internal
 */
export function suppressCollectionViewEvent(store: CollectionControllerStore): () => void {
  const suppression = viewSuppressions.get(store);
  if (!suppression) return () => {};
  suppression.count++;
  return () => {
    suppression.count--;
  };
}

/**
 * Creates the collection store of a collection page, and keeps it in sync with the URL and your
 * loader data. Use it on a framework without a Hydrogen binding. In React and Vue,
 * `CollectionProvider` uses it for you.
 *
 * The controller sends Shopify's Standard Events from the document, or from the submitted form
 * while the form is on the page:
 * - On a collection page with `id` and `productsCount` in `data`: `shopify:collection:view` on the
 *   first `update()` and for each new handle, and `shopify:collection:update` for each filter or
 *   sort change of the customer. The update promise resolves with the `productsCount` of the new
 *   data. Without `initializeShopifyScripts`, which registers the view element, the controller
 *   sends no view event.
 *
 * A change from the URL, such as on back or forward navigation, sends no event and rejects the
 * pending promises with an `AbortError`. A promise rejects with a `TimeoutError` after 30 seconds.
 *
 * @param options - The loader data, the current URL search string, and the navigate function.
 * @returns The controller with the store, `update()`, and `destroy()`.
 * @example
 * ```ts
 * const controller = createCollectionController({
 *   data: { id: collection.id, handle, productsCount: products.length, dataSearch },
 *   urlSearch: location.search,
 *   navigate: (search, strategy) => router.go(search, { replace: strategy === "replace" }),
 * });
 * controller.update({ urlSearch: location.search, data });
 * // On each route change, outside a tracked scope: controller.update({ urlSearch, data });
 * // When the page unmounts or is hidden, not in the cleanup of the update effect:
 * controller.destroy();
 * ```
 * @publicDocs
 */
export function createCollectionController({
  data,
  urlSearch,
  navigate,
}: CreateCollectionControllerOptions): CollectionController {
  // A copy, so a caller that changes its data object in place, such as a Vue reactive object,
  // doesn't also change the data that `update()` compares with.
  let current = { ...data };
  let currentUrlSearch = urlSearch;
  let connected = false;
  // Changes on each start and stop, so a view event that waits for the module checks it.
  let generation = 0;
  const suppression = { count: 0 };
  let warnedPartialData = false;
  // The filters and sort of the last change.
  let lastChange: BrowseState;
  const updates = createUpdateEvents(collectionUpdateSpec);

  const { store, reinit } = createControlledStore(data, urlSearch, (state, source, form) =>
    guard(() => {
      if (source === "settle") return settle();
      if (browseStateEqual(state, lastChange)) return;
      lastChange = state;
      const payload = connected && source === "action" && createPayload(state);
      if (!payload) return updates.abort();
      updates.send(payload, () => (form?.isConnected ? form : document));
    }),
  );
  lastChange = store.getState();
  viewSuppressions.set(store, suppression);

  const reconciler = createCollectionReconciler(
    { getStore: () => store, readUrlSearch: () => currentUrlSearch, emitChange: navigate },
    urlSearch,
  );
  store.setOnBrowseChange(reconciler.handleBrowseChange);

  const createPayload = (state: BrowseState) => {
    const { id, handle, productsCount } = current;
    if (id === undefined || productsCount === undefined) return undefined;
    return createCollectionUpdatePayload({ id, handle, productsCount }, state);
  };

  const settle = () => {
    const count = current.productsCount;
    // The store is idle after this settle, so no later data resolves the pending updates.
    if (count === undefined) return updates.abort();
    updates.resolve({ productsCount: count });
  };

  const sendView = () => {
    if (typeof customElements === "undefined") return;
    const { id, handle, productsCount } = current;
    if (id === undefined || productsCount === undefined) return;
    const viewGeneration = generation;
    // Waits like a view element: `ShopifyScripts` defines the element after `DOMContentLoaded` and
    // after it starts the page view events. Without `ShopifyScripts`, no view event is sent.
    Promise.all([loadStandardEvents(), customElements.whenDefined(VIEW_EVENT_TAG_NAME)]).then(
      ([{ CollectionViewEvent }]) =>
        guard(() => {
          if (viewGeneration !== generation || suppression.count > 0) return;
          document.dispatchEvent(
            new CollectionViewEvent({ collection: { id, handle, productsCount } }),
          );
        }),
      () => {},
    );
  };

  const warnOnPartialData = (next: CollectionData) => {
    if (warnedPartialData) return;
    if ((next.id === undefined) === (next.productsCount === undefined)) return;
    warnedPartialData = true;
    log.warn(
      "The collection data has only one of `id` and `productsCount`, so no collection events are sent. Pass both to send `shopify:collection:view` and `shopify:collection:update`, or neither.",
    );
  };

  const start = () => {
    connected = true;
    generation++;
    sendView();
  };

  return {
    store,
    update(input) {
      if (__DEV__) warnOnPartialData(input.data);
      const previous = current;
      const previousUrlSearch = currentUrlSearch;
      current = { ...input.data };
      currentUrlSearch = input.urlSearch;
      const newCollection = input.data.handle !== previous.handle;
      if (newCollection) {
        updates.abort();
        reinit(input.data.handle, input.urlSearch);
        lastChange = store.getState();
        reconciler.reset(input.urlSearch);
        generation++;
        if (connected) sendView();
      }
      const starting = !connected;
      if (starting) start();
      if (
        starting ||
        newCollection ||
        input.urlSearch !== previousUrlSearch ||
        input.data.dataSearch !== previous.dataSearch
      ) {
        reconciler.reconcile(input.urlSearch, input.data.dataSearch);
      }
    },
    destroy() {
      if (!connected) return;
      connected = false;
      generation++;
      updates.stop();
    },
  };
}

// Analytics must never stop the navigation or the store updates.
function guard(run: () => void): void {
  try {
    run();
  } catch (error) {
    log.error("collection events failed", { error });
  }
}
