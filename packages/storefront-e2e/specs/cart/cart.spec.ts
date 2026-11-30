import { expect, type Locator, type Page, type Request } from "@playwright/test";

import { createContractError } from "../../src/contract";
import { test, type CartTestProduct, type StockLimitCartTestProduct } from "./config";

const CART_SETTLE_TIMEOUT_MS = 15_000;
const ADD_TO_CART_NAME = /add to cart/i;
const CART_CONTROL_NAME = /^(?:open |view )?cart\b/i;
const REMOVE_CONTROL_NAME = /remove/i;
const INCREASE_CONTROL_NAME = /increase|^\+$/i;
const DECREASE_CONTROL_NAME = /decrease|^[-−]$/i;
const CART_ENDPOINT_PATTERN = "**/api/cart";
const CART_TOTALS_UPDATING_TEXT = "Updating cart totals";
const CART_TOTALS_UPDATED_TEXT = "Cart totals updated";

type CartExpectation = {
  readonly cartPath: string;
  readonly productTitle: string;
  readonly variantLabel: string;
};

test("cart accepts selected variant", async ({ data, page }) => {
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

  // DIAGNOSTICS (temporary): record what happens to the cart reads, printed only on failure.
  const diagnostics = recordCartDiagnostics(page);

  try {
    await runStockLimitScenario(page, product, data.paths.cart, diagnostics.note);
  } catch (error) {
    console.log(`[cart-diagnostics]\n${diagnostics.lines.join("\n")}`);
    throw error;
  }
});

function isCartRequest(request: Request): boolean {
  return new URL(request.url()).pathname.endsWith("/api/cart");
}

function frameUrl(request: Request): string {
  try {
    return request.frame().url();
  } catch {
    return "<no frame>";
  }
}

function recordCartDiagnostics(page: Page): {
  lines: string[];
  note: (message: string) => void;
} {
  const start = Date.now();
  const lines: string[] = [];
  const note = (message: string) => lines.push(`+${Date.now() - start}ms ${message}`);

  page.on("console", (message) => note(`console.${message.type()}: ${message.text()}`));
  page.on("pageerror", (error) => note(`pageerror: ${error.message}`));
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) note(`navigated: ${frame.url()}`);
  });
  page.on("request", (request) => {
    if (!isCartRequest(request)) return;
    void request.allHeaders().then((headers) => {
      const cookieNames = (headers.cookie ?? "")
        .split(";")
        .map((cookie) => cookie.split("=")[0]?.trim())
        .filter(Boolean);
      note(
        `request ${request.method()} frame=${frameUrl(request)} cookies=[${cookieNames.join(",")}]`,
      );
    });
  });
  page.on("requestfailed", (request) => {
    if (!isCartRequest(request)) return;
    note(
      `requestfailed ${request.method()} frame=${frameUrl(request)}: ${request.failure()?.errorText}`,
    );
  });
  page.on("response", (response) => {
    if (!isCartRequest(response.request())) return;
    void response
      .text()
      .catch((error: unknown) => `<body unavailable: ${String(error)}>`)
      .then((body) => {
        const summary = body.replace(/"(checkoutUrl|id)":"[^"]*"/g, '"$1":"…"').slice(0, 400);
        note(`response ${response.request().method()} ${response.status()}: ${summary}`);
      });
  });

  return { lines, note };
}

async function runStockLimitScenario(
  page: Page,
  product: StockLimitCartTestProduct,
  cartPath: string,
  note: (message: string) => void,
): Promise<void> {
  const expectation = await tryAddProductToCart(page, product, cartPath);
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
  note("--- stock limit set, starting the held scenario ---");

  const requestGate = createRequestGate();
  const firstReadGate = createRequestGate();
  let firstReadSeen = false;
  // A storefront may load the cart in the browser. Hold that first read until after the click, so
  // the add starts during the load and must still build on the line already at the stock limit.
  // Hold the change until the test has checked the optimistic quantity.
  const productPathname = new URL(product.path, "http://storefront.test").pathname;
  await page.route(CART_ENDPOINT_PATTERN, async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      note("route: holding POST");
      await requestGate.wait;
    } else if (!firstReadSeen && new URL(request.frame().url()).pathname === productPathname) {
      firstReadSeen = true;
      note(`route: holding first read, frame=${request.frame().url()}`);
      await firstReadGate.wait;
    } else {
      note(`route: passing ${request.method()} through, frame=${request.frame().url()}`);
    }
    try {
      await route.continue();
    } catch (error) {
      note(
        `route: continue ${request.method()} failed: ${String(error)}; failure=${request.failure()?.errorText}`,
      );
      throw error;
    }
  });
  await page.goto(product.path);
  note("goto resolved");

  const addToCart = page.getByRole("button", { name: ADD_TO_CART_NAME }).first();

  try {
    await addToCart.click();
    note("clicked add to cart, releasing first read");
    firstReadGate.release();
    const line = await openCartOverlayFor(page, product.productTitle);
    await expect(line).toBeVisible({ timeout: CART_SETTLE_TIMEOUT_MS });
    const quantityInput = await quantityInputFor(line, product.path);
    await expect
      .poll(() => numericInputValue(quantityInput), {
        message: `Expected cart line quantity to optimistically increase from ${product.maxQuantity} to ${product.maxQuantity + 1}.`,
      })
      .toBe(product.maxQuantity + 1);
    await expectCartTotalsStatus(page, CART_TOTALS_UPDATING_TEXT, cartPath);

    requestGate.release();
    await expect
      .poll(() => numericInputValue(quantityInput), {
        message: `Expected cart line quantity to roll back to the stock limit of ${product.maxQuantity}.`,
      })
      .toBe(product.maxQuantity);
    await expectCartTotalsStatus(page, CART_TOTALS_UPDATED_TEXT, cartPath);
  } finally {
    firstReadGate.release();
    requestGate.release();
    await page.unroute(CART_ENDPOINT_PATTERN);
  }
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

  await addToCart.click();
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
    await requestGate.wait;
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
    await page.unroute(CART_ENDPOINT_PATTERN);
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
  if (await line.isVisible().catch(() => false)) return line;

  await page
    .getByRole("button", { name: CART_CONTROL_NAME })
    .or(page.getByRole("link", { name: CART_CONTROL_NAME }))
    .first()
    .click();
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
    throw createContractError({
      capability: "cart-status",
      routePath: cartPath,
      expectation: `Cart exposes a status region containing "${message}" while totals settle.`,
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
