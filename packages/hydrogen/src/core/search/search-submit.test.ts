// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assert, createTestLogger } from "../test-utils";

const loadStandardEvents = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("../shopify-scripts/standard-events", () => ({
  importStandardEventsFromCDN: () => loadStandardEvents(),
}));

type SubmitEvent = Event & {
  search: Record<string, unknown>;
  promise: Promise<{ totalCount: number }>;
};

type ControllerStore = import("../collection/controller").CollectionControllerStore;
type SearchCollectionData = import("../collection/collection").SearchCollectionData;

const STATE_KEY = Symbol.for("@shopify/hydrogen/search-submit");

// The pending search and the loaded Standard Events module live in module state, so each test
// loads fresh modules.
let navigateFromSearchForm: (typeof import("../predictive-search/navigate"))["navigateFromSearchForm"];
let getSearchLinkProps: (typeof import("../predictive-search/navigate"))["getSearchLinkProps"];
let connectSearchSubmit: (typeof import("./search-submit"))["connectSearchSubmit"];
let createControlledStore: (typeof import("../collection/collection"))["createControlledStore"];
let configureLogging: (typeof import("../logging"))["configureLogging"];

const events: SubmitEvent[] = [];
const record = (event: Event) => events.push(event as SubmitEvent);

const flush = () => vi.advanceTimersByTimeAsync(0);

function eventAt(index: number): SubmitEvent {
  const event = events[index];
  assert(event, `expected search update event ${index}`);
  return event;
}

/** Records how a promise settles. */
function track(promise: Promise<unknown>) {
  const outcome: { status: "pending" | "resolved" | "rejected"; value?: unknown } = {
    status: "pending",
  };
  promise.then(
    (value) => Object.assign(outcome, { status: "resolved", value }),
    (value: unknown) => Object.assign(outcome, { status: "rejected", value }),
  );
  return outcome;
}

function deferred() {
  let settlers: { resolve: () => void; reject: (reason: unknown) => void } | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    settlers = { resolve, reject };
  });
  assert(settlers, "expected the promise executor to run");
  return { promise, ...settlers };
}

function searchForm(term: string, action: string | null = "/search") {
  const form = document.createElement("form");
  if (action !== null) form.setAttribute("action", action);
  const input = document.createElement("input");
  input.name = "q";
  input.value = term;
  form.append(input);
  document.body.append(form);
  return form;
}

function hiddenField(name: string, value: string) {
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = name;
  input.value = value;
  return input;
}

/** Shows `url`, as a router that navigates to it does. */
const visit = (url: string) => window.history.pushState(null, "", url);

function submit(term: string, navigate: (url: string) => unknown = visit) {
  const form = searchForm(term);
  navigateFromSearchForm(form, navigate);
  return form;
}

/** A search results page for `query`, connected to the pending search. */
function results(query: string, totalCount: number | undefined, urlSearch = "") {
  const params = new URLSearchParams(urlSearch);
  params.set("q", query);
  const search = params.toString();
  const { store } = createControlledStore({ dataSearch: search, totalCount }, search, () => {});
  const view = { totalCount };
  const { stop: disconnect } = connectSearchSubmit(store, () => ({ totalCount: view.totalCount }));
  return { store, view, disconnect };
}

function click(init: MouseEventInit = {}, attributes: Record<string, string> = {}) {
  const link = document.createElement("a");
  for (const [name, value] of Object.entries(attributes)) link.setAttribute(name, value);
  document.body.append(link);
  const event = new MouseEvent("click", { cancelable: true, ...init });
  Object.defineProperty(event, "currentTarget", { value: link });
  return { link, event };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  Reflect.deleteProperty(globalThis, STATE_KEY);
  window.history.replaceState(null, "", "/products/hat");
  const { fakeStandardEvents } = await import("../collection/__tests__/fake-standard-events");
  loadStandardEvents.mockReset();
  loadStandardEvents.mockImplementation(() => Promise.resolve(fakeStandardEvents));
  ({ navigateFromSearchForm, getSearchLinkProps } = await import("../predictive-search/navigate"));
  ({ connectSearchSubmit } = await import("./search-submit"));
  ({ createControlledStore } = await import("../collection/collection"));
  ({ configureLogging } = await import("../logging"));
  // The searches that a test leaves pending time out in `afterEach`, without a search page.
  configureLogging({ logger: createTestLogger() });
  document.addEventListener("shopify:search:update", record);
});

afterEach(async () => {
  // Settles the pending search, which stops its navigation observer.
  await vi.runAllTimersAsync();
  document.removeEventListener("shopify:search:update", record);
  events.length = 0;
  document.body.innerHTML = "";
  configureLogging({});
  vi.useRealTimers();
});

describe("navigateFromSearchForm", () => {
  it("sends the trimmed term from the form and navigates to the form's action with the term", async () => {
    const navigate = vi.fn();
    const form = submit("  red hat  ", navigate);
    // Each test loads fresh modules, so the event waits for the Standard Events module.
    expect(events).toHaveLength(0);
    await flush();

    expect(navigate).toHaveBeenCalledExactlyOnceWith("/search?q=red+hat");
    expect(events).toHaveLength(1);
    expect(eventAt(0).target).toBe(form);
    expect(eventAt(0).search).toStrictEqual({ query: "red hat" });
  });

  it("keeps the locale prefix of the action, and searches /search for a form without an action", () => {
    const navigate = vi.fn();

    navigateFromSearchForm(searchForm("hat", "/fr/search"), navigate);
    navigateFromSearchForm(searchForm("hat", null), navigate);

    expect(navigate.mock.calls).toStrictEqual([["/fr/search?q=hat"], ["/search?q=hat"]]);
  });

  it("navigates to the action without a term, and sends no event, for an empty term", async () => {
    const navigate = vi.fn();
    submit("   ", navigate);
    await flush();

    expect(navigate).toHaveBeenCalledExactlyOnceWith("/search");
    expect(events).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects the pending search, navigates without a term, and sends no event, for an empty term", async () => {
    submit("hat");
    await flush();
    const pending = track(eventAt(0).promise);

    const navigate = vi.fn();
    submit("   ", navigate);
    await flush();

    expect(navigate).toHaveBeenCalledExactlyOnceWith("/search");
    expect(events).toHaveLength(1);
    expect(pending).toMatchObject({ status: "rejected", value: { name: "AbortError" } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the other fields of the form in the URL, such as a hidden type field, and drops an empty term", async () => {
    const navigate = vi.fn();
    for (const term of ["  hat  ", "   "]) {
      const form = searchForm(term);
      form.prepend(hiddenField("type", "product"), hiddenField("options[prefix]", "last"));
      navigateFromSearchForm(form, navigate);
    }
    await flush();

    expect(navigate.mock.calls).toStrictEqual([
      ["/search?type=product&options%5Bprefix%5D=last&q=hat"],
      ["/search?type=product&options%5Bprefix%5D=last"],
    ]);
    expect(events.map((event) => event.search)).toStrictEqual([{ query: "hat" }]);
  });

  it("replaces the query string of the action and keeps its hash, as a native GET submission does", async () => {
    const navigate = vi.fn();
    const form = searchForm("hat");
    form.setAttribute("action", "/search?x=1#results");
    navigateFromSearchForm(form, navigate);
    await flush();

    expect(navigate).toHaveBeenCalledExactlyOnceWith("/search?q=hat#results");
  });

  it("sends the event from the form before navigating when the Standard Events module is loaded", async () => {
    const { loadStandardEvents: load } = await import("../shopify-scripts/load-standard-events");
    await load();
    const targets: (EventTarget | null)[] = [];
    const form = searchForm("hat");
    navigateFromSearchForm(form, () => {
      targets.push(...events.map((event) => event.target));
      form.remove();
    });

    expect(targets).toStrictEqual([form]);
  });

  it("sends the event from the document when navigating removes the form before the module loads", async () => {
    const { fakeStandardEvents } = await import("../collection/__tests__/fake-standard-events");
    const module = deferred();
    loadStandardEvents.mockImplementation(async () => {
      await module.promise;
      return fakeStandardEvents;
    });
    const form = searchForm("hat");
    navigateFromSearchForm(form, () => form.remove());
    await flush();
    expect(events).toHaveLength(0);

    module.resolve();
    await flush();

    expect(events).toHaveLength(1);
    expect(eventAt(0).target).toBe(document);
    expect(eventAt(0).search).toStrictEqual({ query: "hat" });
  });

  it("resolves with the count of the new results for the term, after the old results disconnect", async () => {
    const old = results("shirt", 12);
    submit("hat");
    await flush();
    old.disconnect();
    const outcome = track(eventAt(0).promise);

    results("hat", 0);
    await flush();

    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 0 } });
    // Showing the results sends no second event.
    expect(events).toHaveLength(1);
  });

  it("rejects with an AbortError right away when the results show the term with no count", async () => {
    results("hat", undefined);
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);
    await flush();

    expect(outcome).toMatchObject({ status: "rejected", value: { name: "AbortError" } });
  });

  it("resolves only when the results for the term have no filters", async () => {
    const page = results("hat", 9, "filter.p.vendor=Acme");
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);
    await flush();
    expect(outcome.status).toBe("pending");

    page.store.reset();
    page.view.totalCount = 30;
    page.store.settle();
    await flush();

    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 30 } });
  });

  it("resolves a search for the term that the results show already, once the navigation finishes", async () => {
    window.history.replaceState(null, "", "/search?q=hat");
    results("hat", 4);
    const navigation = deferred();
    submit("hat", () => navigation.promise);
    await flush();
    const outcome = track(eventAt(0).promise);
    await flush();
    expect(outcome.status).toBe("pending");

    navigation.resolve();
    await flush();

    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 4 } });
  });

  it("rejects a search for the term that the results show already when the navigation rejects", async () => {
    results("hat", 4);
    const error = new Error("navigation failed");
    const navigation = deferred();
    submit("hat", () => navigation.promise);
    await flush();
    const outcome = track(eventAt(0).promise);

    navigation.reject(error);
    await flush();

    expect(outcome).toStrictEqual({ status: "rejected", value: error });
  });

  it("resolves a search whose results sort by relevance, the default search sort", async () => {
    results("hat", 4, "sort_by=relevance");
    submit("hat");
    await flush();

    await expect(eventAt(0).promise).resolves.toStrictEqual({ totalCount: 4 });
  });

  it.each([
    {
      name: "filter.v.availability",
      value: "1",
      search: { query: "hat", productFilters: [{ available: true }] },
    },
    { name: "sort_by", value: "price-ascending", search: { query: "hat", sortKey: "PRICE" } },
  ])(
    "sends a hidden $name field of the form, and resolves when the results show it",
    async ({ name, value, search }) => {
      const stale = results("hat", 9, "filter.p.vendor=Acme");
      const form = searchForm("hat");
      form.append(hiddenField(name, value));
      navigateFromSearchForm(form, visit);
      await flush();
      expect(eventAt(0).search).toStrictEqual(search);
      const outcome = track(eventAt(0).promise);
      await flush();
      // The page still shows other results for the term.
      expect(outcome.status).toBe("pending");

      stale.disconnect();
      results("hat", 4, `${name}=${value}`);
      await flush();
      expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 4 } });
    },
  );

  it.each([
    {
      given: "the opposite sort direction",
      urlSearch: "sort_by=price-descending",
      partial: "sort_by=price-ascending",
    },
    {
      given: "only some of the filters",
      urlSearch: "filter.v.availability=1&filter.p.vendor=Acme",
      partial: "filter.v.availability=1",
    },
  ])(
    "keeps a search pending while the results show $given of its URL",
    async ({ urlSearch, partial }) => {
      const form = searchForm("hat");
      for (const [name, value] of new URLSearchParams(urlSearch)) {
        form.append(hiddenField(name, value));
      }
      navigateFromSearchForm(form, visit);
      await flush();
      const outcome = track(eventAt(0).promise);

      const page = results("hat", 9, partial);
      await flush();
      expect(outcome.status).toBe("pending");

      page.disconnect();
      results("hat", 4, urlSearch);
      await flush();
      expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 4 } });
    },
  );

  it("resolves a search when the results show its filters in another order", async () => {
    const form = searchForm("hat");
    form.append(hiddenField("filter.p.vendor", "Acme"), hiddenField("filter.p.vendor", "Bolt"));
    navigateFromSearchForm(form, visit);
    results("hat", 4, "filter.p.vendor=Bolt&filter.p.vendor=Acme");
    await flush();

    await expect(eventAt(0).promise).resolves.toStrictEqual({ totalCount: 4 });
  });

  it("resolves a search with a relevance sort field when the results have no sort", async () => {
    const form = searchForm("hat");
    form.append(hiddenField("sort_by", "relevance"));
    navigateFromSearchForm(form, visit);
    results("hat", 4);
    await flush();

    expect(eventAt(0).search).toStrictEqual({ query: "hat", sortKey: "RELEVANCE" });
    await expect(eventAt(0).promise).resolves.toStrictEqual({ totalCount: 4 });
  });

  it("rejects the last search with an AbortError on a new search, and sends the events in order", async () => {
    submit("hat");
    submit("shirt");
    await flush();

    expect(events.map((event) => event.search)).toStrictEqual([
      { query: "hat" },
      { query: "shirt" },
    ]);
    await expect(eventAt(0).promise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects with an AbortError when new results show another term, but not for the results shown at submit", async () => {
    const old = results("shirt", 12);
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);

    // A new store can connect before the new results arrive, and still show the old term.
    old.disconnect();
    const stale = results("shirt", 12);
    await flush();
    expect(outcome.status).toBe("pending");

    stale.disconnect();
    results("pants", 3);
    await flush();
    expect(outcome.status).toBe("rejected");
    expect(outcome.value).toMatchObject({ name: "AbortError" });
  });

  it("keeps a search when the late results of the search that it replaced show", async () => {
    const old = results("shirt", 12);
    submit("hat");
    submit("pants");
    await flush();
    const outcome = track(eventAt(1).promise);
    old.disconnect();

    const late = results("hat", 5);
    await flush();
    expect(outcome.status).toBe("pending");

    late.disconnect();
    results("pants", 3);
    await flush();
    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 3 } });
  });

  it("rejects with an AbortError right away when the router navigates to another page", async () => {
    submit("hat", () => {});
    await flush();
    const outcome = track(eventAt(0).promise);

    // A history update of the page that the buyer searched from, and the navigation of the search
    // with a URL change on its page, keep the search.
    window.history.replaceState({ scroll: 1 }, "", "/products/hat");
    window.history.pushState(null, "", "/search?q=hat");
    window.history.replaceState(null, "", "/search?q=hat&type=product");
    await flush();
    expect(outcome.status).toBe("pending");

    window.history.pushState(null, "", "/products/red-hat");
    await flush();
    expect(outcome.status).toBe("rejected");
    expect(outcome.value).toMatchObject({ name: "AbortError" });
  });

  it("rejects with an AbortError right away when a link goes back to the page that the buyer searched from", async () => {
    window.history.replaceState(null, "", "/");
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);
    expect(outcome.status).toBe("pending");

    visit("/");
    await flush();
    expect(outcome).toMatchObject({ status: "rejected", value: { name: "AbortError" } });
  });

  it("keeps a search when the late navigation of a search that it replaced changes the URL", async () => {
    submit("hat", () => {});
    submit("pants", () => {});
    submit("cap", () => {});
    await flush();
    const outcome = track(eventAt(2).promise);

    window.history.pushState(null, "", "/search?q=pants");
    // The term of a URL from a search link can have spaces around it.
    window.history.pushState(null, "", "/search?q=+hat+&type=product");
    await flush();
    expect(outcome.status).toBe("pending");

    window.history.pushState(null, "", "/search?q=cap");
    results("cap", 3);
    await flush();
    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 3 } });
  });

  it("rejects with an AbortError when the URL changes to the term of a replaced search after its own URL", async () => {
    submit("hat");
    submit("pants");
    await flush();
    const outcome = track(eventAt(1).promise);

    window.history.pushState(null, "", "/search?q=pants");
    window.history.pushState(null, "", "/search?q=hat");
    results("hat", 5);
    await flush();

    expect(outcome).toMatchObject({ status: "rejected", value: { name: "AbortError" } });
  });

  it("ends the exception for replaced terms once its own URL shows, through rapid URL changes", async () => {
    submit("hat", () => {});
    submit("pants", () => {});
    submit("cap", () => {});
    await flush();
    const outcome = track(eventAt(2).promise);

    window.history.pushState(null, "", "/search?q=pants");
    window.history.pushState(null, "", "/search?q=hat");
    window.history.pushState(null, "", "/search/?q=cap");
    window.history.replaceState(null, "", "/search?q=cap&type=product");
    await flush();
    expect(outcome.status).toBe("pending");

    window.history.pushState(null, "", "/search?q=pants");
    await flush();
    expect(outcome).toMatchObject({ status: "rejected", value: { name: "AbortError" } });
    expect(events).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    {
      given: "the search URL of another term",
      act: () => history.pushState(null, "", "/search?q=cap"),
    },
    {
      given: "the search URL of the term shown at submit",
      act: () => history.pushState(null, "", "/search?q=shirt"),
    },
    {
      given: "another page with the replaced term",
      act: () => history.pushState(null, "", "/collections/all?q=hat"),
    },
    { given: "back or forward", act: () => window.dispatchEvent(new Event("popstate")) },
  ])("rejects a search that replaced another with an AbortError on $given", async ({ act }) => {
    results("shirt", 12);
    submit("hat");
    submit("pants");
    await flush();
    const outcome = track(eventAt(1).promise);

    act();
    await flush();

    expect(outcome).toMatchObject({ status: "rejected", value: { name: "AbortError" } });
  });

  it("keeps a search when the router adds a trailing slash to the search path", async () => {
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);

    window.history.pushState(null, "", "/search/?q=hat");
    await flush();
    expect(outcome.status).toBe("pending");

    results("hat", 4);
    await flush();
    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 4 } });
  });

  it.each(["popstate", "pagehide"])("rejects with an AbortError on %s", async (type) => {
    submit("hat");
    await flush();

    window.dispatchEvent(new Event(type));

    await expect(eventAt(0).promise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects with a TimeoutError when no results show within 30 seconds, and warns in development without a search page", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(outcome.status).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);

    expect(outcome.status).toBe("rejected");
    expect(outcome.value).toMatchObject({ name: "TimeoutError" });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("No search page showed the results"),
      { scope: "collection" },
    );
  });

  it("doesn't warn on a timeout while a search page is connected", async () => {
    const logger = createTestLogger();
    configureLogging({ logger });
    results("shirt", 12, "filter.p.vendor=Acme");
    submit("shirt");
    await flush();

    await vi.advanceTimersByTimeAsync(30_000);

    await expect(eventAt(0).promise).rejects.toMatchObject({ name: "TimeoutError" });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("rejects with the error of a navigation that throws or rejects", async () => {
    const error = new Error("navigation failed");
    expect(() =>
      submit("hat", () => {
        throw error;
      }),
    ).toThrow(error);
    submit("shirt", () => Promise.reject(error));
    await flush();

    await expect(eventAt(0).promise).rejects.toBe(error);
    await expect(eventAt(1).promise).rejects.toBe(error);
  });

  it("sends no event and leaves no pending search when the module can't load, and loads it again for the next search", async () => {
    const { fakeStandardEvents } = await import("../collection/__tests__/fake-standard-events");
    loadStandardEvents.mockImplementationOnce(() => Promise.reject(new Error("offline")));
    const navigate = vi.fn();
    submit("hat", navigate);
    await flush();

    expect(navigate).toHaveBeenCalledWith("/search?q=hat");
    expect(events).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    loadStandardEvents.mockImplementation(() => Promise.resolve(fakeStandardEvents));
    submit("shirt");
    await flush();
    expect(events.map((event) => event.search)).toStrictEqual([{ query: "shirt" }]);
  });

  it("settles a search from another copy of the module, such as in another bundled chunk", async () => {
    submit("hat");
    await flush();
    vi.resetModules();
    const copy = await import("./search-submit");
    const { createControlledStore: createCopyStore } = await import("../collection/collection");

    copy.connectSearchSubmit(
      createCopyStore({ dataSearch: "q=hat", totalCount: 2 }, "q=hat", () => {}).store,
      () => ({ totalCount: 2 }),
    );

    await expect(eventAt(0).promise).resolves.toStrictEqual({ totalCount: 2 });
  });
});

describe("navigateFromSearchForm with a search page controller", () => {
  it("resolves through the controller of the search page, with no second event, for a search from the header", async () => {
    const { createCollectionController } = await import("../collection/controller");
    const navigate = vi.fn();
    const controller = createCollectionController({
      data: { totalCount: 12, dataSearch: "q=shirt" },
      urlSearch: "q=shirt",
      navigate,
    });
    controller.update({ urlSearch: "q=shirt", data: { totalCount: 12, dataSearch: "q=shirt" } });
    await flush();

    submit("hat", (url) => {
      visit(url);
      controller.update({ urlSearch: "q=hat", data: { totalCount: 3, dataSearch: "q=hat" } });
    });
    await flush();

    expect(events.map((event) => event.search)).toStrictEqual([{ query: "hat" }]);
    expect(navigate).not.toHaveBeenCalled();
    await expect(eventAt(0).promise).resolves.toStrictEqual({ totalCount: 3 });
    controller.destroy();
  });

  /** A search for `hat` from the header, whose navigation is pending, on a page that shows its results. */
  async function repeatHeaderSearch() {
    const { createCollectionController } = await import("../collection/controller");
    window.history.replaceState(null, "", "/search?q=hat");
    const hat = { totalCount: 4, dataSearch: "q=hat" };
    const controller = createCollectionController({
      data: hat,
      urlSearch: "q=hat",
      navigate: vi.fn(),
    });
    controller.update({ urlSearch: "q=hat", data: hat });
    await flush();
    const navigation = deferred();
    submit("hat", () => navigation.promise);
    await flush();
    const outcome = track(eventAt(0).promise);

    // Such as a render of the search page while the router loads the new results.
    controller.update({ urlSearch: "q=hat", data: hat });
    await flush();
    expect(outcome.status).toBe("pending");
    return { controller, navigation, outcome };
  }

  it("keeps a search for the term that the page shows pending through a render, and rejects when the navigation rejects", async () => {
    const { controller, navigation, outcome } = await repeatHeaderSearch();
    const error = new Error("navigation failed");

    navigation.reject(error);
    await flush();

    expect(outcome).toStrictEqual({ status: "rejected", value: error });
    controller.destroy();
  });

  it("resolves a search for the term that the page shows with the latest count once the navigation finishes", async () => {
    const { controller, navigation, outcome } = await repeatHeaderSearch();

    controller.update({ urlSearch: "q=hat", data: { totalCount: 7, dataSearch: "q=hat" } });
    await flush();
    expect(outcome.status).toBe("pending");

    navigation.resolve();
    await flush();
    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 7 } });
    controller.destroy();
  });

  /** A search page for `hat` at `path`, with 4 results. */
  async function hatSearchPage(path: string) {
    const { createCollectionController } = await import("../collection/controller");
    window.history.replaceState(null, "", `${path}?q=hat`);
    const hat = { totalCount: 4, dataSearch: "q=hat" };
    const controller = createCollectionController({
      data: hat,
      urlSearch: "q=hat",
      navigate: vi.fn(),
    });
    controller.update({ urlSearch: "q=hat", data: hat });
    await flush();
    return controller;
  }

  it("keeps a search for the term that the page shows on another search path pending until its URL shows, for a navigation that returns nothing", async () => {
    const controller = await hatSearchPage("/en/search");
    // Such as `router.push()`, which shows the URL after it returns.
    navigateFromSearchForm(searchForm("hat", "/fr/search"), () => {});
    await flush();
    const outcome = track(eventAt(0).promise);
    await flush();
    expect(outcome.status).toBe("pending");

    visit("/fr/search?q=hat");
    controller.update({ urlSearch: "q=hat", data: { totalCount: 6, dataSearch: "q=hat" } });
    await flush();
    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 6 } });
    controller.destroy();
  });

  it("resolves a search for the URL that the page shows with its count, for a navigation that returns nothing", async () => {
    const controller = await hatSearchPage("/search");

    submit("hat", () => {});
    await flush();

    await expect(eventAt(0).promise).resolves.toStrictEqual({ totalCount: 4 });
    controller.destroy();
  });

  it("resolves a search from the header when a stopped search page shows again with its results", async () => {
    const { createCollectionController } = await import("../collection/controller");
    const shirt = { totalCount: 12, dataSearch: "q=shirt" };
    const controller = createCollectionController({
      data: shirt,
      urlSearch: "q=shirt",
      navigate: vi.fn(),
    });
    controller.update({ urlSearch: "q=shirt", data: shirt });
    await flush();
    // Such as when <KeepAlive> or <Activity> hides the page.
    controller.destroy();

    submit("hat");
    await flush();
    controller.update({ urlSearch: "q=hat", data: { totalCount: 3, dataSearch: "q=hat" } });

    await expect(eventAt(0).promise).resolves.toStrictEqual({ totalCount: 3 });
    controller.destroy();
  });

  it.each([
    { given: "the results of the last term", stale: { dataSearch: "q=shirt", totalCount: 12 } },
    { given: "no count while it loads", stale: { dataSearch: "q=shirt", totalCount: undefined } },
    { given: "default data on a first visit", stale: { dataSearch: "", totalCount: 0 } },
  ])(
    "waits for the data of the term when a new search page shows $given",
    async ({ stale }: { stale: SearchCollectionData }) => {
      const { createCollectionController } = await import("../collection/controller");
      submit("hat");
      await flush();
      const outcome = track(eventAt(0).promise);

      const controller = createCollectionController({
        data: stale,
        urlSearch: "q=hat",
        navigate: vi.fn(),
      });
      controller.update({ urlSearch: "q=hat", data: stale });
      await flush();
      expect(outcome.status).toBe("pending");

      controller.update({ urlSearch: "q=hat", data: { dataSearch: "q=hat", totalCount: 3 } });
      await flush();
      expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 3 } });
      controller.destroy();
    },
  );

  it("rejects with an AbortError when the data of the term has no count", async () => {
    const { createCollectionController } = await import("../collection/controller");
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);
    const data = { dataSearch: "q=hat", totalCount: undefined };

    const controller = createCollectionController({ data, urlSearch: "q=hat", navigate: vi.fn() });
    controller.update({ urlSearch: "q=hat", data });
    await flush();

    expect(outcome).toMatchObject({ status: "rejected", value: { name: "AbortError" } });
    controller.destroy();
  });

  it("rejects with an AbortError when the data of the term arrives with no count after stale data", async () => {
    const { createCollectionController } = await import("../collection/controller");
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);
    const stale = { dataSearch: "q=shirt", totalCount: 12 };
    const controller = createCollectionController({
      data: stale,
      urlSearch: "q=hat",
      navigate: vi.fn(),
    });
    controller.update({ urlSearch: "q=hat", data: stale });
    await flush();
    expect(outcome.status).toBe("pending");

    controller.update({ urlSearch: "q=hat", data: { dataSearch: "q=hat", totalCount: undefined } });
    await flush();

    expect(outcome).toMatchObject({ status: "rejected", value: { name: "AbortError" } });
    controller.destroy();
  });

  it("keeps a search pending while the current data of its term has other filters than its URL", async () => {
    const { createCollectionController } = await import("../collection/controller");
    const form = searchForm("hat");
    form.append(hiddenField("filter.v.availability", "1"));
    navigateFromSearchForm(form, visit);
    await flush();
    const outcome = track(eventAt(0).promise);
    const unfiltered = { dataSearch: "q=hat", totalCount: 9 };
    const controller = createCollectionController({
      data: unfiltered,
      urlSearch: "q=hat",
      navigate: vi.fn(),
    });
    controller.update({ urlSearch: "q=hat", data: unfiltered });
    await flush();
    expect(outcome.status).toBe("pending");

    const urlSearch = "q=hat&filter.v.availability=1";
    controller.update({ urlSearch, data: { dataSearch: urlSearch, totalCount: 4 } });
    await flush();

    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 4 } });
    controller.destroy();
  });

  /** A search from the header for `hat`, whose navigation lands before the results arrive. */
  async function pendingHeaderSearch() {
    const { createCollectionController } = await import("../collection/controller");
    const shirt = { totalCount: 12, dataSearch: "q=shirt" };
    const controller = createCollectionController({
      data: shirt,
      urlSearch: "q=shirt",
      navigate: vi.fn(),
    });
    controller.update({ urlSearch: "q=shirt", data: shirt });
    await flush();
    submit("hat", (url) => {
      visit(url);
      controller.update({ urlSearch: "q=hat", data: shirt });
    });
    await flush();
    const outcome = track(eventAt(0).promise);
    await flush();
    expect(outcome.status).toBe("pending");
    return { controller, outcome };
  }

  it.each([
    {
      change: "a filter",
      act: (store: ControllerStore) => store.toggleFilter({ productVendor: "Acme" }),
      urlSearch: "q=hat&filter.p.vendor=Acme",
      search: { query: "hat", productFilters: [{ productVendor: "Acme" }] },
    },
    {
      change: "the sort",
      act: (store: ControllerStore) => store.setSortKey("PRICE"),
      urlSearch: "q=hat&sort_by=price-ascending",
      search: { query: "hat", sortKey: "PRICE" },
    },
  ])(
    "resolves a search from the header with the final count when the buyer changes $change before its results show, as the page's own updates do",
    async ({ act, urlSearch, search }) => {
      const { controller, outcome } = await pendingHeaderSearch();

      act(controller.store);
      await flush();
      expect(outcome.status).toBe("pending");
      // The search page still sends its own event for the change.
      expect(events.map((event) => event.search)).toStrictEqual([{ query: "hat" }, search]);

      controller.update({ urlSearch, data: { totalCount: 2, dataSearch: urlSearch } });
      await flush();
      expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 2 } });
      await expect(eventAt(1).promise).resolves.toStrictEqual({ totalCount: 2 });
      controller.destroy();
    },
  );

  it("rejects a search from the header with an AbortError right away when the buyer searches for another term on the page", async () => {
    const { controller, outcome } = await pendingHeaderSearch();

    const submitEvent = new Event("submit") as Parameters<ControllerStore["handleFormSubmit"]>[0];
    Object.defineProperty(submitEvent, "target", { value: searchForm("cap") });
    controller.store.handleFormSubmit(submitEvent);
    await flush();

    expect(outcome).toMatchObject({ status: "rejected", value: { name: "AbortError" } });
    expect(events.map((event) => event.search)).toStrictEqual([{ query: "hat" }, { query: "cap" }]);
    controller.destroy();
  });

  it("keeps a search from the header when a buyer's action leaves the results unchanged", async () => {
    const { controller, outcome } = await pendingHeaderSearch();

    controller.store.reset();
    await flush();
    expect(outcome.status).toBe("pending");

    controller.update({ urlSearch: "q=hat", data: { totalCount: 3, dataSearch: "q=hat" } });
    await flush();
    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 3 } });
    controller.destroy();
  });

  it("keeps a search from the header unchanged by buyer's actions on a stopped search page", async () => {
    const { createCollectionController } = await import("../collection/controller");
    const hat = { totalCount: 5, dataSearch: "q=hat" };
    const controller = createCollectionController({
      data: hat,
      urlSearch: "q=hat",
      navigate: vi.fn(),
    });
    controller.update({ urlSearch: "q=hat", data: hat });
    await flush();
    // Such as when <KeepAlive> or <Activity> hides the page.
    controller.destroy();
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);

    controller.store.toggleFilter({ productVendor: "Acme" });
    const submitEvent = new Event("submit") as Parameters<ControllerStore["handleFormSubmit"]>[0];
    Object.defineProperty(submitEvent, "target", { value: searchForm("cap") });
    controller.store.handleFormSubmit(submitEvent);
    await flush();
    expect(outcome.status).toBe("pending");

    // The filter change on the stopped page doesn't let other results for the term resolve it.
    const filtered = results("hat", 2, "filter.p.vendor=Acme");
    await flush();
    expect(outcome.status).toBe("pending");

    filtered.disconnect();
    results("hat", 4);
    await flush();
    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 4 } });
  });
});

describe("getSearchLinkProps", () => {
  const url = "/search?q=%20hat%20&_pos=1&_psq=hat";

  it("sends the trimmed term from the link and navigates to the URL on a plain left click", async () => {
    const onNavigate = vi.fn();
    const { link, event } = click();
    const props = getSearchLinkProps(url, { onNavigate });

    props.onClick(event);
    await flush();

    expect(props.href).toBe(url);
    expect(event.defaultPrevented).toBe(true);
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(url);
    expect(eventAt(0).target).toBe(link);
    expect(eventAt(0).search).toStrictEqual({ query: "hat" });
  });

  it("sends the filters and sort of the URL, and resolves when the results show them", async () => {
    const filtered = "/search?q=hat&filter.v.availability=1&sort_by=price-descending";
    getSearchLinkProps(filtered, { onNavigate: visit }).onClick(click().event);
    await flush();
    expect(eventAt(0).search).toStrictEqual({
      query: "hat",
      productFilters: [{ available: true }],
      sortKey: "PRICE",
    });
    const outcome = track(eventAt(0).promise);

    results("hat", 3, "filter.v.availability=1&sort_by=price-descending");
    await flush();
    expect(outcome).toStrictEqual({ status: "resolved", value: { totalCount: 3 } });
  });

  it.each([
    { given: "the meta key", init: { metaKey: true } },
    { given: "the control key", init: { ctrlKey: true } },
    { given: "the shift key", init: { shiftKey: true } },
    { given: "the alt key", init: { altKey: true } },
    { given: "the middle button", init: { button: 1 } },
  ])("keeps the browser's behavior for a click with $given", async ({ init }) => {
    const onNavigate = vi.fn();
    const { event } = click(init);

    getSearchLinkProps(url, { onNavigate }).onClick(event);
    await flush();

    expect(event.defaultPrevented).toBe(false);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it("keeps the browser's behavior for a prevented click and for a URL without a term", async () => {
    const onNavigate = vi.fn();
    const prevented = click();
    prevented.event.preventDefault();
    const empty = click();

    getSearchLinkProps(url, { onNavigate }).onClick(prevented.event);
    getSearchLinkProps("/search?q=", { onNavigate }).onClick(empty.event);
    await flush();

    expect(empty.event.defaultPrevented).toBe(false);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it.each([
    { given: "a target other than _self", name: "target", value: "_blank" },
    { given: "a download attribute", name: "download", value: "" },
  ])("keeps the browser's behavior for a link with $given", async ({ name, value }) => {
    const onNavigate = vi.fn();
    const { event } = click({}, { [name]: value });

    getSearchLinkProps(url, { onNavigate }).onClick(event);
    await flush();

    expect(event.defaultPrevented).toBe(false);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it("navigates for a link with the _self target", async () => {
    const onNavigate = vi.fn();
    const { event } = click({}, { target: "_self" });

    getSearchLinkProps(url, { onNavigate }).onClick(event);
    await flush();

    expect(event.defaultPrevented).toBe(true);
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(url);
  });
});
