<script setup lang="ts">
import { collectionRouteSearch } from "~/utils/collection-route-search";
import { toFetchQuery } from "~/utils/fetch-query";

const route = useRoute();
const urlSearch = computed(() => collectionRouteSearch(route));

// One key for every term, so the last results stay on the page while the next ones load. useFetch
// refetches when the query changes and cancels the request it replaces.
const { data } = await useFetch("/api/search", {
  key: "search",
  query: computed(() => toFetchQuery(urlSearch.value)),
});

const searchData = computed(
  () =>
    data.value ?? { term: "", dataSearch: "", products: [], availableFilters: [], totalCount: 0 },
);

useHead({
  title: () =>
    searchData.value.term
      ? `Search results for "${searchData.value.term}" — Mock.shop`
      : "Search — Mock.shop",
});
</script>

<template>
  <SearchBrowser
    :term="searchData.term"
    :total-count="searchData.totalCount"
    :data-search="searchData.dataSearch"
    :url-search="urlSearch"
    :products="searchData.products"
    :available-filters="searchData.availableFilters"
  />
</template>
