import assert from "node:assert/strict";

import type { AgentResult } from "@browserbasehq/stagehand";
import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import type { ModelConfig } from "./model-config.ts";
import { attachStagehand, confirmsCompletion, type AgentStep } from "./stagehand-agent.ts";

type Step = {
  text: string;
  toolCalls: Array<{ toolName: string; input: unknown }>;
  toolResults?: unknown[];
};
type ExecuteOptions = {
  signal: AbortSignal;
  maxSteps: number;
  callbacks: { onStepFinish: (step: Step) => void };
};

// A fake SDK: `agent().execute()` only records its options and never settles on its own.
const sdk = vi.hoisted(() => ({
  execute: vi.fn<(options: ExecuteOptions) => Promise<unknown>>(),
}));
vi.mock("@browserbasehq/stagehand", () => ({
  Stagehand: class {
    context = { close: async () => undefined };
    async init() {}
    async close() {}
    agent() {
      return { execute: sdk.execute };
    }
  },
}));

const MODEL: ModelConfig = {
  modelName: "anthropic/claude-haiku-5-5",
  apiKey: "sk-test",
  baseURL: "http://127.0.0.1:1/v1",
  headers: {},
};
const PAGE = {} as Page;
const STOP_REASON = "Stopped by the command after the add event.";

/**
 * Starts a run whose SDK call never ends, and resolves once the SDK call started. `onExecute` runs
 * in the SDK call first, for example to finish steps.
 */
async function startRun({
  interrupt,
  stop,
  stopReason = STOP_REASON,
  onExecute,
  onStep,
}: {
  interrupt: AbortSignal;
  stop: AbortSignal;
  stopReason?: string;
  onExecute?: (options: ExecuteOptions) => void;
  onStep?: (step: AgentStep) => void;
}) {
  const { promise: started, resolve } = Promise.withResolvers<AbortSignal>();
  sdk.execute.mockImplementation(async (options) => {
    onExecute?.(options);
    resolve(options.signal);
    return new Promise(() => undefined);
  });
  const agent = await attachStagehand("ws://browser");
  const running = agent.run({
    page: PAGE,
    task: "Add it.",
    model: MODEL,
    interrupt,
    stop,
    stopReason,
    ...(onStep === undefined ? {} : { onStep }),
  });
  return { running, sdkSignal: await started };
}

describe("StagehandAgent.run", () => {
  it("returns the stop reason of the run input at once when the stop signal aborts, and does not throw", async () => {
    const stop = new AbortController();
    // Neither stop constant: a hard-coded reason fails.
    const { running, sdkSignal } = await startRun({
      interrupt: new AbortController().signal,
      stop: stop.signal,
      stopReason: "Stopped by the test.",
    });

    stop.abort();

    // No `message`: Stagehand returned no result.
    await expect(running).resolves.toStrictEqual({
      outcome: { completed: false, reason: "Stopped by the test." },
      steps: [],
    });
    // The SDK receives the stop through its own signal.
    expect(sdkSignal.aborted).toBe(true);
  });

  it("still rejects with the interrupt reason when the interrupt aborts", async () => {
    const interrupt = new AbortController();
    const { running } = await startRun({
      interrupt: interrupt.signal,
      stop: new AbortController().signal,
    });

    interrupt.abort(new Error("Interrupted by SIGINT."));

    await expect(running).rejects.toThrow("Interrupted by SIGINT.");
  });

  it("reports the step limit with the final message when all 20 steps call a tool that is not done", async () => {
    sdk.execute.mockImplementation(async ({ callbacks }) => {
      for (let step = 0; step < 20; step += 1) {
        callbacks.onStepFinish({ text: "", toolCalls: [{ toolName: "act", input: {} }] });
      }
      return result({ message: "Still looking for the button." });
    });

    const { outcome } = await runToEnd();

    expect(sdk.execute.mock.lastCall?.[0].maxSteps).toBe(20);
    expect(outcome).toStrictEqual({
      completed: false,
      reason: "The agent reached the 20-step limit.",
      message: "Still looking for the button.",
    });
  });

  it("reports a result without a done action as not confirmed, with the redacted final message", async () => {
    sdk.execute.mockResolvedValue(
      result({ actions: [], message: `The button is disabled. Key: ${MODEL.apiKey}` }),
    );

    await expect(outcomeOfRun()).resolves.toStrictEqual({
      completed: false,
      reason: "The agent did not confirm that it completed the task.",
      message: "The button is disabled. Key: [redacted]",
    });
  });

  it("reports a failure result with the redacted final message, marked as failed", async () => {
    sdk.execute.mockResolvedValue(
      result({ message: `Failed to execute task: invalid x-api-key: ${MODEL.apiKey}` }),
    );

    await expect(runToEnd()).resolves.toStrictEqual({
      outcome: {
        completed: false,
        reason: "The agent failed: invalid x-api-key: [redacted]",
        message: "Failed to execute task: invalid x-api-key: [redacted]",
      },
      failed: true,
      steps: [],
    });
  });

  it("reports a thrown error without a message, marked as failed", async () => {
    sdk.execute.mockRejectedValue(new Error(`model down for ${MODEL.apiKey}`));

    await expect(runToEnd()).resolves.toStrictEqual({
      outcome: { completed: false, reason: "The agent failed: model down for [redacted]" },
      failed: true,
      steps: [],
    });
  });

  it("keeps the model's own text of each step, redacted, and not the tool arguments or results", async () => {
    sdk.execute.mockImplementation(async ({ callbacks }) => {
      callbacks.onStepFinish({
        text: `I will click Add to cart. Key: ${MODEL.apiKey}`,
        toolCalls: [{ toolName: "act", input: { action: "click the Add to cart button" } }],
        toolResults: [{ output: "Page text: Error 500" }],
      });
      callbacks.onStepFinish({ text: "", toolCalls: [{ toolName: "scroll", input: {} }] });
      callbacks.onStepFinish({
        text: "  ",
        toolCalls: [
          { toolName: "think", input: { reasoning: "The first click did not work." } },
          { toolName: "navback", input: { reasoningText: "Wrong page." } },
        ],
      });
      callbacks.onStepFinish({
        text: "",
        toolCalls: [
          { toolName: "done", input: { reasoning: "Added 1 unit.", taskComplete: true } },
        ],
      });
      return result({ actions: [{ type: "done", taskCompleted: true }], message: "Added." });
    });

    await expect(runToEnd()).resolves.toStrictEqual({
      outcome: { completed: true, summary: "Added." },
      steps: [
        {
          step: 1,
          text: "I will click Add to cart. Key: [redacted]",
          actions: ["act: click the Add to cart button"],
        },
        // No text and no reasoning argument: an empty text.
        { step: 2, text: "", actions: ["scroll"] },
        {
          step: 3,
          text: "The first click did not work.\nWrong page.",
          actions: ["think", "navback"],
        },
        { step: 4, text: "Added 1 unit.", actions: ["done"] },
      ],
    });
  });

  it("keeps the steps so far when the stop signal aborts, and not a step after the return", async () => {
    const stop = new AbortController();
    let finishStep: ((step: Step) => void) | undefined;
    const { running } = await startRun({
      interrupt: new AbortController().signal,
      stop: stop.signal,
      onExecute: ({ callbacks }) => {
        finishStep = callbacks.onStepFinish;
        callbacks.onStepFinish({ text: "Let me try again.", toolCalls: [] });
      },
    });

    stop.abort();
    const run = await running;
    assert(finishStep, "The SDK call got no step callback.");
    finishStep({ text: "A late step.", toolCalls: [] });

    expect(run).toStrictEqual({
      outcome: { completed: false, reason: STOP_REASON },
      steps: [{ step: 1, text: "Let me try again.", actions: [] }],
    });
  });

  it("reports each step to onStep until the run returns", async () => {
    const stop = new AbortController();
    const onStep = vi.fn();
    let finishStep: ((step: Step) => void) | undefined;
    const { running } = await startRun({
      interrupt: new AbortController().signal,
      stop: stop.signal,
      onStep,
      onExecute: ({ callbacks }) => {
        finishStep = callbacks.onStepFinish;
        callbacks.onStepFinish({ text: "One.", toolCalls: [] });
        callbacks.onStepFinish({ text: "", toolCalls: [] });
      },
    });

    // Called synchronously, step by step, before the run returns.
    expect(onStep.mock.calls).toEqual([
      [{ step: 1, text: "One.", actions: [] }],
      [{ step: 2, text: "", actions: [] }],
    ]);
    stop.abort();
    await running;
    assert(finishStep, "The SDK call got no step callback.");
    finishStep({ text: "A late step.", toolCalls: [] });
    expect(onStep).toHaveBeenCalledTimes(2);
  });

  it("keeps the run result when onStep throws", async () => {
    const stop = new AbortController();
    const { running } = await startRun({
      interrupt: new AbortController().signal,
      stop: stop.signal,
      onStep: () => {
        throw new Error("Report failed.");
      },
      onExecute: ({ callbacks }) => {
        callbacks.onStepFinish({ text: "One.", toolCalls: [] });
      },
    });

    stop.abort();

    await expect(running).resolves.toStrictEqual({
      outcome: { completed: false, reason: STOP_REASON },
      steps: [{ step: 1, text: "One.", actions: [] }],
    });
  });

  it("keeps one redacted caption for each tool call, with plain captions for the tools that only read the page", async () => {
    sdk.execute.mockImplementation(async ({ callbacks }) => {
      callbacks.onStepFinish({
        text: "",
        toolCalls: [
          { toolName: "act", input: { action: `click   the Add to cart\nbutton ${MODEL.apiKey}` } },
          { toolName: "type", input: { describe: "the email field", text: "secret@example.com" } },
          { toolName: "keys", input: { method: "type", value: "secret@example.com" } },
          { toolName: "keys", input: { method: "press", value: "Enter" } },
          { toolName: "ariaTree", input: {} },
          { toolName: "screenshot", input: {} },
          { toolName: "wait", input: { timeMs: 1500 } },
          { toolName: "think", input: { reasoning: "Plan." } },
        ],
      });
      return result({ actions: [{ type: "done", taskCompleted: true }], message: "Added." });
    });

    const { steps } = await runToEnd();

    expect(steps[0]?.actions).toEqual([
      "act: click the Add to cart button [redacted]",
      "type: the email field",
      // The typed text is never in a caption.
      "keys: type",
      "keys: Enter",
      "read the page text",
      "looked at the page",
      "waited 1.5s",
      "think",
    ]);
  });

  it.each([
    { timeMs: 1500, caption: "waited 1.5s" },
    { timeMs: 250, caption: "waited 0.25s" },
    { timeMs: 0, caption: "waited 0s" },
    { timeMs: Number.NaN, caption: "wait" },
    { timeMs: Number.POSITIVE_INFINITY, caption: "wait" },
    { timeMs: Number.NEGATIVE_INFINITY, caption: "wait" },
    { timeMs: -20_000, caption: "wait" },
    { timeMs: "1500", caption: "wait" },
  ])("captions a wait of $timeMs ms as $caption", async ({ timeMs, caption }) => {
    sdk.execute.mockImplementation(async ({ callbacks }) => {
      callbacks.onStepFinish({ text: "", toolCalls: [{ toolName: "wait", input: { timeMs } }] });
      return result({ actions: [{ type: "done", taskCompleted: true }], message: "Done." });
    });

    const { steps } = await runToEnd();

    expect(steps[0]?.actions).toEqual([caption]);
  });

  it("keeps the steps so far when the SDK throws", async () => {
    sdk.execute.mockImplementation(async ({ callbacks }) => {
      callbacks.onStepFinish({ text: "There is an error banner.", toolCalls: [] });
      throw new Error("model down");
    });

    await expect(runToEnd()).resolves.toStrictEqual({
      outcome: { completed: false, reason: "The agent failed: model down" },
      failed: true,
      steps: [{ step: 1, text: "There is an error banner.", actions: [] }],
    });
  });

  it("returns the deadline outcome and the steps so far when the 180000 ms deadline aborts", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      const { running } = await startRun({
        interrupt: new AbortController().signal,
        stop: new AbortController().signal,
        onExecute: ({ callbacks }) => {
          callbacks.onStepFinish({ text: "The page is slow.", toolCalls: [] });
        },
      });
      expect(timeout).toHaveBeenCalledWith(180_000);

      deadline.abort();

      await expect(running).resolves.toStrictEqual({
        outcome: { completed: false, reason: "The agent did not finish in 180000 ms." },
        steps: [{ step: 1, text: "The page is slow.", actions: [] }],
      });
    } finally {
      timeout.mockRestore();
    }
  });
});

/** Runs the task once with signals that never abort. */
async function runToEnd() {
  const agent = await attachStagehand("ws://browser");
  return agent.run({
    page: PAGE,
    task: "Add it.",
    model: MODEL,
    interrupt: new AbortController().signal,
    stop: new AbortController().signal,
    stopReason: STOP_REASON,
  });
}

async function outcomeOfRun() {
  return (await runToEnd()).outcome;
}

function result(overrides: Partial<AgentResult>): AgentResult {
  return { success: true, completed: true, message: "Done.", actions: [], ...overrides };
}

describe("confirmsCompletion", () => {
  it("accepts a done action with taskCompleted: true", () => {
    const actions = [
      { type: "scroll", taskCompleted: false },
      { type: "done", taskCompleted: true },
    ];

    expect(confirmsCompletion(result({ actions }))).toBe(true);
  });

  it("rejects the SDK completed flag without a done action", () => {
    // Stagehand 3.7.3 sets `completed` when its final `done` call fails.
    expect(
      confirmsCompletion(result({ actions: [{ type: "scroll", taskCompleted: false }] })),
    ).toBe(false);
  });

  it("rejects a done action without taskCompleted: true", () => {
    expect(confirmsCompletion(result({ actions: [{ type: "done", taskCompleted: false }] }))).toBe(
      false,
    );
    expect(confirmsCompletion(result({ actions: [{ type: "done" }] }))).toBe(false);
  });

  it("rejects taskCompleted: true on an action that is not done", () => {
    expect(confirmsCompletion(result({ actions: [{ type: "scroll", taskCompleted: true }] }))).toBe(
      false,
    );
  });
});
