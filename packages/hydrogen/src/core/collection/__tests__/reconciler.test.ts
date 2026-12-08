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
