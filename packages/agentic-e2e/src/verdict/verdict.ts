import type { CheckoutNavigation } from "../browser/checkout-navigation.ts";
import type { RecordedStandardEvent } from "../shopify/standard-events.ts";

/** How long a verdict waits for the outcomes of the recorded events. */
export const EVENT_OUTCOME_WAIT_MS = 5_000;

/** How long the checkout verdict waits for a checkout navigation when none is recorded yet. */
export const CHECKOUT_NAVIGATION_WAIT_MS = 5_000;

export type Verdict =
  | { status: "pass"; reason: string }
  | { status: "fail"; reason: string }
  | { status: "indeterminate"; reason: string };

/** What the Standard Event verdicts read. The pin of the test adds the rest. */
export type VerifyEventsInput = {
  /** The live list of Standard Event messages. It can grow while the check runs. */
  events: readonly RecordedStandardEvent[];
  /** Receive order when the agent started. Earlier messages do not count. */
  agentStart: number;
  /**
   * The agent confirmed that it completed the task (a `done` action with `taskCompleted: true`).
   * Used only when the events cannot decide alone, such as when no add event was recorded.
   */
  agentCompleted: boolean;
  /**
   * Waits until `done()` is true, up to {@link EVENT_OUTCOME_WAIT_MS}, and ends on the
   * interrupt.
   */
  waitForOutcomes: (done: () => boolean) => Promise<void>;
};

/** What every verdict gets. Only the checkout verdict reads the fields after the events. */
export type VerifyInput = VerifyEventsInput & {
  /**
   * Resolves with the first checkout navigation of the main frame: at once when one is recorded,
   * else when one is recorded within {@link CHECKOUT_NAVIGATION_WAIT_MS} from after the confirmed
   * detach. `undefined` when none is recorded by then, and ends on the interrupt. Its token stays in
   * memory.
   */
  waitForCheckout: () => Promise<CheckoutNavigation | undefined>;
  /** The storefront URL of the run: the Storefront API is at its origin. */
  storefrontUrl: URL;
  /** The interrupt. It cancels a Storefront API request in flight. */
  interrupt: AbortSignal;
};

export function fail(reason: string): Verdict {
  return { status: "fail", reason };
}

/**
 * The verdict when the event that decides the test was not recorded: fail with `failReason` when
 * the agent confirmed completion, because the storefront dispatched no event for what the agent
 * reports. Else indeterminate with `indeterminateReason`.
 */
export function noEvent(
  agentCompleted: boolean,
  failReason: string,
  indeterminateReason: string,
): Verdict {
  if (agentCompleted) return fail(failReason);
  return { status: "indeterminate", reason: indeterminateReason };
}
