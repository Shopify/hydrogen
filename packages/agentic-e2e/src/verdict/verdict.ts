import type { RecordedStandardEvent } from "../shopify/standard-events.ts";

/** How long a verdict waits for the outcomes of the recorded events. */
export const EVENT_OUTCOME_WAIT_MS = 5_000;

export type Verdict =
  | { status: "pass"; reason: string }
  | { status: "fail"; reason: string }
  | { status: "indeterminate"; reason: string };

/** What every verdict reads. The pin of the test adds the rest. */
export type VerifyInput = {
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
