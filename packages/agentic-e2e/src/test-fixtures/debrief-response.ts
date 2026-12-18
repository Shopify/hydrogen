import { expect, vi } from "vitest";

import type { AgentOutcome } from "../agent/stagehand-agent.ts";

/** A step-limit end: the agent ran by itself to its end, so the debrief also asks the interview. */
export const STEP_LIMIT: AgentOutcome = {
  completed: false,
  reason: "The agent reached the 20-step limit.",
  message: "I could not find the Add to cart button.",
};

/**
 * A Messages API response whose text is the debrief answer. `outcome` is the model's key for the
 * interview.
 */
export function debriefResponse(answer: { friction: unknown; outcome?: unknown }): Response {
  return new Response(
    JSON.stringify({
      type: "message",
      content: [{ type: "text", text: JSON.stringify(answer) }],
    }),
    { headers: { "content-type": "application/json" } },
  );
}

/** A debrief request body with one text block only: no image and no other block. */
export const TEXT_ONLY_DEBRIEF = {
  model: expect.any(String),
  max_tokens: expect.any(Number),
  messages: [{ role: "user", content: [{ type: "text", text: expect.any(String) }] }],
};

/** The parsed body of the first request to the stubbed `fetch`: the debrief request. */
export function sentDebriefBody(): unknown {
  return JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body));
}
