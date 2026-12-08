import {
  COLLECTION_VIEW_EVENT_NAME,
  PRODUCT_VIEW_EVENT_NAME,
  type RecordedStandardEvent,
} from "../shopify/standard-events.ts";
import { fail, noEvent, type Verdict, type VerifyEventsInput } from "./verdict.ts";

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
