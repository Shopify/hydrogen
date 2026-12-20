import type { AvailableFilter, ProductFilter } from "@shopify/hydrogen";
import {
  createCollectionController,
  getFilterRemovalUrl,
  getSortByValue,
  isFilterInputActive,
  serializeCollectionParams,
} from "@shopify/hydrogen";
import { A, useBeforeLeave, useIsRouting, useLocation, useNavigate } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";

import { ProductCard, type ProductCardData } from "./ProductCard";

const SORT_OPTIONS = [
  { label: "Featured", value: getSortByValue("COLLECTION_DEFAULT", false) },
  { label: "Best selling", value: getSortByValue("BEST_SELLING", false) },
  { label: "Alphabetically, A-Z", value: getSortByValue("TITLE", false) },
  { label: "Alphabetically, Z-A", value: getSortByValue("TITLE", true) },
  { label: "Price, low to high", value: getSortByValue("PRICE", false) },
  { label: "Price, high to low", value: getSortByValue("PRICE", true) },
  { label: "Date, old to new", value: getSortByValue("CREATED", false) },
  { label: "Date, new to old", value: getSortByValue("CREATED", true) },
];

function onSortChange(event: Event) {
  (event.target as HTMLSelectElement).form?.requestSubmit();
}

function uncheckSiblings(checkbox: HTMLInputElement) {
  const form = checkbox.form;
  if (!form) return;
  for (const el of form.elements) {
    if (
      el instanceof HTMLInputElement &&
      el !== checkbox &&
      el.name === checkbox.name &&
      el.type === "checkbox"
    ) {
      el.checked = false;
    }
  }
}

// A plain left click runs the store action. Other clicks, and no JavaScript, follow the link.
function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function describeFilter(filter: ProductFilter): string {
  if (filter.tag) return filter.tag;
  if (filter.productType) return filter.productType;
  if (filter.productVendor) return filter.productVendor;
  if (filter.available != null) return filter.available ? "In stock" : "Out of stock";
  if (filter.variantOption) return `${filter.variantOption.name}: ${filter.variantOption.value}`;
  if (filter.price) {
    const { min, max } = filter.price;
    if (min != null && max == null) return `$${min}+`;
    if (max != null && min == null) return `Up to $${max}`;
    if (min != null && max != null) return `$${min} - $${max}`;
  }
  return "Filter";
}

function visibleValues(filter: AvailableFilter) {
  return filter.values.filter((value) => value.count > 0);
}

function visibleFilters(filters: AvailableFilter[]) {
  return filters.filter(
    (filter) => filter.type === "PRICE_RANGE" || visibleValues(filter).length > 0,
  );
}

export function CollectionBrowser(props: {
  title: string;
  description: string | null;
  id: string;
  handle: string;
  dataSearch: string;
  products: ProductCardData[];
  availableFilters: AvailableFilter[];
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const isRouting = useIsRouting();
  const data = () => ({
    id: props.id,
    handle: props.handle,
    productsCount: props.products.length,
    dataSearch: props.dataSearch,
  });
  let priceTimer: ReturnType<typeof setTimeout> | undefined;
  let isBrowseNavigation = false;
  let form: HTMLFormElement | undefined;

  // The controller sends the collection view event on the first `update()` and for each new
  // handle, and an update event for each filter or sort change.
  const controller = createCollectionController({
    data: data(),
    urlSearch: location.search,
    navigate: (search, strategy) => {
      const destination = `${location.pathname}${search}`;
      const returnsToCurrentUrl =
        isRouting() && destination === `${location.pathname}${location.search}${location.hash}`;
      isBrowseNavigation = true;
      try {
        navigate(destination, {
          replace: strategy === "replace",
          scroll: false,
          // A fresh state makes this supersede an in-flight request instead of a router no-op.
          ...(returnsToCurrentUrl ? { state: { ...location.state } } : {}),
        });
      } finally {
        isBrowseNavigation = false;
      }
    },
  });
  const [state, setState] = createSignal(controller.store.getState());
  onCleanup(controller.store.subscribe(setState));

  // Runs on the client after mount, and again for each new URL or loader data.
  createEffect(
    on([() => location.search, data], ([urlSearch, next]) =>
      controller.update({ urlSearch, data: next }),
    ),
  );
  onCleanup(() => controller.destroy());

  const priceMin = createMemo(
    () => state().filters.find((filter) => filter.price)?.price?.min ?? "",
  );
  const priceMax = createMemo(
    () => state().filters.find((filter) => filter.price)?.price?.max ?? "",
  );

  function cancelPriceSubmit() {
    clearTimeout(priceTimer);
    priceTimer = undefined;
  }

  // Discards an unsubmitted price, and shows the price bounds of the store.
  function resetPriceDraft() {
    cancelPriceSubmit();
    const price = controller.store.getState().filters.find((filter) => filter.price)?.price;
    const bounds = [
      ["filter.v.price.gte", price?.min],
      ["filter.v.price.lte", price?.max],
    ] as const;
    for (const [name, value] of bounds) {
      const input = form?.elements.namedItem(name);
      if (input instanceof HTMLInputElement) input.value = String(value ?? "");
    }
  }

  useBeforeLeave(() => {
    if (!isBrowseNavigation) cancelPriceSubmit();
  });
  onCleanup(cancelPriceSubmit);

  createEffect(on(() => [activePriceValue("min"), activePriceValue("max")], cancelPriceSubmit));

  function formProps() {
    return {
      onSubmit: (event: SubmitEvent) => {
        cancelPriceSubmit();
        event.preventDefault();
        controller.store.handleFormSubmit(event);
      },
    };
  }

  function removeFilter(event: MouseEvent, filter: ProductFilter) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    controller.store.toggleFilter(filter, { history: "push" });
    resetPriceDraft();
  }

  function clearAll(event: MouseEvent) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    controller.store.reset({ history: "push" });
    resetPriceDraft();
  }

  function onFilterChange(event: Event, filter: AvailableFilter) {
    const checkbox = event.target as HTMLInputElement;
    if (isMutuallyExclusive(filter) && checkbox.checked) {
      uncheckSiblings(checkbox);
    }
    checkbox.form?.requestSubmit();
  }

  function activePriceValue(bound: "min" | "max") {
    return bound === "min" ? priceMin() : priceMax();
  }

  function onPriceInput(event: InputEvent & { currentTarget: HTMLInputElement }) {
    cancelPriceSubmit();
    const form = event.currentTarget.form;
    priceTimer = setTimeout(() => {
      priceTimer = undefined;
      form?.requestSubmit();
    }, 350);
  }

  function isMutuallyExclusive(filter: AvailableFilter): boolean {
    return (
      filter.type === "BOOLEAN" ||
      filter.values.some((value) => {
        const entries = filterInputToParamEntries(value.input);
        return entries.length === 1 && entries[0].name === "filter.v.availability";
      })
    );
  }

  function filterInputToParamEntries(input: string): Array<{ name: string; value: string }> {
    let filter: ProductFilter;
    try {
      filter = JSON.parse(input) as ProductFilter;
    } catch {
      return [];
    }
    return Array.from(
      serializeCollectionParams({ filters: [filter], sortKey: undefined, reverse: false }),
      ([name, value]) => ({ name, value }),
    );
  }

  const currentSortValue = createMemo(() => {
    const sortKey = state().sortKey;
    return sortKey !== undefined
      ? getSortByValue(sortKey, state().reverse)
      : getSortByValue("COLLECTION_DEFAULT", false);
  });
  const hasActiveFilters = createMemo(() => state().filters.length > 0);
  const isLoading = createMemo(() => state().status === "loading");
  const currentParams = createMemo(() => serializeCollectionParams(state()));
  const collectionPath = () => location.pathname;

  function filterRemovalHref(filter: ProductFilter): string {
    const removal = getFilterRemovalUrl(currentParams(), filter);
    return removal === "?" ? collectionPath() : `${collectionPath()}${removal}`;
  }

  return (
    <main class="mx-auto max-w-[1480px] px-6 py-16 md:py-20">
      <header class="max-w-2xl">
        <h1 class="text-6xl font-black tracking-tight md:text-8xl">{props.title}</h1>
        <Show when={props.description}>
          <p class="mt-6 text-base leading-relaxed text-black/70 md:text-lg">{props.description}</p>
        </Show>
        <p class="mt-3 text-sm text-black/50">
          {props.products.length} {props.products.length === 1 ? "product" : "products"}
        </p>
      </header>

      <div class="mt-12">
        <form
          ref={form}
          {...formProps()}
          method="get"
          action={collectionPath()}
          class="flex gap-12"
        >
          <Show when={props.availableFilters.length > 0}>
            {/* Key on the handle, so an unsubmitted price or checkbox from the last collection does
                not stay in the form. */}
            <Show when={props.handle} keyed>
              {(_handle) => (
                <aside class="hidden w-60 shrink-0 md:block">
                  <h2 class="text-sm font-semibold tracking-wider text-black/50 uppercase">
                    Filters
                  </h2>
                  <div class="mt-6 space-y-8">
                    <For each={visibleFilters(props.availableFilters).map((filter) => filter.id)}>
                      {(filterId) => (
                        <Show
                          when={props.availableFilters.find((filter) => filter.id === filterId)}
                        >
                          {(filter) => (
                            <fieldset
                              aria-busy={isLoading()}
                              class={isLoading() ? "opacity-60" : undefined}
                            >
                              <legend class="text-sm font-semibold">{filter().label}</legend>
                              <Show
                                when={filter().type === "PRICE_RANGE"}
                                fallback={
                                  <div class="mt-3 space-y-2">
                                    <For each={visibleValues(filter()).map((value) => value.id)}>
                                      {(valueId) => (
                                        <Show
                                          when={filter().values.find(
                                            (value) => value.id === valueId,
                                          )}
                                        >
                                          {(value) => (
                                            <Show
                                              when={filterInputToParamEntries(value().input)[0]}
                                            >
                                              {(filterEntry) => (
                                                <label class="flex cursor-pointer items-center gap-2 text-sm">
                                                  <input
                                                    type="checkbox"
                                                    name={filterEntry().name}
                                                    value={filterEntry().value}
                                                    checked={isFilterInputActive(
                                                      state().filters,
                                                      value().input,
                                                    )}
                                                    class="h-4 w-4 rounded border-black/20"
                                                    onChange={(event) =>
                                                      onFilterChange(event, filter())
                                                    }
                                                  />
                                                  <span
                                                    class={
                                                      isFilterInputActive(
                                                        state().filters,
                                                        value().input,
                                                      )
                                                        ? "font-medium"
                                                        : ""
                                                    }
                                                  >
                                                    {value().label}
                                                  </span>
                                                  <span class="ml-auto text-xs text-black/40">
                                                    ({value().count})
                                                  </span>
                                                </label>
                                              )}
                                            </Show>
                                          )}
                                        </Show>
                                      )}
                                    </For>
                                  </div>
                                }
                              >
                                <div class="mt-3 flex items-center gap-2">
                                  <input
                                    type="number"
                                    name="filter.v.price.gte"
                                    min="0"
                                    step="any"
                                    placeholder="Min"
                                    aria-label="Minimum price"
                                    value={activePriceValue("min")}
                                    class="min-w-0 rounded border border-black/15 px-3 py-1.5 text-sm"
                                    onInput={onPriceInput}
                                  />
                                  <span class="text-sm text-black/40">to</span>
                                  <input
                                    type="number"
                                    name="filter.v.price.lte"
                                    min="0"
                                    step="any"
                                    placeholder="Max"
                                    aria-label="Maximum price"
                                    value={activePriceValue("max")}
                                    class="min-w-0 rounded border border-black/15 px-3 py-1.5 text-sm"
                                    onInput={onPriceInput}
                                  />
                                </div>
                              </Show>
                            </fieldset>
                          )}
                        </Show>
                      )}
                    </For>
                  </div>
                  <noscript>
                    <button
                      type="submit"
                      class="mt-8 w-full rounded bg-black px-4 py-2 text-sm font-semibold text-white hover:bg-black/80"
                    >
                      Apply
                    </button>
                  </noscript>
                </aside>
              )}
            </Show>
          </Show>

          <div class="flex-1">
            <div class="flex items-center justify-between border-b border-black/10 pb-4">
              <div class="flex items-center gap-4">
                <Show when={hasActiveFilters()}>
                  <A
                    href={collectionPath()}
                    class="text-sm text-black/60 underline hover:text-black"
                    onClick={clearAll}
                  >
                    Clear all
                  </A>
                </Show>
                <span
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                  class="text-sm text-black/40"
                >
                  {isLoading() ? "Updating..." : ""}
                </span>
              </div>

              <label class="flex items-center gap-2 text-sm">
                <span class="text-black/60">Sort by</span>
                <select
                  name="sort_by"
                  value={currentSortValue()}
                  aria-busy={isLoading()}
                  class="rounded border border-black/15 bg-white px-3 py-1.5 text-sm font-medium"
                  classList={{ "opacity-50": isLoading() }}
                  onChange={onSortChange}
                >
                  <For each={SORT_OPTIONS}>
                    {(option) => <option value={option.value}>{option.label}</option>}
                  </For>
                </select>
              </label>
            </div>

            <Show when={hasActiveFilters()}>
              <div class="mt-4 flex flex-wrap gap-2">
                <For each={state().filters}>
                  {(filter) => (
                    <A
                      href={filterRemovalHref(filter)}
                      onClick={(event) => removeFilter(event, filter)}
                      class="inline-flex items-center gap-1.5 rounded-full bg-black/5 px-3 py-1 text-sm hover:bg-black/10"
                    >
                      {describeFilter(filter)}
                      <span aria-hidden="true">x</span>
                    </A>
                  )}
                </For>
              </div>
            </Show>

            <section
              class={
                isLoading()
                  ? "mt-8 grid grid-cols-2 gap-x-6 gap-y-12 opacity-50 transition-opacity duration-200 md:grid-cols-3"
                  : "mt-8 grid grid-cols-2 gap-x-6 gap-y-12 opacity-100 transition-opacity duration-200 md:grid-cols-3"
              }
            >
              <For each={props.products}>
                {(product) => <ProductCard product={product} context="collection" />}
              </For>
            </section>

            <Show when={props.products.length === 0 && !isLoading()}>
              <div class="mt-16 text-center">
                <p class="text-lg text-black/60">No products found matching your filters.</p>
                <Show when={hasActiveFilters()}>
                  <A
                    href={collectionPath()}
                    class="mt-4 inline-block text-sm font-semibold underline"
                    onClick={clearAll}
                  >
                    Clear all filters
                  </A>
                </Show>
              </div>
            </Show>
          </div>
        </form>
      </div>
    </main>
  );
}
