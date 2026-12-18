// @vitest-environment happy-dom
import { act, render } from "@testing-library/react";
import {
  Activity,
  createElement,
  StrictMode,
  useState,
  type ActivityProps,
  type ReactNode,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CollectionActions, CollectionData } from "../core/collection";
import { VIEW_EVENT_TAG_NAME } from "../core/shopify-scripts/view-event-element";
import { assert } from "../core/test-utils";
import { CollectionProvider, useCollectionActions } from "./collection";

vi.mock("../core/shopify-scripts/standard-events", async () => {
  const { fakeStandardEvents } = await import("../core/collection/__tests__/fake-standard-events");
  return { importStandardEventsFromCDN: () => Promise.resolve(fakeStandardEvents) };
});

// `ShopifyScripts` defines the view element, and the view event of the provider waits for it.
customElements.define(VIEW_EVENT_TAG_NAME, class extends HTMLElement {});

type CollectionEvent = Event & {
  collection: { id: string | null; handle: string; productsCount: number };
  sortKey?: string;
  promise?: Promise<{ productsCount: number }>;
};

const TYPES = ["shopify:collection:view", "shopify:collection:update"];
let events: CollectionEvent[] = [];
const record = (event: Event) => events.push(event as CollectionEvent);
const ofType = (type: string) => events.filter((event) => event.type === type);
const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

let actions: CollectionActions | undefined;
function Controls() {
  actions = useCollectionActions();
  return null;
}

function getActions() {
  assert(actions, "expected the collection actions");
  return actions;
}

function shirts(productsCount: number, dataSearch = ""): CollectionData {
  return { id: "gid://shopify/Collection/1", handle: "shirts", productsCount, dataSearch };
}

function page(
  urlSearch: string,
  data: CollectionData,
  children: ReactNode = createElement(Controls),
) {
  return createElement(CollectionProvider, { data, urlSearch, onChange: () => {} }, children);
}

function firstUpdate() {
  const update = ofType("shopify:collection:update")[0];
  assert(update, "expected an update event");
  return update;
}

describe("CollectionProvider events", () => {
  beforeEach(() => {
    events = [];
    for (const type of TYPES) document.addEventListener(type, record);
  });

  afterEach(() => {
    for (const type of TYPES) document.removeEventListener(type, record);
    actions = undefined;
  });

  it("sends the view and the updates from the document with no CollectionView", async () => {
    const { rerender } = render(page("", shirts(8)));
    await flush();

    act(() => getActions().setSortKey("PRICE"));
    rerender(page("sort_by=price-ascending", shirts(8)));
    rerender(page("sort_by=price-ascending", shirts(3, "sort_by=price-ascending")));

    const [view] = ofType("shopify:collection:view");
    assert(view, "expected a view event");
    expect(view.target).toBe(document);
    expect(view.collection).toStrictEqual({
      id: "gid://shopify/Collection/1",
      handle: "shirts",
      productsCount: 8,
    });
    const update = firstUpdate();
    expect(update.target).toBe(document);
    expect(update.collection.productsCount).toBe(8);
    await expect(update.promise).resolves.toStrictEqual({ productsCount: 3 });
  });

  it("sends one view in StrictMode", async () => {
    render(createElement(StrictMode, null, page("", shirts(8))));
    await flush();

    expect(ofType("shopify:collection:view")).toHaveLength(1);
  });

  it("sends the count of a load-more list, and resolves with the new count when the list resets during render", async () => {
    let loadMore: (() => void) | undefined;
    // Keeps every loaded page, like a load-more list, and resets the count during render when the
    // loader data changes.
    function LoadMorePage({ urlSearch, data }: { urlSearch: string; data: CollectionData }) {
      const pageSize = data.productsCount ?? 0;
      const [count, setCount] = useState(pageSize);
      const [countSearch, setCountSearch] = useState(data.dataSearch);
      if (countSearch !== data.dataSearch) {
        setCountSearch(data.dataSearch);
        setCount(pageSize);
      }
      loadMore = () => setCount((value) => value + pageSize);
      return page(urlSearch, { ...data, productsCount: count });
    }
    const view = (urlSearch: string, data: CollectionData) =>
      createElement(LoadMorePage, { urlSearch, data });
    const { rerender } = render(view("", shirts(4)));
    await flush();
    act(() => loadMore?.());

    act(() => getActions().toggleFilter({ tag: "sale" }));
    rerender(view("filter.p.tag=sale", shirts(2, "filter.p.tag=sale")));

    const update = firstUpdate();
    expect(update.collection.productsCount).toBe(8);
    await expect(update.promise).resolves.toStrictEqual({ productsCount: 2 });
  });

  it("rejects a pending update with an AbortError on unmount", async () => {
    const { unmount } = render(page("", shirts(8)));
    await flush();

    act(() => getActions().setSortKey("PRICE"));
    unmount();

    await expect(firstUpdate().promise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects a pending update when an <Activity> hides the provider, and sends the view and updates again when shown", async () => {
    const hideable = (mode: "hidden" | "visible") =>
      createElement(Activity, { mode } as ActivityProps, page("", shirts(8)));
    const { rerender } = render(hideable("visible"));
    await flush();

    act(() => getActions().setSortKey("PRICE"));
    rerender(hideable("hidden"));
    await expect(firstUpdate().promise).rejects.toMatchObject({ name: "AbortError" });

    rerender(hideable("visible"));
    await flush();
    act(() => getActions().setSortKey("TITLE"));

    expect(ofType("shopify:collection:view")).toHaveLength(2);
    expect(ofType("shopify:collection:update").map((event) => event.sortKey)).toStrictEqual([
      "PRICE",
      "TITLE",
    ]);
  });
});
