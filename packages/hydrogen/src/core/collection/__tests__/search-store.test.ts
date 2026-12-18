// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

import { createCollectionStore, createControlledStore, type CollectionStore } from "../collection";
import { createBrowseReconciler } from "../reconciler";

function submitForm(fields: Array<[string, string]>): SubmitEvent {
  const form = document.createElement("form");
  for (const [name, value] of fields) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }
  const button = document.createElement("button");
  button.type = "submit";
  form.appendChild(button);
  document.body.appendChild(form);

  let captured: SubmitEvent | undefined;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    captured = event;
  });
  button.click();
  document.body.removeChild(form);
  if (!captured) throw new Error("expected a submit event");
  return captured;
}

function searchStore(urlSearch: string) {
  return createControlledStore({ dataSearch: urlSearch, totalCount: 3 }, urlSearch, () => {}).store;
}

function setup(initialUrlSearch: string, search = true) {
  let urlSearch = initialUrlSearch;
  const emitChange = vi.fn((next: string) => {
    urlSearch = next;
  });
  const store: CollectionStore = search
    ? searchStore(initialUrlSearch)
    : createCollectionStore({ data: { handle: "shoes", dataSearch: initialUrlSearch } });
  const reconciler = createBrowseReconciler(
    { getStore: () => store, readUrlSearch: () => urlSearch, emitChange },
    initialUrlSearch,
    search,
  );
  store.setOnBrowseChange(() => reconciler.handleBrowseChange());
  reconciler.reconcile(urlSearch, initialUrlSearch);
  return {
    store,
    emitChange,
    /** The router shows the last emitted URL with loader data for `dataSearch`. */
    load: (dataSearch: string) => reconciler.reconcile(urlSearch, dataSearch),
  };
}

describe("search store", () => {
  it("reads the trimmed search term from the URL", () => {
    const store = searchStore("q=%20shirt%20&filter.p.tag=sale");

    expect(store.getState()).toMatchObject({
      handle: "search",
      query: "shirt",
      filters: [{ tag: "sale" }],
    });
  });

  it("writes the search term first in its params, and leaves it out when empty", () => {
    const store = searchStore("filter.p.tag=sale&q=shirt");

    expect(store.serializeToParams().toString()).toBe("q=shirt&filter.p.tag=sale");
    expect(store.getFilterRemovalUrl({ tag: "sale" })).toBe("?q=shirt");

    store.handleFormSubmit(
      submitForm([
        ["q", ""],
        ["filter.p.tag", "sale"],
      ]),
    );
    expect(store.serializeToParams().toString()).toBe("filter.p.tag=sale");
  });

  it("matches params only with the same search term", () => {
    const store = searchStore("q=shirt");

    expect(store.matchesParams(new URLSearchParams("q=shirt"))).toBe(true);
    expect(store.matchesParams(new URLSearchParams("q=hat"))).toBe(false);
  });

  it("sets the search term and clears the filters for a form with only a q field", () => {
    const store = searchStore("q=shirt&filter.p.tag=sale&sort_by=price-ascending");

    store.handleFormSubmit(submitForm([["q", "  hat "]]));

    expect(store.getState()).toMatchObject({
      query: "hat",
      filters: [],
      sortKey: "PRICE",
      status: "loading",
    });
  });

  it("keeps the search term for a filter form without a q field", () => {
    const store = searchStore("q=shirt");

    store.handleFormSubmit(submitForm([["filter.p.vendor", "Acme"]]));

    expect(store.getState()).toMatchObject({
      query: "shirt",
      filters: [{ productVendor: "Acme" }],
    });
  });

  it("keeps the search term on reset", () => {
    const store = searchStore("q=shirt&filter.p.tag=sale&sort_by=price-ascending");

    store.reset();

    expect(store.getState()).toMatchObject({ query: "shirt", filters: [], sortKey: undefined });
  });

  it("reads a new search term from the URL on back or forward navigation", () => {
    const store = searchStore("q=shirt");

    store.syncFromParams(new URLSearchParams("q=hat"));

    expect(store.getState()).toMatchObject({ query: "hat", status: "loading" });
  });
});

describe("collection store and q", () => {
  it("ignores q in the URL, in its params, and in forms", () => {
    const store = createCollectionStore({
      data: { handle: "shoes", dataSearch: "q=shirt" },
      urlSearch: "q=shirt&filter.p.tag=sale",
    });

    expect(store.getState().query).toBe("");
    expect(store.matchesParams(new URLSearchParams("q=hat&filter.p.tag=sale"))).toBe(true);
    expect(store.serializeToParams().toString()).toBe("filter.p.tag=sale");

    store.handleFormSubmit(submitForm([["q", "hat"]]));

    expect(store.getState().query).toBe("");
  });

  it("keeps the old q of the URL when the filters change", () => {
    const { store, emitChange } = setup("q=shirt", false);

    store.handleFormSubmit(submitForm([["q", "hat"]]));
    store.toggleFilter({ tag: "sale" });

    expect(emitChange).toHaveBeenLastCalledWith("?q=shirt&filter.p.tag=sale", "replace");
  });
});

describe("search store with a reconciler", () => {
  it("writes the new term in place of the old one, and pushes a history entry", () => {
    const { store, emitChange } = setup("q=shirt&filter.p.tag=sale");

    store.handleFormSubmit(submitForm([["q", "hat"]]));

    expect(emitChange).toHaveBeenCalledExactlyOnceWith("?q=hat", "push");
    expect(store.getState().status).toBe("loading");
  });

  it("drops q when the term is empty", () => {
    const { store, emitChange } = setup("q=shirt");

    store.handleFormSubmit(submitForm([["q", ""]]));

    expect(emitChange).toHaveBeenCalledExactlyOnceWith("", "push");
  });

  it("replaces the history entry for a filter change", () => {
    const { store, emitChange } = setup("q=shirt");

    store.toggleFilter({ tag: "sale" });

    expect(emitChange).toHaveBeenCalledExactlyOnceWith("?q=shirt&filter.p.tag=sale", "replace");
  });

  it("stays loading until the loader data has the new term, then settles", () => {
    const { store, load } = setup("q=shirt");

    store.handleFormSubmit(submitForm([["q", "hat"]]));
    // The router shows the new URL, but the loader data is still for the old term.
    load("q=shirt");
    expect(store.getState()).toMatchObject({ query: "hat", status: "loading" });

    load("q=hat");
    expect(store.getState()).toMatchObject({ query: "hat", status: "idle" });
  });

  it("settles when the loader data has the term with other spaces", () => {
    const { store, load } = setup("q=shirt");

    store.handleFormSubmit(submitForm([["q", "hat"]]));
    load("q=+hat+");

    expect(store.getState().status).toBe("idle");
  });
});
