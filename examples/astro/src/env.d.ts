/// <reference types="astro/client" />

import type { RequestStorefrontClient } from "@shared/request-storefront";
import type { StorefrontModeView } from "@shared/storefront-mode";
import type { ShopifyRequestContext } from "@shopify/hydrogen";

declare global {
  interface ImportMetaEnv {
    readonly MOCK_SHOP?: string;
    readonly PRIVATE_STOREFRONT_API_TOKEN?: string;
    readonly PUBLIC_STORE_DOMAIN?: string;
  }

  namespace App {
    interface Locals {
      storefront: StorefrontModeView;
      storefrontClient: RequestStorefrontClient;
      shopifyRequestContext: ShopifyRequestContext;
    }
  }
}

export {};
