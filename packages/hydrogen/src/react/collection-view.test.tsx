// @vitest-environment happy-dom
import { act, render } from "@testing-library/react";
import {
  Activity,
  createElement,
  createRef,
  StrictMode,
  type ActivityProps,
  type ReactNode,
} from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ViewEventElement } from "../../vendor/standard-events";
import {
  defineViewEventElement,
  VIEW_EVENT_TAG_NAME,
} from "../core/shopify-scripts/view-event-element";
import { assert } from "../core/test-utils";
import { CollectionProvider } from "./collection";
import { CollectionView, type CollectionViewProps } from "./collection-view";

vi.mock("../core/shopify-scripts/standard-events", async () => {
  const { fakeStandardEvents } = await import("../core/collection/__tests__/fake-standard-events");
  return {
    importStandardEventsFromCDN: () =>
      Promise.resolve({
        ...fakeStandardEvents,
        createViewEventElement: () => FakeViewEventElement,
      }),
  };
});

// Records the props that the component gives React, so the `class` test does not depend on how
// the installed React version maps `className` on custom elements.
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return { ...react, createElement: vi.fn(react.createElement) };
});

// Mirrors the CDN element: `connect` sends the event after connecting, `manual` sends only on
// `dispatchViewEvent()`, and each send re-reads the payload.
class FakeViewEventElement extends HTMLElement {
  connectedCallback() {
    if (this.getAttribute("view-event-trigger") === "connect") {
      setTimeout(() => this.dispatchViewEvent());
    }
  }

  dispatchViewEvent() {
    if (!this.isConnected) return;
    const detail = JSON.parse(this.getAttribute("view-event-payload") ?? "{}");
    this.dispatchEvent(new CustomEvent("shopify:collection:view", { bubbles: true, detail }));
  }
}

const collection = { id: "gid://shopify/Collection/1", handle: "shirts", title: "Shirts" };
const otherCollection = { id: "gid://shopify/Collection/2", handle: "pants", title: "Pants" };

function inProvider(children: ReactNode, handle = "shirts", urlSearch = "", dataSearch = "") {
  return createElement(
    CollectionProvider,
    { data: { handle, dataSearch }, urlSearch, onChange: () => {} },
    children,
  );
}

function view(props: CollectionViewProps, children?: ReactNode) {
  return inProvider(createElement(CollectionView, props, children), props.collection?.handle);
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

function getElement(container: HTMLElement) {
  const element = container.querySelector(VIEW_EVENT_TAG_NAME);
  assert(element, "expected a collection view element");
  return element;
}

function payloadOf(element: Element) {
  return JSON.parse(element.getAttribute("view-event-payload") ?? "null");
}

describe("CollectionView", () => {
  let events: CustomEvent[];
  const record = (event: Event) => events.push(event as CustomEvent);

  beforeAll(async () => {
    defineViewEventElement();
    await customElements.whenDefined(VIEW_EVENT_TAG_NAME);
  });

  beforeEach(() => {
    events = [];
    document.addEventListener("shopify:collection:view", record);
  });

  afterEach(() => {
    document.removeEventListener("shopify:collection:view", record);
    vi.restoreAllMocks();
  });

  it("renders the element with the view attributes, children, and HTML attributes", () => {
    const { container } = render(
      view(
        {
          collection,
          productsCount: 8,
          className: "grid",
          id: "results",
          "data-testid": "x",
        } as CollectionViewProps,
        createElement("span", null, "Products"),
      ),
    );

    const element = getElement(container);
    expect(element.getAttribute("class")).toBe("grid");
    expect(element.id).toBe("results");
    expect(element.getAttribute("data-testid")).toBe("x");
    expect(element.getAttribute("view-event-trigger")).toBe("manual");
    expect(payloadOf(element)).toEqual({
      collection: { id: collection.id, handle: "shirts", productsCount: 8 },
    });
    expect(element.textContent).toBe("Products");
  });

  it("passes className as class before React renders the custom element", () => {
    vi.mocked(createElement).mockClear();
    render(view({ collection, productsCount: 8, className: "grid" }));

    const props = vi
      .mocked(createElement)
      .mock.calls.find(([type]) => type === VIEW_EVENT_TAG_NAME)?.[1];
    expect(props).toMatchObject({ class: "grid" });
    expect(props).not.toHaveProperty("className");
  });

  it("renders a manual element and its payload on the server", () => {
    const html = renderToString(view({ collection, productsCount: 8, className: "grid" }));

    expect(html).toContain(`<${VIEW_EVENT_TAG_NAME}`);
    expect(html).toContain('class="grid"');
    expect(html).toContain('view-event-trigger="manual"');
    expect(html).toContain("view-event-payload=");
    expect(html).toContain("gid://shopify/Collection/1");
  });

  it("sends the view once on mount, again for a new handle, and not for a new productsCount", async () => {
    const { container, rerender } = render(view({ collection, productsCount: 8 }));
    await settle();
    expect(events).toHaveLength(1);
    const element = getElement(container);

    rerender(view({ collection: { ...collection }, productsCount: 16 }));
    await settle();
    expect(events).toHaveLength(1);
    expect(payloadOf(element).collection.productsCount).toBe(16);

    rerender(view({ collection: otherCollection, productsCount: 4 }));
    await settle();

    expect(events).toHaveLength(2);
    expect(getElement(container)).toBe(element);
    expect(events[1]?.target).toBe(element);
    expect(events[1]?.detail).toEqual({
      collection: { id: otherCollection.id, handle: "pants", productsCount: 4 },
    });
  });

  it("sends the view once in StrictMode", async () => {
    render(createElement(StrictMode, null, view({ collection, productsCount: 8 })));
    await settle();

    expect(events).toHaveLength(1);
  });

  it("sends the view only while an <Activity> shows it, and again each time it is shown", async () => {
    const hideable = (mode: "hidden" | "visible") =>
      createElement(Activity, { mode } as ActivityProps, view({ collection, productsCount: 8 }));

    const { rerender } = render(hideable("hidden"));
    await settle();
    expect(events).toHaveLength(0);

    rerender(hideable("visible"));
    await settle();
    expect(events).toHaveLength(1);

    rerender(hideable("hidden"));
    await settle();
    expect(events).toHaveLength(1);

    rerender(hideable("visible"));
    await settle();
    expect(events).toHaveLength(2);
  });

  it("remounts the element with the intersect trigger for a new handle", () => {
    const { container, rerender } = render(
      view({ collection, productsCount: 8, trigger: "intersect" }),
    );
    const element = getElement(container);
    expect(element.getAttribute("view-event-trigger")).toBe("intersect");

    rerender(view({ collection: otherCollection, productsCount: 4, trigger: "intersect" }));

    expect(getElement(container)).not.toBe(element);
  });

  it("sends nothing by itself with the manual trigger, and elementRef sends the view", async () => {
    const elementRef = createRef<HTMLElement & ViewEventElement>();
    const { container } = render(
      view({ collection, productsCount: 8, trigger: "manual", elementRef }),
    );
    await settle();
    const element = getElement(container);
    expect(element.getAttribute("view-event-trigger")).toBe("manual");
    expect(events).toHaveLength(0);

    assert(elementRef.current, "expected elementRef to hold the element");
    expect(elementRef.current).toBe(element);
    elementRef.current.dispatchViewEvent();
    expect(events).toHaveLength(1);
  });
});

const providerData = { ...collection, productsCount: 8, dataSearch: "" };

describe("CollectionView and CollectionProvider", () => {
  let views: CustomEvent[];
  const recordView = (event: Event) => views.push(event as CustomEvent);
  const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

  beforeAll(async () => {
    defineViewEventElement();
    await customElements.whenDefined(VIEW_EVENT_TAG_NAME);
  });

  beforeEach(() => {
    views = [];
    document.addEventListener("shopify:collection:view", recordView);
  });

  afterEach(() => {
    document.removeEventListener("shopify:collection:view", recordView);
  });

  it("sends the view outside a CollectionProvider, and again for a new collection", async () => {
    const { container, rerender } = render(
      createElement(CollectionView, { collection, productsCount: 1 }),
    );
    await flush();
    rerender(createElement(CollectionView, { collection: otherCollection, productsCount: 2 }));
    await flush();

    expect(views.map((event) => event.target)).toEqual([
      getElement(container),
      getElement(container),
    ]);
  });

  it("sends exactly one view inside a provider that has the collection data", async () => {
    const { container } = render(
      createElement(
        CollectionProvider,
        { data: providerData },
        createElement(CollectionView, { collection, productsCount: 8 }),
      ),
    );
    await flush();

    expect(views).toHaveLength(1);
    expect(views[0]?.target).toBe(getElement(container));
  });

  it("reads the collection and the products count from the provider when you don't pass them", async () => {
    const { container } = render(
      createElement(
        CollectionProvider,
        { data: providerData },
        createElement(CollectionView, { trigger: "intersect" }),
      ),
    );
    await flush();

    const element = getElement(container);
    expect(element.getAttribute("view-event-trigger")).toBe("intersect");
    expect(payloadOf(element)).toEqual({
      collection: { id: collection.id, handle: "shirts", productsCount: 8 },
    });
    // The intersect trigger sends the view, and the provider sends none.
    expect(views).toHaveLength(0);
  });

  it("lets the provider send the view again after the CollectionView leaves", async () => {
    const page = (withView: boolean, data = providerData) =>
      createElement(
        CollectionProvider,
        { data },
        withView
          ? createElement(CollectionView, {
              trigger: "manual",
              elementRef: createRef<HTMLElement & ViewEventElement>(),
            })
          : null,
      );
    const { rerender } = render(page(true));
    await flush();
    expect(views).toHaveLength(0);

    rerender(page(false));
    rerender(page(false, { ...otherCollection, productsCount: 4, dataSearch: "" }));
    await flush();

    expect(views.map((event) => event.target)).toEqual([document]);
  });
});
