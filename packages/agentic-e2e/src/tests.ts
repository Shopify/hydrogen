import {
  buildBrowseObjective,
  buildChangeQuantityAndRemoveObjective,
  buildAddToCartObjective,
  buildFilterCollectionObjective,
  buildHandOffToCheckoutObjective,
  buildSearchForProductObjective,
} from "./agent/objective.ts";
import type { TestDefinition } from "./run.ts";
import {
  collectionUrl,
  homeUrl,
  pinCollectionFilter,
  pinCollectionProduct,
  pinNonDefaultVariant,
  pinSearchProduct,
  pinVariant,
  pinVariantWithTwoUnits,
  productUrl,
  type PinnedVariant,
} from "./shopify/catalog.ts";
import {
  firstCollectionUpdate,
  firstProductPageView,
  verifyBrowseFromCollection,
  verifyFilterCollection,
} from "./verdict/browse.ts";
import {
  addRecorded,
  cartLineChangesDecided,
  verifyAdd,
  verifyCartLineChanges,
} from "./verdict/cart.ts";
import { verifyHandOffToCheckout } from "./verdict/checkout.ts";
import { verifySearchForProduct } from "./verdict/search.ts";

export const TEST_NAMES = [
  "add-to-cart",
  "choose-a-variant",
  "change-quantity-and-remove",
  "browse-from-collection",
  "hand-off-to-checkout",
  "filter-collection",
  "search-for-product",
] as const;
export type TestName = (typeof TEST_NAMES)[number];

const variantLine = (pinned: PinnedVariant): string =>
  `Pinned variant ${pinned.variantId} of ${pinned.productHandle}`;
const productPage = (storefrontUrl: URL, pinned: PinnedVariant): URL =>
  productUrl(storefrontUrl, pinned.productHandle);

/** Returns `definition`, typed with the pin `P` that its `pin` function returns. */
function defineTest<P>(definition: TestDefinition<P>): TestDefinition<P> {
  return definition;
}

/** Each test, defined in one entry. */
const TESTS = {
  "add-to-cart": defineTest({
    help: "Pins the API default variant, selectedOrFirstAvailableVariant.",
    pin: pinVariant,
    pinnedLine: variantLine,
    startUrl: productPage,
    task: buildAddToCartObjective,
    stopReason: "Stopped by the command after the add event.",
    stopWhen: addRecorded,
    verify: (input, pinned) => verifyAdd({ ...input, variantId: pinned.variantId }),
  }),
  "choose-a-variant": defineTest({
    help: [
      "Pins an available variant that is not the API default.",
      "The command does not check which variant the page selects first,",
      "so a pass does not prove that the agent changed the selection.",
    ].join(" "),
    pin: pinNonDefaultVariant,
    pinnedLine: variantLine,
    startUrl: productPage,
    task: buildAddToCartObjective,
    stopReason: "Stopped by the command after the add event.",
    stopWhen: addRecorded,
    verify: (input, pinned) => verifyAdd({ ...input, variantId: pinned.variantId }),
  }),
  "change-quantity-and-remove": defineTest({
    help: [
      "Pins the API default variant, selectedOrFirstAvailableVariant,",
      "when a tokenless cartCreate accepts 2 units of it",
      "(at most 5 variants are checked, and each check leaves one unused cart on the shop).",
      "The agent adds 1 unit, changes the quantity to 2 and back to 1 in the cart, and removes the item.",
    ].join(" "),
    pin: pinVariantWithTwoUnits,
    pinnedLine: variantLine,
    startUrl: productPage,
    task: buildChangeQuantityAndRemoveObjective,
    stopReason: "Stopped by the command after the cart changes.",
    stopWhen: cartLineChangesDecided,
    verify: (input, pinned) => verifyCartLineChanges({ ...input, variantId: pinned.variantId }),
  }),
  "browse-from-collection": defineTest({
    help: [
      "Pins, among the first 20 collections, the first one that has a product available for sale",
      "whose title is unique among its first 50 products, and that product.",
      "Opens /collections/<handle>. The agent opens the product's page from the collection page.",
      "Passes when the page dispatched shopify:collection:view for the collection,",
      'and then shopify:product:view with context "page" for the product.',
    ].join(" "),
    pin: pinCollectionProduct,
    pinnedLine: (pinned) =>
      `Pinned product ${pinned.productHandle} in collection ${pinned.collectionHandle}`,
    startUrl: (storefrontUrl, pinned) => collectionUrl(storefrontUrl, pinned.collectionHandle),
    task: buildBrowseObjective,
    stopReason: "Stopped by the command after the product page opened.",
    stopWhen: (events, agentStart) => firstProductPageView(events, agentStart) !== undefined,
    // No promise to wait for: `waitForOutcomes` is not used.
    verify: async (input, pinned) =>
      verifyBrowseFromCollection({
        ...input,
        collectionHandle: pinned.collectionHandle,
        productHandle: pinned.productHandle,
      }),
  }),
  "hand-off-to-checkout": defineTest({
    help: [
      "Pins the API default variant, selectedOrFirstAvailableVariant.",
      "The agent adds 1 unit and clicks the store's Checkout button.",
      "Passes when the browser navigates to /checkouts/cn/<token>",
      "and the Storefront API cart of that token holds the variant.",
      "The Shop Pay button is not tested.",
    ].join(" "),
    pin: pinVariant,
    pinnedLine: variantLine,
    startUrl: productPage,
    task: buildHandOffToCheckoutObjective,
    stopReason: "Stopped by the command after the browser navigated to checkout.",
    stopWhen: (_events, _agentStart, checkout) => checkout !== undefined,
    verify: async (input, pinned) =>
      verifyHandOffToCheckout({ ...input, variantId: pinned.variantId }),
  }),
  "filter-collection": defineTest({
    help: [
      "Pins, among the first 20 collections, a LIST filter value with unique labels",
      "whose count is from 1 to less than the number of the collection's first 50 products",
      "(smallest count first, checked with a filtered product query).",
      "Opens /collections/<handle>. The agent applies that one filter value with the page's own controls.",
      "Passes when the first shopify:collection:update is for the collection,",
      "has only that filter and no sort key, and its promise resolves with from 1 to count loaded products",
      "(an upper bound, not an exact count).",
    ].join(" "),
    pin: pinCollectionFilter,
    pinnedLine: (pinned) =>
      `Pinned filter value ${JSON.stringify(pinned.valueLabel)} of ${JSON.stringify(pinned.filterLabel)} (count ${pinned.count}) in collection ${pinned.collectionHandle}`,
    startUrl: (storefrontUrl, pinned) => collectionUrl(storefrontUrl, pinned.collectionHandle),
    task: buildFilterCollectionObjective,
    stopReason: "Stopped by the command after the collection update.",
    stopWhen: (events, agentStart) => firstCollectionUpdate(events, agentStart) !== undefined,
    verify: async (input, pinned) =>
      verifyFilterCollection({
        ...input,
        collectionHandle: pinned.collectionHandle,
        productFilter: pinned.productFilter,
        count: pinned.count,
      }),
  }),
  "search-for-product": defineTest({
    help: [
      "Pins the first of the first 10 products available for sale whose title",
      "(1 to 200 characters, no leading or trailing spaces) a Storefront API product search",
      "shows in its first 3 results, with no other result of the same title (at most 11 requests).",
      "Opens the home page. The agent searches for the title with the store's search form",
      "(no suggestions) and opens the product's page from the search results.",
      'Passes when shopify:product:view with context "page" is for the product, and before it',
      "the page dispatched shopify:search:update for the title without filters or a sort key,",
      "whose promise resolved with a totalCount of 1 or more,",
      'and, between that search and the page view, shopify:product:view with context "search"',
      "for the product (its search result card).",
    ].join(" "),
    pin: pinSearchProduct,
    pinnedLine: (pinned) =>
      `Pinned product ${pinned.productHandle} for the search ${JSON.stringify(pinned.productTitle)}`,
    startUrl: (storefrontUrl) => homeUrl(storefrontUrl),
    task: buildSearchForProductObjective,
    stopReason: "Stopped by the command after the product page opened.",
    stopWhen: (events, agentStart) => firstProductPageView(events, agentStart) !== undefined,
    verify: async (input, pinned) =>
      verifySearchForProduct({
        ...input,
        productHandle: pinned.productHandle,
        productTitle: pinned.productTitle,
      }),
  }),
} satisfies Record<TestName, unknown>;

/** What each test pins in the active context, from its entry in {@link TESTS}. */
type PinnedByTest = {
  [T in TestName]: (typeof TESTS)[T] extends TestDefinition<infer P> ? P : never;
};
/** The `pinned` field of a result. */
export type Pinned = PinnedByTest[TestName];

/** The registry entry of `test`, typed with the pin of that test. */
export function testDefinition<T extends TestName>(test: T): TestDefinition<PinnedByTest[T]> {
  const tests: { [K in TestName]: TestDefinition<PinnedByTest[K]> } = TESTS;
  return tests[test];
}
