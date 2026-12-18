import { describe, expect, it } from "vitest";

import {
  COLLECTION_UPDATE_EVENT_NAME,
  type RecordedStandardEvent,
} from "../shopify/standard-events.ts";
import {
  add,
  collectionUpdate,
  collectionUpdateFailed,
  collectionUpdateSettled as updateSettled,
  collectionView as collectionViewOf,
  log,
  productView as productViewOf,
  settled,
  type Message,
} from "../test-fixtures/standard-event-messages.ts";
import { verifyBrowseFromCollection, verifyFilterCollection } from "./browse.ts";

const COLLECTION = "frontpage";
const PRODUCT = "board";
const BROWSE_PASS =
  "The collection page dispatched shopify:collection:view for the pinned collection, and then the pinned product's page dispatched shopify:product:view.";
const NO_PAGE_VIEW =
  'No shopify:product:view event with context "page" was recorded by the time Stagehand was disconnected.';
const CLAIMED_PAGE_VIEW =
  'The agent reports that it opened the product page, but no shopify:product:view event with context "page" was dispatched.';
const WRONG_PRODUCT = "The product page that opened is not the pinned product.";
const NO_COLLECTION_VIEW =
  "No shopify:collection:view event for the pinned collection was dispatched before the product page opened.";
const OTHER_COLLECTION_VIEW =
  "The last shopify:collection:view event before the product page opened is not for the pinned collection.";

function collectionView(handle: string | null = COLLECTION): Message {
  return collectionViewOf(handle);
}

function productView(context: string | null, handle: string | null = PRODUCT): Message {
  return productViewOf(context, handle);
}

/** The pinned collection and product. The agent started at `agentStart`, 0 by default. */
function verifyBrowse(
  events: RecordedStandardEvent[],
  { agentStart = 0, agentCompleted = false } = {},
) {
  return verifyBrowseFromCollection({
    events,
    agentStart,
    collectionHandle: COLLECTION,
    productHandle: PRODUCT,
    agentCompleted,
  });
}

describe("verifyBrowseFromCollection", () => {
  // Rule 2.
  it("fails when the product page view has a null handle", () => {
    expect(verifyBrowse(log(collectionView(), productView("page", null)))).toEqual({
      status: "fail",
      reason: WRONG_PRODUCT,
    });
  });

  // Rule 2 before rule 3: a wrong product with no collection view is the wrong product.
  it("checks the product before the collection view", () => {
    expect(verifyBrowse(log(productView("page", "tee")))).toEqual({
      status: "fail",
      reason: WRONG_PRODUCT,
    });
  });

  // Rule 1 before rule 2: the first page view decides, a later one for the pinned product does not.
  it("uses only the first product page view", () => {
    expect(
      verifyBrowse(log(collectionView(), productView("page", "tee"), productView("page"))),
    ).toEqual({ status: "fail", reason: WRONG_PRODUCT });
  });

  // Rule 3.
  it.each([
    { case: "no collection view", messages: [productView("page")] },
    {
      case: "a collection view only after the product page view",
      messages: [productView("page"), collectionView()],
    },
  ])("fails with $case", ({ messages }) => {
    expect(verifyBrowse(log(...messages))).toEqual({ status: "fail", reason: NO_COLLECTION_VIEW });
  });

  // Rule 4.
  it.each([
    {
      case: "a collection view for another collection",
      messages: [collectionView("sale"), productView("page")],
    },
    {
      case: "a collection view with a null handle",
      messages: [collectionView(null), productView("page")],
    },
    {
      case: "a detour from the pinned collection through another collection",
      messages: [collectionView(), collectionView("sale"), productView("page")],
    },
  ])("fails with $case", ({ messages }) => {
    expect(verifyBrowse(log(...messages))).toEqual({
      status: "fail",
      reason: OTHER_COLLECTION_VIEW,
    });
  });

  it("passes when another collection was viewed before the pinned one", () => {
    expect(
      verifyBrowse(log(collectionView("sale"), collectionView(), productView("page"))),
    ).toEqual({ status: "pass", reason: BROWSE_PASS });
  });

  it("counts a collection view recorded before the agent started", () => {
    // The collection page load dispatches it before the agent starts at order 1.
    expect(verifyBrowse(log(collectionView(), productView("page")), { agentStart: 1 })).toEqual({
      status: "pass",
      reason: BROWSE_PASS,
    });
  });

  it.each(["collection", "recommendation", "dialog", "search", null])(
    "does not count a product view with context %j for the pinned product, and does not fail for it",
    (context) => {
      expect(verifyBrowse(log(collectionView(), productView(context)))).toEqual({
        status: "indeterminate",
        reason: NO_PAGE_VIEW,
      });
      expect(
        verifyBrowse(log(collectionView(), productView(context, "tee"), productView("page"))),
      ).toEqual({ status: "pass", reason: BROWSE_PASS });
    },
  );

  it("ignores a product page view recorded before the agent started", () => {
    const events = log(collectionView(), productView("page"));

    expect(verifyBrowse(events, { agentStart: 2 })).toEqual({
      status: "indeterminate",
      reason: NO_PAGE_VIEW,
    });
    expect(verifyBrowse(events, { agentStart: 2, agentCompleted: true })).toEqual({
      status: "fail",
      reason: CLAIMED_PAGE_VIEW,
    });
  });

  it("ignores cart events", () => {
    const events = log(collectionView(), add("a"), settled("a"), productView("page"));

    expect(verifyBrowse(events)).toEqual({ status: "pass", reason: BROWSE_PASS });
  });
});

const FILTER = { variantOption: { name: "color", value: "Blue" } };
const FILTER_COUNT = 3;
const NO_UPDATE =
  "No shopify:collection:update event was recorded by the time Stagehand was disconnected.";
const WRONG_FILTERS =
  "The product filters of the first collection update are not exactly the pinned filter value.";

type UpdateInput = Extract<Message, { name: typeof COLLECTION_UPDATE_EVENT_NAME; phase: "input" }>;

/** A collection update input of the pinned collection with only the pinned filter. */
function updateInput(
  id: string,
  {
    handle = COLLECTION,
    productFilters = [FILTER],
    ...fields
  }: Partial<Pick<UpdateInput, "handle" | "productFilters" | "hasSortKey" | "hasPromise">> = {},
): Message {
  return collectionUpdate(id, handle, productFilters, fields);
}

/** The pinned collection, filter, and count. The agent started at `agentStart`, 0 by default. */
async function verifyFilter(
  events: RecordedStandardEvent[],
  { agentStart = 0, agentCompleted = false } = {},
) {
  return verifyFilterCollection({
    events,
    agentStart,
    agentCompleted,
    waitForOutcomes: async () => undefined,
    collectionHandle: COLLECTION,
    productFilter: FILTER,
    count: FILTER_COUNT,
  });
}

describe("verifyFilterCollection", () => {
  // Rule 1.
  it.each([
    { completed: false, verdict: { status: "indeterminate", reason: NO_UPDATE } },
    {
      completed: true,
      verdict: {
        status: "fail",
        reason:
          "The agent reports that it applied the filter, but no shopify:collection:update event was dispatched.",
      },
    },
  ])(
    "with no update after the agent start, gives $verdict.status when completed is $completed",
    async ({ completed, verdict }) => {
      // The update before the agent start does not count.
      const events = log(updateInput("old"), updateSettled("old", 1), collectionView());

      await expect(
        verifyFilter(events, { agentStart: 2, agentCompleted: completed }),
      ).resolves.toEqual(verdict);
    },
  );

  // Rules 2 to 8, and the first update decides: a later clean update does not change it.
  it.each([
    {
      case: "another collection",
      messages: [updateInput("a", { handle: "sale" }), updateSettled("a", 1)],
      reason: "The first collection update is not for the pinned collection.",
    },
    {
      case: "a second filter",
      messages: [
        updateInput("a", { productFilters: [FILTER, { tag: "new" }] }),
        updateSettled("a", 1),
      ],
      reason: WRONG_FILTERS,
    },
    {
      case: "another value of the filter",
      messages: [
        updateInput("a", { productFilters: [{ variantOption: { name: "color", value: "Red" } }] }),
        updateSettled("a", 1),
      ],
      reason: WRONG_FILTERS,
    },
    {
      case: "a missing key in the filter",
      messages: [
        updateInput("a", { productFilters: [{ variantOption: { name: "color" } }] }),
        updateSettled("a", 1),
      ],
      reason: WRONG_FILTERS,
    },
    {
      case: "no product filters",
      messages: [updateInput("a", { productFilters: null }), updateSettled("a", 1)],
      reason: WRONG_FILTERS,
    },
    {
      case: "a sort key",
      messages: [updateInput("a", { hasSortKey: true }), updateSettled("a", 1)],
      reason: "The first collection update has a sort key.",
    },
    {
      case: "no promise",
      messages: [updateInput("a", { hasPromise: false })],
      reason: "The first collection update had no promise, so its outcome is unknown.",
    },
    {
      case: "a promise rejected with AbortError",
      messages: [updateInput("a"), collectionUpdateFailed("a", "AbortError")],
      reason: "The first collection update promise was rejected with AbortError.",
    },
    {
      case: "only the outcome of a later update",
      messages: [updateInput("a"), updateInput("b"), updateSettled("b", 1)],
      reason: "The first collection update had no outcome within 5000 ms.",
    },
    {
      case: "a later clean update after a wrong one",
      messages: [
        updateInput("a", { handle: "sale" }),
        updateSettled("a", 1),
        updateInput("b"),
        updateSettled("b", 1),
      ],
      reason: "The first collection update is not for the pinned collection.",
    },
    ...[
      { loaded: 0, text: "0" },
      { loaded: FILTER_COUNT + 1, text: String(FILTER_COUNT + 1) },
      { loaded: 1.5, text: "1.5" },
      { loaded: null, text: "no" },
    ].map(({ loaded, text }) => ({
      case: `a resolved productsCount of ${String(loaded)}`,
      messages: [updateInput("a"), updateSettled("a", loaded)],
      reason: `The first collection update promise resolved with ${text} loaded products. Expected from 1 to 3, the count of the filter value.`,
    })),
  ])("fails for $case", async ({ messages, reason }) => {
    await expect(verifyFilter(log(...messages), { agentCompleted: true })).resolves.toEqual({
      status: "fail",
      reason,
    });
  });

  // Rule 9: both ends of the bound pass, and the filter keys can come in any order.
  it.each([
    { loaded: 1, filter: FILTER, resolved: "1 loaded product" },
    {
      loaded: FILTER_COUNT,
      filter: { variantOption: { value: "Blue", name: "color" } },
      resolved: "3 loaded products",
    },
  ])("passes for $resolved", async ({ loaded, filter, resolved }) => {
    const events = log(updateInput("a", { productFilters: [filter] }), updateSettled("a", loaded));

    await expect(verifyFilter(events)).resolves.toEqual({
      status: "pass",
      reason: `The first collection update had only the pinned filter value and no sort key. Its promise resolved with ${resolved}, from 1 to 3, the count of the filter value. This is an upper bound, not an exact count.`,
    });
  });
});
