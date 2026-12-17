// @vitest-environment happy-dom
import { act, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CollectionHistoryStrategy } from "../core/collection";
import { assert } from "../core/test-utils";
import { CollectionProvider, useCollection, useCollectionForm } from "./collection";

vi.mock("../core/shopify-scripts/standard-events", async () => {
  const { fakeStandardEvents } = await import("../core/collection/__tests__/fake-standard-events");
  return { importStandardEventsFromCDN: () => Promise.resolve(fakeStandardEvents) };
});

type UpdateEvent = Event & {
  search: { query: string; productFilters?: unknown; sortKey?: string };
  promise: Promise<{ totalCount: number }>;
};

function SearchPage() {
  const { formProps } = useCollectionForm();
  const status = useCollection((state) => state.status);
  return createElement(
    "form",
    { ...formProps(), action: "/search", method: "get", role: "search", "data-status": status },
    createElement("input", {
      type: "search",
      name: "q",
      defaultValue: "shirt",
      "aria-label": "Search",
    }),
    createElement("button", { type: "submit" }, "Search"),
  );
}

const onChange = vi.fn<(search: string, strategy: CollectionHistoryStrategy) => void>();

function page(urlSearch: string, dataSearch: string, totalCount: number | undefined) {
  return createElement(
    CollectionProvider,
    { data: { dataSearch, totalCount }, urlSearch, onChange },
    createElement(SearchPage),
  );
}

function search(term: string) {
  const input = screen.getByRole<HTMLInputElement>("searchbox");
  input.value = term;
  act(() => screen.getByRole("button", { name: "Search" }).click());
}

function renderedStatus() {
  return screen.getByRole("search").getAttribute("data-status");
}

const events: UpdateEvent[] = [];
const record = (event: Event) => events.push(event as UpdateEvent);
const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

async function renderPage(urlSearch: string, totalCount: number | undefined) {
  document.addEventListener("shopify:search:update", record);
  const result = render(page(urlSearch, urlSearch, totalCount));
  // Loads the Standard Events module.
  await flush();
  return result;
}

describe("CollectionProvider on a search page", () => {
  afterEach(() => {
    document.removeEventListener("shopify:search:update", record);
    events.length = 0;
    onChange.mockReset();
  });

  it("navigates to a new search term, sends a search update, and resolves with the new total count", async () => {
    const { rerender } = await renderPage("q=shirt&filter.p.vendor=Acme", 12);

    search("hat");

    expect(onChange).toHaveBeenCalledExactlyOnceWith("?q=hat", "push");
    expect(events.map((event) => event.search)).toStrictEqual([{ query: "hat" }]);
    const [event] = events;
    assert(event, "expected a search update event");
    // The event starts at the submitted form.
    expect(event.target).toBe(screen.getByRole("search"));
    expect(renderedStatus()).toBe("loading");

    // The router moves to the new URL first, then the loader data arrives.
    rerender(page("q=hat", "q=shirt&filter.p.vendor=Acme", 12));
    expect(renderedStatus()).toBe("loading");
    rerender(page("q=hat", "q=hat", 5));

    expect(renderedStatus()).toBe("idle");
    await expect(event.promise).resolves.toStrictEqual({ totalCount: 5 });
  });
});
