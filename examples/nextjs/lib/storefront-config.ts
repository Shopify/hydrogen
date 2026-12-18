import { shop, storefrontConfig } from "./config";
import { getOptionalPrivateStorefrontToken } from "./env";

/**
 * Shared Storefront config resolver with mock.shop fallback
 * (`hydrogen-storefront-client` + the example's zero-secrets contract).
 *
 * Used by both client factories (`storefront.ts` for the per-buyer cart-seed
 * client, `storefront-static.ts` for the shared-rate-limit catalog client) and
 * by `proxy.ts` so the request handlers hit the same store as the RSC data
 * path.
 *
 * When no `PRIVATE_STOREFRONT_API_TOKEN` is provisioned, the clients fall back
 * to mock.shop with tokenless public access (mock.shop is auth-free and rejects
 * any private token). With a real private token present,
 * `NEXT_PUBLIC_STORE_DOMAIN` must identify the store.
 *
 * mock.shop is a catalog of fictional stores, not one store. The default store at
 * `mock.shop` sells apparel basics; every other store lives on its own host
 * (for example, pets.mock.shop). Find a host using the search at https://mock.shop/llms.txt. Setting
 * `NEXT_PUBLIC_STORE_DOMAIN` to one of those hosts selects that catalog and keeps
 * the app in mock mode.
 */

export const MOCK_SHOP_DOMAIN = "mock.shop";

// Matches the whole hostname, so a value with a path, query or fragment does not pass as mock.shop.
export function isMockShopDomain(domain: string): boolean {
  return /^(?:[a-z0-9-]+\.)*mock\.shop$/i.test(domain);
}

const SESSION_SECRET_MIN_LENGTH = 32;

// Discriminated on `mode` so a private token can never be attached to a mock
// store, and a real store can never be created tokenless.
export type ResolvedStorefrontConfig =
  | { mode: "mock"; storeDomain: string }
  | { mode: "private"; storeDomain: string; privateStorefrontToken: string; storefrontId?: string };

let mockShopFallbackWarned = false;

/** Whether Customer Accounts are enabled for the resolved storefront.
 *
 * Sync on purpose: `resolveStorefrontConfig` is sync, and keeping this sync
 * removes the risk of a forgotten `await` producing a `Promise<boolean>`
 * that's always truthy when spread into `handlers` (which would silently
 * register the customer account handlers on mock.shop). Poka-yoke. */
export function isCustomerAccountsAvailable(): boolean {
  const { storeDomain } = resolveStorefrontConfig();
  return (
    !isMockShopDomain(storeDomain) &&
    Boolean(process.env.NEXT_PUBLIC_SHOP_ID) &&
    Boolean(process.env.NEXT_PUBLIC_CUSTOMER_ACCOUNT_API_CLIENT_ID) &&
    Boolean(process.env.SITE_ORIGIN) &&
    Boolean(
      process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= SESSION_SECRET_MIN_LENGTH,
    )
  );
}

export function resolveStorefrontConfig(): ResolvedStorefrontConfig {
  const privateStorefrontToken = getOptionalPrivateStorefrontToken();
  const configuredDomain = storefrontConfig.storeDomain;

  if (!privateStorefrontToken || isMockShopDomain(configuredDomain)) {
    const storeDomain = isMockShopDomain(configuredDomain) ? configuredDomain : MOCK_SHOP_DOMAIN;
    if (!mockShopFallbackWarned) {
      mockShopFallbackWarned = true;
      console.warn(
        `[hydrogen-example-nextjs] Running against mock.shop (${storeDomain}). ` +
          `Find other mock stores using the search at https://mock.shop/llms.txt. Set ` +
          `PRIVATE_STOREFRONT_API_TOKEN and NEXT_PUBLIC_STORE_DOMAIN to hit a real store.`,
      );
    }
    return { mode: "mock", storeDomain };
  }

  const storeDomain = configuredDomain;
  if (!storeDomain) {
    throw new Error(
      "NEXT_PUBLIC_STORE_DOMAIN is required when PRIVATE_STOREFRONT_API_TOKEN is set.",
    );
  }
  return {
    mode: "private",
    storeDomain,
    privateStorefrontToken,
    storefrontId: shop.storefrontId || undefined,
  };
}
