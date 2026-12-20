import {
  formatMoney,
  getFilterRemovalUrl,
  getSortByValue,
  isFilterInputActive,
  parseCollectionParams,
  serializeCollectionParams,
  type CollectionState,
  type MoneyV2,
  type ProductFilter,
} from "@shopify/hydrogen";
import { useCollection, useCollectionActions, useCollectionForm } from "@shopify/hydrogen/react";
import { useEffect, useId, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { Link, useFetcher, useLocation } from "react-router";

import { DEFAULT_MONEY_LOCALE, formatPrice } from "~/lib/money";

export type SortOption = {
  label: string;
  value: string;
};

export const COLLECTION_SORT_OPTIONS: SortOption[] = [
  { label: "Featured", value: getSortByValue("COLLECTION_DEFAULT", false) },
  { label: "Best selling", value: getSortByValue("BEST_SELLING", false) },
  { label: "Alphabetically, A–Z", value: getSortByValue("TITLE", false) },
  { label: "Alphabetically, Z–A", value: getSortByValue("TITLE", true) },
  { label: "Price, low to high", value: getSortByValue("PRICE", false) },
  { label: "Price, high to low", value: getSortByValue("PRICE", true) },
  { label: "Date, old to new", value: getSortByValue("CREATED", false) },
  { label: "Date, new to old", value: getSortByValue("CREATED", true) },
];

export const SEARCH_SORT_OPTIONS: SortOption[] = [
  { label: "Relevance", value: getSortByValue("RELEVANCE", false) },
  { label: "Price, low to high", value: getSortByValue("PRICE", false) },
  { label: "Price, high to low", value: getSortByValue("PRICE", true) },
];

export type BrowseFilterValue = {
  id: string;
  label: string;
  count: number;
  input?: string | null;
  swatch?: {
    color?: string | null;
    image?: {
      previewImage?: {
        url?: string | null;
        altText?: string | null;
      } | null;
    } | null;
  } | null;
};

export type BrowseFilter = {
  id: string;
  label: string;
  type?: string | null;
  presentation?: string | null;
  values: readonly BrowseFilterValue[];
};

export type BrowsePageInfo = {
  hasNextPage: boolean;
  endCursor?: string | null;
};

type LoadMoreResponse<T> = {
  products: readonly T[];
  pageInfo: BrowsePageInfo;
  dataSearch: string;
};

const FILTER_DRAWER_ID = "collection-filter-drawer";
const PRICE_MIN_PARAM = "filter.v.price.gte";
const PRICE_MAX_PARAM = "filter.v.price.lte";

function supportsDialogCommands(): boolean {
  if (typeof HTMLButtonElement === "undefined") return false;
  return (
    "command" in HTMLButtonElement.prototype && "commandForElement" in HTMLButtonElement.prototype
  );
}

function openDialogFallback(id: string): void {
  if (supportsDialogCommands() || typeof document === "undefined") return;
  const dialog = document.getElementById(id);
  if (dialog instanceof HTMLDialogElement && !dialog.open) dialog.showModal();
}

function closeDialog(id: string): void {
  if (typeof document === "undefined") return;
  const dialog = document.getElementById(id);
  if (dialog instanceof HTMLDialogElement) dialog.close();
}

function requestFormSubmit(event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) {
  event.currentTarget.form?.requestSubmit();
}

function currentSortValue(state: CollectionState): string | undefined {
  return state.sortKey ? getSortByValue(state.sortKey, state.reverse) : undefined;
}

function filterValueInputParamEntries(input: string): Array<{ name: string; value: string }> {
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

function hiddenInputsFromParams(params: URLSearchParams, exclude = new Set<string>()) {
  return Array.from(params).flatMap(([name, value], index) => {
    if (exclude.has(name)) return [];
    return <input key={`${name}-${value}-${index}`} type="hidden" name={name} value={value} />;
  });
}

// Keeps the term without JavaScript. It follows the store, so a change while a new term loads
// keeps the new term.
function SearchTermInput() {
  const { query } = useCollection();
  return query ? <input type="hidden" name="q" value={query} /> : null;
}

function activeFilterParams(state: CollectionState) {
  return serializeCollectionParams({ filters: state.filters, sortKey: undefined, reverse: false });
}

function buildPathWithRemoval(basePath: string, removal: string): string {
  if (removal === "?") return basePath;

  const [pathname, existingSearch = ""] = basePath.split("?");
  const params = new URLSearchParams(existingSearch);
  const removalParams = new URLSearchParams(removal.startsWith("?") ? removal.slice(1) : removal);

  for (const [name, value] of removalParams) params.append(name, value);

  const search = params.toString();
  return search ? `${pathname}?${search}` : pathname;
}

function priceFilter(state: CollectionState) {
  return state.filters.find((filter) => filter.price != null)?.price;
}

function money(amount: number, currencyCode: string): MoneyV2 {
  return { amount: String(amount), currencyCode };
}

function describeFilter(filter: ProductFilter, currencyCode: string): string {
  if (filter.available != null) return filter.available ? "In stock" : "Out of stock";
  if (filter.productType) return filter.productType;
  if (filter.productVendor) return filter.productVendor;
  if (filter.tag) return filter.tag;
  if (filter.variantOption) return filter.variantOption.value ?? filter.variantOption.name;
  if (filter.productMetafield) return filter.productMetafield.value ?? filter.productMetafield.key;
  if (filter.variantMetafield) return filter.variantMetafield.value ?? filter.variantMetafield.key;
  if (filter.taxonomyMetafield) return filter.taxonomyMetafield.value;
  if (filter.category) return filter.category.id;
  if (filter.price) {
    const min = filter.price.min;
    const max = filter.price.max;
    if (min != null && max != null) {
      return `${formatPrice(money(min, currencyCode))} – ${formatPrice(money(max, currencyCode))}`;
    }
    if (min != null) return `From ${formatPrice(money(min, currencyCode))}`;
    if (max != null) return `Up to ${formatPrice(money(max, currencyCode))}`;
  }
  return "Filter";
}

// Prefer the Storefront API label, such as a category name instead of its taxonomy ID.
// Price chips keep describeFilter because they show the selected range.
function filterLabel(
  filter: ProductFilter,
  availableFilters: readonly BrowseFilter[],
  currencyCode: string,
): string {
  for (const group of availableFilters) {
    if (group.type === "PRICE_RANGE") continue;
    const match = group.values.find(
      (value) => value.input && isFilterInputActive([filter], value.input),
    );
    if (match) return match.label;
  }
  return describeFilter(filter, currencyCode);
}

function activeValueCount(filter: BrowseFilter, state: CollectionState): number {
  if (filter.type === "PRICE_RANGE") return priceFilter(state) ? 1 : 0;
  return filter.values.filter(
    (value) => value.input && isFilterInputActive(state.filters, value.input),
  ).length;
}

function isSwatchFilter(filter: BrowseFilter): boolean {
  return (
    filter.presentation === "SWATCH" ||
    filter.values.some((value) => value.swatch?.color || value.swatch?.image?.previewImage?.url)
  );
}

function isMutuallyExclusive(filter: BrowseFilter, inputName: string): boolean {
  return filter.type === "BOOLEAN" || inputName === "filter.v.availability";
}

function uncheckSiblings(input: HTMLInputElement) {
  const form = input.form;
  if (!form) return;
  for (const candidate of form.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    if (candidate !== input && candidate.name === input.name) candidate.checked = false;
  }
}

function CheckIcon() {
  return (
    <svg
      className="filter-check-icon"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function FacetGroup({
  filter,
  state,
  currencyCode,
}: {
  filter: BrowseFilter;
  state: CollectionState;
  currencyCode: string;
}) {
  const selectedCount = activeValueCount(filter, state);
  const labelId = useId();

  return (
    <details className="group block" open>
      <summary className="marker-hidden text-on-surface flex w-full cursor-pointer items-center justify-between py-4 text-sm font-medium motion-safe:transition motion-safe:active:scale-[0.97]">
        <span className="inline-flex items-center gap-1.5" aria-hidden="true">
          <span id={labelId} aria-hidden="true">
            {filter.label}
          </span>
          {selectedCount > 0 ? (
            <span
              className="bg-interactive text-interactive-text inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-xs font-medium"
              aria-hidden="true"
            >
              {selectedCount}
            </span>
          ) : null}
        </span>
        <span className="sr-only">
          {selectedCount > 0 ? `${filter.label}, ${selectedCount} selected` : filter.label}
        </span>
        <span
          className="inline-flex size-4 shrink-0 items-center justify-center group-open:rotate-180 motion-safe:transition-transform motion-safe:duration-200"
          aria-hidden="true"
        >
          <img src="/icons/icon-chevron-down.svg" alt="" className="size-4" />
        </span>
      </summary>
      <div className="pb-4">
        <FacetBody filter={filter} state={state} labelId={labelId} currencyCode={currencyCode} />
      </div>
    </details>
  );
}

function ListFacet({
  filter,
  state,
  labelId,
}: {
  filter: BrowseFilter;
  state: CollectionState;
  labelId: string;
}) {
  const id = useId();
  const values = filter.values.flatMap((value) => {
    if (!value.input) return [];
    const entries = filterValueInputParamEntries(value.input);
    if (entries.length !== 1) return [];
    const [{ name, value: paramValue }] = entries;
    const isActive = isFilterInputActive(state.filters, value.input);
    const valueId = `${id}-${encodeURIComponent(value.id)}`;

    return (
      <li key={value.id}>
        <label
          data-testid="facet-option"
          className="min-h-touch-target text-on-surface flex cursor-pointer items-center gap-2 py-1 text-sm motion-safe:transition-transform motion-safe:active:scale-[0.97]"
        >
          <input
            type="checkbox"
            name={name}
            value={paramValue}
            checked={isActive}
            aria-labelledby={`${valueId}-label`}
            aria-describedby={`${valueId}-count`}
            className="sr-only"
            onChange={(event) => {
              if (event.currentTarget.checked && isMutuallyExclusive(filter, name)) {
                uncheckSiblings(event.currentTarget);
              }
              requestFormSubmit(event);
            }}
          />
          <span className="filter-checkbox shrink-0">
            <CheckIcon />
          </span>
          <span id={`${valueId}-label`} className="flex-1">
            {value.label}
          </span>
          <span className="text-on-surface-secondary text-xs" aria-hidden="true">
            ({value.count})
          </span>
          <span id={`${valueId}-count`} className="sr-only" aria-hidden="true">
            {`${value.count} ${value.count === 1 ? "product" : "products"}`}
          </span>
        </label>
      </li>
    );
  });

  if (values.length === 0) return null;

  return (
    <fieldset className="m-0 border-0 p-0" aria-labelledby={labelId}>
      <ul className="space-y-1 pt-2">{values}</ul>
    </fieldset>
  );
}

function PriceRangeFacet({
  state,
  currencyCode,
}: {
  state: CollectionState;
  currencyCode: string;
}) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const minInput = useRef<HTMLInputElement>(null);
  const maxInput = useRef<HTMLInputElement>(null);
  const idPrefix = useId();
  const minId = `${idPrefix}-price-gte`;
  const maxId = `${idPrefix}-price-lte`;
  const activePrice = priceFilter(state);
  const min = activePrice?.min ?? "";
  const max = activePrice?.max ?? "";
  const currencySymbol = formatMoney(
    { amount: "0", currencyCode },
    { locale: DEFAULT_MONEY_LOCALE },
  ).currencyNarrowSymbol;

  useEffect(() => {
    for (const [input, value] of [
      [minInput.current, min],
      [maxInput.current, max],
    ] as const) {
      if (!input) continue;
      const matches =
        value === "" ? input.value === "" : input.value !== "" && Number(input.value) === value;
      if (!matches) {
        if (timer.current) clearTimeout(timer.current);
        timer.current = null;
        input.value = String(value);
      }
    }
  }, [min, max]);

  useEffect(() => {
    function restoreHistoryPrice() {
      // Cancel the draft before the history loader settles, even when the price is unchanged.
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      const { filters } = parseCollectionParams(new URLSearchParams(window.location.search));
      const price = filters.find((filter) => filter.price != null)?.price;
      if (minInput.current) minInput.current.value = String(price?.min ?? "");
      if (maxInput.current) maxInput.current.value = String(price?.max ?? "");
    }

    window.addEventListener("popstate", restoreHistoryPrice);
    return () => {
      window.removeEventListener("popstate", restoreHistoryPrice);
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  function submitAfterTyping(event: React.ChangeEvent<HTMLInputElement>) {
    if (timer.current) clearTimeout(timer.current);
    const form = event.currentTarget.form;
    timer.current = setTimeout(() => form?.requestSubmit(), 350);
  }

  return (
    <div className="min-w-0 pt-2">
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
        <label
          htmlFor={minId}
          className="border-border rounded-input bg-surface has-[input:focus-visible]:outline-interactive flex min-w-0 items-center gap-1 border px-2 py-2 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2"
        >
          <span className="text-on-surface-secondary shrink-0 text-sm" aria-hidden="true">
            {currencySymbol}
          </span>
          <input
            type="number"
            ref={minInput}
            id={minId}
            aria-label={`Minimum price in ${currencyCode}`}
            name={PRICE_MIN_PARAM}
            min="0"
            step="any"
            placeholder="Min"
            defaultValue={min}
            className="bg-surface text-on-surface w-full min-w-0 flex-1 rounded-none border-0 p-0 text-sm focus-visible:outline-none"
            onChange={submitAfterTyping}
          />
        </label>
        <span className="text-on-surface-secondary text-center text-sm">to</span>
        <label
          htmlFor={maxId}
          className="border-border rounded-input bg-surface has-[input:focus-visible]:outline-interactive flex min-w-0 items-center gap-1 border px-2 py-2 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2"
        >
          <span className="text-on-surface-secondary shrink-0 text-sm" aria-hidden="true">
            {currencySymbol}
          </span>
          <input
            type="number"
            ref={maxInput}
            id={maxId}
            aria-label={`Maximum price in ${currencyCode}`}
            name={PRICE_MAX_PARAM}
            min="0"
            step="any"
            placeholder="Max"
            defaultValue={max}
            className="bg-surface text-on-surface w-full min-w-0 flex-1 rounded-none border-0 p-0 text-sm focus-visible:outline-none"
            onChange={submitAfterTyping}
          />
        </label>
      </div>
    </div>
  );
}

function ColorSwatchFacet({
  filter,
  state,
  labelId,
}: {
  filter: BrowseFilter;
  state: CollectionState;
  labelId: string;
}) {
  const id = useId();
  const values = filter.values.flatMap((value) => {
    if (!value.input) return [];
    const entries = filterValueInputParamEntries(value.input);
    if (entries.length !== 1) return [];
    const [{ name, value: paramValue }] = entries;
    const swatch = value.swatch;
    const imageUrl = swatch?.image?.previewImage?.url;
    const color = swatch?.color;
    const style = {
      ...(color ? { "--filter-swatch-color": color } : {}),
      ...(imageUrl ? { backgroundImage: `url("${imageUrl}")` } : {}),
    } as CSSProperties;
    const countId = `${id}-${encodeURIComponent(value.id)}-count`;

    return (
      <li key={value.id}>
        <label
          data-testid="facet-option"
          className="min-h-touch-target min-w-touch-target relative inline-flex cursor-pointer items-center justify-center motion-safe:transition-transform motion-safe:active:scale-[0.93]"
          title={`${value.label} (${value.count})`}
        >
          <input
            type="checkbox"
            name={name}
            value={paramValue}
            checked={isFilterInputActive(state.filters, value.input)}
            aria-label={value.label}
            aria-describedby={countId}
            className="sr-only"
            onChange={requestFormSubmit}
          />
          <span className="filter-swatch shrink-0" style={style}>
            <CheckIcon />
          </span>
          <span id={countId} className="sr-only" aria-hidden="true">
            {`${value.count} ${value.count === 1 ? "product" : "products"}`}
          </span>
        </label>
      </li>
    );
  });

  if (values.length === 0) return null;

  return (
    <fieldset className="m-0 border-0 p-0" aria-labelledby={labelId}>
      <ul className="flex flex-wrap gap-2.5 pt-2">{values}</ul>
    </fieldset>
  );
}

function FacetBody({
  filter,
  state,
  labelId,
  currencyCode,
}: {
  filter: BrowseFilter;
  state: CollectionState;
  labelId: string;
  currencyCode: string;
}) {
  if (filter.type === "PRICE_RANGE")
    return <PriceRangeFacet state={state} currencyCode={currencyCode} />;
  if (isSwatchFilter(filter))
    return <ColorSwatchFacet filter={filter} state={state} labelId={labelId} />;
  return <ListFacet filter={filter} state={state} labelId={labelId} />;
}

export function Toolbar({
  action,
  countText,
  defaultSortValue,
  sortOptions,
  filterDrawerId = FILTER_DRAWER_ID,
}: {
  action: string;
  countText: string;
  defaultSortValue: string;
  sortOptions: SortOption[];
  filterDrawerId?: string;
}) {
  const state: CollectionState = useCollection();
  const { formProps } = useCollectionForm();
  const resolvedSortValue = currentSortValue(state) ?? defaultSortValue;
  const hiddenParams = activeFilterParams(state);

  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
      <div className="flex min-w-0 flex-wrap items-center gap-4">
        <button
          type="button"
          commandfor={filterDrawerId}
          command="show-modal"
          className="button-outline rounded-button focus-visible:outline-accent min-h-touch-target inline-flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 motion-safe:transition-[color,background-color,border-color,transform] motion-safe:active:scale-[0.97] lg:hidden"
          aria-controls={filterDrawerId}
          aria-haspopup="dialog"
          onClick={() => openDialogFallback(filterDrawerId)}
        >
          <span
            className="inline-flex size-5 shrink-0 items-center justify-center"
            aria-hidden="true"
          >
            <img src="/icons/icon-filter.svg" alt="" className="size-5" />
          </span>
          Filters
        </button>
        <span className="text-on-surface-secondary min-w-0 text-sm break-words" aria-live="polite">
          {countText}
        </span>
      </div>
      <form
        {...formProps()}
        method="get"
        action={action}
        className="flex min-w-0 items-center gap-2"
      >
        <SearchTermInput />
        {hiddenInputsFromParams(hiddenParams)}
        <label
          htmlFor="sort-by"
          className="text-on-surface-secondary shrink-0 text-sm whitespace-nowrap"
        >
          Sort by
        </label>
        <select
          id="sort-by"
          name="sort_by"
          value={resolvedSortValue}
          className="w-auto max-w-full cursor-pointer font-medium"
          onChange={requestFormSubmit}
        >
          {sortOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <noscript>
          <button
            type="submit"
            className="button-outline rounded-button focus-visible:outline-accent min-h-touch-target inline-flex shrink-0 cursor-pointer items-center justify-center px-3 py-1.5 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
          >
            Sort
          </button>
        </noscript>
      </form>
    </div>
  );
}

export function FacetForm({
  action,
  availableFilters,
  currencyCode,
}: {
  action: string;
  availableFilters: readonly BrowseFilter[];
  currencyCode: string;
}) {
  const state: CollectionState = useCollection();
  const { formProps } = useCollectionForm();
  const sort = currentSortValue(state);

  return (
    <form {...formProps()} method="get" action={action}>
      <SearchTermInput />
      {sort ? <input type="hidden" name="sort_by" value={sort} /> : null}
      {/* A new collection or a new search term remounts the facets. This cancels a price that
      the customer typed but did not submit, so it does not apply to the new results. */}
      <div key={`${state.handle}:${state.query}`} className="divide-border divide-y">
        {availableFilters.map((filter) => (
          <FacetGroup key={filter.id} filter={filter} state={state} currencyCode={currencyCode} />
        ))}
      </div>
      <noscript>
        <button
          type="submit"
          className="rounded-button button-primary focus-visible:outline-accent mt-4 inline-flex h-11 items-center justify-center px-4 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          Apply filters
        </button>
      </noscript>
    </form>
  );
}

export function FilterDrawer({
  action,
  availableFilters,
  currencyCode,
  id = FILTER_DRAWER_ID,
}: {
  action: string;
  availableFilters: readonly BrowseFilter[];
  currencyCode: string;
  id?: string;
}) {
  return (
    <dialog
      id={id}
      className="drawer-left bg-surface text-on-surface"
      aria-labelledby="filter-drawer-title"
      closedby="any"
    >
      <div className="flex h-full flex-col">
        <div className="flex shrink-0 items-center py-2 ps-4">
          <h2 id="filter-drawer-title" className="text-on-surface flex-1 text-lg font-medium">
            Filters
          </h2>
          <button
            type="button"
            commandfor={id}
            command="close"
            className="button-icon focus-visible:outline-accent inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 motion-safe:transition-[color,background-color,border-color,transform] motion-safe:active:scale-[0.97]"
            aria-label="Close"
            onClick={() => closeDialog(id)}
          >
            <img src="/icons/icon-x.svg" alt="" className="size-5" aria-hidden="true" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4">
          <FacetForm
            action={action}
            availableFilters={availableFilters}
            currencyCode={currencyCode}
          />
        </div>
      </div>
    </dialog>
  );
}

export function ActiveFilterChips({
  availableFilters,
  basePath,
  clearAllTo,
  currencyCode,
}: {
  availableFilters: readonly BrowseFilter[];
  basePath: string;
  clearAllTo: string;
  currencyCode: string;
}) {
  const state: CollectionState = useCollection();
  const { toggleFilter, reset } = useCollectionActions();
  if (state.filters.length === 0) return null;

  const currentParams = serializeCollectionParams(state);

  return (
    <div
      className="mb-6 flex flex-wrap items-center gap-2"
      role="region"
      aria-label="Active filters"
    >
      {state.filters.map((filter, index) => {
        const label = filterLabel(filter, availableFilters, currencyCode);
        const removal = getFilterRemovalUrl(currentParams, filter);
        const to = buildPathWithRemoval(basePath, removal);

        return (
          <Link
            key={`${label}-${index}-${removal}`}
            to={to}
            preventScrollReset
            className="chip-filled hover:bg-border min-h-touch-target inline-flex items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-sm no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current motion-safe:transition-[color,background-color,border-color,transform] motion-safe:active:scale-[0.97]"
            aria-label={`Remove ${label} filter`}
            onClick={onPlainClick(() => toggleFilter(filter, { history: "push" }))}
          >
            {label}
            <span
              className="inline-flex size-4 shrink-0 items-center justify-center"
              aria-hidden="true"
            >
              <img src="/icons/icon-x.svg" alt="" className="size-4" />
            </span>
          </Link>
        );
      })}
      <Link
        to={clearAllTo}
        preventScrollReset
        className="text-accent text-sm hover:underline"
        onClick={onPlainClick(() => reset({ history: "push" }))}
      >
        Clear all
      </Link>
    </div>
  );
}

// A plain left click runs the store action. Other clicks, and no JavaScript, follow the link.
export function onPlainClick(run: () => void) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    run();
  };
}

export function useLoadMore<T>(
  initialNodes: readonly T[],
  initialPageInfo: BrowsePageInfo,
  dataSearch: string,
) {
  const fetcher = useFetcher();
  const { reset: resetFetcher } = fetcher;
  // Only the pages that "load more" appended, and the loader results they extend.
  const [appended, setAppended] = useState<{
    base: readonly T[];
    nodes: readonly T[];
    pageInfo: BrowsePageInfo;
  } | null>(null);
  const requestedSearch = useRef<string | null>(null);
  const appendedSearches = useRef(new Set<string>());

  // Derive the products in render, so they never lag behind new loader results: new results drop
  // the appended pages. Pass this count to CollectionProvider as `productsCount`.
  const current = appended?.base === initialNodes ? appended : null;
  const nodes = current ? [...initialNodes, ...current.nodes] : initialNodes;
  const pageInfo = current?.pageInfo ?? initialPageInfo;

  useEffect(() => {
    requestedSearch.current = null;
    appendedSearches.current.clear();
    // New results, such as another collection or a Back navigation, start a new list, so stop a
    // "Load more" request for the old one. Otherwise "Load more" stays loading until it ends.
    resetFetcher();
  }, [dataSearch, initialNodes, initialPageInfo, resetFetcher]);

  useEffect(() => {
    const data = fetcher.data as LoadMoreResponse<T> | undefined;
    if (!data || data.dataSearch !== requestedSearch.current) return;
    if (appendedSearches.current.has(data.dataSearch)) return;

    appendedSearches.current.add(data.dataSearch);
    requestedSearch.current = null;
    setAppended((previous) => ({
      base: initialNodes,
      nodes: [...(previous?.base === initialNodes ? previous.nodes : []), ...data.products],
      pageInfo: data.pageInfo,
    }));
    // New results reset `requestedSearch` in the effect above, so a stale response is not appended.
  }, [fetcher.data, initialNodes]);

  return {
    nodes,
    pageInfo,
    isLoading: fetcher.state !== "idle",
    loadMore: (href: string, nextDataSearch: string) => {
      requestedSearch.current = nextDataSearch;
      fetcher.load(href);
    },
  };
}

export function LoadMore({
  pageInfo,
  loadedCount,
  countLabel,
  isLoading,
  onLoad,
}: {
  pageInfo: BrowsePageInfo;
  loadedCount: number;
  countLabel?: string;
  isLoading: boolean;
  onLoad: (href: string, nextDataSearch: string) => void;
}) {
  const location = useLocation();

  if (!pageInfo.hasNextPage || !pageInfo.endCursor) return null;

  const params = new URLSearchParams(location.search);
  params.set("after", pageInfo.endCursor);
  const nextSearch = params.toString();
  const href = `${location.pathname}?${nextSearch}`;

  return (
    <div className="mt-12 flex flex-col items-center gap-3">
      <p className="text-on-surface-secondary text-sm">
        {countLabel ?? `Showing ${loadedCount} products`}
      </p>
      <Link
        to={href}
        preventScrollReset
        aria-disabled={isLoading}
        className={`button-outline rounded-button focus-visible:outline-accent inline-flex h-11 items-center justify-center gap-2 px-6 text-sm font-medium no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 motion-safe:transition-[color,background-color,border-color,transform] motion-safe:active:scale-[0.97] ${isLoading ? "pointer-events-none opacity-50" : ""}`}
        onClick={(event) => {
          event.preventDefault();
          if (!isLoading) onLoad(href, nextSearch);
        }}
      >
        {isLoading ? "Loading…" : "Load more"}
      </Link>
    </div>
  );
}
