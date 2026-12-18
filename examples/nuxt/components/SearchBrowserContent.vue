<script setup lang="ts">
import type { AvailableFilter, ProductFilter } from "@shopify/hydrogen";
import {
  getSortByValue,
  getFilterRemovalUrl,
  isFilterInputActive,
  parseCollectionParams,
  serializeCollectionParams,
} from "@shopify/hydrogen";

import type { ProductCardData } from "~/components/ProductCard.vue";
import { useCollection, useCollectionActions, useCollectionForm } from "~/storefront/collection";
import { isPlainClick } from "~/utils/is-plain-click";

const props = defineProps<{
  term: string;
  totalCount: number;
  products: ProductCardData[];
  availableFilters: AvailableFilter[];
  searchPath: string;
}>();

const SORT_OPTIONS = [
  { label: "Relevance", value: getSortByValue("RELEVANCE", false) },
  { label: "Price, low to high", value: getSortByValue("PRICE", false) },
  { label: "Price, high to low", value: getSortByValue("PRICE", true) },
];

const state = useCollection();
const { toggleFilter, reset } = useCollectionActions();
const { formProps } = useCollectionForm();
const fProps = formProps();

// The search box's unsubmitted text. A re-render keeps it. A new store term (a submit, Back or
// Forward) replaces it, and so does a header search (see `discardDrafts`).
const queryDraft = ref(state.value.query);
watch(
  () => state.value.query,
  (query) => {
    queryDraft.value = query;
  },
);

const currentSortValue = computed(() => {
  const s = state.value;
  return s.sortKey === "PRICE"
    ? getSortByValue("PRICE", s.reverse)
    : getSortByValue("RELEVANCE", false);
});

const hasActiveFilters = computed(() => state.value.filters.length > 0);
const isLoading = computed(() => state.value.status === "loading");
const currentParams = computed(() => serializeCollectionParams(state.value));

function onSortChange(event: Event) {
  (event.target as HTMLSelectElement).form?.requestSubmit();
}

function onFilterChange(event: Event, filter: AvailableFilter) {
  const checkbox = event.target as HTMLInputElement;
  if (isMutuallyExclusive(filter) && checkbox.checked) {
    uncheckSiblings(checkbox);
  }
  checkbox.form?.requestSubmit();
}

function activePriceValue(bound: "min" | "max") {
  return state.value.filters.find((filter) => filter.price)?.price?.[bound] ?? "";
}

const router = useRouter();
const priceDraft = reactive({
  min: String(activePriceValue("min")),
  max: String(activePriceValue("max")),
});
let priceTimer: ReturnType<typeof setTimeout> | null = null;

function cancelPriceSubmit() {
  if (priceTimer !== null) clearTimeout(priceTimer);
  priceTimer = null;
}

for (const bound of ["min", "max"] as const) {
  watch(
    () => activePriceValue(bound),
    (value) => {
      const draft = priceDraft[bound];
      const matches = value === "" ? draft === "" : draft !== "" && Number(draft) === value;
      if (!matches) {
        cancelPriceSubmit();
        priceDraft[bound] = String(value);
      }
    },
    { flush: "sync" },
  );
}

// Discards an unsubmitted price, and shows the price bounds of `filters`.
function resetPriceDraft(filters: ProductFilter[]) {
  cancelPriceSubmit();
  const price = filters.find((filter) => filter.price)?.price;
  priceDraft.min = String(price?.min ?? "");
  priceDraft.max = String(price?.max ?? "");
}

function restoreHistoryPrice() {
  resetPriceDraft(parseCollectionParams(new URLSearchParams(window.location.search)).filters);
}

// A header search starts over, as a page load would: it discards the unsubmitted term and price,
// and stops a pending price submit. A search for the URL on screen doesn't navigate, so the
// navigation guard below doesn't see it. PredictiveSearchCombobox sends the event.
function discardDrafts() {
  queryDraft.value = state.value.query;
  resetPriceDraft(state.value.filters);
}

// The search term as the store and the server read it: the first `q`, trimmed. Vue Router's
// `query.q` is a new array for each navigation when `q` repeats.
function searchTerm(params: URLSearchParams) {
  return (params.get("q") ?? "").trim();
}

let removeNavigationGuard: (() => void) | undefined;
onMounted(() => {
  removeNavigationGuard = router.beforeEach((to, from) => {
    const toParams = new URL(to.fullPath, window.location.origin).searchParams;
    const fromParams = new URL(from.fullPath, window.location.origin).searchParams;
    const destination = parseCollectionParams(toParams);
    // A form-driven navigation already applied these bounds. Keep newer typing.
    if (
      to.path !== from.path ||
      searchTerm(toParams) !== searchTerm(fromParams) ||
      serializeCollectionParams(destination).toString() !== currentParams.value.toString()
    ) {
      // Reads the destination: `window.location` still has the URL before the navigation.
      resetPriceDraft(destination.filters);
    }
  });
  window.addEventListener("popstate", restoreHistoryPrice);
  window.addEventListener("header-search", discardDrafts);
});
onBeforeUnmount(() => {
  cancelPriceSubmit();
  removeNavigationGuard?.();
  window.removeEventListener("popstate", restoreHistoryPrice);
  window.removeEventListener("header-search", discardDrafts);
});

function removeFilter(event: MouseEvent, filter: ProductFilter) {
  if (!isPlainClick(event)) return;
  event.preventDefault();
  toggleFilter(filter, { history: "push" });
  resetPriceDraft(state.value.filters);
}

function clearAll(event: MouseEvent) {
  if (!isPlainClick(event)) return;
  event.preventDefault();
  reset({ history: "push" });
  resetPriceDraft(state.value.filters);
}

function onPriceInput(event: Event, bound: "min" | "max") {
  const input = event.target as HTMLInputElement;
  priceDraft[bound] = input.value;
  cancelPriceSubmit();
  const form = input.form;
  priceTimer = setTimeout(() => {
    priceTimer = null;
    if (form?.isConnected) form.requestSubmit();
  }, 350);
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

function isMutuallyExclusive(filter: AvailableFilter): boolean {
  return (
    filter.type === "BOOLEAN" ||
    filter.values.some((v) => {
      const entries = filterInputToParamEntries(v.input);
      return entries.length === 1 && entries[0]?.name === "filter.v.availability";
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
    if (min != null && max != null) return `$${min} – $${max}`;
  }
  return "Filter";
}

function filterRemovalHref(filter: ProductFilter): string {
  const removal = getFilterRemovalUrl(currentParams.value, filter);
  return removal === "?" ? props.searchPath : `${props.searchPath}&${removal.slice(1)}`;
}

function visibleValues(filter: AvailableFilter) {
  return filter.values.filter((v) => v.count > 0);
}

function visibleFilters(filters: AvailableFilter[]) {
  return filters.filter(
    (filter) => filter.type === "PRICE_RANGE" || visibleValues(filter).length > 0,
  );
}
</script>

<template>
  <main id="main-content" tabindex="-1" class="mx-auto max-w-[1480px] px-6 py-16 md:py-20">
    <!-- Header -->
    <header class="max-w-2xl">
      <h1 class="text-6xl font-black tracking-tight md:text-8xl">Search</h1>
      <p v-if="term" class="mt-6 text-base leading-relaxed text-black/70 md:text-lg">
        Results for "{{ term }}"
      </p>
      <p class="mt-3 text-sm text-black/50">
        {{ totalCount }} {{ totalCount === 1 ? "product" : "products" }}
      </p>
    </header>

    <!-- Search form: a submit sets the store's term and clears the filters. The sort stays. -->
    <form v-bind="fProps" method="get" action="/search" class="mt-8 flex max-w-xl gap-3">
      <input
        v-model="queryDraft"
        type="search"
        name="q"
        autocomplete="off"
        autocapitalize="off"
        :spellcheck="false"
        placeholder="Search products"
        class="min-w-0 flex-1 rounded border border-black/15 px-4 py-2 text-base"
      />
      <button
        type="submit"
        class="rounded bg-black px-5 py-2 text-sm font-semibold text-white hover:bg-black/80"
      >
        Search
      </button>
    </form>

    <!-- Empty state: no term -->
    <p v-if="!term" class="mt-12 text-lg text-black/60">Enter a search term to find products.</p>

    <!-- Browse form (with filters/sort/grid). It stays on the page with no results, so the
         customer can remove a filter. -->
    <form
      v-else
      v-bind="fProps"
      method="get"
      action="/search"
      class="mt-12 flex gap-12"
      @submit.capture="cancelPriceSubmit"
    >
      <!-- Keeps the term without JavaScript. It follows the store, so a change while a new term
           loads keeps the new term. -->
      <input v-if="state.query" type="hidden" name="q" :value="state.query" />

      <!-- Filter sidebar -->
      <aside v-if="availableFilters.length > 0" class="hidden w-60 shrink-0 md:block">
        <h2 class="text-sm font-semibold tracking-wider text-black/50 uppercase">Filters</h2>
        <div class="mt-6 space-y-8">
          <fieldset
            v-for="filter in visibleFilters(availableFilters)"
            :key="filter.id"
            :aria-busy="isLoading"
            :class="isLoading ? 'opacity-60' : undefined"
          >
            <legend class="text-sm font-semibold">{{ filter.label }}</legend>
            <div v-if="filter.type === 'PRICE_RANGE'" class="mt-3 flex items-center gap-2">
              <input
                type="number"
                name="filter.v.price.gte"
                min="0"
                step="any"
                placeholder="Min"
                aria-label="Minimum price"
                :value="priceDraft.min"
                class="min-w-0 rounded border border-black/15 px-3 py-1.5 text-sm"
                @input="onPriceInput($event, 'min')"
              />
              <span class="text-sm text-black/40">to</span>
              <input
                type="number"
                name="filter.v.price.lte"
                min="0"
                step="any"
                placeholder="Max"
                aria-label="Maximum price"
                :value="priceDraft.max"
                class="min-w-0 rounded border border-black/15 px-3 py-1.5 text-sm"
                @input="onPriceInput($event, 'max')"
              />
            </div>
            <div v-else-if="visibleValues(filter).length > 0" class="mt-3 space-y-2">
              <label
                v-for="value in visibleValues(filter)"
                :key="value.id"
                class="flex cursor-pointer items-center gap-2 text-sm"
              >
                <input
                  type="checkbox"
                  :name="filterInputToParamEntries(value.input)[0]?.name"
                  :value="filterInputToParamEntries(value.input)[0]?.value"
                  :checked="isFilterInputActive(state.filters, value.input)"
                  class="h-4 w-4 rounded border-black/20 disabled:cursor-not-allowed"
                  @change="onFilterChange($event, filter)"
                />
                <span :class="isFilterInputActive(state.filters, value.input) ? 'font-medium' : ''">
                  {{ value.label }}
                </span>
                <span class="ml-auto text-xs text-black/40">({{ value.count }})</span>
              </label>
            </div>
          </fieldset>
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

      <!-- Main content -->
      <div class="flex-1">
        <!-- Toolbar -->
        <div class="flex items-center justify-between border-b border-black/10 pb-4">
          <div class="flex items-center gap-4">
            <!-- A plain link: a click resets the store, and the href serves clicks without
                 JavaScript or with a modifier key. NuxtLink would navigate before the handler. -->
            <a
              v-if="hasActiveFilters"
              :href="searchPath"
              @click="clearAll"
              class="text-sm text-black/60 underline hover:text-black"
            >
              Clear all
            </a>
            <span role="status" aria-live="polite" aria-atomic="true" class="text-sm text-black/40">
              {{ isLoading ? "Updating..." : "" }}
            </span>
          </div>

          <label class="flex items-center gap-2 text-sm">
            <span class="text-black/60">Sort by</span>
            <select
              name="sort_by"
              :value="currentSortValue"
              :aria-busy="isLoading"
              :class="isLoading ? 'opacity-50' : undefined"
              class="rounded border border-black/15 bg-white px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
              @change="onSortChange"
            >
              <option v-for="option in SORT_OPTIONS" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </select>
          </label>
        </div>

        <!-- Active filter chips -->
        <div v-if="hasActiveFilters" class="mt-4 flex flex-wrap gap-2">
          <a
            v-for="filter in state.filters"
            :key="JSON.stringify(filter)"
            :href="filterRemovalHref(filter)"
            @click="removeFilter($event, filter)"
            class="inline-flex items-center gap-1.5 rounded-full bg-black/5 px-3 py-1 text-sm hover:bg-black/10"
          >
            {{ describeFilter(filter) }}
            <span aria-hidden="true">&times;</span>
          </a>
        </div>

        <!-- Product grid -->
        <section
          class="mt-8 grid grid-cols-2 gap-x-6 gap-y-12 transition-opacity duration-200 md:grid-cols-3"
          :class="isLoading ? 'opacity-50' : 'opacity-100'"
        >
          <ProductCard
            v-for="product in products"
            :key="product.handle"
            :product="product"
            context="search"
          />
        </section>

        <!-- Empty state: no results -->
        <div v-if="products.length === 0 && !isLoading" class="mt-16 text-center">
          <p class="text-lg text-black/60">No products found for "{{ term }}".</p>
          <a
            v-if="hasActiveFilters"
            :href="searchPath"
            @click="clearAll"
            class="mt-4 inline-block text-sm font-semibold underline"
          >
            Clear all filters
          </a>
        </div>
      </div>
    </form>
  </main>
</template>
