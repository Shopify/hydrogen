// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assert } from "../../test-utils";

const loadStandardEvents = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("../../shopify-scripts/standard-events", () => ({
  importStandardEventsFromCDN: () => loadStandardEvents(),
}));

type SubmitEvent = Event & {
  search: Record<string, unknown>;
  promise: Promise<{ totalCount: number }>;
};

// The pending search lives in module state, so each test loads fresh modules.
let submitSearch: (typeof import("../search-submit"))["submitSearch"];
let connectSearchUpdates: (typeof import("../search-updates"))["connectSearchUpdates"];
let createCollectionStore: (typeof import("../collection"))["createCollectionStore"];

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

function searchForm(term: string) {
  const form = document.createElement("form");
  const input = document.createElement("input");
  input.name = "q";
  input.value = term;
  form.append(input);
  document.body.append(form);
  return form;
}

function submit(term: string, navigate: (term: string) => unknown = () => {}) {
  const event = { currentTarget: searchForm(term), preventDefault: vi.fn() };
  submitSearch(event, navigate);
  return event;
}

/** A search results page for `query`, connected like `SearchUpdates`. */
function results(
  query: string,
  totalCount: number,
  {
    urlSearch = "",
    afterRender,
  }: { urlSearch?: string; afterRender?: (cb: () => void) => void } = {},
) {
  const store = createCollectionStore({
    data: { handle: `search:${query}`, dataSearch: urlSearch },
  });
  const target = document.createElement("div");
  document.body.append(target);
  const view = { query, totalCount };
  const connection = connectSearchUpdates(store, { target, getView: () => view, afterRender });
  return { store, view, connection };
}

describe("submitSearch", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const { fakeStandardEvents } = await import("./fake-standard-events");
    loadStandardEvents.mockImplementation(() => Promise.resolve(fakeStandardEvents));
    ({ submitSearch } = await import("../search-submit"));
    ({ connectSearchUpdates } = await import("../search-updates"));
    ({ createCollectionStore } = await import("../collection"));
    document.addEventListener("shopify:search:update", record);
  });

  afterEach(() => {
    document.removeEventListener("shopify:search:update", record);
    events.length = 0;
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("cancels the native submission, sends the trimmed term from the form, and navigates to it", async () => {
    const navigate = vi.fn();
    const event = submit("  hat  ", navigate);
    await flush();

    expect(event.preventDefault).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith("hat");
    expect(events).toHaveLength(1);
    expect(eventAt(0).target).toBe(event.currentTarget);
    expect(eventAt(0).search).toEqual({ query: "hat" });
  });

  it("resolves with the count that new results for the term render, after the old results disconnect", async () => {
    const old = results("shirt", 12);
    submit("hat");
    await flush();
    old.connection.disconnect();

    const callbacks: (() => void)[] = [];
    const page = results("hat", 5, { afterRender: (callback) => callbacks.push(callback) });
    const outcome = track(eventAt(0).promise);
    page.view.totalCount = 0;
    for (const callback of callbacks) callback();
    await flush();

    expect(outcome).toEqual({ status: "resolved", value: { totalCount: 0 } });
    // Showing the results sends no second event.
    expect(events).toHaveLength(1);
  });

  it("resolves only when the results for the term have no filters", async () => {
    const page = results("hat", 9, { urlSearch: "filter.p.vendor=Acme" });
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);

    await flush();
    expect(outcome.status).toBe("pending");

    page.store.reset();
    page.view.totalCount = 30;
    page.store.settle();
    await flush();

    expect(outcome).toEqual({ status: "resolved", value: { totalCount: 30 } });
  });

  it("resolves a search for the term that the results show already", async () => {
    results("hat", 4);
    submit("hat");
    await flush();

    await expect(eventAt(0).promise).resolves.toEqual({ totalCount: 4 });
  });

  it("rejects the last search with an AbortError on a new search, and sends the events in order", async () => {
    submit("hat");
    submit("shirt");
    await flush();

    expect(events.map((event) => event.search)).toEqual([{ query: "hat" }, { query: "shirt" }]);
    await expect(eventAt(0).promise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects with an AbortError when new results show another term, but not for the results shown at submit", async () => {
    const old = results("shirt", 12);
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);

    // A new store can connect before the new results arrive, and still show the old term.
    old.connection.disconnect();
    const stale = results("shirt", 12);
    await flush();
    expect(outcome.status).toBe("pending");

    stale.connection.disconnect();
    results("pants", 3);
    await flush();
    expect(outcome.status).toBe("rejected");
    expect(outcome.value).toMatchObject({ name: "AbortError" });
  });

  it.each(["popstate", "pagehide"])("rejects with an AbortError on %s", async (type) => {
    submit("hat");
    await flush();

    window.dispatchEvent(new Event(type));

    await expect(eventAt(0).promise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects with a TimeoutError when no results show within 30 seconds", async () => {
    submit("hat");
    await flush();
    const outcome = track(eventAt(0).promise);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(outcome.status).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);

    expect(outcome.status).toBe("rejected");
    expect(outcome.value).toMatchObject({ name: "TimeoutError" });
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
    const { fakeStandardEvents } = await import("./fake-standard-events");
    loadStandardEvents.mockImplementationOnce(() => Promise.reject(new Error("offline")));
    const navigate = vi.fn();
    submit("hat", navigate);
    await flush();

    expect(navigate).toHaveBeenCalledWith("hat");
    expect(events).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    loadStandardEvents.mockImplementation(() => Promise.resolve(fakeStandardEvents));
    submit("shirt");
    await flush();
    expect(events.map((event) => event.search)).toEqual([{ query: "shirt" }]);
  });
});
