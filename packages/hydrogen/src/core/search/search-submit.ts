import type * as StandardEvents from "../../../vendor/standard-events";
import type { CollectionStore } from "../collection/collection";
import {
  createSearchPayload,
  guard,
  TIMEOUT_MS,
  type BrowseState,
} from "../collection/update-events";
import { browseStateEqual, parseBrowseParams } from "../collection/url";
import { getLogger } from "../logging";
import { PREDICTIVE_SEARCH_QUERY_PARAM } from "../predictive-search/constants";
import { withStandardEvents } from "../shopify-scripts/load-standard-events";
import { observeNavigation } from "../shopify-scripts/utils/navigation";

const log = getLogger("collection");

interface Submission {
  /** The search term, filters, and sort of the URL of the search. */
  browse: BrowseState;
  /** The path of the URL of the search. */
  pathname: string;
  /**
   * The search terms whose results don't abort the submission: the terms that the connected
   * results showed when the buyer submitted, and the terms of the submissions that it replaced.
   */
  ignored: Set<string>;
  /** The terms of the submissions that it replaced, whose late navigation doesn't abort it. */
  replaced: Set<string>;
  /** `true` after the buyer changes the filters or the sort for its term on the search page. */
  superseded?: boolean;
  /**
   * `true` after `navigate` finishes. Until then, results for its term can be the earlier results
   * of a page that already shows the term, so they don't settle it.
   */
  navigated?: boolean;
  resolve: (result: StandardEvents.SearchUpdateResult) => void;
  reject: (reason: unknown) => void;
}

interface SubmitConnection {
  store: CollectionStore;
  /** Settles the submission when the results show its term. */
  check: (submission: Submission) => void;
}

interface SubmitState {
  // One submission at a time: a new search replaces the last one.
  pending?: Submission;
  connections: Set<SubmitConnection>;
}

// In the browser, the state lives on `globalThis`, so two copies of this module, such as in two
// bundled chunks, share the submission of a search form and the search page that settles it.
const state: SubmitState =
  typeof window === "undefined" ? { connections: new Set() } : sharedState();

function sharedState(): SubmitState {
  const key = Symbol.for("@shopify/hydrogen/search-submit");
  const shared: SubmitState = Reflect.get(globalThis, key) ?? { connections: new Set() };
  Reflect.set(globalThis, key, shared);
  return shared;
}

const abortError = (message: string) => new DOMException(message, "AbortError");

/**
 * Sends `shopify:search:update` with the term, filters, and sort of `url` for a search that starts
 * outside the search page, then calls `navigate(url)`. A search page from `connectSearchSubmit`
 * settles the promise. An empty `query` sends no event.
 *
 * @internal
 */
export function navigateToSearch(
  source: EventTarget,
  query: string,
  url: string,
  navigate: (url: string) => unknown,
): void {
  const replaced = state.pending;
  replaced?.reject(abortError("A new search started before the search finished."));
  const submission = query ? start(source, query, url, replaced) : undefined;

  let navigation: unknown;
  try {
    navigation = navigate(url);
  } catch (error) {
    submission?.reject(error);
    throw error;
  }
  if (!submission) return;
  Promise.resolve(navigation).then(() => {
    // A search for the term that the page shows already changes no store, so check the results
    // once the navigation finishes.
    submission.navigated = true;
    for (const connection of state.connections) connection.check(submission);
  }, submission.reject);
}

/**
 * Updates the pending submission for a change of the buyer on the search page, as the page's own
 * update events do: a change for another term, such as a new term or a filter change on the
 * results of an earlier term, rejects it with an `AbortError`, and a filter or sort change for its
 * term makes the next results for its term resolve it.
 *
 * @internal
 */
export function supersedeSearchSubmit(query: string): void {
  const { pending } = state;
  if (!pending) return;
  if (query === pending.browse.query) pending.superseded = true;
  else
    pending.reject(
      abortError(
        "The buyer changed the search results for another term before the search finished.",
      ),
    );
}

function start(
  source: EventTarget,
  query: string,
  url: string,
  replaced: Submission | undefined,
): Submission {
  const replacedTerms = new Set(replaced ? [...replaced.replaced, replaced.browse.query] : []);
  const ignored = new Set([...(replaced?.ignored ?? []), ...replacedTerms]);
  for (const { store } of state.connections) ignored.add(store.getState().query);
  let lastHref = location.href;
  const target = new URL(url, lastHref);
  const browse = { ...parseBrowseParams(target.searchParams, true), query };

  let settled = false;
  const leave = () =>
    submission.reject(abortError("The buyer left the search before it finished."));
  // A URL change to another page aborts the search, such as a link click back to the page that the
  // buyer searched from, or a redirect of the search to a product. The navigation of this search, a
  // URL change on its search page, a late navigation of a search that it replaced before its own
  // URL shows, and a history update that keeps the URL keep it.
  const stopObserving = observeNavigation(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    const current = new URL(lastHref);
    const term = current.searchParams.get(PREDICTIVE_SEARCH_QUERY_PARAM)?.trim() ?? "";
    const onPath = isOnPath(current.pathname, target.pathname);
    // After its own URL, a URL of a replaced search is a new navigation of the buyer.
    if (onPath && term === query) replacedTerms.clear();
    else if (!onPath || !replacedTerms.has(term)) leave();
  });
  const settle = (run: () => void) => {
    if (settled) return;
    settled = true;
    if (state.pending === submission) state.pending = undefined;
    clearTimeout(timer);
    stopObserving();
    removeEventListener("popstate", leave);
    removeEventListener("pagehide", leave);
    run();
  };

  let settlers: Pick<Submission, "resolve" | "reject"> | undefined;
  const promise = new Promise<StandardEvents.SearchUpdateResult>((resolve, reject) => {
    settlers = { resolve, reject };
  });
  const submission: Submission = {
    browse,
    pathname: target.pathname,
    ignored,
    replaced: replacedTerms,
    resolve: (result) => settle(() => settlers?.resolve(result)),
    reject: (reason) => settle(() => settlers?.reject(reason)),
  };
  // Avoids an unhandled rejection when no listener handles the promise.
  promise.catch(() => {});
  state.pending = submission;
  const timer = setTimeout(() => {
    if (__DEV__ && state.connections.size === 0) {
      log.warn(
        "No search page showed the results of the search within 30 seconds. Render the search page with `CollectionProvider` or `createCollectionController`, and pass the search data `{ totalCount, dataSearch }`.",
      );
    }
    submission.reject(new DOMException("The search didn't finish.", "TimeoutError"));
  }, TIMEOUT_MS);
  // Back, forward, and leaving the page abort the search.
  addEventListener("popstate", leave);
  addEventListener("pagehide", leave);

  // Runs right away when the module is loaded, before `navigate` can remove `source`.
  withStandardEvents(({ SearchUpdateEvent }) => {
    try {
      // An iframe's form isn't a `Node` here: its event goes to the app's document, with its listeners.
      const eventTarget = source instanceof Node && source.isConnected ? source : document;
      eventTarget.dispatchEvent(
        new SearchUpdateEvent({ search: createSearchPayload(browse), promise }),
      );
    } catch (error) {
      submission.reject(error);
      log.error("search submit event failed", { error });
    }
  }, submission.reject);
  return submission;
}

// Search sorts by relevance by default, so `sort_by=relevance` shows the same results as no sort.
const withDefaultSort = (browse: BrowseState): BrowseState => ({
  ...browse,
  sortKey: browse.sortKey ?? "RELEVANCE",
});

function trimTrailingSlash(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

// A locale prefix, such as `/fr`, and a trailing slash keep the path of the search.
const isOnPath = (pathname: string, searchPathname: string) =>
  trimTrailingSlash(pathname).endsWith(trimTrailingSlash(searchPathname));

/**
 * Settles the pending submission from the search page store: once its navigation finishes, resolves
 * it when the store shows the term, filters, and sort of its URL, or its term after the buyer
 * changes the filters or the sort on the page, and rejects it when the results show its term with no
 * count. New results for another term reject it at any time.
 * `readResults` returns the count of the page's data, or `undefined` while the data doesn't match
 * the page's URL, such as while the page keeps earlier results. Call `check()` when the page gets
 * new data, and `stop()` to leave the pending submission for the next results.
 *
 * @internal
 */
export function connectSearchSubmit(
  store: CollectionStore,
  readResults: () => { totalCount: number | undefined } | undefined,
): { check: () => void; stop: () => void } {
  let connected = true;
  const check = (submission: Submission) =>
    guard(() => {
      const current = store.getState();
      const { status, query } = current;
      if (!connected || state.pending !== submission || status !== "idle") return;
      const results = readResults();
      if (!results) return;
      if (query === submission.browse.query) {
        // A navigation can finish before the router shows its URL, such as one that returns
        // nothing, so the results of the page that the buyer searched from don't settle it.
        if (!submission.navigated || !isOnPath(location.pathname, submission.pathname)) return;
        const { totalCount } = results;
        // The data matches the URL, so no later data for the URL brings a count.
        if (totalCount === undefined) {
          submission.reject(abortError("The results for the search term showed with no count."));
        } else if (
          submission.superseded ||
          browseStateEqual(withDefaultSort(current), withDefaultSort(submission.browse))
        ) {
          submission.resolve({ totalCount });
        }
      } else if (!submission.ignored.has(query)) {
        submission.reject(abortError("The results for another search term showed first."));
      }
    }, "search submit failed");
  const checkPending = () => {
    if (state.pending) check(state.pending);
  };
  const connection: SubmitConnection = { store, check };
  state.connections.add(connection);
  const unsubscribe = store.subscribe((next) => {
    if (next.status === "idle") checkPending();
  });
  checkPending();

  return {
    check: checkPending,
    stop() {
      connected = false;
      state.connections.delete(connection);
      unsubscribe();
    },
  };
}
