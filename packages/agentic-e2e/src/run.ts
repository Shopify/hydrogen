import type { Page } from "playwright-core";

import {
  needsInterview,
  runDebrief,
  shouldDebrief,
  type Debrief,
  type DebriefInput,
  type FrictionNote,
  type Interview,
} from "./agent/debrief.ts";
import type { ModelConfig } from "./agent/model-config.ts";
import type { ObjectiveInput } from "./agent/objective.ts";
import {
  attachStagehand,
  type AgentOutcome,
  type AgentStep,
  type StagehandAgent,
} from "./agent/stagehand-agent.ts";
import { errorMessage, untilAborted } from "./async.ts";
import {
  observeCheckoutNavigation,
  type CheckoutNavigation,
} from "./browser/checkout-navigation.ts";
import { createBrowserSession } from "./browser/session.ts";
import { recordScreenshots, type TestCapture } from "./report/capture.ts";
import type { Pin } from "./shopify/catalog.ts";
import { observeStandardEvents, type RecordedStandardEvent } from "./shopify/standard-events.ts";
import type { StorefrontContext } from "./shopify/storefront.ts";
import {
  CHECKOUT_NAVIGATION_WAIT_MS,
  EVENT_OUTCOME_WAIT_MS,
  type Verdict,
  type VerifyInput,
} from "./verdict/verdict.ts";

const NAVIGATION_DEADLINE_MS = 30_000;
const READY_TIMEOUT_MS = 15_000;

/**
 * The fields of a result whose agent run returned: the agent outcome, the friction notes of the
 * debrief, and, when the debrief also asked why the agent did not finish, its `interview`.
 * `friction` is absent when the debrief was not measured (it failed, an interrupt came, or the run
 * ended before the verdict), and `[]` when it found nothing. The debrief never changes the status.
 */
export type AgentFields = {
  agent: AgentOutcome;
  friction?: FrictionNote[];
  interview?: Interview;
};
type NoAgentFields = { agent?: never; friction?: never; interview?: never };

type Indeterminate<P> = {
  status: "indeterminate";
  reason: string;
  context?: StorefrontContext;
  pinned?: P;
} & (AgentFields | NoAgentFields);

type AgentRunResult =
  | ({ status: "pass" | "fail"; reason: string } & AgentFields)
  | ({ status: "indeterminate"; reason: string } & (AgentFields | NoAgentFields));

type StorefrontPin<P> =
  | { status: "pinned"; context: StorefrontContext; pinned: P }
  | { status: "skipped"; reason: string; context: StorefrontContext }
  | Indeterminate<P>;

/** Writes one stderr line without its line break: progress (only with `--json`) or a warning. */
export type Log = (line: string) => void;

/** The result of one test that pins `P`. The JSON result line adds the test name as its first key. */
export type RunResult<P> =
  | ({
      status: "pass" | "fail";
      reason: string;
      context: StorefrontContext;
      pinned: P;
    } & AgentFields)
  | { status: "skipped"; reason: string; context: StorefrontContext }
  | Indeterminate<P>;

/**
 * The steps that differ between tests, for a test that pins `P`. The browser and agent steps are
 * the same for every test.
 */
export type TestDefinition<P> = {
  /** The text of the test in the `Tests:` section of the help. */
  help: string;
  /** Pins the store data of the test in the active context. */
  pin: (url: URL, context: StorefrontContext, signal: AbortSignal) => Promise<Pin<P>>;
  /** The progress line of the pin, without the test name. */
  pinnedLine: (pinned: P) => string;
  /** The page that the browser opens before the agent starts. */
  startUrl: (storefrontUrl: URL, pinned: P) => URL;
  /** The task that the agent gets. */
  task: (input: ObjectiveInput<P>) => string;
  /** The `reason` of the agent outcome when the command stops the agent run. */
  stopReason: string;
  /**
   * True when the events at or after `agentStart`, or the first checkout navigation of the main
   * frame (`undefined` before one), decide the test. It is checked on each new event and when the
   * checkout navigation is recorded. The command then stops the agent run, once.
   */
  stopWhen: (
    events: readonly RecordedStandardEvent[],
    agentStart: number,
    checkout: CheckoutNavigation | undefined,
  ) => boolean;
  /** Decides the verdict from the recorded events or the checkout navigation. */
  verify: (input: VerifyInput, pinned: P) => Promise<Verdict>;
};

/**
 * Runs the test `test` with its `definition`: the pin, then the agent run, the verdict, and, with
 * `debrief`, the debrief. With `capture` (the journey report only), it also fills `capture` with
 * each step, its screenshot, and the final page. With `stepLog`, it adds each redacted agent step
 * to it as the step ends, without a screenshot.
 */
export async function runTest<P>(
  url: URL,
  test: string,
  definition: TestDefinition<P>,
  model: ModelConfig,
  readContext: () => Promise<StorefrontContext>,
  interrupt: AbortSignal,
  progress: Log,
  warn: Log,
  debrief: boolean,
  capture?: TestCapture,
  stepLog?: AgentStep[],
): Promise<RunResult<P>> {
  const storefront = await pinFromStorefront(
    url,
    test,
    definition,
    readContext,
    interrupt,
    progress,
  );
  if (storefront.status !== "pinned") return storefront;
  const { context, pinned } = storefront;
  const run = await runAgent(
    url,
    definition,
    context,
    pinned,
    model,
    interrupt,
    progress,
    warn,
    debrief,
    capture,
    stepLog,
  );
  // Two identical branches for type narrowing: pass and fail keep `agent` required.
  if (run.status === "indeterminate") {
    const { status, reason, ...agentFields } = run;
    return { status, reason, context, pinned, ...agentFields };
  }
  const { status, reason, ...agentFields } = run;
  return { status, reason, context, pinned, ...agentFields };
}

/**
 * Reads the active context, then pins the store data of `test` in it. No browser runs here. Each
 * request has Hydrogen's client deadline, and the interrupt cancels the request in flight.
 */
async function pinFromStorefront<P>(
  url: URL,
  test: string,
  definition: TestDefinition<P>,
  readContext: () => Promise<StorefrontContext>,
  interrupt: AbortSignal,
  progress: Log,
): Promise<StorefrontPin<P>> {
  let step = "Storefront API localization";
  try {
    const context = await untilAborted(readContext(), interrupt);
    progress(`Storefront API context: ${context.country} ${context.language}`);
    step = "Storefront API catalog pin";
    const pin = await untilAborted(definition.pin(url, context, interrupt), interrupt);
    if (pin.status === "skipped") {
      progress(`Skipped: ${pin.reason}`);
      return { status: "skipped", reason: pin.reason, context };
    }
    progress(`${definition.pinnedLine(pin.pinned)} for ${test}`);
    return { status: "pinned", context, pinned: pin.pinned };
  } catch (error) {
    if (interrupt.aborted) return indeterminate(errorMessage(interrupt.reason), progress);
    return indeterminate(`${step} failed: ${errorMessage(error)}`, progress);
  }
}

/**
 * Starts the browser, records Standard Events and checkout navigations and attaches Stagehand
 * before the first navigation, opens the test's `startUrl`, and runs its `task`. The test's
 * `stopWhen` stops the agent run. Then it confirms the Stagehand detach:
 * after that the agent cannot act, but a tool call already in progress at the stop can finish
 * before it. Then the test's `verify` decides the verdict from the recorded data, and, when that
 * data cannot decide alone, from whether the agent confirmed completion. With `debrief`, the
 * debrief then adds `friction` (and `interview`); an interrupt drops them. With `capture`, it
 * also records each step with a screenshot after it, and a screenshot of the final page. Always
 * detaches Stagehand and closes the browser before it returns.
 */
async function runAgent<P>(
  storefrontUrl: URL,
  definition: TestDefinition<P>,
  context: StorefrontContext,
  pinned: P,
  model: ModelConfig,
  interrupt: AbortSignal,
  progress: Log,
  warn: Log,
  debrief: boolean,
  capture: TestCapture | undefined,
  stepLog: AgentStep[] | undefined,
): Promise<AgentRunResult> {
  const url = definition.startUrl(storefrontUrl, pinned);
  progress(`Opening ${url.href}`);
  const starting = createBrowserSession(undefined, { signal: interrupt });
  let attaching: Promise<StagehandAgent> | undefined;
  let agentOutcome: AgentOutcome | undefined;
  // Only with the report: the step screenshots.
  let recorder: ReturnType<typeof recordScreenshots> | undefined;
  try {
    const session = await starting;
    const log = await untilAborted(observeStandardEvents(session.page), interrupt);
    const checkout = observeCheckoutNavigation(session.page);
    // The stop rule of the test stops the agent. This is separate from the interrupt. The recorder
    // drops a step screenshot that ends after the stop.
    const stop = new AbortController();
    // Before the first navigation, so that the recorder sees every popup.
    if (capture !== undefined) recorder = recordScreenshots(session.page, capture, stop.signal);
    attaching = attachStagehand(session.cdpUrl);
    const agent = await untilAborted(attaching, interrupt);
    await openPage(session.page, url, interrupt);
    progress("Running the agent task.");
    // Only events received from now on count.
    const agentStart = log.events.length;
    const decided = (): boolean => definition.stopWhen(log.events, agentStart, checkout.first);
    log.onceWhen(decided, () => stop.abort());
    checkout.onRecorded(() => {
      if (!stop.signal.aborted && decided()) stop.abort();
    });
    // The debrief also gets the task text.
    const task = definition.task({ pinned, context });
    // An early end (step limit, deadline, error) still goes to the verdict. An interrupt throws.
    const {
      outcome,
      steps,
      failed = false,
    } = await agent.run({
      page: session.page,
      task,
      model,
      interrupt,
      stop: stop.signal,
      stopReason: definition.stopReason,
      onStep: onEachStep(stepLog, recorder),
    });
    agentOutcome = outcome;
    progress(outcome.completed ? "The agent completed." : `The agent ended: ${outcome.reason}`);
    // Rejects when the release is not confirmed: the result is then indeterminate.
    await agent.detach();
    // An interrupt during the detach ends the run here: no wait.
    interrupt.throwIfAborted();
    const verdict = await untilAborted(
      definition.verify(
        {
          events: log.events,
          agentStart,
          agentCompleted: outcome.completed,
          // The 5-second limits start here, after the confirmed detach.
          waitForOutcomes: async (done) => log.waitFor(done, EVENT_OUTCOME_WAIT_MS, interrupt),
          waitForCheckout: async () =>
            checkout.waitForFirst(CHECKOUT_NAVIGATION_WAIT_MS, interrupt),
          storefrontUrl,
          interrupt,
        },
        pinned,
      ),
      interrupt,
    );
    // Only the status and the reason of the verdict reach the result.
    const result =
      verdict.status === "indeterminate"
        ? { ...indeterminate(verdict.reason, progress), agent: outcome }
        : { status: verdict.status, reason: verdict.reason, agent: outcome };
    // The report's screenshots, while the page is open. The debrief never gets them.
    await recorder?.finish(interrupt);
    if (!debrief) return result;
    // The verdict is final here. The test's own stop reason tells whether the command stopped the
    // agent, and an agent failure asks no interview. The debrief never turns the verdict into an
    // error.
    const askInterview = needsInterview(verdict.status, outcome, definition.stopReason, failed);
    const input = { model, task, outcome, verdict, steps, askInterview };
    const answer = await debriefOf(input, interrupt, progress, warn).catch(() => undefined);
    if (answer === undefined || interrupt.aborted) return result;
    return { ...result, ...answer };
  } catch (error) {
    return { ...indeterminate(errorMessage(error), progress), ...agentField(agentOutcome) };
  } finally {
    // A failed cleanup is reported, but it must not replace the result.
    await attaching
      ?.then(
        async (agent) => agent.detach(),
        () => undefined,
      )
      .catch((error: unknown) => {
        warn(`Cleanup failed: ${errorMessage(error)}`);
      });
    await starting
      .then(
        async (session) => session.close(),
        () => undefined,
      )
      .catch((error: unknown) => {
        warn(`Cleanup failed: ${errorMessage(error)}`);
      });
    // After a failed detach or an interrupt, the steps still get the screenshots that ended.
    await recorder?.settle();
  }
}

/** The `onStep` callback of the agent run: the step log and the report recorder, when present. */
function onEachStep(
  stepLog: AgentStep[] | undefined,
  recorder: ReturnType<typeof recordScreenshots> | undefined,
): ((step: AgentStep) => void) | undefined {
  if (stepLog === undefined) return recorder?.onStep;
  return (step) => {
    stepLog.push(step);
    recorder?.onStep(step);
  };
}

/**
 * The debrief of `input`, from text only: it takes no screenshot. `{ friction: [] }` with nothing
 * to ask. A debrief failure goes to `warn`: the debrief runs in every run, also without `--json`.
 */
async function debriefOf(
  input: DebriefInput,
  interrupt: AbortSignal,
  progress: Log,
  warn: Log,
): Promise<Debrief | undefined> {
  if (!shouldDebrief(input.steps, input.askInterview)) return { friction: [] };
  if (interrupt.aborted) return undefined;
  progress("Running the debrief.");
  return runDebrief({ ...input, interrupt, log: warn });
}

/** Navigates in code, then waits until the page can be observed. Throws when it cannot. */
async function openPage(page: Page, url: URL, interrupt: AbortSignal): Promise<void> {
  const deadline = AbortSignal.timeout(NAVIGATION_DEADLINE_MS);
  const signal = AbortSignal.any([interrupt, deadline]);
  try {
    const response = await untilAborted(
      page.goto(url.href, { waitUntil: "domcontentloaded", timeout: NAVIGATION_DEADLINE_MS }),
      signal,
    );
    const status = response?.status();
    if (status !== undefined && status >= 400) throw new Error(`HTTP ${status}`);
  } catch (error) {
    interrupt.throwIfAborted();
    if (deadline.aborted) {
      throw new Error(`Navigation did not finish in ${NAVIGATION_DEADLINE_MS} ms.`, {
        cause: error,
      });
    }
    throw error;
  }
  try {
    await untilAborted(
      page.waitForFunction(isPageObservable, undefined, { timeout: READY_TIMEOUT_MS }),
      interrupt,
    );
  } catch (error) {
    interrupt.throwIfAborted();
    throw new Error(`Page did not become observable in ${READY_TIMEOUT_MS} ms.`, { cause: error });
  }
}

/** Runs in the page: `<body>` exists, is not hidden, and has content. */
function isPageObservable(): boolean {
  const body = document.body;
  if (!(body instanceof HTMLElement) || body.childElementCount === 0) return false;
  const style = getComputedStyle(body);
  return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0;
}

/** Writes the progress line of an `indeterminate` result, and returns the result. */
export function indeterminate(
  reason: string,
  progress: Log,
): { status: "indeterminate"; reason: string } {
  progress(`Indeterminate: ${reason}`);
  return { status: "indeterminate", reason };
}

function agentField(agent: AgentOutcome | undefined): { agent: AgentOutcome } | NoAgentFields {
  return agent === undefined ? {} : { agent };
}
