// @vitest-environment happy-dom
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import {
  createElement,
  startTransition,
  StrictMode,
  Suspense,
  useEffect,
  useLayoutEffect,
  useState,
  type ButtonHTMLAttributes,
  type FormHTMLAttributes,
  type ReactNode,
} from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type * as PredictiveSearchModule from "../core/predictive-search";
import {
  createPredictiveSearchStore,
  type PredictiveSearchState,
  type PredictiveSearchStore,
} from "../core/predictive-search";
import { getEmptyPredictiveSearchResult } from "../core/predictive-search/search";
import { assert } from "../core/test-utils";
import { LocaleProvider } from "./locale";
import {
  PredictiveSearchProvider,
  usePredictiveSearch,
  usePredictiveSearchActions,
  usePredictiveSearchForm,
  type PredictiveSearchActions,
} from "./predictive-search";

vi.mock("../core/predictive-search", async (importOriginal) => {
  const actual = await importOriginal<typeof PredictiveSearchModule>();
  return {
    ...actual,
    createPredictiveSearchStore: vi.fn(),
  };
});

vi.mock("../core/shopify-scripts/standard-events", async () => {
  const { fakeStandardEvents } = await import("../core/collection/__tests__/fake-standard-events");
  return { importStandardEventsFromCDN: () => Promise.resolve(fakeStandardEvents) };
});

type MockPredictiveSearchStore = PredictiveSearchStore & {
  setState(state: PredictiveSearchState): void;
};

const IMMEDIATE_DEBOUNCE_IN_MS = 0;

let latestStore: MockPredictiveSearchStore;
let subscribeListener: (() => void) | null = null;

function makeState(overrides: Partial<PredictiveSearchState> = {}): PredictiveSearchState {
  return {
    term: "",
    status: "idle",
    result: getEmptyPredictiveSearchResult(""),
    error: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { "content-type": "application/json", ...init?.headers },
  });
}

function createMockStore(): MockPredictiveSearchStore {
  let state = makeState();
  const store = {
    connect: vi.fn(),
    getState: vi.fn(() => state),
    subscribe: vi.fn((fn: () => void) => {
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
      subscribeListener?.();
    },
  } as MockPredictiveSearchStore;

  latestStore = store;
  return store;
}

async function setupActualStore() {
  const actual = await vi.importActual<typeof PredictiveSearchModule>("../core/predictive-search");
  vi.mocked(createPredictiveSearchStore).mockImplementation(actual.createPredictiveSearchStore);
  return { fetch: vi.fn(async () => jsonResponse(getEmptyPredictiveSearchResult("snow"))) };
}

beforeEach(() => {
  vi.clearAllMocks();
  subscribeListener = null;
  vi.mocked(createPredictiveSearchStore).mockImplementation(() => createMockStore());
});

function wrapper({ children }: { children: ReactNode }) {
  return createElement(PredictiveSearchProvider, null, children);
}

describe("PredictiveSearchProvider", () => {
  it("creates a predictive search store with options", () => {
    const fetch = vi.fn();

    render(
      createElement(
        PredictiveSearchProvider,
        {
          predictiveSearchEndpoint: "/custom-search",
          debounceInMs: 25,
          minTermLength: 2,
          limit: 4,
          types: ["PRODUCT", "QUERY"],
          fetch,
        },
        null,
      ),
    );

    expect(createPredictiveSearchStore).toHaveBeenCalledWith({
      predictiveSearchEndpoint: "/custom-search",
      debounceInMs: 25,
      minTermLength: 2,
      limit: 4,
      types: ["PRODUCT", "QUERY"],
      fetch,
    });
  });

  it("does not recreate the store on rerender with the same config key", () => {
    const { rerender } = render(
      createElement(PredictiveSearchProvider, { types: ["PRODUCT", "QUERY"] }, null),
    );

    rerender(createElement(PredictiveSearchProvider, { types: ["PRODUCT", "QUERY"] }, null));

    expect(createPredictiveSearchStore).toHaveBeenCalledTimes(1);
  });

  it("connects the store on mount and destroys it when the provider unmounts", () => {
    const { unmount } = render(createElement(PredictiveSearchProvider, null, null));
    const store = latestStore;

    expect(store.connect).toHaveBeenCalledWith();

    unmount();

    expect(store.destroy).toHaveBeenCalledWith();

    const [connectOrder] = vi.mocked(store.connect).mock.invocationCallOrder;
    const [destroyOrder] = vi.mocked(store.destroy).mock.invocationCallOrder;
    assert(connectOrder, "Expected provider to connect the predictive search store");
    assert(destroyOrder, "Expected provider to destroy the predictive search store");
    expect(connectOrder).toBeLessThan(destroyOrder);
  });

  it("keeps searches working after StrictMode effect replay", async () => {
    const { fetch } = await setupActualStore();

    function SearchButton() {
      const { search } = usePredictiveSearchActions();
      return createElement("button", { onClick: () => void search("snow") }, "Search");
    }

    render(
      createElement(
        StrictMode,
        null,
        createElement(
          PredictiveSearchProvider,
          { fetch, debounceInMs: IMMEDIATE_DEBOUNCE_IN_MS },
          createElement(SearchButton),
        ),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledWith(
      "/api/predictive-search?q=snow",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("destroys the old store when the predictive search endpoint changes", () => {
    const { rerender } = render(
      createElement(PredictiveSearchProvider, { predictiveSearchEndpoint: "/first" }, null),
    );
    const firstStore = latestStore;

    rerender(
      createElement(PredictiveSearchProvider, { predictiveSearchEndpoint: "/second" }, null),
    );

    expect(firstStore.destroy).toHaveBeenCalledWith();
    expect(latestStore).not.toBe(firstStore);
  });

  it("does not recreate the store when only the search action changes", () => {
    const { rerender } = render(
      createElement(PredictiveSearchProvider, { searchAction: "/search" }, null),
    );

    rerender(createElement(PredictiveSearchProvider, { searchAction: "/find" }, null));

    expect(createPredictiveSearchStore).toHaveBeenCalledTimes(1);
  });
});

describe("PredictiveSearchProvider inside LocaleProvider", () => {
  const FR_CA = { language: "FR", country: "CA", pathPrefix: "/fr-ca" } as const;

  function SearchForm() {
    const { formProps, register } = usePredictiveSearchForm();
    return createElement("form", formProps(), createElement("input", register("query")));
  }

  function renderSearch(props: Parameters<typeof PredictiveSearchProvider>[0] = {}) {
    render(
      createElement(
        LocaleProvider,
        { locale: FR_CA },
        createElement(PredictiveSearchProvider, props, createElement(SearchForm)),
      ),
    );
    return { form: screen.getByRole("search"), input: screen.getByRole("searchbox") };
  }

  it("searches the endpoint and submits to the search page under the locale path prefix", async () => {
    const { fetch } = await setupActualStore();

    const { form, input } = renderSearch({ fetch, debounceInMs: IMMEDIATE_DEBOUNCE_IN_MS });
    fireEvent.change(input, { target: { value: "snow" } });

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/fr-ca/api/predictive-search?q=snow", expect.anything()),
    );
    expect(form.getAttribute("action")).toBe("/fr-ca/search");
  });

  it("puts a custom endpoint and search action under the locale path prefix", async () => {
    const { fetch } = await setupActualStore();

    const { form, input } = renderSearch({
      fetch,
      debounceInMs: IMMEDIATE_DEBOUNCE_IN_MS,
      predictiveSearchEndpoint: "/storefront/suggest",
      searchAction: "/find",
    });
    fireEvent.change(input, { target: { value: "snow" } });

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/fr-ca/storefront/suggest?q=snow", expect.anything()),
    );
    expect(form.getAttribute("action")).toBe("/fr-ca/find");
  });
});

describe("usePredictiveSearch", () => {
  it("returns state and updates subscribers", () => {
    const { result } = renderHook(() => usePredictiveSearch(), { wrapper });

    act(() => {
      latestStore.setState(
        makeState({
          term: "snow",
          status: "success",
          result: getEmptyPredictiveSearchResult("snow"),
        }),
      );
    });

    expect(result.current.term).toBe("snow");
    expect(result.current.status).toBe("success");
  });

  it("supports selected state", () => {
    const { result } = renderHook(() => usePredictiveSearch((state) => state.status), {
      wrapper,
    });

    act(() => {
      latestStore.setState(makeState({ status: "loading" }));
    });

    expect(result.current).toBe("loading");
  });

  it("throws outside a provider", () => {
    expect(() => renderHook(() => usePredictiveSearch())).toThrow(
      "usePredictiveSearch must be used inside a <PredictiveSearchProvider>.",
    );
  });
});

describe("usePredictiveSearchActions", () => {
  it("returns stable search and clear actions", () => {
    const { result, rerender } = renderHook(() => usePredictiveSearchActions(), { wrapper });
    const firstActions = result.current;

    rerender();

    expect(result.current).toBe(firstActions);
  });

  it("calls the underlying store actions", () => {
    const { result } = renderHook(() => usePredictiveSearchActions(), { wrapper });

    void result.current.search("snow");
    result.current.clear();

    expect(latestStore.search).toHaveBeenCalledWith("snow");
    expect(latestStore.clear).toHaveBeenCalledWith();
  });

  it("keeps actions stable and working after the provider recreates its store", async () => {
    const { fetch } = await setupActualStore();

    let predictiveSearchEndpoint = "/first";
    const { result, rerender } = renderHook(
      () => ({ actions: usePredictiveSearchActions(), state: usePredictiveSearch() }),
      {
        wrapper: ({ children }) =>
          createElement(
            PredictiveSearchProvider,
            { fetch, debounceInMs: IMMEDIATE_DEBOUNCE_IN_MS, predictiveSearchEndpoint },
            children,
          ),
      },
    );
    const initialActions = result.current.actions;

    predictiveSearchEndpoint = "/second";
    rerender();
    await act(async () => {
      await initialActions.search("snow");
    });

    expect(fetch).toHaveBeenCalledWith(
      "/second?q=snow",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(result.current.state.status).toBe("success");

    act(() => initialActions.clear());

    expect(result.current.state).toMatchObject({ status: "idle", term: "" });
    expect(result.current.actions).toBe(initialActions);
  });

  it.each([
    ["useEffect", useEffect],
    ["useLayoutEffect", useLayoutEffect],
  ])(
    "lets a child %s search the new store in the commit that recreates it",
    async (_hookName, useChildEffect) => {
      const { fetch } = await setupActualStore();

      function SearchOnEndpointChange({ endpoint }: { endpoint: string }) {
        const { search } = usePredictiveSearchActions();
        useChildEffect(() => {
          void search("snow");
        }, [endpoint, search]);
        return null;
      }

      function App({ endpoint }: { endpoint: string }) {
        return createElement(
          PredictiveSearchProvider,
          { fetch, debounceInMs: IMMEDIATE_DEBOUNCE_IN_MS, predictiveSearchEndpoint: endpoint },
          createElement(SearchOnEndpointChange, { endpoint }),
        );
      }

      const { rerender } = render(createElement(App, { endpoint: "/first" }));
      await act(async () => {
        rerender(createElement(App, { endpoint: "/second" }));
      });

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenLastCalledWith(
        "/second?q=snow",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    },
  );

  it("keeps actions on the committed store while a store-recreating transition is suspended", async () => {
    const { fetch } = await setupActualStore();
    const neverResolves = new Promise<never>(() => {});
    let shouldSuspend = false;
    let setEndpoint: ((endpoint: string) => void) | undefined;
    let committedActions: PredictiveSearchActions | undefined;

    function SearchStatus() {
      const actions = usePredictiveSearchActions();
      const status = usePredictiveSearch((state) => state.status);
      useLayoutEffect(() => {
        committedActions = actions;
      });
      return createElement("output", null, status);
    }

    function RouteContent() {
      if (shouldSuspend) throw neverResolves;
      return null;
    }

    function App() {
      const [predictiveSearchEndpoint, setPredictiveSearchEndpoint] = useState("/first");
      setEndpoint = setPredictiveSearchEndpoint;
      return createElement(
        Suspense,
        { fallback: null },
        createElement(
          PredictiveSearchProvider,
          { fetch, debounceInMs: IMMEDIATE_DEBOUNCE_IN_MS, predictiveSearchEndpoint },
          createElement(SearchStatus),
          createElement(RouteContent),
        ),
      );
    }

    render(createElement(App));
    assert(setEndpoint, "Expected App to expose its endpoint setter");
    const changeEndpoint = setEndpoint;
    shouldSuspend = true;
    await act(async () => {
      startTransition(() => changeEndpoint("/second"));
    });

    assert(committedActions, "Expected the search status to commit its actions");
    const { search } = committedActions;
    await act(async () => {
      await search("snow");
    });

    expect(fetch).toHaveBeenCalledWith(
      "/first?q=snow",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(screen.getByRole("status").textContent).toBe("success");
  });
});

describe("usePredictiveSearchForm", () => {
  it("returns query register props that search on change", () => {
    function SearchInput() {
      const { register } = usePredictiveSearchForm();
      return createElement("input", {
        ...register("query", {
          "aria-label": "Search",
          onChange: vi.fn(),
        }),
      });
    }

    render(createElement(PredictiveSearchProvider, null, createElement(SearchInput)));

    const input = screen.getByLabelText("Search");
    fireEvent.change(input, { target: { value: "snow" } });

    expect(input.getAttribute("name")).toBe("q");
    expect(input.getAttribute("type")).toBe("search");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(latestStore.search).toHaveBeenCalledWith("snow");
  });

  it("keeps captured register and form handlers working after the provider recreates its store", () => {
    let predictiveSearchEndpoint = "/first";
    const { result, rerender } = renderHook(() => usePredictiveSearchForm(), {
      wrapper: ({ children }) =>
        createElement(PredictiveSearchProvider, { predictiveSearchEndpoint }, children),
    });
    const firstStore = latestStore;
    const { onChange } = result.current.register("query");
    const { onSubmit } = result.current.formProps({ preventDefault: true });
    assert(onChange, "Expected register to return an onChange handler");
    assert(onSubmit, "Expected formProps to return an onSubmit handler");

    predictiveSearchEndpoint = "/second";
    rerender();
    expect(latestStore).not.toBe(firstStore);

    render(
      createElement(
        "form",
        { onSubmit },
        createElement("input", { name: "q", "aria-label": "Search", onChange }),
      ),
    );
    const input = screen.getByLabelText("Search");
    fireEvent.change(input, { target: { value: "snow" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    expect(firstStore.search).not.toHaveBeenCalled();
    expect(latestStore.search).toHaveBeenNthCalledWith(1, "snow");
    expect(latestStore.search).toHaveBeenNthCalledWith(2, "snow");
  });

  it("lets input change handlers opt out by preventing default", () => {
    function SearchInput() {
      const { register } = usePredictiveSearchForm();
      return createElement("input", {
        ...register("query", {
          "aria-label": "Search",
          onChange: (event) => event.preventDefault(),
        }),
      });
    }

    render(createElement(PredictiveSearchProvider, null, createElement(SearchInput)));

    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "snow" } });

    expect(latestStore.search).not.toHaveBeenCalled();
  });

  it("returns form props that search the query input on submit", () => {
    const onSubmit = vi.fn();

    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps({ action: "/search", method: "get", preventDefault: true, onSubmit }),
        createElement("input", { ...register("query"), defaultValue: "bindings" }),
      );
    }

    render(createElement(PredictiveSearchProvider, null, createElement(SearchForm)));

    const form = screen.getByRole("searchbox").closest("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form as HTMLFormElement);

    expect(latestStore.search).toHaveBeenCalledWith("bindings");
    expect(onSubmit).toHaveBeenCalledWith(expect.any(Object), "bindings");
  });

  it("returns default search form attributes", () => {
    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps(),
        createElement("input", { ...register("query"), "aria-label": "Search" }),
      );
    }

    render(createElement(PredictiveSearchProvider, null, createElement(SearchForm)));

    const form = screen.getByRole("search").closest("form") as HTMLFormElement;
    expect(form.getAttribute("action")).toBe("/search");
    expect(form.getAttribute("method")).toBe("get");
    expect(form.getAttribute("role")).toBe("search");
  });

  it("uses the provider search action for form submissions", () => {
    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps(),
        createElement("input", { ...register("query"), "aria-label": "Search" }),
      );
    }

    render(
      createElement(PredictiveSearchProvider, { searchAction: "/find" }, createElement(SearchForm)),
    );

    const form = screen.getByRole("search").closest("form") as HTMLFormElement;
    expect(form.getAttribute("action")).toBe("/find");
  });

  it("lets form props override default search form attributes", () => {
    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps({ action: "/custom", method: "post", role: "none" }),
        createElement("input", { ...register("query"), "aria-label": "Search" }),
      );
    }

    render(createElement(PredictiveSearchProvider, null, createElement(SearchForm)));

    const form = screen.getByLabelText("Search").closest("form") as HTMLFormElement;
    expect(form.getAttribute("action")).toBe("/custom");
    expect(form.getAttribute("method")).toBe("post");
    expect(form.getAttribute("role")).toBe("none");
  });

  it("does not search on submit when normal navigation owns the form", () => {
    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps({ action: "/search", method: "get" }),
        createElement("input", { ...register("query"), defaultValue: "snow" }),
      );
    }

    render(createElement(PredictiveSearchProvider, null, createElement(SearchForm)));

    const form = screen.getByRole("searchbox").closest("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form as HTMLFormElement);

    expect(latestStore.search).not.toHaveBeenCalled();
  });

  it("sends a search update and navigates with onNavigate to the search page URL of the trimmed term on submit, without the native submission or a search", async () => {
    const onNavigate = vi.fn();
    const events: Event[] = [];
    const record = (event: Event) => events.push(event);
    document.addEventListener("shopify:search:update", record);

    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps({ onNavigate }),
        createElement("input", { ...register("query"), defaultValue: "  snow boots " }),
      );
    }

    render(
      createElement(
        LocaleProvider,
        { locale: { country: "CA", language: "FR", pathPrefix: "/fr-ca" } },
        createElement(PredictiveSearchProvider, null, createElement(SearchForm)),
      ),
    );
    const form = screen.getByRole("search");
    const submitted = fireEvent.submit(form);

    expect(submitted).toBe(false);
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/fr-ca/search?q=snow+boots");
    expect(latestStore.search).not.toHaveBeenCalled();
    await waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({ target: form, search: { query: "snow boots" } });
    document.removeEventListener("shopify:search:update", record);
    window.dispatchEvent(new Event("pagehide"));
  });

  it("navigates with onNavigate to the formaction of the clicked submit button with only its field, or to the form action", async () => {
    const onNavigate = vi.fn();
    const events: Event[] = [];
    const submits: SubmitEvent[] = [];
    const record = (event: Event) => events.push(event);
    const recordSubmit = (event: SubmitEvent) => submits.push(event);
    document.addEventListener("shopify:search:update", record);
    document.addEventListener("submit", recordSubmit);

    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps({ onNavigate }),
        createElement("input", { ...register("query"), defaultValue: "hat" }),
        createElement(
          "button",
          {
            name: "sort_by",
            value: "price-ascending",
            formAction: "/fr-ca/search/sale?page=2#results",
          },
          "Cheapest",
        ),
        createElement("button", { name: "sort_by", value: "relevance" }, "Relevant"),
      );
    }

    render(
      createElement(
        LocaleProvider,
        { locale: { country: "CA", language: "FR", pathPrefix: "/fr-ca" } },
        createElement(PredictiveSearchProvider, null, createElement(SearchForm)),
      ),
    );
    const form = screen.getByRole("search");
    const cheapest = screen.getByRole("button", { name: "Cheapest" });
    act(() => cheapest.click());

    expect(submits).toHaveLength(1);
    expect(submits[0]).toMatchObject({ submitter: cheapest, defaultPrevented: true });
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(
      "/fr-ca/search/sale?q=hat&sort_by=price-ascending#results",
    );
    await waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({
      target: form,
      search: { query: "hat", sortKey: "PRICE" },
    });

    act(() => screen.getByRole("button", { name: "Relevant" }).click());

    expect(submits[1]?.defaultPrevented).toBe(true);
    expect(onNavigate).toHaveBeenLastCalledWith("/fr-ca/search?q=hat&sort_by=relevance");
    expect(latestStore.search).not.toHaveBeenCalled();
    document.removeEventListener("shopify:search:update", record);
    document.removeEventListener("submit", recordSubmit);
    window.dispatchEvent(new Event("pagehide"));
  });

  /** Clicks the submit button of a search form with `onNavigate`, and returns whether the submission stayed native. */
  function submitWithOnNavigate(
    onNavigate: (url: string) => unknown,
    form: Omit<FormHTMLAttributes<HTMLFormElement>, "onSubmit">,
    button: ButtonHTMLAttributes<HTMLButtonElement> = {},
  ): boolean {
    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps({ onNavigate, ...form }),
        createElement("input", { ...register("query"), defaultValue: "hat" }),
        createElement("button", button, "Search"),
      );
    }
    const { container } = render(
      createElement(PredictiveSearchProvider, null, createElement(SearchForm)),
    );
    let native = false;
    const record = (event: Event) => {
      native = !event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener("submit", record);
    act(() => container.querySelector("button")?.click());
    document.removeEventListener("submit", record);
    window.dispatchEvent(new Event("pagehide"));
    return native;
  }

  it.each([
    ["a POST form", { method: "post" }, {}],
    ["a form with another target", { target: "_blank" }, {}],
    ["a submit button with formmethod POST", {}, { formMethod: "POST" }],
    ["a submit button with another formtarget", {}, { formTarget: "results" }],
  ] as const)("keeps the native submission of %s without onNavigate", (_, form, button) => {
    const onNavigate = vi.fn();

    expect(submitWithOnNavigate(onNavigate, form, button)).toBe(true);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("keeps the native submission of a form that the page's base sends to another target", () => {
    const onNavigate = vi.fn();
    const base = document.createElement("base");
    base.target = "results";
    document.head.append(base);
    onTestFinished(() => base.remove());

    expect(submitWithOnNavigate(onNavigate, {})).toBe(true);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("navigates with onNavigate for a submit button that targets the current tab, with the whole hash of the action", () => {
    const onNavigate = vi.fn();
    const form = { action: "/fr-ca/find?old=1#results#row", target: "results" };

    expect(submitWithOnNavigate(onNavigate, form, { formTarget: "_self" })).toBe(false);
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/fr-ca/find?q=hat#results#row");
  });

  it("does not navigate with onNavigate when an earlier submit handler prevents default", async () => {
    const onNavigate = vi.fn();
    const events: Event[] = [];
    const record = (event: Event) => events.push(event);
    document.addEventListener("shopify:search:update", record);

    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps({ onNavigate, onSubmitCapture: (event) => event.preventDefault() }),
        createElement("input", { ...register("query"), defaultValue: "hat" }),
      );
    }

    render(createElement(PredictiveSearchProvider, null, createElement(SearchForm)));
    fireEvent.submit(screen.getByRole("search"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onNavigate).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    expect(latestStore.search).not.toHaveBeenCalled();
    document.removeEventListener("shopify:search:update", record);
  });

  it("calls onSubmit without a search when an earlier submit handler prevents default", () => {
    const onSubmit = vi.fn();

    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps({
          preventDefault: true,
          onSubmit,
          onSubmitCapture: (event) => event.preventDefault(),
        }),
        createElement("input", { ...register("query"), defaultValue: "hat" }),
      );
    }

    render(createElement(PredictiveSearchProvider, null, createElement(SearchForm)));
    fireEvent.submit(screen.getByRole("search"));

    expect(onSubmit).toHaveBeenCalledWith(expect.any(Object), "hat");
    expect(latestStore.search).not.toHaveBeenCalled();
  });

  it("lets form submit handlers opt out by preventing default", () => {
    function SearchForm() {
      const { formProps, register } = usePredictiveSearchForm();
      return createElement(
        "form",
        formProps({ preventDefault: true, onSubmit: (event) => event.preventDefault() }),
        createElement("input", { ...register("query"), defaultValue: "snow" }),
      );
    }

    render(createElement(PredictiveSearchProvider, null, createElement(SearchForm)));

    const form = screen.getByRole("searchbox").closest("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form as HTMLFormElement);

    expect(latestStore.search).not.toHaveBeenCalled();
  });
});
