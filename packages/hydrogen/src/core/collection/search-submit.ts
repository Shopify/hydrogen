import type * as StandardEvents from "../../../vendor/standard-events";
import { getLogger } from "../logging";
import { readPredictiveSearchFormTerm } from "../predictive-search/form";
import { importStandardEventsFromCDN } from "../shopify-scripts/standard-events";
import type { CollectionStore } from "./collection";
import type { SearchUpdatesView } from "./search-updates";

const log = getLogger("collection");

const TIMEOUT_MS = 30_000;

interface Submission {
  query: string;
  /** The search terms that the connected results showed when the buyer submitted. */
  from: Set<string>;
  resolve: (result: StandardEvents.SearchUpdateResult) => void;
  reject: (reason: unknown) => void;
}

interface SubmitConnection {
  getView: () => SearchUpdatesView;
  /** Settles the submission when the results show its term. `rendered` is `true` for new results. */
  check: (submission: Submission, rendered: boolean) => void;
}

// One submission at a time: a new search replaces the last one.
let pending: Submission | undefined;
const connections = new Set<SubmitConnection>();
// One shared load keeps the events in submission order.
let standardEvents: Promise<typeof StandardEvents> | undefined;

const abortError = (message: string) => new DOMException(message, "AbortError");

/**
 * Submits a search form on the client and sends Shopify's `shopify:search:update` event from the
 * form. Call it in the form's submit handler.
 *
 * The function cancels the browser's form submission, reads and trims the form's `q` field, sends
 * the event with `{ search: { query } }`, and calls `navigate` with the term. The event's promise
 * resolves with `{ totalCount }` when `SearchUpdates` or `connectSearchUpdates` shows the results
 * for that term with no filters and the default sort. It rejects when `navigate` throws or rejects,
 * with an `AbortError` when a new search starts, when the results for another term show, or when
 * the buyer goes back, goes forward, or leaves the page, and with a `TimeoutError` after 30 seconds.
 * An empty term sends no event.
 *
 * @param event - The submit event of the search form.
 * @param navigate - Navigates to the search results for the term with your router.
 * @example
 * ```tsx
 * <form action="/search" method="get" onSubmit={(event) =>
 *   submitSearch(event, (term) => navigate(`/search?q=${encodeURIComponent(term)}`))
 * }>
 * ```
 * @publicDocs
 */
export function submitSearch(
  event: Pick<Event, "currentTarget" | "preventDefault">,
  navigate: (term: string) => unknown,
): void {
  const form = event.currentTarget;
  if (!(form instanceof HTMLFormElement)) {
    throw new TypeError(`Expected event.currentTarget to be a form, got ${form}`);
  }
  event.preventDefault();
  const query = readPredictiveSearchFormTerm(new FormData(form)).trim();
  pending?.reject(abortError("A new search started before the search finished."));
  const submission = query ? start(form, query) : undefined;

  let navigation: unknown;
  try {
    navigation = navigate(query);
  } catch (error) {
    submission?.reject(error);
    throw error;
  }
  if (!submission) return;
  Promise.resolve(navigation).catch(submission.reject);
  // A search for the term that the page shows already, with no URL change, changes no store.
  for (const connection of connections) connection.check(submission, false);
}

function start(form: HTMLFormElement, query: string): Submission {
  const from = new Set<string>();
  for (const { getView } of connections) guard(() => from.add(getView().query));

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const leave = () =>
    submission.reject(abortError("The buyer left the search before it finished."));
  const settle = (run: () => void) => {
    if (settled) return;
    settled = true;
    if (pending === submission) pending = undefined;
    clearTimeout(timer);
    removeEventListener("popstate", leave);
    removeEventListener("pagehide", leave);
    run();
  };

  let settlers: Pick<Submission, "resolve" | "reject"> | undefined;
  const promise = new Promise<StandardEvents.SearchUpdateResult>((resolve, reject) => {
    settlers = { resolve, reject };
  });
  const submission: Submission = {
    query,
    from,
    resolve: (result) => settle(() => settlers?.resolve(result)),
    reject: (reason) => settle(() => settlers?.reject(reason)),
  };
  // Listeners still see the rejection. The empty handler keeps a rejection without listeners from
  // being reported as an unhandled rejection.
  promise.catch(() => {});
  pending = submission;
  timer = setTimeout(
    () => submission.reject(new DOMException("The search didn't finish.", "TimeoutError")),
    TIMEOUT_MS,
  );
  addEventListener("popstate", leave);
  addEventListener("pagehide", leave);

  const load = (standardEvents ??= importStandardEventsFromCDN());
  load.then(
    ({ SearchUpdateEvent }) => {
      try {
        form.dispatchEvent(new SearchUpdateEvent({ search: { query }, promise }));
      } catch (error) {
        submission.reject(error);
        log.error("search submit event failed", { error });
      }
    },
    (error: unknown) => {
      // A later search loads the module again.
      if (standardEvents === load) standardEvents = undefined;
      submission.reject(error);
    },
  );
  return submission;
}

/**
 * Settles the pending submission from search results: resolves it when the results show its term
 * with no filters and the default sort, and rejects it when new results show another term. Returns
 * a function that stops it, which leaves the pending submission for the next results.
 *
 * @internal
 */
export function connectSearchSubmit(
  store: CollectionStore,
  {
    getView,
    afterRender = (callback) => callback(),
  }: {
    getView: () => SearchUpdatesView;
    afterRender?: (callback: () => void) => void;
  },
): () => void {
  let connected = true;
  const check = (submission: Submission, rendered: boolean) =>
    afterRender(() =>
      guard(() => {
        const { status, filters, sortKey } = store.getState();
        if (!connected || pending !== submission || status !== "idle") return;
        const { query, totalCount } = getView();
        if (query === submission.query) {
          if (filters.length === 0 && sortKey === undefined) submission.resolve({ totalCount });
        } else if (rendered && !submission.from.has(query)) {
          submission.reject(abortError("The results for another search term showed first."));
        }
      }),
    );
  const connection: SubmitConnection = { getView, check };
  connections.add(connection);
  const unsubscribe = store.subscribe((state) => {
    if (pending && state.status === "idle") check(pending, true);
  });
  if (pending) check(pending, true);

  return () => {
    connected = false;
    connections.delete(connection);
    unsubscribe();
  };
}

// Analytics must never stop the navigation or the store updates.
function guard(run: () => void): void {
  try {
    run();
  } catch (error) {
    log.error("search submit failed", { error });
  }
}
