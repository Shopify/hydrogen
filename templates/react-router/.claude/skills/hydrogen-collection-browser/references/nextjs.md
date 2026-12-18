# Next.js App Router

Use a client component for browse controls. Server pages fetch products and filters, then pass the snapshot into the client browser component.

## Server Page

In `app/collections/[handle]/page.tsx`:

```tsx
export default async function CollectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ handle: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { handle } = await params;
  const urlSearch = toURLSearchParams(await searchParams);
  const storefront = await getStorefrontClient();
  const result = await queryCollection({ storefrontClient: storefront, handle, searchParams: urlSearch });
  if (!result) notFound();

  return <CollectionBrowser mode="collection" {...result} dataSearch={urlSearch.toString()} />;
}

function toURLSearchParams(input: Record<string, string | string[] | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, item);
    } else if (value != null) {
      params.set(key, value);
    }
  }
  return params;
}
```

The page may be dynamic when it reads request-scoped Storefront client data or search params.

## Client Browser

In a `"use client"` component:

```tsx
import { CollectionProvider, useCollection, useCollectionForm } from "@shopify/hydrogen/react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

export function CollectionBrowser(props: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const urlSearch = searchParams.toString();

  return (
    <CollectionProvider
      // dataSearch is the server-committed search string for the loaded products.
      // urlSearch is the live browser URL and can be ahead during transitions.
      // productsCount is the number of products that the page shows.
      data={{
        id: props.id,
        handle: props.handle,
        productsCount: props.products.length,
        dataSearch: props.dataSearch,
      }}
      urlSearch={urlSearch}
      onChange={(search, strategy) => {
        const href = `${pathname}${search}`;
        if (strategy === "replace") router.replace(href, { scroll: false });
        else router.push(href, { scroll: false });
        router.refresh();
      }}
    >
      <BrowserContent {...props} />
    </CollectionProvider>
  );
}
```

`router.refresh()` is important when the client URL changes before the React Server Component payload catches up. Under Partial Prerendering, a `<Link>` to a changed `searchParams` (active-filter chips, clear-all, load-more) can leave the server data stale — if it does, add `onClick={() => router.refresh()}` to those links (the `<Link>` stays the no-JS baseline).

Build the actual `BrowserContent` controls from the React reference patterns, including its filter-group dispatch: `PRICE_RANGE` uses min/max inputs, while `LIST` and `BOOLEAN` use checkboxes. Checkbox names/values come from parsing `FilterValue.input` and passing that exact parsed filter through `serializeCollectionParams(...)`. Keep filter controls mounted and enabled while loading. Bind checkbox `checked` and sort `value` to browse state, and sync price inputs through refs. Keep the filter subtree key stable across filter updates, so focused controls stay mounted.

```tsx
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
```

This helper is only an adapter from Storefront API `FilterValue.input` to Hydrogen's serializer. Do not replace it with an app-owned filter mapping table.

## Search Pages

Use the same component with a discriminated `mode`. Search pages pass no handle:

```tsx
const data =
  props.mode === "collection"
    ? { id: props.id, handle: props.handle, productsCount: props.products.length, dataSearch: props.dataSearch }
    : { totalCount: props.term ? props.totalCount : undefined, dataSearch: props.dataSearch };
```

For search forms:

- Render the search box inside the provider as a `formProps()` form with `<input name="q">`. The store owns the term.
- Inside the filter/sort form, include `{state.query ? <input type="hidden" name="q" value={state.query} /> : null}`, with `state` from `useCollection()`.
- When a filtered search has no results, keep the filter form and the active filter chips on the page, so the customer can clear the filters. Check the filters of the loader data (`parseCollectionParams(new URLSearchParams(props.dataSearch)).filters`), not the store state, which changes before the new results load.
- Use `SEARCH_SORT_OPTIONS` with `RELEVANCE` and `PRICE`; do not offer collection-only sorts.

## Links And Clear URLs

Use `next/link` for clear links and active filter chips. If a removal URL is `"?"`, link to the base pathname. For search pages, preserve `q` when removing filters. On a plain click, run the store action as the chip rule in SKILL.md says (see `ActiveFilterChip` in the React reference).

## Gotchas

- Components that call `useSearchParams()` must be client components.
- Do not build browse links through Next route objects if filter param names contain dots. Use the serialized search string from Hydrogen.
- If a page mixes static data and request-scoped private clients, mark the route dynamic deliberately rather than accidentally calling `headers()` deep inside a helper.
