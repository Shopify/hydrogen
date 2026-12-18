import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { attachStagehand, type AgentOutcome } from "./agent/stagehand-agent.ts";
import { createBrowserSession } from "./browser/session.ts";
import { formatResultLine, main, parseCliArgs, suiteExitCode, USAGE } from "./cli.ts";
import type { RunResult } from "./run.ts";
import {
  pinCollectionFilter,
  pinCollectionProduct,
  pinNonDefaultVariant,
  pinSearchProduct,
  pinVariant,
  pinVariantWithTwoUnits,
  type PinnedCollectionFilter,
  type PinnedCollectionProduct,
  type PinnedSearchProduct,
  type PinnedVariant,
} from "./shopify/catalog.ts";
import { readCheckoutCart } from "./shopify/checkout-cart.ts";
import { observeStandardEvents } from "./shopify/standard-events.ts";
import { discoverContext, type StorefrontContext } from "./shopify/storefront.ts";
import { SPINNER_INTERVAL_MS } from "./spinner.ts";
import {
  addAndReject,
  addAndSettle,
  addThenNavigate,
  calls,
  cartChanges,
  collectionUpdateAndSettle,
  fakeAgentRun,
  recordAdd,
  recordOutcome,
  resetFakeAgentRun,
  searchAndOpen,
  views,
  type Script,
} from "./test-fixtures/fake-agent-run.ts";
import { TEST_NAMES } from "./tests.ts";

vi.mock("./browser/session.ts", () => ({ createBrowserSession: vi.fn() }));
vi.mock("./agent/stagehand-agent.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent/stagehand-agent.ts")>()),
  attachStagehand: vi.fn(),
}));
vi.mock("./shopify/standard-events.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shopify/standard-events.ts")>()),
  observeStandardEvents: vi.fn(),
}));
vi.mock("./shopify/storefront.ts", () => ({ discoverContext: vi.fn() }));
vi.mock("./shopify/checkout-cart.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shopify/checkout-cart.ts")>()),
  readCheckoutCart: vi.fn(),
}));
vi.mock("./shopify/catalog.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shopify/catalog.ts")>()),
  pinVariant: vi.fn(),
  pinNonDefaultVariant: vi.fn(),
  pinVariantWithTwoUnits: vi.fn(),
  pinCollectionProduct: vi.fn(),
  pinCollectionFilter: vi.fn(),
  pinSearchProduct: vi.fn(),
}));

const KEY = "sk-secret-proxy-key-123";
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
/** A second pin, different in every field, for the second test of a suite run. */
const OTHER_PINNED: PinnedVariant = {
  productHandle: "tee",
  productTitle: "Tee",
  variantId: "gid://shopify/ProductVariant/2",
  selectedOptions: [{ name: "Color", value: "Red" }],
};
/** A third pin, different in every field from the others, for the third test of a suite run. */
const THIRD_PINNED: PinnedVariant = {
  productHandle: "mug",
  productTitle: "Mug",
  variantId: "gid://shopify/ProductVariant/3",
  selectedOptions: [{ name: "Material", value: "Ceramic" }],
};
const PASS_REASON =
  "One add event held exactly 1 unit of the pinned variant and resolved with a cart, without cart user errors or stock or availability warnings.";
const VALID_TESTS =
  "Valid tests: add-to-cart, choose-a-variant, change-quantity-and-remove, browse-from-collection, hand-off-to-checkout, filter-collection, search-for-product.";
const ALL_TESTS = [
  "add-to-cart",
  "choose-a-variant",
  "change-quantity-and-remove",
  "browse-from-collection",
  "hand-off-to-checkout",
  "filter-collection",
  "search-for-product",
];
/** The pin of browse-from-collection. */
const BROWSE_PINNED: PinnedCollectionProduct = {
  collectionHandle: "frontpage",
  productHandle: "lamp",
  productTitle: "Lamp",
};
const BROWSE_PASS_REASON =
  "The collection page dispatched shopify:collection:view for the pinned collection, and then the pinned product's page dispatched shopify:product:view.";
/** The `agent` field of a browse-from-collection run that the product page view stopped. */
const STOPPED_AT_PRODUCT: AgentOutcome = {
  completed: false,
  reason: "Stopped by the command after the product page opened.",
};
/** The pin of filter-collection. */
const FILTER = { variantOption: { name: "color", value: "Blue" } };
const FILTER_PINNED: PinnedCollectionFilter = {
  collectionHandle: "shoes",
  filterLabel: "Color",
  valueLabel: "Blue",
  productFilter: FILTER,
  count: 3,
};
/** The pass reason of a filter-collection run whose update resolved with 2 loaded products. */
const FILTER_PASS_REASON =
  "The first collection update had only the pinned filter value and no sort key. Its promise resolved with 2 loaded products, from 1 to 3, the count of the filter value. This is an upper bound, not an exact count.";
/** The `agent` field of a filter-collection run that the collection update stopped. */
const STOPPED_AT_UPDATE: AgentOutcome = {
  completed: false,
  reason: "Stopped by the command after the collection update.",
};
/** The pin of search-for-product. */
const SEARCH_PINNED: PinnedSearchProduct = {
  productHandle: "desk-lamp",
  productTitle: "Desk Lamp",
};
const SEARCH_PASS_REASON =
  'The search for the pinned title dispatched shopify:search:update, whose promise resolved with totalCount 3, the pinned product\'s search result card dispatched shopify:product:view with context "search", and then its page dispatched shopify:product:view.';
/** The `agent` field of a run that the first add event stopped. */
const STOPPED: AgentOutcome = {
  completed: false,
  reason: "Stopped by the command after the add event.",
};
/** The `agent` field of a change-quantity-and-remove run that the cart changes stopped. */
const STOPPED_AFTER_CHANGES: AgentOutcome = {
  completed: false,
  reason: "Stopped by the command after the cart changes.",
};
const LINE_PASS_REASON =
  "The cart line went 1, 2, 1, removed, and every cart event resolved without cart user errors.";
const CHECKOUT_PASS_REASON =
  "The browser navigated to checkout, and the Storefront API cart of that checkout holds the pinned variant.";
/** The `agent` field of a hand-off-to-checkout run that the checkout navigation stopped. */
const STOPPED_AT_CHECKOUT: AgentOutcome = {
  completed: false,
  reason: "Stopped by the command after the browser navigated to checkout.",
};
/** The views of a browse-from-collection run that passes. */
const browseViews = (): Script =>
  views(
    { collection: BROWSE_PINNED.collectionHandle },
    { context: "page", product: BROWSE_PINNED.productHandle },
  );
/** The collection update of a filter-collection run that passes. */
const filterUpdate = (): Script =>
  collectionUpdateAndSettle(FILTER_PINNED.collectionHandle, FILTER, 2);
/** The search and product page view of a search-for-product run that passes. */
const searchViews = (): Script =>
  searchAndOpen(SEARCH_PINNED.productTitle, SEARCH_PINNED.productHandle, 3);
/** One script for each test of a run without --test, in list order, each of which passes. */
const PASS_SCRIPTS: Script[] = [
  addAndSettle(),
  addAndSettle(),
  cartChanges(),
  browseViews(),
  addThenNavigate(),
  filterUpdate(),
  searchViews(),
];

let stdout: string[];
let stderr: string[];
/** Every stdout and stderr write in order, to check the order across the two streams. */
let writes: Array<[stream: "stdout" | "stderr", chunk: string]>;

beforeEach(() => {
  stdout = [];
  stderr = [];
  resetFakeAgentRun();
  vi.stubEnv("SHOPIFY_PROXY_KEY", KEY);
  vi.mocked(discoverContext).mockImplementation(async () => {
    calls.push("context");
    return CONTEXT;
  });
  vi.mocked(pinVariant).mockImplementation(async () => {
    calls.push("pin");
    return { status: "pinned", pinned: PINNED };
  });
  vi.mocked(pinNonDefaultVariant).mockImplementation(async () => {
    calls.push("pin non-default");
    return { status: "pinned", pinned: PINNED };
  });
  vi.mocked(pinVariantWithTwoUnits).mockImplementation(async () => {
    calls.push("pin two units");
    return { status: "pinned", pinned: PINNED };
  });
  vi.mocked(pinCollectionProduct).mockImplementation(async () => {
    calls.push("pin collection product");
    return { status: "pinned", pinned: BROWSE_PINNED };
  });
  vi.mocked(pinCollectionFilter).mockImplementation(async () => {
    calls.push("pin collection filter");
    return { status: "pinned", pinned: FILTER_PINNED };
  });
  vi.mocked(pinSearchProduct).mockImplementation(async () => {
    calls.push("pin search product");
    return { status: "pinned", pinned: SEARCH_PINNED };
  });
  // The checkout's cart holds the pinned variant.
  vi.mocked(readCheckoutCart).mockImplementation(async () => {
    calls.push("cart read");
    return [{ variantId: PINNED.variantId, quantity: 1 }];
  });
  writes = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    writes.push(["stdout", String(chunk)]);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    writes.push(["stderr", String(chunk)]);
    return true;
  });
  // Not an interactive terminal unless a test says so: no spinner.
  setTty({ stdout: false, stderr: false });
});

afterEach(() => {
  restoreTty();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(createBrowserSession).mockReset();
  vi.mocked(attachStagehand).mockReset();
  vi.mocked(discoverContext).mockReset();
  vi.mocked(pinVariant).mockReset();
  vi.mocked(pinNonDefaultVariant).mockReset();
  vi.mocked(pinVariantWithTwoUnits).mockReset();
  vi.mocked(pinCollectionProduct).mockReset();
  vi.mocked(pinCollectionFilter).mockReset();
  vi.mocked(pinSearchProduct).mockReset();
  vi.mocked(readCheckoutCart).mockReset();
  vi.mocked(observeStandardEvents).mockReset();
});

describe("parseCliArgs", () => {
  it("accepts one http or https root URL, with or without a query or hash", () => {
    for (const input of [
      "https://shop.example",
      "https://shop.example/?x=1#top",
      "http://127.0.0.1:3000/",
    ]) {
      const parsed = parseCliArgs([input]);
      expect(parsed.kind).toBe("run");
      expect(parsed.kind === "run" && parsed.url.href).toBe(new URL(input).href);
    }
  });

  it("runs every test in list order when --test is absent", () => {
    expect(parseCliArgs(["https://shop.example"])).toEqual({
      kind: "run",
      url: new URL("https://shop.example"),
      tests: ALL_TESTS,
      json: false,
    });
  });

  it("runs only change-quantity-and-remove for --test change-quantity-and-remove", () => {
    const parsed = parseCliArgs(["https://shop.example", "--test", "change-quantity-and-remove"]);
    expect(parsed.kind === "run" && parsed.tests).toEqual(["change-quantity-and-remove"]);
  });

  it.each([
    ["https://shop.example", "--test", "choose-a-variant"],
    ["--test", "choose-a-variant", "https://shop.example"],
    ["https://shop.example", "--test=choose-a-variant"],
  ])("runs only the test named in %j", (...argv) => {
    expect(parseCliArgs(argv)).toEqual({
      kind: "run",
      url: new URL("https://shop.example"),
      tests: ["choose-a-variant"],
      json: false,
    });
  });

  it.each([
    ["https://shop.example", "--json"],
    ["--json", "https://shop.example"],
  ])("selects JSON output for %j", (...argv) => {
    expect(parseCliArgs(argv)).toEqual({
      kind: "run",
      url: new URL("https://shop.example"),
      tests: ALL_TESTS,
      json: true,
    });
  });

  it("selects JSON output with --test", () => {
    expect(parseCliArgs(["https://shop.example", "--test", "add-to-cart", "--json"])).toEqual({
      kind: "run",
      url: new URL("https://shop.example"),
      tests: ["add-to-cart"],
      json: true,
    });
  });

  it("rejects a value for --json", () => {
    expect(parseCliArgs(["https://shop.example", "--json=yes"]).kind).toBe("error");
  });

  it("runs only add-to-cart for --test add-to-cart", () => {
    const parsed = parseCliArgs(["https://shop.example", "--test", "add-to-cart"]);
    expect(parsed.kind === "run" && parsed.tests).toEqual(["add-to-cart"]);
  });

  it.each([
    {
      argv: ["https://shop.example", "--test", "checkout"],
      message: `Unknown test: "checkout". ${VALID_TESTS}`,
    },
    { argv: ["https://shop.example", "--test="], message: `Unknown test: "". ${VALID_TESTS}` },
  ])("rejects the test in $argv", ({ argv, message }) => {
    expect(parseCliArgs(argv)).toEqual({ kind: "error", message });
  });

  it.each([
    ["https://shop.example", "--test"],
    ["--test", "--help", "https://shop.example"],
  ])("rejects --test without a value in %j", (...argv) => {
    // The message is Node's own text for a missing option value.
    expect(parseCliArgs(argv)).toEqual({
      kind: "error",
      message: expect.stringContaining("--test"),
    });
  });

  it("returns help for -h and --help, even with a URL", () => {
    expect(parseCliArgs(["-h"])).toEqual({ kind: "help" });
    expect(parseCliArgs(["--help", "https://shop.example"])).toEqual({ kind: "help" });
  });

  it.each([
    { argv: [], message: "Expected exactly one URL." },
    { argv: ["https://a.example", "https://b.example"], message: "Expected exactly one URL." },
    { argv: ["shop.example"], message: "Not a valid URL: shop.example" },
    { argv: ["file:///etc/hosts"], message: "URL must use http or https, received file:" },
    { argv: ["javascript:alert(1)"], message: "URL must use http or https, received javascript:" },
    { argv: ["https://user:pass@shop.example"], message: "URL must not contain credentials." },
    { argv: ["https://user@shop.example"], message: "URL must not contain credentials." },
  ])("rejects $argv", ({ argv, message }) => {
    expect(parseCliArgs(argv)).toEqual({ kind: "error", message });
  });

  it.each(["/en-ca", "/en-ca/", "/collections/all", "/products/x"])(
    "rejects the non-root path %s",
    (path) => {
      expect(parseCliArgs([`https://shop.example${path}?x=1`])).toEqual({
        kind: "error",
        message: `URL must be the storefront root URL, such as https://your-storefront.example/, received path ${path}`,
      });
    },
  );

  it("rejects unknown flags", () => {
    expect(parseCliArgs(["https://shop.example", "--model", "x"]).kind).toBe("error");
  });
});

describe("formatResultLine", () => {
  it("starts the reason in the same column for every test name and status", () => {
    const columns = TEST_NAMES.flatMap((test) =>
      (["fail", "indeterminate", "skipped"] as const).map((status) =>
        formatResultLine(test, { status, reason: "Reason." }).indexOf("Reason."),
      ),
    );
    // 2 indent + 15 status + the longest name (26) + 3.
    expect(new Set(columns)).toEqual(new Set([46]));
  });

  it("puts a multi-line reason on one line, without changing its words", () => {
    const reason = "  net::ERR_NAME_NOT_RESOLVED\nCall log:\n\t- navigating to  x  \r\n";
    expect(formatResultLine("add-to-cart", { status: "indeterminate", reason })).toBe(
      "  indeterminate  add-to-cart                  net::ERR_NAME_NOT_RESOLVED Call log: - navigating to x",
    );
  });

  it("replaces terminal control characters in a reason with spaces", () => {
    // A screen clear, then an OSC 8 hyperlink: ESC (\u001b) and BEL (\u0007) must not reach the terminal.
    const reason =
      "Timeout\u001b[2J\u001b[H\u001b]8;;https://evil.example\u0007Open log\u001b]8;;\u0007.";
    expect(formatResultLine("add-to-cart", { status: "fail", reason })).toBe(
      "  fail           add-to-cart                  Timeout [2J [H ]8;;https://evil.example Open log ]8;; .",
    );
  });

  it("writes no trailing spaces, also for an empty reason", () => {
    for (const status of ["pass", "fail", "indeterminate", "skipped"] as const) {
      for (const reason of ["", " \n ", "Reason. "]) {
        expect(formatResultLine("add-to-cart", { status, reason })).not.toMatch(/\s$/);
      }
    }
  });
});

describe("suiteExitCode", () => {
  it.each<{ statuses: RunResult<unknown>["status"][]; code: number }>([
    { statuses: ["pass"], code: 0 },
    { statuses: ["fail"], code: 1 },
    { statuses: ["indeterminate"], code: 2 },
    { statuses: ["skipped"], code: 3 },
    { statuses: ["pass", "skipped"], code: 0 },
    { statuses: ["skipped", "skipped"], code: 3 },
    { statuses: ["pass", "fail"], code: 1 },
    { statuses: ["skipped", "fail"], code: 1 },
    { statuses: ["fail", "indeterminate"], code: 1 },
    { statuses: ["pass", "indeterminate"], code: 2 },
    { statuses: ["skipped", "indeterminate"], code: 2 },
    // No result decides nothing.
    { statuses: [], code: 2 },
  ])("gives $code for $statuses", ({ statuses, code }) => {
    expect(suiteExitCode(statuses)).toBe(code);
  });
});

describe("main", () => {
  it("prints help on stdout and exits 0 without a browser", async () => {
    await expect(main(["--help"])).resolves.toBe(0);

    expect(stdout).toEqual([`${USAGE}\n`]);
    expect(createBrowserSession).not.toHaveBeenCalled();
  });

  it("exits 64 with usage on stderr and no browser when there is no URL", async () => {
    await expect(main([])).resolves.toBe(64);

    expect(stdout).toEqual([]);
    expect(stderr.join("")).toContain(USAGE);
    expect(createBrowserSession).not.toHaveBeenCalled();
  });

  it.each([
    {
      argv: ["https://shop.example", "--test", "checkout"],
      message: `Unknown test: "checkout". ${VALID_TESTS}\n`,
    },
    // Node's own text for a missing option value.
    { argv: ["https://shop.example", "--test"], message: "--test" },
  ])(
    "exits 64 for $argv with usage, before any Storefront API request",
    async ({ argv, message }) => {
      await expect(main(argv)).resolves.toBe(64);

      expect(stdout).toEqual([]);
      expect(stderr.join("")).toContain(message);
      expect(stderr.join("")).toContain(`\n\n${USAGE}\n`);
      expect(discoverContext).not.toHaveBeenCalled();
      expect(pinVariant).not.toHaveBeenCalled();
      expect(pinNonDefaultVariant).not.toHaveBeenCalled();
      expect(createBrowserSession).not.toHaveBeenCalled();
    },
  );

  it("exits 64 for a non-root URL before any Storefront API request or browser", async () => {
    await expect(main(["https://shop.example/en-ca"])).resolves.toBe(64);

    expect(stdout).toEqual([]);
    expect(stderr.join("")).toContain("URL must be the storefront root URL");
    expect(discoverContext).not.toHaveBeenCalled();
    expect(pinVariant).not.toHaveBeenCalled();
    expect(createBrowserSession).not.toHaveBeenCalled();
  });

  it("reports a missing SHOPIFY_PROXY_KEY with the test name for choose-a-variant", async () => {
    vi.stubEnv("SHOPIFY_PROXY_KEY", undefined);

    await expect(
      main(["https://shop.example", "--test", "choose-a-variant", "--json"]),
    ).resolves.toBe(2);

    expect(stdout).toEqual([
      `${JSON.stringify({ test: "choose-a-variant", status: "indeterminate", reason: "SHOPIFY_PROXY_KEY is not set." })}\n`,
    ]);
    expect(pinNonDefaultVariant).not.toHaveBeenCalled();
  });

  it("reports a missing SHOPIFY_PROXY_KEY before the browser starts", async () => {
    vi.stubEnv("SHOPIFY_PROXY_KEY", undefined);

    await expect(main(["https://shop.example", "--test", "add-to-cart", "--json"])).resolves.toBe(
      2,
    );

    expect(stdout).toEqual([
      `${JSON.stringify({ test: "add-to-cart", status: "indeterminate", reason: "SHOPIFY_PROXY_KEY is not set." })}\n`,
    ]);
    expect(discoverContext).not.toHaveBeenCalled();
    expect(createBrowserSession).not.toHaveBeenCalled();
  });

  it("stops on SIGINT during the Storefront API step and starts no browser", async () => {
    const { promise: requesting, resolve: requestStarted } = Promise.withResolvers<void>();
    let requestSignal: AbortSignal | undefined;
    vi.mocked(discoverContext).mockImplementation(async (_url, signal) => {
      requestSignal = signal;
      requestStarted();
      return new Promise(() => undefined);
    });

    const run = main(["https://shop.example", "--test", "add-to-cart", "--json"]);
    await requesting;
    process.emit("SIGINT", "SIGINT");

    await expect(run).resolves.toBe(2);
    expect(results()).toEqual([
      { test: "add-to-cart", status: "indeterminate", reason: "Interrupted by SIGINT." },
    ]);
    // The request in flight receives the interrupt.
    expect(requestSignal?.aborted).toBe(true);
    expect(pinVariant).not.toHaveBeenCalled();
    expect(createBrowserSession).not.toHaveBeenCalled();
  });

  it.each<NodeJS.Signals>(["SIGINT", "SIGTERM", "SIGHUP"])(
    "stops on %s during the agent run, detaches, closes, and reports indeterminate",
    async (signal) => {
      const { promise: running, resolve: runStarted } = Promise.withResolvers<void>();
      const { session, agent } = fakeAgentRun();
      // A run that only ends through its signal, like the real agent module.
      agent.run.mockImplementation(async ({ interrupt }) => {
        runStarted();
        return new Promise((_resolve, reject) => {
          interrupt.addEventListener("abort", () => reject(interrupt.reason));
        });
      });
      const listenersBefore = process.listenerCount(signal);

      const run = main(["https://shop.example", "--test", "add-to-cart", "--json"]);
      await running;
      process.emit(signal, signal);

      await expect(run).resolves.toBe(2);
      expect(results()).toEqual([
        {
          test: "add-to-cart",
          status: "indeterminate",
          reason: `Interrupted by ${signal}.`,
          context: CONTEXT,
          pinned: PINNED,
        },
      ]);
      expect(agent.detach).toHaveBeenCalled();
      expect(session.close).toHaveBeenCalledOnce();
      expect(process.listenerCount(signal)).toBe(listenersBefore);
    },
  );

  it("passes the interrupt signal to browser startup and reports a cancelled start", async () => {
    // A startup that ends only when its signal aborts, like the real session.
    vi.mocked(createBrowserSession).mockImplementation(
      async (_executablePath, options) =>
        new Promise((_resolve, reject) => {
          const signal = options?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const listenersBefore = process.listenerCount("SIGTERM");

    const run = main(["https://shop.example", "--test", "add-to-cart", "--json"]);
    await vi.waitFor(() => expect(createBrowserSession).toHaveBeenCalledOnce());
    const options = vi.mocked(createBrowserSession).mock.calls[0]?.[1];
    expect(options?.signal?.aborted).toBe(false);
    process.emit("SIGTERM", "SIGTERM");

    await expect(run).resolves.toBe(2);
    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "indeterminate",
        reason: "Interrupted by SIGTERM.",
        context: CONTEXT,
        pinned: PINNED,
      },
    ]);
    expect(process.listenerCount("SIGTERM")).toBe(listenersBefore);
  });
});

describe("main with every test", () => {
  const SUITE = ["https://shop.example", "--json"];
  /** The pass reason and agent field of each test with the fake pin and agent. */
  const PASS_FIELDS: Record<string, { reason: string; agent: AgentOutcome }> = {
    "add-to-cart": { reason: PASS_REASON, agent: STOPPED },
    "choose-a-variant": { reason: PASS_REASON, agent: STOPPED },
    "change-quantity-and-remove": { reason: LINE_PASS_REASON, agent: STOPPED_AFTER_CHANGES },
    "browse-from-collection": { reason: BROWSE_PASS_REASON, agent: STOPPED_AT_PRODUCT },
    "hand-off-to-checkout": { reason: CHECKOUT_PASS_REASON, agent: STOPPED_AT_CHECKOUT },
    "filter-collection": { reason: FILTER_PASS_REASON, agent: STOPPED_AT_UPDATE },
    "search-for-product": { reason: SEARCH_PASS_REASON, agent: STOPPED_AT_PRODUCT },
  };
  /** The pass line of `test` with the fake pin and agent. */
  const passLine = (test: string, pinned: PinnedVariant | PinnedCollectionProduct = PINNED) => ({
    test,
    status: "pass",
    reason: PASS_FIELDS[test]?.reason,
    context: CONTEXT,
    pinned:
      test === "browse-from-collection"
        ? BROWSE_PINNED
        : test === "filter-collection"
          ? FILTER_PINNED
          : test === "search-for-product"
            ? SEARCH_PINNED
            : pinned,
    agent: PASS_FIELDS[test]?.agent,
  });

  it("runs every test in list order, each with its own pin and browser session, and reads the context once", async () => {
    // Each run adds its own pinned variant, as the page of that pin would.
    const { session, agent } = fakeAgentRun({
      scripts: [
        addAndSettle(PINNED.variantId),
        addAndSettle(OTHER_PINNED.variantId),
        cartChanges([2, 1, 0], THIRD_PINNED.variantId),
        browseViews(),
        addThenNavigate(undefined, PINNED.variantId),
        filterUpdate(),
        searchViews(),
      ],
    });
    const listenersBefore = process.listenerCount("SIGINT");
    const listenersInRun: number[] = [];
    let printedBeforeSecondPin: unknown[] = [];
    let printedBeforeThirdPin: unknown[] = [];
    let printedBeforeFourthPin: unknown[] = [];
    let printedBeforeFifthPin: unknown[] = [];
    let printedBeforeSixthPin: unknown[] = [];
    let printedBeforeSeventhPin: unknown[] = [];
    // add-to-cart and hand-off-to-checkout both pin with `pinVariant`.
    vi.mocked(pinVariant).mockImplementation(async () => {
      calls.push("pin");
      listenersInRun.push(process.listenerCount("SIGINT"));
      if (vi.mocked(pinVariant).mock.calls.length === 2) printedBeforeFifthPin = results();
      return { status: "pinned", pinned: PINNED };
    });
    vi.mocked(pinNonDefaultVariant).mockImplementation(async () => {
      calls.push("pin non-default");
      listenersInRun.push(process.listenerCount("SIGINT"));
      printedBeforeSecondPin = results();
      return { status: "pinned", pinned: OTHER_PINNED };
    });
    vi.mocked(pinVariantWithTwoUnits).mockImplementation(async () => {
      calls.push("pin two units");
      listenersInRun.push(process.listenerCount("SIGINT"));
      printedBeforeThirdPin = results();
      return { status: "pinned", pinned: THIRD_PINNED };
    });
    vi.mocked(pinCollectionProduct).mockImplementation(async () => {
      calls.push("pin collection product");
      listenersInRun.push(process.listenerCount("SIGINT"));
      printedBeforeFourthPin = results();
      return { status: "pinned", pinned: BROWSE_PINNED };
    });
    vi.mocked(pinCollectionFilter).mockImplementation(async () => {
      calls.push("pin collection filter");
      listenersInRun.push(process.listenerCount("SIGINT"));
      printedBeforeSixthPin = results();
      return { status: "pinned", pinned: FILTER_PINNED };
    });
    vi.mocked(pinSearchProduct).mockImplementation(async () => {
      calls.push("pin search product");
      listenersInRun.push(process.listenerCount("SIGINT"));
      printedBeforeSeventhPin = results();
      return { status: "pinned", pinned: SEARCH_PINNED };
    });

    await expect(main(SUITE)).resolves.toBe(0);

    // Each test uses its own pin end to end: the result line, the product page, and the task.
    expect(results()).toEqual([
      passLine("add-to-cart"),
      passLine("choose-a-variant", OTHER_PINNED),
      passLine("change-quantity-and-remove", THIRD_PINNED),
      passLine("browse-from-collection"),
      passLine("hand-off-to-checkout"),
      passLine("filter-collection"),
      passLine("search-for-product"),
    ]);
    expect(session.page.goto).toHaveBeenCalledTimes(7);
    expect(session.page.goto).toHaveBeenNthCalledWith(
      1,
      "https://shop.example/products/board",
      expect.anything(),
    );
    expect(session.page.goto).toHaveBeenNthCalledWith(
      2,
      "https://shop.example/products/tee",
      expect.anything(),
    );
    expect(session.page.goto).toHaveBeenNthCalledWith(
      3,
      "https://shop.example/products/mug",
      expect.anything(),
    );
    expect(session.page.goto).toHaveBeenNthCalledWith(
      4,
      "https://shop.example/collections/frontpage",
      expect.anything(),
    );
    expect(session.page.goto).toHaveBeenNthCalledWith(
      5,
      "https://shop.example/products/board",
      expect.anything(),
    );
    expect(session.page.goto).toHaveBeenNthCalledWith(
      6,
      "https://shop.example/collections/shoes",
      expect.anything(),
    );
    expect(session.page.goto).toHaveBeenNthCalledWith(
      7,
      "https://shop.example/",
      expect.anything(),
    );
    const [firstTask, secondTask, thirdTask, fourthTask, fifthTask, sixthTask, seventhTask] =
      agent.run.mock.calls.map(([input]) => input.task);
    expect(firstTask).toContain('the product titled "Board"');
    expect(firstTask).not.toContain('the product titled "Tee"');
    expect(firstTask).not.toContain('the product titled "Mug"');
    expect(secondTask).toContain('the product titled "Tee"');
    expect(secondTask).not.toContain('the product titled "Board"');
    expect(secondTask).not.toContain('the product titled "Mug"');
    expect(secondTask).toContain(JSON.stringify(OTHER_PINNED.selectedOptions));
    expect(thirdTask).toContain('the product titled "Mug"');
    expect(thirdTask).not.toContain('the product titled "Board"');
    expect(thirdTask).not.toContain('the product titled "Tee"');
    expect(thirdTask).toContain(JSON.stringify(THIRD_PINNED.selectedOptions));
    expect(fourthTask).toContain('the product titled "Lamp"');
    expect(fourthTask).not.toContain('the product titled "Mug"');
    expect(fifthTask).toContain('the product titled "Board"');
    expect(fifthTask).toContain("go to checkout with the store's Checkout button");
    expect(sixthTask).toContain('Apply the value "Blue" of the filter "Color"');
    expect(sixthTask).not.toContain('the product titled "Lamp"');
    expect(seventhTask).toContain('search for exactly this product title: "Desk Lamp".');
    expect(seventhTask).not.toContain('the product titled "Lamp"');
    expect(stdout.join("")).toMatch(
      /^\{"test":"add-to-cart","status":"pass",.*\n\{"test":"choose-a-variant","status":"pass",.*\n\{"test":"change-quantity-and-remove","status":"pass",.*\n\{"test":"browse-from-collection","status":"pass",.*\n\{"test":"hand-off-to-checkout","status":"pass",.*\n\{"test":"filter-collection","status":"pass",.*\n\{"test":"search-for-product","status":"pass",.*\n$/,
    );
    // Each line is printed when its test ends, before the next test starts.
    expect(printedBeforeSecondPin).toEqual([passLine("add-to-cart")]);
    expect(printedBeforeThirdPin).toEqual([
      passLine("add-to-cart"),
      passLine("choose-a-variant", OTHER_PINNED),
    ]);
    expect(printedBeforeFourthPin).toEqual([
      passLine("add-to-cart"),
      passLine("choose-a-variant", OTHER_PINNED),
      passLine("change-quantity-and-remove", THIRD_PINNED),
    ]);
    expect(printedBeforeFifthPin).toEqual([
      passLine("add-to-cart"),
      passLine("choose-a-variant", OTHER_PINNED),
      passLine("change-quantity-and-remove", THIRD_PINNED),
      passLine("browse-from-collection"),
    ]);
    expect(printedBeforeSixthPin).toEqual([
      passLine("add-to-cart"),
      passLine("choose-a-variant", OTHER_PINNED),
      passLine("change-quantity-and-remove", THIRD_PINNED),
      passLine("browse-from-collection"),
      passLine("hand-off-to-checkout"),
    ]);
    expect(printedBeforeSeventhPin).toEqual([
      passLine("add-to-cart"),
      passLine("choose-a-variant", OTHER_PINNED),
      passLine("change-quantity-and-remove", THIRD_PINNED),
      passLine("browse-from-collection"),
      passLine("hand-off-to-checkout"),
      passLine("filter-collection"),
    ]);
    // One context read. Each test pins with its own function, in its own browser session, and
    // each session is closed before the next test starts.
    expect(
      calls.filter((call) =>
        [
          "context",
          "pin",
          "pin non-default",
          "pin two units",
          "pin collection product",
          "pin collection filter",
          "pin search product",
          "observe",
          "cart read",
          "close",
        ].includes(call),
      ),
    ).toEqual([
      "context",
      "pin",
      "observe",
      "close",
      "pin non-default",
      "observe",
      "close",
      "pin two units",
      "observe",
      "close",
      "pin collection product",
      "observe",
      "close",
      "pin",
      "observe",
      "cart read",
      "close",
      "pin collection filter",
      "observe",
      "close",
      "pin search product",
      "observe",
      "close",
    ]);
    expect(discoverContext).toHaveBeenCalledOnce();
    expect(discoverContext).toHaveBeenCalledWith(
      new URL("https://shop.example"),
      expect.any(AbortSignal),
    );
    // The model of every agent run has the key from SHOPIFY_PROXY_KEY.
    for (const [input] of agent.run.mock.calls) {
      expect(input.model).toEqual(expect.objectContaining({ apiKey: KEY }));
    }
    expect(pinVariant).toHaveBeenCalledTimes(2);
    expect(pinNonDefaultVariant).toHaveBeenCalledOnce();
    expect(pinVariantWithTwoUnits).toHaveBeenCalledOnce();
    expect(pinCollectionProduct).toHaveBeenCalledOnce();
    expect(pinCollectionFilter).toHaveBeenCalledOnce();
    expect(pinSearchProduct).toHaveBeenCalledOnce();
    expect(createBrowserSession).toHaveBeenCalledTimes(7);
    expect(session.close).toHaveBeenCalledTimes(7);
    expect(agent.run).toHaveBeenCalledTimes(7);
    expect(stderr.filter((line) => line.startsWith("Running test "))).toEqual([
      "Running test add-to-cart\n",
      "Running test choose-a-variant\n",
      "Running test change-quantity-and-remove\n",
      "Running test browse-from-collection\n",
      "Running test hand-off-to-checkout\n",
      "Running test filter-collection\n",
      "Running test search-for-product\n",
    ]);
    // The checkout verdict reads the cart of the checkout's token at the storefront origin, with
    // the interrupt.
    expect(readCheckoutCart).toHaveBeenCalledWith(
      new URL("https://shop.example"),
      "secret-cart-token",
      agent.run.mock.calls[4]?.[0].interrupt,
    );
    // One set of interrupt handlers for the whole run: every agent run gets the same interrupt.
    expect(listenersInRun).toEqual([
      listenersBefore + 1,
      listenersBefore + 1,
      listenersBefore + 1,
      listenersBefore + 1,
      listenersBefore + 1,
      listenersBefore + 1,
      listenersBefore + 1,
    ]);
    expect(agent.run.mock.calls[1]?.[0].interrupt).toBe(agent.run.mock.calls[0]?.[0].interrupt);
    expect(agent.run.mock.calls[2]?.[0].interrupt).toBe(agent.run.mock.calls[0]?.[0].interrupt);
    expect(agent.run.mock.calls[3]?.[0].interrupt).toBe(agent.run.mock.calls[0]?.[0].interrupt);
    expect(agent.run.mock.calls[4]?.[0].interrupt).toBe(agent.run.mock.calls[0]?.[0].interrupt);
    expect(agent.run.mock.calls[5]?.[0].interrupt).toBe(agent.run.mock.calls[0]?.[0].interrupt);
    expect(agent.run.mock.calls[6]?.[0].interrupt).toBe(agent.run.mock.calls[0]?.[0].interrupt);
    expect(process.listenerCount("SIGINT")).toBe(listenersBefore);
  });

  it("exits 0 when the first test is skipped and the others pass", async () => {
    const reason = "No eligible variant: the catalog was searched to the end.";
    fakeAgentRun({ scripts: PASS_SCRIPTS.slice(1) });
    vi.mocked(pinVariant).mockResolvedValueOnce({ status: "skipped", reason });

    await expect(main(SUITE)).resolves.toBe(0);

    expect(results()).toEqual([
      { test: "add-to-cart", status: "skipped", reason, context: CONTEXT },
      passLine("choose-a-variant"),
      passLine("change-quantity-and-remove"),
      passLine("browse-from-collection"),
      passLine("hand-off-to-checkout"),
      passLine("filter-collection"),
      passLine("search-for-product"),
    ]);
    expect(createBrowserSession).toHaveBeenCalledTimes(6);
  });

  it("prints one indeterminate line for each test without SHOPIFY_PROXY_KEY, with no request and no browser", async () => {
    vi.stubEnv("SHOPIFY_PROXY_KEY", undefined);

    await expect(main(SUITE)).resolves.toBe(2);

    const reason = "SHOPIFY_PROXY_KEY is not set.";
    expect(stdout).toEqual([
      `${JSON.stringify({ test: "add-to-cart", status: "indeterminate", reason })}\n`,
      `${JSON.stringify({ test: "choose-a-variant", status: "indeterminate", reason })}\n`,
      `${JSON.stringify({ test: "change-quantity-and-remove", status: "indeterminate", reason })}\n`,
      `${JSON.stringify({ test: "browse-from-collection", status: "indeterminate", reason })}\n`,
      `${JSON.stringify({ test: "hand-off-to-checkout", status: "indeterminate", reason })}\n`,
      `${JSON.stringify({ test: "filter-collection", status: "indeterminate", reason })}\n`,
      `${JSON.stringify({ test: "search-for-product", status: "indeterminate", reason })}\n`,
    ]);
    expect(discoverContext).not.toHaveBeenCalled();
    expect(pinVariant).not.toHaveBeenCalled();
    expect(pinNonDefaultVariant).not.toHaveBeenCalled();
    expect(pinVariantWithTwoUnits).not.toHaveBeenCalled();
    expect(pinCollectionProduct).not.toHaveBeenCalled();
    expect(pinCollectionFilter).not.toHaveBeenCalled();
    expect(pinSearchProduct).not.toHaveBeenCalled();
    expect(createBrowserSession).not.toHaveBeenCalled();
  });

  it("reads the context again for the second test when the first read failed", async () => {
    fakeAgentRun({ scripts: PASS_SCRIPTS.slice(1) });
    vi.mocked(discoverContext).mockRejectedValueOnce(new Error("GraphQL errors: Down"));

    await expect(main(SUITE)).resolves.toBe(2);

    expect(results()).toEqual([
      {
        test: "add-to-cart",
        status: "indeterminate",
        reason: "Storefront API localization failed: GraphQL errors: Down",
      },
      passLine("choose-a-variant"),
      passLine("change-quantity-and-remove"),
      passLine("browse-from-collection"),
      passLine("hand-off-to-checkout"),
      passLine("filter-collection"),
      passLine("search-for-product"),
    ]);
    // The second read succeeded: the later tests use it.
    expect(discoverContext).toHaveBeenCalledTimes(2);
    // Only hand-off-to-checkout pins with it.
    expect(pinVariant).toHaveBeenCalledOnce();
    expect(createBrowserSession).toHaveBeenCalledTimes(6);
  });

  it("exits 2 when SIGINT after the first verdict stops the run before the second test", async () => {
    const { session } = fakeAgentRun({ scripts: PASS_SCRIPTS });
    // After the pass verdict, during the browser cleanup of the first test.
    session.close.mockImplementationOnce(async () => {
      calls.push("close");
      process.emit("SIGINT", "SIGINT");
    });

    await expect(main(SUITE)).resolves.toBe(2);

    expect(results()).toEqual([passLine("add-to-cart")]);
    expect(stderr).not.toContain("Running test choose-a-variant\n");
    expect(pinNonDefaultVariant).not.toHaveBeenCalled();
    expect(createBrowserSession).toHaveBeenCalledOnce();
  });

  it("keeps the verdict and exit 0 of the only test when SIGINT comes during its cleanup", async () => {
    const { session } = fakeAgentRun({ scripts: [addAndSettle()] });
    session.close.mockImplementationOnce(async () => {
      calls.push("close");
      process.emit("SIGINT", "SIGINT");
    });

    await expect(main(["https://shop.example", "--test", "add-to-cart", "--json"])).resolves.toBe(
      0,
    );

    expect(results()).toEqual([passLine("add-to-cart")]);
    expect(stderr).toContain("Received SIGINT. Stopping the run.\n");
  });

  it("exits 1 on SIGINT in a test after an earlier test failed", async () => {
    const { running, script } = untilInterrupted();
    fakeAgentRun({ scripts: [addAndReject(), script] });

    const run = main(SUITE);
    await running;
    process.emit("SIGINT", "SIGINT");

    await expect(run).resolves.toBe(1);
    expect(results()).toEqual([
      { ...passLine("add-to-cart"), status: "fail", reason: "An add event promise was rejected." },
      { test: "choose-a-variant", ...INTERRUPTED },
    ]);
    expect(pinVariantWithTwoUnits).not.toHaveBeenCalled();
  });
});

describe("main without --json", () => {
  const URL_ONLY = ["https://shop.example"];

  it("prints only the table line of each test, and no progress lines", async () => {
    fakeAgentRun({ scripts: [addAndReject(), ...PASS_SCRIPTS.slice(1)] });

    await expect(main(URL_ONLY)).resolves.toBe(1);

    expect(stdout).toEqual([
      "  fail           add-to-cart                  An add event promise was rejected.\n",
      "  pass           choose-a-variant\n",
      "  pass           change-quantity-and-remove\n",
      "  pass           browse-from-collection\n",
      "  pass           hand-off-to-checkout\n",
      "  pass           filter-collection\n",
      "  pass           search-for-product\n",
    ]);
    expect(stderr).toEqual([]);
    // The same run as with --json.
    expect(createBrowserSession).toHaveBeenCalledTimes(7);
    expect(discoverContext).toHaveBeenCalledOnce();
  });

  it("prints the skipped and indeterminate reasons in the table", async () => {
    // add-to-cart and hand-off-to-checkout.
    vi.mocked(pinVariant).mockResolvedValue({ status: "skipped", reason: "No eligible variant." });
    vi.mocked(pinNonDefaultVariant).mockRejectedValue(new Error("GraphQL errors:\t  Down"));
    vi.mocked(pinVariantWithTwoUnits).mockResolvedValue({
      status: "skipped",
      reason: "No variant could be added to a cart with 2 units.",
    });
    vi.mocked(pinCollectionProduct).mockResolvedValue({
      status: "skipped",
      reason: "No collection has a product that is available for sale.",
    });
    vi.mocked(pinCollectionFilter).mockResolvedValue({
      status: "skipped",
      reason: "No collection has a LIST filter value.",
    });
    vi.mocked(pinSearchProduct).mockResolvedValue({
      status: "skipped",
      reason: "No product available for sale is found by a search for its title.",
    });

    await expect(main(URL_ONLY)).resolves.toBe(2);

    expect(stdout).toEqual([
      "  skipped        add-to-cart                  No eligible variant.\n",
      "  indeterminate  choose-a-variant             Storefront API catalog pin failed: GraphQL errors: Down\n",
      "  skipped        change-quantity-and-remove   No variant could be added to a cart with 2 units.\n",
      "  skipped        browse-from-collection       No collection has a product that is available for sale.\n",
      "  skipped        hand-off-to-checkout         No eligible variant.\n",
      "  skipped        filter-collection            No collection has a LIST filter value.\n",
      "  skipped        search-for-product           No product available for sale is found by a search for its title.\n",
    ]);
    expect(stderr).toEqual([]);
  });

  it("prints one table line for each test without SHOPIFY_PROXY_KEY", async () => {
    vi.stubEnv("SHOPIFY_PROXY_KEY", undefined);

    await expect(main(URL_ONLY)).resolves.toBe(2);

    expect(stdout).toEqual([
      "  indeterminate  add-to-cart                  SHOPIFY_PROXY_KEY is not set.\n",
      "  indeterminate  choose-a-variant             SHOPIFY_PROXY_KEY is not set.\n",
      "  indeterminate  change-quantity-and-remove   SHOPIFY_PROXY_KEY is not set.\n",
      "  indeterminate  browse-from-collection       SHOPIFY_PROXY_KEY is not set.\n",
      "  indeterminate  hand-off-to-checkout         SHOPIFY_PROXY_KEY is not set.\n",
      "  indeterminate  filter-collection            SHOPIFY_PROXY_KEY is not set.\n",
      "  indeterminate  search-for-product           SHOPIFY_PROXY_KEY is not set.\n",
    ]);
    expect(stderr).toEqual([]);
  });

  it("still writes the interrupt line on stderr", async () => {
    const { running, script } = untilInterrupted();
    fakeAgentRun({ scripts: [script] });

    const run = main(URL_ONLY);
    await running;
    process.emit("SIGINT", "SIGINT");

    await expect(run).resolves.toBe(2);
    expect(stdout).toEqual([
      "  indeterminate  add-to-cart                  Interrupted by SIGINT.\n",
    ]);
    expect(stderr).toEqual(["Received SIGINT. Stopping the run.\n"]);
  });

  it("still writes a cleanup failure on stderr", async () => {
    const { session } = fakeAgentRun({ scripts: [addAndSettle()] });
    session.close.mockRejectedValue(new Error("profile is busy"));

    await expect(main([...URL_ONLY, "--test", "add-to-cart"])).resolves.toBe(0);

    expect(stdout).toEqual(["  pass           add-to-cart\n"]);
    expect(stderr).toEqual(["Cleanup failed: profile is busy\n"]);
  });
});

describe("main on an interactive terminal", () => {
  const URL_ONLY = ["https://shop.example"];

  beforeEach(() => {
    setTty({ stdout: true, stderr: true, columns: 80 });
    vi.stubEnv("CI", "");
    // Only the spinner timer. The run's other timers stay real.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows a spinner line on stderr while each test runs, and replaces it with the result line", async () => {
    const { promise: firstRunning, resolve: firstStarted } = Promise.withResolvers<void>();
    const { promise: release, resolve: releaseFirst } = Promise.withResolvers<void>();
    const first: Script = async () => {
      firstStarted();
      await release;
      recordAdd();
      recordOutcome("settled");
    };
    fakeAgentRun({ scripts: [first, ...PASS_SCRIPTS.slice(1)] });

    const run = main(URL_ONLY);
    await firstRunning;
    expect(writes).toEqual([["stderr", "  ⠋ running      add-to-cart"]]);
    vi.advanceTimersByTime(SPINNER_INTERVAL_MS * 2);
    releaseFirst();

    await expect(run).resolves.toBe(0);
    expect(writes).toEqual([
      ["stderr", runningLine("add-to-cart")],
      ["stderr", `${eraseLine("add-to-cart")}${runningLine("add-to-cart", "⠙")}`],
      ["stderr", `${eraseLine("add-to-cart")}${runningLine("add-to-cart", "⠹")}`],
      ["stderr", eraseLine("add-to-cart")],
      ["stdout", "  pass           add-to-cart\n"],
      ["stderr", runningLine("choose-a-variant")],
      ["stderr", eraseLine("choose-a-variant")],
      ["stdout", "  pass           choose-a-variant\n"],
      ["stderr", runningLine("change-quantity-and-remove")],
      ["stderr", eraseLine("change-quantity-and-remove")],
      ["stdout", "  pass           change-quantity-and-remove\n"],
      ["stderr", runningLine("browse-from-collection")],
      ["stderr", eraseLine("browse-from-collection")],
      ["stdout", "  pass           browse-from-collection\n"],
      ["stderr", runningLine("hand-off-to-checkout")],
      ["stderr", eraseLine("hand-off-to-checkout")],
      ["stdout", "  pass           hand-off-to-checkout\n"],
      ["stderr", runningLine("filter-collection")],
      ["stderr", eraseLine("filter-collection")],
      ["stdout", "  pass           filter-collection\n"],
      ["stderr", runningLine("search-for-product")],
      ["stderr", eraseLine("search-for-product")],
      ["stdout", "  pass           search-for-product\n"],
    ]);
    // The test name is in the same column as in the result line.
    expect(runningLine("add-to-cart").indexOf("add-to-cart")).toBe(
      "  pass           add-to-cart".indexOf("add-to-cart"),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cuts the spinner line to fit a 20-column terminal and its resize, and prints full result lines", async () => {
    setTty({ stdout: true, stderr: true, columns: 20 });
    const { promise: firstRunning, resolve: firstStarted } = Promise.withResolvers<void>();
    const { promise: release, resolve: releaseFirst } = Promise.withResolvers<void>();
    const first: Script = async () => {
      firstStarted();
      await release;
      recordAdd();
      recordOutcome("failed");
    };
    fakeAgentRun({ scripts: [first, ...PASS_SCRIPTS.slice(1)] });

    const run = main(URL_ONLY);
    await firstRunning;
    // The terminal gets narrower after the first frame.
    setTty({ stdout: true, stderr: true, columns: 12 });
    vi.advanceTimersByTime(SPINNER_INTERVAL_MS);
    setTty({ stdout: true, stderr: true, columns: 20 });
    releaseFirst();

    await expect(run).resolves.toBe(1);
    expect(writes).toEqual([
      ["stderr", "  ⠋ running      ad"],
      ["stderr", `\r${" ".repeat(11)}\r  ⠙ running`],
      ["stderr", `\r${" ".repeat(11)}\r`],
      [
        "stdout",
        "  fail           add-to-cart                  An add event promise was rejected.\n",
      ],
      ["stderr", "  ⠋ running      ch"],
      ["stderr", `\r${" ".repeat(19)}\r`],
      ["stdout", "  pass           choose-a-variant\n"],
      ["stderr", "  ⠋ running      ch"],
      ["stderr", `\r${" ".repeat(19)}\r`],
      ["stdout", "  pass           change-quantity-and-remove\n"],
      ["stderr", "  ⠋ running      br"],
      ["stderr", `\r${" ".repeat(19)}\r`],
      ["stdout", "  pass           browse-from-collection\n"],
      ["stderr", "  ⠋ running      ha"],
      ["stderr", `\r${" ".repeat(19)}\r`],
      ["stdout", "  pass           hand-off-to-checkout\n"],
      ["stderr", "  ⠋ running      fi"],
      ["stderr", `\r${" ".repeat(19)}\r`],
      ["stdout", "  pass           filter-collection\n"],
      ["stderr", "  ⠋ running      se"],
      ["stderr", `\r${" ".repeat(19)}\r`],
      ["stdout", "  pass           search-for-product\n"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("erases the spinner line before the interrupt line and the result line, and runs no later test", async () => {
    const { running: agentRunning, script } = untilInterrupted();
    fakeAgentRun({ scripts: [script] });
    const listenersBefore = process.listenerCount("SIGINT");

    const run = main(URL_ONLY);
    await agentRunning;
    process.emit("SIGINT", "SIGINT");
    // The next frame draws the line again below the interrupt line, while the cleanup runs.
    vi.advanceTimersByTime(SPINNER_INTERVAL_MS);

    await expect(run).resolves.toBe(2);
    expect(writes).toEqual([
      ["stderr", runningLine("add-to-cart")],
      ["stderr", eraseLine("add-to-cart")],
      ["stderr", "Received SIGINT. Stopping the run.\n"],
      ["stderr", runningLine("add-to-cart", "⠙")],
      ["stderr", eraseLine("add-to-cart")],
      ["stdout", "  indeterminate  add-to-cart                  Interrupted by SIGINT.\n"],
    ]);
    expect(pinNonDefaultVariant).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(listenersBefore);
  });

  it("erases the spinner line before a cleanup failure", async () => {
    const { session } = fakeAgentRun({ scripts: [addAndSettle()] });
    session.close.mockRejectedValue(new Error("profile is busy"));

    await expect(main([...URL_ONLY, "--test", "add-to-cart"])).resolves.toBe(0);

    expect(writes).toEqual([
      ["stderr", runningLine("add-to-cart")],
      ["stderr", eraseLine("add-to-cart")],
      ["stderr", "Cleanup failed: profile is busy\n"],
      ["stdout", "  pass           add-to-cart\n"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the spinner and erases its line when a test throws", async () => {
    vi.mocked(createBrowserSession).mockImplementation(() => {
      throw new Error("Unexpected error.");
    });
    const listenersBefore = process.listenerCount("SIGINT");

    await expect(main(URL_ONLY)).rejects.toThrow("Unexpected error.");

    expect(writes).toEqual([
      ["stderr", runningLine("add-to-cart")],
      ["stderr", eraseLine("add-to-cart")],
    ]);
    expect(vi.getTimerCount()).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(listenersBefore);
  });

  it.each([
    { when: "stdout is redirected", tty: { stdout: false, stderr: true }, ci: "", argv: [] },
    { when: "stderr is redirected", tty: { stdout: true, stderr: false }, ci: "", argv: [] },
    { when: "CI is set", tty: { stdout: true, stderr: true }, ci: "true", argv: [] },
    { when: "--json is set", tty: { stdout: true, stderr: true }, ci: "", argv: ["--json"] },
  ])("shows no spinner when $when", async ({ tty, ci, argv }) => {
    fakeAgentRun({ scripts: PASS_SCRIPTS });
    setTty(tty);
    vi.stubEnv("CI", ci);

    await expect(main([...URL_ONLY, ...argv])).resolves.toBe(0);

    expect(stderr.join("")).not.toMatch(/\r| running /);
    expect(stdout).toHaveLength(7);
    expect(vi.getTimerCount()).toBe(0);
    if (argv.length === 0) {
      expect(stdout).toEqual([
        "  pass           add-to-cart\n",
        "  pass           choose-a-variant\n",
        "  pass           change-quantity-and-remove\n",
        "  pass           browse-from-collection\n",
        "  pass           hand-off-to-checkout\n",
        "  pass           filter-collection\n",
        "  pass           search-for-product\n",
      ]);
      expect(stderr).toEqual([]);
    }
  });
});

/** The spinner line of `test` with `frame`. */
function runningLine(test: string, frame = "⠋"): string {
  return `  ${frame} running      ${test}`;
}

/** Erases the spinner line of `test`. */
function eraseLine(test: string): string {
  return `\r${" ".repeat(runningLine(test).length)}\r`;
}

/** The own stubbed properties of each stream before the test, to restore after it. */
const streamPropsBefore = new Map<
  [NodeJS.WriteStream, "isTTY" | "columns"],
  PropertyDescriptor | undefined
>();

function stubStream(stream: NodeJS.WriteStream, key: "isTTY" | "columns", value: unknown): void {
  const saved = [...streamPropsBefore.keys()].some(([s, k]) => s === stream && k === key);
  if (!saved) streamPropsBefore.set([stream, key], Object.getOwnPropertyDescriptor(stream, key));
  Object.defineProperty(stream, key, { value, configurable: true, writable: true });
}

/** Makes stdout and stderr look like an interactive terminal or not, with the stderr width. */
function setTty(tty: { stdout: boolean; stderr: boolean; columns?: number }): void {
  stubStream(process.stdout, "isTTY", tty.stdout);
  stubStream(process.stderr, "isTTY", tty.stderr);
  if (tty.columns !== undefined) stubStream(process.stderr, "columns", tty.columns);
}

function restoreTty(): void {
  for (const [[stream, key], descriptor] of streamPropsBefore) {
    if (descriptor === undefined) Reflect.deleteProperty(stream, key);
    else Object.defineProperty(stream, key, descriptor);
  }
  streamPropsBefore.clear();
}

/** The result fields of a test that SIGINT stopped during the agent run. */
const INTERRUPTED = {
  status: "indeterminate",
  reason: "Interrupted by SIGINT.",
  context: CONTEXT,
  pinned: PINNED,
};

/**
 * A script that ends only through its interrupt, like the real agent module, and a promise that
 * resolves when it starts.
 */
function untilInterrupted(): { script: Script; running: Promise<void> } {
  const { promise: running, resolve: runStarted } = Promise.withResolvers<void>();
  const script: Script = async ({ interrupt }) => {
    runStarted();
    await new Promise<never>((_resolve, reject) => {
      interrupt.addEventListener("abort", () => reject(interrupt.reason));
    });
  };
  return { script, running };
}

function results(): unknown[] {
  return stdout
    .join("")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}
