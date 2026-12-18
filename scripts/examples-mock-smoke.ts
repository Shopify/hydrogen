#!/usr/bin/env node
// Fails when an example cannot render storefront pages, add to the cart, or show its account page
// against mock.shop without secrets.
// Exits with 3, not 1, when the only failure is that /collections/men is gone (404) or shows no
// product (200): then live mock.shop changed its catalog, not the example. CI soft-fails that exit
// status alone.
// Usage: node scripts/examples-mock-smoke.ts http://localhost:3000
// With EXAMPLES_SMOKE_PAGES_FILE set, it also writes the URL of each page it checked to that file,
// one per line, so that CI can take a screenshot of each one.

import { writeFileSync } from "node:fs";

import { shop } from "../examples/shared/config.ts";

// Matches both raw JSON and the HTML-escaped JSON in data attributes.
const QUOTE = `(?:"|&quot;|&#34;)`;
const MOCK_SHOP_ID_PATTERN = new RegExp(`${QUOTE}shopId${QUOTE}:\\s*${QUOTE}0${QUOTE}`);
const PRODUCT_LINK_PATTERN = /href="(\/products\/[^"?#]+)/;
const VARIANT_ID_PATTERN = /gid:\/\/shopify\/ProductVariant\/\d+/;
const COLLECTION_PATH = "/collections/men";
const NO_PRODUCT_FAILURE = `${COLLECTION_PATH} product link`;
const NO_MOCK_IDENTITY = 'no "shopId":"0" Shopify script tag';
const CATALOG_CHANGED_EXIT_CODE = 3;
const ACCOUNT_PATH = "/account";
const CART_API_PATH = "/api/cart";
const ACCOUNT_UNAVAILABLE_TEXT = "Customer accounts are not available in this demo store.";
const ERROR_PATTERNS = [/Internal Server Error/i, /is required\. Run "pnpm run examples:secrets/];
const STARTUP_TIMEOUT_MS = 60_000;
const STARTUP_POLL_MS = 1_000;
const REQUEST_TIMEOUT_MS = 30_000;

const baseUrl = process.argv[2];
if (!baseUrl) throw new Error("Usage: node scripts/examples-mock-smoke.ts <base-url>");

type CheckedPage = { html: string; status?: number; problems: string[] };

await waitForServer(baseUrl);

const failures: string[] = [];
const checkedPages: string[] = [];
await checkPage("/");
const collection = await checkPage(COLLECTION_PATH);
const productPath = collection.html.match(PRODUCT_LINK_PATTERN)?.[1];
let catalogChanged = false;
if (productPath) {
  const product = await checkPage(productPath);
  await checkAddToCart(product.html.match(VARIANT_ID_PATTERN)?.[0], productPath);
} else {
  fail(NO_PRODUCT_FAILURE, `no product link on ${COLLECTION_PATH}`);
  catalogChanged = isCatalogChange(collection);
}
const account = await checkPage(ACCOUNT_PATH);
if (!normalizeSpace(account.html).includes(ACCOUNT_UNAVAILABLE_TEXT)) {
  fail(`${ACCOUNT_PATH} text`, `${ACCOUNT_PATH} does not say "${ACCOUNT_UNAVAILABLE_TEXT}"`);
}

const pagesFile = process.env.EXAMPLES_SMOKE_PAGES_FILE;
if (pagesFile) writeFileSync(pagesFile, checkedPages.map((page) => `${page}\n`).join(""));

if (failures.length) {
  const collectionUrl = new URL(COLLECTION_PATH, baseUrl).href;
  if (
    catalogChanged &&
    failures.every((failure) => failure === NO_PRODUCT_FAILURE || failure === collectionUrl)
  ) {
    console.error(
      `\n${COLLECTION_PATH} is gone or shows no product, and every other check passed: mock.shop changed its catalog.`,
    );
    process.exit(CATALOG_CHANGED_EXIT_CODE);
  }
  console.error(`\n${failures.length} check(s) failed in mock.shop mode.`);
  process.exit(1);
}

async function checkPage(pathname: string): Promise<CheckedPage> {
  const url = new URL(pathname, baseUrl);
  const response = await fetchText(url, { headers: { accept: "text/html" } });
  if ("error" in response) {
    fail(url.href, `${url.href} (request failed: ${response.error})`);
    return { html: "", problems: [response.error] };
  }
  const html = response.body;
  const problems = [
    response.status === 200 ? null : `HTTP ${response.status}`,
    MOCK_SHOP_ID_PATTERN.test(html) ? null : NO_MOCK_IDENTITY,
    html.includes(shop.shopId) ? `rendered the private store's shop ID ${shop.shopId}` : null,
    ...ERROR_PATTERNS.filter((pattern) => pattern.test(html)).map(
      (pattern) => `matched ${pattern}`,
    ),
  ].filter((problem) => problem !== null);

  report(url.href, problems);
  if (problems.length) failures.push(url.href);
  checkedPages.push(url.href);
  return { html, status: response.status, problems };
}

// Whether a collection page with no product link shows that mock.shop removed the collection (404)
// or emptied it (200). A 404 page can leave out the storefront layout, so it needs no mock shop
// identity. An error status, a failed request, or any other problem is the example's failure.
function isCatalogChange(page: CheckedPage): boolean {
  if (page.status === 200) return page.problems.length === 0;
  if (page.status !== 404) return false;
  return page.problems.every((problem) => problem === "HTTP 404" || problem === NO_MOCK_IDENTITY);
}

// Adds one unit of the first variant on the product page to a new cart through Hydrogen's cart API.
async function checkAddToCart(merchandiseId: string | undefined, pagePath: string) {
  const url = new URL(CART_API_PATH, baseUrl);
  const label = `POST ${url.href}`;
  if (!merchandiseId) {
    fail(label, `no product variant ID on ${pagePath}`);
    return;
  }

  const response = await fetchText(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: url.origin,
    },
    body: JSON.stringify({ intent: "add", lines: [{ merchandiseId, quantity: 1 }] }),
  });
  if ("error" in response) {
    fail(label, `${label} (request failed: ${response.error})`);
    return;
  }
  const totalQuantity = readTotalQuantity(parseJson(response.body));
  const problems = [
    response.status === 200 ? null : `HTTP ${response.status}`,
    totalQuantity === 1 ? null : `cart totalQuantity is ${totalQuantity}, not 1`,
  ].filter((problem) => problem !== null);

  report(label, problems);
  if (problems.length) failures.push(label);
}

async function fetchText(
  url: URL,
  init: RequestInit,
): Promise<{ status: number; body: string } | { error: string }> {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    return { status: response.status, body: await response.text() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readTotalQuantity(body: unknown): unknown {
  if (!isRecord(body) || !isRecord(body.cart)) return undefined;
  return body.cart.totalQuantity;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function report(label: string, problems: string[]) {
  console.log(
    `${problems.length ? "✗" : "✓"} ${label}${problems.length ? ` (${problems.join(", ")})` : ""}`,
  );
}

function fail(failure: string, message: string) {
  console.log(`✗ ${message}`);
  failures.push(failure);
}

function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, " ");
}

async function waitForServer(url: string) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(STARTUP_POLL_MS * 5) });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, STARTUP_POLL_MS));
    }
  }
  throw new Error(`${url} did not respond within ${STARTUP_TIMEOUT_MS}ms`, { cause: lastError });
}
