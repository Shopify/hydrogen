import { describe, it, expect, vi } from "vitest";

import { createCollectionStore } from "../collection";
import { createCollectionReconciler } from "../reconciler";

function setup(initialUrlSearch: string) {
  let urlSearch = initialUrlSearch;
  const emitChange = vi.fn();
  const store = createCollectionStore({
    data: { handle: "shoes", dataSearch: initialUrlSearch },
    urlSearch: initialUrlSearch,
    onBrowseChange: (options) => reconciler.handleBrowseChange(options),
  });
  const reconciler = createCollectionReconciler(
    { getStore: () => store, readUrlSearch: () => urlSearch, emitChange },
    initialUrlSearch,
  );
  reconciler.reconcile(urlSearch, initialUrlSearch);

  return {
    store,
    reconciler,
    emitChange,
    setUrlSearch: (next: string) => {
      urlSearch = next;
    },
  };
}

describe("handleBrowseChange history strategy", () => {
  it("emits push when the URL has no search params", () => {
    const { store, emitChange } = setup("");

    store.toggleFilter({ tag: "sale" });

    expect(emitChange).toHaveBeenCalledExactlyOnceWith("?filter.p.tag=sale", "push");
  });

  it("emits replace when the URL already has search params", () => {
    const { store, emitChange } = setup("?filter.p.tag=men");

    store.toggleFilter({ tag: "sale" });

    expect(emitChange).toHaveBeenCalledExactlyOnceWith(
      "?filter.p.tag=men&filter.p.tag=sale",
      "replace",
    );
  });

  it("emits the history option instead of replace", () => {
    const { store, emitChange } = setup("?filter.p.tag=men");

    store.reset({ history: "push" });

    expect(emitChange).toHaveBeenCalledExactlyOnceWith("", "push");
  });

  it("emits the history option instead of push", () => {
    const { store, emitChange } = setup("");

    store.toggleFilter({ tag: "sale" }, { history: "replace" });

    expect(emitChange).toHaveBeenCalledExactlyOnceWith("?filter.p.tag=sale", "replace");
  });

  it("emits replace when it navigates again to the latest target", () => {
    const { store, reconciler, emitChange, setUrlSearch } = setup("");

    store.toggleFilter({ tag: "A" });
    store.toggleFilter({ tag: "B" });
    store.toggleFilter({ tag: "A" });
    emitChange.mockClear();

    // The URL reaches the target before the loader data, which is still for an intermediate URL.
    setUrlSearch("filter.p.tag=B");
    reconciler.reconcile("filter.p.tag=B", "filter.p.tag=A&filter.p.tag=B");

    expect(emitChange).toHaveBeenCalledExactlyOnceWith("?filter.p.tag=B", "replace");

    reconciler.reconcile("filter.p.tag=B", "filter.p.tag=B");

    expect(store.getState().status).toBe("idle");
  });

  it("emits replace when it navigates again to an empty latest target", () => {
    const { store, reconciler, emitChange, setUrlSearch } = setup("filter.p.tag=A");

    store.toggleFilter({ tag: "B" });
    store.reset();
    emitChange.mockClear();

    // The URL reaches the empty target before the loader data, which is still for an intermediate URL.
    setUrlSearch("");
    reconciler.reconcile("", "filter.p.tag=A&filter.p.tag=B");

    expect(emitChange).toHaveBeenCalledExactlyOnceWith("", "replace");
  });

  it("emits replace when a change returns to the current URL", () => {
    const { store, emitChange } = setup("");

    store.toggleFilter({ tag: "sale" });
    // The URL hasn't changed yet.
    store.toggleFilter({ tag: "sale" });

    expect(emitChange).toHaveBeenLastCalledWith("", "replace");
  });

  it("emits replace when a change returns to the current URL, also with the push option", () => {
    const { store, emitChange } = setup("?filter.p.tag=A");

    store.toggleFilter({ tag: "B" });
    // The URL hasn't changed yet.
    store.toggleFilter({ tag: "B" }, { history: "push" });

    expect(emitChange).toHaveBeenLastCalledWith("?filter.p.tag=A", "replace");
  });

  it("emits the default strategy when a change returns to the filters of a cursor page", () => {
    const { store, emitChange } = setup("?filter.p.tag=A&after=page-1");

    store.toggleFilter({ tag: "B" });
    store.toggleFilter({ tag: "B" }, { history: "push" });

    expect(emitChange).toHaveBeenLastCalledWith("?filter.p.tag=A", "push");
  });

  it("ignores an unknown history value", () => {
    const { store, emitChange } = setup("");

    store.toggleFilter({ tag: "sale" }, { history: "back" } as unknown as { history: "push" });

    expect(emitChange).toHaveBeenCalledExactlyOnceWith("?filter.p.tag=sale", "push");
  });
});

describe("handleBrowseChange settle", () => {
  it("settles when a filter is turned on and off before the URL changes", () => {
    const { store, emitChange } = setup("");

    store.toggleFilter({ available: true });
    expect(store.getState().status).toBe("loading");
    // The router still shows the first URL and its data, so no `reconcile()` call runs.
    store.toggleFilter({ available: true });

    expect(emitChange).toHaveBeenLastCalledWith("", "replace");
    expect(store.getState()).toMatchObject({ status: "idle", filters: [] });
  });

  it("waits for the first page when a filter is turned on and off on a cursor page", () => {
    const { store, reconciler, emitChange, setUrlSearch } = setup("after=page-1");

    store.toggleFilter({ available: true });
    // The router still shows the cursor page and its data, so no `reconcile()` call runs.
    store.toggleFilter({ available: true });

    expect(emitChange).toHaveBeenLastCalledWith("", "replace");
    expect(store.getState()).toMatchObject({ status: "loading", filters: [] });

    setUrlSearch("");
    reconciler.reconcile("", "");

    expect(store.getState()).toMatchObject({ status: "idle", filters: [] });
  });
});

describe("reconcile", () => {
  it("settles after link navigation when the loader data already matches the URL", () => {
    const { store, reconciler, setUrlSearch } = setup("filter.p.tag=sale");
    expect(store.getState()).toMatchObject({ status: "idle", filters: [{ tag: "sale" }] });

    setUrlSearch("");
    reconciler.reconcile("", "");

    expect(store.getState()).toMatchObject({ status: "idle", filters: [] });
  });

  it("ignores intermediate URLs during rapid filter toggling", () => {
    const { store, reconciler, setUrlSearch } = setup("");

    store.toggleFilter({ tag: "A" });
    store.toggleFilter({ tag: "B" });
    store.toggleFilter({ tag: "A" });
    setUrlSearch("filter.p.tag=A&filter.p.tag=B");
    reconciler.reconcile("filter.p.tag=A&filter.p.tag=B", "");

    expect(store.getState()).toMatchObject({ filters: [{ tag: "B" }], status: "loading" });
  });

  it("settles when the final URL arrives after intermediate URLs", () => {
    const { store, reconciler, setUrlSearch } = setup("");

    store.toggleFilter({ tag: "A" });
    store.toggleFilter({ tag: "B" });
    setUrlSearch("filter.p.tag=A");
    reconciler.reconcile("filter.p.tag=A", "");
    expect(store.getState().status).toBe("loading");

    setUrlSearch("filter.p.tag=A&filter.p.tag=B");
    reconciler.reconcile("filter.p.tag=A&filter.p.tag=B", "filter.p.tag=A&filter.p.tag=B");

    expect(store.getState().status).toBe("idle");
  });

  it("follows external navigation during a pending change", () => {
    const { store, reconciler, setUrlSearch } = setup("");

    store.toggleFilter({ tag: "A" });
    setUrlSearch("sort_by=price-ascending");
    reconciler.reconcile("sort_by=price-ascending", "");

    expect(store.getState()).toMatchObject({ filters: [], sortKey: "PRICE" });
  });

  it("clears the pending navigation on settle, so a later navigation to the same URL is external", () => {
    const { store, reconciler, setUrlSearch } = setup("");

    store.toggleFilter({ tag: "A" });
    setUrlSearch("filter.p.tag=A");
    reconciler.reconcile("filter.p.tag=A", "filter.p.tag=A");
    expect(store.getState().status).toBe("idle");

    setUrlSearch("sort_by=best-selling");
    reconciler.reconcile("sort_by=best-selling", "sort_by=best-selling");

    expect(store.getState()).toMatchObject({
      filters: [],
      sortKey: "BEST_SELLING",
      status: "idle",
    });
  });
});

describe("reconcile during rapid changes", () => {
  // Known bug: the early `clearPendingIfSettled()` at the start of `reconcile()` settles the store
  // on the intermediate URL before the re-dispatch to the latest target can run.
  it.fails("navigates again to the latest target when the router settles on an intermediate URL", () => {
    const { store, reconciler, emitChange, setUrlSearch } = setup("");

    store.toggleFilter({ tag: "A" });
    store.toggleFilter({ tag: "B" });
    emitChange.mockClear();

    // The router stops at the first URL, and the loader data matches it.
    setUrlSearch("filter.p.tag=A");
    reconciler.reconcile("filter.p.tag=A", "filter.p.tag=A");

    expect(emitChange).toHaveBeenCalledExactlyOnceWith("?filter.p.tag=A&filter.p.tag=B", "replace");
    expect(store.getState()).toMatchObject({
      filters: [{ tag: "A" }, { tag: "B" }],
      status: "loading",
    });
  });
});

describe("reset", () => {
  it("forgets the last dataSearch, so a change back to the URL waits for the data of the new store", () => {
    const { store, reconciler } = setup("");

    // A new collection page: the reconciler resets before the first `reconcile()` of its data.
    reconciler.reset("");
    store.toggleFilter({ tag: "sale" });
    store.toggleFilter({ tag: "sale" });

    expect(store.getState().status).toBe("loading");
  });
});
