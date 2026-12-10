import type { IncompleteShopifyGlobal, ShopifyGlobalConfig } from "./global";

export default function initializeShopifyGlobal(config: ShopifyGlobalConfig) {
  const initialized = Symbol.for("shopify.hydrogen.global.initialized");
  const shopifyWindow: {
    Shopify?: IncompleteShopifyGlobal;
    [initialized]?: boolean;
  } = window;

  if (shopifyWindow[initialized] === true) return;

  const shopify = Object.assign((shopifyWindow.Shopify ??= {}), config, {
    // Configure Storefront Components in case they are used
    components: {
      config: {
        storeDomain: window.location.origin,
        country: config.country,
        // Storefront web components read the lowercase code with an underscore: `pt-BR` → `pt_br`.
        language: config.locale.toLowerCase().replace("-", "_"),
      },
    },
  });

  // Privacy banner defaults to hostname, which drops protocol/port. Use the current
  // host for tokenless consent requests.
  shopify.customerPrivacy.config.consentDomain = window.location.host;
  shopifyWindow[initialized] = true;
}
