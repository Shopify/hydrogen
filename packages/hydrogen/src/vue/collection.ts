import {
  defineComponent,
  inject,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
  provide,
  shallowRef,
  watch,
  type InjectionKey,
  type PropType,
  type ShallowRef,
} from "vue";

import {
  createCollectionController,
  type CollectionActionOptions,
  type CollectionActions,
  type CollectionControllerStore,
  type CollectionData,
  type CollectionHistoryStrategy,
} from "../core/collection";
import type { CollectionState } from "../core/collection";
import { isSearchData, type SearchCollectionData } from "../core/collection/collection";

export type { CollectionActions, CollectionData, SearchCollectionData };

// The store and the loader data are separate, so store consumers don't depend on the data.
const CollectionStoreKey: InjectionKey<ShallowRef<CollectionControllerStore>> =
  Symbol("CollectionStore");
const CollectionDataKey: InjectionKey<() => CollectionData | SearchCollectionData> =
  Symbol("CollectionData");

/**
 * Shares the customer's filter and sort choices with the collection composables and keeps the choices in sync with the URL.
 *
 * The provider takes `data` and `url-search` props, emits a `change` event with the search string to navigate to, and renders its default slot. When the collection handle changes, such as on navigation to a different collection, the provider reads the filters and sort from the URL again.
 *
 * With `id` and `productsCount` in `data`, the provider sends Shopify's `shopify:collection:view` event on mount and for each new handle, and the `shopify:collection:update` event for each filter or sort change. The update promise resolves with the `productsCount` of the new data. A `CollectionView` inside the provider sends the view event in place of the provider. Without `ShopifyScripts`, which registers the view element, the provider sends no view event. The view event uses the `data` at mount and at each new handle, so render the provider after your data arrives.
 *
 * On a search page, pass `totalCount` in `data` instead of a handle. A submitted `formProps()` form with a `q` field then changes the search term. For each change of the term, the filters, or the sort, the provider sends Shopify's `shopify:search:update` event. Its promise resolves with the new `totalCount` when the results arrive. The provider sends no event when the new term is empty.
 *
 * The events start at the submitted form while it is on the page, and at the document otherwise. `<KeepAlive>` stops the events while it hides the provider, and starts them again when it shows the provider. See `createCollectionController` for when the promises reject.
 *
 * The `change` event also gives a history strategy. Push a new history entry when the strategy is `push`, and replace the current entry when it is `replace`. The strategy is the `history` option of the collection action when the action sets it. Otherwise, the strategy is `push` for a new search term, `replace` when the URL already has search params, and `push` when it has none. A change back to the current URL, and a navigation again to the latest target after rapid changes, always use `replace`, also with `history: "push"`.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * import type { CollectionHistoryStrategy } from '@shopify/hydrogen';
 * import { CollectionProvider, type CollectionData } from '@shopify/hydrogen/vue';
 * import { useRoute, useRouter } from 'vue-router';
 *
 * const props = defineProps<{ data: CollectionData; urlSearch: string }>();
 * const route = useRoute();
 * const router = useRouter();
 *
 * // `search` includes the leading `?`, so append it to the path as-is.
 * const onChange = (search: string, strategy: CollectionHistoryStrategy) => {
 *   const to = `${route.path}${search}`;
 *   return strategy === 'push' ? router.push(to) : router.replace(to);
 * };
 * </script>
 *
 * <template>
 *   <CollectionProvider
 *     :data="props.data"
 *     :url-search="props.urlSearch"
 *     @change="onChange"
 *   >
 *     <slot />
 *   </CollectionProvider>
 * </template>
 * ```
 * @publicDocs
 */
export const CollectionProvider = defineComponent({
  name: "CollectionProvider",
  props: {
    data: {
      type: Object as PropType<CollectionData | SearchCollectionData>,
      required: true,
    },
    urlSearch: {
      type: String,
      default: "",
    },
  },
  emits: {
    change: (searchString: string, _strategy: CollectionHistoryStrategy) =>
      typeof searchString === "string",
  },
  setup(props, { slots, emit }) {
    const create = () =>
      createCollectionController({
        data: props.data,
        urlSearch: props.urlSearch,
        navigate: (search, strategy) => emit("change", search, strategy),
      });
    let controller = create();
    const storeRef = shallowRef(controller.store);
    provide(CollectionStoreKey, storeRef);
    provide(CollectionDataKey, () => props.data);

    // Updates start on mount, so the server and a hidden <KeepAlive> send nothing.
    let active = false;
    const update = () => {
      if (active) controller.update({ urlSearch: props.urlSearch, data: props.data });
    };
    const activate = () => {
      active = true;
      update();
    };
    const deactivate = () => {
      active = false;
      controller.destroy();
    };

    // Watch the values, not the `data` object, so a new object with the same values changes nothing.
    watch(
      [
        () => isSearchData(props.data),
        () => props.urlSearch,
        () => props.data.handle,
        () => props.data.dataSearch,
        () => (isSearchData(props.data) ? props.data.totalCount : props.data.productsCount),
        () => (isSearchData(props.data) ? undefined : props.data.id),
      ],
      ([search], [wasSearch]) => {
        // Only a switch between a collection and a search page needs a new store.
        if (search !== wasSearch) {
          controller.destroy();
          controller = create();
          storeRef.value = controller.store;
        }
        update();
      },
    );

    onMounted(activate);
    // A later `update()` starts the controller again after `destroy()`.
    onActivated(activate);
    onDeactivated(deactivate);
    onUnmounted(deactivate);

    return () => slots.default?.();
  },
});

function useRequiredStoreRef(composableName: string): ShallowRef<CollectionControllerStore> {
  const storeRef = inject(CollectionStoreKey, null);
  if (!storeRef) {
    throw new Error(`${composableName} must be used inside a <CollectionProvider>.`);
  }
  return storeRef;
}

/**
 * Returns the store ref and a getter of the loader data of the nearest collection provider, or
 * `null` outside a provider. Only `CollectionView` reads the data.
 *
 * @internal
 */
export function useOptionalCollection(): {
  storeRef: ShallowRef<CollectionControllerStore>;
  getData: () => CollectionData | SearchCollectionData;
} | null {
  const storeRef = inject(CollectionStoreKey, null);
  const getData = inject(CollectionDataKey, null);
  return storeRef && getData ? { storeRef, getData } : null;
}

/**
 * Returns a read-only shallow ref of the collection state.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * const state = useCollection();
 * </script>
 *
 * <template>
 *   <p>{{ state.status }}</p>
 * </template>
 * ```
 * @publicDocs
 */
export function useCollection(): Readonly<ShallowRef<CollectionState>>;
/**
 * With a selector, the composable returns a ref of the selector's value.
 * Pass an `isEqual` comparator to skip updates for equal values. The composable throws outside the collection provider.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * const status = useCollection(s => s.status);
 * </script>
 * ```
 * @publicDocs
 */
export function useCollection<S>(
  selector: (state: CollectionState) => S,
  isEqual?: (a: S, b: S) => boolean,
): Readonly<ShallowRef<S>>;
export function useCollection<S>(
  selector?: (state: CollectionState) => S,
  isEqual?: (a: S, b: S) => boolean,
): Readonly<ShallowRef<CollectionState | S>> {
  const storeRef = useRequiredStoreRef("useCollection");
  const resolve = selector ?? ((state: CollectionState) => state as unknown as S);
  const selected = shallowRef<CollectionState | S>(resolve(storeRef.value.getState()));

  watch(
    () => storeRef.value,
    (store, _, onCleanup) => {
      selected.value = resolve(store.getState());

      const unsubscribe = store.subscribe(() => {
        const next = resolve(store.getState());
        if (isEqual && selector) {
          if (isEqual(selected.value as S, next)) return;
        }
        selected.value = next;
      });

      onCleanup(unsubscribe);
    },
    { immediate: true },
  );

  return selected as Readonly<ShallowRef<CollectionState | S>>;
}

/**
 * Returns methods that change filters and sort. After each change, the collection provider emits a `change` event with the new search string.
 *
 * The composable throws outside the collection provider.
 *
 * @publicDocs
 */
export function useCollectionActions(): CollectionActions {
  const storeRef = useRequiredStoreRef("useCollectionActions");

  return {
    setFilters: (...args) => storeRef.value.setFilters(...args),
    toggleFilter: (...args) => storeRef.value.toggleFilter(...args),
    toggleFilterInput: (...args) => storeRef.value.toggleFilterInput(...args),
    setSortKey: (...args) => storeRef.value.setSortKey(...args),
    setSortByValue: (...args) => storeRef.value.setSortByValue(...args),
    reset: (options?: CollectionActionOptions) => storeRef.value.reset(options),
    handleFormSubmit: (...args) => storeRef.value.handleFormSubmit(...args),
  };
}

/**
 * Returns form props that progressively enhance collection filter forms.
 *
 * Bind the result of `formProps()` on the form. Its submit handler cancels the native submission and applies the form's filter and sort fields to the store.
 * The `beforeSubmit` and `afterSubmit` callbacks receive the native submit event. The composable throws outside the collection provider.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * const { formProps } = useCollectionForm();
 * </script>
 *
 * <template>
 *   <form v-bind="formProps()" action="/collections/shoes">
 *     <input type="checkbox" name="filter.p.tag" value="sale" />
 *     <button type="submit">Apply</button>
 *   </form>
 * </template>
 * ```
 * @publicDocs
 */
export function useCollectionForm(): {
  formProps: (opts?: {
    beforeSubmit?: (e: SubmitEvent) => void;
    afterSubmit?: (e: SubmitEvent) => void;
  }) => Record<string, unknown>;
} {
  const actions = useCollectionActions();

  const formProps = (opts?: {
    beforeSubmit?: (e: SubmitEvent) => void;
    afterSubmit?: (e: SubmitEvent) => void;
  }): Record<string, unknown> => ({
    onSubmit: (e: SubmitEvent) => {
      opts?.beforeSubmit?.(e);
      if (e.defaultPrevented) return;
      e.preventDefault();
      actions.handleFormSubmit(e);
      opts?.afterSubmit?.(e);
    },
  });

  return { formProps };
}
