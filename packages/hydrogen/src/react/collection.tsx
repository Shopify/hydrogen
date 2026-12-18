"use client";

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type FormHTMLAttributes,
  type ReactNode,
  type SubmitEvent,
} from "react";

import {
  createCollectionController,
  type CollectionActions,
  type CollectionControllerStore,
  type CollectionData,
  type CollectionHistoryStrategy,
} from "../core/collection";
import type { CollectionState } from "../core/collection";
import { isSearchData, type SearchCollectionData } from "../core/collection/collection";

// The store and the loader data are separate, so a new `data` object re-renders only the
// `CollectionView`, not every store consumer.
const CollectionContext = createContext<CollectionControllerStore | null>(null);
const CollectionDataContext = createContext<CollectionData | SearchCollectionData | null>(null);

/**
 * Props for `CollectionProvider`.
 */
export interface CollectionProviderProps {
  /** The loader data: `CollectionData` on a collection page, `SearchCollectionData` on a search page. */
  data: CollectionData | SearchCollectionData;
  /**
   * Current URL search string from your router, with or without a leading `?`. Defaults to an empty string.
   * The provider reads the starting filters and sort from the string. When the string changes, including on back and forward navigation, the provider updates the filters and sort.
   */
  urlSearch?: string;
  /**
   * Receives the new search string after the customer changes filters or sort. Navigate to the search string with your router.
   *
   * The search string starts with `?`, or is empty when no params remain.
   *
   * Use `strategy` to push a new history entry or replace the current entry. The strategy is the `history` option of the collection action when the action sets it. Otherwise, the strategy is `push` for a new search term, `replace` when the URL already has search params, and `push` when it has none. A change back to the current URL, and a navigation again to the latest target after rapid changes, always use `replace`, also with `history: "push"`.
   */
  onChange?: (searchString: string, strategy: CollectionHistoryStrategy) => void;
  /** Content that reads and changes collection state through the collection hooks. */
  children?: ReactNode;
}

/**
 * Shares the customer's filter and sort choices with the collection hooks and keeps the choices in sync with the URL.
 *
 * The provider sets the status back to `idle` when your loader data matches the URL. When the collection handle changes, such as on navigation to a different collection, the provider reads the filters and sort from the URL again.
 *
 * With `id` and `productsCount` in `data`, the provider sends Shopify's `shopify:collection:view` event on mount and for each new handle, and the `shopify:collection:update` event for each filter or sort change. The update promise resolves with the `productsCount` of the new data. A `CollectionView` inside the provider sends the view event in place of the provider. Without `ShopifyScripts`, which registers the view element, the provider sends no view event. The view event uses the `data` at mount and at each new handle, so render the provider after your data arrives.
 *
 * On a search page, pass `totalCount` in `data` instead of a handle. A submitted `formProps()` form with a `q` field then changes the search term, and the status stays `loading` until `dataSearch` holds the new term. For each change of the term, the filters, or the sort, the provider sends Shopify's `shopify:search:update` event. Its promise resolves with the new `totalCount` when the results arrive. The provider sends no event when the new term is empty.
 *
 * The events start at the submitted form while it is on the page, and at the document otherwise. See `createCollectionController` for when the promises reject.
 *
 * In development, React StrictMode can send the view event twice on a client navigation. Production sends it once.
 *
 * @param props - The collection data, the URL search string, the change callback, and the content that uses the collection hooks.
 * @returns A provider for the collection hooks.
 * @publicDocs
 */
export function CollectionProvider({
  data,
  urlSearch = "",
  onChange,
  children,
}: CollectionProviderProps) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const isSearch = isSearchData(data);

  const controller = useMemo(
    () =>
      createCollectionController({
        data,
        urlSearch,
        navigate: (search, strategy) => onChangeRef.current?.(search, strategy),
      }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `update()` gives the controller new data; only a switch between a collection and a search page needs a new store
    [isSearch],
  );

  useLayoutEffect(() => {
    controller.update({ urlSearch, data });
  });

  // Also runs when an <Activity> hides the provider. The next `update()` starts the events again.
  useLayoutEffect(() => () => controller.destroy(), [controller]);

  return createElement(
    CollectionContext.Provider,
    { value: controller.store },
    createElement(CollectionDataContext.Provider, { value: data }, children),
  );
}

function useRequiredStore(hookName: string): CollectionControllerStore {
  const store = useContext(CollectionContext);
  if (!store) {
    throw new Error(`${hookName} must be used inside a <CollectionProvider>.`);
  }
  return store;
}

/**
 * Returns the store and the loader data of the nearest `CollectionProvider`, or `null` outside a
 * provider. Only `CollectionView` reads the data.
 *
 * @internal
 */
export function useOptionalCollection(): {
  store: CollectionControllerStore;
  data: CollectionData | SearchCollectionData;
} | null {
  const store = useContext(CollectionContext);
  const data = useContext(CollectionDataContext);
  return store && data ? { store, data } : null;
}

/**
 * Returns the customer's filter and sort choices and the loading status, and re-renders the component when the state changes. The hook throws outside `CollectionProvider`.
 *
 * @returns The current collection state.
 *
 * @example
 * ```tsx
 * const { status, filters } = useCollection();
 * ```
 * @publicDocs
 */
export function useCollection(): CollectionState;
/**
 * With a selector, the hook returns the selected value and re-renders the component when the selected value changes.
 * Pass an `isEqual` comparator to skip re-renders for equal values. The hook throws outside `CollectionProvider`.
 *
 * @returns The value your selector derives from the current collection state.
 *
 * @example
 * ```tsx
 * const status = useCollection(s => s.status);
 * const filters = useCollection(s => s.filters, shallowEqual);
 * ```
 * @publicDocs
 */
export function useCollection<S>(
  selector: (state: CollectionState) => S,
  isEqual?: (a: S, b: S) => boolean,
): S;
/**
 * @param selector The function that derives the returned value from the collection state.
 * @param isEqual The comparator that skips a re-render when it returns `true` for two derived values.
 * @returns The collection state, or the selector's value when you pass a selector.
 */
export function useCollection<S>(
  selector?: (state: CollectionState) => S,
  isEqual?: (a: S, b: S) => boolean,
): CollectionState | S {
  const store = useRequiredStore("useCollection");
  const cachedRef = useRef<{
    state: unknown;
    selector: typeof selector;
    value: CollectionState | S;
  } | null>(null);

  const getSnapshot = () => {
    const state = store.getState();

    if (
      cachedRef.current &&
      cachedRef.current.state === state &&
      cachedRef.current.selector === selector
    ) {
      return cachedRef.current.value;
    }

    if (!selector) {
      cachedRef.current = { state, selector, value: state };
      return state;
    }

    const next = selector(state);

    if (cachedRef.current && isEqual?.(cachedRef.current.value as S, next)) {
      cachedRef.current = { state, selector, value: cachedRef.current.value };
      return cachedRef.current.value;
    }

    cachedRef.current = { state, selector, value: next };
    return next;
  };

  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

/**
 * Returns methods that change the filters and sort. After each change, `CollectionProvider` passes the new search string to its `onChange` callback.
 *
 * The hook throws outside `CollectionProvider`.
 *
 * @returns Methods that set, toggle, and reset filters, change the sort, and apply submitted filter forms.
 *
 * @publicDocs
 */
export function useCollectionActions(): CollectionActions {
  const store = useRequiredStore("useCollectionActions");

  return useMemo(
    () => ({
      setFilters: store.setFilters,
      toggleFilter: store.toggleFilter,
      toggleFilterInput: store.toggleFilterInput,
      setSortKey: store.setSortKey,
      setSortByValue: store.setSortByValue,
      reset: store.reset,
      handleFormSubmit: store.handleFormSubmit,
    }),
    [store],
  );
}

/**
 * Returns props that make a collection filter form update the results without a full page load.
 *
 * Spread the result of `formProps()` on the form. On submit, the props cancel the browser submission and apply the form's filter and sort fields.
 * The `beforeSubmit` callback runs first, and calling `preventDefault()` in `beforeSubmit` skips the update. The `afterSubmit` callback runs after the update.
 *
 * Render the form with `method="get"` and an explicit `action`, which keeps the form working before JavaScript loads. On search pages, a `q` field changes the search term, and a form without a `q` field keeps the current term. The hook throws outside `CollectionProvider`.
 *
 * @returns An object with a `formProps()` function. Call the function with optional `beforeSubmit` and `afterSubmit` callbacks, and spread the result on the form.
 * @example
 * ```tsx
 * const { formProps } = useCollectionForm();
 * return (
 *   <form {...formProps()} action="/collections/shoes">
 *     <input type="checkbox" name="filter.p.tag" value="sale" />
 *     <button type="submit">Apply</button>
 *   </form>
 * );
 * ```
 * @publicDocs
 */
export function useCollectionForm() {
  const actions = useCollectionActions();

  const formProps = useCallback(
    (opts?: {
      beforeSubmit?: (e: SubmitEvent<HTMLFormElement>) => void;
      afterSubmit?: (e: SubmitEvent<HTMLFormElement>) => void;
    }): FormHTMLAttributes<HTMLFormElement> => ({
      onSubmit: (e: SubmitEvent<HTMLFormElement>) => {
        opts?.beforeSubmit?.(e);
        if (e.defaultPrevented) return;
        e.preventDefault();
        actions.handleFormSubmit(e.nativeEvent);
        opts?.afterSubmit?.(e);
      },
    }),
    [actions],
  );

  return { formProps };
}

export type { CollectionActions, CollectionData, SearchCollectionData };
