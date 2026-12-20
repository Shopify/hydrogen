<script setup lang="ts">
import { defaultI18n } from "@shared/config";
import { resolveShopIdentity, type StorefrontModeConfig } from "@shared/storefront-mode";
import { getShopifyScriptTags, initializeShopifyScripts } from "@shopify/hydrogen";

import { CartProvider, useServerRenderedCart } from "~/storefront/cart";
import { toHeadLink, toHeadScript } from "~/storefront/head-tags";
import { routeTemplates } from "~/utils/route-templates";

const route = useRoute();
const router = useRouter();
const storefrontConfig = useState<StorefrontModeConfig>("storefront-config");
const shopIdentity = resolveShopIdentity(storefrontConfig.value);
const nonce = import.meta.server
  ? useRequestEvent()?.context.csp?.nonce
  : document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce;
// Server-render the cart so the client starts with it instead of fetching it after mount.
const cartData = await useServerRenderedCart();
const shopifyScriptTags = getShopifyScriptTags({
  ...shopIdentity,
  i18n: defaultI18n,
  nonce,
});

const navigate = async (url: string) => {
  await router.push(url);
};

useHead({
  link: shopifyScriptTags.links.map(toHeadLink),
  script: shopifyScriptTags.scripts.map(toHeadScript),
});

onMounted(() => {
  void initializeShopifyScripts({
    navigate,
    routes: routeTemplates,
  });

  watch(
    () => route.fullPath,
    async () => {
      await nextTick();
      // A filter or sort change navigates too: keep focus on its control inside the page. Also keep
      // focus in the header search box: the customer went back to it while the page loaded.
      const main = document.getElementById("main-content");
      const active = document.activeElement;
      if (main && !main.contains(active) && !active?.matches('header input[name="q"]')) {
        main.focus({ preventScroll: true });
      }
    },
  );
});
</script>

<template>
  <CartProvider :initial-data="cartData ?? undefined">
    <div class="bg-white text-black">
      <a
        href="#main-content"
        class="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-full focus:bg-black focus:px-4 focus:py-2 focus:text-sm focus:font-bold focus:text-white"
      >
        Skip to main content
      </a>
      <Header />
      <NuxtPage />
      <Footer />
      <CartDrawer />
    </div>
  </CartProvider>
</template>
