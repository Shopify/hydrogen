import { normalizeSearchText } from "../shopify/catalog.ts";
import {
  PRODUCT_VIEW_EVENT_NAME,
  promiseEvents,
  SEARCH_UPDATE_EVENT_NAME,
  type PromiseEvent,
  type RecordedStandardEvent,
} from "../shopify/standard-events.ts";
import { firstProductPageView } from "./browse.ts";
import {
  EVENT_OUTCOME_WAIT_MS,
  fail,
  noEvent,
  type Verdict,
  type VerifyEventsInput,
} from "./verdict.ts";

/** One recorded `shopify:search:update` event and its outcome so far. */
type SearchUpdate = PromiseEvent<typeof SEARCH_UPDATE_EVENT_NAME>;

type VerifySearchInput = VerifyEventsInput & {
  /** The pinned product. */
  productHandle: string;
  /** Its title: the search term of the task. */
  productTitle: string;
};

/**
 * Decides the result of `search-for-product` from the recorded search updates and product views
 * and, only when no product page view was recorded, from whether the agent confirmed completion.
 * The caller stops the agent at the first product page view (see {@link firstProductPageView})
 * and confirms the detach first. The last search is the last `shopify:search:update` input at or
 * after `agentStart` and before that page view, for any query: it is the search whose results the
 * agent used. It matches when its `search.query` equals the pinned title, compared with
 * {@link normalizeSearchText}, and it has no `productFilters` and no `sortKey`. A search card view
 * is a `shopify:product:view` with `context: "search"` and the pinned product handle, after the
 * last search and before the page view. The agent must see the result card to click it, so the
 * card view event is expected. Suggestion cards also send context "search". The order excludes
 * the ones shown before the submit, but not a suggestion shown after it (for example when the
 * agent opens the search again on the results page): the recorded event cannot tell it from a
 * result card, so it counts as one. First match decides:
 *
 * 1. No product page view: fail when the agent confirmed completion, else indeterminate.
 * 2. Its product handle is not the pinned product's: fail.
 * 3. No search, or the last search does not match: fail. This includes a product page opened from
 *    a link that dispatches no search update (on Hydrogen, a product suggestion), and one opened
 *    from the results of a later search for another query.
 * 4. No search card view: fail.
 * 5. The matching search has no promise: fail.
 * 6. It waits (through `waitForOutcomes`) for the outcome. The promise was rejected: fail.
 * 7. No outcome in time: fail.
 * 8. The resolved `totalCount` is not an integer of at least 1: fail.
 * 9. Else pass.
 */
export async function verifySearchForProduct({
  events,
  agentStart,
  agentCompleted,
  waitForOutcomes,
  productHandle,
  productTitle,
}: VerifySearchInput): Promise<Verdict> {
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
  const title = normalizeSearchText(productTitle);
  const search = searchesBefore(events, agentStart, opened.order).at(-1);
  if (
    search === undefined ||
    search.input.query === null ||
    normalizeSearchText(search.input.query) !== title ||
    search.input.hasProductFilters ||
    search.input.hasSortKey
  ) {
    return fail(
      "The last shopify:search:update event before the product page opened is missing or is not for the pinned title without product filters or a sort key.",
    );
  }
  const cardViewed = events.some(
    (event) =>
      event.order > search.order &&
      event.order < opened.order &&
      event.name === PRODUCT_VIEW_EVENT_NAME &&
      event.context === "search" &&
      event.handle === productHandle,
  );
  if (!cardViewed) {
    return fail(
      'No shopify:product:view event with context "search" for the pinned product was dispatched between the search and the product page.',
    );
  }
  if (!search.input.hasPromise) {
    return fail(
      "The shopify:search:update event for the pinned title had no promise, so its outcome is unknown.",
    );
  }
  // The same search, with its outcome so far: the list only grows.
  const outcome = (): SearchUpdate | undefined =>
    searchesBefore(events, agentStart, opened.order).find(({ order }) => order === search.order);
  await waitForOutcomes(() => outcome()?.outcome !== undefined);
  return outcomeVerdict(outcome());
}

/**
 * The `shopify:search:update` events at or after `agentStart` and before the receive order
 * `before`, in receive order, each with its outcome so far.
 */
function searchesBefore(
  events: readonly RecordedStandardEvent[],
  agentStart: number,
  before: number,
): SearchUpdate[] {
  return promiseEvents(events, SEARCH_UPDATE_EVENT_NAME, agentStart).filter(
    ({ order }) => order < before,
  );
}

/** Rules 6 to 9 of {@link verifySearchForProduct}, from the outcome of the matching search. */
function outcomeVerdict(search: SearchUpdate | undefined): Verdict {
  if (search?.rejection !== undefined) {
    const { error } = search.rejection;
    const name = error === null ? "" : ` with ${error}`;
    return fail(`The shopify:search:update promise for the pinned title was rejected${name}.`);
  }
  if (search?.result === undefined) {
    return fail(
      `The shopify:search:update promise for the pinned title had no outcome within ${EVENT_OUTCOME_WAIT_MS} ms.`,
    );
  }
  const { totalCount } = search.result;
  if (totalCount === null || !Number.isInteger(totalCount) || totalCount < 1) {
    return fail(
      `The shopify:search:update promise for the pinned title resolved with totalCount ${totalCount ?? "missing"}. Expected an integer of 1 or more.`,
    );
  }
  return {
    status: "pass",
    reason: `The search for the pinned title dispatched shopify:search:update, whose promise resolved with totalCount ${totalCount}, the pinned product's search result card dispatched shopify:product:view with context "search", and then its page dispatched shopify:product:view.`,
  };
}
