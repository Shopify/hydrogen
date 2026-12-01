import {
  buildBrowseObjective,
  buildChangeQuantityAndRemoveObjective,
  buildAddToCartObjective,
} from "./agent/objective.ts";
import {
  STOPPED_AFTER_CART_CHANGES,
  STOPPED_AT_ADD,
  STOPPED_AT_PRODUCT_PAGE,
} from "./agent/stagehand-agent.ts";
import type { TestDefinition } from "./run.ts";
import {
  collectionUrl,
  pinCollectionProduct,
  pinNonDefaultVariant,
  pinVariant,
  pinVariantWithTwoUnits,
  productUrl,
  type PinnedCollectionProduct,
  type PinnedVariant,
} from "./shopify/catalog.ts";
import {
  cartLineChangesDecided,
  firstProductPageView,
  verifyAdd,
  verifyBrowseFromCollection,
  verifyCartLineChanges,
} from "./verdict.ts";

export const TEST_NAMES = [
  "add-to-cart",
  "choose-a-variant",
  "change-quantity-and-remove",
  "browse-from-collection",
] as const;
export type TestName = (typeof TEST_NAMES)[number];
/** What each test pins in the active context. */
type PinnedByTest = {
  "add-to-cart": PinnedVariant;
  "choose-a-variant": PinnedVariant;
  "change-quantity-and-remove": PinnedVariant;
  "browse-from-collection": PinnedCollectionProduct;
};
/** The `pinned` field of a result. */
export type Pinned = PinnedByTest[TestName];

const variantLine = (pinned: PinnedVariant): string =>
  `Pinned variant ${pinned.variantId} of ${pinned.productHandle}`;
const productPage = (storefrontUrl: URL, pinned: PinnedVariant): URL =>
  productUrl(storefrontUrl, pinned.productHandle);

const TESTS: { [T in TestName]: TestDefinition<PinnedByTest[T]> } = {
  "add-to-cart": {
    pin: pinVariant,
    pinnedLine: variantLine,
    startUrl: productPage,
    task: buildAddToCartObjective,
    stopReason: STOPPED_AT_ADD,
    stopWhen: (log, agentStart, stop) => log.onFirstAdd(agentStart, stop),
    verify: (input, pinned) => verifyAdd({ ...input, variantId: pinned.variantId }),
  },
  "choose-a-variant": {
    pin: pinNonDefaultVariant,
    pinnedLine: variantLine,
    startUrl: productPage,
    task: buildAddToCartObjective,
    stopReason: STOPPED_AT_ADD,
    stopWhen: (log, agentStart, stop) => log.onFirstAdd(agentStart, stop),
    verify: (input, pinned) => verifyAdd({ ...input, variantId: pinned.variantId }),
  },
  "change-quantity-and-remove": {
    pin: pinVariantWithTwoUnits,
    pinnedLine: variantLine,
    startUrl: productPage,
    task: buildChangeQuantityAndRemoveObjective,
    stopReason: STOPPED_AFTER_CART_CHANGES,
    stopWhen: (log, agentStart, stop) =>
      log.onceWhen(() => cartLineChangesDecided(log.events, agentStart), stop),
    verify: (input, pinned) => verifyCartLineChanges({ ...input, variantId: pinned.variantId }),
  },
  "browse-from-collection": {
    pin: pinCollectionProduct,
    pinnedLine: (pinned) =>
      `Pinned product ${pinned.productHandle} in collection ${pinned.collectionHandle}`,
    startUrl: (storefrontUrl, pinned) => collectionUrl(storefrontUrl, pinned.collectionHandle),
    task: buildBrowseObjective,
    stopReason: STOPPED_AT_PRODUCT_PAGE,
    stopWhen: (log, agentStart, stop) =>
      log.onceWhen(() => firstProductPageView(log.events, agentStart) !== undefined, stop),
    // No promise to wait for: `waitForOutcomes` is not used.
    verify: async (input, pinned) =>
      verifyBrowseFromCollection({
        events: input.events,
        agentStart: input.agentStart,
        agentCompleted: input.agentCompleted,
        collectionHandle: pinned.collectionHandle,
        productHandle: pinned.productHandle,
      }),
  },
};

/** The registry entry of `test`, typed with the pin of that test. */
export function testDefinition<T extends TestName>(test: T): TestDefinition<PinnedByTest[T]> {
  return TESTS[test];
}
