"use client";

import {
  getFilterRemovalUrl,
  getSortByValue,
  parseCollectionParams,
  serializeCollectionParams,
  type ProductFilter,
} from "@shopify/hydrogen";
import {
  CollectionProvider,
  useCollection,
  useCollectionActions,
  useCollectionForm,
} from "@shopify/hydrogen/react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, type MouseEvent } from "react";

import { Breadcrumbs } from "@/components/Breadcrumbs";
import { ProductCard, type ProductCardData } from "@/components/ProductCard";
import { AnalyticsEvent, getAnalytics } from "@/lib/analytics";
import { content } from "@/lib/content";
import { FilterGroup } from "@/lib/filters";
import { formatPrice } from "@/lib/money";
import type { CollectionAvailableFilter, SearchAvailableFilter } from "@/lib/queries";
import { onSearchPageOpen } from "@/lib/search-page";

/**
 * Shared collection/search browser (`hydrogen-collection-browser` /
 * `references/nextjs.md`). The server page fetches the product + filter
 * snapshot via `staticStorefrontClient` inside a `use cache` cache-point and
 * passes it here. This client component owns the `CollectionProvider`,
 * `useCollection`/`useCollectionForm`, URL sync via `useRouter`/`useSearchParams`,
 * and the filter/sort/grid UI.
 *
 * `onChange` → `router.replace(href, { scroll: false })` + `router.refresh()` so
 * the RSC payload catches up when the client URL is ahead.
 * Browse forms carry `method="get"` + explicit `action` (feedback Round 4 #4)
 * so they submit without JS (F4).
 */
export const COLLECTION_SORT_OPTIONS = [
  { label: "Featured", value: getSortByValue("COLLECTION_DEFAULT", false) },
  { label: "Best selling", value: getSortByValue("BEST_SELLING", false) },
  { label: "Alphabetically, A-Z", value: getSortByValue("TITLE", false) },
  { label: "Alphabetically, Z-A", value: getSortByValue("TITLE", true) },
  { label: "Price, low to high", value: getSortByValue("PRICE", false) },
  { label: "Price, high to low", value: getSortByValue("PRICE", true) },
  { label: "Date, new to old", value: getSortByValue("CREATED", true) },
];

export const SEARCH_SORT_OPTIONS = [
  { label: "Relevance", value: getSortByValue("RELEVANCE", false) },
  { label: "Price, low to high", value: getSortByValue("PRICE", false) },
  { label: "Price, high to low", value: getSortByValue("PRICE", true) },
];

type PageInfo = { hasNextPage: boolean; endCursor?: string | null };
type BrowserAvailableFilter = CollectionAvailableFilter | SearchAvailableFilter;

export type CollectionBrowserProps =
  | {
      mode: "collection";
      handle: string;
      collection: {
        id: string;
        handle: string;
        title: string;
        description?: string | null;
        descriptionHtml?: string | null;
      };
      products: ProductCardData[];
      availableFilters: CollectionAvailableFilter[];
      pageInfo: PageInfo;
      dataSearch: string;
    }
  | {
      mode: "search";
      term: string;
      products: ProductCardData[];
      availableFilters: SearchAvailableFilter[];
      pageInfo: PageInfo;
      totalCount: number;
      dataSearch: string;
    };

export function CollectionBrowser(props: CollectionBrowserProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const urlSearch = searchParams.toString();

  return (
    <CollectionProvider
      data={
        props.mode === "collection"
          ? {
              id: props.collection.id,
              handle: props.handle,
              productsCount: props.products.length,
              dataSearch: props.dataSearch,
            }
          : {
              totalCount: props.term ? props.totalCount : undefined,
              dataSearch: props.dataSearch,
            }
      }
      urlSearch={urlSearch}
      onChange={(search, strategy) => {
        router[strategy](`${pathname}${search}`, { scroll: false });
        router.refresh();
      }}
    >
      {props.mode === "collection" ? (
        <CollectionViewedTracker id={props.collection.id} handle={props.collection.handle} />
      ) : (
        <SearchViewedTracker term={props.term} totalCount={props.totalCount} />
      )}
      {props.mode === "collection" ? <CollectionPage {...props} /> : <SearchPage {...props} />}
    </CollectionProvider>
  );
}

function CollectionViewedTracker({ id, handle }: { id: string; handle: string }) {
  useEffect(() => {
    const analytics = getAnalytics();
    if (!analytics) return;
    analytics.publish(AnalyticsEvent.COLLECTION_VIEWED, {
      collection: { id, handle },
    });
  }, [id, handle]);
  return null;
}

function SearchViewedTracker({ term, totalCount }: { term: string; totalCount: number }) {
  useEffect(() => {
    if (!term) return;
    const analytics = getAnalytics();
    if (!analytics) return;
    analytics.publish(AnalyticsEvent.SEARCH_VIEWED, {
      searchTerm: term,
      searchResults: { totalCount },
    });
  }, [term, totalCount]);
  return null;
}

type CollectionPageProps = Extract<CollectionBrowserProps, { mode: "collection" }>;

function CollectionPage(props: CollectionPageProps) {
  const { collection, products, availableFilters, pageInfo } = props;
  const state = useCollection();
  const { formProps } = useCollectionForm();
  const router = useRouter();
  const isLoading = state.status === "loading";
  const collectionPath = `/collections/${collection.handle}`;
  // `<Link>` navigations (load-more) update the
  // URL but, under Cache Components / PPR, the RSC payload doesn't re-fetch on a
  // same-segment `searchParams` change unless we explicitly refresh. `onChange`
  // (form-driven) already calls `router.refresh()`; this wires the same refresh
  // to the `<Link>` clicks so the server products/filters catch up to the URL
  // (hydrogen-collection-browser/references/nextjs.md).
  const onNavigate = () => router.refresh();

  const showingCount = content.collection.showingCountPartial.replace(
    "{{ shown }}",
    String(products.length),
  );
  const currencyCode = products[0]?.priceRange.minVariantPrice.currencyCode ?? "USD";

  return (
    <div className="max-w-page px-margin mx-auto w-full py-8">
      <div className="mb-6">
        <Breadcrumbs
          items={[{ label: "Collections", href: "/collections" }, { label: collection.title }]}
        />
      </div>

      <h1 className="type-display mb-4">{collection.title}</h1>
      {collection.descriptionHtml ? (
        <div
          className="richtext type-body text-on-surface-secondary mb-6 max-w-prose"
          dangerouslySetInnerHTML={{ __html: collection.descriptionHtml }}
        />
      ) : collection.description ? (
        <p className="type-body text-on-surface-secondary mb-6 max-w-prose">
          {collection.description}
        </p>
      ) : null}

      <form
        {...formProps()}
        method="get"
        action={collectionPath}
        className="lg:grid lg:grid-cols-[240px_1fr] lg:gap-8"
      >
        <FilterSidebar
          key={collection.handle}
          availableFilters={availableFilters}
          activeFilters={state.filters}
          isLoading={isLoading}
          currencyCode={currencyCode}
        />

        <div key="results" className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-4">
            <p className="type-body-sm text-on-surface-secondary" aria-live="polite">
              {showingCount}
            </p>
            <SortSelect isLoading={isLoading} options={COLLECTION_SORT_OPTIONS} />
          </div>

          <ActiveFilterChips
            activeFilters={state.filters}
            path={collectionPath}
            currencyCode={currencyCode}
          />

          {products.length === 0 ? (
            <p className="text-on-surface-secondary py-12 text-center">
              {content.collection.noProducts}
            </p>
          ) : (
            <ul
              role="list"
              className="grid grid-cols-2 gap-x-1 gap-y-10 contain-paint lg:grid-cols-3"
            >
              {products.map((product, index) => (
                <li key={product.id} className={isLoading ? "opacity-60" : ""}>
                  <ProductCard
                    product={product}
                    context="collection"
                    loading={index < 3 ? "eager" : "lazy"}
                    fetchPriority={index === 0 ? "high" : "auto"}
                  />
                </li>
              ))}
            </ul>
          )}

          <LoadMore pageInfo={pageInfo} collectionPath={collectionPath} onNavigate={onNavigate} />

          {/* No-JS submit so the GET filter/sort form is submittable without JS (F4). */}
          <noscript>
            <button type="submit" className="rounded-button button-primary h-11 px-4">
              {content.collection.showResults}
            </button>
          </noscript>
        </div>
      </form>
    </div>
  );
}

type SearchPageProps = Extract<CollectionBrowserProps, { mode: "search" }>;

function SearchPage(props: SearchPageProps) {
  const { term, products, availableFilters, pageInfo, totalCount } = props;
  const state = useCollection();
  const { formProps } = useCollectionForm();
  const router = useRouter();
  const onNavigate = () => router.refresh();
  const isLoading = state.status === "loading";
  // Use the filters of the loader data, not the optimistic store state, so the empty state
  // matches the results on the page.
  const hasLoaderFilters =
    parseCollectionParams(new URLSearchParams(props.dataSearch)).filters.length > 0;
  const currencyCode = products[0]?.priceRange.minVariantPrice.currencyCode ?? "USD";
  const noResults = (
    <div className="py-12 text-center">
      <p className="type-body text-on-surface">
        {content.search.noResults.replace("{{ terms }}", `\u201c${term}\u201d`)}
      </p>
      <p className="text-on-surface-secondary mt-2 text-sm">{content.search.noResultsSuggestion}</p>
    </div>
  );

  return (
    <div className="max-w-page px-margin mx-auto w-full py-8">
      <div className="mb-6">
        <Breadcrumbs items={[{ label: content.search.title }]} />
      </div>

      <h1 className="type-display mb-6">{content.search.title}</h1>

      {/* The `q` field changes the search term. A real GET /search, so it works without JS. */}
      <form
        {...formProps()}
        action="/search"
        method="get"
        role="search"
        className="mb-8 flex items-center gap-2"
      >
        <label htmlFor="search-q" className="sr-only">
          {content.search.label}
        </label>
        <SearchTermInput />
        <button
          type="submit"
          className="rounded-button button-primary inline-flex h-11 items-center justify-center px-4 text-sm font-medium"
        >
          {content.search.submit}
        </button>
        {term ? (
          <Link
            href="/search"
            className="text-on-surface-secondary hover:text-on-surface text-sm no-underline"
          >
            {content.search.clear}
          </Link>
        ) : null}
      </form>

      {!term ? null : products.length === 0 && !hasLoaderFilters ? (
        noResults
      ) : (
        // A filtered search with no results keeps the filters and the active filter chips, so the
        // buyer can clear the filters.
        <form
          {...formProps()}
          method="get"
          action="/search"
          className="lg:grid lg:grid-cols-[240px_1fr] lg:gap-8"
          // Key on the store term, not the loader term: a new term remounts the form when the
          // buyer submits it. This cancels a price that the buyer typed but did not submit, so it
          // does not apply to the new term.
          key={`search-${state.query}`}
        >
          {/* Keeps the term without JavaScript. It follows the store, so a change while a new term
          loads keeps the new term. */}
          {state.query ? <input key="q" type="hidden" name="q" value={state.query} /> : null}

          {/* A SINGLE filter subtree (one set of inputs) so filter params are
          never duplicated. Desktop: `<summary>` hidden, `<details open>`
          shows groups as a static sidebar. Mobile: collapsible disclosure,
          reachable without JS (F4). */}
          <details
            key="filters"
            open
            className="lg:flex lg:flex-col lg:gap-6"
            aria-labelledby="search-filters-heading"
          >
            <summary className="marker-hidden rounded-button button-outline focus-visible:outline-accent min-h-touch-target mb-4 inline-flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 lg:hidden">
              {content.collection.filters}
            </summary>
            <div className="flex flex-col gap-6 lg:mb-0">
              <h2
                id="search-filters-heading"
                className="type-heading-sm text-on-surface font-medium"
              >
                {content.collection.filters}
              </h2>
              {availableFilters.map((filter) => (
                <FilterGroup
                  key={filter.id}
                  filter={filter}
                  activeFilters={state.filters}
                  isLoading={isLoading}
                  currencyCode={currencyCode}
                />
              ))}
            </div>
          </details>

          <div key="results" className="flex flex-col gap-4">
            <div className="flex items-center justify-between gap-4">
              <p className="type-body-sm text-on-surface-secondary" aria-live="polite">
                {content.search.resultsFor
                  .replace("{{ count }}", String(totalCount))
                  .replace("{{ terms }}", `\u201c${term}\u201d`)}
              </p>
              <SortSelect isLoading={isLoading} options={SEARCH_SORT_OPTIONS} />
            </div>

            <ActiveFilterChips
              activeFilters={state.filters}
              path="/search"
              term={term}
              currencyCode={currencyCode}
            />

            {products.length === 0 ? (
              noResults
            ) : (
              <ul
                role="list"
                className="grid grid-cols-2 gap-x-1 gap-y-10 contain-paint lg:grid-cols-3"
              >
                {products.map((product, index) => (
                  <li key={product.id} className={isLoading ? "opacity-60" : ""}>
                    <ProductCard
                      product={product}
                      context="search"
                      loading={index < 3 ? "eager" : "lazy"}
                      fetchPriority={index === 0 ? "high" : "auto"}
                    />
                  </li>
                ))}
              </ul>
            )}

            {pageInfo.hasNextPage ? (
              <div className="mt-8 text-center">
                <Link
                  href={`/search?q=${encodeURIComponent(term)}&after=${encodeURIComponent(pageInfo.endCursor ?? "")}`}
                  onClick={onNavigate}
                  className="rounded-button button-outline inline-flex h-11 items-center justify-center px-5 text-sm font-medium no-underline"
                >
                  {content.search.loadMore}
                </Link>
              </div>
            ) : null}

            <noscript>
              <button type="submit" className="rounded-button button-primary h-11 px-4">
                {content.collection.showResults}
              </button>
            </noscript>
          </div>
        </form>
      )}
    </div>
  );
}

// The search field follows the store term, which changes on submit, on Back and Forward, and on
// other changes of the URL term, but not when the results load. So the field keeps its focus and
// the text that the buyer types while the results load. The draft is local, so typing re-renders
// only the field.
function SearchTermInput() {
  const query = useCollection((state) => state.query);
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  const urlQuery = searchParams.get("q")?.trim() ?? "";
  const [draft, setDraft] = useState(query);
  const [previousQuery, setPreviousQuery] = useState(query);
  // A header search that the URL does not show yet: its term, and the URL search at its start.
  const [opened, setOpened] = useState<{ query: string; search: string } | null>(null);
  if (previousQuery !== query) {
    setPreviousQuery(query);
    setOpened(null);
    // The field already shows the term of the header search, maybe with newer typing. Keep it.
    if (query !== opened?.query) setDraft(query);
  } else if (
    opened &&
    opened.search !== search &&
    (opened.query !== urlQuery || opened.query === query)
  ) {
    // The first URL change ends the header search. When the URL has another term, such as after
    // Back, the navigation stopped: show the term of the page.
    setOpened(null);
    if (opened.query !== urlQuery) setDraft(urlQuery);
  }

  // A header search replaces the draft at once, also for the term that the page shows already.
  useEffect(
    () =>
      onSearchPageOpen((url) => {
        const target = new URL(url, window.location.href).searchParams;
        const current = new URLSearchParams(window.location.search).toString();
        const term = target.get("q")?.trim() ?? "";
        setDraft(term);
        // A search for the URL that the page shows already changes no URL to wait for.
        setOpened(target.toString() === current ? null : { query: term, search: current });
      }),
    [],
  );

  return (
    <input
      name="q"
      type="search"
      autoComplete="off"
      autoCapitalize="off"
      spellCheck={false}
      id="search-q"
      value={draft}
      onChange={(event) => setDraft(event.currentTarget.value)}
      placeholder={content.search.placeholder}
      className="number-reset rounded-button border-border h-11 max-w-md border px-3 text-sm"
    />
  );
}

type SortOption = { label: string; value: string };

function SortSelect({ isLoading, options }: { isLoading: boolean; options: SortOption[] }) {
  const state = useCollection();
  const currentSort = state.sortKey
    ? getSortByValue(state.sortKey, state.reverse)
    : (options[0]?.value ?? "");

  return (
    <label className="flex items-center gap-2 text-sm">
      <span className="text-on-surface-secondary">{content.collection.sortBy}</span>
      <select
        name="sort_by"
        value={currentSort}
        onChange={(event) => event.currentTarget.form?.requestSubmit()}
        aria-busy={isLoading}
        className="w-auto"
      >
        {options.map((option) => (
          <option key={option.label} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function FilterSidebar({
  availableFilters,
  activeFilters,
  isLoading,
  currencyCode,
}: {
  availableFilters: BrowserAvailableFilter[];
  activeFilters: ProductFilter[];
  isLoading: boolean;
  currencyCode: string;
}) {
  if (availableFilters.length === 0) return null;

  const filterGroups = availableFilters.map((filter) => (
    <FilterGroup
      key={filter.id}
      filter={filter}
      activeFilters={activeFilters}
      isLoading={isLoading}
      currencyCode={currencyCode}
    />
  ));

  return (
    /* A SINGLE filter subtree rendered once inside the `method="get"` form so
       each filter input exists exactly once (no duplicate query params). On
       desktop (lg+) the `<summary>` is hidden and `<details open>` shows the
       groups as a static sidebar; on mobile the `<summary>` is visible and the
       disclosure is collapsible — reachable WITHOUT JS (F4). */
    <details
      open
      className="lg:flex lg:flex-col lg:gap-6"
      aria-labelledby="collection-filters-heading"
    >
      <summary className="marker-hidden rounded-button button-outline focus-visible:outline-accent min-h-touch-target mb-4 inline-flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 lg:hidden">
        <span aria-hidden="true"> {/* filter icon placeholder */} </span>
        {content.collection.filters}
      </summary>
      <div className="flex flex-col gap-6 lg:mb-0">
        <h2 id="collection-filters-heading" className="type-heading-sm text-on-surface font-medium">
          {content.collection.filters}
        </h2>
        {filterGroups}
      </div>
    </details>
  );
}

function ActiveFilterChips({
  activeFilters,
  path,
  term,
  currencyCode,
}: {
  activeFilters: ProductFilter[];
  path: string;
  /** Search term that the links keep on the search page. */
  term?: string;
  currencyCode: string;
}) {
  const { toggleFilter, reset } = useCollectionActions();
  if (activeFilters.length === 0) return null;
  const termParams = term ? [["q", term]] : [];
  const clearAllHref = term ? `${path}?${new URLSearchParams(termParams)}` : path;

  return (
    <ul role="list" className="flex flex-wrap gap-2">
      {activeFilters
        .filter((filter) => describeFilter(filter, currencyCode) !== "")
        .map((filter, index) => {
          const currentParams = new URLSearchParams([
            ...termParams,
            ...serializeCollectionParams({
              filters: activeFilters,
              sortKey: undefined,
              reverse: false,
            }),
          ]);
          const removal = getFilterRemovalUrl(currentParams, filter);
          const href = removal === "?" ? path : `${path}${removal}`;
          const filterLabel = describeFilter(filter, currencyCode);
          return (
            <li key={`${filter.toString()}-${index}`}>
              <Link
                href={href}
                onClick={(event) => {
                  if (!isPlainClick(event)) return;
                  event.preventDefault();
                  toggleFilter(filter, { history: "push" });
                }}
                aria-label={`Remove filter: ${filterLabel}`}
                className="chip-filled inline-flex items-center gap-1 rounded-full px-3 py-1 text-sm no-underline"
              >
                <span aria-hidden="true">{filterLabel}</span>
                <span aria-hidden="true">×</span>
              </Link>
            </li>
          );
        })}
      <li>
        <Link
          href={clearAllHref}
          onClick={(event) => {
            if (!isPlainClick(event)) return;
            event.preventDefault();
            reset({ history: "push" });
          }}
          className="text-link inline-flex items-center rounded-full px-3 py-1 text-sm no-underline underline"
        >
          {content.collection.clearAll}
        </Link>
      </li>
    </ul>
  );
}

// A plain left click runs the store action. Other clicks, and no JavaScript, follow the link.
function isPlainClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function describeFilter(filter: ProductFilter, currencyCode = "USD"): string {
  if (filter.available !== undefined) return filter.available ? "In stock" : "Out of stock";
  if (filter.productType) return filter.productType;
  if (filter.productVendor) return filter.productVendor;
  if (filter.tag) return filter.tag;
  if (filter.variantOption) {
    const option = filter.variantOption;
    const value = option.value ?? option.name ?? "";
    return option.name && option.value ? `${option.name}: ${option.value}` : value;
  }
  if (filter.price) {
    const price = filter.price;
    const min = price.min;
    const max = price.max;
    const hasMin = min != null && Number(min) > 0;
    const hasMax = max != null;
    const format = (value: string | number) => formatPrice({ amount: String(value), currencyCode });
    if (hasMin && hasMax && min != null && max != null)
      return `${format(min)} ${content.collection.priceTo} ${format(max)}`;
    if (hasMax && max != null) return `Up to ${format(max)}`;
    if (hasMin && min != null) return `From ${format(min)}`;
    return "Price";
  }
  return "";
}

function LoadMore({
  pageInfo,
  collectionPath,
  onNavigate,
}: {
  pageInfo: PageInfo;
  collectionPath: string;
  onNavigate: () => void;
}) {
  if (!pageInfo.hasNextPage) return null;
  const cursor = pageInfo.endCursor ?? "";
  const href = `${collectionPath}?after=${encodeURIComponent(cursor)}`;

  return (
    <div className="mt-8 text-center">
      <Link
        href={href}
        onClick={onNavigate}
        className="rounded-button button-outline focus-visible:outline-accent inline-flex h-11 items-center justify-center px-5 text-sm font-medium no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
      >
        {content.collection.loadMore}
      </Link>
    </div>
  );
}
