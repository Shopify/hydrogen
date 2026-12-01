import {
  buildBrowseObjective,
  buildChangeQuantityAndRemoveObjective,
  buildAddToCartObjective,
} from "./agent/objective.ts";
import type { TestDefinition } from "./run.ts";
import {
  collectionUrl,
  pinCollectionProduct,
  pinNonDefaultVariant,
  pinVariant,
  pinVariantWithTwoUnits,
  productUrl,
  type PinnedVariant,
} from "./shopify/catalog.ts";
import { firstProductPageView, verifyBrowseFromCollection } from "./verdict/browse.ts";
import {
  addRecorded,
  cartLineChangesDecided,
  verifyAdd,
  verifyCartLineChanges,
} from "./verdict/cart.ts";

export const TEST_NAMES = [
  "add-to-cart",
  "choose-a-variant",
  "change-quantity-and-remove",
  "browse-from-collection",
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
    pin: pinVariant,
    pinnedLine: variantLine,
    startUrl: productPage,
    task: buildAddToCartObjective,
    stopReason: "Stopped by the command after the add event.",
    stopWhen: addRecorded,
    verify: (input, pinned) => verifyAdd({ ...input, variantId: pinned.variantId }),
  }),
  "choose-a-variant": defineTest({
    pin: pinNonDefaultVariant,
    pinnedLine: variantLine,
    startUrl: productPage,
    task: buildAddToCartObjective,
    stopReason: "Stopped by the command after the add event.",
    stopWhen: addRecorded,
    verify: (input, pinned) => verifyAdd({ ...input, variantId: pinned.variantId }),
  }),
  "change-quantity-and-remove": defineTest({
    pin: pinVariantWithTwoUnits,
    pinnedLine: variantLine,
    startUrl: productPage,
    task: buildChangeQuantityAndRemoveObjective,
    stopReason: "Stopped by the command after the cart changes.",
    stopWhen: cartLineChangesDecided,
    verify: (input, pinned) => verifyCartLineChanges({ ...input, variantId: pinned.variantId }),
  }),
  "browse-from-collection": defineTest({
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
