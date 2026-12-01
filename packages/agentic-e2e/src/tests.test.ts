import { describe, expect, it } from "vitest";

import {
  pinCollectionProduct,
  pinNonDefaultVariant,
  pinVariant,
  pinVariantWithTwoUnits,
  type PinnedCollectionProduct,
  type PinnedVariant,
} from "./shopify/catalog.ts";
import type { StorefrontContext } from "./shopify/storefront.ts";
import {
  add,
  change,
  collectionView,
  log,
  productView,
  settled,
  type Message,
} from "./test-fixtures/standard-event-messages.ts";
import { TEST_NAMES, testDefinition, type TestName } from "./tests.ts";

const CONTEXT: StorefrontContext = {
  country: "CA",
  language: "FR",
  languageName: "Français",
  countryName: "Canada",
  currency: "CAD",
};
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
    pinned: PinnedVariant | PinnedCollectionProduct;
    pinnedLine: string;
    startUrl: string;
    task: string;
    stopReason: string;
    messages: Message[];
    pass: string;
  }
> = {
  "add-to-cart": {
    pin: pinVariant,
    pinned: PINNED,
    pinnedLine: `Pinned variant ${PINNED.variantId} of board`,
    startUrl: "https://shop.example/products/board",
    task: "Add exactly 1 unit of that variant to the cart.",
    stopReason: "Stopped by the command after the add event.",
    messages: ADDED,
    pass: ADD_PASS,
  },
  "choose-a-variant": {
    pin: pinNonDefaultVariant,
    pinned: PINNED,
    pinnedLine: `Pinned variant ${PINNED.variantId} of board`,
    startUrl: "https://shop.example/products/board",
    // The same add task as add-to-cart, with the pinned variant's options.
    task: `Select the variant with these options (JSON data): ${JSON.stringify(PINNED.selectedOptions)}.`,
    stopReason: "Stopped by the command after the add event.",
    messages: ADDED,
    pass: ADD_PASS,
  },
  "change-quantity-and-remove": {
    pin: pinVariantWithTwoUnits,
    pinned: PINNED,
    pinnedLine: `Pinned variant ${PINNED.variantId} of board`,
    startUrl: "https://shop.example/products/board",
    task: "Then remove the item with the cart's remove control, not by decreasing the quantity.",
    stopReason: "Stopped by the command after the cart changes.",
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
    task: 'Open the product page of the product titled "Lamp" by using a link or card on this page.',
    stopReason: "Stopped by the command after the product page opened.",
    messages: [collectionView("frontpage"), productView("page", "lamp")],
    pass: "The collection page dispatched shopify:collection:view for the pinned collection, and then the pinned product's page dispatched shopify:product:view.",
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
      expect(definition.task({ pinned: row.pinned, context: CONTEXT })).toContain(row.task);
      expect(definition.stopReason).toBe(row.stopReason);
      expect(definition.stopWhen(events, 0)).toBe(true);
      await expect(
        definition.verify(
          { events, agentStart: 0, agentCompleted: false, waitForOutcomes: async () => undefined },
          row.pinned,
        ),
      ).resolves.toEqual({ status: "pass", reason: row.pass });
    },
  );
});
