// @vitest-environment happy-dom
import { mount } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { defineComponent, h, nextTick, ref } from "vue";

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
  const listeners = new Set<(state: CollectionState) => void>();
  const store = {
    getState: vi.fn(() => state),
    subscribe: vi.fn((fn: (state: CollectionState) => void) => {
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
      for (const listener of listeners) listener(state);
    },
  } as unknown as MockCollectionStore;

  latestStore = store;
  return store;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createCollectionController).mockImplementation(() => {
    latestController = { store: createMockStore(), update: vi.fn(), destroy: vi.fn() };
    return latestController as unknown as ReturnType<typeof createCollectionController>;
  });
});

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function mountWithConsumer<T>(
  setupFn: () => { exposed: T; render: () => ReturnType<typeof h> | null },
  providerProps?: Record<string, unknown>,
): T {
  let captured: T | undefined;
  const Consumer = defineComponent({
    setup() {
      const { exposed, render } = setupFn();
      captured = exposed;
      return render;
    },
  });
  mount(CollectionProvider, {
    props: { data: shoesData, ...providerProps },
    slots: { default: () => h(Consumer) },
  });
  if (captured === undefined) throw new Error("mountWithConsumer: setup was never called");
  return captured;
}

// ---------------------------------------------------------------------------
// CollectionProvider
// ---------------------------------------------------------------------------

describe("CollectionProvider", () => {
  it("creates one controller with the data and the URL search, and emits change from navigate", () => {
    const wrapper = mount(CollectionProvider, {
      props: { data: shoesData, urlSearch: "sort_by=price-ascending" },
    });

    expect(createCollectionController).toHaveBeenCalledOnce();
    const [options] = vi.mocked(createCollectionController).mock.calls[0] ?? [];
    expect(options).toMatchObject({ data: shoesData, urlSearch: "sort_by=price-ascending" });
    options?.navigate("?sort_by=title-ascending", "replace");
    expect(wrapper.emitted("change")).toEqual([["?sort_by=title-ascending", "replace"]]);
  });

  it("gives the controller the URL search and the data on mount", () => {
    mount(CollectionProvider, { props: { data: shoesData, urlSearch: "filter.p.tag=sale" } });

    expect(latestController.update).toHaveBeenCalledWith({
      urlSearch: "filter.p.tag=sale",
      data: shoesData,
    });
  });

  it("updates the controller when a value changes, and keeps it for a new handle", async () => {
    const wrapper = mount(CollectionProvider, { props: { data: shoesData } });
    latestController.update.mockClear();
    const data: CollectionData = {
      handle: "hats",
      dataSearch: "filter.p.tag=sale",
      id: "gid://shopify/Collection/2",
      productsCount: 3,
    };

    await wrapper.setProps({ data, urlSearch: "filter.p.tag=sale" });

    expect(createCollectionController).toHaveBeenCalledOnce();
    expect(latestController.update).toHaveBeenCalledExactlyOnceWith({
      urlSearch: "filter.p.tag=sale",
      data,
    });
  });

  it("doesn't update the controller for a new data object with the same values", async () => {
    const wrapper = mount(CollectionProvider, { props: { data: shoesData } });
    latestController.update.mockClear();

    await wrapper.setProps({ data: { ...shoesData } });

    expect(latestController.update).not.toHaveBeenCalled();
  });

  it("updates the controller when the products count changes", async () => {
    const data = { ...shoesData, id: "gid://shopify/Collection/1", productsCount: 8 };
    const wrapper = mount(CollectionProvider, { props: { data } });
    latestController.update.mockClear();

    await wrapper.setProps({ data: { ...data, productsCount: 16 } });

    expect(latestController.update).toHaveBeenCalledOnce();
  });

  it("creates a new controller and destroys the old one for a switch between a collection and a search page", async () => {
    const wrapper = mount(CollectionProvider, { props: { data: shoesData } });
    const first = latestController;
    const data: SearchCollectionData = { dataSearch: "q=hat", totalCount: 4 };

    await wrapper.setProps({ data });

    expect(createCollectionController).toHaveBeenCalledTimes(2);
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(latestController.update).toHaveBeenCalledWith({ urlSearch: "", data });
  });

  it("keeps injected composables on the new store after a switch to a search page", async () => {
    const Consumer = defineComponent(() => {
      const query = useCollection((state) => state.query);
      return () => h("span", { "data-testid": "query" }, query.value);
    });
    const wrapper = mount(CollectionProvider, {
      props: { data: shoesData },
      slots: { default: () => h(Consumer) },
    });

    await wrapper.setProps({ data: { dataSearch: "q=hat", totalCount: 4 } });
    latestStore.setState(makeCollectionState("search", { query: "hat" }));
    await nextTick();

    expect(wrapper.find('[data-testid="query"]').text()).toBe("hat");
  });

  it("doesn't update the controller on the server", async () => {
    const { renderToString } = await import("vue/server-renderer");

    await renderToString(h(CollectionProvider, { data: shoesData }));

    expect(latestController.update).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// CollectionProvider with a real controller
// ---------------------------------------------------------------------------

describe("CollectionProvider navigation", () => {
  beforeEach(() => {
    vi.mocked(createCollectionController).mockImplementation(realCreateCollectionController);
  });

  /** Mounts the provider with a consumer that exposes the state and the actions. */
  function mountPage(urlSearch: string, dataSearch: string, handle = "shoes") {
    let exposed:
      | {
          state: Readonly<{ value: CollectionState }>;
          actions: ReturnType<typeof useCollectionActions>;
        }
      | undefined;
    const Consumer = defineComponent(() => {
      exposed = { state: useCollection(), actions: useCollectionActions() };
      return () => null;
    });
    const wrapper = mount(CollectionProvider, {
      props: { data: { handle, dataSearch }, urlSearch },
      slots: { default: () => h(Consumer) },
    });
    if (!exposed) throw new Error("expected the consumer to mount");
    const page = exposed;
    const go = (nextUrlSearch: string, nextDataSearch: string, nextHandle = handle) =>
      wrapper.setProps({
        urlSearch: nextUrlSearch,
        data: { handle: nextHandle, dataSearch: nextDataSearch },
      });
    return { wrapper, state: () => page.state.value, actions: page.actions, go };
  }

  it("emits change with the serialized search string after a browse change", () => {
    const { wrapper, actions, state } = mountPage("", "");

    actions.toggleFilter({ tag: "sale" });

    expect(wrapper.emitted("change")).toEqual([["?filter.p.tag=sale", "push"]]);
    expect(state().status).toBe("loading");
  });

  it("emits change with the history option of the action", () => {
    const { wrapper, actions } = mountPage("filter.p.tag=men", "filter.p.tag=men");

    actions.toggleFilter({ tag: "sale" }, { history: "push" });

    expect(wrapper.emitted("change")).toEqual([["?filter.p.tag=men&filter.p.tag=sale", "push"]]);
  });

  it("emits change with the history option of the action after the handle changes", async () => {
    const { wrapper, actions, go } = mountPage("filter.p.tag=sale", "filter.p.tag=sale");

    await go("filter.p.tag=sale", "filter.p.tag=sale", "hats");
    actions.reset({ history: "push" });

    expect(wrapper.emitted("change")).toEqual([["", "push"]]);
  });

  it("syncs the store from external URL search changes", async () => {
    const { state, go } = mountPage("", "");

    await go("sort_by=price-ascending", "");

    expect(state()).toMatchObject({ sortKey: "PRICE", status: "loading" });
  });

  it("settles when the URL search and the data search match", async () => {
    const { state, actions, go } = mountPage("", "");

    actions.toggleFilter({ tag: "sale" });
    await go("filter.p.tag=sale", "");
    expect(state().status).toBe("loading");
    await go("filter.p.tag=sale", "filter.p.tag=sale");

    expect(state().status).toBe("idle");
  });

  it("keeps the store for a new handle and reads the filters and sort from the URL", async () => {
    const { state, go } = mountPage("filter.p.tag=sale", "filter.p.tag=sale");

    await go("sort_by=price-descending", "sort_by=price-descending", "hats");

    expect(createCollectionController).toHaveBeenCalledOnce();
    expect(state()).toMatchObject({
      handle: "hats",
      filters: [],
      sortKey: "PRICE",
      reverse: true,
      status: "idle",
    });
  });

  it("follows a switch to a search page and back with a new controller each time", async () => {
    const errorHandler = vi.fn();
    const Consumer = defineComponent(() => {
      const state = useCollection();
      return () => h("span", { "data-testid": "state" }, JSON.stringify(state.value));
    });
    const wrapper = mount(CollectionProvider, {
      props: { data: shoesData, urlSearch: "" },
      slots: { default: () => h(Consumer) },
      global: { config: { errorHandler } },
    });
    const state = () => JSON.parse(wrapper.find('[data-testid="state"]').text()) as CollectionState;

    await wrapper.setProps({ urlSearch: "q=hat", data: { dataSearch: "q=hat", totalCount: 4 } });
    expect(state()).toMatchObject({ query: "hat", status: "idle" });
    await wrapper.setProps({ urlSearch: "", data: shoesData });

    expect(errorHandler).not.toHaveBeenCalled();
    expect(createCollectionController).toHaveBeenCalledTimes(3);
    expect(state()).toMatchObject({ handle: "shoes", query: "", status: "idle" });
  });

  it("doesn't settle in the same step when the change handler moves the URL right away", async () => {
    // Like the Nuxt example: the change handler sets the URL search right away, and the loader data
    // arrives later.
    const urlSearch = ref("");
    const dataSearch = ref("");
    let page:
      | { status: Readonly<{ value: string }>; actions: ReturnType<typeof useCollectionActions> }
      | undefined;
    const Consumer = defineComponent(() => {
      page = { status: useCollection((state) => state.status), actions: useCollectionActions() };
      return () => null;
    });
    mount(
      defineComponent(
        () => () =>
          h(
            CollectionProvider,
            {
              data: { handle: "shirts", dataSearch: dataSearch.value },
              urlSearch: urlSearch.value,
              onChange: (search: string) => (urlSearch.value = search.replace(/^\?/, "")),
            },
            () => h(Consumer),
          ),
      ),
    );
    if (!page) throw new Error("expected the consumer to mount");

    page.actions.setSortKey("PRICE");
    await nextTick();
    expect(page.status.value).toBe("loading");

    dataSearch.value = "sort_by=price-ascending";
    await nextTick();
    expect(page.status.value).toBe("idle");
  });
});

// ---------------------------------------------------------------------------
// useCollection
// ---------------------------------------------------------------------------

describe("useCollection", () => {
  it("returns the full collection state when called without a selector", () => {
    const state = mountWithConsumer(() => {
      const s = useCollection();
      return { exposed: s, render: () => null };
    });

    expect(state.value).toEqual(
      expect.objectContaining({ handle: "shoes", status: "idle", filters: [] }),
    );
  });

  it("returns a selected slice when given a selector", () => {
    const status = mountWithConsumer(() => {
      const s = useCollection((state) => state.status);
      return { exposed: s, render: () => null };
    });

    expect(status.value).toBe("idle");
  });

  it("re-renders when state changes", async () => {
    const renderSpy = vi.fn();
    const Consumer = defineComponent({
      setup() {
        const status = useCollection((s) => s.status);
        return () => {
          renderSpy();
          return h("span", { "data-testid": "status" }, status.value);
        };
      },
    });

    const wrapper = mount(CollectionProvider, {
      props: { data: shoesData },
      slots: { default: () => h(Consumer) },
    });

    expect(wrapper.find('[data-testid="status"]').text()).toBe("idle");

    latestStore.setState(makeCollectionState("shoes", { status: "loading" }));
    await nextTick();

    expect(wrapper.find('[data-testid="status"]').text()).toBe("loading");
  });

  it("skips re-render when isEqual returns true", async () => {
    const alwaysEqual = vi.fn(() => true);
    const renderSpy = vi.fn();

    const Consumer = defineComponent({
      setup() {
        const status = useCollection((s) => ({ status: s.status }), alwaysEqual);
        return () => {
          renderSpy();
          return h("span", null, status.value.status);
        };
      },
    });

    mount(CollectionProvider, {
      props: { data: shoesData },
      slots: { default: () => h(Consumer) },
    });

    const initialRenderCount = renderSpy.mock.calls.length;

    latestStore.setState(makeCollectionState("shoes", { status: "loading" }));
    await nextTick();

    expect(renderSpy).toHaveBeenCalledTimes(initialRenderCount);
    expect(alwaysEqual).toHaveBeenCalled();
  });

  it("throws when used outside a CollectionProvider", () => {
    const Consumer = defineComponent({
      setup() {
        useCollection();
        return () => null;
      },
    });

    expect(() => mount(Consumer)).toThrow("must be used inside a <CollectionProvider>");
  });
});

// ---------------------------------------------------------------------------
// useCollectionActions
// ---------------------------------------------------------------------------

describe("useCollectionActions", () => {
  it("setFilters calls store.setFilters", () => {
    const actions = mountWithConsumer(() => {
      const a = useCollectionActions();
      return { exposed: a, render: () => null };
    });

    actions.setFilters([{ tag: "men" }]);

    expect(latestStore.setFilters).toHaveBeenCalledWith([{ tag: "men" }]);
  });

  it("setSortKey calls store.setSortKey", () => {
    const actions = mountWithConsumer(() => {
      const a = useCollectionActions();
      return { exposed: a, render: () => null };
    });

    actions.setSortKey("PRICE", true);

    expect(latestStore.setSortKey).toHaveBeenCalledWith("PRICE", true);
  });

  it("toggleFilter calls store.toggleFilter", () => {
    const actions = mountWithConsumer(() => {
      const a = useCollectionActions();
      return { exposed: a, render: () => null };
    });

    actions.toggleFilter({ tag: "sale" });

    expect(latestStore.toggleFilter).toHaveBeenCalledWith({ tag: "sale" });
  });

  it("toggleFilterInput delegates to store.toggleFilterInput", () => {
    const actions = mountWithConsumer(() => {
      const a = useCollectionActions();
      return { exposed: a, render: () => null };
    });

    actions.toggleFilterInput('{"tag":"sale"}');

    expect(latestStore.toggleFilterInput).toHaveBeenCalledWith('{"tag":"sale"}');
  });

  it("setSortByValue delegates to store.setSortByValue", () => {
    const actions = mountWithConsumer(() => {
      const a = useCollectionActions();
      return { exposed: a, render: () => null };
    });

    actions.setSortByValue("price-descending");

    expect(latestStore.setSortByValue).toHaveBeenCalledWith("price-descending");
  });

  it("reset calls store.reset", () => {
    const actions = mountWithConsumer(() => {
      const a = useCollectionActions();
      return { exposed: a, render: () => null };
    });

    actions.reset();

    expect(latestStore.reset).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// useCollectionForm
// ---------------------------------------------------------------------------

describe("useCollectionForm", () => {
  it("returns a formProps function", () => {
    const { formProps } = mountWithConsumer(() => {
      const f = useCollectionForm();
      return { exposed: f, render: () => null };
    });

    expect(typeof formProps).toBe("function");
  });

  it("calls handleFormSubmit with the native event on submit", () => {
    const { formProps } = mountWithConsumer(() => {
      const f = useCollectionForm();
      return { exposed: f, render: () => null };
    });

    const props = formProps();
    const form = document.createElement("form");
    const nativeEvent = new SubmitEvent("submit", { submitter: null });
    Object.defineProperty(nativeEvent, "target", { value: form });
    Object.defineProperty(nativeEvent, "preventDefault", { value: vi.fn() });

    (props.onSubmit as (e: Event) => void)(nativeEvent);

    expect(nativeEvent.preventDefault).toHaveBeenCalled();
    expect(latestStore.handleFormSubmit).toHaveBeenCalledWith(nativeEvent);
  });

  it("calls beforeSubmit and afterSubmit callbacks", () => {
    const order: string[] = [];
    const beforeSubmit = vi.fn(() => order.push("before"));
    const afterSubmit = vi.fn(() => order.push("after"));

    const { formProps } = mountWithConsumer(() => {
      const f = useCollectionForm();
      return { exposed: f, render: () => null };
    });

    const props = formProps({ beforeSubmit, afterSubmit });
    const form = document.createElement("form");
    const nativeEvent = new SubmitEvent("submit", { submitter: null });
    Object.defineProperty(nativeEvent, "target", { value: form });
    Object.defineProperty(nativeEvent, "preventDefault", { value: vi.fn() });

    (props.onSubmit as (e: Event) => void)(nativeEvent);

    expect(order).toEqual(["before", "after"]);
  });

  it("does not call handleFormSubmit when defaultPrevented", () => {
    const { formProps } = mountWithConsumer(() => {
      const f = useCollectionForm();
      return { exposed: f, render: () => null };
    });

    const props = formProps({
      beforeSubmit: (e: Event) => e.preventDefault(),
    });

    const form = document.createElement("form");
    const nativeEvent = new SubmitEvent("submit", { submitter: null, cancelable: true });
    Object.defineProperty(nativeEvent, "target", { value: form });

    (props.onSubmit as (e: Event) => void)(nativeEvent);

    expect(latestStore.handleFormSubmit).not.toHaveBeenCalled();
  });

  it("throws when used outside a CollectionProvider", () => {
    const Consumer = defineComponent({
      setup() {
        useCollectionForm();
        return () => null;
      },
    });

    expect(() => mount(Consumer)).toThrow("must be used inside a <CollectionProvider>");
  });
});
