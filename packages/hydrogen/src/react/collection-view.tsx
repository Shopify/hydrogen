"use client";

import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type ReactElement,
  type Ref,
} from "react";

import type { ViewEventElement } from "../../vendor/standard-events";
import { connectCollectionUpdates } from "../core/collection/collection-updates";
import {
  getCollectionViewAttributes,
  type CollectionViewOptions,
} from "../core/collection/collection-view";
import { VIEW_EVENT_TAG_NAME } from "../core/shopify-scripts/view-event-element";
import { useRegisterBrowseChangeListener, useRequiredStore } from "./collection";
import { useViewEvent } from "./use-view-event";

/**
 * Props for the `CollectionView` component: the collection, the number of products that the page
 * loaded, the trigger, the element ref, and HTML attributes such as `className` for the element.
 *
 * @publicDocs
 */
export type CollectionViewProps = CollectionViewOptions &
  (
    | {
        /** Sends the event only when you call the element's `dispatchViewEvent()`. */
        trigger: "manual";
        /**
         * Ref to the element. Required with `trigger="manual"`: call
         * `elementRef.current.dispatchViewEvent()` to send the event. It is a normal prop, not
         * `ref`, so it works on React 18 without `forwardRef` and can be required.
         */
        elementRef: Ref<HTMLElement & ViewEventElement>;
      }
    | {
        /**
         * When the element sends the event. Defaults to `connect`. Set it when the page needs
         * another trigger, such as `intersect`.
         */
        trigger?: "connect" | "intersect" | "dialog";
        elementRef?: never;
      }
  ) &
  HTMLAttributes<HTMLElement>;

/**
 * Sends the `shopify:collection:view` event when the collection page renders, and the
 * `shopify:collection:update` event for each filter or sort change that the customer makes.
 * Render it inside `CollectionProvider`, around the filter and sort controls, the results, and the
 * empty state. It renders a `VIEW_EVENT_TAG_NAME` element, which `ShopifyScripts` registers. The
 * component throws outside `CollectionProvider`.
 *
 * The Storefront API has no product total for a collection, so pass the number of products that
 * the page loaded as `productsCount`. The view event is sent again when the collection handle
 * changes, but not when filters, sorting, or pagination change the products. Inside a React
 * `<Activity>`, an element with the `connect` trigger sends the view event again each time it is
 * shown. Each update event has the products count before the change. Its promise resolves with the
 * new `productsCount` when the new results render, and rejects with an `AbortError` when the
 * collection changes, when back or forward navigation leaves the change, or when the component
 * unmounts first. Back and forward navigation send no update event.
 *
 * Set `trigger` to change when the view event is sent, such as `intersect`. With
 * `trigger="manual"`, the component doesn't send the view event: pass an `elementRef` and call
 * `elementRef.current.dispatchViewEvent()`. The trigger doesn't change the update events.
 *
 * On a page without filters and without `CollectionProvider`, render `VIEW_EVENT_TAG_NAME`
 * with the attributes from `getCollectionViewAttributes` from `@shopify/hydrogen` instead.
 *
 * @param props - The collection, the products count, the trigger, the element ref, the children, and HTML attributes for the element.
 * @returns The collection view element.
 * @publicDocs
 */
export function CollectionView(props: CollectionViewProps): ReactElement {
  // `productsCount` and `trigger` go into the view attributes, and `elementRef` into the ref, not
  // onto the element.
  const {
    collection,
    productsCount,
    trigger: _trigger,
    elementRef,
    children,
    className,
    ...rest
  } = props;
  const store = useRequiredStore("CollectionView");
  const registerBrowseChangeListener = useRegisterBrowseChangeListener("CollectionView");
  // One element sends the view and the update events.
  const ref = useRef<HTMLElement & ViewEventElement>(null);
  const viewRef = useRef<CollectionViewOptions>({ collection, productsCount });
  const attributes = getCollectionViewAttributes(props);
  const effectiveTrigger = attributes["view-event-trigger"];
  const sendsOnConnect = effectiveTrigger === "connect";

  // A child's layout effect runs before the provider's layout effect that settles the store, so
  // the update promises resolve with the new count.
  useLayoutEffect(() => {
    viewRef.current = { collection, productsCount };
  });

  // With the `connect` trigger, sends the view on mount, when the handle changes, and when an
  // <Activity> shows it again.
  useViewEvent(ref, sendsOnConnect, collection.handle);

  useEffect(() => {
    const target = ref.current;
    if (!target) return;
    const updates = connectCollectionUpdates(store, {
      target,
      getView: () => viewRef.current,
    });
    const unregister = registerBrowseChangeListener(updates.notify);
    return () => {
      unregister();
      updates.disconnect();
    };
    // With the `intersect` and `dialog` triggers, the element is keyed on the handle, so a new
    // collection gets a new element. Connect again so the update events start at the new element.
  }, [store, registerBrowseChangeListener, collection.handle]);

  const mergedRef = useCallback(
    (element: (HTMLElement & ViewEventElement) | null) => {
      ref.current = element;
      if (typeof elementRef === "function") elementRef(element);
      else if (elementRef) elementRef.current = element;
    },
    [elementRef],
  );

  return createElement(
    VIEW_EVENT_TAG_NAME,
    {
      ...rest,
      ref: mergedRef,
      // React 18 doesn't map `className` to `class` on custom elements.
      class: className,
      ...attributes,
      ...(sendsOnConnect
        ? // `useViewEvent` sends the view. It sends again when the collection handle changes and
          // when an <Activity> shows the element again.
          { "view-event-trigger": "manual" }
        : effectiveTrigger === "manual"
          ? // The app sends the view with `elementRef.current.dispatchViewEvent()`.
            {}
          : // React remounts the element for a new collection, so the element's own trigger runs
            // again. IntersectionObserver ignores elements in a hidden <Activity>.
            { key: collection.handle }),
    },
    children,
  );
}
