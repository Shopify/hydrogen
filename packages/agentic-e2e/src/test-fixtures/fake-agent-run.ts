// Test only. A fake browser session, Stagehand agent, and Standard Event log for agent runs. The
// test file must mock `createBrowserSession`, `attachStagehand`, and `observeStandardEvents` with
// `vi.mock`. Each agent run plays the next script of `fakeAgentRun`, as the page would.
import { vi, type Mock } from "vitest";

import {
  attachStagehand,
  type AgentOutcome,
  type AgentRun,
  type AgentRunInput,
  type AgentStep,
} from "../agent/stagehand-agent.ts";
import { createBrowserSession } from "../browser/session.ts";
import { observeStandardEvents, StandardEventLog } from "../shopify/standard-events.ts";
import {
  add,
  change,
  collectionUpdate,
  collectionUpdateSettled,
  collectionView,
  failed,
  productView,
  searchSettled,
  searchUpdate,
  settled,
  VARIANT,
  type Message,
  type RecordedFilter,
} from "./standard-event-messages.ts";

/** A Hydrogen-shaped cart line ID: it holds the cart token. */
export const CART_LINE_ID = "gid://shopify/CartLine/1?cart=secret-cart-token";

/** A checkout URL on the checkout host, with a locale segment and a query. */
export const CHECKOUT_URL = "https://checkout.example/checkouts/cn/secret-cart-token/en-us?_r=1";

/** Calls in order, to check the order of work. Cleared by {@link resetFakeAgentRun}. */
export const calls: string[] = [];
/** The arguments of each call of the log's wait. Cleared by {@link resetFakeAgentRun}. */
export const waits: Array<{ ms: number; signal: AbortSignal }> = [];
let current = new StandardEventLog();
/** A frame of the fake page: the main frame, or an iframe. */
type FakeFrame = { url: () => string };
const mainFrame: FakeFrame = { url: () => "" };
/** The `framenavigated` listeners of the current fake page. */
let frameListeners: Array<(frame: FakeFrame) => void> = [];
/** The steps that the scripts of the current agent run reported with {@link finishStep}. */
let reportedSteps: AgentStep[] = [];

/** The bytes of the `n`th screenshot of a fake page, from 1. */
export function screenshotBytes(n: number): Buffer {
  return Buffer.from(`screenshot ${n}`);
}

/** One agent step, for the journey report. */
export const REPORT_STEP: AgentStep = {
  step: 1,
  text: "The first click did not work, so I will try again.",
  actions: ["act: click the Add to cart button"],
};

/** What one agent run does in the page, in order. It can wait, and it can reject. */
export type Script = (input: AgentRunInput) => void | Promise<void>;

/** A collection view of a handle, or a product view with a context and a product handle. */
export type View = { collection: string } | { context: string; product: string };

export function resetFakeAgentRun(): void {
  calls.length = 0;
  waits.length = 0;
  current = new StandardEventLog();
  frameListeners = [];
  reportedSteps = [];
  mainFrame.url = () => "";
}

/** The Standard Event log of the current run. */
export function currentLog(): StandardEventLog {
  return current;
}

/** Starts a new Standard Event log, as `observeStandardEvents` does, and returns it. */
export function newLog(): StandardEventLog {
  current = new StandardEventLog();
  return current;
}

/**
 * Fake browser session and agent. Each agent run plays the next script of `scripts`; the
 * command's stop then ends the run with the stop reason of the run input, like the real agent
 * module. Else the run returns `outcome`. Each run returns `steps` as its steps, or, without
 * `steps`, the steps that its scripts reported. Each screenshot returns new bytes (see
 * {@link screenshotBytes}). `onWait` runs when the verdict starts to wait.
 */
export function fakeAgentRun({
  page: pageOverrides = {},
  outcome = { completed: true, summary: "Added." },
  scripts = [],
  steps,
  agentFailed,
  onWait,
}: {
  page?: Record<string, ((...args: never[]) => unknown) | undefined>;
  outcome?: AgentOutcome;
  scripts?: Script[];
  steps?: AgentStep[];
  /** The run's agent failure marker (`failed` of the run). */
  agentFailed?: true;
  onWait?: () => void;
} = {}) {
  let runs = 0;
  let screenshots = 0;
  const track =
    <T>(name: string, value: T) =>
    async () => {
      calls.push(name);
      return value;
    };
  frameListeners = [];
  const page: Record<string, Mock> = {
    goto: vi.fn(track("goto", { status: () => 200 })),
    waitForFunction: vi.fn(track("ready", undefined)),
    // The screenshots of the journey report only: the debrief sends text only.
    screenshot: vi.fn(async () => {
      calls.push("screenshot");
      screenshots += 1;
      return screenshotBytes(screenshots);
    }),
    // Only `framenavigated`: the checkout navigation recorder listens to it.
    on: vi.fn((event: string, listener: (frame: FakeFrame) => void) => {
      if (event === "framenavigated") frameListeners.push(listener);
    }),
    mainFrame: vi.fn(() => mainFrame),
  };
  for (const [name, implementation] of Object.entries(pageOverrides)) {
    if (implementation !== undefined) page[name] = vi.fn(implementation);
  }
  const session = {
    page,
    cdpUrl: "ws://browser",
    close: vi.fn(track("close", undefined)),
  };
  vi.mocked(observeStandardEvents).mockImplementation(async () => {
    calls.push("observe");
    const log = newLog();
    const waitFor = log.waitFor.bind(log);
    log.waitFor = async (done, ms, signal) => {
      calls.push("wait");
      waits.push({ ms, signal });
      onWait?.();
      return waitFor(done, ms, signal);
    };
    return log;
  });
  const agent = {
    run: vi.fn<(input: AgentRunInput) => Promise<AgentRun>>(async (input) => {
      calls.push("run");
      input.stop.addEventListener("abort", () => calls.push("stop"), { once: true });
      const script = scripts[runs];
      runs += 1;
      if (script === undefined) throw new Error(`No script for agent run ${runs}.`);
      reportedSteps = [];
      await script(input);
      return {
        outcome: input.stop.aborted ? { completed: false, reason: input.stopReason } : outcome,
        steps: steps ?? reportedSteps,
        ...(agentFailed === undefined || input.stop.aborted ? {} : { failed: agentFailed }),
      };
    }),
    detach: vi.fn(track("detach", undefined)),
  };
  vi.mocked(createBrowserSession).mockResolvedValue(
    // oxlint-disable-next-line typescript/consistent-type-assertions -- a fake with only the fields that the run reads.
    session as unknown as Awaited<ReturnType<typeof createBrowserSession>>,
  );
  vi.mocked(attachStagehand).mockImplementation(async () => {
    calls.push("attach");
    return agent;
  });
  return { session, agent };
}

/**
 * Finishes {@link REPORT_STEP}: calls the run's `onStep`, as the real agent does after each step.
 * The run returns the step when the test gives no `steps`.
 */
export const finishStep: Script = (input) => {
  reportedSteps.push(REPORT_STEP);
  input.onStep?.(REPORT_STEP);
};

/** Plays each script in order, in one agent run. */
export function inOrder(...scripts: Script[]): Script {
  return async (input) => {
    for (const script of scripts) await script(input);
  };
}

/** Records nothing. */
export const nothing: Script = () => undefined;

/**
 * Records the 1-unit add of `variantId` and its resolved outcome, then navigates the main frame to
 * each URL in `urls`.
 */
export function addThenNavigate(urls = [CHECKOUT_URL], variantId = VARIANT): Script {
  return () => {
    recordAdd(variantId);
    recordOutcome("settled");
    for (const url of urls) navigate(url);
  };
}

/** Navigates a frame of the fake page to `url`: the main frame, or an iframe with `iframe`. */
export function navigate(url: string, { iframe = false } = {}): void {
  calls.push(`${iframe ? "iframe" : "main frame"} navigation`);
  const frame = iframe ? { url: () => url } : mainFrame;
  if (!iframe) mainFrame.url = () => url;
  for (const listener of frameListeners) listener(frame);
}

/** Records the 1-unit add of `variantId`, then its resolved outcome. */
export function addAndSettle(variantId = VARIANT): Script {
  return () => {
    recordAdd(variantId);
    recordOutcome("settled");
  };
}

/** Records the 1-unit add of the pinned variant, then its rejected outcome. */
export function addAndReject(): Script {
  return () => {
    recordAdd();
    recordOutcome("failed");
  };
}

/** Records only the 1-unit add of the pinned variant: no outcome. */
export function addOnly(): Script {
  return () => recordAdd();
}

/**
 * Records the 1-unit add of `variantId`, which resolves with one cart line, then one resolved
 * change of that line to each quantity in `quantities` (0 removes it).
 */
export function cartChanges(quantities = [2, 1, 0], variantId = VARIANT): Script {
  return () => {
    recordAdd(variantId);
    recordOutcome("settled", [{ id: CART_LINE_ID, quantity: 1 }]);
    for (const [index, quantity] of quantities.entries()) recordChange(`c-${index}`, quantity);
  };
}

/** Records each view in order. */
export function views(...list: View[]): Script {
  return () => {
    for (const view of list) recordView(view);
  };
}

/**
 * Records one collection update of `handle` with only `productFilter`, then its promise resolved
 * with `productsCount` loaded products.
 */
export function collectionUpdateAndSettle(
  handle: string,
  productFilter: RecordedFilter,
  productsCount: number,
): Script {
  return () => {
    recordCollectionUpdate(handle, productFilter);
    recordCollectionUpdateOutcome(productsCount);
  };
}

/** Records only one collection update of `handle` with `productFilter`: no outcome. */
export function collectionUpdateOnly(handle: string, productFilter: RecordedFilter): Script {
  return () => recordCollectionUpdate(handle, productFilter);
}

/** Records one collection update input of `handle` with only `productFilter`, as the page would. */
export function recordCollectionUpdate(handle: string, productFilter: RecordedFilter): void {
  calls.push("collection update");
  receive(collectionUpdate("u-1", handle, [productFilter]));
}

/** Records that the collection update promise resolved with `productsCount` loaded products. */
export function recordCollectionUpdateOutcome(productsCount: number): void {
  calls.push("update settled");
  receive(collectionUpdateSettled("u-1", productsCount));
}

/**
 * Records one search update for `query`, then its promise resolved with `totalCount` unless it is
 * `undefined`, then the search result card view and the product page view of `product`.
 */
export function searchAndOpen(query: string, product: string, totalCount?: number): Script {
  return () => {
    recordSearch(query);
    if (totalCount !== undefined) recordSearchOutcome(totalCount);
    recordView({ context: "search", product });
    recordView({ context: "page", product });
  };
}

/** Records one search update input for `query` in the current log, as the page would. */
export function recordSearch(query: string): void {
  calls.push("search");
  receive(searchUpdate("s-1", query));
}

/** Records that the search update promise resolved with `totalCount`. */
export function recordSearchOutcome(totalCount: number): void {
  calls.push("search settled");
  receive(searchSettled("s-1", totalCount));
}

/** Records one collection or product view in the current log, as the page would. */
export function recordView(view: View): void {
  if ("collection" in view) {
    calls.push(`collection view ${view.collection}`);
    receive(collectionView(view.collection));
    return;
  }
  calls.push(`product view ${view.context} ${view.product}`);
  receive(productView(view.context, view.product));
}

/** Records one 1-unit add input of `variantId` in the current log, as the page would. */
export function recordAdd(variantId = VARIANT): void {
  calls.push("add");
  receive(add("a-1", [{ merchandiseId: variantId, quantity: 1 }]));
}

/** Records the outcome of the add. A resolved outcome has a cart with `lines`. */
export function recordOutcome(
  phase: "settled" | "failed",
  lines: Array<{ id: string; quantity: number }> | null = null,
): void {
  calls.push(phase);
  receive(phase === "settled" ? settled("a-1", 0, { lines }) : failed("a-1"));
}

/** Records one change of `CART_LINE_ID` to `quantity` (0 removes it), and its resolved result. */
function recordChange(id: string, quantity: number): void {
  calls.push(`change ${quantity}`);
  receive(change(id, quantity, CART_LINE_ID));
  receive(settled(id, 0, { lines: quantity === 0 ? [] : [{ id: CART_LINE_ID, quantity }] }));
}

function receive(message: Message): void {
  current.receive(JSON.stringify(message));
}
