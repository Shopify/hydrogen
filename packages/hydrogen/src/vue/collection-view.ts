import { defineComponent, h, watch } from "vue";

import {
  getCollectionViewAttributes,
  resolveCollectionView,
  type CollectionViewOptions,
} from "../core/collection/collection-view";
import { suppressCollectionViewEvent } from "../core/collection/controller";
import { VIEW_EVENT_TAG_NAME } from "../core/shopify-scripts/view-event-element";
import { useOptionalCollection } from "./collection";

/**
 * Props for the Vue `CollectionView` component.
 *
 * @publicDocs
 */
export type CollectionViewProps = Partial<
  Pick<CollectionViewOptions, "collection" | "productsCount">
> &
  Pick<CollectionViewOptions, "trigger">;

/**
 * Sends the `shopify:collection:view` event when the collection page renders. It renders a
 * `VIEW_EVENT_TAG_NAME` element, which `ShopifyScripts` registers. Attributes such as `class` go
 * on the element.
 *
 * Outside the collection provider, pass `collection` and, as `productsCount`, the number of
 * products that the page loaded. Inside the provider, the props that you leave out come from its
 * `data`, and the provider doesn't send its own view event. Use it there only for another trigger,
 * such as `intersect`. Render it in the same render as the provider: a later mount, such as inside
 * an async component or a waiting `<Suspense>`, sends a second view event.
 *
 * The view event is sent again when the collection handle changes, but not when filters, sorting,
 * or pagination change the products. `<KeepAlive>` removes the element from the document and adds
 * it again, so the view event is sent again when it is shown again. With `trigger="manual"`, the
 * component doesn't send the view event: call `dispatchViewEvent()` on the element, which is the
 * component's `$el`.
 *
 * @publicDocs
 */
export const CollectionView = defineComponent(
  (props: CollectionViewProps, { slots }) => {
    const provider = useOptionalCollection();
    if (provider) {
      watch(
        provider.storeRef,
        (store, _, onCleanup) => onCleanup(suppressCollectionViewEvent(store)),
        { immediate: true },
      );
    }

    return () => {
      const view = resolveCollectionView(props, provider?.getData());
      return h(
        VIEW_EVENT_TAG_NAME,
        view
          ? // The key remounts the element for a new collection, so the element's trigger runs again.
            {
              key: view.collection.handle,
              ...getCollectionViewAttributes({ ...view, trigger: props.trigger }),
            }
          : { "view-event-trigger": "manual" },
        slots.default?.(),
      );
    };
  },
  {
    name: "CollectionView",
    props: {
      collection: { type: null, required: false },
      productsCount: { type: null, required: false },
      trigger: { type: null, required: false },
    },
  },
);
