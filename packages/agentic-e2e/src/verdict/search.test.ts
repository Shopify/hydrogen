import { describe, expect, it, vi } from "vitest";

import type { RecordedStandardEvent } from "../shopify/standard-events.ts";
import {
  add,
  collectionView,
  log,
  productView,
  searchFailed,
  searchSettled,
  searchUpdate,
  settled,
  type Message,
} from "../test-fixtures/standard-event-messages.ts";
import { verifySearchForProduct } from "./search.ts";
import type { VerifyEventsInput } from "./verdict.ts";

const PRODUCT = "lamp";
const TITLE = "Desk Lamp";
const NO_PAGE_VIEW =
  'No shopify:product:view event with context "page" was recorded by the time Stagehand was disconnected.';
const CLAIMED_PAGE_VIEW =
  'The agent reports that it opened the product page, but no shopify:product:view event with context "page" was dispatched.';
const WRONG_PRODUCT = "The product page that opened is not the pinned product.";
const NO_SEARCH =
  "The last shopify:search:update event before the product page opened is missing or is not for the pinned title without product filters or a sort key.";
const NO_CARD =
  'No shopify:product:view event with context "search" for the pinned product was dispatched between the search and the product page.';
const NO_PROMISE =
  "The shopify:search:update event for the pinned title had no promise, so its outcome is unknown.";
const NO_OUTCOME =
  "The shopify:search:update promise for the pinned title had no outcome within 5000 ms.";
const passReason = (totalCount: number) =>
  `The search for the pinned title dispatched shopify:search:update, whose promise resolved with totalCount ${totalCount}, the pinned product's search result card dispatched shopify:product:view with context "search", and then its page dispatched shopify:product:view.`;

const pageView = (handle: string | null = PRODUCT): Message => productView("page", handle);
/** A search result card view, by default of the pinned product. */
const card = (handle: string | null = PRODUCT): Message => productView("search", handle);

/**
 * The verdict for the pinned product and title. The agent started at `agentStart`, 0 by default.
 * `waitForOutcomes` resolves at once unless given.
 */
async function verifySearch(
  events: RecordedStandardEvent[],
  {
    agentStart = 0,
    agentCompleted = false,
    waitForOutcomes = async () => undefined,
    productTitle = TITLE,
  }: Partial<VerifyEventsInput> & { productTitle?: string } = {},
) {
  return verifySearchForProduct({
    events,
    agentStart,
    agentCompleted,
    waitForOutcomes,
    productHandle: PRODUCT,
    productTitle,
  });
}

describe("verifySearchForProduct", () => {
  it("passes when the search for the title resolved and the pinned product's page opened", async () => {
    await expect(
      verifySearch(log(searchUpdate("s", TITLE), searchSettled("s", 3), card(), pageView())),
    ).resolves.toEqual({ status: "pass", reason: passReason(3) });
  });

  it("passes when the outcome comes after the page view", async () => {
    await expect(
      verifySearch(log(searchUpdate("s", TITLE), card(), pageView(), searchSettled("s", 1))),
    ).resolves.toEqual({ status: "pass", reason: passReason(1) });
  });

  it("passes with suggestion cards before the search and other result cards", async () => {
    const events = log(
      card(),
      card("desk"),
      searchUpdate("s", TITLE),
      searchSettled("s", 3),
      card("desk"),
      card(),
      pageView(),
    );

    await expect(verifySearch(events)).resolves.toEqual({ status: "pass", reason: passReason(3) });
  });

  // Rule 1.
  it.each([
    { agentCompleted: false, expected: { status: "indeterminate", reason: NO_PAGE_VIEW } },
    { agentCompleted: true, expected: { status: "fail", reason: CLAIMED_PAGE_VIEW } },
  ])(
    "gives $expected.status without a product page view when agentCompleted is $agentCompleted",
    async ({ agentCompleted, expected }) => {
      const events = log(
        searchUpdate("s", TITLE),
        searchSettled("s", 3),
        productView("search", PRODUCT),
      );

      await expect(verifySearch(events, { agentCompleted })).resolves.toEqual(expected);
    },
  );

  it("ignores a product page view recorded before the agent started", async () => {
    const events = log(pageView(), searchUpdate("s", TITLE), searchSettled("s", 3));

    await expect(verifySearch(events, { agentStart: 1 })).resolves.toEqual({
      status: "indeterminate",
      reason: NO_PAGE_VIEW,
    });
  });

  // Rule 2, before rule 3.
  it.each([
    { case: "another product", messages: [pageView("desk")] },
    { case: "a null handle", messages: [pageView(null)] },
    {
      case: "another product first, then the pinned one",
      messages: [searchUpdate("s", TITLE), searchSettled("s", 3), pageView("desk"), pageView()],
    },
  ])("fails for a product page view of $case", async ({ messages }) => {
    await expect(verifySearch(log(...messages))).resolves.toEqual({
      status: "fail",
      reason: WRONG_PRODUCT,
    });
  });

  // Rule 3.
  it.each<{ case: string; messages: Message[] }>([
    { case: "no search update (a suggestion shortcut)", messages: [pageView()] },
    {
      case: "a search for another term",
      messages: [searchUpdate("s", "Desk"), searchSettled("s", 3), pageView()],
    },
    {
      case: "a search for a longer term",
      messages: [searchUpdate("s", `${TITLE} Pro`), searchSettled("s", 3), pageView()],
    },
    {
      case: "a search with a null query",
      messages: [searchUpdate("s", null), searchSettled("s", 3), pageView()],
    },
    {
      case: "a search with product filters",
      messages: [
        searchUpdate("s", TITLE, { hasProductFilters: true }),
        searchSettled("s", 3),
        pageView(),
      ],
    },
    {
      case: "a search with a sort key",
      messages: [searchUpdate("s", TITLE, { hasSortKey: true }), searchSettled("s", 3), pageView()],
    },
    {
      case: "a search only after the page view",
      messages: [pageView(), searchUpdate("s", TITLE), searchSettled("s", 3)],
    },
    {
      // The title search showed wrong results, so the agent opened the product from another search.
      case: "a search for the title, then a search for another term, with a card after it",
      messages: [
        searchUpdate("s1", TITLE),
        searchSettled("s1", 3),
        searchUpdate("s2", "Lamp"),
        searchSettled("s2", 3),
        card(),
        pageView(),
      ],
    },
    {
      case: "a search for the title, then the same search with a sort key, with a card after it",
      messages: [
        searchUpdate("s1", TITLE),
        searchSettled("s1", 3),
        searchUpdate("s2", TITLE, { hasSortKey: true }),
        searchSettled("s2", 3),
        card(),
        pageView(),
      ],
    },
  ])("fails with $case", async ({ messages }) => {
    await expect(verifySearch(log(...messages))).resolves.toEqual({
      status: "fail",
      reason: NO_SEARCH,
    });
  });

  it("does not count a search recorded before the agent started", async () => {
    const events = log(searchUpdate("s", TITLE), searchSettled("s", 3), pageView());

    await expect(verifySearch(events, { agentStart: 1 })).resolves.toEqual({
      status: "fail",
      reason: NO_SEARCH,
    });
  });

  it.each([
    { case: "another case", query: "DESK LAMP" },
    { case: "surrounding and repeated whitespace", query: "  Desk \t  Lamp\n" },
    { case: "a non-breaking space", query: "Desk\u00a0Lamp" },
  ])("matches a query that differs from the title by $case", async ({ query }) => {
    await expect(
      verifySearch(log(searchUpdate("s", query), searchSettled("s", 2), card(), pageView())),
    ).resolves.toEqual({ status: "pass", reason: passReason(2) });
  });

  it("matches a decomposed query with a composed title", async () => {
    const events = log(
      searchUpdate("s", "Cafe\u0301 Mug"),
      searchSettled("s", 1),
      card(),
      pageView(),
    );

    await expect(verifySearch(events, { productTitle: "Caf\u00e9 Mug" })).resolves.toEqual({
      status: "pass",
      reason: passReason(1),
    });
  });

  it("uses the last matching search before the page view", async () => {
    // The first search was rejected (for example a new search replaced it). The last one resolved.
    const events = log(
      searchUpdate("s1", TITLE),
      searchFailed("s1", "AbortError"),
      searchUpdate("other", "Lamp"),
      searchUpdate("filtered", TITLE, { hasProductFilters: true }),
      searchUpdate("s2", TITLE),
      searchSettled("s2", 5),
      card(),
      pageView(),
    );

    await expect(verifySearch(events)).resolves.toEqual({ status: "pass", reason: passReason(5) });
  });

  it("decides with the last matching search also when it was rejected", async () => {
    const events = log(
      searchUpdate("s1", TITLE),
      searchSettled("s1", 5),
      searchUpdate("s2", TITLE),
      searchFailed("s2", "AbortError"),
      card(),
      pageView(),
    );

    await expect(verifySearch(events)).resolves.toEqual({
      status: "fail",
      reason:
        "The shopify:search:update promise for the pinned title was rejected with AbortError.",
    });
  });

  // Rule 4.
  it.each<{ case: string; messages: Message[] }>([
    {
      case: "no search card view",
      messages: [searchUpdate("s", TITLE), searchSettled("s", 3), pageView()],
    },
    {
      case: "a search card view only before the search (a suggestion card)",
      messages: [card(), searchUpdate("s", TITLE), searchSettled("s", 3), pageView()],
    },
    {
      case: "a search card view only before the last matching search",
      messages: [
        searchUpdate("s1", TITLE),
        card(),
        searchUpdate("s2", TITLE),
        searchSettled("s2", 3),
        pageView(),
      ],
    },
    {
      case: "a search card view for another product",
      messages: [searchUpdate("s", TITLE), searchSettled("s", 3), card("desk"), pageView()],
    },
    {
      case: "a search card view with a null handle",
      messages: [searchUpdate("s", TITLE), searchSettled("s", 3), card(null), pageView()],
    },
    {
      case: "a search card view only after the page view",
      messages: [searchUpdate("s", TITLE), searchSettled("s", 3), pageView(), card()],
    },
    {
      case: "a product view of the pinned product with another context",
      messages: [
        searchUpdate("s", TITLE),
        searchSettled("s", 3),
        productView("collection", PRODUCT),
        productView("Search", PRODUCT),
        pageView(),
      ],
    },
  ])("fails with $case", async ({ messages }) => {
    const waitForOutcomes = vi.fn(async () => undefined);

    await expect(verifySearch(log(...messages), { waitForOutcomes })).resolves.toEqual({
      status: "fail",
      reason: NO_CARD,
    });
    expect(waitForOutcomes).not.toHaveBeenCalled();
  });

  // Rule 4 before rule 5: a search with no promise and no card view fails for the card view.
  it("checks the card view before the promise", async () => {
    const events = log(searchUpdate("s", TITLE, { hasPromise: false }), pageView());

    await expect(verifySearch(events)).resolves.toEqual({ status: "fail", reason: NO_CARD });
  });

  // Rule 5.
  it("fails when the matching search has no promise", async () => {
    const waitForOutcomes = vi.fn(async () => undefined);
    const events = log(searchUpdate("s", TITLE, { hasPromise: false }), card(), pageView());

    await expect(verifySearch(events, { waitForOutcomes })).resolves.toEqual({
      status: "fail",
      reason: NO_PROMISE,
    });
    expect(waitForOutcomes).not.toHaveBeenCalled();
  });

  // Rule 6.
  it.each([
    {
      error: "AbortError",
      reason:
        "The shopify:search:update promise for the pinned title was rejected with AbortError.",
    },
    {
      error: "TimeoutError",
      reason:
        "The shopify:search:update promise for the pinned title was rejected with TimeoutError.",
    },
    {
      error: null,
      reason: "The shopify:search:update promise for the pinned title was rejected.",
    },
  ])("fails when the promise was rejected with $error", async ({ error, reason }) => {
    const events = log(searchUpdate("s", TITLE), searchFailed("s", error), card(), pageView());

    await expect(verifySearch(events)).resolves.toEqual({ status: "fail", reason });
  });

  // Rule 7.
  it("waits for the outcome, then fails when none came", async () => {
    const waitForOutcomes = vi.fn(async (done: () => boolean) => {
      expect(done()).toBe(false);
    });
    const events = log(searchUpdate("s", TITLE), card(), pageView());

    await expect(verifySearch(events, { waitForOutcomes })).resolves.toEqual({
      status: "fail",
      reason: NO_OUTCOME,
    });
    expect(waitForOutcomes).toHaveBeenCalledOnce();
  });

  it("passes with an outcome that arrives during the wait", async () => {
    const events = log(searchUpdate("s", TITLE), card(), pageView());
    const waitForOutcomes = async (done: () => boolean) => {
      events.push({ ...searchSettled("s", 2), order: events.length });
      expect(done()).toBe(true);
    };

    await expect(verifySearch(events, { waitForOutcomes })).resolves.toEqual({
      status: "pass",
      reason: passReason(2),
    });
  });

  it("does not take the outcome of another search", async () => {
    const events = log(
      searchUpdate("other", "Lamp"),
      searchSettled("other", 9),
      searchUpdate("s", TITLE),
      card(),
      pageView(),
    );

    await expect(verifySearch(events)).resolves.toEqual({ status: "fail", reason: NO_OUTCOME });
  });

  // Rule 8.
  it.each([
    { totalCount: 0, shown: "0" },
    { totalCount: 1.5, shown: "1.5" },
    { totalCount: -1, shown: "-1" },
    { totalCount: null, shown: "missing" },
  ])(
    "fails when the promise resolved with totalCount $totalCount",
    async ({ totalCount, shown }) => {
      const events = log(
        searchUpdate("s", TITLE),
        searchSettled("s", totalCount),
        card(),
        pageView(),
      );

      await expect(verifySearch(events)).resolves.toEqual({
        status: "fail",
        reason: `The shopify:search:update promise for the pinned title resolved with totalCount ${shown}. Expected an integer of 1 or more.`,
      });
    },
  );

  it("ignores cart events, collection views, and product views with another context", async () => {
    const events = log(
      collectionView("frontpage"),
      productView("card", "desk"),
      searchUpdate("s", TITLE),
      searchSettled("s", 3),
      productView("search", PRODUCT),
      add("a"),
      settled("a"),
      pageView(),
    );

    await expect(verifySearch(events)).resolves.toEqual({ status: "pass", reason: passReason(3) });
  });
});
