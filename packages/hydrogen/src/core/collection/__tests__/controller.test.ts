// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VIEW_EVENT_TAG_NAME } from "../../shopify-scripts/view-event-element";
import { assert, createTestLogger } from "../../test-utils";
import type { CollectionData, SearchCollectionData } from "../collection";
import type { CollectionController } from "../controller";

const importStandardEventsFromCDN = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("../../shopify-scripts/standard-events", () => ({ importStandardEventsFromCDN }));

type ControllerModule = typeof import("../controller");
type RecordedEvent = Event & {
  collection?: { id: string | null; handle: string; productsCount: number };
  productFilters?: unknown;
  sortKey?: string;
  search?: { query: string; productFilters?: unknown; sortKey?: string };
  promise?: Promise<unknown>;
};

const EVENT_TYPES = [
  "shopify:collection:view",
  "shopify:collection:update",
  "shopify:search:update",
];

// The loaded Standard Events module lives in module state, so each test loads fresh modules.
let createCollectionController: ControllerModule["createCollectionController"];
let configureLogging: (typeof import("../../logging"))["configureLogging"];
let suppressCollectionViewEvent: ControllerModule["suppressCollectionViewEvent"];
let events: RecordedEvent[];
const record = (event: Event) => events.push(event as RecordedEvent);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const rejection = (promise: Promise<unknown> | undefined) =>
  promise?.catch((reason: unknown) => reason);
const ofType = (type: string) => events.filter((event) => event.type === type);
const views = () => ofType("shopify:collection:view");
const updates = () => ofType("shopify:collection:update");
const searches = () => ofType("shopify:search:update");

/** The payload fields of a fake Standard Events event, without the promise. */
function payloadOf(event: RecordedEvent) {
  const { collection, productFilters, sortKey, search } = event;
  return Object.fromEntries(
    Object.entries({ collection, productFilters, sortKey, search }).filter(([key]) => key in event),
  );
}

function at(list: RecordedEvent[], index: number): RecordedEvent {
  const event = list[index];
  assert(event, `expected event ${index}`);
  return event;
}

const SHIRTS_ID = "gid://shopify/Collection/1";

function shirts(productsCount = 8, dataSearch = ""): CollectionData {
  return { id: SHIRTS_ID, handle: "shirts", productsCount, dataSearch };
}

function setup(data: CollectionData | SearchCollectionData = shirts(), urlSearch = "") {
  const navigate = vi.fn();
  const controller = createCollectionController({ data, urlSearch, navigate });
  controller.update({ urlSearch, data });
  return { controller, store: controller.store, navigate };
}

/** Starts a controller and waits for the Standard Events module, so events dispatch right away. */
async function started(...args: Parameters<typeof setup>) {
  const result = setup(...args);
  await flush();
  return result;
}

function filterForm(fields: [string, string][]) {
  const form = document.createElement("form");
  for (const [name, value] of fields) {
    const input = document.createElement("input");
    input.name = name;
    input.value = value;
    form.append(input);
  }
  document.body.append(form);
  return form;
}

function submitEvent(form: HTMLFormElement) {
  const event = new Event("submit") as SubmitEvent;
  Object.defineProperty(event, "target", { value: form });
  return event;
}

function results(dataSearch: string, totalCount: number | undefined): SearchCollectionData {
  return { dataSearch, totalCount };
}

function searchFor(store: { handleFormSubmit(event: SubmitEvent): void }, term: string) {
  store.handleFormSubmit(submitEvent(filterForm([["q", term]])));
}

/**
 * Stubs `customElements`, and returns a function that defines the view element, as
 * `ShopifyScripts` does. The view event of the controller waits for the element.
 */
function stubViewElement() {
  const { promise, resolve } = Promise.withResolvers<void>();
  vi.stubGlobal("customElements", {
    whenDefined: (name: string) => (name === VIEW_EVENT_TAG_NAME ? promise : new Promise(() => {})),
  });
  return resolve;
}

beforeEach(async () => {
  stubViewElement()();
  vi.resetModules();
  const { fakeStandardEvents } = await import("./fake-standard-events");
  importStandardEventsFromCDN.mockReset();
  importStandardEventsFromCDN.mockResolvedValue(fakeStandardEvents);
  ({ createCollectionController, suppressCollectionViewEvent } = await import("../controller"));
  ({ configureLogging } = await import("../../logging"));
  events = [];
  for (const type of EVENT_TYPES) document.addEventListener(type, record);
});

afterEach(() => {
  for (const type of EVENT_TYPES) document.removeEventListener(type, record);
  document.body.innerHTML = "";
  configureLogging({});
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("createCollectionController on a collection page", () => {
  it("sends the view event from the document on the first update, not on create", async () => {
    const navigate = vi.fn();
    const controller = createCollectionController({ data: shirts(8), urlSearch: "", navigate });
    await flush();
    expect(views()).toHaveLength(0);

    controller.update({ urlSearch: "", data: shirts(8) });
    controller.update({ urlSearch: "", data: shirts(12) });
    await flush();

    expect(views()).toHaveLength(1);
    const view = at(views(), 0);
    expect(view.target).toBe(document);
    expect(view.collection).toStrictEqual({ id: SHIRTS_ID, handle: "shirts", productsCount: 8 });
  });

  it("sends no events without the collection ID or the products count", async () => {
    const { store, navigate } = await started({ handle: "shirts", dataSearch: "" });

    store.setSortKey("PRICE");

    expect(navigate).toHaveBeenCalledOnce();
    expect(events).toHaveLength(0);
  });

  it.each([
    { given: "only the collection ID", data: { handle: "shirts", dataSearch: "", id: SHIRTS_ID } },
    {
      given: "only the products count",
      data: { handle: "shirts", dataSearch: "", productsCount: 8 },
    },
  ])("warns once in development when the data has $given", ({ data }) => {
    const logger = createTestLogger();
    configureLogging({ logger });

    const { controller } = setup(data);
    controller.update({ urlSearch: "", data });

    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("only one of `id` and `productsCount`"),
      { scope: "collection" },
    );
  });

  it.each([
    { given: "the collection ID and the products count", data: shirts() },
    {
      given: "neither the collection ID nor the products count",
      data: { handle: "shirts", dataSearch: "" },
    },
    { given: "search data", data: results("q=shirt", 12) },
  ])("doesn't warn when the data has $given", ({ data }) => {
    const logger = createTestLogger();
    configureLogging({ logger });

    setup(data);

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("keeps the store for a new handle, reads the URL again, rejects pending updates, and sends a new view event", async () => {
    const { controller, store } = await started();
    store.setSortKey("PRICE");

    const pants = {
      id: "gid://shopify/Collection/2",
      handle: "pants",
      productsCount: 4,
      dataSearch: "sort_by=title-ascending",
    };
    controller.update({ urlSearch: "sort_by=title-ascending", data: pants });
    await flush();

    expect(controller.store).toBe(store);
    expect(store.getState()).toMatchObject({ handle: "pants", sortKey: "TITLE", status: "idle" });
    expect(await rejection(at(updates(), 0).promise)).toMatchObject({ name: "AbortError" });
    expect(views().map((event) => event.collection)).toStrictEqual([
      { id: SHIRTS_ID, handle: "shirts", productsCount: 8 },
      { id: "gid://shopify/Collection/2", handle: "pants", productsCount: 4 },
    ]);
  });

  it("reconciles and resolves the update when the caller changes its data object in place", async () => {
    const data = shirts(8);
    const { controller, store } = await started(data);
    store.setSortKey("PRICE", true);

    controller.update({ urlSearch: "sort_by=price-descending", data });
    expect(store.getState().status).toBe("loading");
    Object.assign(data, { productsCount: 3, dataSearch: "sort_by=price-descending" });
    controller.update({ urlSearch: "sort_by=price-descending", data });

    expect(store.getState().status).toBe("idle");
    await expect(at(updates(), 0).promise).resolves.toStrictEqual({ productsCount: 3 });
  });

  it("handles a new handle when the caller changes its data object in place", async () => {
    const data = shirts(8);
    const { controller, store } = await started(data);
    store.setSortKey("PRICE");

    Object.assign(data, { id: "gid://shopify/Collection/2", handle: "pants", productsCount: 4 });
    controller.update({ urlSearch: "", data });
    await flush();

    expect(store.getState()).toMatchObject({ handle: "pants", status: "idle" });
    expect(await rejection(at(updates(), 0).promise)).toMatchObject({ name: "AbortError" });
    expect(views().map((event) => event.collection?.handle)).toStrictEqual(["shirts", "pants"]);
  });

  describe("before ShopifyScripts defines the view element", () => {
    let defineViewElement: () => void;
    beforeEach(() => {
      defineViewElement = stubViewElement();
    });

    it("sends the view event only after the element is defined", async () => {
      await started();
      expect(views()).toHaveLength(0);

      defineViewElement();
      await flush();

      expect(views()).toHaveLength(1);
    });

    it.each([
      { given: "a destroy", act: (controller: CollectionController) => controller.destroy() },
      {
        given: "a CollectionView suppression",
        act: (controller: CollectionController) => suppressCollectionViewEvent(controller.store),
      },
    ])("sends no view event when $given comes before the element is defined", async ({ act }) => {
      const { controller } = await started();

      act(controller);
      defineViewElement();
      await flush();

      expect(views()).toHaveLength(0);
    });

    it("sends one view event, for the newest handle, after a handle change while it waits", async () => {
      const { controller } = await started();

      controller.update({ urlSearch: "", data: { ...shirts(), handle: "pants" } });
      defineViewElement();
      await flush();

      expect(views().map((event) => event.collection?.handle)).toStrictEqual(["pants"]);
    });
  });

  it("sends the view event after shopify:page:view when ShopifyScripts starts after the controller", async () => {
    vi.unstubAllGlobals();
    const { fakeStandardEvents } = await import("./fake-standard-events");
    importStandardEventsFromCDN.mockResolvedValue({
      ...fakeStandardEvents,
      PageViewEvent: class extends Event {
        constructor() {
          super("shopify:page:view", { bubbles: true });
        }
      },
      createViewEventElement: () => class extends HTMLElement {},
    });
    document.addEventListener("shopify:page:view", record);
    await started();
    expect(events).toHaveLength(0);

    // The order of `initializeShopifyScripts`.
    const { initializeShopifyPageViewEvents } = await import("../../shopify-scripts/page-view");
    const { defineViewEventElement } = await import("../../shopify-scripts/view-event-element");
    const stopPageViews = initializeShopifyPageViewEvents();
    defineViewEventElement();
    await flush();

    document.removeEventListener("shopify:page:view", record);
    stopPageViews();
    expect(events.map((event) => event.type)).toStrictEqual([
      "shopify:page:view",
      "shopify:collection:view",
    ]);
  });

  it("sends an update with the count before the change, and resolves with the count of the new data", async () => {
    const { controller, store, navigate } = await started(shirts(8));

    store.setSortKey("PRICE", true);

    expect(navigate).toHaveBeenCalledExactlyOnceWith("?sort_by=price-descending", "push");
    const update = at(updates(), 0);
    expect(update.target).toBe(document);
    expect(payloadOf(update)).toStrictEqual({
      collection: { id: SHIRTS_ID, handle: "shirts", productsCount: 8 },
      sortKey: "PRICE",
    });

    // The router moves to the new URL first, then the loader data arrives.
    controller.update({ urlSearch: "sort_by=price-descending", data: shirts(8) });
    controller.update({
      urlSearch: "sort_by=price-descending",
      data: shirts(3, "sort_by=price-descending"),
    });

    expect(store.getState().status).toBe("idle");
    await expect(update.promise).resolves.toStrictEqual({ productsCount: 3 });
  });

  it("sends one update per rapid change, and resolves all of them with the final count", async () => {
    const { controller, store } = await started(shirts(8));

    store.toggleFilter({ tag: "a" });
    store.toggleFilter({ tag: "b" });
    store.toggleFilter({ tag: "a" });
    controller.update({ urlSearch: "filter.p.tag=b", data: shirts(5, "filter.p.tag=b") });

    expect(updates().map((event) => event.productFilters)).toStrictEqual([
      [{ tag: "a" }],
      [{ tag: "a" }, { tag: "b" }],
      [{ tag: "b" }],
    ]);
    await expect(Promise.all(updates().map((event) => event.promise))).resolves.toStrictEqual([
      { productsCount: 5 },
      { productsCount: 5 },
      { productsCount: 5 },
    ]);
  });

  it("sends Storefront API taxonomy filters in the Standard Events shape", async () => {
    const { store } = await started();

    store.setFilters([
      {
        available: null,
        taxonomyMetafield: { namespace: "shopify", key: "color.pattern", value: "striped" },
      },
    ]);

    expect(updates().map((event) => event.productFilters)).toStrictEqual([
      [{ taxonomyMetafield: { key: "shopify.color.pattern", value: "striped" } }],
    ]);
  });

  it("sends nothing when the filters and sort don't change, but still navigates", async () => {
    const { store, navigate } = await started();

    store.setFilters([]);
    store.reset();

    expect(navigate).toHaveBeenCalledTimes(2);
    expect(updates()).toHaveLength(0);
  });

  it("sends nothing on back or forward navigation, and rejects the pending update", async () => {
    const { controller, store } = await started();
    store.setSortKey("PRICE");

    controller.update({
      urlSearch: "sort_by=title-ascending",
      data: shirts(2, "sort_by=title-ascending"),
    });

    expect(store.getState()).toMatchObject({ sortKey: "TITLE", status: "idle" });
    expect(updates()).toHaveLength(1);
    expect(await rejection(at(updates(), 0).promise)).toMatchObject({ name: "AbortError" });
  });

  it("rejects the pending update with an AbortError when the new data has no products count", async () => {
    const { controller, store } = await started();
    store.setSortKey("PRICE");

    controller.update({
      urlSearch: "sort_by=price-ascending",
      data: { id: SHIRTS_ID, handle: "shirts", dataSearch: "sort_by=price-ascending" },
    });

    expect(store.getState().status).toBe("idle");
    expect(await rejection(at(updates(), 0).promise)).toMatchObject({ name: "AbortError" });
  });

  it("rejects a pending update with a TimeoutError after 30 seconds", async () => {
    const { store } = await started();
    vi.useFakeTimers();

    store.setSortKey("PRICE");
    const outcome = rejection(at(updates(), 0).promise);
    vi.advanceTimersByTime(30_000);

    expect(await outcome).toMatchObject({ name: "TimeoutError" });
  });

  it("sends the update from the submitted form while the form is on the page", async () => {
    const { store } = await started();
    const form = filterForm([["filter.p.tag", "sale"]]);

    store.handleFormSubmit(submitEvent(form));

    expect(at(updates(), 0).target).toBe(form);
  });

  it("sends the update from the document when the form leaves the page before the module loads", async () => {
    const { store } = setup();
    const form = filterForm([["filter.p.tag", "sale"]]);

    store.handleFormSubmit(submitEvent(form));
    form.remove();
    await flush();

    expect(at(updates(), 0).target).toBe(document);
  });

  it("sends no view event while a CollectionView suppresses it, checked when it dispatches", async () => {
    const { controller, store } = setup();
    const release = suppressCollectionViewEvent(store);
    await flush();
    expect(views()).toHaveLength(0);

    release();
    controller.update({ urlSearch: "", data: { ...shirts(), handle: "tops" } });
    await flush();

    expect(views().map((event) => event.collection?.handle)).toStrictEqual(["tops"]);
  });

  it("rejects pending updates on destroy and stops the events, and a later update starts them again", async () => {
    const { controller, store, navigate } = await started();
    store.setSortKey("PRICE");

    controller.destroy();
    store.setSortKey("TITLE");

    expect(await rejection(at(updates(), 0).promise)).toMatchObject({ name: "AbortError" });
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(updates()).toHaveLength(1);

    controller.update({ urlSearch: "sort_by=title-ascending", data: shirts() });
    await flush();
    store.setSortKey("CREATED");

    expect(views()).toHaveLength(2);
    expect(updates()).toHaveLength(2);
  });

  it("drops the view event of an update that a destroy follows before the module loads", async () => {
    const { controller } = setup();
    controller.destroy();
    controller.update({ urlSearch: "", data: shirts() });
    await flush();

    expect(views()).toHaveLength(1);
  });

  it("logs a failing event constructor and still navigates", async () => {
    const error = new Error("constructor failed");
    importStandardEventsFromCDN.mockResolvedValue({
      CollectionUpdateEvent: function CollectionUpdateEvent() {
        throw error;
      },
    });
    const logger = createTestLogger();
    configureLogging({ logger });
    const { store, navigate } = await started();

    expect(() => store.setSortKey("PRICE")).not.toThrow();

    expect(navigate).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith("collection update event failed", {
      scope: "collection",
      error,
    });
  });

  it("logs the update when the module has no event class", async () => {
    importStandardEventsFromCDN.mockResolvedValue({});
    const logger = createTestLogger();
    configureLogging({ logger });
    const { store, navigate } = await started();

    store.setSortKey("PRICE");

    expect(navigate).toHaveBeenCalledOnce();
    expect(updates()).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith("collection update event failed", {
      scope: "collection",
      error: expect.any(TypeError),
    });
  });

  it("sends nothing when the module can't load, and loads it again for the next change", async () => {
    importStandardEventsFromCDN.mockRejectedValueOnce(new Error("offline"));
    const { store } = setup();
    store.setSortKey("PRICE");
    await flush();
    expect(updates()).toHaveLength(0);

    store.setSortKey("TITLE");
    await flush();

    expect(importStandardEventsFromCDN).toHaveBeenCalledTimes(2);
    expect(updates().map((event) => event.sortKey)).toStrictEqual(["TITLE"]);
  });
});

describe("createCollectionController on a search page", () => {
  it("sends a search update for a new term, pushes a history entry, and resolves with the new total count", async () => {
    const { controller, store, navigate } = await started(results("q=shirt", 12), "q=shirt");

    searchFor(store, "hat");

    expect(navigate).toHaveBeenCalledExactlyOnceWith("?q=hat", "push");
    expect(searches().map((event) => event.search)).toStrictEqual([{ query: "hat" }]);
    controller.update({ urlSearch: "q=hat", data: results("q=hat", 5) });
    await expect(at(searches(), 0).promise).resolves.toStrictEqual({ totalCount: 5 });
  });

  it("resolves with a total count of 0 for a search with no results", async () => {
    const { controller, store } = await started(results("q=shirt", 12), "q=shirt");

    searchFor(store, "zzz");
    controller.update({ urlSearch: "q=zzz", data: results("q=zzz", 0) });

    await expect(at(searches(), 0).promise).resolves.toStrictEqual({ totalCount: 0 });
  });

  it("sends no search update for an empty term", async () => {
    const { store, navigate } = await started(results("q=shirt", 12), "q=shirt");

    searchFor(store, "  ");

    expect(navigate).toHaveBeenCalledExactlyOnceWith("", "push");
    expect(searches()).toHaveLength(0);
  });

  it("sends a search update for the first search from an empty search page", async () => {
    const { controller, store } = await started(results("", undefined));

    searchFor(store, "hat");
    controller.update({ urlSearch: "q=hat", data: results("q=hat", 3) });

    await expect(at(searches(), 0).promise).resolves.toStrictEqual({ totalCount: 3 });
  });

  it("rejects the pending update of a term when the customer submits a new term", async () => {
    const { controller, store } = await started(results("q=shirt", 12), "q=shirt");

    searchFor(store, "hat");
    searchFor(store, "cap");

    expect(await rejection(at(searches(), 0).promise)).toMatchObject({ name: "AbortError" });
    controller.update({ urlSearch: "q=cap", data: results("q=cap", 2) });
    await expect(at(searches(), 1).promise).resolves.toStrictEqual({ totalCount: 2 });
  });

  it("navigates again to the latest term when the router stops on an earlier term, and resolves its update", async () => {
    const { controller, store, navigate } = await started(results("q=shirt", 12), "q=shirt");

    searchFor(store, "hat");
    searchFor(store, "cap");
    navigate.mockClear();
    // The router stops at the first term, and the loader data matches it.
    controller.update({ urlSearch: "q=hat", data: results("q=hat", 4) });

    expect(navigate).toHaveBeenCalledExactlyOnceWith("?q=cap", "replace");
    expect(store.getState()).toMatchObject({ query: "cap", status: "loading" });
    controller.update({ urlSearch: "q=cap", data: results("q=cap", 2) });
    await expect(at(searches(), 1).promise).resolves.toStrictEqual({ totalCount: 2 });
  });

  it.each([
    { order: "with its data", staleData: [] },
    { order: "before its data", staleData: [results("q=shirt", 12)] },
  ])(
    "follows Back to another page of an earlier term during rapid searches, with the URL $order",
    async ({ staleData }) => {
      const { controller, store, navigate } = await started(results("q=shirt", 12), "q=shirt");

      searchFor(store, "hat");
      searchFor(store, "cap");
      navigate.mockClear();
      // Back goes to a page of "hat" that has a cursor, which the searches didn't navigate to.
      const urlSearch = "q=hat&before=cursor";
      for (const data of [...staleData, results(urlSearch, 4)]) {
        controller.update({ urlSearch, data });
      }

      expect(navigate).not.toHaveBeenCalled();
      expect(store.getState()).toMatchObject({ query: "hat", status: "idle" });
      const outcomes = await Promise.all(
        searches().map((event) => event.promise?.catch((reason: DOMException) => reason.name)),
      );
      expect(outcomes).toStrictEqual(["AbortError", "AbortError"]);
    },
  );

  it("resolves only the update of the latest term when the customer goes back to an earlier term", async () => {
    const { controller, store } = await started(results("q=shirt", 12), "q=shirt");

    searchFor(store, "hat");
    searchFor(store, "cap");
    searchFor(store, "hat");
    controller.update({ urlSearch: "q=hat", data: results("q=hat", 4) });

    const outcomes = await Promise.all(
      searches().map((event) => event.promise?.catch((reason: DOMException) => reason.name)),
    );
    expect(outcomes).toStrictEqual(["AbortError", "AbortError", { totalCount: 4 }]);
  });

  it("sends a search update with the current term for a filter change", async () => {
    const { store, navigate } = await started(results("q=shirt", 12), "q=shirt");

    store.toggleFilter({ productVendor: "Acme" });

    expect(navigate).toHaveBeenCalledExactlyOnceWith("?q=shirt&filter.p.vendor=Acme", "replace");
    expect(searches().map((event) => event.search)).toStrictEqual([
      { query: "shirt", productFilters: [{ productVendor: "Acme" }] },
    ]);
  });

  it("sends Storefront API taxonomy filters as Standard Events filters", async () => {
    const { store } = await started(results("q=shirt", 12), "q=shirt");

    store.setFilters([
      {
        available: null,
        taxonomyMetafield: { namespace: "shopify", key: "color.pattern", value: "striped" },
      },
    ]);

    expect(searches().map((event) => event.search)).toStrictEqual([
      {
        query: "shirt",
        productFilters: [{ taxonomyMetafield: { key: "shopify.color.pattern", value: "striped" } }],
      },
    ]);
  });

  it("sends nothing for a new term from back or forward navigation, and rejects the pending update", async () => {
    const { controller, store } = await started(results("q=shirt", 12), "q=shirt");
    store.toggleFilter({ productVendor: "Acme" });

    controller.update({ urlSearch: "q=hat", data: results("q=hat", 4) });

    expect(searches()).toHaveLength(1);
    expect(await rejection(at(searches(), 0).promise)).toMatchObject({ name: "AbortError" });
  });

  it("maps price sorts to PRICE and other sorts to RELEVANCE, and omits the default sort", async () => {
    const { store } = await started(results("q=shirt", 12), "q=shirt");

    store.setSortKey("PRICE", true);
    store.setSortKey("RELEVANCE");
    store.setSortKey("TITLE");
    store.reset();

    expect(searches().map((event) => event.search)).toStrictEqual([
      { query: "shirt", sortKey: "PRICE" },
      { query: "shirt", sortKey: "RELEVANCE" },
      { query: "shirt", sortKey: "RELEVANCE" },
      { query: "shirt" },
    ]);
  });

  it("sends no collection view event", async () => {
    await started(results("q=shirt", 12), "q=shirt");

    expect(views()).toHaveLength(0);
  });

  it.each([
    { from: "a collection page", to: "a search page", first: shirts(), next: results("q=hat", 4) },
    { from: "a search page", to: "a collection page", first: results("q=hat", 4), next: shirts() },
  ])("throws a TypeError for an update from $from to $to", ({ first, next }) => {
    const { controller } = setup(first);

    expect(() => controller.update({ urlSearch: next.dataSearch, data: next })).toThrow(
      new TypeError(
        "Create a new collection controller when the page changes between a collection page and a search page.",
      ),
    );
  });

  it("stays a collection page for data with a handle, also with a totalCount", async () => {
    // Data with a handle, such as a `search:` handle, stays collection data, also with `totalCount`.
    const data = { handle: "search:shirt", dataSearch: "q=shirt", totalCount: 12 };
    const { store, navigate } = await started(data as unknown as CollectionData, "q=shirt");

    searchFor(store, "hat");
    store.setSortKey("PRICE");

    expect(store.getState().query).toBe("");
    expect(navigate).toHaveBeenLastCalledWith("?q=shirt&sort_by=price-ascending", "replace");
    expect(searches()).toHaveLength(0);
  });
});
