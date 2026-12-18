<script setup lang="ts">
import type { AvailableFilter, CollectionHistoryStrategy } from "@shopify/hydrogen";

import type { ProductCardData } from "~/components/ProductCard.vue";
import { CollectionProvider } from "~/storefront/collection";

const props = defineProps<{
  term: string;
  totalCount: number;
  dataSearch: string;
  urlSearch: string;
  products: ProductCardData[];
  availableFilters: AvailableFilter[];
}>();

const route = useRoute();

// The store owns the search term. The loader runs no search for an empty term, so there is no count.
const searchData = computed(() => ({
  totalCount: props.term ? props.totalCount : undefined,
  dataSearch: props.dataSearch,
}));

const searchPath = computed(() => {
  const params = new URLSearchParams({ q: props.term });
  return `/search?${params.toString()}`;
});

function handleChange(search: string, strategy: CollectionHistoryStrategy) {
  // Use the search string as it is, not router { query }: Vue Router nests keys that contain dots.
  void navigateTo(`${route.path}${search}`, { replace: strategy === "replace" });
}
</script>

<template>
  <CollectionProvider :data="searchData" :url-search="urlSearch" @change="handleChange">
    <SearchBrowserContent
      :term="term"
      :total-count="totalCount"
      :products="products"
      :available-filters="availableFilters"
      :search-path="searchPath"
    />
  </CollectionProvider>
</template>
