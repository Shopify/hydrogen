import { describe, expect, it } from "vitest";

import type { RecordedStandardEvent } from "../shopify/standard-events.ts";
import {
  add,
  collectionView as collectionViewOf,
  log,
  productView as productViewOf,
  settled,
  type Message,
} from "../test-fixtures/standard-event-messages.ts";
import { verifyBrowseFromCollection } from "./browse.ts";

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
