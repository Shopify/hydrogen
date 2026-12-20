// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, KeepAlive, nextTick, reactive, ref } from "vue";

import type { CollectionActions, CollectionData, SearchCollectionData } from "../core/collection";
import { VIEW_EVENT_TAG_NAME } from "../core/shopify-scripts/view-event-element";
import { assert } from "../core/test-utils";
import { CollectionProvider, useCollectionActions } from "./collection";

vi.mock("../core/shopify-scripts/standard-events", async () => {
  const { fakeStandardEvents } = await import("../core/collection/__tests__/fake-standard-events");
  return { importStandardEventsFromCDN: () => Promise.resolve(fakeStandardEvents) };
});

// `ShopifyScripts` defines the view element, and the view event of the provider waits for it.
customElements.define(VIEW_EVENT_TAG_NAME, class extends HTMLElement {});

type BrowseEvent = Event & {
  collection?: { id: string | null; handle: string; productsCount: number };
  search?: { query: string; sortKey?: string };
  sortKey?: string;
  promise?: Promise<unknown>;
};

const TYPES = ["shopify:collection:view", "shopify:collection:update", "shopify:search:update"];
let events: BrowseEvent[] = [];
const record = (event: Event) => events.push(event as BrowseEvent);
const ofType = (type: string) => events.filter((event) => event.type === type);

let actions: CollectionActions | undefined;
const Controls = defineComponent(() => {
  actions = useCollectionActions();
  return () => null;
});

function getActions() {
  assert(actions, "expected the collection actions");
  return actions;
}

function shirts(productsCount: number, dataSearch = ""): CollectionData {
  return { id: "gid://shopify/Collection/1", handle: "shirts", productsCount, dataSearch };
}

/** Mounts a provider whose URL search and data the test changes. */
function mountPage(urlSearch: string, data: CollectionData | SearchCollectionData) {
  const page = { urlSearch: ref(urlSearch), data: ref(data) };
  const wrapper = mount(
    defineComponent(
      () => () =>
        h(CollectionProvider, { data: page.data.value, urlSearch: page.urlSearch.value }, () =>
          h(Controls),
        ),
    ),
    { attachTo: document.body },
  );
  const go = async (nextUrlSearch: string, nextData = page.data.value) => {
    page.urlSearch.value = nextUrlSearch;
    page.data.value = nextData;
    await nextTick();
  };
  return { wrapper, go };
}

function first(type: string) {
  const event = ofType(type)[0];
  assert(event, `expected a ${type} event`);
  return event;
}

describe("Vue CollectionProvider events", () => {
  beforeEach(() => {
    events = [];
    for (const type of TYPES) document.addEventListener(type, record);
  });

  afterEach(() => {
    for (const type of TYPES) document.removeEventListener(type, record);
    actions = undefined;
    document.body.innerHTML = "";
  });

  it("sends the view and the updates from the document with no CollectionView", async () => {
    const { wrapper, go } = mountPage("", shirts(8));
    await flushPromises();

    getActions().setSortKey("PRICE");
    // The router moves to the new URL first, then the loader data arrives.
    await go("sort_by=price-ascending");
    await go("sort_by=price-ascending", shirts(3, "sort_by=price-ascending"));

    const view = first("shopify:collection:view");
    expect(view.target).toBe(document);
    expect(view.collection).toStrictEqual({
      id: "gid://shopify/Collection/1",
      handle: "shirts",
      productsCount: 8,
    });
    const update = first("shopify:collection:update");
    expect(update.target).toBe(document);
    expect(update.collection?.productsCount).toBe(8);
    await expect(update.promise).resolves.toStrictEqual({ productsCount: 3 });
    wrapper.unmount();
  });

  it("resolves the update when the page changes its reactive data in place", async () => {
    const data = reactive(shirts(8));
    const urlSearch = ref("");
    const wrapper = mount(
      defineComponent(
        () => () => h(CollectionProvider, { data, urlSearch: urlSearch.value }, () => h(Controls)),
      ),
      { attachTo: document.body },
    );
    await flushPromises();

    getActions().setSortKey("PRICE");
    urlSearch.value = "sort_by=price-ascending";
    await nextTick();
    Object.assign(data, { productsCount: 3, dataSearch: "sort_by=price-ascending" });
    await nextTick();

    await expect(first("shopify:collection:update").promise).resolves.toStrictEqual({
      productsCount: 3,
    });
    wrapper.unmount();
  });

  it("sends the view again and keeps sending updates for a new handle", async () => {
    const { wrapper, go } = mountPage("", shirts(8));
    await flushPromises();

    await go("", {
      id: "gid://shopify/Collection/2",
      handle: "pants",
      productsCount: 4,
      dataSearch: "",
    });
    await flushPromises();
    getActions().setSortKey("PRICE");

    expect(
      ofType("shopify:collection:view").map((event) => event.collection?.handle),
    ).toStrictEqual(["shirts", "pants"]);
    expect(first("shopify:collection:update").collection).toStrictEqual({
      id: "gid://shopify/Collection/2",
      handle: "pants",
      productsCount: 4,
    });
    wrapper.unmount();
  });

  it("sends a search update and resolves with the total count of the new results", async () => {
    const { wrapper, go } = mountPage("q=shirt", { dataSearch: "q=shirt", totalCount: 12 });
    await flushPromises();

    getActions().setSortKey("PRICE");
    const search = "q=shirt&sort_by=price-ascending";
    await go(search);
    await go(search, { dataSearch: search, totalCount: 7 });

    expect(ofType("shopify:collection:view")).toHaveLength(0);
    const update = first("shopify:search:update");
    expect(update.search).toStrictEqual({ query: "shirt", sortKey: "PRICE" });
    await expect(update.promise).resolves.toStrictEqual({ totalCount: 7 });
    wrapper.unmount();
  });

  it("rejects a pending update with an AbortError on unmount", async () => {
    const { wrapper } = mountPage("", shirts(8));
    await flushPromises();

    getActions().setSortKey("PRICE");
    wrapper.unmount();

    await expect(first("shopify:collection:update").promise).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("rejects a pending update when <KeepAlive> hides the provider, and sends the view and updates again when shown", async () => {
    const shown = ref(true);
    const Page = defineComponent(
      () => () => h(CollectionProvider, { data: shirts(8) }, () => h(Controls)),
    );
    const Other = defineComponent(() => () => null);
    const wrapper = mount(
      defineComponent(() => () => h(KeepAlive, null, [shown.value ? h(Page) : h(Other)])),
      { attachTo: document.body },
    );
    await flushPromises();
    const pageActions = getActions();

    pageActions.setSortKey("PRICE");
    shown.value = false;
    await nextTick();
    await expect(first("shopify:collection:update").promise).rejects.toMatchObject({
      name: "AbortError",
    });

    // A hidden provider sends nothing.
    pageActions.setSortKey("TITLE");
    shown.value = true;
    await nextTick();
    await flushPromises();
    pageActions.setSortKey("BEST_SELLING");

    expect(ofType("shopify:collection:view")).toHaveLength(2);
    expect(ofType("shopify:collection:update").map((event) => event.sortKey)).toStrictEqual([
      "PRICE",
      "BEST_SELLING",
    ]);
    wrapper.unmount();
  });
});
