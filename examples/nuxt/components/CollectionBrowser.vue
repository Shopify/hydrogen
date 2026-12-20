<script setup lang="ts">
import type { AvailableFilter, CollectionHistoryStrategy } from "@shopify/hydrogen";

import type { ProductCardData } from "~/components/ProductCard.vue";
import { CollectionProvider } from "~/storefront/collection";

const props = defineProps<{
  title: string;
  description: string | null;
  id: string;
  handle: string;
  dataSearch: string;
  urlSearch: string;
  products: ProductCardData[];
  availableFilters: AvailableFilter[];
}>();

const route = useRoute();

// The count comes from the same data as the product grid, so the update event reports the shown count.
const collectionData = computed(() => ({
  id: props.id,
  handle: props.handle,
  productsCount: props.products.length,
  dataSearch: props.dataSearch,
}));

function handleChange(search: string, strategy: CollectionHistoryStrategy) {
  // Use the search string as it is, not router { query }: Vue Router nests keys that contain dots.
  void navigateTo(`${route.path}${search}`, { replace: strategy === "replace" });
}
</script>

<template>
  <CollectionProvider :data="collectionData" :url-search="urlSearch" @change="handleChange">
    <CollectionBrowserContent
      :title="title"
      :description="description"
      :products="products"
      :available-filters="availableFilters"
      :collection-path="route.path"
    />
  </CollectionProvider>
</template>
