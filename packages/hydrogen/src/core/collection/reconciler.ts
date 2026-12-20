import type {
  CollectionActionOptions,
  CollectionHistoryStrategy,
  CollectionStore,
} from "./collection";
import {
  collectionSearchEqual,
  hasPaginationCursor,
  mergeCollectionParams,
  normalizeCollectionSearch,
  parseBrowseParams,
} from "./url";

/**
 * Functions that connect a collection reconciler to your router and your collection store.
 */
export type ReconcilerCallbacks = {
  /** Returns the collection store. */
  getStore: () => CollectionStore;
  /** Returns the current URL search string from your router. */
  readUrlSearch: () => string;
  /**
   * Navigates your router to the search string. The string starts with `?`, or is empty when no params remain.
   *
   * Push a new history entry when `strategy` is `push`, and replace the current entry when `strategy` is `replace`.
   */
  emitChange: (searchString: string, strategy: CollectionHistoryStrategy) => void;
};

/**
 * Keeps the URL, your loader data, and a collection store in sync while the customer changes filters and sort.
 */
export type CollectionReconciler = {
  /**
   * Brings the store in line with the URL. Call the method each time the URL search or the `dataSearch` string changes.
   *
   * The method settles the store when your loader data matches the URL. During rapid filter changes, the method skips intermediate URLs. A URL that the reconciler didn't request counts as external navigation, such as back or forward.
   */
  reconcile(urlSearch: string, dataSearch: string): void;
  /**
   * Builds the next search string from the store's filters and sort, and passes the string and a history strategy to `emitChange`. Register the method as the store's browse change callback, and pass it the options that the store gives to the callback.
   *
   * The strategy is `replace` when the new filters and sort match the current URL and the URL has no pagination cursor, such as after a filter is turned on and off before the URL changes, also when the store action set `history: "push"`. Otherwise, the strategy is the `history` option when the store action set it, `replace` when the current URL has search params, and `push` when it has none.
   *
   * The new search string keeps every URL param that the store doesn't manage and drops the `before` and `after` pagination cursors.
   * When the new filters and sort match the current URL and the last `dataSearch`, such as after a filter is turned on and off before the URL changes, and the URL has no pagination cursor, the method also settles the store.
   */
  handleBrowseChange(options?: CollectionActionOptions): void;
  /**
   * Clears pending navigation and the last `dataSearch`. Call the method when you replace the store.
   * @param newPrevUrlSearch - Current URL search string, which the next `reconcile()` call compares against.
   */
  reset(newPrevUrlSearch: string): void;
};

/**
 * Creates a reconciler that keeps the URL, your loader data, and a collection store in sync while the customer changes filters and sort.
 *
 * Use a reconciler to connect a collection store to a router that has no Hydrogen binding. In React, use `CollectionProvider`.
 *
 * Each navigation comes with a history strategy for `emitChange`. Changes from store actions use the action's `history` option. Without the option, they use `replace` when the URL already has search params, and `push` when it has none. A change back to the current URL, and a navigation again to the latest target after rapid changes, always use `replace`.
 *
 * @param callbacks The functions that return the store and the URL search string and navigate your router.
 * @param initialPrevUrlSearch The current URL search string, which the first `reconcile()` call compares against. Defaults to an empty string.
 * @returns A reconciler. Call `reconcile()` on URL changes, and register `handleBrowseChange()` as the store's browse change callback.
 *
 * @publicDocs
 */
export function createCollectionReconciler(
  callbacks: ReconcilerCallbacks,
  initialPrevUrlSearch = "",
): CollectionReconciler {
  return createBrowseReconciler(callbacks, initialPrevUrlSearch, false);
}

/**
 * Creates the reconciler of `createCollectionReconciler`. For a search page store (`search`), the
 * `q` search term is also part of the browse state, and a new term pushes a history entry.
 *
 * @internal
 */
export function createBrowseReconciler(
  callbacks: ReconcilerCallbacks,
  initialPrevUrlSearch: string,
  search: boolean,
): CollectionReconciler {
  const browseEqual = (a: string, b: string) => collectionSearchEqual(a, b, search);
  let pendingFilter: string | null = null;
  let pendingUrls = new Set<string>();
  let prevUrlSearch = initialPrevUrlSearch;
  // The `dataSearch` of the last `reconcile()` call.
  let lastDataSearch: string | null = null;

  return {
    handleBrowseChange(options) {
      const store = callbacks.getStore();
      const urlSearch = callbacks.readUrlSearch();
      const merged = mergeCollectionParams(
        new URLSearchParams(urlSearch),
        store.getState(),
        search,
      );
      const searchString = merged.toString();
      // A change back to the current URL, such as a filter turned on and off before the URL
      // changed, gives no new URL or data, so no `reconcile()` call settles the store. The loaded
      // data already matches, so settle now. The navigation still runs, to cancel the pending one.
      // The new search string has no pagination cursor, so a URL with a cursor shows another page:
      // wait for the first page's data instead.
      if (
        lastDataSearch !== null &&
        !hasPaginationCursor(urlSearch) &&
        browseEqual(searchString, urlSearch) &&
        browseEqual(lastDataSearch, urlSearch)
      ) {
        pendingFilter = null;
        pendingUrls.clear();
        store.settle();
      } else {
        pendingFilter = searchString;
        pendingUrls.add(destinationKey(searchString));
      }
      callbacks.emitChange(
        searchString ? `?${searchString}` : "",
        getHistoryStrategy(searchString, urlSearch, options, search),
      );
    },

    reset(newPrevUrlSearch: string) {
      pendingFilter = null;
      pendingUrls = new Set();
      prevUrlSearch = newPrevUrlSearch;
      // The data of the old store doesn't settle the new one.
      lastDataSearch = null;
    },

    // State machine — four states:
    //
    //   ┌─────────────────────────────────────────────────────────────────────┐
    //   │ State A: No pending navigation (pendingFilter === null)            │
    //   │  • URL matches store → try settle if server data caught up         │
    //   │  • URL differs from store → syncFromParams, then try settle        │
    //   ├─────────────────────────────────────────────────────────────────────┤
    //   │ State B: Pending — URL matches target (pendingTargetMatchesUrl)    │
    //   │  • Server data matches URL → settle, clear pending state           │
    //   │  • Server data stale (intermediate) → re-dispatch to target        │
    //   │  • Server data not yet arrived → wait (keep pending set)           │
    //   ├─────────────────────────────────────────────────────────────────────┤
    //   │ State C: Pending — URL is intermediate (in pendingUrls)            │
    //   │  • Ignore URL change; if router settled here with server data      │
    //   │    confirming the intermediate, re-dispatch to the real target     │
    //   ├─────────────────────────────────────────────────────────────────────┤
    //   │ State D: Pending — URL is unknown (not in pendingUrls)             │
    //   │  • External navigation (back/forward, <Link>)                     │
    //   │  • Abandon pending state, fall through to State A                  │
    //   └─────────────────────────────────────────────────────────────────────┘
    //
    // Rapid toggles (A on → B on → A off) produce multiple in-flight navigations.
    // pendingFilter tracks the latest target; pendingUrls tracks every URL
    // dispatched in the chain so intermediates can be distinguished from external navs.
    reconcile(urlSearch: string, dataSearch: string) {
      lastDataSearch = dataSearch;
      const store = callbacks.getStore();

      // URLs match the navigations by their exact params, so a URL that no navigation requested,
      // such as a cursor page that Back returns to, is external. Loader data matches by browse state.
      const urlKey = destinationKey(urlSearch);
      const pendingDataEquals = (candidate: string): boolean =>
        [...pendingUrls].some((pending) => browseEqual(pending, candidate));

      const pendingTargetMatchesUrl =
        pendingFilter != null && destinationKey(pendingFilter) === urlKey;

      const trySettleFromServer = (): boolean => {
        if (store.getState().status !== "loading") return false;
        if (!browseEqual(dataSearch, urlSearch)) return false;

        const incomingParams = new URLSearchParams(urlSearch);
        if (!store.matchesParams(incomingParams)) {
          store.syncFromParams(incomingParams);
        }

        store.settle();
        return true;
      };

      const clearPendingIfSettled = (): boolean => {
        if (!trySettleFromServer()) return false;
        pendingFilter = null;
        pendingUrls.clear();
        return true;
      };

      // The router stopped on an earlier URL of a rapid change chain, and its data loaded. The
      // data matches the URL, but not the latest change, so don't settle the store on it. The
      // branches below navigate again to the latest target.
      const routerSettledOnIntermediateWithStaleTarget =
        pendingFilter != null &&
        pendingUrls.has(urlKey) &&
        !pendingTargetMatchesUrl &&
        browseEqual(dataSearch, urlSearch);

      if (!routerSettledOnIntermediateWithStaleTarget && clearPendingIfSettled()) return;

      const normalizedUrlSearch = normalizeCollectionSearch(urlSearch);
      const normalizedPrevUrlSearch = normalizeCollectionSearch(prevUrlSearch);
      const urlSearchChanged = normalizedUrlSearch !== normalizedPrevUrlSearch;
      prevUrlSearch = urlSearch;

      const reDispatchToPendingTarget = () => {
        if (pendingFilter == null) return;
        callbacks.emitChange(pendingFilter ? `?${pendingFilter}` : "", "replace");
      };

      const serverConfirmedIntermediateWhileTargeting =
        pendingFilter != null &&
        pendingDataEquals(dataSearch) &&
        !browseEqual(dataSearch, pendingFilter) &&
        !browseEqual(dataSearch, urlSearch);

      if (pendingTargetMatchesUrl) {
        if (trySettleFromServer()) {
          pendingFilter = null;
          pendingUrls.clear();
        } else if (
          store.getState().status === "loading" &&
          serverConfirmedIntermediateWhileTargeting
        ) {
          reDispatchToPendingTarget();
        }
        return;
      }

      if (pendingFilter != null) {
        if (!urlSearchChanged) {
          if (routerSettledOnIntermediateWithStaleTarget) {
            reDispatchToPendingTarget();
          }
          return;
        }

        if (pendingUrls.has(urlKey)) {
          if (routerSettledOnIntermediateWithStaleTarget) {
            reDispatchToPendingTarget();
          }
          return;
        }

        pendingFilter = null;
        pendingUrls.clear();
      }

      const incomingParams = new URLSearchParams(urlSearch);

      if (store.matchesParams(incomingParams)) {
        trySettleFromServer();
        return;
      }

      store.syncFromParams(incomingParams);
      trySettleFromServer();
    },
  };
}

/** Returns the params of a search string, sorted by key, as a string. Equal URLs give equal keys. */
function destinationKey(search: string): string {
  const params = new URLSearchParams(normalizeCollectionSearch(search));
  params.sort();
  return params.toString();
}

function getHistoryStrategy(
  searchString: string,
  urlSearch: string,
  options: CollectionActionOptions | undefined,
  search: boolean,
): CollectionHistoryStrategy {
  // A navigation back to the URL that the browser already shows, such as after a filter is turned
  // on and off before the URL changes, must not add a duplicate history entry.
  if (!hasPaginationCursor(urlSearch) && collectionSearchEqual(searchString, urlSearch, search)) {
    return "replace";
  }
  // `reset` used as a click handler gets a DOM event as `options`, so check the value.
  const history = options?.history;
  if (history === "push" || history === "replace") return history;
  // A new search term is a new search, as a submitted search form is, so Back returns to the
  // previous term.
  if (search && searchQuery(searchString) !== searchQuery(urlSearch)) return "push";
  return normalizeCollectionSearch(urlSearch) ? "replace" : "push";
}

function searchQuery(search: string): string {
  return parseBrowseParams(new URLSearchParams(normalizeCollectionSearch(search)), true).query;
}
