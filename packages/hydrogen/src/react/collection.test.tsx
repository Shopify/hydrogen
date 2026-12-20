// @vitest-environment happy-dom
import { act, render, renderHook } from "@testing-library/react";
import { createElement, memo, type ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";

import type * as CollectionModule from "../core/collection";
import type { CollectionData, CollectionStore, SearchCollectionData } from "../core/collection";
import { createCollectionController } from "../core/collection";
import type { CollectionState } from "../core/collection/state";
import {
  CollectionProvider,
  useCollection,
  useCollectionActions,
  useCollectionForm,
} from "./collection";

vi.mock("../core/collection", async (importOriginal) => {
  const actual = await importOriginal<typeof CollectionModule>();
  return { ...actual, createCollectionController: vi.fn() };
});

const { createCollectionController: realCreateCollectionController } =
  await vi.importActual<typeof CollectionModule>("../core/collection");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeCollectionState(
  handle: string,
  overrides: Partial<CollectionState> = {},
): CollectionState {
  return {
    handle,
    query: "",
    filters: [],
    sortKey: undefined,
    reverse: false,
    status: "idle",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Mock controller
// ---------------------------------------------------------------------------

type MockCollectionStore = CollectionStore & {
  setState(state: CollectionState): void;
};

type MockController = {
  store: MockCollectionStore;
  update: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

let latestStore: MockCollectionStore;
let latestController: MockController;

const shoesData = { handle: "shoes", dataSearch: "" };

function createMockStore(handle = "shoes"): MockCollectionStore {
  let state = makeCollectionState(handle);
  const listeners = new Set<() => void>();
  const store = {
    getState: vi.fn(() => state),
    subscribe: vi.fn((fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }),
    setFilters: vi.fn(),
    toggleFilter: vi.fn(),
    toggleFilterInput: vi.fn(),
    setSortKey: vi.fn(),
    setSortByValue: vi.fn(),
    reset: vi.fn(),
    handleFormSubmit: vi.fn(),
    setState(next: CollectionState) {
      state = next;
      for (const listener of listeners) listener();
    },
  } as unknown as MockCollectionStore;

  latestStore = store;
  return store;
}

function createMockController(): MockController {
  latestController = { store: createMockStore(), update: vi.fn(), destroy: vi.fn() };
  return latestController;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createCollectionController).mockImplementation(
    () => createMockController() as unknown as ReturnType<typeof createCollectionController>,
  );
});

function wrapper({ children }: { children: ReactNode }) {
  return createElement(CollectionProvider, { data: shoesData }, children);
}

// ---------------------------------------------------------------------------
// CollectionProvider
// ---------------------------------------------------------------------------

describe("CollectionProvider", () => {
  it("creates one controller with the data, the URL search, and a navigate function that calls the latest onChange", () => {
    const first = vi.fn();
    const second = vi.fn();
    let onChange = first;
    const dynamicWrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        CollectionProvider,
        { data: shoesData, urlSearch: "sort_by=price-ascending", onChange },
        children,
      );

    const { rerender } = renderHook(() => useCollection(), { wrapper: dynamicWrapper });
    onChange = second;
    rerender();

    expect(createCollectionController).toHaveBeenCalledOnce();
    const [options] = vi.mocked(createCollectionController).mock.calls[0] ?? [];
    expect(options).toMatchObject({ data: shoesData, urlSearch: "sort_by=price-ascending" });
    options?.navigate("?sort_by=title-ascending", "replace");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledExactlyOnceWith("?sort_by=title-ascending", "replace");
  });

  it("gives the controller the URL search and the data after each render, and keeps it for a new handle", () => {
    let data: CollectionData = shoesData;
    let urlSearch = "";
    const dynamicWrapper = ({ children }: { children: ReactNode }) =>
      createElement(CollectionProvider, { data, urlSearch }, children);

    const { rerender } = renderHook(() => useCollection(), { wrapper: dynamicWrapper });
    data = {
      handle: "hats",
      dataSearch: "filter.p.tag=sale",
      id: "gid://shopify/Collection/2",
      productsCount: 3,
    };
    urlSearch = "filter.p.tag=sale";
    rerender();

    expect(createCollectionController).toHaveBeenCalledOnce();
    expect(latestController.update).toHaveBeenLastCalledWith({ urlSearch, data });
  });

  it("creates a new controller and destroys the old one for a switch between a collection and a search page", () => {
    let data: CollectionData | SearchCollectionData = shoesData;
    const dynamicWrapper = ({ children }: { children: ReactNode }) =>
      createElement(CollectionProvider, { data }, children);

    const { rerender } = renderHook(() => useCollection(), { wrapper: dynamicWrapper });
    const first = latestController;
    data = { dataSearch: "q=hat", totalCount: 4 };
    rerender();

    expect(createCollectionController).toHaveBeenCalledTimes(2);
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(latestController.update).toHaveBeenCalledWith({ urlSearch: "", data });
  });
});

// ---------------------------------------------------------------------------
// CollectionProvider with a real controller
// ---------------------------------------------------------------------------

describe("CollectionProvider navigation", () => {
  beforeEach(() => {
    vi.mocked(createCollectionController).mockImplementation(realCreateCollectionController);
  });

  /** Renders the provider with the mutable URL search and loader data of `page`. */
  function renderPage(page: { urlSearch: string; dataSearch: string }) {
    const onChange = vi.fn();
    const pageWrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        CollectionProvider,
        {
          data: { handle: "shoes", dataSearch: page.dataSearch },
          urlSearch: page.urlSearch,
          onChange,
        },
        children,
      );
    const { result, rerender } = renderHook(
      () => ({ state: useCollection(), actions: useCollectionActions() }),
      { wrapper: pageWrapper },
    );
    return { result, rerender, onChange };
  }

  it("calls onChange with the serialized search string after a browse change", () => {
    const { result, onChange } = renderPage({ urlSearch: "", dataSearch: "" });

    act(() => result.current.actions.toggleFilter({ tag: "sale" }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith("?filter.p.tag=sale", "push");
    expect(result.current.state.status).toBe("loading");
  });

  it("syncs the store from external URL search changes", () => {
    const page = { urlSearch: "", dataSearch: "" };
    const { result, rerender } = renderPage(page);

    page.urlSearch = "sort_by=price-ascending";
    rerender();

    expect(result.current.state).toMatchObject({ sortKey: "PRICE", status: "loading" });
  });

  it("settles when the loader data catches up after the URL", () => {
    const page = { urlSearch: "", dataSearch: "" };
    const { result, rerender } = renderPage(page);

    act(() => result.current.actions.toggleFilter({ tag: "sale" }));
    page.urlSearch = "filter.p.tag=sale";
    rerender();
    expect(result.current.state.status).toBe("loading");

    page.dataSearch = "filter.p.tag=sale";
    rerender();

    expect(result.current.state.status).toBe("idle");
  });

  it("re-renders and keeps the store for a new handle, with the filters and sort from the URL", () => {
    let data: CollectionData = { handle: "shoes", dataSearch: "filter.p.tag=sale" };
    let urlSearch = "filter.p.tag=sale";
    const dynamicWrapper = ({ children }: { children: ReactNode }) =>
      createElement(CollectionProvider, { data, urlSearch }, children);
    const { result, rerender } = renderHook(() => useCollection(), { wrapper: dynamicWrapper });

    data = { handle: "hats", dataSearch: "sort_by=price-descending" };
    urlSearch = "sort_by=price-descending";
    // The render with the new handle still reads the old state. The provider's layout effect then
    // starts the store again for the new handle, and React renders again before paint.
    rerender();

    expect(createCollectionController).toHaveBeenCalledOnce();
    expect(result.current).toMatchObject({
      handle: "hats",
      filters: [],
      sortKey: "PRICE",
      reverse: true,
      status: "idle",
    });
  });

  it("follows a switch to a search page and back with a new controller each time", () => {
    let data: CollectionData | SearchCollectionData = shoesData;
    let urlSearch = "";
    const dynamicWrapper = ({ children }: { children: ReactNode }) =>
      createElement(CollectionProvider, { data, urlSearch }, children);
    const { result, rerender } = renderHook(() => useCollection(), { wrapper: dynamicWrapper });

    data = { dataSearch: "q=hat", totalCount: 4 };
    urlSearch = "q=hat";
    rerender();
    expect(result.current).toMatchObject({ query: "hat", status: "idle" });

    data = shoesData;
    urlSearch = "";
    rerender();

    expect(createCollectionController).toHaveBeenCalledTimes(3);
    expect(result.current).toMatchObject({ handle: "shoes", query: "", status: "idle" });
  });
});

// ---------------------------------------------------------------------------
// useCollection
// ---------------------------------------------------------------------------

describe("useCollection", () => {
  it("returns the full collection state when called without a selector", () => {
    const { result } = renderHook(() => useCollection(), { wrapper });

    expect(result.current).toEqual(
      expect.objectContaining({ handle: "shoes", status: "idle", filters: [] }),
    );
  });

  it("returns a selected slice when given a selector", () => {
    const { result } = renderHook(() => useCollection((s) => s.status), { wrapper });
    expect(result.current).toBe("idle");
  });

  it("re-renders when state changes", () => {
    const { result } = renderHook(() => useCollection((s) => s.status), { wrapper });

    expect(result.current).toBe("idle");

    act(() => {
      latestStore.setState(makeCollectionState("shoes", { status: "loading" }));
    });

    expect(result.current).toBe("loading");
  });

  it("skips re-render when isEqual returns true", () => {
    const alwaysEqual = vi.fn(() => true);

    const { result } = renderHook(() => useCollection((s) => ({ status: s.status }), alwaysEqual), {
      wrapper,
    });

    const firstValue = result.current;

    act(() => {
      latestStore.setState(makeCollectionState("shoes", { status: "loading" }));
    });

    expect(result.current).toBe(firstValue);
    expect(alwaysEqual).toHaveBeenCalled();
  });

  it("doesn't re-render a memoized consumer when the provider re-renders with equal new data", () => {
    let renders = 0;
    const Status = memo(function Status() {
      renders++;
      return createElement(
        "span",
        null,
        useCollection((s) => s.status),
      );
    });
    const page = (data: CollectionData) =>
      createElement(CollectionProvider, { data }, createElement(Status));

    const { rerender } = render(page({ handle: "shoes", dataSearch: "" }));
    rerender(page({ handle: "shoes", dataSearch: "" }));

    expect(renders).toBe(1);
  });

  it("throws when used outside a CollectionProvider", () => {
    expect(() => renderHook(() => useCollection())).toThrow(
      "useCollection must be used inside a <CollectionProvider>",
    );
  });
});

// ---------------------------------------------------------------------------
// useCollectionActions
// ---------------------------------------------------------------------------

describe("useCollectionActions", () => {
  it("setFilters calls store.setFilters", () => {
    const { result } = renderHook(() => useCollectionActions(), { wrapper });

    act(() => {
      result.current.setFilters([{ tag: "men" }]);
    });

    expect(latestStore.setFilters).toHaveBeenCalledWith([{ tag: "men" }]);
  });

  it("setSortKey calls store.setSortKey", () => {
    const { result } = renderHook(() => useCollectionActions(), { wrapper });

    act(() => {
      result.current.setSortKey("PRICE", true);
    });

    expect(latestStore.setSortKey).toHaveBeenCalledWith("PRICE", true);
  });

  it("toggleFilter calls store.toggleFilter", () => {
    const { result } = renderHook(() => useCollectionActions(), { wrapper });

    act(() => {
      result.current.toggleFilter({ tag: "sale" });
    });

    expect(latestStore.toggleFilter).toHaveBeenCalledWith({ tag: "sale" });
  });

  it("toggleFilterInput delegates to store.toggleFilterInput", () => {
    const { result } = renderHook(() => useCollectionActions(), { wrapper });

    act(() => {
      result.current.toggleFilterInput('{"tag":"sale"}');
    });

    expect(latestStore.toggleFilterInput).toHaveBeenCalledWith('{"tag":"sale"}');
  });

  it("setSortByValue delegates to store.setSortByValue", () => {
    const { result } = renderHook(() => useCollectionActions(), { wrapper });

    act(() => {
      result.current.setSortByValue("price-descending");
    });

    expect(latestStore.setSortByValue).toHaveBeenCalledWith("price-descending");
  });

  it("reset calls store.reset", () => {
    const { result } = renderHook(() => useCollectionActions(), { wrapper });

    act(() => {
      result.current.reset();
    });

    expect(latestStore.reset).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// useCollectionForm
// ---------------------------------------------------------------------------

describe("useCollectionForm", () => {
  it("returns a formProps function", () => {
    const { result } = renderHook(() => useCollectionForm(), { wrapper });
    expect(typeof result.current.formProps).toBe("function");
  });

  it("calls handleFormSubmit with the native event on submit", () => {
    const { result } = renderHook(() => useCollectionForm(), { wrapper });
    const props = result.current.formProps();

    const nativeEvent = new Event("submit") as unknown as globalThis.SubmitEvent;
    const syntheticEvent = {
      nativeEvent,
      defaultPrevented: false,
      preventDefault: vi.fn(),
    } as any;

    act(() => {
      (props.onSubmit as Function)(syntheticEvent);
    });

    expect(syntheticEvent.preventDefault).toHaveBeenCalled();
    expect(latestStore.handleFormSubmit).toHaveBeenCalledWith(nativeEvent);
  });

  it("calls beforeSubmit and afterSubmit callbacks", () => {
    const order: string[] = [];
    const beforeSubmit = vi.fn(() => order.push("before"));
    const afterSubmit = vi.fn(() => order.push("after"));

    const { result } = renderHook(() => useCollectionForm(), { wrapper });
    const props = result.current.formProps({ beforeSubmit, afterSubmit });

    const syntheticEvent = {
      nativeEvent: new Event("submit"),
      defaultPrevented: false,
      preventDefault: vi.fn(),
    } as any;

    act(() => {
      (props.onSubmit as Function)(syntheticEvent);
    });

    expect(order).toEqual(["before", "after"]);
  });

  it("does not call handleFormSubmit when defaultPrevented", () => {
    const { result } = renderHook(() => useCollectionForm(), { wrapper });
    const props = result.current.formProps({
      beforeSubmit: (e: any) => {
        e.defaultPrevented = true;
      },
    });

    const syntheticEvent = {
      nativeEvent: new Event("submit"),
      defaultPrevented: false,
      preventDefault: vi.fn(),
    } as any;

    act(() => {
      (props.onSubmit as Function)(syntheticEvent);
    });

    expect(latestStore.handleFormSubmit).not.toHaveBeenCalled();
  });

  it("throws when used outside a CollectionProvider", () => {
    expect(() => renderHook(() => useCollectionForm())).toThrow(
      "must be used inside a <CollectionProvider>",
    );
  });
});
