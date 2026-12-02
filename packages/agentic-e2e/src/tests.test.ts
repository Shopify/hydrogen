import { describe, expect, it } from "vitest";

import {
  buildAddToCartObjective,
  buildBrowseObjective,
  buildChangeQuantityAndRemoveObjective,
  buildFilterCollectionObjective,
} from "./agent/objective.ts";
import {
  pinCollectionFilter,
  pinCollectionProduct,
  pinNonDefaultVariant,
  pinVariant,
  pinVariantWithTwoUnits,
  type PinnedCollectionFilter,
  type PinnedCollectionProduct,
  type PinnedVariant,
} from "./shopify/catalog.ts";
import {
  add,
  change,
  collectionUpdate,
  collectionUpdateSettled,
  collectionView,
  log,
  productView,
  settled,
  type Message,
} from "./test-fixtures/standard-event-messages.ts";
import { TEST_NAMES, testDefinition, type TestName } from "./tests.ts";

const PINNED: PinnedVariant = {
  productHandle: "board",
  productTitle: "Board",
  variantId: "gid://shopify/ProductVariant/1",
  selectedOptions: [{ name: "Size", value: "M" }],
};
const BROWSE_PINNED: PinnedCollectionProduct = {
  collectionHandle: "frontpage",
  productHandle: "lamp",
  productTitle: "Lamp",
};
const FILTER = { variantOption: { name: "color", value: "Blue" } };
const FILTER_PINNED: PinnedCollectionFilter = {
  collectionHandle: "shoes",
  filterLabel: "Color",
  valueLabel: "Blue",
  productFilter: FILTER,
  count: 3,
};
const LINE = "gid://shopify/CartLine/1?cart=secret-cart-token";
const ADD_PASS =
  "One add event held exactly 1 unit of the pinned variant and resolved with a cart, without cart user errors or stock or availability warnings.";
/** The add of the pinned variant, resolved. */
const ADDED: Message[] = [add("a"), settled("a")];

/** What each registry entry must do, and the events that make it stop and pass. */
const WIRING: Record<
  TestName,
  {
    pin: unknown;
    pinned: PinnedVariant | PinnedCollectionProduct | PinnedCollectionFilter;
    pinnedLine: string;
    startUrl: string;
    task: unknown;
    stopReason: string;
    /** The index of the event that must make the test stop. */
    stopAt: number;
    messages: Message[];
    pass: string;
  }
> = {
  "add-to-cart": {
    pin: pinVariant,
    pinned: PINNED,
    pinnedLine: `Pinned variant ${PINNED.variantId} of board`,
    startUrl: "https://shop.example/products/board",
    task: buildAddToCartObjective,
    stopReason: "Stopped by the command after the add event.",
    stopAt: 0,
    messages: ADDED,
    pass: ADD_PASS,
  },
  "choose-a-variant": {
    pin: pinNonDefaultVariant,
    pinned: PINNED,
    pinnedLine: `Pinned variant ${PINNED.variantId} of board`,
    startUrl: "https://shop.example/products/board",
    task: buildAddToCartObjective,
    stopReason: "Stopped by the command after the add event.",
    stopAt: 0,
    messages: ADDED,
    pass: ADD_PASS,
  },
  "change-quantity-and-remove": {
    pin: pinVariantWithTwoUnits,
    pinned: PINNED,
    pinnedLine: `Pinned variant ${PINNED.variantId} of board`,
    startUrl: "https://shop.example/products/board",
    task: buildChangeQuantityAndRemoveObjective,
    stopReason: "Stopped by the command after the cart changes.",
    stopAt: 7,
    messages: [
      add("a"),
      settled("a", 0, { lines: [{ id: LINE, quantity: 1 }] }),
      change("u1", 2, LINE),
      settled("u1", 0, { lines: [{ id: LINE, quantity: 2 }] }),
      change("u2", 1, LINE),
      settled("u2", 0, { lines: [{ id: LINE, quantity: 1 }] }),
      change("r", 0, LINE),
      settled("r", 0, { lines: [] }),
    ],
    pass: "The cart line went 1, 2, 1, removed, and every cart event resolved without cart user errors.",
  },
  "browse-from-collection": {
    pin: pinCollectionProduct,
    pinned: BROWSE_PINNED,
    pinnedLine: "Pinned product lamp in collection frontpage",
    startUrl: "https://shop.example/collections/frontpage",
    task: buildBrowseObjective,
    stopReason: "Stopped by the command after the product page opened.",
    stopAt: 1,
    messages: [collectionView("frontpage"), productView("page", "lamp")],
    pass: "The collection page dispatched shopify:collection:view for the pinned collection, and then the pinned product's page dispatched shopify:product:view.",
  },
  "filter-collection": {
    pin: pinCollectionFilter,
    pinned: FILTER_PINNED,
    pinnedLine: 'Pinned filter value "Blue" of "Color" (count 3) in collection shoes',
    startUrl: "https://shop.example/collections/shoes",
    task: buildFilterCollectionObjective,
    stopReason: "Stopped by the command after the collection update.",
    stopAt: 0,
    messages: [collectionUpdate("u", "shoes", [FILTER]), collectionUpdateSettled("u", 2)],
    pass: "The first collection update had only the pinned filter value and no sort key. Its promise resolved with 2 loaded products, from 1 to 3, the count of the filter value. This is an upper bound, not an exact count.",
  },
};

describe("testDefinition", () => {
  it.each(TEST_NAMES)(
    "wires %s to its pin, start page, task, stop rule, and verdict",
    async (test) => {
      const row = WIRING[test];
      const definition = testDefinition(test);
      const events = log(...row.messages);

      expect(definition.pin).toBe(row.pin);
      expect(definition.pinnedLine(row.pinned)).toBe(row.pinnedLine);
      expect(definition.startUrl(new URL("https://shop.example/?x=1"), row.pinned).href).toBe(
        row.startUrl,
      );
      expect(definition.task).toBe(row.task);
      expect(definition.stopReason).toBe(row.stopReason);
      expect(definition.stopWhen(events.slice(0, row.stopAt), 0)).toBe(false);
      expect(definition.stopWhen(events.slice(0, row.stopAt + 1), 0)).toBe(true);
      await expect(
        definition.verify(
          { events, agentStart: 0, agentCompleted: false, waitForOutcomes: async () => undefined },
          row.pinned,
        ),
      ).resolves.toEqual({ status: "pass", reason: row.pass });
    },
  );
});
