import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Stagehand } from "@browserbasehq/stagehand";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_STEPS } from "./agent/stagehand-agent.ts";
import { within } from "./async.ts";
import { createBrowserSession, WINDOW_SIZE } from "./browser/session.ts";
import { main } from "./cli.ts";
import { REPORT_DIR } from "./report/location.ts";
import { TEXT_ONLY_DEBRIEF } from "./test-fixtures/debrief-response.ts";
import { TEST_NAMES } from "./tests.ts";

// Real headless Chromium, real Stagehand 3.7.3, and the real Hydrogen Storefront client against
// local HTTP fixtures. The store fixture serves the storefront pages, the Storefront API
// endpoint, and an add endpoint. The model endpoint is a local fake that speaks the Anthropic
// Messages API: no real model call, no real key. Uses Playwright's Chromium (install it with
// `pnpm --filter @shopify/agentic-e2e run browser:install`) or AGENTIC_E2E_BROWSER_PATH.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 30_000 });

const DUMMY_KEY = "sk-dummy-agentic-e2e-test-key";
const fake = vi.hoisted(() => ({ modelOrigin: "" }));
const CLI = fileURLToPath(new URL("cli.ts", import.meta.url));
const FAKE_MODEL_HOOKS = fileURLToPath(
  new URL("test-fixtures/fake-model-hooks.ts", import.meta.url),
);
/** A CLI process must exit within this. Browser and Stagehand cleanup take a few seconds. */
const CLI_EXIT_LIMIT_MS = 15_000;

// The one code seam: point the model config at the local fake endpoint. The CLI process tests
// replace it the same way with `test-fixtures/fake-model-hooks.ts`.
vi.mock("./agent/model-config.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./agent/model-config.ts")>();
  return {
    ...original,
    shopifyProxyModel: (env: NodeJS.ProcessEnv) => ({
      ...original.shopifyProxyModel(env),
      baseURL: `${fake.modelOrigin}/v1`,
    }),
  };
});

// Every run saves results.json in REPORT_DIR: a temporary folder here, never the package folder.
vi.mock("./report/location.ts", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir: temporary } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  return {
    REPORT_DIR: joinPath(mkdtempSync(joinPath(temporary(), "agentic-e2e-results-")), "report-dir"),
  };
});

// Calls through: only records whether a browser started.
vi.mock("./browser/session.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./browser/session.ts")>();
  return { ...original, createBrowserSession: vi.fn(original.createBrowserSession) };
});

// Same key order as `discoverContext`: the CLI process tests compare the printed JSON line.
const CONTEXT = {
  country: "CA",
  language: "FR",
  countryName: "Canada",
  languageName: "Français",
  currency: "CAD",
};
const PINNED = {
  productHandle: "fixture-board",
  productTitle: "Fixture Board",
  variantId: "gid://shopify/ProductVariant/7",
  selectedOptions: [{ name: "Size", value: "Medium" }],
};
/** The variant that the tee page selects first: the API default. */
const TEE_DEFAULT = {
  id: "gid://shopify/ProductVariant/21",
  selectedOptions: [{ name: "Size", value: "Medium" }],
};
/** The variant that choose-a-variant pins on the tee: available, and not the default. */
const TEE_PINNED = {
  productHandle: "fixture-tee",
  productTitle: "Fixture Tee",
  variantId: "gid://shopify/ProductVariant/22",
  selectedOptions: [{ name: "Size", value: "Large" }],
};
const NO_ADD = "No add Standard Event was recorded by the time Stagehand was disconnected.";
const CLAIMED_ADD =
  "The agent reports that it added the item, but no shopify:cart:lines-update event was dispatched.";
/** The `agent` field of a run that the first add event stopped. */
const STOPPED = { completed: false, reason: "Stopped by the command after the add event." };
/** The `agent` field of a change-quantity-and-remove run that the cart changes stopped. */
const STOPPED_AFTER_CHANGES = {
  completed: false,
  reason: "Stopped by the command after the cart changes.",
};
const ADD_PASS =
  "One add event held exactly 1 unit of the pinned variant and resolved with a cart, without cart user errors or stock or availability warnings.";
const LINE_PASS =
  "The cart line went 1, 2, 1, removed, and every cart event resolved without cart user errors.";
/** Hydrogen-shaped: the cart line ID holds the cart token, which must never be printed. */
const CART_TOKEN = "fixture-cart-token";
const CART_LINE = `gid://shopify/CartLine/fixture-line?cart=${CART_TOKEN}`;
const CART_CONTROLS = ["button: Increase quantity", "button: Decrease quantity", "button: Remove"];
/** What browse-from-collection pins: the fixture collection and the board in it. */
const BROWSE_PINNED = {
  collectionHandle: "fixture-collection",
  productHandle: PINNED.productHandle,
  productTitle: PINNED.productTitle,
};
/** The `agent` field of a browse-from-collection run that the product page view stopped. */
const STOPPED_AT_PRODUCT = {
  completed: false,
  reason: "Stopped by the command after the product page opened.",
};
const BROWSE_PASS =
  "The collection page dispatched shopify:collection:view for the pinned collection, and then the pinned product's page dispatched shopify:product:view.";
/** The cart token in the checkout URL of the fixture cart. It must never be printed. */
const CHECKOUT_TOKEN = "fixture-checkout-token";
/** The path of the checkout page that the fixture cart's Checkout link opens. */
const CHECKOUT_PATH = `/checkouts/cn/${CHECKOUT_TOKEN}/en-us`;
/** The `agent` field of a hand-off-to-checkout run that the checkout navigation stopped. */
const STOPPED_AT_CHECKOUT = {
  completed: false,
  reason: "Stopped by the command after the browser navigated to checkout.",
};
const CHECKOUT_PASS =
  "The browser navigated to checkout, and the Storefront API cart of that checkout holds the pinned variant.";
/** The Color filter of the fixture collection: Blue matches the board, Red matches the tee. */
const COLOR_FILTER = {
  label: "Color",
  type: "LIST",
  values: [
    { label: "Blue", count: 1, input: '{"variantOption":{"name":"color","value":"Blue"}}' },
    { label: "Red", count: 1, input: '{"variantOption":{"name":"color","value":"Red"}}' },
  ],
};
/** What filter-collection pins: Blue, the first of the values with the smallest count. */
const FILTER_PINNED = {
  collectionHandle: BROWSE_PINNED.collectionHandle,
  filterLabel: "Color",
  valueLabel: "Blue",
  productFilter: { variantOption: { name: "color", value: "Blue" } },
  count: 1,
};
/** The `agent` field of a filter-collection run that the collection update stopped. */
const STOPPED_AT_UPDATE = {
  completed: false,
  reason: "Stopped by the command after the collection update.",
};
const FILTER_PASS =
  "The first collection update had only the pinned filter value and no sort key. Its promise resolved with 1 loaded product, from 1 to 1, the count of the filter value. This is an upper bound, not an exact count.";
/** What search-for-product pins: the board, found by a search for its title. */
const SEARCH_PINNED = { productHandle: PINNED.productHandle, productTitle: PINNED.productTitle };
const SEARCH_PASS =
  'The search for the pinned title dispatched shopify:search:update, whose promise resolved with totalCount 1, the pinned product\'s search result card dispatched shopify:product:view with context "search", and then its page dispatched shopify:product:view.';
const NO_SEARCH =
  "The last shopify:search:update event before the product page opened is missing or is not for the pinned title without product filters or a sort key.";
/** The agent types the title in the home page's search field, presses Enter, and opens the result. */
const SEARCH_STEPS: Step[] = [
  { target: "searchbox: Search", method: "fill", arguments: [PINNED.productTitle] },
  { target: "searchbox: Search", method: "press", arguments: ["Enter"] },
  `link: ${PINNED.productTitle}`,
];
/** The suggestion link of the home page's search, which opens the board without a search. */
const SUGGESTION_LINK = `link: Suggested product: ${PINNED.productTitle}`;

type ApiRequest = { query: string; variables: Record<string, unknown> };
type CollectionProduct = { id: string; handle: string; title: string; availableForSale: boolean };
type CollectionFilter = typeof COLOR_FILTER;
/** The products that the catalog query returns, or an HTTP status for every API request. */
type Catalog = { products: unknown[] } | { status: number };

/** How the store fixture behaves in one test. */
type StoreMode = {
  /**
   * What the Add click dispatches: `shopify:cart:lines-update` with the add promise, the same
   * event without a promise, or no Standard Event.
   */
  addEvent: "with-promise" | "without-promise" | "none";
  /** HTTP status of the add endpoint. Not 200: the add promise rejects. */
  addStatus: number;
  /** The add endpoint holds its answer until Stagehand detaches. */
  holdAdd: boolean;
  /** False: a change to a higher quantity leaves the cart line as it is. */
  plusChangesCart: boolean;
  /** The highest quantity of a line that the fixture's `cartCreate` accepts. */
  stock: number;
  /** The collection page dispatches `shopify:collection:view` when it loads. */
  collectionView: boolean;
  /** Each product page dispatches `shopify:product:view` with context "page" when it loads. */
  productView: boolean;
  /**
   * What the promise of the home page's `shopify:search:update` does: it resolves with
   * `{ totalCount }` (the number of results), or it rejects with a `TimeoutError`.
   */
  searchOutcome: "resolve" | "reject";
  /** The home page's search result links dispatch `shopify:product:view` with context "search". */
  searchCardView: boolean;
};

type ModelRequest = {
  path: string;
  apiKey: unknown;
  usageTag: unknown;
  tools: string[];
  body: string;
};
type Reply = (request: ModelRequest) => Record<string, unknown> | undefined;

let store: Server;
let model: Server;
let origin: string;
let closedPortOrigin: string;
let workDir: string;
let profileRoot: string;
/** The report folder of the CLI processes of a test. */
let cliReportDir: string;
let stdout: string[];
let modelRequests: ModelRequest[];
/** Builds the reply for each model request. `undefined` holds the request open. */
let reply: Reply;
/** The debrief requests. They are not in `modelRequests`. */
let debriefRequests: ModelRequest[];
/** How long the agent's model requests wait for their reply, as a real model does. Default: 0. */
let replyDelayMs: number;
/** Builds the reply for each debrief request. Default: no friction. */
let debriefReply: Reply;
let held: ServerResponse[];
let catalog: Catalog;
/** The results of the Storefront API search, and of the home page's search. */
let searchResults: Array<{ handle: string; title: string }>;
/** The path of each home page request. */
let homePageRequests: string[];
/** The collections that the collections query returns, and that have a collection page. */
let collections: Array<{
  handle: string;
  products: { nodes: CollectionProduct[]; filters: CollectionFilter[] };
}>;
let apiRequests: ApiRequest[];
let mode: StoreMode;
/** Store events in order: adds, releases, and cart line changes. */
let storeLog: string[];
/** The quantity of the cart line on the store, after the last add or change. */
let cartQuantity: number;
/** The variant ID of each add request that reached the store. */
let addedVariants: string[];
/** The path of each product page request. */
let productPageRequests: string[];
/** The path of each collection page request. */
let collectionPageRequests: string[];
/** The path of each checkout page request. */
let checkoutPageRequests: string[];
/** The `cookie` header of each product page and add request, in order. */
let storeCookies: Array<{ path: string; cookie: string | undefined }>;
/** Each product page sets a new session cookie with this count. */
let sessionCookies: number;
let stderr: string[];
let heldAdds: Array<() => void>;
/** For each Stagehand CDP socket close: whether the browser was still running at that time. */
let stagehandCloses: Array<{ browserRunning: boolean }>;
let children: ChildProcess[];

beforeAll(async () => {
  store = createServer(onStoreRequest);
  model = createServer(onModelRequest);
  origin = await listen(store);
  fake.modelOrigin = await listen(model);
  // A port that was just free and is now closed: connections are refused.
  const probe = createServer();
  closedPortOrigin = await listen(probe);
  await close(probe);
  workDir = await mkdtemp(join(tmpdir(), "agentic-e2e-test-"));
});

beforeEach(async () => {
  // Each test starts with no saved run.
  await rm(REPORT_DIR, { recursive: true, force: true });
  profileRoot = await mkdtemp(join(workDir, "tmp-"));
  cliReportDir = await mkdtemp(join(workDir, "cli-report-"));
  vi.stubEnv("TMPDIR", profileRoot);
  vi.stubEnv("SHOPIFY_PROXY_KEY", DUMMY_KEY);
  vi.stubEnv("BRAVE_API_KEY", undefined);
  stdout = [];
  modelRequests = [];
  held = [];
  stagehandCloses = [];
  children = [];
  reply = () => undefined;
  debriefRequests = [];
  replyDelayMs = 0;
  debriefReply = () => debriefAnswer([]);
  catalog = { products: [eligibleProduct(PINNED.productHandle)] };
  collections = [fixtureCollection()];
  searchResults = [{ handle: PINNED.productHandle, title: PINNED.productTitle }];
  homePageRequests = [];
  apiRequests = [];
  mode = {
    addEvent: "with-promise",
    addStatus: 200,
    holdAdd: false,
    plusChangesCart: true,
    stock: 2,
    collectionView: true,
    productView: true,
    searchOutcome: "resolve",
    searchCardView: true,
  };
  storeLog = [];
  cartQuantity = 0;
  addedVariants = [];
  productPageRequests = [];
  collectionPageRequests = [];
  checkoutPageRequests = [];
  storeCookies = [];
  sessionCookies = 0;
  heldAdds = [];
  vi.mocked(createBrowserSession).mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  // A socket that closes while the browser still runs was released by Stagehand, not by the
  // browser exit. A held add is answered only then: after the agent was stopped and detached.
  const init = Stagehand.prototype.init;
  vi.spyOn(Stagehand.prototype, "init").mockImplementation(async function (this: Stagehand) {
    await init.call(this);
    this.context.conn.onTransportClosed(() => {
      stagehandCloses.push({ browserRunning: browserProcesses().length > 0 });
      for (const release of heldAdds.splice(0)) release();
    });
  });
});

afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  for (const response of held) response.destroy();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // Every test must leave no browser process and no temporary profile behind.
  expect(browserProcesses()).toEqual([]);
  expect(await readdir(profileRoot)).toEqual([]);
});

afterAll(async () => {
  store.closeAllConnections();
  model.closeAllConnections();
  await Promise.all([close(store), close(model)]);
  await rm(workDir, { recursive: true, force: true });
});

describe("main with the agent", () => {
  it("stops the agent at the add, and passes when the add event resolves", async () => {
    // The script would click Add a second time. The stop at the first add event prevents it.
    reply = clickAdd("button: Add to cart");
    // Stagehand writes unredacted session logs when these are set. This file imports Stagehand
    // statically, so this test proves only that main() removes them from the environment, not
    // that the SDK never read them.
    vi.stubEnv("BROWSERBASE_FLOW_LOGS", "1");
    vi.stubEnv("BROWSERBASE_CONFIG_DIR", join(workDir, "stagehand-logs"));
    // Makes Stagehand offer `search`, so only the exclusion keeps it out.
    vi.stubEnv("BRAVE_API_KEY", "dummy-brave-key");

    await expect(main([`${origin}/?ref=1#top`, "--test", "add-to-cart", "--json"])).resolves.toBe(
      0,
    );

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "pass",
        reason:
          "One add event held exactly 1 unit of the pinned variant and resolved with a cart, without cart user errors or stock or availability warnings.",
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED,
        friction: [],
      },
    ]);
    // One planning request and the `act` tool's own request. No step after the add event.
    expect(modelRequests).toHaveLength(2);
    // The agent wrote no step text: friction is [] without a debrief request.
    expect(debriefRequests).toEqual([]);
    // One add only.
    expect(storeLog).toEqual(["add"]);
    // The bootstrap sends no context. The catalog query carries the discovered context as codes,
    // not names.
    expect(apiRequests).toHaveLength(2);
    expect(apiRequests[0]?.query).not.toContain("@inContext");
    expect(apiRequests[0]?.variables).toEqual({});
    expect(apiRequests[1]?.variables).toEqual({
      first: 50,
      after: null,
      storefrontCountry: "CA",
      storefrontLanguage: "FR",
    });
    for (const request of modelRequests) {
      expect(request).toMatchObject({
        path: "/v1/messages",
        apiKey: DUMMY_KEY,
        usageTag: "agentic-e2e",
      });
    }
    // The planning request carries the add objective and the guest-shopper system prompt, and
    // offers no URL navigation and no external search.
    const [planning] = modelRequests;
    expect(planning?.body).toContain("Add exactly 1 unit of that variant to the cart.");
    expect(planning?.body).toContain("guest shopper");
    // The objective names the run's market, and the system prompt keeps it.
    expect(planning?.body).toContain(
      String.raw`Shop in the \"Canada\" store (language \"Français\", prices in \"CAD\"): if the store shows another country, language, or currency, switch to \"Canada\" with language \"Français\".`,
    );
    expect(planning?.body).toContain("Keep the store's country, language and currency");
    expect(planning?.tools).toContain("act");
    expect(planning?.tools).not.toContain("goto");
    expect(planning?.tools).not.toContain("search");
    expect(process.env.BROWSERBASE_FLOW_LOGS).toBeUndefined();
    expect(process.env.BROWSERBASE_CONFIG_DIR).toBeUndefined();
    expectStagehandDetached();
  });

  it("adds the debrief's friction notes to the JSON line, and still passes", async () => {
    const said = "The cart still reads 0, so I will try the button again.";
    const notes = [{ step: 1, note: "The cart did not update after the first click." }];
    // Step 1: text and a scroll. Step 2: the click on Add, which the stop at the add ends.
    reply = firstPlanningThen(message([{ type: "text", text: said }, scrollCall()]), clickAdd());
    debriefReply = () => debriefAnswer(notes);

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(0);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "pass",
        reason: ADD_PASS,
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED,
        friction: notes,
      },
    ]);
    expect(storeLog).toEqual(["add"]);
    // One debrief request after the run, with the agent's step text.
    expect(debriefRequests).toHaveLength(1);
    const [debrief] = debriefRequests;
    expect(debrief?.body).toContain(`Step 1: ${said}`);
    // A pass asks no outcome. The request is text only.
    expect(debriefBody(debrief)).toStrictEqual(TEXT_ONLY_DEBRIEF);
    expect(debrief?.body).not.toContain("Also decide why the agent did not finish");
    expectStagehandDetached();
  });

  it("waits after the detach for an add that resolves late, then passes", async () => {
    mode.holdAdd = true;
    reply = clickAdd();

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(0);

    expect(results()).toEqual([
      expect.objectContaining({ test: "add-to-cart", status: "pass", agent: STOPPED }),
    ]);
    // The add was answered only after Stagehand detached.
    expect(storeLog).toEqual(["add", "add answered"]);
    expectStagehandDetached();
  });

  it("fails with exit 1 when the add promise rejects", async () => {
    mode.addStatus = 500;
    reply = clickAdd();

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "fail",
        reason: "An add event promise was rejected.",
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED,
        friction: [],
      },
    ]);
    expect(storeLog).toEqual(["add rejected"]);
    expectStagehandDetached();
  });

  it("fails with exit 1 when the add event has no promise", async () => {
    mode.addEvent = "without-promise";
    reply = clickAdd();

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "fail",
        reason: "An add event had no promise, so its outcome is unknown.",
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED,
        friction: [],
      },
    ]);
    expectStagehandDetached();
  });

  it("fails with exit 1 when the storefront dispatches no Standard Events and the agent reports done", async () => {
    mode.addEvent = "none";
    reply = clickAdd();

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "fail",
        reason: CLAIMED_ADD,
        context: CONTEXT,
        pinned: PINNED,
        // Nothing stopped the agent: it clicked Add and reported done by itself.
        agent: { completed: true, summary: "Added 1 unit." },
        friction: [],
      },
    ]);
    // The add happened, but the storefront dispatched no add event.
    expect(storeLog).toEqual(["add"]);
    expectStagehandDetached();
  });

  it("fails with exit 1 when the agent reports done without any add", async () => {
    reply = () => done(true);

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "fail",
        reason: CLAIMED_ADD,
        context: CONTEXT,
        pinned: PINNED,
        agent: { completed: true, summary: expect.stringContaining("Added 1 unit.") },
        friction: [],
      },
    ]);
    expect(modelRequests).toHaveLength(1);
    // The `done` reasoning is step text: one debrief request with it, which found nothing.
    expect(debriefRequests).toHaveLength(1);
    expect(debriefRequests[0]?.body).toContain("Step 1: Added 1 unit.");
    expect(storeLog).toEqual([]);
    expectStagehandDetached();
  });

  it("reports indeterminate with the step limit, the final message, and the debrief's interview when no add event came", async () => {
    reply = ({ tools }) => (isFinalAssessment(tools) ? done(true) : scroll());
    const blocked = { status: "blocked", reason: "The Add to cart button does nothing." };
    debriefReply = () => debriefAnswer([], blocked);

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(2);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "indeterminate",
        reason: NO_ADD,
        context: CONTEXT,
        pinned: PINNED,
        agent: {
          completed: false,
          reason: `The agent reached the ${MAX_STEPS}-step limit.`,
          message: expect.any(String),
        },
        friction: [],
        interview: blocked,
      },
    ]);
    expect(modelRequests.filter((request) => !isFinalAssessment(request.tools))).toHaveLength(
      MAX_STEPS,
    );
    // One debrief request (the scroll steps have no text, but the outcome is asked for), from
    // text only: no screenshot of the final page.
    expect(debriefRequests).toHaveLength(1);
    expect(debriefBody(debriefRequests[0])).toStrictEqual(TEXT_ONLY_DEBRIEF);
    expect(debriefRequests[0]?.body).toContain("Also decide why the agent did not finish");
    expect(debriefRequests[0]?.body).toContain("(none)");
    expectStagehandDetached();
  });

  it("fails when the agent calls done on the last step without an add event", async () => {
    let turns = 0;
    reply = () => {
      turns += 1;
      return turns < MAX_STEPS ? scroll() : done(true);
    };

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "fail",
        reason: CLAIMED_ADD,
        context: CONTEXT,
        pinned: PINNED,
        agent: { completed: true, summary: expect.stringContaining("Added 1 unit.") },
        friction: [],
      },
    ]);
    // Stagehand ended the loop on `done`: no forced final assessment followed.
    expect(modelRequests).toHaveLength(MAX_STEPS);
    expectStagehandDetached();
  });

  it("reports an interrupt during the agent run as indeterminate", async () => {
    const { promise: requested, resolve } = Promise.withResolvers<void>();
    reply = () => {
      resolve();
      return undefined;
    };

    const run = main([origin, "--test", "add-to-cart", "--json"]);
    await requested;
    process.emit("SIGINT", "SIGINT");

    await expect(run).resolves.toBe(2);
    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "indeterminate",
        reason: "Interrupted by SIGINT.",
        context: CONTEXT,
        pinned: PINNED,
      },
    ]);
    expectStagehandDetached();
  });

  it("reports a model error in the agent field without the key", async () => {
    // An error body that echoes the key, the worst case for the reason text.
    reply = () => ({
      type: "error",
      error: { type: "authentication_error", message: `invalid x-api-key: ${DUMMY_KEY}` },
    });

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(2);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "indeterminate",
        reason: NO_ADD,
        context: CONTEXT,
        pinned: PINNED,
        agent: {
          completed: false,
          reason: expect.stringMatching(/^The agent failed: /),
          // Stagehand returned the failure as a result, so its final message is kept, redacted.
          message: "Failed to execute task: invalid x-api-key: [redacted]",
        },
        friction: [],
      },
    ]);
    // The agent failed and wrote no step text: no interview and no debrief request.
    expect(debriefRequests).toEqual([]);
    expect(stdout.join("")).toContain("[redacted]");
    expect(stdout.join("")).not.toContain(DUMMY_KEY);
    expect(stderr.join("")).not.toContain(DUMMY_KEY);
    expectStagehandDetached();
  });

  it("reports a product page with an HTTP error as indeterminate without a model call", async () => {
    catalog = { products: [eligibleProduct("broken-board")] };

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(2);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "indeterminate",
        reason: "HTTP 500",
        context: CONTEXT,
        pinned: { ...PINNED, productHandle: "broken-board" },
      },
    ]);
    expect(modelRequests).toEqual([]);
    expectStagehandDetached();
  });

  it("reports skipped for an empty catalog, exits 3, and starts no browser", async () => {
    catalog = { products: [] };

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(3);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "skipped",
        reason: "No eligible variant: the catalog was searched to the end.",
        context: CONTEXT,
      },
    ]);
    expectNoBrowser();
  });

  it("passes choose-a-variant when the agent selects the pinned variant and adds it", async () => {
    catalog = { products: [teeProduct()] };
    reply = click("button: Large", "button: Add to cart");

    await expect(main([origin, "--test", "choose-a-variant", "--json"])).resolves.toBe(0);

    expect(results()).toEqual([
      {
        test: "choose-a-variant",
        status: "pass",
        reason:
          "One add event held exactly 1 unit of the pinned variant and resolved with a cart, without cart user errors or stock or availability warnings.",
        context: CONTEXT,
        pinned: TEE_PINNED,
        agent: STOPPED,
        friction: [],
      },
    ]);
    // The page opened with no variant in the URL, and the add held the selected variant.
    expect(productPageRequests).toEqual(["/products/fixture-tee"]);
    expect(stderr).toContain(`Opening ${origin}/products/fixture-tee\n`);
    expect(addedVariants).toEqual([TEE_PINNED.variantId]);
    expect(apiRequests[1]?.query).toContain("query AgenticE2EVariantChoice(");
    expect(apiRequests[1]?.variables).toMatchObject({ variants: 10 });
    // The task names the options of the pinned variant.
    expect(modelRequests[0]?.body).toContain(String.raw`[{\"name\":\"Size\",\"value\":\"Large\"}]`);
    expectStagehandDetached();
  });

  it("fails choose-a-variant when the agent adds the default variant without a selection", async () => {
    catalog = { products: [teeProduct()] };
    reply = clickAdd();

    await expect(main([origin, "--test", "choose-a-variant", "--json"])).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "choose-a-variant",
        status: "fail",
        reason: "An add event did not hold exactly 1 unit of the pinned variant.",
        context: CONTEXT,
        pinned: TEE_PINNED,
        agent: STOPPED,
        friction: [],
      },
    ]);
    expect(addedVariants).toEqual([TEE_DEFAULT.id]);
    expectStagehandDetached();
  });

  it("skips choose-a-variant when no product has 2 available variants, and opens no page", async () => {
    catalog = { products: [teeProduct({ onlyDefault: true })] };

    await expect(main([origin, "--test", "choose-a-variant", "--json"])).resolves.toBe(3);

    expect(results()).toEqual([
      {
        test: "choose-a-variant",
        status: "skipped",
        reason:
          "No product with at least 2 variants available for sale: the catalog was searched to the end.",
        context: CONTEXT,
      },
    ]);
    expect(productPageRequests).toEqual([]);
    expectNoBrowser();
  });

  it("reports a Storefront API 500 as indeterminate and starts no browser", async () => {
    catalog = { status: 500 };

    await expect(main([origin, "--test", "add-to-cart", "--json"])).resolves.toBe(2);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "indeterminate",
        reason: "Storefront API localization failed: SFAPI responded with 500: down",
      },
    ]);
    expectNoBrowser();
  });

  it("reports an unreachable Storefront API as indeterminate and starts no browser", async () => {
    await expect(main([`${closedPortOrigin}/`, "--test", "add-to-cart", "--json"])).resolves.toBe(
      2,
    );

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "indeterminate",
        reason: "Storefront API localization failed: SFAPI request failed",
      },
    ]);
    expectNoBrowser();
  });

  it("waits for browser and profile cleanup after SIGINT soon after the browser process appears", async () => {
    catalog = { products: [eligibleProduct("hang")] };
    const run = main([`${origin}/`, "--test", "add-to-cart", "--json"]);
    // Interrupt as soon as the browser process exists. The startup phase it hits is not fixed.
    await vi.waitFor(() => expect(browserProcesses()).not.toEqual([]), {
      timeout: 10_000,
      interval: 5,
    });
    const interruptedAt = performance.now();
    process.emit("SIGINT", "SIGINT");

    await expect(run).resolves.toBe(2);
    expect(performance.now() - interruptedAt).toBeLessThan(5_000);
    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "indeterminate",
        reason: "Interrupted by SIGINT.",
        context: CONTEXT,
        pinned: { ...PINNED, productHandle: "hang" },
      },
    ]);
  });
});

describe("main with change-quantity-and-remove", () => {
  const ARGS = () => [origin, "--test", "change-quantity-and-remove", "--json"];

  it("passes when the agent adds, increases, decreases, and removes, and the command stops it after the remove", async () => {
    // After the remove, the script holds the next model request: only the command's stop can
    // end the run.
    reply = clickThenHold("button: Add to cart", ...CART_CONTROLS);

    await expect(main(ARGS())).resolves.toBe(0);

    expect(results()).toEqual([
      {
        test: "change-quantity-and-remove",
        status: "pass",
        reason: LINE_PASS,
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED_AFTER_CHANGES,
        friction: [],
      },
    ]);
    expect(storeLog).toEqual(["add", "update 2", "update 1", "remove"]);
    // A planning request and an `act` request for each of the 4 clicks. The stop waits for the
    // remove result, so the next planning request can start before it: it is held, never
    // answered, so only the stop ended the run.
    expect(modelRequests.length - held.length).toBe(8);
    expect(held.length).toBeLessThanOrEqual(1);
    // The stock check: one tokenless cartCreate with 2 units, in the discovered context.
    const check = apiRequests.find(({ query }) =>
      query.startsWith("mutation AgenticE2EStockCheck("),
    );
    expect(check?.variables).toEqual({
      lines: [{ merchandiseId: PINNED.variantId, quantity: 2 }],
      storefrontCountry: "CA",
      storefrontLanguage: "FR",
    });
    const [planning] = modelRequests;
    expect(planning?.body).toContain(
      "Then remove the item with the cart's remove control, not by decreasing the quantity.",
    );
    expect(planning?.body).not.toContain("Do not open the cart");
    expect(stdout.join("") + stderr.join("")).not.toContain(CART_TOKEN);
    expectStagehandDetached();
  });

  it("fails when the plus control does not change the cart, and stops the agent at once", async () => {
    mode.plusChangesCart = false;
    reply = clickThenHold("button: Add to cart", "button: Increase quantity");

    await expect(main(ARGS())).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "change-quantity-and-remove",
        status: "fail",
        reason: "The cart line went 1, 1. Expected 1, 2, 1, removed.",
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED_AFTER_CHANGES,
        friction: [],
      },
    ]);
    expect(storeLog).toEqual(["add", "update 2"]);
    expectStagehandDetached();
  });

  it("fails when the agent calls done after only the add", async () => {
    reply = clickAdd();

    await expect(main(ARGS())).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "change-quantity-and-remove",
        status: "fail",
        reason:
          "The agent reports that it completed the task, but the cart line went only 1. Expected 1, 2, 1, removed.",
        context: CONTEXT,
        pinned: PINNED,
        agent: { completed: true, summary: expect.stringContaining("Added 1 unit.") },
        friction: [],
      },
    ]);
    expect(storeLog).toEqual(["add"]);
    expectStagehandDetached();
  });

  it("skips when the shop accepts only 1 unit, exits 3, and starts no browser", async () => {
    mode.stock = 1;

    await expect(main(ARGS())).resolves.toBe(3);

    expect(results()).toEqual([
      {
        test: "change-quantity-and-remove",
        status: "skipped",
        reason:
          "No variant could be added to a cart with 2 units (1 eligible variant checked): the catalog was searched to the end.",
        context: CONTEXT,
      },
    ]);
    expect(apiRequests.map(({ query }) => /^(?:query|mutation) (\w+)/.exec(query)?.[1])).toEqual([
      "AgenticE2ELocalization",
      "AgenticE2ECatalog",
      "AgenticE2EStockCheck",
    ]);
    expect(productPageRequests).toEqual([]);
    expectNoBrowser();
  });
});

describe("main with browse-from-collection", () => {
  const ARGS = () => [origin, "--test", "browse-from-collection", "--json"];
  const BLOCKED_BROWSE = {
    status: "blocked",
    reason: "The product link did not open a page view.",
  };
  const BOARD_LINK = `link: ${PINNED.productTitle}`;

  it("opens the collection page, stops the agent when the pinned product's page opens, and passes", async () => {
    // After the click, the script holds the next model request: only the command's stop can end
    // the run.
    reply = clickThenHold(BOARD_LINK);

    await expect(main(ARGS())).resolves.toBe(0);

    expect(results()).toEqual([
      {
        test: "browse-from-collection",
        status: "pass",
        reason: BROWSE_PASS,
        context: CONTEXT,
        pinned: BROWSE_PINNED,
        agent: STOPPED_AT_PRODUCT,
        friction: [],
      },
    ]);
    expect(collectionPageRequests).toEqual(["/collections/fixture-collection"]);
    expect(productPageRequests).toEqual(["/products/fixture-board"]);
    expect(stderr).toContain(`Opening ${origin}/collections/fixture-collection\n`);
    // A planning request and the `act` request of the click. A next planning request can start
    // before the stop: it is held, never answered, so only the stop ended the run.
    expect(modelRequests.length - held.length).toBe(2);
    expect(held.length).toBeLessThanOrEqual(1);
    // The pin: one request in the discovered context, after the context read.
    expect(apiRequests.map(({ query }) => /^query (\w+)/.exec(query)?.[1])).toEqual([
      "AgenticE2ELocalization",
      "AgenticE2ECollectionProduct",
    ]);
    expect(apiRequests[1]?.variables).toEqual({
      collections: 20,
      products: 50,
      storefrontCountry: "CA",
      storefrontLanguage: "FR",
    });
    const [planning] = modelRequests;
    expect(planning?.body).toContain(
      String.raw`Open the product page of the product titled \"Fixture Board\" by using a link or card on this page.`,
    );
    expect(planning?.body).toContain("Do not use search, do not type a URL");
    expect(planning?.tools).not.toContain("goto");
    expectStagehandDetached();
  });

  it("fails when the collection page dispatches no shopify:collection:view", async () => {
    mode.collectionView = false;
    reply = clickThenHold(BOARD_LINK);

    await expect(main(ARGS())).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "browse-from-collection",
        status: "fail",
        reason:
          "No shopify:collection:view event for the pinned collection was dispatched before the product page opened.",
        context: CONTEXT,
        pinned: BROWSE_PINNED,
        agent: STOPPED_AT_PRODUCT,
        friction: [],
      },
    ]);
    expectStagehandDetached();
  });

  it("fails when the product page dispatches no shopify:product:view and the agent reports done", async () => {
    mode.productView = false;
    reply = click(BOARD_LINK);

    await expect(main(ARGS())).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "browse-from-collection",
        status: "fail",
        reason:
          'The agent reports that it opened the product page, but no shopify:product:view event with context "page" was dispatched.',
        context: CONTEXT,
        pinned: BROWSE_PINNED,
        // Nothing stopped the agent: it opened the page and reported done by itself.
        agent: { completed: true, summary: "Added 1 unit." },
        friction: [],
      },
    ]);
    expect(productPageRequests).toEqual(["/products/fixture-board"]);
    expectStagehandDetached();
  });

  it("is indeterminate when the product page dispatches no shopify:product:view and the agent reaches the step limit", async () => {
    mode.productView = false;
    const clicks = clickThen([BOARD_LINK], scroll);
    reply = (request) => (isFinalAssessment(request.tools) ? done(true) : clicks(request));
    // The agent ended by itself without a pass: the debrief also asks why, from text only.
    debriefReply = () => debriefAnswer([], BLOCKED_BROWSE);

    await expect(main(ARGS())).resolves.toBe(2);

    expect(results()).toEqual([
      {
        test: "browse-from-collection",
        status: "indeterminate",
        reason:
          'No shopify:product:view event with context "page" was recorded by the time Stagehand was disconnected.',
        context: CONTEXT,
        pinned: BROWSE_PINNED,
        agent: {
          completed: false,
          reason: `The agent reached the ${MAX_STEPS}-step limit.`,
          message: expect.any(String),
        },
        friction: [],
        interview: BLOCKED_BROWSE,
      },
    ]);
    expect(productPageRequests).toEqual(["/products/fixture-board"]);
    expect(debriefRequests).toHaveLength(1);
    expect(debriefBody(debriefRequests[0])).toStrictEqual(TEXT_ONLY_DEBRIEF);
    expectStagehandDetached();
  });
});

describe("main with hand-off-to-checkout", () => {
  const ARGS = () => [origin, "--test", "hand-off-to-checkout", "--json"];

  it("stops the agent when the browser navigates to checkout, reads the cart of its token, and passes", async () => {
    // After the Checkout click, the script holds the next model request: only the command's stop
    // can end the run.
    reply = clickThenHold("button: Add to cart", "link: Checkout");

    await expect(main(ARGS())).resolves.toBe(0);

    expect(results()).toEqual([
      {
        test: "hand-off-to-checkout",
        status: "pass",
        reason: CHECKOUT_PASS,
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED_AT_CHECKOUT,
        friction: [],
      },
    ]);
    // Stopped by its own stop rule, with no step text: no debrief request.
    expect(debriefRequests).toEqual([]);
    expect(storeLog).toEqual(["add"]);
    // The checkout page is not blocked: it loads.
    expect(checkoutPageRequests).toEqual([CHECKOUT_PATH]);
    // A planning request and the `act` request of each of the 2 clicks. A next planning request
    // can start before the stop: it is held, never answered, so only the stop ended the run.
    expect(modelRequests.length - held.length).toBe(4);
    expect(held.length).toBeLessThanOrEqual(1);
    // The pin, then one tokenless cart read by the cart token only.
    expect(apiRequests.map(({ query }) => /^query (\w+)/.exec(query)?.[1])).toEqual([
      "AgenticE2ELocalization",
      "AgenticE2ECatalog",
      "AgenticE2ECheckoutCart",
    ]);
    expect(apiRequests[2]?.variables).toEqual({
      cartId: `gid://shopify/Cart/${CHECKOUT_TOKEN}`,
      lines: 100,
    });
    const [planning] = modelRequests;
    expect(planning?.body).toContain(
      "Then open the cart if it is not open, and go to checkout with the store's Checkout button.",
    );
    expect(planning?.body).not.toContain("do not go to checkout");
    expect(stdout.join("") + stderr.join("")).not.toContain(CHECKOUT_TOKEN);
    expectStagehandDetached();
  });

  it("writes a self-contained journey report whose final page is the checkout page", async () => {
    const reportDir = await mkdtemp(join(workDir, "report-"));
    const file = join(reportDir, "report.html");
    reply = clickThenHold("button: Add to cart", "link: Checkout");
    // A real model takes time to answer, so the screenshot after step 1 ends before step 2 ends.
    // Without the wait, the report would drop that screenshot, as it could show step 2.
    replyDelayMs = 1_000;

    await expect(main([...ARGS(), `--report=${file}`])).resolves.toBe(0);

    // The report changes no result.
    expect(results()).toEqual([
      expect.objectContaining({ status: "pass", agent: STOPPED_AT_CHECKOUT, friction: [] }),
    ]);
    // The results link comes first, then the report link.
    const runs = await readdir(REPORT_DIR);
    const resultsFile = join(REPORT_DIR, runs[0] ?? "", "results.json");
    expect(stderr.filter((line) => /^(?:Results|Report): /.test(line))).toEqual([
      `Results: ${pathToFileURL(resultsFile).href}\n`,
      `Report: ${pathToFileURL(file).href}\n`,
    ]);
    expect(await readdir(reportDir)).toEqual(["report.html"]);
    expect(await readFile(resultsFile, "utf8")).not.toContain(DUMMY_KEY);
    const html = await readFile(file, "utf8");
    expect(html).toContain('id="test-hand-off-to-checkout"');
    // Real JPEG screenshots (base64 "/9j/"): one after step 1, and the End card's final page.
    expect(html).toMatch(
      /<img src="data:image\/jpeg;base64,\/9j\/[^"]+" alt="The page after step 1">/,
    );
    // The browser opened the checkout page: the final page screenshot is taken after that.
    expect(checkoutPageRequests).toEqual([CHECKOUT_PATH]);
    expect(html).toMatch(
      /<p class="number">End<\/p><div class="shot">.*?<img src="data:image\/jpeg;base64,\/9j\/[^"]+" alt="The final page">/,
    );
    expect(html).not.toMatch(/(?:src|href)="https?:/);
    expect(html).not.toContain(DUMMY_KEY);
    expectStagehandDetached();
  });

  it("fails when the agent reports done without a checkout navigation", async () => {
    reply = clickAdd();
    const gaveUp = { status: "gave-up", reason: "The agent stopped after the add." };
    debriefReply = () => debriefAnswer([], gaveUp);

    await expect(main(ARGS())).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "hand-off-to-checkout",
        status: "fail",
        reason:
          "The agent reports that it went to checkout, but the browser did not navigate to a /checkouts/cn/ page within 5000 ms after the agent stopped.",
        context: CONTEXT,
        pinned: PINNED,
        // Nothing stopped the agent: the add does not stop this test.
        agent: { completed: true, summary: "Added 1 unit." },
        friction: [],
        // Not stopped by this test's own stop rule: the debrief also asks why.
        interview: gaveUp,
      },
    ]);
    expect(storeLog).toEqual(["add"]);
    expect(debriefRequests).toHaveLength(1);
    expect(debriefBody(debriefRequests[0])).toStrictEqual(TEXT_ONLY_DEBRIEF);
    expectStagehandDetached();
  });

  it("keeps the report's real final page JPEG out of the text-only debrief that asks why", async () => {
    const reportDir = await mkdtemp(join(workDir, "report-"));
    const file = join(reportDir, "report.html");
    reply = clickAdd();
    const gaveUp = { status: "gave-up", reason: "The agent stopped after the add." };
    debriefReply = () => debriefAnswer([], gaveUp);

    await expect(main([...ARGS(), `--report=${file}`])).resolves.toBe(1);

    expect(results()).toEqual([expect.objectContaining({ status: "fail", interview: gaveUp })]);
    // The report stored a real JPEG of the final page (base64 "/9j/") in its End card.
    const html = await readFile(file, "utf8");
    expect(html).toMatch(/<img src="data:image\/jpeg;base64,\/9j\/[^"]+" alt="The final page">/);
    expect(html).toContain(gaveUp.reason);
    // The one debrief request of the same run asks why, in one text block: no image.
    expect(debriefRequests).toHaveLength(1);
    expect(debriefBody(debriefRequests[0])).toStrictEqual(TEXT_ONLY_DEBRIEF);
    expect(debriefRequests[0]?.body).toContain(
      "The agent reported that it finished, but the test did not pass. Decide why:",
    );
    expect(debriefRequests[0]?.body).not.toContain("/9j/");
    expectStagehandDetached();
  });
});

describe("main with search-for-product", () => {
  const ARGS = () => [origin, "--test", "search-for-product", "--json"];

  it("opens the home page, stops the agent when the product page opens from the search results, and passes", async () => {
    // After the click, the script holds the next model request: only the command's stop can end
    // the run.
    reply = actThen(SEARCH_STEPS, () => undefined);

    await expect(main(ARGS())).resolves.toBe(0);

    expect(results()).toEqual([
      {
        test: "search-for-product",
        status: "pass",
        reason: SEARCH_PASS,
        context: CONTEXT,
        pinned: SEARCH_PINNED,
        agent: STOPPED_AT_PRODUCT,
        friction: [],
      },
    ]);
    expect(homePageRequests).toEqual(["/"]);
    expect(productPageRequests).toEqual(["/products/fixture-board"]);
    expect(stderr).toContain(`Opening ${origin}/\n`);
    // The pin: the candidates, then one search for the first title, in the discovered context.
    expect(apiRequests.map(({ query }) => /^query (\w+)/.exec(query)?.[1])).toEqual([
      "AgenticE2ELocalization",
      "AgenticE2ESearchCandidates",
      "AgenticE2ESearchCheck",
    ]);
    expect(apiRequests[1]?.variables).toEqual({
      first: 10,
      storefrontCountry: "CA",
      storefrontLanguage: "FR",
    });
    expect(apiRequests[2]?.variables).toEqual({
      term: PINNED.productTitle,
      first: 10,
      storefrontCountry: "CA",
      storefrontLanguage: "FR",
    });
    const [planning] = modelRequests;
    expect(planning?.body).toContain(
      String.raw`Use the store's search to search for exactly this product title: \"Fixture Board\".`,
    );
    expect(planning?.body).toContain(
      String.raw`Do not click any search suggestion, product suggestion, or \"View all results\" link.`,
    );
    expect(planning?.tools).not.toContain("goto");
    expectStagehandDetached();
  });

  it("fails when the agent opens the product from a search suggestion, with no search update", async () => {
    reply = clickThenHold(SUGGESTION_LINK);

    await expect(main(ARGS())).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "search-for-product",
        status: "fail",
        reason: NO_SEARCH,
        context: CONTEXT,
        pinned: SEARCH_PINNED,
        agent: STOPPED_AT_PRODUCT,
        friction: [],
      },
    ]);
    expect(productPageRequests).toEqual(["/products/fixture-board"]);
    expectStagehandDetached();
  });

  it("fails when the search results dispatch no search card view", async () => {
    mode.searchCardView = false;
    reply = actThen(SEARCH_STEPS, () => undefined);

    await expect(main(ARGS())).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "search-for-product",
        status: "fail",
        reason:
          'No shopify:product:view event with context "search" for the pinned product was dispatched between the search and the product page.',
        context: CONTEXT,
        pinned: SEARCH_PINNED,
        agent: STOPPED_AT_PRODUCT,
        friction: [],
      },
    ]);
    expectStagehandDetached();
  });

  it("fails when the search update promise rejects", async () => {
    mode.searchOutcome = "reject";
    reply = actThen(SEARCH_STEPS, () => undefined);

    await expect(main(ARGS())).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "search-for-product",
        status: "fail",
        reason:
          "The shopify:search:update promise for the pinned title was rejected with TimeoutError.",
        context: CONTEXT,
        pinned: SEARCH_PINNED,
        agent: STOPPED_AT_PRODUCT,
        friction: [],
      },
    ]);
    expectStagehandDetached();
  });

  it("fails when the product page dispatches no shopify:product:view and the agent reports done", async () => {
    mode.productView = false;
    reply = actThen(SEARCH_STEPS, () => done(true));

    await expect(main(ARGS())).resolves.toBe(1);

    expect(results()).toEqual([
      {
        test: "search-for-product",
        status: "fail",
        reason:
          'The agent reports that it opened the product page, but no shopify:product:view event with context "page" was dispatched.',
        context: CONTEXT,
        pinned: SEARCH_PINNED,
        agent: { completed: true, summary: "Added 1 unit." },
        friction: [],
      },
    ]);
    expect(productPageRequests).toEqual(["/products/fixture-board"]);
    expectStagehandDetached();
  });

  it("is indeterminate when the product page dispatches no shopify:product:view and the agent reaches the step limit", async () => {
    mode.productView = false;
    const steps = actThen(SEARCH_STEPS, scroll);
    reply = (request) => (isFinalAssessment(request.tools) ? done(true) : steps(request));

    await expect(main(ARGS())).resolves.toBe(2);

    expect(results()).toEqual([
      {
        test: "search-for-product",
        status: "indeterminate",
        reason:
          'No shopify:product:view event with context "page" was recorded by the time Stagehand was disconnected.',
        context: CONTEXT,
        pinned: SEARCH_PINNED,
        agent: {
          completed: false,
          reason: `The agent reached the ${MAX_STEPS}-step limit.`,
          message: expect.any(String),
        },
        friction: [],
      },
    ]);
    expectStagehandDetached();
  });

  it("skips when the search does not find the product, exits 3, and starts no browser", async () => {
    searchResults = [];

    await expect(main(ARGS())).resolves.toBe(3);

    expect(results()).toEqual([
      {
        test: "search-for-product",
        status: "skipped",
        reason:
          "No product available for sale is found by a search for its title: among the first 10 products, none has a title of 1 to 200 characters, without leading or trailing spaces, whose product search shows it in the first 3 results and no other result with the same title (1 title searched).",
        context: CONTEXT,
      },
    ]);
    expect(homePageRequests).toEqual([]);
    expectNoBrowser();
  });
});

describe("main with every test", () => {
  it("runs every test in list order, each in a new browser session, and exits 0", async () => {
    catalog = suiteCatalog();
    reply = perRun(
      clickAdd(),
      click("button: Large", "button: Add to cart"),
      clickThenHold("button: Add to cart", ...CART_CONTROLS),
      clickThenHold(`link: ${PINNED.productTitle}`),
      clickThenHold("button: Add to cart", "link: Checkout"),
      clickThenHold("button: Blue"),
      actThen(SEARCH_STEPS, () => undefined),
    );

    await expect(main([origin, "--json"])).resolves.toBe(0);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "pass",
        reason: ADD_PASS,
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED,
        friction: [],
      },
      {
        test: "choose-a-variant",
        status: "pass",
        reason: ADD_PASS,
        context: CONTEXT,
        pinned: TEE_PINNED,
        agent: STOPPED,
        friction: [],
      },
      {
        test: "change-quantity-and-remove",
        status: "pass",
        reason: LINE_PASS,
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED_AFTER_CHANGES,
        friction: [],
      },
      {
        test: "browse-from-collection",
        status: "pass",
        reason: BROWSE_PASS,
        context: CONTEXT,
        pinned: BROWSE_PINNED,
        agent: STOPPED_AT_PRODUCT,
        friction: [],
      },
      {
        test: "hand-off-to-checkout",
        status: "pass",
        reason: CHECKOUT_PASS,
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED_AT_CHECKOUT,
        friction: [],
      },
      {
        test: "filter-collection",
        status: "pass",
        reason: FILTER_PASS,
        context: CONTEXT,
        pinned: FILTER_PINNED,
        agent: STOPPED_AT_UPDATE,
        friction: [],
      },
      {
        test: "search-for-product",
        status: "pass",
        reason: SEARCH_PASS,
        context: CONTEXT,
        pinned: SEARCH_PINNED,
        agent: STOPPED_AT_PRODUCT,
        friction: [],
      },
    ]);
    expect(stderr.filter((line) => line.startsWith("Running test "))).toEqual([
      "Running test add-to-cart\n",
      "Running test choose-a-variant\n",
      "Running test change-quantity-and-remove\n",
      "Running test browse-from-collection\n",
      "Running test hand-off-to-checkout\n",
      "Running test filter-collection\n",
      "Running test search-for-product\n",
    ]);
    // One context read, then the pin requests of each test: the third test reads the catalog,
    // then checks the stock of its candidate. The fourth reads the collections. The fifth reads
    // the catalog, then the cart of the checkout. The sixth reads the collection filters, then
    // checks its candidate. The seventh reads the candidates, then searches for the first title.
    expect(apiRequests.map(({ query }) => /^(?:query|mutation) (\w+)/.exec(query)?.[1])).toEqual([
      "AgenticE2ELocalization",
      "AgenticE2ECatalog",
      "AgenticE2EVariantChoice",
      "AgenticE2ECatalog",
      "AgenticE2EStockCheck",
      "AgenticE2ECollectionProduct",
      "AgenticE2ECatalog",
      "AgenticE2ECheckoutCart",
      "AgenticE2ECollectionFilters",
      "AgenticE2ECollectionFilterCheck",
      "AgenticE2ESearchCandidates",
      "AgenticE2ESearchCheck",
    ]);
    expect(addedVariants).toEqual([
      PINNED.variantId,
      TEE_PINNED.variantId,
      PINNED.variantId,
      PINNED.variantId,
    ]);
    // Each test starts from an empty session: its product page request has no cookie, and its add
    // sends only the cookie that its own page set. The fourth and seventh tests open the product
    // page from the collection page or the home page, which set no cookie.
    expect(storeCookies).toEqual([
      { path: "/products/fixture-board", cookie: undefined },
      { path: "/cart/add", cookie: "fixture-session=1" },
      { path: "/products/fixture-tee", cookie: undefined },
      { path: "/cart/add", cookie: "fixture-session=2" },
      { path: "/products/fixture-board", cookie: undefined },
      { path: "/cart/add", cookie: "fixture-session=3" },
      { path: "/products/fixture-board", cookie: undefined },
      { path: "/products/fixture-board", cookie: undefined },
      { path: "/cart/add", cookie: "fixture-session=5" },
      { path: "/products/fixture-board", cookie: undefined },
    ]);
    expect(collectionPageRequests).toEqual([
      "/collections/fixture-collection",
      "/collections/fixture-collection",
    ]);
    expect(checkoutPageRequests).toEqual([CHECKOUT_PATH]);
    expect(homePageRequests).toEqual(["/"]);
    expect(createBrowserSession).toHaveBeenCalledTimes(7);
    // Each test attached Stagehand once and detached it before its browser closed.
    expect(Stagehand.prototype.init).toHaveBeenCalledTimes(7);
    expect(stagehandCloses).toEqual([
      { browserRunning: true },
      { browserRunning: true },
      { browserRunning: true },
      { browserRunning: true },
      { browserRunning: true },
      { browserRunning: true },
      { browserRunning: true },
    ]);
    expect(stdout.join("") + stderr.join("")).not.toContain(CART_TOKEN);
  });

  it("prints the table without --json, with no progress lines, and exits 1 for a fail", async () => {
    catalog = suiteCatalog();
    // choose-a-variant: the agent adds the default variant without a selection.
    // change-quantity-and-remove: the agent ends after the plus without a confirmed done.
    // browse-from-collection: the agent opens the other product's page.
    // hand-off-to-checkout: the agent adds and reports done without going to checkout.
    // filter-collection: the agent applies the other value of the filter.
    // search-for-product: the agent opens the product from a search suggestion.
    reply = perRun(
      clickAdd(),
      clickAdd(),
      clickThen(["button: Add to cart", "button: Increase quantity"], () => done(false)),
      clickThenHold(`link: ${TEE_PINNED.productTitle}`),
      clickAdd(),
      clickThenHold("button: Red"),
      clickThenHold(SUGGESTION_LINK),
    );

    await expect(main([origin])).resolves.toBe(1);

    // The debrief runs without --json too, for results.json, with no progress line.
    expect(debriefRequests.length).toBeGreaterThan(0);

    expect(stdout.join("")).toBe(
      [
        "  pass           add-to-cart",
        "  fail           choose-a-variant             An add event did not hold exactly 1 unit of the pinned variant.",
        "  indeterminate  change-quantity-and-remove   The cart line went 1, 2 by the time Stagehand was disconnected. Expected 1, 2, 1, removed.",
        "  fail           browse-from-collection       The product page that opened is not the pinned product.",
        "  fail           hand-off-to-checkout         The agent reports that it went to checkout, but the browser did not navigate to a /checkouts/cn/ page within 5000 ms after the agent stopped.",
        "  fail           filter-collection            The product filters of the first collection update are not exactly the pinned filter value.",
        `  fail           search-for-product           ${NO_SEARCH}`,
        "",
      ].join("\n"),
    );
    // stderr gets only the link of the saved results, which hold every result line with its steps.
    const runs = await readdir(REPORT_DIR);
    expect(runs).toHaveLength(1);
    const resultsFile = join(REPORT_DIR, runs[0] ?? "", "results.json");
    expect(stderr).toEqual([`Results: ${pathToFileURL(resultsFile).href}\n`]);
    const saved = JSON.parse(await readFile(resultsFile, "utf8")) as Array<{ test: string }>;
    expect(saved.map(({ test }) => test)).toEqual(TEST_NAMES);
    // Every agent ran, so every result has its steps (none when the stop came in step 1) and the
    // debrief's friction.
    expect(saved).toEqual(
      TEST_NAMES.map(() =>
        expect.objectContaining({ steps: expect.any(Array), friction: expect.any(Array) }),
      ),
    );
    expect(addedVariants).toEqual([
      PINNED.variantId,
      TEE_DEFAULT.id,
      PINNED.variantId,
      PINNED.variantId,
    ]);
    expect(createBrowserSession).toHaveBeenCalledTimes(7);
    expect(stagehandCloses).toEqual([
      { browserRunning: true },
      { browserRunning: true },
      { browserRunning: true },
      { browserRunning: true },
      { browserRunning: true },
      { browserRunning: true },
      { browserRunning: true },
    ]);
  });

  it("prints one skipped line for each test, exits 3, and starts no browser", async () => {
    catalog = { products: [] };
    collections = [];

    await expect(main([origin, "--json"])).resolves.toBe(3);

    expect(results()).toEqual([
      expect.objectContaining({ test: "add-to-cart", status: "skipped", context: CONTEXT }),
      expect.objectContaining({ test: "choose-a-variant", status: "skipped", context: CONTEXT }),
      {
        test: "change-quantity-and-remove",
        status: "skipped",
        reason: "No eligible variant: the catalog was searched to the end.",
        context: CONTEXT,
      },
      {
        test: "browse-from-collection",
        status: "skipped",
        reason:
          "No collection has a product that is available for sale and has a unique title among its first 50 products (0 collections searched).",
        context: CONTEXT,
      },
      {
        test: "hand-off-to-checkout",
        status: "skipped",
        reason: "No eligible variant: the catalog was searched to the end.",
        context: CONTEXT,
      },
      {
        test: "filter-collection",
        status: "skipped",
        reason:
          "No collection has a LIST filter value that removes some of its first 50 products and has unique labels (0 collections searched).",
        context: CONTEXT,
      },
      {
        test: "search-for-product",
        status: "skipped",
        reason:
          "No product available for sale is found by a search for its title: among the first 10 products, none has a title of 1 to 200 characters, without leading or trailing spaces, whose product search shows it in the first 3 results and no other result with the same title (0 titles searched).",
        context: CONTEXT,
      },
    ]);
    // No candidate: no stock check, no filter check, and no search.
    expect(apiRequests).toHaveLength(8);
    expectNoBrowser();
  });
});

// The CLI entrypoint in a fresh Node process. A test-only module hook points the model config at
// the local fake endpoint. Stagehand is imported only by the CLI, after the environment is set.
describe("the CLI process", () => {
  it("prints the result and exits 2 promptly on SIGINT while a model request is open", async () => {
    const { promise: requested, resolve } = Promise.withResolvers<void>();
    // A text reply makes Stagehand force a final assessment, which is held open.
    reply = ({ tools }) => {
      if (!isFinalAssessment(tools)) return text("I scrolled down once.");
      resolve();
      return undefined;
    };
    // Stagehand writes unredacted flow logs to stderr when this is set.
    const cli = spawnCli([`${origin}/`, "--test", "add-to-cart", "--json"], {
      BROWSERBASE_FLOW_LOGS: "1",
    });

    await requested;
    cli.child.kill("SIGINT");

    const exit = await within(cli.exited, CLI_EXIT_LIMIT_MS, "The CLI did not exit after SIGINT.");

    expect(exit).toEqual({
      code: 2,
      signal: null,
      stdout: `${JSON.stringify({ test: "add-to-cart", status: "indeterminate", reason: "Interrupted by SIGINT.", context: CONTEXT, pinned: PINNED })}\n`,
      stderr: [
        "Running test add-to-cart",
        "Storefront API context: CA FR",
        `Pinned variant ${PINNED.variantId} of fixture-board for add-to-cart`,
        `Opening ${origin}/products/fixture-board`,
        "Running the agent task.",
        "Received SIGINT. Stopping the run.",
        "Indeterminate: Interrupted by SIGINT.",
        await cliResultsLine(),
        "",
      ].join("\n"),
    });
    expect(modelRequests.map((request) => isFinalAssessment(request.tools))).toEqual([false, true]);
    // The process exit closed the held model request.
    const [response] = held;
    assert(response, "The final assessment request was not held.");
    await vi.waitFor(() => expect(response.closed).toBe(true), { timeout: 1_000 });
  });

  it("writes no Stagehand logs when the log variables are set before the CLI starts", async () => {
    // This catches a static Stagehand import or a missing `BROWSERBASE_CONFIG_DIR` removal:
    // Stagehand creates its session log directory when it attaches. The run ends before any
    // agent step, so it does not prove `BROWSERBASE_FLOW_LOGS` alone. The SIGINT test does.
    const logDir = await mkdtemp(join(workDir, "stagehand-logs-"));
    catalog = { products: [eligibleProduct("broken")] };
    const cli = spawnCli([`${origin}/`, "--test", "add-to-cart", "--json"], {
      BROWSERBASE_CONFIG_DIR: logDir,
      BROWSERBASE_FLOW_LOGS: "1",
    });

    const exit = await within(cli.exited, CLI_EXIT_LIMIT_MS, "The CLI did not exit.");

    expect(exit).toEqual({
      code: 2,
      signal: null,
      stdout: `${JSON.stringify({ test: "add-to-cart", status: "indeterminate", reason: "HTTP 500", context: CONTEXT, pinned: { ...PINNED, productHandle: "broken" } })}\n`,
      stderr: [
        "Running test add-to-cart",
        "Storefront API context: CA FR",
        `Pinned variant ${PINNED.variantId} of broken for add-to-cart`,
        `Opening ${origin}/products/broken`,
        "Indeterminate: HTTP 500",
        await cliResultsLine(),
        "",
      ].join("\n"),
    });
    expect(await readdir(logDir)).toEqual([]);
    expect(modelRequests).toEqual([]);
  });
});

describe("createBrowserSession", () => {
  it("opens the page at the desktop window width, and a new page too", async () => {
    const session = await createBrowserSession();
    try {
      await session.page.goto(`${origin}/products/fixture-board`);
      const popup = await session.page.context().newPage();
      for (const page of [session.page, popup]) {
        const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
        expect(size.width).toBe(WINDOW_SIZE.width);
        // The window includes the browser's top bar, so the page is less high than the window.
        expect(size.height).toBeGreaterThan(WINDOW_SIZE.height / 2);
        expect(size.height).toBeLessThanOrEqual(WINDOW_SIZE.height);
      }
    } finally {
      await session.close();
    }
  });

  it("closes safely twice", async () => {
    const session = await createBrowserSession();
    await session.page.goto(`${origin}/products/fixture-board`);
    expect(browserProcesses()).not.toEqual([]);

    await session.close();
    await session.close();

    expect(browserProcesses()).toEqual([]);
  });

  it("removes the profile when the browser cannot start", async () => {
    await expect(createBrowserSession(join(workDir, "missing-browser"))).rejects.toThrow();
  });
});

function onStoreRequest(request: IncomingMessage, response: ServerResponse) {
  const path = new URL(request.url ?? "/", "http://fixture").pathname;
  if (path.startsWith("/products/")) productPageRequests.push(path);
  if (path.startsWith("/collections/")) collectionPageRequests.push(path);
  if (path.startsWith("/checkouts/")) checkoutPageRequests.push(path);
  if (path === "/") homePageRequests.push(path);
  if (path.startsWith("/products/") || path === "/cart/add") {
    storeCookies.push({ path, cookie: request.headers.cookie });
  }
  if (/^\/api\/[^/]+\/graphql\.json$/.test(path)) {
    onApiRequest(request, response);
  } else if (path.endsWith("/products/hang")) {
    // Never answers, so a run cannot finish before the interrupt.
  } else if (path.endsWith("/products/fixture-board")) {
    const variants = [{ id: PINNED.variantId, size: "Medium" }];
    response
      .writeHead(200, productPageHeaders())
      .end(productPage(PINNED.productHandle, PINNED.productTitle, variants));
  } else if (path.endsWith("/products/fixture-tee")) {
    // The default variant first: the page selects it before any choice.
    const variants = [
      { id: TEE_DEFAULT.id, size: "Medium" },
      { id: TEE_PINNED.variantId, size: "Large" },
    ];
    response
      .writeHead(200, productPageHeaders())
      .end(productPage(TEE_PINNED.productHandle, TEE_PINNED.productTitle, variants));
  } else if (path === CHECKOUT_PATH) {
    response
      .writeHead(200, { "content-type": "text/html" })
      .end("<!doctype html><title>Checkout</title><h1>Checkout</h1>");
  } else if (path === "/") {
    response.writeHead(200, { "content-type": "text/html" }).end(homePage());
  } else if (path.startsWith("/collections/") && collectionPage(path) !== undefined) {
    response.writeHead(200, { "content-type": "text/html" }).end(collectionPage(path));
  } else if (path === "/cart/add" && request.method === "POST") {
    onAddRequest(request, response);
  } else if (path === "/cart/change" && request.method === "POST") {
    onChangeRequest(request, response);
  } else {
    response.writeHead(500, { "content-type": "text/html" }).end("<title>Broken</title>");
  }
}

/** A new session cookie on each product page: a later request in the same browser sends it. */
function productPageHeaders() {
  sessionCookies += 1;
  return {
    "content-type": "text/html",
    "set-cookie": `fixture-session=${sessionCookies}; Path=/`,
  };
}

function onAddRequest(request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { merchandiseId: string };
    addedVariants.push(body.merchandiseId);
    if (mode.addStatus !== 200) {
      storeLog.push("add rejected");
      response.writeHead(mode.addStatus, { "content-type": "text/plain" }).end("down");
      return;
    }
    storeLog.push("add");
    cartQuantity = 1;
    const cart = { id: "fixture", lines: [{ id: CART_LINE, quantity: 1 }] };
    const answer = () =>
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ cart, userErrors: [] }));
    if (!mode.holdAdd) {
      answer();
      return;
    }
    heldAdds.push(() => {
      storeLog.push("add answered");
      answer();
    });
  });
}

/**
 * Sets the cart line to the posted quantity, and answers with the cart lines, like a Hydrogen
 * storefront: `lines: []` after a remove. With `plusChangesCart: false`, a higher quantity leaves
 * the line as it is.
 */
function onChangeRequest(request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id: string;
      quantity: number;
    };
    storeLog.push(body.quantity === 0 ? "remove" : `update ${body.quantity}`);
    if (mode.plusChangesCart || body.quantity <= cartQuantity) cartQuantity = body.quantity;
    const lines = cartQuantity === 0 ? [] : [{ id: body.id, quantity: cartQuantity }];
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ cart: { id: "fixture", lines }, userErrors: [] }));
  });
}

/**
 * The page of the collection at `path`, or `undefined` when there is no such collection: a link
 * to each of its products. By default it dispatches `shopify:collection:view` on its heading when
 * it loads, so the event bubbles to the document, like a Hydrogen storefront. Each filter value
 * is a button. A click dispatches `shopify:collection:update` on the collection element, with the
 * value's parsed `input` as the only product filter and a promise that resolves with the value's
 * count as the loaded count.
 */
function collectionPage(path: string): string | undefined {
  const handle = decodeURIComponent(path.slice("/collections/".length));
  const collection = collections.find((candidate) => candidate.handle === handle);
  if (collection === undefined) return undefined;
  const view = {
    id: "gid://shopify/Collection/1",
    handle,
    productsCount: collection.products.nodes.length,
  };
  const dispatch = mode.collectionView
    ? `document.querySelector("h1").dispatchEvent(Object.assign(new Event("shopify:collection:view", { bubbles: true }), { collection: ${JSON.stringify(view)} }));`
    : "";
  const links = collection.products.nodes
    .map((product) => `<li><a href="/products/${product.handle}">${product.title}</a></li>`)
    .join("");
  const values = collection.products.filters.flatMap((filter) => filter.values);
  const filters = collection.products.filters
    .map(
      (filter) =>
        `<fieldset><legend>${filter.label}</legend>${filter.values
          .map(
            (value) =>
              `<button type="button" data-value="${values.indexOf(value)}">${value.label}</button>`,
          )
          .join("")}</fieldset>`,
    )
    .join("");
  return `<!doctype html><title>Fixture Collection</title>
<h1>Fixture Collection</h1>
<section id="collection-view">${filters}<ul>${links}</ul><p id="status"></p></section>
<script>${dispatch}
const values = ${JSON.stringify(values)};
for (const button of document.querySelectorAll("[data-value]")) {
  button.addEventListener("click", () => {
    const value = values[Number(button.dataset.value)];
    const promise = new Promise((resolve) => setTimeout(() => resolve({ productsCount: value.count }), 50));
    document.getElementById("collection-view").dispatchEvent(Object.assign(new Event("shopify:collection:update", { bubbles: true }), { collection: ${JSON.stringify(view)}, productFilters: [JSON.parse(value.input)], promise }));
    promise.then(() => {
      document.getElementById("status").textContent = value.count + " products";
    });
  });
}
</script>`;
}

/**
 * The home page: a search form with a suggestion link to the board, like a predictive search. The
 * suggestion dispatches `shopify:product:view` with context "search" when the page loads. A
 * submit (Enter in the search field) dispatches `shopify:search:update` on the form with the
 * trimmed term and a promise, like Hydrogen's `formProps({ onNavigate })`, then shows a link to each search
 * result on the same page. By default each result link then dispatches `shopify:product:view`
 * with context "search" (see `mode.searchCardView`). The promise then resolves with
 * `{ totalCount }`, the number of results, or rejects with a `TimeoutError` (see
 * `mode.searchOutcome`).
 */
function homePage(): string {
  const reject = mode.searchOutcome === "reject";
  return `<!doctype html><title>Fixture Store</title>
<h1>Fixture Store</h1>
<form role="search" action="/search" method="get">
  <input type="search" name="q" aria-label="Search">
  <p><a id="suggestion" href="/products/${PINNED.productHandle}">Suggested product: ${PINNED.productTitle}</a></p>
</form>
<section aria-label="Search results"><ul id="results"></ul></section>
<script>
const results = ${JSON.stringify(searchResults)};
const form = document.querySelector("form");
const cardView = (element, handle) => element.dispatchEvent(Object.assign(new Event("shopify:product:view", { bubbles: true }), { context: "search", product: { id: "gid://shopify/Product/1", handle } }));
cardView(document.getElementById("suggestion"), ${JSON.stringify(PINNED.productHandle)});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  const query = new FormData(form).get("q").trim();
  let settle;
  const promise = new Promise((resolve, reject) => {
    settle = ${reject} ? () => reject(new DOMException("The search didn't finish.", "TimeoutError")) : () => resolve({ totalCount: results.length });
  });
  form.dispatchEvent(Object.assign(new Event("shopify:search:update", { bubbles: true }), { search: { query }, promise }));
  document.getElementById("results").innerHTML = results
    .map((result) => '<li><a href="/products/' + result.handle + '">' + result.title + "</a></li>")
    .join("");
  if (${mode.searchCardView}) {
    results.forEach((result, index) => cardView(document.querySelectorAll("#results a")[index], result.handle));
  }
  settle();
});
</script>`;
}

/**
 * A product page with an Add to cart button. The page first selects the first variant. With more
 * than one variant, a button for each size selects that variant. The add posts the selected
 * variant to `/cart/add`. By default the click dispatches `shopify:cart:lines-update` on the
 * document with the add promise and the selected variant, like a Hydrogen storefront. The promise
 * rejects on an HTTP error. After the add resolves, a cart opens by itself, like on a Hydrogen
 * storefront, with the line quantity and Increase quantity, Decrease quantity, and Remove buttons.
 * Each button posts the new absolute quantity of the line to `/cart/change` and dispatches one
 * `update` event (`remove` for 0, also for Decrease at 1) with the line ID and the promise. The
 * cart's Checkout link opens the fixture checkout page, with a query, as on a Hydrogen storefront.
 * By default, the page dispatches `shopify:product:view` with context "page" on its heading when
 * it loads.
 */
function productPage(
  handle: string,
  title: string,
  variants: Array<{ id: string; size: string }>,
): string {
  const [first] = variants;
  assert(first, "A product page needs a variant.");
  const product = { id: "gid://shopify/Product/1", title, handle, selectedVariant: null };
  const productView = mode.productView
    ? `document.querySelector("h1").dispatchEvent(Object.assign(new Event("shopify:product:view", { bubbles: true }), { context: "page", product: ${JSON.stringify(product)} }));`
    : "";
  const promise = mode.addEvent === "with-promise" ? ", promise" : "";
  const dispatch =
    mode.addEvent === "none"
      ? ""
      : `document.dispatchEvent(Object.assign(new Event("shopify:cart:lines-update", { bubbles: true, cancelable: true }), { action: "add", context: "standard-action", lines: [{ merchandiseId: variantId, quantity: 1 }]${promise} }));`;
  const sizeButtons =
    variants.length < 2
      ? ""
      : `<div role="group" aria-label="Size">${variants
          .map(
            (variant) =>
              `<button type="button" data-variant=${JSON.stringify(variant.id)} data-size=${JSON.stringify(variant.size)} aria-pressed="${variant === first}">${variant.size}</button>`,
          )
          .join("")}</div>`;
  return `<!doctype html><title>${title}</title>
<h1>${title}</h1>
<p id="size">Size: ${first.size}</p>
${sizeButtons}
<button id="add" type="button">Add to cart</button>
<p id="status"></p>
<script>
${productView}
let variantId = ${JSON.stringify(first.id)};
for (const button of document.querySelectorAll("[data-variant]")) {
  button.addEventListener("click", () => {
    variantId = button.dataset.variant;
    document.getElementById("size").textContent = "Size: " + button.dataset.size;
    for (const other of document.querySelectorAll("[data-variant]")) {
      other.setAttribute("aria-pressed", String(other === button));
    }
  });
}
document.getElementById("add").addEventListener("click", () => {
  const promise = fetch("/cart/add", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ merchandiseId: variantId, quantity: 1 }),
  }).then((response) => {
    if (!response.ok) throw new Error("The add failed.");
    return response.json();
  });
  ${dispatch}
  promise.then((result) => {
    document.getElementById("status").textContent = "Added";
    showCart(result);
  }, () => undefined);
});
let lineId = null;
let quantity = 0;
function showCart(result) {
  const line = result.cart.lines[0];
  if (line !== undefined) lineId = line.id;
  quantity = line === undefined ? 0 : line.quantity;
  let cart = document.getElementById("cart");
  if (quantity === 0) {
    if (cart !== null) cart.remove();
    return;
  }
  if (cart === null) {
    cart = document.createElement("section");
    cart.id = "cart";
    cart.setAttribute("aria-label", "Cart");
    cart.innerHTML = '<h2>Cart</h2><p id="cart-quantity"></p>' +
      '<button id="increase" type="button">Increase quantity</button>' +
      '<button id="decrease" type="button">Decrease quantity</button>' +
      '<button id="remove" type="button">Remove</button>' +
      '<a id="checkout" href="${CHECKOUT_PATH}?_r=fixture">Checkout</a>';
    document.body.append(cart);
    document.getElementById("increase").addEventListener("click", () => change(quantity + 1));
    document.getElementById("decrease").addEventListener("click", () => change(quantity - 1));
    document.getElementById("remove").addEventListener("click", () => change(0));
  }
  document.getElementById("cart-quantity").textContent = "Quantity: " + quantity;
}
function change(next) {
  const promise = fetch("/cart/change", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: lineId, quantity: next }),
  }).then((response) => {
    if (!response.ok) throw new Error("The change failed.");
    return response.json();
  });
  document.dispatchEvent(Object.assign(new Event("shopify:cart:lines-update", { bubbles: true, cancelable: true }), { action: next === 0 ? "remove" : "update", context: "cart", lines: [{ id: lineId, quantity: next }], promise }));
  promise.then(showCart, () => undefined);
}
</script>`;
}

function onApiRequest(request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ApiRequest;
    apiRequests.push(body);
    if ("status" in catalog) {
      response.writeHead(catalog.status, { "content-type": "text/plain" }).end("down");
      return;
    }
    const operation = operationName(body.query);
    const data = apiAnswer(operation, body.variables, catalog.products);
    if (data === undefined) {
      response
        .writeHead(500, { "content-type": "text/plain" })
        .end(`Unknown operation ${operation}`);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
  });
}

/** The name of the operation in a GraphQL document, such as `AgenticE2ECatalog`. */
function operationName(query: string): string | undefined {
  return /^(?:query|mutation) (\w+)/.exec(query)?.[1];
}

/** The `data` of the fake Storefront API for the operation `operation`, or `undefined`. */
function apiAnswer(
  operation: string | undefined,
  variables: Record<string, unknown>,
  products: unknown[],
): unknown {
  switch (operation) {
    case "AgenticE2ELocalization":
      return {
        localization: {
          language: { isoCode: "FR", endonymName: "Français" },
          country: { isoCode: "CA", name: "Canada", currency: { isoCode: "CAD" } },
        },
      };
    case "AgenticE2ECheckoutCart":
      return checkoutCartAnswer(variables);
    case "AgenticE2EStockCheck":
      return stockCheckAnswer(variables);
    case "AgenticE2ECollectionProduct":
    case "AgenticE2ECollectionFilters":
      return { collections: { nodes: collections } };
    case "AgenticE2ECollectionFilterCheck":
      return filterCheckAnswer(variables);
    case "AgenticE2ESearchCheck":
      return { search: { nodes: searchResults } };
    case "AgenticE2ECatalog":
    case "AgenticE2EVariantChoice":
    case "AgenticE2ESearchCandidates":
      return { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: products } };
    default:
      return undefined;
  }
}

/**
 * The `cartCreate` answer of the stock check: the line has the requested quantity, at most
 * `mode.stock`, and no user errors, like the Storefront API over stock.
 */
function stockCheckAnswer(variables: Record<string, unknown>) {
  const [line] = variables.lines as Array<{ merchandiseId: string; quantity: number }>;
  assert(line, "The stock check sent no line.");
  const quantity = Math.min(line.quantity, mode.stock);
  return {
    cartCreate: {
      cart: { lines: { nodes: [{ quantity, merchandise: { id: line.merchandiseId } }] } },
      userErrors: [],
    },
  };
}

/**
 * The answer of the checkout cart read: for the fixture cart token, the store's cart line (the
 * variant of the last add, at the current quantity), like the Storefront API. Else no cart.
 */
function checkoutCartAnswer(variables: Record<string, unknown>) {
  const variantId = addedVariants.at(-1);
  if (variables.cartId !== `gid://shopify/Cart/${CHECKOUT_TOKEN}` || variantId === undefined) {
    return { cart: null };
  }
  const nodes =
    cartQuantity === 0 ? [] : [{ quantity: cartQuantity, merchandise: { id: variantId } }];
  return { cart: { lines: { nodes } } };
}

/**
 * The fixture collection: the board (the browse pin), then the tee. Both are available. Its
 * Color filter has one value for each.
 */
function fixtureCollection() {
  return {
    handle: BROWSE_PINNED.collectionHandle,
    products: {
      nodes: [
        {
          id: "gid://shopify/Product/1",
          handle: PINNED.productHandle,
          title: PINNED.productTitle,
          availableForSale: true,
        },
        {
          id: "gid://shopify/Product/2",
          handle: TEE_PINNED.productHandle,
          title: TEE_PINNED.productTitle,
          availableForSale: true,
        },
      ],
      filters: [COLOR_FILTER],
    },
  };
}

/**
 * The answer of the filtered product check: the collection's products that the filter value
 * matches, as many as its count.
 */
function filterCheckAnswer(variables: Record<string, unknown>) {
  const collection = collections.find((candidate) => candidate.handle === variables.handle);
  const [filter] = variables.filters as unknown[];
  const value = collection?.products.filters
    .flatMap((candidate) => candidate.values)
    .find((candidate) => candidate.input === JSON.stringify(filter));
  if (collection === undefined || value === undefined) return { collection: null };
  const nodes = collection.products.nodes.slice(0, value.count).map(({ id }) => ({ id }));
  return { collection: { products: { pageInfo: { hasNextPage: false }, nodes } } };
}

/**
 * The tee for the variant choice query: the default (Medium) and the pinned variant (Large) are
 * available. With `onlyDefault`, Large is not available.
 */
function teeProduct({ onlyDefault = false } = {}) {
  return {
    title: TEE_PINNED.productTitle,
    handle: TEE_PINNED.productHandle,
    requiresSellingPlan: false,
    selectedOrFirstAvailableVariant: { id: TEE_DEFAULT.id },
    variants: {
      nodes: [
        { ...TEE_DEFAULT, availableForSale: true },
        {
          id: TEE_PINNED.variantId,
          availableForSale: !onlyDefault,
          selectedOptions: TEE_PINNED.selectedOptions,
        },
      ],
    },
  };
}

/**
 * A catalog that both pin queries can read. add-to-cart pins the board, the first product.
 * choose-a-variant skips the board (one variant) and pins the tee's Large.
 */
function suiteCatalog(): Catalog {
  const board = {
    ...eligibleProduct(PINNED.productHandle),
    variants: {
      nodes: [
        { id: PINNED.variantId, availableForSale: true, selectedOptions: PINNED.selectedOptions },
      ],
    },
  };
  const tee = {
    ...teeProduct(),
    selectedOrFirstAvailableVariant: { ...TEE_DEFAULT, availableForSale: true },
  };
  return { products: [board, tee] };
}

function eligibleProduct(handle: string) {
  return {
    title: PINNED.productTitle,
    handle,
    requiresSellingPlan: false,
    selectedOrFirstAvailableVariant: {
      id: PINNED.variantId,
      availableForSale: true,
      selectedOptions: PINNED.selectedOptions,
    },
  };
}

function onModelRequest(request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const parsed = JSON.parse(body) as { tools?: Array<{ name: string }> };
    const entry: ModelRequest = {
      path: new URL(request.url ?? "/", "http://model").pathname,
      apiKey: request.headers["x-api-key"],
      usageTag: request.headers["shopify-usage-tag"],
      tools: (parsed.tools ?? []).map((tool) => tool.name),
      body,
    };
    const debrief = isDebrief(entry);
    (debrief ? debriefRequests : modelRequests).push(entry);
    const answer = (debrief ? debriefReply : reply)(entry);
    if (answer === undefined) {
      held.push(response);
      return;
    }
    const status = answer.type === "error" ? 401 : 200;
    const send = () => {
      if (response.destroyed) return;
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(answer));
    };
    if (debrief || replyDelayMs === 0) send();
    else setTimeout(send, replyDelayMs);
  });
}

/**
 * Answers the model requests of the nth agent run with the nth reply. Each test attaches
 * Stagehand once, so the attach count is the number of the agent run.
 */
function perRun(...replies: Reply[]): Reply {
  return (request) => {
    const run = vi.mocked(Stagehand.prototype.init).mock.calls.length;
    const runReply = replies[run - 1];
    if (runReply === undefined) throw new Error(`No reply for agent run ${run}.`);
    return runReply(request);
  };
}

/** The agent clicks Add to cart, then each target in `more` (see `click`). */
function clickAdd(...more: string[]): Reply {
  return click("button: Add to cart", ...more);
}

/**
 * The agent clicks each target in order through Stagehand's `act` tool, then calls `done`. The
 * `act` tool sends its own model request, which picks the target by its element ID in the page
 * snapshot.
 */
function click(...targets: string[]): Reply {
  return clickThen(targets, () => done(true));
}

/** The agent clicks each target in order, then never gets an answer: only a stop ends it. */
function clickThenHold(...targets: string[]): Reply {
  return clickThen(targets, () => undefined);
}

/** The agent clicks each target in order (see `click`), then the planning reply is `end()`. */
function clickThen(targets: string[], end: () => Record<string, unknown> | undefined): Reply {
  return actThen(targets, end);
}

/**
 * One `act` step: a click on a target (a string), or another `act` method on a target with its
 * arguments, such as `fill` with the text or `press` with the key.
 */
type Step = string | { target: string; method: "fill" | "press"; arguments: string[] };

/** The target, `act` method, and arguments of `step`. */
function actionOf(step: Step): { target: string; method: string; arguments: string[] } {
  return typeof step === "string" ? { target: step, method: "click", arguments: [] } : step;
}

/** The agent does each step in order (see `click`), then the planning reply is `end()`. */
function actThen(steps: Step[], end: () => Record<string, unknown> | undefined): Reply {
  let planningTurns = 0;
  return ({ tools, body }) => {
    if (!tools.includes("act") && !isFinalAssessment(tools)) {
      const step = steps[planningTurns - 1];
      const { target, method, arguments: args } = actionOf(step ?? "");
      const elementId = new RegExp(`\\[(\\d+-\\d+)\\] ${target}`).exec(body)?.[1];
      if (elementId === undefined) throw new Error(`No ${target} in the act request.`);
      return message([
        {
          type: "text",
          text: JSON.stringify({
            action: { elementId, description: target, method, arguments: args },
            twoStep: false,
          }),
        },
      ]);
    }
    planningTurns += 1;
    const step = steps[planningTurns - 1];
    if (step === undefined) return end();
    const { target, method } = actionOf(step);
    return message([
      {
        type: "tool_use",
        id: "toolu_act",
        name: "act",
        input: { action: `${method} the ${target}` },
      },
    ]);
  };
}

/** The parsed body of a debrief request. */
function debriefBody(request: ModelRequest | undefined): unknown {
  assert(request, "No debrief request was sent.");
  return JSON.parse(request.body);
}

/** The debrief request offers no tools and asks for the moments that made the task harder. */
function isDebrief({ tools, body }: ModelRequest): boolean {
  return (
    tools.length === 0 &&
    body.includes("List the moments where the storefront made the task harder")
  );
}

function debriefAnswer(
  friction: Array<{ step: number | null; note: string }>,
  outcome?: { status: string; reason: string },
) {
  return message([{ type: "text", text: JSON.stringify({ friction, outcome }) }]);
}

/** Stagehand's forced final call offers only the `done` tool. */
function isFinalAssessment(tools: string[]): boolean {
  return tools.length === 1 && tools[0] === "done";
}

/** Answers the first planning request with `first`, then every request with `next`. */
function firstPlanningThen(first: Record<string, unknown>, next: Reply): Reply {
  let answered = false;
  return (request) => {
    // The `act` tool's own request does not offer `act`.
    if (answered || !request.tools.includes("act")) return next(request);
    answered = true;
    return first;
  };
}

function scroll() {
  return message([scrollCall()]);
}

function scrollCall() {
  return { type: "tool_use", id: "toolu_scroll", name: "scroll", input: { direction: "down" } };
}

function text(value: string) {
  return message([{ type: "text", text: value }]);
}

function done(taskComplete: boolean) {
  return message([
    {
      type: "tool_use",
      id: "toolu_done",
      name: "done",
      input: { reasoning: "Added 1 unit.", taskComplete },
    },
  ]);
}

function message(content: Array<Record<string, unknown>>) {
  return {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content,
    stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function expectNoBrowser() {
  expect(createBrowserSession).not.toHaveBeenCalled();
  expect(Stagehand.prototype.init).not.toHaveBeenCalled();
  expect(modelRequests).toEqual([]);
}

/** Stagehand attached once and closed its CDP socket before the browser closed. */
function expectStagehandDetached() {
  expect(Stagehand.prototype.init).toHaveBeenCalledOnce();
  expect(stagehandCloses).toEqual([{ browserRunning: true }]);
}

function results(): unknown[] {
  return stdout
    .join("")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}

type CliExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

/** The `Results:` line of the one run that a CLI process saved in its test report folder. */
async function cliResultsLine(): Promise<string> {
  const runs = await readdir(cliReportDir);
  expect(runs).toHaveLength(1);
  return `Results: ${pathToFileURL(join(cliReportDir, runs[0] ?? "", "results.json")).href}`;
}

/**
 * Starts the CLI with `args` in a fresh Node process with the test environment (TMPDIR and the
 * dummy key) plus `env`. `exited` resolves when the process ended and its output closed.
 * `afterEach` kills a process that is still running.
 */
function spawnCli(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ["--import", FAKE_MODEL_HOOKS, CLI, ...args], {
    env: {
      ...process.env,
      BROWSERBASE_CONFIG_DIR: undefined,
      BROWSERBASE_FLOW_LOGS: undefined,
      AGENTIC_E2E_TEST_MODEL_BASE_URL: `${fake.modelOrigin}/v1`,
      AGENTIC_E2E_TEST_REPORT_DIR: cliReportDir,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => (output.stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output.stderr += chunk.toString()));
  const { promise: exited, resolve } = Promise.withResolvers<CliExit>();
  child.once("close", (code, signal) => resolve({ code, signal, ...output }));
  return { child, exited };
}

/** Command lines of running processes that use a profile under this test's TMPDIR. */
function browserProcesses(): string[] {
  const output = execFileSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" });
  return output.split("\n").filter((line) => line.includes(profileRoot));
}

async function listen(target: Server): Promise<string> {
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
}

async function close(target: Server): Promise<void> {
  await new Promise((resolve) => target.close(resolve));
}
