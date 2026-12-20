import { expect, type Locator, type Page } from "@playwright/test";

import { createContractError } from "../../src/contract";
import { clickScriptedSubmit, isScriptRequest } from "../../src/scripted-submit";
import { test, type CartTestProduct } from "./config";

const CART_SETTLE_TIMEOUT_MS = 30_000;
const ADD_TO_CART_NAME = /add to cart/i;
const CART_CONTROL_NAME = /^(?:open |view )?cart\b/i;
const REMOVE_CONTROL_NAME = /remove/i;
const INCREASE_CONTROL_NAME = /increase|^\+$/i;
const DECREASE_CONTROL_NAME = /decrease|^[-−]$/i;
const CART_ENDPOINT_PATTERN = "**/api/cart";
const CART_TOTALS_UPDATING_TEXT = "Updating cart totals";
const CART_TOTALS_UPDATED_TEXT = "Cart totals updated";
// How much slower than the host CPU the slow-device test runs the page.
const SLOW_DEVICE_CPU_THROTTLING_RATE = 6;

type CartExpectation = {
  readonly cartPath: string;
  readonly productTitle: string;
  readonly variantLabel: string;
};

test("cart accepts selected variant", async ({ data, page }) => {
  await addProductToCart(page, data.products, data.paths.cart);
});

// A slow device hydrates the page late, so an add can settle before cart UI that waits for the
// cart's first load has mounted. The status region must still report the change.
test("cart status reports an add on a slow device", async ({ browserName, data, page }) => {
  test.skip(browserName !== "chromium", "CPU throttling needs the Chrome DevTools Protocol");
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setCPUThrottlingRate", { rate: SLOW_DEVICE_CPU_THROTTLING_RATE });

  await addProductToCart(page, data.products, data.paths.cart);
});

test("cart page shows added product", async ({ data, page }) => {
  const expectation = await addProductToCart(page, data.products, data.paths.cart);

  await expectCartLine(page, expectation);
});

test("cart quantity increases and decreases", async ({ data, page }) => {
  const expectation = await addProductToCart(page, data.products, data.paths.cart);

  await increaseCartLineQuantity(page, expectation);
  await decreaseCartLineQuantity(page, expectation);
});

test("cart removes product", async ({ data, page }) => {
  const expectation = await addProductToCart(page, data.products, data.paths.cart);

  await removeCartLine(page, expectation);
});

test("cart rolls back an optimistic add beyond available stock", async ({ data, page }) => {
  const product = data.stockLimitProduct;
  if (!product) {
    test.skip(true, "No finite-stock product could be seeded to its maximum quantity");
    return;
  }

  const expectation = await tryAddProductToCart(page, product, data.paths.cart);
  if (!expectation) {
    throw createContractError({
      capability: "product-cart",
      routePath: product.path,
      expectation: "The discovered stock-limit product exposes an enabled Add to cart button.",
      likelyFix: "Keep the discovered in-stock variant available on its product page.",
      docsAnchor: "#cart-line-items",
    });
  }
  await setCartLineQuantity(page, expectation, product.maxQuantity);

  const requestGate = createRequestGate();
  const firstReadGate = createRequestGate();
  let firstReadSeen = false;
  // A storefront may load the cart in the browser. Hold that first read until after the click, so
  // the add starts during the load and must still build on the line already at the stock limit.
  // Hold the change until the test has checked the optimistic quantity.
  const productPathname = new URL(product.path, "http://storefront.test").pathname;
  await page.route(CART_ENDPOINT_PATTERN, async (route) => {
    const request = route.request();
    // Hold only the script's requests. A held document load keeps the page waiting for it.
    const fromScript = isScriptRequest(request);
    if (fromScript && request.method() === "POST") {
      await requestGate.wait;
    } else if (
      fromScript &&
      !firstReadSeen &&
      new URL(request.frame().url()).pathname === productPathname
    ) {
      firstReadSeen = true;
      await firstReadGate.wait;
    }
    await route.continue();
  });
  await page.goto(product.path);

  const addToCart = page.getByRole("button", { name: ADD_TO_CART_NAME }).first();

  try {
    await clickScriptedSubmit(page, addToCart, CART_SETTLE_TIMEOUT_MS);
    firstReadGate.release();
    const line = await openCartOverlayFor(page, product.productTitle);
    await expect(line).toBeVisible({ timeout: CART_SETTLE_TIMEOUT_MS });
    const quantityInput = await quantityInputFor(line, product.path);
    await expect
      .poll(() => numericInputValue(quantityInput), {
        message: `Expected cart line quantity to optimistically increase from ${product.maxQuantity} to ${product.maxQuantity + 1}.`,
      })
      .toBe(product.maxQuantity + 1);
    await expectCartTotalsStatus(page, CART_TOTALS_UPDATING_TEXT, data.paths.cart);

    requestGate.release();
    await expect
      .poll(() => numericInputValue(quantityInput), {
        message: `Expected cart line quantity to roll back to the stock limit of ${product.maxQuantity}.`,
      })
      .toBe(product.maxQuantity);
    await expectCartTotalsStatus(page, CART_TOTALS_UPDATED_TEXT, data.paths.cart);
  } finally {
    firstReadGate.release();
    requestGate.release();
    await unrouteAfterHeldRequests(page);
  }
});

// Removes the page's routes after the requests that they hold continue. When `page.unroute`
// removes the last route first, Playwright continues the held requests itself, and the late
// `route.continue()` in the handler throws "Route is already handled!".
async function unrouteAfterHeldRequests(page: Page): Promise<void> {
  await page.unrouteAll({ behavior: "wait" });
}

function createRequestGate(): { wait: Promise<void>; release: () => void } {
  let release: (() => void) | undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release: () => release?.() };
}

async function addProductToCart(
  page: Page,
  products: readonly CartTestProduct[],
  cartPath: string,
): Promise<CartExpectation> {
  for (const product of products) {
    const expectation = await tryAddProductToCart(page, product, cartPath);
    if (expectation !== null) return expectation;
  }

  throw createContractError({
    capability: "product-cart",
    routePath: cartPath,
    expectation: "At least one cart enabled product page exposes an enabled Add to cart button.",
    likelyFix:
      "Ensure the test store has an in-stock product variant with an enabled Add to cart button.",
    docsAnchor: "#cart-line-items",
  });
}

async function tryAddProductToCart(
  page: Page,
  product: CartTestProduct,
  cartPath: string,
): Promise<CartExpectation | null> {
  await page.goto(product.path);

  const expectation = {
    cartPath,
    productTitle: product.productTitle,
    variantLabel: product.variantLabel,
  };
  const addToCart = page.getByRole("button", { name: ADD_TO_CART_NAME }).first();
  const isCartVisible = await addToCart
    .waitFor({ state: "visible", timeout: CART_SETTLE_TIMEOUT_MS })
    .then(() => true)
    .catch(() => false);
  const isCartEnabled = isCartVisible && (await addToCart.isEnabled().catch(() => false));
  if (!isCartEnabled) return null;

  await clickScriptedSubmit(page, addToCart, CART_SETTLE_TIMEOUT_MS);
  const line = cartOverlayLineFor(page, expectation.productTitle);
  await expect(line).toBeVisible({
    timeout: CART_SETTLE_TIMEOUT_MS,
  });
  await expectCartTotalsStatus(page, CART_TOTALS_UPDATED_TEXT, cartPath);
  await page.goto(cartPath);
  await expectCartLine(page, expectation);

  return expectation;
}

async function setCartLineQuantity(
  page: Page,
  expectation: CartExpectation,
  quantity: number,
): Promise<void> {
  const line = await expectCartLine(page, expectation);
  const quantityInput = await quantityInputFor(line, expectation.cartPath);
  const requestGate = createRequestGate();
  await page.route(CART_ENDPOINT_PATTERN, async (route) => {
    if (isScriptRequest(route.request())) await requestGate.wait;
    await route.continue();
  });

  try {
    await quantityInput.fill(String(quantity));
    await quantityInput.press("Tab");
    await expectCartTotalsStatus(page, CART_TOTALS_UPDATING_TEXT, expectation.cartPath);
    requestGate.release();
    await expect
      .poll(() => numericInputValue(quantityInput), {
        message: `Expected cart line quantity to settle at the discovered stock limit of ${quantity}.`,
      })
      .toBe(quantity);
    await expectCartTotalsStatus(page, CART_TOTALS_UPDATED_TEXT, expectation.cartPath);
  } finally {
    requestGate.release();
    await unrouteAfterHeldRequests(page);
  }
}

async function expectCartLine(page: Page, expectation: CartExpectation): Promise<Locator> {
  const line = cartLineFor(page, expectation.productTitle);
  await expect(line).toBeVisible({ timeout: CART_SETTLE_TIMEOUT_MS });

  if (shouldAssertVariant(expectation.variantLabel)) {
    await expect(line.getByText(expectation.variantLabel, { exact: false })).toBeVisible();
  }

  return line;
}

async function increaseCartLineQuantity(page: Page, expectation: CartExpectation): Promise<void> {
  const line = await expectCartLine(page, expectation);
  const quantityInput = await quantityInputFor(line, expectation.cartPath);
  const initialQuantity = await numericInputValue(quantityInput);
  const increase = await lineButton(
    line,
    INCREASE_CONTROL_NAME,
    "increase quantity",
    expectation.cartPath,
  );

  await increase.click();
  await expect
    .poll(() => numericInputValue(quantityInput), {
      message: `Expected cart line quantity to increase from ${initialQuantity} to ${initialQuantity + 1}.`,
    })
    .toBe(initialQuantity + 1);
}

async function decreaseCartLineQuantity(page: Page, expectation: CartExpectation): Promise<void> {
  const line = await expectCartLine(page, expectation);
  const quantityInput = await quantityInputFor(line, expectation.cartPath);
  const initialQuantity = await numericInputValue(quantityInput);
  const decrease = await lineButton(
    line,
    DECREASE_CONTROL_NAME,
    "decrease quantity",
    expectation.cartPath,
  );

  await decrease.click();
  await expect
    .poll(() => numericInputValue(quantityInput), {
      message: `Expected cart line quantity to decrease from ${initialQuantity} to ${initialQuantity - 1} after quantity increase succeeded.`,
    })
    .toBe(initialQuantity - 1);
}

async function removeCartLine(page: Page, expectation: CartExpectation): Promise<void> {
  const line = await expectCartLine(page, expectation);
  const remove = await lineButton(
    line,
    REMOVE_CONTROL_NAME,
    "remove line item",
    expectation.cartPath,
  );

  await remove.click();
  await expect(line).not.toBeVisible({ timeout: CART_SETTLE_TIMEOUT_MS });
}

function cartOverlayLineFor(page: Page, productTitle: string): Locator {
  return page.getByRole("dialog").getByRole("listitem").filter({ hasText: productTitle }).first();
}

async function openCartOverlayFor(page: Page, productTitle: string): Promise<Locator> {
  const line = cartOverlayLineFor(page, productTitle);
  const dialog = page.getByRole("dialog").first();
  const cartControl = page
    .getByRole("button", { name: CART_CONTROL_NAME })
    .or(page.getByRole("link", { name: CART_CONTROL_NAME }))
    .first();
  // `isVisible()` has no timeout, and it waits for a document load in progress. This bounded check
  // waits for the same load, so a page that never finishes loading fails here.
  await expect(line.or(dialog).or(cartControl).first()).toBeVisible({
    timeout: CART_SETTLE_TIMEOUT_MS,
  });
  if ((await line.isVisible()) || (await dialog.isVisible())) return line;

  await cartControl.click();
  return line;
}

async function expectCartTotalsStatus(
  page: Page,
  message: string,
  cartPath: string,
): Promise<void> {
  try {
    await expect(page.getByRole("status").filter({ hasText: message }).first()).toBeAttached({
      timeout: CART_SETTLE_TIMEOUT_MS,
    });
  } catch {
    const statuses = await page
      .getByRole("status")
      .allTextContents()
      .then((texts) => texts.map((text) => text.trim()).filter(Boolean))
      .catch(() => []);
    const alerts = await page
      .getByRole("alert")
      .allTextContents()
      .then((texts) => texts.map((text) => text.trim()).filter(Boolean))
      .catch(() => []);
    const observed = [
      statuses.length > 0 ? `status=${JSON.stringify(statuses)}` : null,
      alerts.length > 0 ? `alert=${JSON.stringify(alerts)}` : null,
    ]
      .filter((entry): entry is string => entry !== null)
      .join(", ");

    throw createContractError({
      capability: "cart-status",
      routePath: cartPath,
      expectation: `Cart exposes a status region containing "${message}" while totals settle.${observed ? ` Observed: ${observed}.` : ""}`,
      likelyFix:
        'Render a role="status" region that changes from updating to updated around cart mutations.',
      docsAnchor: "#cart-line-items",
    });
  }
}

function cartLineFor(page: Page, productTitle: string): Locator {
  return page.getByRole("main").getByRole("listitem").filter({ hasText: productTitle }).first();
}

async function quantityInputFor(line: Locator, cartPath: string): Promise<Locator> {
  const textbox = line.getByRole("textbox").first();
  if (await textbox.isVisible().catch(() => false)) return textbox;

  const spinbutton = line.getByRole("spinbutton").first();
  if (await spinbutton.isVisible().catch(() => false)) return spinbutton;

  throw createContractError({
    capability: "cart-line",
    routePath: cartPath,
    expectation: "Cart line item exposes a visible quantity input.",
    likelyFix: "Label the cart line quantity control and keep it inside the line item.",
    docsAnchor: "#cart-line-items",
  });
}

async function numericInputValue(input: Locator): Promise<number> {
  const value = await input.inputValue();
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function shouldAssertVariant(variantLabel: string): boolean {
  return variantLabel !== "" && variantLabel.toLowerCase() !== "default title";
}

async function lineButton(
  line: Locator,
  name: RegExp,
  purpose: string,
  cartPath: string,
): Promise<Locator> {
  const button = line.getByRole("button", { name }).first();
  if (await button.isVisible().catch(() => false)) return button;

  throw createContractError({
    capability: "cart-line",
    routePath: cartPath,
    expectation: "Cart line item exposes a visible button for " + purpose + ".",
    likelyFix: "Add accessible names to cart line quantity and remove controls.",
    docsAnchor: "#cart-line-items",
  });
}
