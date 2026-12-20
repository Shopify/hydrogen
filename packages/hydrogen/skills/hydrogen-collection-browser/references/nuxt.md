# Nuxt

Use the Vue binding from `@shopify/hydrogen/vue`. In Nuxt, route query objects can treat dotted keys as nested data, so use Hydrogen's serialized search string for navigation.

## Local Re-Export

Create a small storefront module:

```ts
// storefront/collection.ts
export {
  CollectionProvider,
  useCollection,
  useCollectionActions,
  useCollectionForm,
} from "@shopify/hydrogen/vue";
```

## Page Data

Use `useAsyncData` or route-level server data to query the Storefront API with `parseCollectionParams(new URLSearchParams(search))`. Return:

- `id` and `handle` (collection pages)
- `dataSearch`
- `products`
- `availableFilters`
- For search, `term` and `totalCount` (`undefined` when the loader ran no search)

Make the data follow the URL, such as with `useFetch` and a `query` computed from the URL search. It refetches when the URL changes, so the data and its `dataSearch` come from the latest URL.

## Provider Wrapper

Pass computed provider data, and navigate with `navigateTo` in the change handler. The provider settles the store when the new data arrives, so the wrapper needs no URL override and no manual refresh:

```vue
<script setup lang="ts">
import type { CollectionHistoryStrategy } from "@shopify/hydrogen";
import { CollectionProvider } from "~/storefront/collection";

const route = useRoute();
const urlSearch = computed(() => collectionRouteSearch(route));
// On a search page: `{ totalCount: props.term ? props.totalCount : undefined, dataSearch: props.dataSearch }`, with no handle.
const collectionData = computed(() => ({
  id: props.id,
  handle: props.handle,
  // The number of products that the page shows.
  productsCount: props.products.length,
  dataSearch: props.dataSearch,
}));

function handleChange(search: string, strategy: CollectionHistoryStrategy) {
  // Use the search string as it is, not router `query`: Vue Router nests keys that contain dots.
  void navigateTo(`${route.path}${search}`, { replace: strategy === "replace" });
}
</script>

<template>
  <CollectionProvider :data="collectionData" :url-search="urlSearch" @change="handleChange">
    <CollectionBrowserContent />
  </CollectionProvider>
</template>
```

`collectionRouteSearch(route)` should return the current URL search string with literal dotted keys. Do not rely on `route.query` for filter serialization.

## Browse Content

In the content component:

```vue
<script setup lang="ts">
import {
  getFilterRemovalUrl,
  getSortByValue,
  isFilterInputActive,
  serializeCollectionParams,
} from "@shopify/hydrogen";
import { useCollection, useCollectionForm } from "~/storefront/collection";

const state = useCollection();
const { formProps } = useCollectionForm();
const fProps = formProps();
const isLoading = computed(() => state.value.status === "loading");
</script>

<template>
  <form v-bind="fProps" method="get" :action="collectionPath">
    <!-- filters, sort, product grid -->
  </form>
</template>
```

Apply form helper props with `v-bind`. Branch on `filter.type`: render min/max number inputs for `PRICE_RANGE`, and value checkboxes for `LIST` and `BOOLEAN`. Submit price inputs on change with a 350 ms debounce. Share one timer between the min and max inputs, clear any pending timer before scheduling a submission, and clear the timer when the component unmounts. Preserve native Enter behavior, and cancel the pending timer whenever the form submits. Submit checkboxes and the sort `<select>` immediately on change. Keep all filter controls mounted and enabled while `isLoading` is true, and use it for a pending visual state. Bind `:checked` and the select `:value` to browse state, and keep `:key` values stable across filter updates, so external changes update the controls in place.

## Links And Clear URLs

Render chips and clear-all as links. On a plain click, run the store action as the chip rule in SKILL.md says. `handleChange` then receives `"push"`.

## Search Pages

Pass `{ totalCount, dataSearch }` as provider data, with no handle. The store then owns the `q` term. Render the search box inside the provider as a `formProps()` form with `<input name="q">`. Include a hidden `q` input inside the filter/sort form, with the value from `state.query`.

## Gotchas

- Browser-side Storefront API refetches should use the same-origin SFAPI proxy, not the remote store domain. Use the `hydrogen-storefront-client` skill for the same-origin SFAPI proxy setup.
- Preserve unrelated query params when removing filters.
- If loading never settles, verify `dataSearch` and `urlSearch` normalize to the same string.
