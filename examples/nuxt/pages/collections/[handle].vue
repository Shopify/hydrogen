<script setup lang="ts">
import { AnalyticsEvent, getAnalytics } from "~/storefront/analytics";
import { collectionRouteSearch } from "~/utils/collection-route-search";
import { toFetchQuery } from "~/utils/fetch-query";

const route = useRoute();
const handle = computed(() => route.params.handle as string);
const urlSearch = computed(() => collectionRouteSearch(route));

// useFetch refetches when the query changes and cancels the request it replaces, so the data and
// its dataSearch always come from the latest URL.
const { data } = await useFetch(() => `/api/collections/${encodeURIComponent(handle.value)}`, {
  key: computed(() => `collection-${handle.value}`),
  query: computed(() => toFetchQuery(urlSearch.value)),
});

if (!data.value?.collection) {
  throw createError({ statusCode: 404, statusMessage: "Collection not found" });
}

const collection = computed(() => {
  const collectionValue = data.value?.collection;
  if (!collectionValue) {
    throw createError({ statusCode: 404, statusMessage: "Collection not found" });
  }

  return collectionValue;
});

function publishCollectionView() {
  const analytics = getAnalytics();
  if (!analytics) return;

  analytics.publish(AnalyticsEvent.COLLECTION_VIEWED, {
    collection: {
      id: collection.value.id,
      handle: collection.value.handle,
    },
    url: window.location.href,
  });
}

onMounted(() => {
  publishCollectionView();
  watch(() => collection.value.handle, publishCollectionView);
});

useHead({ title: () => `${collection.value.title} — Mock.shop` });
</script>

<template>
  <CollectionBrowser
    :title="collection.title"
    :description="collection.description"
    :id="collection.id"
    :handle="collection.handle"
    :data-search="data?.dataSearch ?? ''"
    :url-search="urlSearch"
    :products="collection.products.nodes"
    :available-filters="collection.products.filters"
  />
</template>
