import { afterEach, describe, expect, it, vi } from "vitest";

import { debriefResponse, STEP_LIMIT } from "../test-fixtures/debrief-response.ts";
import {
  buildDebriefRequest,
  DEBRIEF_TIMEOUT_MS,
  MAX_FRICTION_NOTES,
  needsInterview,
  parseDebriefAnswer,
  runDebrief,
  type DebriefInput,
} from "./debrief.ts";
import type { ModelConfig } from "./model-config.ts";
import type { AgentOutcome } from "./stagehand-agent.ts";

const KEY = "sk-debrief-key";
const MODEL: ModelConfig = {
  modelName: "anthropic/claude-haiku-5-5",
  apiKey: KEY,
  baseURL: "https://proxy.example/apis/anthropic/v1",
  headers: { "Shopify-Usage-Tag": "agentic-e2e" },
};
const INPUT: DebriefInput = {
  model: MODEL,
  task: "Add exactly 1 unit of that variant to the cart.",
  outcome: { completed: false, reason: "Stopped by the command after the add event." },
  verdict: { status: "pass", reason: "One add event held exactly 1 unit." },
  steps: [
    { step: 1, text: "I click Add to cart.", actions: [] },
    { step: 2, text: "The cart still reads 0, so I try the increase control again.", actions: [] },
  ],
  askInterview: false,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A step-limit run: the debrief also asks the interview. */
const INTERVIEW_INPUT: DebriefInput = {
  ...INPUT,
  outcome: STEP_LIMIT,
  verdict: { status: "indeterminate", reason: "No add Standard Event was recorded." },
  askInterview: true,
};
/** The stop reason of the test in the `needsInterview` cases. */
const STOP_REASON = "Stopped by the command after the decisive event.";

describe("needsInterview", () => {
  it.each<{
    case: string;
    status: "pass" | "fail" | "indeterminate";
    outcome: AgentOutcome;
    agentFailed?: boolean;
    expected: boolean;
  }>([
    { case: "the step limit", status: "indeterminate", outcome: STEP_LIMIT, expected: true },
    {
      case: "a claimed completion with no cart event",
      status: "fail",
      outcome: { completed: true, summary: "Added." },
      expected: true,
    },
    {
      case: "a pass",
      status: "pass",
      outcome: { completed: true, summary: "Added." },
      expected: false,
    },
    {
      case: "a stop by the test's stop rule",
      status: "fail",
      outcome: { completed: false, reason: STOP_REASON },
      expected: false,
    },
    {
      case: "an agent failure",
      status: "indeterminate",
      outcome: { completed: false, reason: "The agent failed: model down" },
      agentFailed: true,
      expected: false,
    },
  ])("is $expected for $case ($status)", ({ status, outcome, agentFailed = false, expected }) => {
    expect(needsInterview(status, outcome, STOP_REASON, agentFailed)).toBe(expected);
  });
});

describe("buildDebriefRequest", () => {
  it("posts to the Messages API with the bare model ID, the key, the version, and the extra headers, and no tools", () => {
    const { url, init } = buildDebriefRequest(INPUT);

    expect(url).toBe("https://proxy.example/apis/anthropic/v1/messages");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "Shopify-Usage-Tag": "agentic-e2e",
      "content-type": "application/json",
      "x-api-key": KEY,
      "anthropic-version": "2023-06-01",
    });
    const body = requestBody(INPUT);
    expect(body).toMatchObject({ model: "claude-haiku-5-5", max_tokens: 1_000 });
    expect(body).not.toHaveProperty("tools");
    expect(body).not.toHaveProperty("system");
  });

  it.each([
    { case: "the friction only", input: INPUT },
    { case: "the interview", input: INTERVIEW_INPUT },
    { case: "the interview with no step text", input: { ...INTERVIEW_INPUT, steps: [] } },
  ])("sends one text block and nothing else for $case", ({ input }) => {
    expect(requestBody(input)).toStrictEqual({
      model: "claude-haiku-5-5",
      max_tokens: 1_000,
      messages: [{ role: "user", content: [{ type: "text", text: expect.any(String) }] }],
    });
  });

  it("asks the interview from the text of the run only, also with no step text", () => {
    const text = requestBody({ ...INTERVIEW_INPUT, steps: [] }).messages[0]?.content[0]?.text;

    expect(text).toContain("The agent's own notes from its steps:\n(none)");
    expect(text).toContain("Do not guess what the page showed.");
    expect(text).not.toMatch(/screenshot|image|attached/i);
  });

  it.each([
    {
      case: "an agent that did not finish",
      outcome: STEP_LIMIT,
      asks: "Also decide why the agent did not finish:",
    },
    {
      case: "an agent that reported that it finished",
      outcome: { completed: true, summary: "Added." } satisfies AgentOutcome,
      asks: "The agent reported that it finished, but the test did not pass. Decide why:",
    },
  ])("asks the interview question that fits $case", ({ outcome, asks }) => {
    const text = requestBody({ ...INTERVIEW_INPUT, outcome }).messages[0]?.content[0]?.text;

    expect(text).toContain(asks);
    expect(text?.match(/decide why/gi)).toHaveLength(1);
  });

  it("sends only the steps with text", () => {
    const steps = [
      { step: 1, text: "", actions: ["scroll: down"] },
      { step: 2, text: "I wait for the cart.", actions: ["act: open the cart"] },
    ];

    const text = requestBody({ ...INPUT, steps }).messages[0]?.content[0]?.text;

    expect(text).not.toContain("Step 1:");
    expect(text).toContain("Step 2: I wait for the cart.");
    // The step text only: not the report's tool captions.
    expect(text).not.toContain("act: open the cart");
  });
});

describe("parseDebriefAnswer", () => {
  const NOTES = '{"friction":[{"step":2,"note":"The cart did not update at once."}]}';

  it.each([
    ["plain JSON", NOTES],
    ["JSON with whitespace", `\n  ${NOTES}  \n`],
    ["a json fence", `\`\`\`json\n${NOTES}\n\`\`\``],
    ["a JSON fence", `\`\`\`JSON\n${NOTES}\n\`\`\``],
    ["a fence with a space before its tag", `\`\`\` json\n${NOTES}\n\`\`\``],
    ["a fence with another tag", `\`\`\`javascript\n${NOTES}\n\`\`\``],
    ["a bare fence", `\`\`\`\n${NOTES}\n\`\`\``],
  ])("reads %s", (_name, text) => {
    expect(notesOf(answer(text))).toEqual([{ step: 2, note: "The cart did not update at once." }]);
  });

  it("reads an empty list, a null step, and trims each note", () => {
    expect(notesOf(answer('{"friction":[]}'))).toEqual([]);
    expect(
      notesOf(answer('{"friction":[{"step":null,"note":"  An overlay was in the way. "}]}')),
    ).toEqual([{ step: null, note: "An overlay was in the way." }]);
  });

  it("reads the first text block", () => {
    const body = {
      content: [
        { type: "thinking" },
        { type: "text", text: NOTES },
        { type: "text", text: "Ignored." },
      ],
    };

    expect(notesOf(body)).toHaveLength(1);
  });

  it.each([
    ["bad JSON", answer('{"friction":[')],
    ["text with no JSON object", answer("Nothing went wrong.")],
    ["JSON with text around it", answer(`Here is the list:\n${NOTES}\nI hope this helps.`)],
    ["no friction list", answer('{"notes":[]}')],
    ["a list that is not a list", answer('{"friction":"none"}')],
    ["no text block", { content: [{ type: "tool_use" }] }],
    ["an error body", { type: "error", error: { message: "overloaded" } }],
    ["no body", null],
  ])("gives undefined for %s", (_name, body) => {
    expect(notesOf(body)).toBeUndefined();
  });

  it("checks each note on its own: drops a note without text, and gives null for a bad step", () => {
    const text = JSON.stringify({
      friction: [
        { step: 1, note: "  " },
        { step: "2", note: "A step that is a string." },
        { step: 0, note: "A step of 0." },
        { step: 1.5, note: "A step that is not an integer." },
        "not an object",
        { step: 3 },
        { step: 4, note: "A good note." },
      ],
    });

    expect(notesOf(answer(text))).toEqual([
      { step: null, note: "A step that is a string." },
      { step: null, note: "A step of 0." },
      { step: null, note: "A step that is not an integer." },
      { step: 4, note: "A good note." },
    ]);
  });

  it("keeps only the first valid notes, up to the limit that the prompt gives", () => {
    const notes = Array.from({ length: MAX_FRICTION_NOTES + 2 }, (_, index) => ({
      step: index + 1,
      note: `Note ${index + 1}.`,
    }));
    const text = JSON.stringify({ friction: [{ step: 1, note: " " }, ...notes] });

    expect(notesOf(answer(text))).toEqual(notes.slice(0, MAX_FRICTION_NOTES));
    expect(requestBody(INPUT).messages[0]?.content[0]?.text).toContain(
      `Give at most ${MAX_FRICTION_NOTES} moments`,
    );
  });

  it("reads an answer that stopped at max_tokens when its JSON is complete, and not when it is cut", () => {
    const complete = { ...answer(NOTES), stop_reason: "max_tokens" };
    const cut = {
      ...answer(
        '{"friction":[{"step":2,"note":"The cart did not update at once."},{"step":3,"note":"The si',
      ),
      stop_reason: "max_tokens",
    };

    expect(notesOf(complete)).toHaveLength(1);
    expect(notesOf(cut)).toBeUndefined();
  });

  it("redacts the key in each note", () => {
    const text = JSON.stringify({ friction: [{ step: 1, note: `The page shows ${KEY}.` }] });

    expect(notesOf(answer(text))).toEqual([{ step: 1, note: "The page shows [redacted]." }]);
  });
});

describe("parseDebriefAnswer with the interview", () => {
  const WITH_OUTCOME =
    '{"friction":[{"step":3,"note":"A size dialog stayed open."}],"outcome":{"status":"blocked","reason":"A dialog covered the Add to cart button."}}';

  it("reads the model's outcome as the interview when it was asked for", () => {
    expect(parseDebriefAnswer(answer(WITH_OUTCOME), KEY, true)).toEqual({
      friction: [{ step: 3, note: "A size dialog stayed open." }],
      interview: { status: "blocked", reason: "A dialog covered the Add to cart button." },
    });
  });

  it("leaves out an interview that was not asked for", () => {
    expect(parseDebriefAnswer(answer(WITH_OUTCOME), KEY, false)).toEqual({
      friction: [{ step: 3, note: "A size dialog stayed open." }],
    });
  });

  it.each([
    ["no outcome", '{"friction":[]}'],
    ["a wrong status", '{"friction":[],"outcome":{"status":"broken","reason":"x"}}'],
    ["an empty reason", '{"friction":[],"outcome":{"status":"gave-up","reason":"  "}}'],
    ["an outcome that is not an object", '{"friction":[],"outcome":"blocked"}'],
  ])("keeps the friction and leaves out the interview for %s", (_name, text) => {
    expect(parseDebriefAnswer(answer(text), KEY, true)).toEqual({ friction: [] });
  });

  it("gives undefined when the friction list is not valid, also with a valid outcome", () => {
    expect(
      parseDebriefAnswer(
        answer('{"friction":"none","outcome":{"status":"gave-up","reason":"Out of steps."}}'),
        KEY,
        true,
      ),
    ).toBeUndefined();
  });

  it("trims and redacts the reason", () => {
    const keyed = JSON.stringify({
      friction: [],
      outcome: { status: "blocked", reason: `  The page shows ${KEY}.  ` },
    });

    expect(parseDebriefAnswer(answer(keyed), KEY, true)?.interview).toEqual({
      status: "blocked",
      reason: "The page shows [redacted].",
    });
  });
});

describe("runDebrief", () => {
  it("sends the request with the interrupt and deadline signal, and gives the friction and the interview", async () => {
    const fetch = vi.fn(async () =>
      debriefResponse({
        friction: [{ step: 1, note: "An error banner." }],
        outcome: { status: "gave-up", reason: "It ran out of steps." },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const log = vi.fn();

    await expect(
      runDebrief({ ...INTERVIEW_INPUT, interrupt: new AbortController().signal, log }),
    ).resolves.toEqual({
      friction: [{ step: 1, note: "An error banner." }],
      interview: { status: "gave-up", reason: "It ran out of steps." },
    });

    expect(timeout).toHaveBeenCalledWith(DEBRIEF_TIMEOUT_MS);
    expect(fetch).toHaveBeenCalledWith(
      "https://proxy.example/apis/anthropic/v1/messages",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(log).not.toHaveBeenCalled();
  });

  it("gives null as the step of a note about a step that was not sent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        debriefResponse({
          friction: [
            { step: 2, note: "A sent step." },
            { step: 9, note: "A step outside the run." },
          ],
        }),
      ),
    );

    await expect(
      runDebrief({ ...INPUT, interrupt: new AbortController().signal, log: vi.fn() }),
    ).resolves.toEqual({
      friction: [
        { step: 2, note: "A sent step." },
        { step: null, note: "A step outside the run." },
      ],
    });
  });

  it("gives friction [] for an interview-only request, whatever the model answers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        debriefResponse({
          friction: [{ step: null, note: "A guess without step text." }],
          outcome: { status: "gave-up", reason: "It ran out of steps." },
        }),
      ),
    );

    await expect(
      runDebrief({
        ...INTERVIEW_INPUT,
        steps: [],
        interrupt: new AbortController().signal,
        log: vi.fn(),
      }),
    ).resolves.toEqual({
      friction: [],
      interview: { status: "gave-up", reason: "It ran out of steps." },
    });
  });

  it("aborts the request with the reason of the interrupt", async () => {
    const interrupt = new AbortController();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        signal = init.signal ?? undefined;
        interrupt.abort(new Error("Interrupted by SIGINT."));
        throw new Error("aborted");
      }),
    );

    await runDebrief({ ...INPUT, interrupt: interrupt.signal, log: vi.fn() });

    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toEqual(new Error("Interrupted by SIGINT."));
  });

  it.each([
    {
      name: "an HTTP error",
      fetch: async () => new Response(`{"error":"bad key ${KEY}"}`, { status: 401 }),
      line: "Debrief failed: HTTP 401.",
    },
    {
      name: "a network error",
      fetch: async () => Promise.reject(new Error(`connect failed ${KEY}`)),
      line: "Debrief failed: the request failed or timed out.",
    },
    {
      name: "a body that is not JSON",
      fetch: async () => new Response("<html>"),
      line: "Debrief failed: the answer was not the expected JSON.",
    },
    {
      name: "an answer of the wrong shape",
      fetch: async () => debriefResponse({ friction: "none" }),
      line: "Debrief failed: the answer was not the expected JSON.",
    },
  ])("gives undefined and one short line for $name", async ({ fetch, line }) => {
    vi.stubGlobal("fetch", vi.fn(fetch));
    const log = vi.fn();

    await expect(
      runDebrief({ ...INPUT, interrupt: new AbortController().signal, log }),
    ).resolves.toBeUndefined();

    expect(log.mock.calls).toEqual([[line]]);
  });

  it.each([
    {
      name: "before the response",
      fetch: (deadline: AbortController) => async () => {
        deadline.abort();
        throw new Error("aborted");
      },
    },
    {
      name: "while the body is read",
      fetch: (deadline: AbortController) => async () =>
        ({
          ok: true,
          json: async () => {
            deadline.abort();
            throw new Error("aborted");
          },
        }) as unknown as Response,
    },
  ])(
    "gives undefined and one line when the 60-second limit ends the request $name",
    async ({ fetch }) => {
      const deadline = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      vi.stubGlobal("fetch", vi.fn(fetch(deadline)));
      const log = vi.fn();

      await expect(
        runDebrief({ ...INPUT, interrupt: new AbortController().signal, log }),
      ).resolves.toBeUndefined();

      expect(log.mock.calls).toEqual([["Debrief failed: the request failed or timed out."]]);
    },
  );

  it.each([
    {
      name: "during the request",
      fetch: (interrupt: AbortController) => async () => {
        interrupt.abort(new Error("Interrupted by SIGINT."));
        throw new Error("aborted");
      },
    },
    {
      name: "after the response, before the answer is read",
      fetch: (interrupt: AbortController) => async () =>
        ({
          ok: true,
          json: async () => {
            interrupt.abort(new Error("Interrupted by SIGINT."));
            return JSON.parse(await debriefResponse({ friction: [] }).text()) as unknown;
          },
        }) as unknown as Response,
    },
  ])("gives undefined and no line after an interrupt $name", async ({ fetch }) => {
    const interrupt = new AbortController();
    vi.stubGlobal("fetch", vi.fn(fetch(interrupt)));
    const log = vi.fn();

    await expect(
      runDebrief({ ...INPUT, interrupt: interrupt.signal, log }),
    ).resolves.toBeUndefined();

    expect(log).not.toHaveBeenCalled();
  });
});

type Body = {
  model: string;
  max_tokens: number;
  messages: Array<{ role: string; content: Array<{ type: string; text: string }> }>;
};

function requestBody(input: DebriefInput): Body {
  return JSON.parse(buildDebriefRequest(input).init.body) as Body;
}

/** The friction notes of a debrief answer that was not asked for the interview. */
function notesOf(body: unknown) {
  return parseDebriefAnswer(body, KEY, false)?.friction;
}

function answer(text: string) {
  return {
    id: "msg_debrief",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
  };
}
