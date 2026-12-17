import {
  computed,
  defineComponent,
  inject,
  onMounted,
  onUnmounted,
  provide,
  shallowRef,
  watch,
  type ComputedRef,
  type InjectionKey,
  type PropType,
  type ShallowRef,
} from "vue";

import {
  createPredictiveSearchFormRegister,
  createPredictiveSearchStore,
  getPredictiveSearchFormAttributes,
  readPredictiveSearchFormTerm,
  type CreatePredictiveSearchStoreOptions,
  type PredictiveSearchActions,
  type PredictiveSearchData,
  type PredictiveSearchState,
  type PredictiveSearchStore,
} from "../core/predictive-search";
import { PREDICTIVE_SEARCH_API_PATH } from "../core/predictive-search/constants";
import {
  isFormElement,
  isSameTabGetSubmission,
  navigateFromSearchForm,
} from "../core/predictive-search/navigate";
import { applyI18nPathPrefix } from "../core/standard-routes/path";
import type {
  PredictiveSearchLimitScope,
  PredictiveSearchType,
  SearchableField,
  SearchUnavailableProductsType,
} from "../graphql/generated/storefront-api-types";
import { useLocalePathPrefix } from "./locale";

const CONFIG_ARRAY_SEPARATOR = "\0";

type PredictiveSearchContextValue = {
  storeRef: ShallowRef<PredictiveSearchStore>;
  searchActionRef: ComputedRef<string>;
};

const PredictiveSearchKey: InjectionKey<PredictiveSearchContextValue> = Symbol("PredictiveSearch");

export type { PredictiveSearchActions };

/**
 * Options for the form props function of the predictive search form composable.
 *
 * Accepts any form attribute. Attributes that you pass override the default action, method, and role.
 */
export type PredictiveSearchFormPropsOptions = {
  /** Set to `true` to cancel the native submission and run a client-side search with the submitted term. */
  preventDefault?: boolean;
  /** Runs on submit with the submit event and the search term. Calling preventDefault on the event cancels the native submission and the client-side search. */
  onSubmit?: (event: SubmitEvent, term: string) => void;
  onNavigate?: never;
  [key: string]: unknown;
};

/**
 * Options for the form props function when the form opens the search page with your router on submit. You cannot pass `onSubmit` or `preventDefault` together with `onNavigate`.
 *
 * Accepts any form attribute. Attributes that you pass override the default action, method, and role.
 */
export type PredictiveSearchFormNavigateOptions = {
  /**
   * Opens the search page with your router, in place of a browser GET submission in the current
   * tab, and sends Shopify's `shopify:search:update` event. A POST submission or another target,
   * also from the button's `formmethod` or `formtarget` or from `<base target>`, stays with the
   * browser. Gets the URL of the GET submission: the clicked submit button's `formaction`, or else
   * the form's action, with the form fields, the button's name and value, and the trimmed term in
   * `q`. Return your router's navigation promise, if any. The event starts at the form before
   * `onNavigate` runs when the Standard Events module is loaded, and otherwise after the module
   * loads, from the document when the form is gone.
   */
  onNavigate: (url: string) => unknown;
  preventDefault?: never;
  onSubmit?: never;
  [key: string]: unknown;
};

/** Options for the query input attributes that the register function returns. */
export type PredictiveSearchQueryInputPropsOptions = {
  /** Runs on input with the input event and the input value. Calling preventDefault on the event skips the automatic search. */
  onInput?: (event: Event, term: string) => void;
  [key: string]: unknown;
};

/** Functions that build a predictive search form that works without JavaScript. */
export type PredictiveSearchFormResult = {
  /** Returns the form attributes, including the search action and a submit handler. */
  formProps(
    options?: PredictiveSearchFormPropsOptions | PredictiveSearchFormNavigateOptions,
  ): Record<string, unknown>;
  /** Returns the query input attributes, including an input handler that searches on every input event. The function accepts only the `query` field and throws for any other field name. */
  register: (
    field: "query",
    options?: PredictiveSearchQueryInputPropsOptions,
  ) => Record<string, unknown>;
};

/**
 * Creates a predictive search store and shares the store with the predictive search composables in the default slot.
 *
 * The provider connects the store on mount and destroys the store on unmount. A change to a store option prop replaces the store with a new one. The provider compares the types and searchable fields arrays by their values.
 *
 * Below a locale provider, the provider puts the endpoint and the search action under the locale's path prefix when they start with `/`, so results and the search page stay in the customer's locale.
 *
 * The provider throws when neither the fetch prop nor a global fetch function exists.
 *
 * @throws {Error} When neither the fetch prop nor a global fetch function exists.
 * @publicDocs
 */
export const PredictiveSearchProvider = defineComponent({
  name: "PredictiveSearchProvider",
  props: {
    predictiveSearchEndpoint: { type: String, default: undefined },
    searchAction: { type: String, default: undefined },
    debounceInMs: { type: Number, default: undefined },
    minTermLength: { type: Number, default: undefined },
    fetch: { type: Function as PropType<typeof globalThis.fetch>, default: undefined },
    limit: { type: Number, default: undefined },
    limitScope: { type: String as PropType<PredictiveSearchLimitScope>, default: undefined },
    types: { type: Array as PropType<PredictiveSearchType[]>, default: undefined },
    searchableFields: { type: Array as PropType<SearchableField[]>, default: undefined },
    unavailableProducts: {
      type: String as PropType<SearchUnavailableProductsType>,
      default: undefined,
    },
  },
  setup(props, { slots }) {
    const pathPrefix = useLocalePathPrefix();
    const endpoint = computed(() =>
      applyI18nPathPrefix(
        props.predictiveSearchEndpoint ?? PREDICTIVE_SEARCH_API_PATH,
        pathPrefix.value,
      ),
    );
    // `getPredictiveSearchFormAttributes` owns the default search page path.
    const searchActionRef = computed(() =>
      applyI18nPathPrefix(
        getPredictiveSearchFormAttributes(props.searchAction).action,
        pathPrefix.value,
      ),
    );

    function buildStoreOptions(): CreatePredictiveSearchStoreOptions {
      return {
        predictiveSearchEndpoint: endpoint.value,
        debounceInMs: props.debounceInMs,
        minTermLength: props.minTermLength,
        fetch: props.fetch as typeof globalThis.fetch | undefined,
        limit: props.limit,
        limitScope: props.limitScope,
        types: props.types,
        searchableFields: props.searchableFields,
        unavailableProducts: props.unavailableProducts,
      };
    }

    const storeRef = shallowRef<PredictiveSearchStore>(
      createPredictiveSearchStore(buildStoreOptions()),
    );

    provide(PredictiveSearchKey, { storeRef, searchActionRef });

    watch(
      () => [
        endpoint.value,
        props.debounceInMs,
        props.minTermLength,
        props.fetch,
        props.limit,
        props.limitScope,
        getArrayKey(props.types),
        getArrayKey(props.searchableFields),
        props.unavailableProducts,
      ],
      () => {
        storeRef.value.destroy();
        storeRef.value = createPredictiveSearchStore(buildStoreOptions());
        storeRef.value.connect();
      },
    );

    onMounted(() => {
      storeRef.value.connect();
    });

    onUnmounted(() => {
      storeRef.value.destroy();
    });

    return () => slots.default?.();
  },
});

function getArrayKey(values: readonly string[] | undefined): string {
  return values?.join(CONFIG_ARRAY_SEPARATOR) ?? "";
}

function useRequiredContext(composableName: string): PredictiveSearchContextValue {
  const context = inject(PredictiveSearchKey, null);
  if (!context) {
    throw new Error(`${composableName} must be used inside a <PredictiveSearchProvider>.`);
  }
  return context;
}

/**
 * Returns the predictive search state as a read-only shallow ref that updates when the state changes.
 *
 * With a selector, the ref holds the selected value and updates only when that value changes.
 * The composable compares values by reference unless you pass an equality function.
 *
 * @throws {Error} When you call it outside a PredictiveSearchProvider.
 * @publicDocs
 */
export function usePredictiveSearch<
  TData extends PredictiveSearchData = PredictiveSearchData,
>(): Readonly<ShallowRef<PredictiveSearchState<TData>>>;
export function usePredictiveSearch<
  TData extends PredictiveSearchData = PredictiveSearchData,
  S = PredictiveSearchState<TData>,
>(
  selector: (state: PredictiveSearchState<TData>) => S,
  isEqual?: (a: S, b: S) => boolean,
): Readonly<ShallowRef<S>>;
export function usePredictiveSearch<
  TData extends PredictiveSearchData = PredictiveSearchData,
  S = PredictiveSearchState<TData>,
>(
  selector?: (state: PredictiveSearchState<TData>) => S,
  isEqual?: (a: S, b: S) => boolean,
): Readonly<ShallowRef<PredictiveSearchState<TData> | S>> {
  const { storeRef } = useRequiredContext("usePredictiveSearch");
  const resolve = selector ?? ((state: PredictiveSearchState<TData>) => state as unknown as S);
  const selected = shallowRef<PredictiveSearchState<TData> | S>(
    resolve((storeRef.value as PredictiveSearchStore<TData>).getState()),
  );

  watch(
    () => storeRef.value,
    (store, _, onCleanup) => {
      const typedStore = store as PredictiveSearchStore<TData>;
      selected.value = resolve(typedStore.getState());

      const unsubscribe = typedStore.subscribe(() => {
        const next = resolve(typedStore.getState());
        if (isEqual && selector) {
          if (isEqual(selected.value as S, next)) return;
        }
        selected.value = next;
      });

      onCleanup(unsubscribe);
    },
    { immediate: true },
  );

  return selected as Readonly<ShallowRef<PredictiveSearchState<TData> | S>>;
}

/**
 * Returns methods that search and clear results in the provider's current store.
 *
 * After a store option prop change replaces the store, the methods act on the new store.
 *
 * @throws {Error} When you call it outside a PredictiveSearchProvider.
 * @publicDocs
 */
export function usePredictiveSearchActions(): PredictiveSearchActions {
  const { storeRef } = useRequiredContext("usePredictiveSearchActions");

  return {
    search: (term) => storeRef.value.search(term),
    clear: () => storeRef.value.clear(),
  };
}

/**
 * Returns functions that build a predictive search form that works without JavaScript.
 *
 * The form props function returns the form attributes. The register function returns the query input attributes and searches on every input event.
 * Both functions accept a callback that receives the event and the search term. Calling preventDefault on the event cancels the automatic behavior.
 *
 * @throws {Error} When you call it outside a PredictiveSearchProvider.
 * @publicDocs
 */
export function usePredictiveSearchForm(): PredictiveSearchFormResult {
  const { storeRef, searchActionRef } = useRequiredContext("usePredictiveSearchForm");
  const coreRegister = createPredictiveSearchFormRegister();

  function register(
    field: "query",
    options: PredictiveSearchQueryInputPropsOptions = {},
  ): Record<string, unknown> {
    const { onInput, ...attributes } = options;
    const coreAttributes = coreRegister(field);

    return {
      ...attributes,
      ...coreAttributes,
      onInput: (event: Event) => {
        const term = (event.target as HTMLInputElement).value;
        onInput?.(event, term);
        if (event.defaultPrevented) return;
        void storeRef.value.search(term);
      },
    };
  }

  function formProps(
    options: PredictiveSearchFormPropsOptions | PredictiveSearchFormNavigateOptions = {},
  ): Record<string, unknown> {
    const { onSubmit, onNavigate, preventDefault, ...attributes } = options;

    return {
      ...getPredictiveSearchFormAttributes(searchActionRef.value),
      ...attributes,
      onSubmit: (event: SubmitEvent) => {
        const form = event.currentTarget;
        // Spread on an element that isn't a form, the native submission goes on.
        if (!isFormElement(form)) return;
        if (onNavigate) {
          if (event.defaultPrevented || !isSameTabGetSubmission(form, event.submitter)) return;
          event.preventDefault();
          return navigateFromSearchForm(form, onNavigate, event.submitter);
        }
        const term = readPredictiveSearchFormTerm(new FormData(form));
        onSubmit?.(event, term);
        if (event.defaultPrevented) return;
        if (!preventDefault) return;
        event.preventDefault();
        void storeRef.value.search(term);
      },
    };
  }

  return { formProps, register };
}
