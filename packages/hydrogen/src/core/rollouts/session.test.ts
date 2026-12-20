import { describe, expect, it } from "vitest";

import { type Event, init, type State, step } from "./session";

const ASSIGNED = "_shopify_essential=assigned; Path=/; HttpOnly; Secure";
const LATER = "_shopify_essential=later; Path=/; HttpOnly; Secure";

function run(state: State, events: Event[]): State {
  return events.reduce((current, event) => step(current, event)[0], state);
}

describe("rollouts session step", () => {
  const cold = init({ readRequest: false, essential: undefined });

  it("starts one assignment and lets a second caller join it", () => {
    const [assigning, first] = step(cold, { type: "PrepareRequested" });
    const [joined, second] = step(assigning, { type: "PrepareRequested" });

    expect(first).toEqual([{ type: "CallRolloutsAssign" }]);
    expect(second).toEqual([]);
    expect(joined.assignment).toBe("Assigning");
  });

  it("takes the assigned session and starts a cold buyer's session", () => {
    const state = run(cold, [
      { type: "PrepareRequested" },
      { type: "CallSent", assignment: true },
      { type: "AssignmentReplied", reply: { type: "Assigned", seq: 1, setCookie: ASSIGNED } },
    ]);

    expect(state.session).toEqual({
      from: 1,
      essential: "assigned",
      setCookie: ASSIGNED,
    });
    expect(state.establishing).toBe(true);
  });

  it.each([{ type: "Malformed" }, { type: "Rejected" }, { type: "Failed" }] as const)(
    "keeps the request's session after a $type reply",
    (reply) => {
      const state = run(cold, [{ type: "PrepareRequested" }, { type: "AssignmentReplied", reply }]);

      expect(state.assignment).toBe("Done");
      expect(state.session).toEqual({ from: "request", essential: undefined });
      expect(state.establishing).toBe(false);
    },
  );

  it("keeps a read request's session whatever its replies set", () => {
    const state = run(init({ readRequest: true, essential: undefined }), [
      { type: "CallSent" },
      { type: "CallReplied", seq: 1, setCookie: ASSIGNED },
    ]);

    expect(state.session).toEqual({ from: "request", essential: undefined });
  });

  it("drops a reply from a request sent before the session it would replace", () => {
    const state = run(cold, [
      { type: "CallSent" },
      { type: "CallSent" },
      { type: "CallReplied", seq: 2, setCookie: LATER },
      { type: "CallReplied", seq: 1, setCookie: ASSIGNED },
    ]);

    expect(state.session).toEqual({ from: 2, essential: "later", setCookie: LATER });
  });

  it("keeps a warm buyer's session when the assignment replies without a cookie after an older call", () => {
    const warm = init({ readRequest: false, essential: "warm" });
    const state = run(warm, [
      { type: "CallSent" },
      { type: "PrepareRequested" },
      { type: "CallSent", assignment: true },
      { type: "CallReplied", seq: 1, setCookie: ASSIGNED },
      { type: "AssignmentReplied", reply: { type: "Assigned", seq: 2 } },
    ]);

    expect(state.session).toEqual({ from: 2, essential: "warm" });
  });

  it("does not open a cold buyer's cookie gate when a no-cookie assignment had no session to keep", () => {
    const state = run(cold, [
      { type: "CallSent" },
      { type: "PrepareRequested" },
      { type: "CallSent", assignment: true },
      { type: "CallReplied", seq: 1, setCookie: ASSIGNED },
      { type: "AssignmentReplied", reply: { type: "Assigned", seq: 2 } },
    ]);

    expect(state.session.essential).toBe("assigned");
    expect(state.establishing).toBe(false);
  });

  it("keeps a cold buyer's assigned session when a call sent after the assignment replies first", () => {
    const state = run(cold, [
      { type: "CallSent" },
      { type: "CallReplied", seq: 1, setCookie: ASSIGNED },
      { type: "CallSent" },
      { type: "PrepareRequested" },
      { type: "CallSent", assignment: true },
      { type: "CallReplied", seq: 2, setCookie: LATER },
      { type: "AssignmentReplied", reply: { type: "Assigned", seq: 3 } },
    ]);

    expect(state.session).toEqual({ from: 3, essential: "assigned", setCookie: ASSIGNED });
    expect(state.establishing).toBe(true);
  });
});

// Rule, from the request: the context holds the session of the latest-sent call that set or kept
// one, and an assignment that succeeds without a cookie kept the session it was sent with.
// The oracle below restates the rule over a list of entries; the machine folds the same events.
type Action =
  | { kind: "send"; seq: number; assignment: boolean }
  | { kind: "replyCall"; seq: number; cookie: boolean }
  | { kind: "replyAssignment"; seq: number; outcome: "cookie" | "none" | "failed" };

const cookieOf = (seq: number) => `_shopify_essential=c${seq}; Path=/`;

function heldByOracle(actions: Action[], request: string | undefined): string | undefined {
  const entries: { seq: number; essential: string }[] = [];
  const sentWith = new Map<number, string | undefined>();
  const held = () =>
    entries.reduce<{ seq: number; essential: string } | undefined>(
      (latest, entry) => (latest === undefined || entry.seq > latest.seq ? entry : latest),
      undefined,
    )?.essential ?? request;
  for (const action of actions) {
    if (action.kind === "send") sentWith.set(action.seq, held());
    else if (action.kind === "replyCall" && action.cookie) {
      entries.push({ seq: action.seq, essential: `c${action.seq}` });
    } else if (action.kind === "replyAssignment" && action.outcome === "cookie") {
      entries.push({ seq: action.seq, essential: `c${action.seq}` });
    } else if (action.kind === "replyAssignment" && action.outcome === "none") {
      const kept = sentWith.get(action.seq);
      if (kept !== undefined) entries.push({ seq: action.seq, essential: kept });
    }
  }
  return held();
}

describe("rollouts session over every ordering of up to three calls", () => {
  const CALLS = 3;

  // Every prefix of every order of sends and replies, where one send may be the assignment.
  function orderings(): Action[][] {
    const results: Action[][] = [];
    const walk = (prefix: Action[], sent: number, replied: Set<number>, assignmentAt: number) => {
      results.push(prefix);
      if (sent < CALLS) {
        const seq = sent + 1;
        walk([...prefix, { kind: "send", seq, assignment: false }], seq, replied, assignmentAt);
        if (assignmentAt === 0) {
          walk([...prefix, { kind: "send", seq, assignment: true }], seq, replied, seq);
        }
      }
      for (let seq = 1; seq <= sent; seq++) {
        if (replied.has(seq)) continue;
        const next = new Set(replied).add(seq);
        if (seq === assignmentAt) {
          for (const outcome of ["cookie", "none", "failed"] as const) {
            walk([...prefix, { kind: "replyAssignment", seq, outcome }], sent, next, assignmentAt);
          }
        } else {
          for (const cookie of [true, false]) {
            walk([...prefix, { kind: "replyCall", seq, cookie }], sent, next, assignmentAt);
          }
        }
      }
    };
    walk([], 0, new Set(), 0);
    return results;
  }

  function toEvents(actions: Action[]): Event[] {
    return actions.flatMap((action): Event[] => {
      if (action.kind === "send") {
        return action.assignment
          ? [{ type: "PrepareRequested" }, { type: "CallSent", assignment: true }]
          : [{ type: "CallSent" }];
      }
      if (action.kind === "replyCall") {
        return [
          {
            type: "CallReplied",
            seq: action.seq,
            ...(action.cookie && { setCookie: cookieOf(action.seq) }),
          },
        ];
      }
      if (action.outcome === "failed") {
        return [{ type: "AssignmentReplied", reply: { type: "Failed" } }];
      }
      return [
        {
          type: "AssignmentReplied",
          reply: {
            type: "Assigned",
            seq: action.seq,
            ...(action.outcome === "cookie" && { setCookie: cookieOf(action.seq) }),
          },
        },
      ];
    });
  }

  it.each([
    ["a cold buyer", undefined],
    ["a warm buyer", "warm"],
  ])("holds the session the rule names for %s", (_name, request) => {
    const all = orderings();
    expect(all.length).toBeGreaterThan(1000);
    for (const actions of all) {
      const state = run(init({ readRequest: false, essential: request }), toEvents(actions));
      expect(state.session.essential, JSON.stringify(actions)).toBe(heldByOracle(actions, request));
      const assignmentSend = actions.findIndex(
        (action) => action.kind === "send" && action.assignment,
      );
      const assignmentReply = actions.find((action) => action.kind === "replyAssignment");
      const establishes =
        request === undefined &&
        assignmentReply?.kind === "replyAssignment" &&
        (assignmentReply.outcome === "cookie" ||
          (assignmentReply.outcome === "none" &&
            heldByOracle(actions.slice(0, assignmentSend), request) !== undefined));
      expect(state.establishing, JSON.stringify(actions)).toBe(Boolean(establishes));
    }
  });
});
