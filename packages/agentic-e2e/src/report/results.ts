import { redactKey } from "../agent/model-config.ts";
import type { AgentStep } from "../agent/stagehand-agent.ts";
import type { RunResult } from "../run.ts";
import type { Pinned } from "../tests.ts";

/** One test of a run, for `results.json`: its result and the agent steps that it recorded. */
export type SavedTest = {
  test: string;
  result: RunResult<Pinned>;
  /** The redacted steps of the agent run, in step order. Empty when the agent did not run. */
  steps: readonly AgentStep[];
};

/**
 * The content of `results.json`: one JSON array with the JSON result line of each test that
 * printed one, and, for a test whose agent ran, its `steps` (the step number and the agent's own
 * text only: no images, no tool inputs, no model config). The key is redacted again, as a last
 * guard.
 */
export function buildResults(tests: readonly SavedTest[], apiKey: string | undefined): string {
  const entries = tests.map(({ test, result, steps }) => {
    const line = { test, ...result };
    const agentRan = ("agent" in result && result.agent !== undefined) || steps.length > 0;
    return agentRan ? { ...line, steps: steps.map(({ step, text }) => ({ step, text })) } : line;
  });
  return `${redactKey(JSON.stringify(entries, null, 2), apiKey)}\n`;
}
