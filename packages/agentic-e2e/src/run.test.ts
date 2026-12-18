import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelConfig } from "./agent/model-config.ts";
import { attachStagehand, type AgentOutcome, type AgentStep } from "./agent/stagehand-agent.ts";
import { createBrowserSession } from "./browser/session.ts";
import type { TestCapture } from "./report/capture.ts";
import { runTest, type TestDefinition } from "./run.ts";
import type {
  PinnedCollectionFilter,
  PinnedCollectionProduct,
  PinnedSearchProduct,
  PinnedVariant,
} from "./shopify/catalog.ts";
import { fakeFetch, type FakeResponse } from "./shopify/fake-fetch.ts";
import { observeStandardEvents } from "./shopify/standard-events.ts";
import type { StorefrontContext } from "./shopify/storefront.ts";
import {
  debriefResponse,
  sentDebriefBody,
  STEP_LIMIT,
  TEXT_ONLY_DEBRIEF,
} from "./test-fixtures/debrief-response.ts";
import {
  addAndReject,
  addAndSettle,
  addOnly,
  addThenNavigate,
  calls,
  cartChanges,
  CHECKOUT_URL,
  collectionUpdateOnly,
  currentLog,
  fakeAgentRun,
  finishStep,
  inOrder,
  navigate,
  newLog,
  nothing,
  recordAdd,
  recordCollectionUpdateOutcome,
  recordOutcome,
  recordSearch,
  recordSearchOutcome,
  recordView,
  REPORT_STEP,
  resetFakeAgentRun,
  searchAndOpen,
  screenshotBytes,
  views,
  waits,
  type Script,
  type View,
} from "./test-fixtures/fake-agent-run.ts";
import { testDefinition } from "./tests.ts";

vi.mock("./browser/session.ts", () => ({ createBrowserSession: vi.fn() }));
vi.mock("./agent/stagehand-agent.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent/stagehand-agent.ts")>()),
  attachStagehand: vi.fn(),
}));
vi.mock("./shopify/standard-events.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shopify/standard-events.ts")>()),
  observeStandardEvents: vi.fn(),
}));

const KEY = "sk-secret-proxy-key-123";
const MODEL: ModelConfig = {
  modelName: "anthropic/claude-haiku-5-5",
  apiKey: KEY,
  baseURL: "https://proxy.example/v1",
  headers: {},
};
const STOREFRONT_URL = new URL("https://shop.example/?x=1#top");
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
const PASS_REASON =
  "One add event held exactly 1 unit of the pinned variant and resolved with a cart, without cart user errors or stock or availability warnings.";
const NO_ADD = "No add Standard Event was recorded by the time Stagehand was disconnected.";
const CLAIMED_ADD =
  "The agent reports that it added the item, but no shopify:cart:lines-update event was dispatched.";
/** The `agent` field of a run that the first add event stopped. */
const STOPPED: AgentOutcome = {
  completed: false,
  reason: "Stopped by the command after the add event.",
};

/** The pin of the fake test definition. */
type FakePin = { handle: string };
const FAKE_PINNED: FakePin = { handle: "thing" };

let progress: string[];
let warnings: string[];
/** Reads the active context. */
let readContext: () => Promise<StorefrontContext>;

beforeEach(() => {
  resetFakeAgentRun();
  progress = [];
  warnings = [];
  // Only the debrief uses `fetch`, except where a test stubs it. No test reaches the network.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("No network in unit tests."))),
  );
  readContext = vi.fn(async () => {
    calls.push("context");
    return CONTEXT;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(createBrowserSession).mockReset();
  vi.mocked(attachStagehand).mockReset();
  vi.mocked(observeStandardEvents).mockReset();
});

/** A pin function that pins `pinned`. */
function pinOf<P>(pinned: P) {
  return vi.fn(async () => {
    calls.push("pin");
    return { status: "pinned" as const, pinned };
  });
}

/** A test definition that is not a cart or browse test. Its stop rule is the first event. */
function fakeDefinition(overrides: Partial<TestDefinition<FakePin>> = {}): TestDefinition<FakePin> {
  return {
    help: "A fake test.",
    pin: pinOf(FAKE_PINNED),
    pinnedLine: (pinned) => `Pinned ${pinned.handle}`,
    startUrl: (storefrontUrl, pinned) => new URL(`/things/${pinned.handle}`, storefrontUrl.origin),
    task: ({ pinned }) => `Open ${pinned.handle}.`,
    stopReason: "Stopped by the fake stop rule.",
    stopWhen: (events, agentStart) => events.some((event) => event.order >= agentStart),
    verify: async () => ({ status: "pass", reason: "Fake pass." }),
    ...overrides,
  };
}

/** `add-to-cart` with a pin of `PINNED`. */
function addToCart(pin = pinOf(PINNED)): TestDefinition<PinnedVariant> {
  return { ...testDefinition("add-to-cart"), pin };
}

/** Runs `definition` as the test `test`, with the debrief unless `debrief` is false. */
async function run<P>(
  definition: TestDefinition<P>,
  {
    test = "add-to-cart",
    interrupt = new AbortController().signal,
    debrief = true,
    failingProgress,
    capture,
    stepLog,
  }: {
    test?: string;
    interrupt?: AbortSignal;
    debrief?: boolean;
    capture?: TestCapture;
    stepLog?: AgentStep[];
    /** A progress line that throws. */
    failingProgress?: string;
  } = {},
) {
  return runTest(
    STOREFRONT_URL,
    test,
    definition,
    MODEL,
    readContext,
    interrupt,
    (line) => {
      progress.push(line);
      if (line === failingProgress) throw new Error(`Progress failed: ${line}`);
    },
    (line) => warnings.push(line),
    debrief,
    capture,
    stepLog,
  );
}

describe("runTest", () => {
  it("stops the agent at the first add event, then detaches, waits for the outcome, and passes", async () => {
    const { session, agent } = fakeAgentRun({
      scripts: [addOnly()],
      onWait: () => recordOutcome("settled"),
    });
    const pin = pinOf(PINNED);
    const interrupt = new AbortController().signal;

    const result = await run(addToCart(pin), { interrupt });

    expect(result).toEqual({
      status: "pass",
      reason: PASS_REASON,
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED,
      friction: [],
    });
    expect(calls).toEqual([
      "context",
      "pin",
      "observe",
      "attach",
      "goto",
      "ready",
      "run",
      "add",
      "stop",
      "detach",
      "wait",
      "settled",
      "detach",
      "close",
    ]);
    expect(pin).toHaveBeenCalledWith(STOREFRONT_URL, CONTEXT, interrupt);
    expect(observeStandardEvents).toHaveBeenCalledWith(session.page);
    expect(session.page.goto).toHaveBeenCalledWith(
      "https://shop.example/products/board",
      expect.anything(),
    );
    expect(attachStagehand).toHaveBeenCalledWith("ws://browser");
    expect(agent.run).toHaveBeenCalledWith({
      page: session.page,
      task: expect.stringContaining("Add exactly 1 unit of that variant to the cart."),
      model: MODEL,
      interrupt,
      stop: expect.any(AbortSignal),
      stopReason: "Stopped by the command after the add event.",
    });
    // The task names the run's market from the Storefront API context.
    expect(agent.run).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.stringContaining(
          'Shop in the "Canada" store (language "Français", prices in "CAD")',
        ),
      }),
    );
    // The stop signal is not the interrupt.
    const { stop } = agent.run.mock.calls[0]?.[0] ?? {};
    expect(stop?.aborted).toBe(true);
    expect(interrupt.aborted).toBe(false);
    // The wait has the 5000 ms limit and ends on the interrupt.
    expect(waits).toEqual([{ ms: 5_000, signal: interrupt }]);
    expect(JSON.stringify(result) + progress.join("") + warnings.join("")).not.toContain(KEY);
  });

  it("fails when the add promise was rejected", async () => {
    fakeAgentRun({ scripts: [addAndReject()] });

    await expect(run(addToCart())).resolves.toEqual({
      status: "fail",
      reason: "An add event promise was rejected.",
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED,
      friction: [],
    });
  });

  it("fails when the agent confirms completion but no add event was dispatched", async () => {
    const { agent } = fakeAgentRun({ scripts: [nothing] });

    await expect(run(addToCart())).resolves.toEqual({
      status: "fail",
      reason: CLAIMED_ADD,
      context: CONTEXT,
      pinned: PINNED,
      agent: { completed: true, summary: "Added." },
    });
    expect(agent.detach).toHaveBeenCalled();
  });

  it("is indeterminate with the agent's final message when the agent ends with no add event and no completion", async () => {
    const outcome: AgentOutcome = {
      completed: false,
      reason: "The agent reached the 20-step limit.",
      message: "I could not find the Add to cart button.",
    };
    const { agent } = fakeAgentRun({ outcome, scripts: [nothing] });

    await expect(run(addToCart())).resolves.toEqual({
      status: "indeterminate",
      reason: NO_ADD,
      context: CONTEXT,
      pinned: PINNED,
      agent: {
        completed: false,
        reason: "The agent reached the 20-step limit.",
        message: "I could not find the Add to cart button.",
      },
    });
    expect(agent.detach).toHaveBeenCalled();
  });

  it("evaluates an add that reaches Node after the agent ended by itself, before the detach", async () => {
    const { agent } = fakeAgentRun({ scripts: [nothing] });
    // `run` already returned. The add input and its rejected outcome arrive during the detach.
    agent.detach.mockImplementationOnce(async () => {
      calls.push("detach");
      recordAdd();
      recordOutcome("failed");
    });

    await expect(run(addToCart())).resolves.toEqual({
      status: "fail",
      reason: "An add event promise was rejected.",
      context: CONTEXT,
      pinned: PINNED,
      agent: { completed: true, summary: "Added." },
    });
  });

  it("ignores a settled add recorded before the agent started", async () => {
    fakeAgentRun({ scripts: [nothing] });
    vi.mocked(observeStandardEvents).mockImplementation(async () => {
      const log = newLog();
      // Recorded before `agent.run` is called. Nothing is recorded after it.
      recordAdd();
      recordOutcome("settled");
      return log;
    });

    // The early add does not count: the agent's completion then meets no add event.
    await expect(run(addToCart())).resolves.toEqual({
      status: "fail",
      reason: CLAIMED_ADD,
      context: CONTEXT,
      pinned: PINNED,
      agent: { completed: true, summary: "Added." },
    });
    expect(currentLog().events).toHaveLength(2);
  });

  it("reports skipped with the context and starts no browser when the pin is skipped", async () => {
    const reason = "No eligible variant: the catalog was searched to the end.";
    const definition = fakeDefinition({ pin: async () => ({ status: "skipped", reason }) });

    await expect(run(definition)).resolves.toEqual({ status: "skipped", reason, context: CONTEXT });
    expect(progress).toContain(`Skipped: ${reason}`);
    expect(createBrowserSession).not.toHaveBeenCalled();
  });

  it.each<{ step: string; definition: () => TestDefinition<FakePin>; reason: string }>([
    {
      step: "localization",
      definition: () => {
        readContext = async () => Promise.reject(new Error("GraphQL errors: Down"));
        return fakeDefinition();
      },
      reason: "Storefront API localization failed: GraphQL errors: Down",
    },
    {
      step: "catalog pin",
      definition: () =>
        fakeDefinition({
          pin: async () => Promise.reject(new Error("Invalid response data: products: x")),
        }),
      reason: "Storefront API catalog pin failed: Invalid response data: products: x",
    },
  ])(
    "reports a $step error as indeterminate and starts no browser",
    async ({ definition, reason }) => {
      await expect(run(definition())).resolves.toEqual({ status: "indeterminate", reason });
      expect(progress).toContain(`Indeterminate: ${reason}`);
      expect(createBrowserSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      cause: "a navigation error",
      page: { goto: async () => Promise.reject(new Error("net::ERR_NAME_NOT_RESOLVED\nCall log")) },
      reason: "net::ERR_NAME_NOT_RESOLVED",
    },
    {
      cause: "an HTTP error status",
      page: { goto: async () => ({ status: () => 404 }) },
      reason: "HTTP 404",
    },
    {
      cause: "a page that is not observable",
      page: { waitForFunction: async () => Promise.reject(new Error("Timeout 15000ms exceeded.")) },
      reason: "Page did not become observable in 15000 ms.",
    },
  ])("reports $cause as indeterminate without running the agent", async ({ page, reason }) => {
    const { session, agent } = fakeAgentRun({ page });

    await expect(run(fakeDefinition())).resolves.toEqual({
      status: "indeterminate",
      reason,
      context: CONTEXT,
      pinned: FAKE_PINNED,
    });
    expect(agent.run).not.toHaveBeenCalled();
    expect(agent.detach).toHaveBeenCalled();
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("reports indeterminate when Stagehand cannot attach", async () => {
    const { session } = fakeAgentRun();
    vi.mocked(attachStagehand).mockRejectedValue(
      new Error("Failed to attach Stagehand: no connection in 15000 ms"),
    );

    await expect(run(fakeDefinition())).resolves.toEqual({
      status: "indeterminate",
      reason: "Failed to attach Stagehand: no connection in 15000 ms",
      context: CONTEXT,
      pinned: FAKE_PINNED,
    });
    expect(session.page.goto).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("reports indeterminate without a verdict when the release after an add is not confirmed", async () => {
    const { session, agent } = fakeAgentRun({ scripts: [addAndSettle()] });
    agent.detach.mockRejectedValue(
      new Error("Stagehand did not release the browser: no confirmation in 2000 ms"),
    );

    await expect(run(addToCart())).resolves.toEqual({
      status: "indeterminate",
      reason: "Stagehand did not release the browser: no confirmation in 2000 ms",
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED,
    });
    // No evaluation without a confirmed release.
    expect(calls).not.toContain("wait");
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("stops on an interrupt during the detach after a settled add, with no wait", async () => {
    const interrupt = new AbortController();
    const { agent, session } = fakeAgentRun({ scripts: [addAndSettle()] });
    agent.detach.mockImplementationOnce(async () => {
      calls.push("detach");
      interrupt.abort(new Error("Interrupted by SIGINT."));
    });

    await expect(run(addToCart(), { interrupt: interrupt.signal })).resolves.toEqual({
      status: "indeterminate",
      reason: "Interrupted by SIGINT.",
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED,
    });
    expect(calls).not.toContain("wait");
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("stops on an interrupt during navigation and closes the browser", async () => {
    const interrupt = new AbortController();
    const { promise: navigating, resolve: gotoStarted } = Promise.withResolvers<void>();
    const { session } = fakeAgentRun({
      page: {
        goto: async () => {
          gotoStarted();
          return new Promise(() => undefined);
        },
      },
    });

    const running = run(fakeDefinition(), { interrupt: interrupt.signal });
    await navigating;
    interrupt.abort(new Error("Interrupted by SIGINT."));

    await expect(running).resolves.toEqual({
      status: "indeterminate",
      reason: "Interrupted by SIGINT.",
      context: CONTEXT,
      pinned: FAKE_PINNED,
    });
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("keeps the result when browser cleanup fails, and warns", async () => {
    const { session } = fakeAgentRun({ scripts: [nothing] });
    session.close.mockRejectedValue(new Error("profile is busy"));

    await expect(run(fakeDefinition())).resolves.toEqual(
      expect.objectContaining({ status: "pass", reason: "Fake pass." }),
    );
    expect(warnings).toEqual(["Cleanup failed: profile is busy"]);
  });
});

describe("runTest with change-quantity-and-remove", () => {
  const LINE_PASS_REASON =
    "The cart line went 1, 2, 1, removed, and every cart event resolved without cart user errors.";
  /** The `agent` field of a change-quantity-and-remove run that the cart changes stopped. */
  const STOPPED_AFTER_CHANGES: AgentOutcome = {
    completed: false,
    reason: "Stopped by the command after the cart changes.",
  };
  const changeQuantity = (pin = pinOf(PINNED)): TestDefinition<PinnedVariant> => ({
    ...testDefinition("change-quantity-and-remove"),
    pin,
  });

  it("stops after the cart changes, not at the add, and passes", async () => {
    const { session, agent } = fakeAgentRun({ scripts: [cartChanges()] });
    const pin = pinOf(PINNED);
    const interrupt = new AbortController().signal;

    const result = await run(changeQuantity(pin), {
      test: "change-quantity-and-remove",
      interrupt,
    });

    expect(result).toEqual({
      status: "pass",
      reason: LINE_PASS_REASON,
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED_AFTER_CHANGES,
      friction: [],
    });
    expect(pin).toHaveBeenCalledWith(STOREFRONT_URL, CONTEXT, interrupt);
    // The add does not stop this test: the remove result does.
    expect(calls).toEqual([
      "context",
      "pin",
      "observe",
      "attach",
      "goto",
      "ready",
      "run",
      "add",
      "settled",
      "change 2",
      "change 1",
      "change 0",
      "stop",
      "detach",
      "wait",
      "detach",
      "close",
    ]);
    expect(agent.run).toHaveBeenCalledWith({
      page: session.page,
      task: expect.stringContaining(
        "Then remove the item with the cart's remove control, not by decreasing the quantity.",
      ),
      model: MODEL,
      interrupt,
      stop: expect.any(AbortSignal),
      stopReason: "Stopped by the command after the cart changes.",
    });
    const task = agent.run.mock.calls[0]?.[0].task;
    expect(task).toContain('Shop in the "Canada" store (language "Français", prices in "CAD")');
    expect(task).not.toContain("Do not open the cart");
    expect(waits).toHaveLength(1);
    // The cart line ID holds the cart token: it is never in a result or a progress line.
    expect(JSON.stringify(result) + progress.join("") + warnings.join("")).not.toContain(
      "secret-cart-token",
    );
  });

  it.each([
    {
      completed: true,
      status: "fail",
      reason:
        "The agent reports that it completed the task, but the cart line went only 1, 2. Expected 1, 2, 1, removed.",
    },
    {
      completed: false,
      status: "indeterminate",
      reason:
        "The cart line went 1, 2 by the time Stagehand was disconnected. Expected 1, 2, 1, removed.",
    },
  ])(
    "gives $status when the agent ends after the plus with completed $completed",
    async ({ completed, status, reason }) => {
      const outcome: AgentOutcome = completed
        ? { completed: true, summary: "Done." }
        : { completed: false, reason: "The agent did not confirm that it completed the task." };
      fakeAgentRun({ outcome, scripts: [cartChanges([2])] });

      await expect(run(changeQuantity(), { test: "change-quantity-and-remove" })).resolves.toEqual({
        status,
        reason,
        context: CONTEXT,
        pinned: PINNED,
        agent: outcome,
      });
      expect(calls).not.toContain("stop");
    },
  );
});

describe("runTest with browse-from-collection", () => {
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
  const NO_PAGE_VIEW =
    'No shopify:product:view event with context "page" was recorded by the time Stagehand was disconnected.';
  const CLAIMED_PAGE_VIEW =
    'The agent reports that it opened the product page, but no shopify:product:view event with context "page" was dispatched.';
  const browse = (pin = pinOf(BROWSE_PINNED)): TestDefinition<PinnedCollectionProduct> => ({
    ...testDefinition("browse-from-collection"),
    pin,
  });
  const runBrowse = async (pin = pinOf(BROWSE_PINNED), interrupt = new AbortController().signal) =>
    run(browse(pin), { test: "browse-from-collection", interrupt });

  it("opens the collection page, stops at the product page view, and passes", async () => {
    const { session, agent } = fakeAgentRun({
      scripts: [views({ collection: "frontpage" }, { context: "page", product: "lamp" })],
    });
    const pin = pinOf(BROWSE_PINNED);
    const interrupt = new AbortController().signal;

    await expect(runBrowse(pin, interrupt)).resolves.toEqual({
      status: "pass",
      reason: BROWSE_PASS_REASON,
      context: CONTEXT,
      pinned: { collectionHandle: "frontpage", productHandle: "lamp", productTitle: "Lamp" },
      agent: STOPPED_AT_PRODUCT,
      friction: [],
    });
    // No wait: these events have no promise.
    expect(calls).toEqual([
      "context",
      "pin",
      "observe",
      "attach",
      "goto",
      "ready",
      "run",
      "collection view frontpage",
      "product view page lamp",
      "stop",
      "detach",
      "detach",
      "close",
    ]);
    expect(waits).toEqual([]);
    expect(pin).toHaveBeenCalledWith(STOREFRONT_URL, CONTEXT, interrupt);
    expect(session.page.goto).toHaveBeenCalledWith(
      "https://shop.example/collections/frontpage",
      expect.anything(),
    );
    expect(agent.run).toHaveBeenCalledWith({
      page: session.page,
      task: expect.stringContaining(
        'Open the product page of the product titled "Lamp" by using a link or card on this page.',
      ),
      model: MODEL,
      interrupt,
      stop: expect.any(AbortSignal),
      stopReason: "Stopped by the command after the product page opened.",
    });
    expect(agent.run.mock.calls[0]?.[0].task).toContain(
      'Shop in the "Canada" store (language "Français", prices in "CAD")',
    );
    expect(progress).toEqual([
      "Storefront API context: CA FR",
      "Pinned product lamp in collection frontpage for browse-from-collection",
      "Opening https://shop.example/collections/frontpage",
      "Running the agent task.",
      "The agent ended: Stopped by the command after the product page opened.",
    ]);
  });

  it("does not stop the agent at a product view with another context, only at the page view", async () => {
    fakeAgentRun({
      scripts: [
        views(
          { collection: "frontpage" },
          { context: "collection", product: "lamp" },
          { context: "recommendation", product: "lamp" },
          { context: "page", product: "lamp" },
        ),
      ],
    });

    await expect(runBrowse()).resolves.toEqual(
      expect.objectContaining({
        status: "pass",
        reason: BROWSE_PASS_REASON,
        agent: STOPPED_AT_PRODUCT,
      }),
    );
    expect(calls.slice(calls.indexOf("run"), calls.indexOf("stop") + 1)).toEqual([
      "run",
      "collection view frontpage",
      "product view collection lamp",
      "product view recommendation lamp",
      "product view page lamp",
      "stop",
    ]);
  });

  it("ignores a product page view recorded before the agent start", async () => {
    // The page load dispatches both views before the agent starts. The agent then reports done.
    const { agent } = fakeAgentRun({
      scripts: [nothing],
      outcome: { completed: true, summary: "Opened." },
      page: {
        goto: async () => {
          calls.push("goto");
          recordView({ collection: "frontpage" });
          recordView({ context: "page", product: "lamp" });
          return { status: () => 200 };
        },
      },
    });

    await expect(runBrowse()).resolves.toEqual({
      status: "fail",
      reason: CLAIMED_PAGE_VIEW,
      context: CONTEXT,
      pinned: BROWSE_PINNED,
      agent: { completed: true, summary: "Opened." },
    });
    expect(agent.run.mock.calls[0]?.[0].stop.aborted).toBe(false);
  });

  it("passes with the collection view from the page load and the page view in the agent run", async () => {
    fakeAgentRun({
      scripts: [views({ context: "page", product: "lamp" })],
      page: {
        goto: async () => {
          calls.push("goto");
          recordView({ collection: "frontpage" });
          return { status: () => 200 };
        },
      },
    });

    await expect(runBrowse()).resolves.toEqual(
      expect.objectContaining({ status: "pass", reason: BROWSE_PASS_REASON }),
    );
  });

  it.each<{ case: string; views: View[]; reason: string }>([
    {
      case: "another product's page opened",
      views: [{ collection: "frontpage" }, { context: "page", product: "desk" }],
      reason: "The product page that opened is not the pinned product.",
    },
    {
      case: "the last collection view before the page view is not the pinned collection",
      views: [{ collection: "sale" }, { context: "page", product: "lamp" }],
      reason:
        "The last shopify:collection:view event before the product page opened is not for the pinned collection.",
    },
  ])("stops the agent and fails when $case", async ({ views: recorded, reason }) => {
    fakeAgentRun({ scripts: [views(...recorded)] });

    await expect(runBrowse()).resolves.toEqual({
      status: "fail",
      reason,
      context: CONTEXT,
      pinned: BROWSE_PINNED,
      agent: STOPPED_AT_PRODUCT,
      friction: [],
    });
    expect(calls).toContain("stop");
  });

  it.each([
    {
      outcome: { completed: true, summary: "Opened." } as AgentOutcome,
      status: "fail",
      reason: CLAIMED_PAGE_VIEW,
    },
    {
      outcome: {
        completed: false,
        reason: "The agent reached the 20-step limit.",
        message: "I could not find the product.",
      } as AgentOutcome,
      status: "indeterminate",
      reason: NO_PAGE_VIEW,
    },
  ])(
    "gives $status without a product page view when the agent outcome is $outcome.completed",
    async ({ outcome, status, reason }) => {
      fakeAgentRun({ scripts: [views({ collection: "frontpage" })], outcome });

      await expect(runBrowse()).resolves.toEqual({
        status,
        reason,
        context: CONTEXT,
        pinned: BROWSE_PINNED,
        agent: outcome,
      });
      expect(calls).not.toContain("stop");
    },
  );
});

/** A Storefront API cart answer with one line of `variantId`. */
function cartWith(variantId = PINNED.variantId): FakeResponse {
  return {
    body: {
      data: { cart: { lines: { nodes: [{ quantity: 1, merchandise: { id: variantId } }] } } },
    },
  };
}

describe("runTest with hand-off-to-checkout", () => {
  const CHECKOUT_PASS_REASON =
    "The browser navigated to checkout, and the Storefront API cart of that checkout holds the pinned variant.";
  /** The `agent` field of a hand-off-to-checkout run that the checkout navigation stopped. */
  const STOPPED_AT_CHECKOUT: AgentOutcome = {
    completed: false,
    reason: "Stopped by the command after the browser navigated to checkout.",
  };
  const NO_CHECKOUT =
    "The browser did not navigate to a /checkouts/cn/ page within 5000 ms after the agent stopped.";
  const CLAIMED_CHECKOUT =
    "The agent reports that it went to checkout, but the browser did not navigate to a /checkouts/cn/ page within 5000 ms after the agent stopped.";
  const checkout = (pin = pinOf(PINNED)): TestDefinition<PinnedVariant> => ({
    ...testDefinition("hand-off-to-checkout"),
    pin,
  });
  /** Answers the Storefront API cart reads with `responses`, and returns the requests. */
  const stubCartReads = (...responses: FakeResponse[]) => {
    const fake = fakeFetch(responses);
    vi.stubGlobal("fetch", fake.fetch);
    return fake.requests;
  };
  const runCheckout = async (interrupt = new AbortController().signal) =>
    run(checkout(), { test: "hand-off-to-checkout", interrupt });
  /**
   * With fake timers: waits until the run has started `timers` timers (the checkout wait is one),
   * then lets `ms` of fake time pass.
   */
  const passTime = async (ms: number, timers = 1) => {
    // Not vi.waitFor: with fake timers, it also moves fake time.
    while (vi.getTimerCount() < timers) await new Promise(setImmediate);
    await vi.advanceTimersByTimeAsync(ms);
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops at the checkout navigation, not at the add, reads the cart by its token, and passes", async () => {
    const { session, agent } = fakeAgentRun({ scripts: [addThenNavigate()] });
    const requests = stubCartReads(cartWith());
    const interrupt = new AbortController().signal;

    const result = await runCheckout(interrupt);

    expect(result).toEqual({
      status: "pass",
      reason: CHECKOUT_PASS_REASON,
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED_AT_CHECKOUT,
      friction: [],
    });
    // The add does not stop this test: the checkout navigation does. No wait for the add outcome.
    expect(calls).toEqual([
      "context",
      "pin",
      "observe",
      "attach",
      "goto",
      "ready",
      "run",
      "add",
      "settled",
      "main frame navigation",
      "stop",
      "detach",
      "detach",
      "close",
    ]);
    expect(waits).toEqual([]);
    expect(session.page.goto).toHaveBeenCalledWith(
      "https://shop.example/products/board",
      expect.anything(),
    );
    expect(agent.run).toHaveBeenCalledWith({
      page: session.page,
      task: expect.stringContaining(
        "Then open the cart if it is not open, and go to checkout with the store's Checkout button.",
      ),
      model: MODEL,
      interrupt,
      stop: expect.any(AbortSignal),
      stopReason: "Stopped by the command after the browser navigated to checkout.",
    });
    // One tokenless cart read at the storefront origin, by the cart token only.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toMatch(/^https:\/\/shop\.example\/api\/[^/]+\/graphql\.json$/);
    expect(requests[0]?.query).toMatch(/^query AgenticE2ECheckoutCart\(/);
    expect(requests[0]?.variables).toEqual({
      cartId: "gid://shopify/Cart/secret-cart-token",
      lines: 100,
    });
    expect(requests[0]?.headers.has("X-Shopify-Storefront-Access-Token")).toBe(false);
    // The cart token is never in a progress line or a warning. The result is pinned above.
    expect(progress.join("") + warnings.join("")).not.toContain("secret-cart-token");
  });

  it("keeps only the first checkout navigation", async () => {
    fakeAgentRun({
      scripts: [
        addThenNavigate([
          "https://shop.example/checkouts/cn/first-token/en-us",
          "https://shop.example/checkouts/cn/second-token/en-us",
        ]),
      ],
    });
    const requests = stubCartReads(cartWith());

    await expect(runCheckout()).resolves.toEqual(
      expect.objectContaining({ status: "pass", agent: STOPPED_AT_CHECKOUT }),
    );
    expect(requests.map((request) => request.variables.cartId)).toEqual([
      "gid://shopify/Cart/first-token",
    ]);
  });

  it("does not stop at an iframe navigation to checkout or at another page", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const outcome: AgentOutcome = { completed: true, summary: "Went to checkout." };
    fakeAgentRun({
      outcome,
      scripts: [
        () => {
          navigate("https://shop.example/cart");
          navigate("https://shop.example/cart/c/secret-cart-token?key=k");
          navigate(CHECKOUT_URL, { iframe: true });
        },
      ],
    });
    stubCartReads();

    const running = runCheckout();
    await passTime(5_000);

    await expect(running).resolves.toEqual({
      status: "fail",
      reason: CLAIMED_CHECKOUT,
      context: CONTEXT,
      pinned: PINNED,
      agent: outcome,
    });
  });

  it("is indeterminate without a checkout navigation when the agent does not confirm completion", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const outcome: AgentOutcome = {
      completed: false,
      reason: "The agent reached the 20-step limit.",
      message: "I could not find the Checkout button.",
    };
    fakeAgentRun({ outcome, scripts: [addAndSettle()] });
    stubCartReads();
    let settled = false;
    const running = runCheckout().finally(() => (settled = true));

    // The wait for a checkout navigation starts after the confirmed detach and lasts 5 seconds.
    await passTime(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(running).resolves.toEqual({
      status: "indeterminate",
      reason: NO_CHECKOUT,
      context: CONTEXT,
      pinned: PINNED,
      agent: outcome,
    });
  });

  it("passes when the checkout navigation comes in the wait after the agent stopped", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const outcome: AgentOutcome = { completed: true, summary: "Clicked Checkout." };
    const { agent } = fakeAgentRun({ outcome, scripts: [addAndSettle()] });
    // The redirects reach checkout 1 second after the confirmed detach.
    agent.detach.mockImplementationOnce(async () => {
      calls.push("detach");
      setTimeout(() => navigate(CHECKOUT_URL), 1_000);
    });
    const requests = stubCartReads(cartWith());
    const running = runCheckout();

    await passTime(1_000, 2);

    await expect(running).resolves.toEqual({
      status: "pass",
      reason: CHECKOUT_PASS_REASON,
      context: CONTEXT,
      pinned: PINNED,
      agent: outcome,
      friction: [],
    });
    expect(requests.map((request) => request.variables.cartId)).toEqual([
      "gid://shopify/Cart/secret-cart-token",
    ]);
  });

  it("fails when the checkout's cart has another variant only", async () => {
    fakeAgentRun({ scripts: [addThenNavigate()] });
    stubCartReads(cartWith("gid://shopify/ProductVariant/99"));

    await expect(runCheckout()).resolves.toEqual({
      status: "fail",
      reason: "The checkout's cart has no line of the pinned variant among its first 100 lines.",
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED_AT_CHECKOUT,
      friction: [],
    });
  });

  it("cancels the cart read on an interrupt and reports indeterminate", async () => {
    const interrupt = new AbortController();
    fakeAgentRun({ scripts: [addThenNavigate()] });
    const requests = stubCartReads({ pending: true });
    const running = runCheckout(interrupt.signal);
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    interrupt.abort(new Error("Interrupted by SIGINT."));

    await expect(running).resolves.toEqual({
      status: "indeterminate",
      reason: "Interrupted by SIGINT.",
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED_AT_CHECKOUT,
    });
    // The request in flight receives the interrupt.
    expect(requests[0]?.signal?.aborted).toBe(true);
  });
});

describe("runTest with filter-collection", () => {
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

  it("opens the collection page, stops at the first collection update, waits for its outcome, and passes", async () => {
    const { session, agent } = fakeAgentRun({
      scripts: [collectionUpdateOnly(FILTER_PINNED.collectionHandle, FILTER)],
      onWait: () => recordCollectionUpdateOutcome(2),
    });
    const pin = pinOf(FILTER_PINNED);
    const interrupt = new AbortController().signal;

    await expect(
      run(
        { ...testDefinition("filter-collection"), pin },
        { test: "filter-collection", interrupt },
      ),
    ).resolves.toEqual({
      status: "pass",
      reason: FILTER_PASS_REASON,
      context: CONTEXT,
      pinned: FILTER_PINNED,
      agent: { completed: false, reason: "Stopped by the command after the collection update." },
      friction: [],
    });
    expect(calls).toEqual([
      "context",
      "pin",
      "observe",
      "attach",
      "goto",
      "ready",
      "run",
      "collection update",
      "stop",
      "detach",
      "wait",
      "update settled",
      "detach",
      "close",
    ]);
    expect(pin).toHaveBeenCalledWith(STOREFRONT_URL, CONTEXT, interrupt);
    expect(session.page.goto).toHaveBeenCalledWith(
      "https://shop.example/collections/shoes",
      expect.anything(),
    );
    expect(agent.run.mock.calls[0]?.[0].task).toContain(
      'Apply the value "Blue" of the filter "Color"',
    );
    expect(waits).toEqual([{ ms: 5_000, signal: interrupt }]);
    expect(progress).toContain(
      'Pinned filter value "Blue" of "Color" (count 3) in collection shoes for filter-collection',
    );
  });
});

describe("runTest with search-for-product", () => {
  const SEARCH_PINNED: PinnedSearchProduct = { productHandle: "lamp", productTitle: "Desk Lamp" };
  const STOPPED_AT_PRODUCT: AgentOutcome = {
    completed: false,
    reason: "Stopped by the command after the product page opened.",
  };
  const runSearch = async () =>
    run(
      { ...testDefinition("search-for-product"), pin: pinOf(SEARCH_PINNED) },
      { test: "search-for-product" },
    );

  it("opens the home page, stops at the product page view, waits for the search outcome, and passes", async () => {
    const { session, agent } = fakeAgentRun({
      scripts: [searchAndOpen("Desk Lamp", "lamp")],
      onWait: () => recordSearchOutcome(2),
    });

    await expect(runSearch()).resolves.toEqual({
      status: "pass",
      reason:
        'The search for the pinned title dispatched shopify:search:update, whose promise resolved with totalCount 2, the pinned product\'s search result card dispatched shopify:product:view with context "search", and then its page dispatched shopify:product:view.',
      context: CONTEXT,
      pinned: SEARCH_PINNED,
      agent: STOPPED_AT_PRODUCT,
      friction: [],
    });
    expect(calls).toEqual([
      "context",
      "pin",
      "observe",
      "attach",
      "goto",
      "ready",
      "run",
      "search",
      "product view search lamp",
      "product view page lamp",
      "stop",
      "detach",
      "wait",
      "search settled",
      "detach",
      "close",
    ]);
    expect(session.page.goto).toHaveBeenCalledWith("https://shop.example/", expect.anything());
    expect(agent.run).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.stringContaining('search for exactly this product title: "Desk Lamp".'),
        stopReason: "Stopped by the command after the product page opened.",
      }),
    );
    expect(waits).toEqual([{ ms: 5_000, signal: expect.any(AbortSignal) }]);
  });

  it("does not stop at the search update, only at the product page view", async () => {
    const { agent } = fakeAgentRun({
      scripts: [() => recordSearch("Desk Lamp")],
      outcome: { completed: true, summary: "Searched." },
    });

    await expect(runSearch()).resolves.toEqual(
      expect.objectContaining({
        status: "fail",
        reason:
          'The agent reports that it opened the product page, but no shopify:product:view event with context "page" was dispatched.',
      }),
    );
    expect(agent.run.mock.calls[0]?.[0].stop.aborted).toBe(false);
  });

  it("fails without waiting when the product page opened from a suggestion, with no search update", async () => {
    fakeAgentRun({ scripts: [views({ context: "page", product: "lamp" })] });

    await expect(runSearch()).resolves.toEqual(
      expect.objectContaining({
        status: "fail",
        reason:
          "The last shopify:search:update event before the product page opened is missing or is not for the pinned title without product filters or a sort key.",
        agent: STOPPED_AT_PRODUCT,
      }),
    );
    expect(calls).not.toContain("wait");
  });
});

describe("runTest with a debrief", () => {
  const STEPS: AgentStep[] = [
    { step: 1, text: "I click Add to cart.", actions: [] },
    { step: 2, text: "The cart still reads 0, so I try the button again.", actions: [] },
  ];
  const NOTES = [{ step: 2, note: "The Add to cart button did not update the cart at once." }];
  const BLOCKED = { status: "blocked", reason: "A dialog covered the Add to cart button." };
  /** Answers the debrief request with `friction` and, when given, the model's `outcome`. */
  const answer = (friction: unknown, outcome?: unknown) =>
    vi.mocked(fetch).mockResolvedValue(debriefResponse({ friction, outcome }));

  it.each([
    { status: "pass", reason: PASS_REASON, agent: STOPPED, scripts: [addAndSettle()] },
    {
      status: "fail",
      reason: "An add event promise was rejected.",
      agent: STOPPED,
      scripts: [addAndReject()],
    },
    {
      status: "indeterminate",
      reason: NO_ADD,
      agent: { completed: false, reason: "The agent did not confirm that it completed the task." },
      scripts: [nothing],
    },
  ] as const)(
    "adds the debrief's friction to a $status result, and keeps its status and reason",
    async ({ status, reason, agent, scripts }) => {
      fakeAgentRun({ scripts: [...scripts], steps: STEPS, outcome: agent });
      answer(NOTES);

      await expect(run(addToCart())).resolves.toEqual({
        status,
        reason,
        context: CONTEXT,
        pinned: PINNED,
        agent,
        friction: NOTES,
      });
      // One request to the agent's model endpoint.
      expect(fetch).toHaveBeenCalledOnce();
      expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("https://proxy.example/v1/messages");
      expect(progress).toContain("Running the debrief.");
    },
  );

  it("sends no request, takes no screenshot, and adds no friction without the debrief", async () => {
    const { session } = fakeAgentRun({ scripts: [nothing], outcome: STEP_LIMIT, steps: STEPS });

    await expect(run(addToCart(), { debrief: false })).resolves.toEqual({
      status: "indeterminate",
      reason: NO_ADD,
      context: CONTEXT,
      pinned: PINNED,
      agent: STEP_LIMIT,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(session.page.screenshot).not.toHaveBeenCalled();
  });

  it("gives [] without a request when the agent wrote no step text and no interview is asked", async () => {
    fakeAgentRun({ scripts: [addAndSettle()] });

    await expect(run(addToCart())).resolves.toEqual(expect.objectContaining({ friction: [] }));
    expect(fetch).not.toHaveBeenCalled();
    expect(progress).not.toContain("Running the debrief.");
  });

  it("removes the key from the friction and the interview of the result", async () => {
    fakeAgentRun({ scripts: [nothing], outcome: STEP_LIMIT, steps: STEPS });
    answer([{ step: 2, note: `The page shows ${KEY}.` }], {
      status: "blocked",
      reason: `The banner shows ${KEY}.`,
    });

    const result = await run(addToCart());

    expect(result).toEqual(
      expect.objectContaining({
        friction: [{ step: 2, note: "The page shows [redacted]." }],
        interview: { status: "blocked", reason: "The banner shows [redacted]." },
      }),
    );
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("gives no friction field and one warning when the debrief fails", async () => {
    fakeAgentRun({ scripts: [addAndSettle()], steps: STEPS });
    vi.mocked(fetch).mockResolvedValue(new Response(`{"error":"${KEY}"}`, { status: 500 }));

    await expect(run(addToCart())).resolves.toEqual({
      status: "pass",
      reason: PASS_REASON,
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED,
    });
    // A warning, not a progress line: the report shows the debrief also without --json.
    expect(warnings).toEqual(["Debrief failed: HTTP 500."]);
    expect(progress.join("\n")).not.toContain("Debrief failed");
    expect(progress.join("") + warnings.join("")).not.toContain(KEY);
  });

  it("keeps the verdict when the debrief throws", async () => {
    fakeAgentRun({ scripts: [addAndSettle()], steps: STEPS });
    answer(NOTES);

    await expect(run(addToCart(), { failingProgress: "Running the debrief." })).resolves.toEqual({
      status: "pass",
      reason: PASS_REASON,
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED,
    });
  });

  it.each([
    {
      case: "during the request",
      stub:
        (interrupt: AbortController): typeof fetch =>
        async (_url, init) => {
          interrupt.abort(new Error("Interrupted by SIGINT."));
          throw init?.signal?.reason;
        },
    },
    {
      case: "after the response, before the answer is read",
      stub:
        (interrupt: AbortController): typeof fetch =>
        async () => {
          const response = debriefResponse({ friction: NOTES });
          interrupt.abort(new Error("Interrupted by SIGINT."));
          return response;
        },
    },
  ])(
    "keeps the verdict and gives no friction field when an interrupt comes $case",
    async ({ stub }) => {
      const interrupt = new AbortController();
      fakeAgentRun({ scripts: [addAndReject()], steps: STEPS });
      vi.mocked(fetch).mockImplementation(stub(interrupt));

      await expect(run(addToCart(), { interrupt: interrupt.signal })).resolves.toEqual({
        status: "fail",
        reason: "An add event promise was rejected.",
        context: CONTEXT,
        pinned: PINNED,
        agent: STOPPED,
      });
      expect(warnings.join("\n")).not.toContain("Debrief failed");
    },
  );

  it("sends no debrief and has no friction field after an unconfirmed release", async () => {
    fakeAgentRun({ scripts: [addAndSettle()], steps: STEPS }).agent.detach.mockRejectedValue(
      new Error("Stagehand did not release the browser."),
    );

    await expect(run(addToCart())).resolves.toEqual(
      expect.not.objectContaining({ friction: expect.anything() }),
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends no debrief and has no friction field after an interrupt during the verdict wait", async () => {
    const interrupt = new AbortController();
    fakeAgentRun({
      scripts: [addOnly()],
      steps: STEPS,
      onWait: () => interrupt.abort(new Error("Interrupted by SIGINT.")),
    });

    await expect(run(addToCart(), { interrupt: interrupt.signal })).resolves.toEqual({
      status: "indeterminate",
      reason: "Interrupted by SIGINT.",
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    {
      case: "a step-limit indeterminate",
      status: "indeterminate",
      reason: NO_ADD,
      agent: STEP_LIMIT,
    },
    {
      case: "a fail with a claimed add and no add event",
      status: "fail",
      reason: CLAIMED_ADD,
      agent: { completed: true, summary: "Added." } satisfies AgentOutcome,
    },
  ])(
    "adds the interview of $case, from one text-only request, and takes no screenshot",
    async ({ status, reason, agent }) => {
      const { session } = fakeAgentRun({ scripts: [nothing], outcome: agent, steps: STEPS });
      answer(NOTES, BLOCKED);

      await expect(run(addToCart())).resolves.toEqual({
        status,
        reason,
        context: CONTEXT,
        pinned: PINNED,
        agent,
        friction: NOTES,
        interview: BLOCKED,
      });
      expect(fetch).toHaveBeenCalledOnce();
      expect(sentDebriefBody()).toStrictEqual(TEXT_ONLY_DEBRIEF);
      expect(session.page.screenshot).not.toHaveBeenCalled();
    },
  );

  it("asks the interview also when the agent wrote no step text, from text only", async () => {
    const { session } = fakeAgentRun({ scripts: [nothing], outcome: STEP_LIMIT });
    answer(NOTES, BLOCKED);

    // An interview-only request: its friction is [], whatever the model answers.
    await expect(run(addToCart())).resolves.toEqual(
      expect.objectContaining({ friction: [], interview: BLOCKED }),
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(sentDebriefBody()).toStrictEqual(TEXT_ONLY_DEBRIEF);
    expect(session.page.screenshot).not.toHaveBeenCalled();
  });

  it("asks no interview after an agent failure, and still asks the friction of the step text", async () => {
    const failure: AgentOutcome = { completed: false, reason: "The agent failed: model down" };
    const { session } = fakeAgentRun({
      scripts: [nothing],
      outcome: failure,
      agentFailed: true,
      steps: STEPS,
    });
    answer(NOTES, BLOCKED);

    const result = await run(addToCart());

    expect(result).toEqual(
      expect.objectContaining({ status: "indeterminate", agent: failure, friction: NOTES }),
    );
    expect(result).not.toHaveProperty("interview");
    expect(fetch).toHaveBeenCalledOnce();
    expect(sentDebriefBody()).toStrictEqual(TEXT_ONLY_DEBRIEF);
    expect(session.page.screenshot).not.toHaveBeenCalled();
  });

  it("keeps the friction and gives no interview when the answer has an invalid outcome", async () => {
    fakeAgentRun({ scripts: [nothing], outcome: STEP_LIMIT, steps: STEPS });
    answer(NOTES, { status: "maybe", reason: "x" });

    const result = await run(addToCart());

    expect(result).toEqual(expect.objectContaining({ friction: NOTES }));
    expect(result).not.toHaveProperty("interview");
  });

  it("asks no interview and takes no screenshot when the test's own stop rule stopped a failed run", async () => {
    const { session } = fakeAgentRun({ scripts: [addOnly()], steps: STEPS });
    answer(NOTES, BLOCKED);
    // The definition's own stop reason, not a fixed one, tells that the command stopped the run.
    const definition = fakeDefinition({
      verify: async () => ({ status: "fail", reason: "Fake fail." }),
    });

    const result = await run(definition, { test: "fake" });

    expect(result).toEqual(
      expect.objectContaining({
        status: "fail",
        agent: { completed: false, reason: "Stopped by the fake stop rule." },
        friction: NOTES,
      }),
    );
    expect(result).not.toHaveProperty("interview");
    expect(fetch).toHaveBeenCalledOnce();
    expect(sentDebriefBody()).toStrictEqual(TEXT_ONLY_DEBRIEF);
    expect(session.page.screenshot).not.toHaveBeenCalled();
  });
});

describe("runTest with a journey report capture", () => {
  const STEP_SHOT = {
    type: "jpeg",
    quality: 50,
    fullPage: false,
    timeout: 3_000,
    caret: "initial",
  };
  const FINAL_SHOT = {
    type: "jpeg",
    quality: 60,
    fullPage: false,
    timeout: 5_000,
    caret: "initial",
  };

  it("records each step with the screenshot after it, and the final page", async () => {
    const { session, agent } = fakeAgentRun({ scripts: [inOrder(finishStep, addAndSettle())] });
    // Only the debrief uses `fetch` here: it finds nothing.
    vi.mocked(fetch).mockResolvedValue(debriefResponse({ friction: [] }));
    const capture: TestCapture = { steps: [] };

    const result = await run(addToCart(), { capture });

    // The capture never changes the result.
    expect(result).toEqual({
      status: "pass",
      reason: PASS_REASON,
      context: CONTEXT,
      pinned: PINNED,
      agent: STOPPED,
      friction: [],
    });
    // The step screenshot is the first one, and the final page the second.
    expect(capture).toEqual({
      steps: [{ ...REPORT_STEP, screenshot: screenshotBytes(1) }],
      finalScreenshot: screenshotBytes(2),
    });
    expect(agent.run).toHaveBeenCalledWith(
      expect.objectContaining({ onStep: expect.any(Function) }),
    );
    expect(session.page.screenshot.mock.calls).toEqual([[STEP_SHOT], [FINAL_SHOT]]);
  });

  it("adds each step to the step log as it ends, without a screenshot", async () => {
    const { session } = fakeAgentRun({ scripts: [inOrder(finishStep, addAndSettle())] });
    const stepLog: AgentStep[] = [];

    await run(addToCart(), { debrief: false, stepLog });

    expect(stepLog).toEqual([REPORT_STEP]);
    expect(session.page.screenshot).not.toHaveBeenCalled();
  });

  it("passes no step callback and takes no screenshot without a capture", async () => {
    const { session, agent } = fakeAgentRun({ scripts: [inOrder(finishStep, addAndSettle())] });

    await run(addToCart(), { debrief: false });

    expect(session.page.screenshot).not.toHaveBeenCalled();
    expect(agent.run.mock.calls[0]?.[0].onStep).toBeUndefined();
  });

  it.each([
    { case: "after the stop rule stopped the run", resolveFirst: false, kept: false },
    { case: "before the stop rule stopped the run", resolveFirst: true, kept: true },
  ])(
    "passes the test's stop signal to the recorder: a step screenshot that ends $case is kept: $kept",
    async ({ resolveFirst, kept }) => {
      const { promise: stepShot, resolve } = Promise.withResolvers<Buffer>();
      const screenshot = vi
        .fn()
        .mockReturnValueOnce(stepShot)
        .mockResolvedValue(Buffer.from("final page"));
      const delayed: Script = async (input) => {
        await finishStep(input);
        const end = () => resolve(Buffer.from("the page after step 1"));
        if (resolveFirst) {
          end();
          await new Promise(setImmediate);
        }
        // The next action adds to the cart: the stop rule stops the run before that step ends.
        recordAdd();
        if (!resolveFirst) end();
        recordOutcome("settled");
      };
      fakeAgentRun({ scripts: [delayed], page: { screenshot } });
      const capture: TestCapture = { steps: [] };

      await run(addToCart(), { capture, debrief: false });

      expect(calls).toContain("stop");
      expect(capture).toEqual({
        steps: [
          kept ? { ...REPORT_STEP, screenshot: Buffer.from("the page after step 1") } : REPORT_STEP,
        ],
        finalScreenshot: Buffer.from("final page"),
      });
    },
  );

  it("keeps the step screenshots after a failed detach", async () => {
    fakeAgentRun({ scripts: [inOrder(finishStep, addAndSettle())] }).agent.detach.mockRejectedValue(
      new Error("Stagehand did not release the browser."),
    );
    const capture: TestCapture = { steps: [] };

    await expect(run(addToCart(), { capture })).resolves.toEqual(
      expect.objectContaining({ status: "indeterminate" }),
    );

    expect(capture.steps).toEqual([{ ...REPORT_STEP, screenshot: screenshotBytes(1) }]);
  });

  it("keeps the steps that an interrupted run reached, with their screenshots", async () => {
    const interrupt = new AbortController();
    fakeAgentRun({
      scripts: [
        async (input) => {
          await finishStep(input);
          interrupt.abort(new Error("Interrupted by SIGINT."));
          // The real agent rejects on an interrupt.
          throw input.interrupt.reason;
        },
      ],
    });
    const capture: TestCapture = { steps: [] };

    await expect(run(addToCart(), { capture, interrupt: interrupt.signal })).resolves.toEqual(
      expect.objectContaining({ status: "indeterminate", reason: "Interrupted by SIGINT." }),
    );

    expect(capture.steps).toEqual([{ ...REPORT_STEP, screenshot: screenshotBytes(1) }]);
  });

  it("takes the final page after the checkout navigation of hand-off-to-checkout, before the browser closes", async () => {
    fakeAgentRun({ scripts: [inOrder(finishStep, addThenNavigate())] });
    vi.stubGlobal("fetch", fakeFetch([cartWith()]).fetch);
    const capture: TestCapture = { steps: [] };

    const result = await run(
      { ...testDefinition("hand-off-to-checkout"), pin: pinOf(PINNED) },
      { test: "hand-off-to-checkout", capture, debrief: false },
    );

    expect(result).toEqual(expect.objectContaining({ status: "pass" }));
    expect(capture.finalScreenshot).toEqual(screenshotBytes(2));
    const navigation = calls.indexOf("main frame navigation");
    expect(calls.indexOf("screenshot", navigation)).toBeGreaterThan(navigation);
    expect(calls.lastIndexOf("screenshot")).toBeLessThan(calls.lastIndexOf("close"));
  });

  it("sends the same text-only interview, with the step text, without a capture, with a capture, and with failed captures", async () => {
    vi.mocked(fetch).mockImplementation(async () =>
      debriefResponse({ friction: [], outcome: { status: "gave-up", reason: "x." } }),
    );
    const debrief = async (capture?: TestCapture, failing = false) => {
      vi.mocked(fetch).mockClear();
      const { session } = fakeAgentRun({
        scripts: [finishStep],
        outcome: STEP_LIMIT,
        ...(failing
          ? { page: { screenshot: async () => Promise.reject(new Error("Target closed")) } }
          : {}),
      });
      await expect(run(addToCart(), capture === undefined ? {} : { capture })).resolves.toEqual(
        expect.objectContaining({ interview: { status: "gave-up", reason: "x." } }),
      );
      expect(fetch).toHaveBeenCalledOnce();
      const text = String(vi.mocked(fetch).mock.calls[0]?.[1]?.body);
      return { text, shots: session.page.screenshot.mock.calls };
    };
    const captured: TestCapture = { steps: [] };
    const failed: TestCapture = { steps: [] };

    const plain = await debrief();
    const withCapture = await debrief(captured);
    const afterFailures = await debrief(failed, true);

    expect(plain.shots).toEqual([]);
    // The report keeps the step screenshot, then the final page.
    expect(withCapture.shots).toEqual([[STEP_SHOT], [FINAL_SHOT]]);
    expect(captured).toEqual({
      steps: [{ ...REPORT_STEP, screenshot: screenshotBytes(1) }],
      finalScreenshot: screenshotBytes(2),
    });
    expect(failed.finalScreenshot).toBeUndefined();
    expect(withCapture.text).toBe(plain.text);
    expect(afterFailures.text).toBe(plain.text);
    // One text block with the redacted step text: no screenshot bytes and no tool caption.
    expect(JSON.parse(plain.text)).toStrictEqual({
      ...TEXT_ONLY_DEBRIEF,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: expect.stringContaining(`Step 1: ${REPORT_STEP.text}`) }],
        },
      ],
    });
    expect(withCapture.text).not.toContain("act: click");
    expect(withCapture.text).not.toContain(screenshotBytes(1).toString("base64"));
    expect(withCapture.text).not.toContain(screenshotBytes(2).toString("base64"));
  });

  it("sends no debrief request and gives no friction when an interrupt comes during the report's final screenshot", async () => {
    const interrupt = new AbortController();
    fakeAgentRun({
      scripts: [nothing],
      outcome: STEP_LIMIT,
      steps: [REPORT_STEP],
      page: {
        screenshot: async () => {
          interrupt.abort(new Error("Interrupted by SIGINT."));
          return screenshotBytes(1);
        },
      },
    });
    const capture: TestCapture = { steps: [] };

    await expect(run(addToCart(), { capture, interrupt: interrupt.signal })).resolves.toEqual({
      status: "indeterminate",
      reason: NO_ADD,
      context: CONTEXT,
      pinned: PINNED,
      agent: STEP_LIMIT,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("takes the final page for the capture without the debrief", async () => {
    fakeAgentRun({ scripts: [inOrder(finishStep, addAndSettle())] });
    const capture: TestCapture = { steps: [] };

    await expect(run(addToCart(), { capture, debrief: false })).resolves.not.toHaveProperty(
      "friction",
    );

    expect(capture.finalScreenshot).toEqual(screenshotBytes(2));
    expect(fetch).not.toHaveBeenCalled();
  });
});
