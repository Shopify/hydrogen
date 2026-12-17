// @vitest-environment happy-dom
import { mount } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest";
import { defineComponent, h, nextTick } from "vue";

import type * as PredictiveSearchModule from "../core/predictive-search";
import type { PredictiveSearchState, PredictiveSearchStore } from "../core/predictive-search";
import { createPredictiveSearchStore } from "../core/predictive-search";
import { getEmptyPredictiveSearchResult } from "../core/predictive-search/search";
import { assert } from "../core/test-utils";
import { LocaleProvider } from "./locale";
import {
  PredictiveSearchProvider,
  usePredictiveSearch,
  usePredictiveSearchActions,
  usePredictiveSearchForm,
} from "./predictive-search";

vi.mock("../core/shopify-scripts/standard-events", async () => {
  const { fakeStandardEvents } = await import("../core/collection/__tests__/fake-standard-events");
  return { importStandardEventsFromCDN: () => Promise.resolve(fakeStandardEvents) };
});

vi.mock("../core/predictive-search", async (importOriginal) => {
  const actual = await importOriginal<typeof PredictiveSearchModule>();
  return {
    ...actual,
    createPredictiveSearchStore: vi.fn(),
  };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makePredictiveSearchState(
  overrides: Partial<PredictiveSearchState> = {},
): PredictiveSearchState {
  return {
    term: "",
    status: "idle",
    result: getEmptyPredictiveSearchResult(""),
    error: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Mock store
// ---------------------------------------------------------------------------

type MockPredictiveSearchStore = PredictiveSearchStore & {
  setState(state: PredictiveSearchState): void;
};

let latestStore: MockPredictiveSearchStore;
let subscribeListener: ((state: PredictiveSearchState) => void) | null = null;

function createMockStore(): MockPredictiveSearchStore {
  let state = makePredictiveSearchState();
  const store = {
    connect: vi.fn(),
    getState: vi.fn(() => state),
    subscribe: vi.fn((fn: (state: PredictiveSearchState) => void) => {
      subscribeListener = fn;
      return () => {
        subscribeListener = null;
      };
    }),
    search: vi.fn(() => Promise.resolve()),
    clear: vi.fn(),
    destroy: vi.fn(),
    setState(next: PredictiveSearchState) {
      state = next;
      subscribeListener?.(state);
    },
  } as unknown as MockPredictiveSearchStore;

  latestStore = store;
  return store;
}

beforeEach(() => {
  vi.clearAllMocks();
  subscribeListener = null;
  vi.mocked(createPredictiveSearchStore).mockImplementation(() => createMockStore());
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
  mount(PredictiveSearchProvider, {
    props: { ...providerProps },
    slots: { default: () => h(Consumer) },
  });
  if (captured === undefined) throw new Error("mountWithConsumer: setup was never called");
  return captured;
}

// ---------------------------------------------------------------------------
// PredictiveSearchProvider
// ---------------------------------------------------------------------------

describe("PredictiveSearchProvider inside LocaleProvider", () => {
  const FR_CA = { language: "FR", country: "CA", pathPrefix: "/fr-ca" } as const;

  async function mountSearch(providerProps: Record<string, unknown> = {}) {
    const actual = await vi.importActual<typeof PredictiveSearchModule>(
      "../core/predictive-search",
    );
    vi.mocked(createPredictiveSearchStore).mockImplementation(actual.createPredictiveSearchStore);
    const fetch = vi.fn(async () => Response.json(getEmptyPredictiveSearchResult("snow")));
    const SearchForm = defineComponent({
      setup() {
        const { formProps, register } = usePredictiveSearchForm();
        return () => h("form", formProps(), [h("input", register("query"))]);
      },
    });
    const wrapper = mount(LocaleProvider, {
      props: { locale: FR_CA },
      slots: {
        default: () =>
          h(PredictiveSearchProvider, { fetch, debounceInMs: 0, ...providerProps }, () =>
            h(SearchForm),
          ),
      },
    });
    return { fetch, form: wrapper.get("form"), input: wrapper.get("input") };
  }

  it("searches the endpoint and submits to the search page under the locale path prefix", async () => {
    const { fetch, form, input } = await mountSearch();

    await input.setValue("snow");

    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/fr-ca/api/predictive-search?q=snow", expect.anything()),
    );
    expect(form.attributes("action")).toBe("/fr-ca/search");
  });

  it("puts a custom endpoint and search action under the locale path prefix", async () => {
    const { fetch, form, input } = await mountSearch({
      predictiveSearchEndpoint: "/storefront/suggest",
      searchAction: "/find",
    });

    await input.setValue("snow");

    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/fr-ca/storefront/suggest?q=snow", expect.anything()),
    );
    expect(form.attributes("action")).toBe("/fr-ca/find");
  });

  it("sends a search update and navigates with onNavigate to the search page URL of the trimmed term on submit", async () => {
    const onNavigate = vi.fn();
    const events: Event[] = [];
    const record = (event: Event) => events.push(event);
    document.addEventListener("shopify:search:update", record);
    const SearchForm = defineComponent({
      setup() {
        const { formProps, register } = usePredictiveSearchForm();
        return () =>
          h("form", formProps({ onNavigate }), [
            h("input", { ...register("query"), value: " snow " }),
          ]);
      },
    });
    const wrapper = mount(LocaleProvider, {
      props: { locale: FR_CA },
      slots: { default: () => h(PredictiveSearchProvider, null, () => h(SearchForm)) },
      attachTo: document.body,
    });

    await wrapper.get("form").trigger("submit");

    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/fr-ca/search?q=snow");
    expect(latestStore.search).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({
      target: wrapper.get("form").element,
      search: { query: "snow" },
    });
    document.removeEventListener("shopify:search:update", record);
    window.dispatchEvent(new Event("pagehide"));
    wrapper.unmount();
  });

  it("navigates with onNavigate to the formaction of the clicked submit button with only its field, or to the form action", async () => {
    const onNavigate = vi.fn();
    const events: Event[] = [];
    const submits: SubmitEvent[] = [];
    const record = (event: Event) => events.push(event);
    const recordSubmit = (event: SubmitEvent) => submits.push(event);
    document.addEventListener("shopify:search:update", record);
    document.addEventListener("submit", recordSubmit);
    const SearchForm = defineComponent({
      setup() {
        const { formProps, register } = usePredictiveSearchForm();
        return () =>
          h("form", formProps({ onNavigate }), [
            h("input", { ...register("query"), value: "hat" }),
            h(
              "button",
              {
                name: "sort_by",
                value: "price-ascending",
                formaction: "/fr-ca/search/sale?page=2#results",
              },
              "Cheapest",
            ),
            h("button", { name: "sort_by", value: "relevance" }, "Relevant"),
          ]);
      },
    });
    const wrapper = mount(LocaleProvider, {
      props: { locale: FR_CA },
      slots: { default: () => h(PredictiveSearchProvider, null, () => h(SearchForm)) },
      attachTo: document.body,
    });
    const [cheapest, relevant] = wrapper.findAll("button").map((button) => button.element);
    assert(cheapest && relevant, "Expected two submit buttons");

    cheapest.click();

    expect(submits).toHaveLength(1);
    expect(submits[0]).toMatchObject({ submitter: cheapest, defaultPrevented: true });
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(
      "/fr-ca/search/sale?q=hat&sort_by=price-ascending#results",
    );
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({
      target: wrapper.get("form").element,
      search: { query: "hat", sortKey: "PRICE" },
    });

    relevant.click();

    expect(submits[1]?.defaultPrevented).toBe(true);
    expect(onNavigate).toHaveBeenLastCalledWith("/fr-ca/search?q=hat&sort_by=relevance");
    expect(latestStore.search).not.toHaveBeenCalled();
    document.removeEventListener("shopify:search:update", record);
    document.removeEventListener("submit", recordSubmit);
    window.dispatchEvent(new Event("pagehide"));
    wrapper.unmount();
  });
});

describe("PredictiveSearchProvider", () => {
  it("creates a store with default options", () => {
    const Consumer = defineComponent({
      setup() {
        usePredictiveSearch();
        return () => null;
      },
    });

    mount(PredictiveSearchProvider, {
      slots: { default: () => h(Consumer) },
    });

    expect(createPredictiveSearchStore).toHaveBeenCalledWith(expect.objectContaining({}));
  });

  it("passes config options to the store factory", () => {
    const Consumer = defineComponent({
      setup() {
        usePredictiveSearch();
        return () => null;
      },
    });

    mount(PredictiveSearchProvider, {
      props: { limit: 5, debounceInMs: 200 },
      slots: { default: () => h(Consumer) },
    });

    expect(createPredictiveSearchStore).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 5, debounceInMs: 200 }),
    );
  });

  it("connects the store on mount and destroys it when the provider unmounts", () => {
    const Consumer = defineComponent({
      setup() {
        usePredictiveSearch();
        return () => null;
      },
    });

    const wrapper = mount(PredictiveSearchProvider, {
      slots: { default: () => h(Consumer) },
    });

    expect(latestStore.connect).toHaveBeenCalledTimes(1);
    expect(latestStore.connect).toHaveBeenCalledWith();
    expect(latestStore.destroy).not.toHaveBeenCalled();

    wrapper.unmount();

    expect(latestStore.destroy).toHaveBeenCalledTimes(1);
    expect(latestStore.destroy).toHaveBeenCalledWith();
  });

  it("recreates the store when config props change", async () => {
    const Consumer = defineComponent({
      setup() {
        usePredictiveSearch();
        return () => null;
      },
    });

    const wrapper = mount(PredictiveSearchProvider, {
      props: { limit: 5 },
      slots: { default: () => h(Consumer) },
    });

    const firstStore = latestStore;
    expect(firstStore.destroy).not.toHaveBeenCalled();

    await wrapper.setProps({ limit: 10 });

    expect(latestStore).not.toBe(firstStore);
    expect(firstStore.destroy).toHaveBeenCalledTimes(1);
    expect(latestStore.connect).toHaveBeenCalledTimes(1);
    expect(latestStore.connect).toHaveBeenCalledWith();
  });

  it("does NOT recreate the store when searchAction changes", async () => {
    const Consumer = defineComponent({
      setup() {
        usePredictiveSearch();
        return () => null;
      },
    });

    const wrapper = mount(PredictiveSearchProvider, {
      props: { searchAction: "/search" },
      slots: { default: () => h(Consumer) },
    });

    const firstStore = latestStore;

    await wrapper.setProps({ searchAction: "/new-search" });

    expect(latestStore).toBe(firstStore);
    expect(firstStore.destroy).not.toHaveBeenCalled();
  });

  it("destroys the old store when recreating", async () => {
    const Consumer = defineComponent({
      setup() {
        usePredictiveSearch();
        return () => null;
      },
    });

    const wrapper = mount(PredictiveSearchProvider, {
      props: { limit: 5 },
      slots: { default: () => h(Consumer) },
    });

    const firstStore = latestStore;

    await wrapper.setProps({ limit: 10 });

    expect(firstStore.destroy).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// usePredictiveSearch
// ---------------------------------------------------------------------------

describe("usePredictiveSearch", () => {
  it("returns the full state when called without a selector", () => {
    const state = mountWithConsumer(() => {
      const s = usePredictiveSearch();
      return { exposed: s, render: () => null };
    });

    expect(state.value).toEqual(expect.objectContaining({ term: "", status: "idle", error: null }));
  });

  it("returns a selected slice when given a selector", () => {
    const status = mountWithConsumer(() => {
      const s = usePredictiveSearch((state) => state.status);
      return { exposed: s, render: () => null };
    });

    expect(status.value).toBe("idle");
  });

  it("re-renders when state changes", async () => {
    const renderSpy = vi.fn();
    const Consumer = defineComponent({
      setup() {
        const status = usePredictiveSearch((s) => s.status);
        return () => {
          renderSpy();
          return h("span", { "data-testid": "status" }, status.value);
        };
      },
    });

    const wrapper = mount(PredictiveSearchProvider, {
      slots: { default: () => h(Consumer) },
    });

    expect(wrapper.find('[data-testid="status"]').text()).toBe("idle");

    latestStore.setState(makePredictiveSearchState({ status: "loading" }));
    await nextTick();

    expect(wrapper.find('[data-testid="status"]').text()).toBe("loading");
  });

  it("skips re-render when isEqual returns true", async () => {
    const alwaysEqual = vi.fn(() => true);
    const renderSpy = vi.fn();

    const Consumer = defineComponent({
      setup() {
        const status = usePredictiveSearch((s) => ({ status: s.status }), alwaysEqual);
        return () => {
          renderSpy();
          return h("span", null, status.value.status);
        };
      },
    });

    mount(PredictiveSearchProvider, {
      slots: { default: () => h(Consumer) },
    });

    const initialRenderCount = renderSpy.mock.calls.length;

    latestStore.setState(makePredictiveSearchState({ status: "loading" }));
    await nextTick();

    expect(renderSpy).toHaveBeenCalledTimes(initialRenderCount);
    expect(alwaysEqual).toHaveBeenCalled();
  });

  it("throws when used outside a PredictiveSearchProvider", () => {
    const Consumer = defineComponent({
      setup() {
        usePredictiveSearch();
        return () => null;
      },
    });

    expect(() => mount(Consumer)).toThrow("must be used inside a <PredictiveSearchProvider>");
  });

  it("tracks the new store after provider recreation", async () => {
    vi.mocked(createPredictiveSearchStore).mockImplementation(() => createMockStore());

    const Consumer = defineComponent({
      setup() {
        const term = usePredictiveSearch((s) => s.term);
        return () => h("span", { "data-testid": "term" }, term.value);
      },
    });

    const wrapper = mount(PredictiveSearchProvider, {
      props: { limit: 5 },
      slots: { default: () => h(Consumer) },
    });

    await wrapper.setProps({ limit: 10 });
    await nextTick();

    latestStore.setState(makePredictiveSearchState({ term: "snow" }));
    await nextTick();

    expect(wrapper.find('[data-testid="term"]').text()).toBe("snow");
  });
});

// ---------------------------------------------------------------------------
// usePredictiveSearchActions
// ---------------------------------------------------------------------------

describe("usePredictiveSearchActions", () => {
  it("search delegates to store.search", () => {
    const actions = mountWithConsumer(() => {
      const a = usePredictiveSearchActions();
      return { exposed: a, render: () => null };
    });

    void actions.search("snow");

    expect(latestStore.search).toHaveBeenCalledWith("snow");
  });

  it("clear delegates to store.clear", () => {
    const actions = mountWithConsumer(() => {
      const a = usePredictiveSearchActions();
      return { exposed: a, render: () => null };
    });

    actions.clear();

    expect(latestStore.clear).toHaveBeenCalled();
  });

  it("delegates to the latest store after recreation", async () => {
    const Consumer = defineComponent({
      setup() {
        const actions = usePredictiveSearchActions();
        return () =>
          h("button", {
            onClick: () => void actions.search("board"),
          });
      },
    });

    const wrapper = mount(PredictiveSearchProvider, {
      props: { limit: 5 },
      slots: { default: () => h(Consumer) },
    });

    const firstStore = latestStore;

    await wrapper.setProps({ limit: 10 });
    await nextTick();

    await wrapper.find("button").trigger("click");

    expect(firstStore.search).not.toHaveBeenCalled();
    expect(latestStore.search).toHaveBeenCalledWith("board");
  });

  it("throws when used outside a PredictiveSearchProvider", () => {
    const Consumer = defineComponent({
      setup() {
        usePredictiveSearchActions();
        return () => null;
      },
    });

    expect(() => mount(Consumer)).toThrow("must be used inside a <PredictiveSearchProvider>");
  });
});

// ---------------------------------------------------------------------------
// usePredictiveSearchForm
// ---------------------------------------------------------------------------

describe("usePredictiveSearchForm", () => {
  it("register returns input attributes with onInput that triggers search", () => {
    const { register } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = register("query");

    expect(attrs).toEqual(
      expect.objectContaining({
        name: "q",
        type: "search",
        autoComplete: "off",
      }),
    );
    expect(typeof attrs.onInput).toBe("function");

    const input = document.createElement("input");
    input.value = "snow";
    const event = new Event("input", { bubbles: true });
    Object.defineProperty(event, "target", { value: input });

    (attrs.onInput as (e: Event) => void)(event);

    expect(latestStore.search).toHaveBeenCalledWith("snow");
  });

  it("register calls user onInput callback with term", () => {
    const userOnInput = vi.fn();
    const { register } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = register("query", { onInput: userOnInput });

    const input = document.createElement("input");
    input.value = "board";
    const event = new Event("input", { bubbles: true });
    Object.defineProperty(event, "target", { value: input });

    (attrs.onInput as (e: Event) => void)(event);

    expect(userOnInput).toHaveBeenCalledWith(event, "board");
    expect(latestStore.search).toHaveBeenCalledWith("board");
  });

  it("register respects preventDefault to opt out of search", () => {
    const { register } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = register("query", {
      onInput: (e: Event) => e.preventDefault(),
    });

    const input = document.createElement("input");
    input.value = "snow";
    const event = new Event("input", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: input });

    (attrs.onInput as (e: Event) => void)(event);

    expect(latestStore.search).not.toHaveBeenCalled();
  });

  it("register merges user attributes with core attributes", () => {
    const { register } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = register("query", {
      "aria-label": "Search products",
      placeholder: "Search",
    });

    expect(attrs).toEqual(
      expect.objectContaining({
        name: "q",
        type: "search",
        "aria-label": "Search products",
        placeholder: "Search",
      }),
    );
  });

  it("formProps returns default form attributes", () => {
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = formProps();

    expect(attrs).toEqual(
      expect.objectContaining({
        action: "/search",
        method: "get",
        role: "search",
      }),
    );
  });

  it("formProps uses searchAction for the action attribute", () => {
    const { formProps } = mountWithConsumer(
      () => {
        const f = usePredictiveSearchForm();
        return { exposed: f, render: () => null };
      },
      { searchAction: "/custom-search" },
    );

    const attrs = formProps();

    expect(attrs).toEqual(
      expect.objectContaining({
        action: "/custom-search",
      }),
    );
  });

  it("formProps with preventDefault triggers search on submit", () => {
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = formProps({ preventDefault: true });

    const form = document.createElement("form");
    const input = document.createElement("input");
    input.name = "q";
    input.value = "snow";
    form.appendChild(input);

    const event = new SubmitEvent("submit", { submitter: null });
    Object.defineProperty(event, "target", { value: form });
    Object.defineProperty(event, "currentTarget", { value: form });
    Object.defineProperty(event, "preventDefault", { value: vi.fn() });

    (attrs.onSubmit as (e: Event) => void)(event);

    expect(event.preventDefault).toHaveBeenCalled();
    expect(latestStore.search).toHaveBeenCalledWith("snow");
  });

  it("formProps without preventDefault does not trigger search", () => {
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = formProps();

    const form = document.createElement("form");
    const input = document.createElement("input");
    input.name = "q";
    input.value = "snow";
    form.appendChild(input);

    const event = new SubmitEvent("submit", { submitter: null });
    Object.defineProperty(event, "target", { value: form });
    Object.defineProperty(event, "currentTarget", { value: form });
    Object.defineProperty(event, "preventDefault", { value: vi.fn() });

    (attrs.onSubmit as (e: Event) => void)(event);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(latestStore.search).not.toHaveBeenCalled();
  });

  it("formProps calls user onSubmit callback with term", () => {
    const userOnSubmit = vi.fn();
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = formProps({ onSubmit: userOnSubmit, preventDefault: true });

    const form = document.createElement("form");
    const input = document.createElement("input");
    input.name = "q";
    input.value = "board";
    form.appendChild(input);

    const event = new SubmitEvent("submit", { submitter: null });
    Object.defineProperty(event, "target", { value: form });
    Object.defineProperty(event, "currentTarget", { value: form });
    Object.defineProperty(event, "preventDefault", { value: vi.fn() });

    (attrs.onSubmit as (e: Event) => void)(event);

    expect(userOnSubmit).toHaveBeenCalledWith(event, "board");
  });

  it("formProps respects user preventDefault to skip search", () => {
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = formProps({
      preventDefault: true,
      onSubmit: (e: Event) => e.preventDefault(),
    });

    const form = document.createElement("form");
    const input = document.createElement("input");
    input.name = "q";
    input.value = "snow";
    form.appendChild(input);

    const event = new SubmitEvent("submit", { submitter: null, cancelable: true });
    Object.defineProperty(event, "target", { value: form });
    Object.defineProperty(event, "currentTarget", { value: form });

    (attrs.onSubmit as (e: Event) => void)(event);

    expect(latestStore.search).not.toHaveBeenCalled();
  });

  /** Clicks the submit button of a search form with `onNavigate`, and returns whether the submission stayed native. */
  function submitWithOnNavigate(
    onNavigate: (url: string) => unknown,
    form: Record<string, unknown>,
    button: Record<string, unknown> = {},
  ): boolean {
    const SearchForm = defineComponent({
      setup() {
        const { formProps, register } = usePredictiveSearchForm();
        return () =>
          h("form", formProps({ onNavigate, ...form }), [
            h("input", { ...register("query"), value: "hat" }),
            h("button", button, "Search"),
          ]);
      },
    });
    const wrapper = mount(PredictiveSearchProvider, {
      slots: { default: () => h(SearchForm) },
      attachTo: document.body,
    });
    let native = false;
    const record = (event: Event) => {
      native = !event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener("submit", record);
    wrapper.get("button").element.click();
    document.removeEventListener("submit", record);
    window.dispatchEvent(new Event("pagehide"));
    wrapper.unmount();
    return native;
  }

  it.each([
    ["a POST form", { method: "post" }, {}],
    ["a form with another target", { target: "_blank" }, {}],
    ["a submit button with formmethod POST", {}, { formmethod: "POST" }],
    ["a submit button with another formtarget", {}, { formtarget: "results" }],
  ])("formProps keeps the native submission of %s without onNavigate", (_, form, button) => {
    const onNavigate = vi.fn();

    expect(submitWithOnNavigate(onNavigate, form, button)).toBe(true);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("formProps keeps the native submission of a form that the page's base sends to another target", () => {
    const onNavigate = vi.fn();
    const base = document.createElement("base");
    base.target = "results";
    document.head.append(base);
    onTestFinished(() => base.remove());

    expect(submitWithOnNavigate(onNavigate, {})).toBe(true);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("formProps navigates with onNavigate for a submit button that targets the current tab, with the whole hash of the action", () => {
    const onNavigate = vi.fn();
    const form = { action: "/fr-ca/find?old=1#results#row", target: "results" };

    expect(submitWithOnNavigate(onNavigate, form, { formtarget: "_self" })).toBe(false);
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/fr-ca/find?q=hat#results#row");
  });

  it("formProps handles the submission of a form of another window, such as an iframe", () => {
    const onNavigate = vi.fn();
    const userOnSubmit = vi.fn();
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });
    const prevented: boolean[] = [];
    const submitWith = (attrs: Record<string, unknown>) => {
      const form = document.createElement("form");
      form.innerHTML = '<input name="q" value="snow"><button>Search</button>';
      form.addEventListener("submit", attrs.onSubmit as (e: Event) => void);
      form.addEventListener("submit", (event) => {
        prevented.push(event.defaultPrevented);
        event.preventDefault();
      });
      document.body.append(form);
      form.querySelector("button")?.click();
      form.remove();
    };
    // happy-dom shares its element classes between windows. In a browser, `instanceof` is `false`
    // for an element of an iframe.
    Object.defineProperty(HTMLFormElement, Symbol.hasInstance, {
      value: () => false,
      configurable: true,
    });
    try {
      submitWith(formProps({ onSubmit: userOnSubmit, preventDefault: true }));
      submitWith(formProps({ onNavigate }));
    } finally {
      Reflect.deleteProperty(HTMLFormElement, Symbol.hasInstance);
    }

    expect(userOnSubmit).toHaveBeenCalledWith(expect.anything(), "snow");
    expect(latestStore.search).toHaveBeenCalledExactlyOnceWith("snow");
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/search?q=snow");
    expect(prevented).toStrictEqual([true, true]);
    window.dispatchEvent(new Event("pagehide"));
  });

  it("formProps sends the search update of a form of another window, such as an iframe, from the document of the app", async () => {
    const { loadStandardEvents } = await import("../core/shopify-scripts/load-standard-events");
    // With the module loaded, the event dispatches during the submission.
    await loadStandardEvents();
    const onNavigate = vi.fn();
    const events: Event[] = [];
    const record = (event: Event) => events.push(event);
    document.addEventListener("shopify:search:update", record);
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });
    const form = document.createElement("form");
    form.innerHTML = '<input name="q" value="snow"><button>Search</button>';
    form.addEventListener("submit", formProps({ onNavigate }).onSubmit as (e: Event) => void);
    form.addEventListener("submit", (event) => event.preventDefault());
    document.body.append(form);
    // happy-dom shares its node classes between windows. In a browser, `instanceof Node` is `false`
    // for a node of an iframe.
    Object.defineProperty(Node, Symbol.hasInstance, {
      value(this: typeof Node, value: unknown) {
        return value !== form && Function.prototype[Symbol.hasInstance].call(this, value);
      },
      configurable: true,
    });
    try {
      form.querySelector("button")?.click();
    } finally {
      Reflect.deleteProperty(Node, Symbol.hasInstance);
      form.remove();
    }

    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/search?q=snow");
    expect(events).toHaveLength(1);
    expect(events[0]?.target).toBe(document);
    document.removeEventListener("shopify:search:update", record);
    window.dispatchEvent(new Event("pagehide"));
  });

  it("formProps with onNavigate leaves a submit event whose currentTarget isn't a form alone", () => {
    const onNavigate = vi.fn();
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = formProps({ onNavigate });

    const event = new SubmitEvent("submit", { submitter: null, cancelable: true });
    Object.defineProperty(event, "currentTarget", { value: document.createElement("div") });

    expect(() => (attrs.onSubmit as (e: Event) => void)(event)).not.toThrow();
    expect(event.defaultPrevented).toBe(false);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("formProps without onNavigate leaves a submit event whose currentTarget isn't a form alone", () => {
    const userOnSubmit = vi.fn();
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = formProps({ preventDefault: true, onSubmit: userOnSubmit });

    const event = new SubmitEvent("submit", { submitter: null, cancelable: true });
    Object.defineProperty(event, "currentTarget", { value: document.createElement("div") });

    expect(() => (attrs.onSubmit as (e: Event) => void)(event)).not.toThrow();
    expect(event.defaultPrevented).toBe(false);
    expect(userOnSubmit).not.toHaveBeenCalled();
    expect(latestStore.search).not.toHaveBeenCalled();
  });

  it("formProps with onNavigate does not navigate when an earlier submit handler prevented default", async () => {
    const onNavigate = vi.fn();
    const events: Event[] = [];
    const record = (event: Event) => events.push(event);
    document.addEventListener("shopify:search:update", record);
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = formProps({ onNavigate });

    const form = document.createElement("form");
    const input = document.createElement("input");
    input.name = "q";
    input.value = "hat";
    form.appendChild(input);

    const event = new SubmitEvent("submit", { submitter: null, cancelable: true });
    Object.defineProperty(event, "currentTarget", { value: form });
    event.preventDefault();

    (attrs.onSubmit as (e: Event) => void)(event);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onNavigate).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    document.removeEventListener("shopify:search:update", record);
  });

  it("formProps without onNavigate calls user onSubmit without a search when an earlier submit handler prevented default", () => {
    const userOnSubmit = vi.fn();
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = formProps({ preventDefault: true, onSubmit: userOnSubmit });

    const form = document.createElement("form");
    const input = document.createElement("input");
    input.name = "q";
    input.value = "hat";
    form.appendChild(input);

    const event = new SubmitEvent("submit", { submitter: null, cancelable: true });
    Object.defineProperty(event, "currentTarget", { value: form });
    event.preventDefault();

    (attrs.onSubmit as (e: Event) => void)(event);

    expect(userOnSubmit).toHaveBeenCalledWith(event, "hat");
    expect(latestStore.search).not.toHaveBeenCalled();
  });

  it("formProps merges user attributes", () => {
    const { formProps } = mountWithConsumer(() => {
      const f = usePredictiveSearchForm();
      return { exposed: f, render: () => null };
    });

    const attrs = formProps({ className: "search-form" });

    expect(attrs).toEqual(
      expect.objectContaining({
        action: "/search",
        method: "get",
        role: "search",
        className: "search-form",
      }),
    );
  });

  it("throws when used outside a PredictiveSearchProvider", () => {
    const Consumer = defineComponent({
      setup() {
        usePredictiveSearchForm();
        return () => null;
      },
    });

    expect(() => mount(Consumer)).toThrow("must be used inside a <PredictiveSearchProvider>");
  });
});
