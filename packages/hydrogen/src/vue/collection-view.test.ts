// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref, type PropType } from "vue";
import { renderToString } from "vue/server-renderer";

import type { ViewEventElement } from "../../vendor/standard-events";
import type { CollectionData } from "../core/collection";
import {
  defineViewEventElement,
  VIEW_EVENT_TAG_NAME,
} from "../core/shopify-scripts/view-event-element";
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

function payloadOf(element: Element) {
  return JSON.parse(element.getAttribute("view-event-payload") ?? "null");
}

/** Renders `CollectionView` inside a provider for the same collection. */
const View = defineComponent({
  inheritAttrs: false,
  props: {
    collection: {
      type: Object as PropType<NonNullable<CollectionViewProps["collection"]>>,
      required: true,
    },
    productsCount: { type: Number, required: true },
    trigger: { type: String as PropType<CollectionViewProps["trigger"]>, required: false },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h(CollectionProvider, { data: { handle: props.collection.handle, dataSearch: "" } }, () =>
        h(CollectionView, { ...attrs, ...props }, slots),
      );
  },
});

describe("CollectionView", () => {
  beforeAll(async () => {
    defineViewEventElement();
    await customElements.whenDefined(VIEW_EVENT_TAG_NAME);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("renders the element with the view attributes, slot content, and attributes", () => {
    const wrapper = mount(View, {
      props: { collection, productsCount: 8 },
      attrs: { class: "grid", id: "results" },
      slots: { default: () => h("span", "Products") },
      attachTo: document.body,
    });

    const element = wrapper.find(VIEW_EVENT_TAG_NAME).element;
    expect(element.getAttribute("class")).toBe("grid");
    expect(element.id).toBe("results");
    expect(element.getAttribute("view-event-trigger")).toBe("connect");
    expect(payloadOf(element)).toEqual({
      collection: { id: collection.id, handle: "shirts", productsCount: 8 },
    });
    expect(element.textContent).toBe("Products");
  });

  it("renders the element and payload on the server", async () => {
    const html = await renderToString(h(View, { collection, productsCount: 8, class: "grid" }));

    expect(html).toContain(`<${VIEW_EVENT_TAG_NAME}`);
    expect(html).toContain('class="grid"');
    expect(html).toContain('view-event-trigger="connect"');
    expect(html).toContain("gid://shopify/Collection/1");
  });

  it("remounts the element for a new handle, but not for a new productsCount", async () => {
    const events: CustomEvent[] = [];
    const listener = (event: Event) => events.push(event as CustomEvent);
    document.addEventListener("shopify:collection:view", listener);

    const wrapper = mount(View, {
      props: { collection, productsCount: 8 },
      attrs: { class: "grid" },
      attachTo: document.body,
    });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const element = wrapper.find(VIEW_EVENT_TAG_NAME).element;

    await wrapper.setProps({ collection: { ...collection }, productsCount: 16 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wrapper.find(VIEW_EVENT_TAG_NAME).element).toBe(element);
    expect(events).toHaveLength(1);
    expect(payloadOf(element).collection.productsCount).toBe(16);

    await wrapper.setProps({ collection: otherCollection, productsCount: 4 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    document.removeEventListener("shopify:collection:view", listener);

    const next = wrapper.find(VIEW_EVENT_TAG_NAME).element;
    expect(next).not.toBe(element);
    expect(next.getAttribute("class")).toBe("grid");
    expect(events).toHaveLength(2);
    expect(events[1]?.target).toBe(next);
    expect(events[1]?.detail).toEqual({
      collection: { id: otherCollection.id, handle: "pants", productsCount: 4 },
    });
  });

  it("remounts the element with the intersect trigger for a new handle", async () => {
    const wrapper = mount(View, {
      props: { collection, productsCount: 8, trigger: "intersect" },
      attachTo: document.body,
    });
    const element = wrapper.find(VIEW_EVENT_TAG_NAME).element;
    expect(element.getAttribute("view-event-trigger")).toBe("intersect");
    expect(element.hasAttribute("trigger")).toBe(false);

    await wrapper.setProps({ collection: otherCollection, productsCount: 4 });

    expect(wrapper.find(VIEW_EVENT_TAG_NAME).element).not.toBe(element);
  });

  it("sends nothing by itself with the manual trigger, and $el sends the view", async () => {
    const events: CustomEvent[] = [];
    const listener = (event: Event) => events.push(event as CustomEvent);
    document.addEventListener("shopify:collection:view", listener);

    const wrapper = mount(View, {
      props: { collection, productsCount: 8, trigger: "manual" },
      attachTo: document.body,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const element = wrapper.findComponent(CollectionView).vm.$el as HTMLElement & ViewEventElement;
    expect(element.getAttribute("view-event-trigger")).toBe("manual");
    expect(events).toHaveLength(0);

    element.dispatchViewEvent();
    document.removeEventListener("shopify:collection:view", listener);
    expect(events).toHaveLength(1);
  });
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const providerData = { ...collection, productsCount: 8, dataSearch: "" };

describe("CollectionView and CollectionProvider", () => {
  let views: CustomEvent[];
  const recordView = (event: Event) => views.push(event as CustomEvent);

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
    document.body.innerHTML = "";
  });

  it("sends the view outside a CollectionProvider, and again for a new collection", async () => {
    const wrapper = mount(CollectionView, {
      props: { collection, productsCount: 1 },
      attachTo: document.body,
    });
    await vi.waitFor(() => expect(views).toHaveLength(1));
    await wrapper.setProps({ collection: otherCollection, productsCount: 2 });
    await vi.waitFor(() => expect(views).toHaveLength(2));

    expect(views[1]?.target).toBe(wrapper.find(VIEW_EVENT_TAG_NAME).element);
    wrapper.unmount();
  });

  it("sends exactly one view inside a provider that has the collection data", async () => {
    const wrapper = mount(CollectionProvider, {
      props: { data: providerData },
      slots: { default: () => h(CollectionView, { collection, productsCount: 8 }) },
      attachTo: document.body,
    });
    await flushPromises();
    await flush();

    expect(views).toHaveLength(1);
    expect(views[0]?.target).toBe(wrapper.find(VIEW_EVENT_TAG_NAME).element);
    wrapper.unmount();
  });

  it("reads the collection and the products count from the provider when you don't pass them", async () => {
    const wrapper = mount(CollectionProvider, {
      props: { data: providerData },
      slots: { default: () => h(CollectionView, { trigger: "intersect" }) },
      attachTo: document.body,
    });
    await flushPromises();
    await flush();

    const element = wrapper.find(VIEW_EVENT_TAG_NAME).element;
    expect(element.getAttribute("view-event-trigger")).toBe("intersect");
    expect(payloadOf(element)).toStrictEqual({
      collection: { id: collection.id, handle: "shirts", productsCount: 8 },
    });
    // The intersect trigger sends the view, and the provider sends none.
    expect(views).toHaveLength(0);
    wrapper.unmount();
  });

  it("renders a manual element with no payload inside a provider without the collection data", () => {
    const wrapper = mount(CollectionProvider, {
      props: { data: { handle: "shirts", dataSearch: "" } },
      slots: { default: () => h(CollectionView) },
    });

    const element = wrapper.find(VIEW_EVENT_TAG_NAME).element;
    expect(element.getAttribute("view-event-trigger")).toBe("manual");
    expect(element.hasAttribute("view-event-payload")).toBe(false);
  });

  it("lets the provider send the view again after the CollectionView leaves", async () => {
    const withView = ref(true);
    const data = ref<CollectionData>(providerData);
    const wrapper = mount(
      defineComponent(
        () => () =>
          h(CollectionProvider, { data: data.value }, () =>
            withView.value ? h(CollectionView, { trigger: "manual" }) : null,
          ),
      ),
      { attachTo: document.body },
    );
    await flushPromises();
    await flush();
    expect(views).toHaveLength(0);

    withView.value = false;
    await nextTick();
    data.value = { ...otherCollection, productsCount: 4, dataSearch: "" };
    await flushPromises();
    await flush();

    expect(views.map((event) => event.target)).toStrictEqual([document]);
    wrapper.unmount();
  });
});
