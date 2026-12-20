export const SHOPIFY_ESSENTIAL_COOKIE = "_shopify_essential";

export type Session =
  | { from: "request"; essential?: string }
  | { from: number; essential: string; setCookie?: string };

export type Assignment = "Idle" | "Assigning" | "Done";

export type State = {
  readRequest: boolean;
  coldRequest: boolean;
  session: Session;
  nextSeq: number;
  assignment: Assignment;
  /** The session in force when the assignment was sent: the one a reply without a cookie kept. */
  assignedWith?: Session;
  establishing: boolean;
};

export type AssignmentReply =
  | { type: "Assigned"; seq: number; setCookie?: string }
  | { type: "Rejected" }
  | { type: "Malformed" }
  | { type: "Failed" };

export type Event =
  | { type: "PrepareRequested" }
  | { type: "AssignmentReplied"; reply: AssignmentReply }
  | { type: "CallSent"; assignment?: boolean }
  | { type: "CallReplied"; seq: number; setCookie?: string };

export type Effect = { type: "CallRolloutsAssign" };

export function init(request: { readRequest: boolean; essential: string | undefined }): State {
  return {
    readRequest: request.readRequest,
    coldRequest: request.essential === undefined,
    session: { from: "request", essential: request.essential },
    nextSeq: 1,
    assignment: "Idle",
    establishing: false,
  };
}

export function step(state: State, event: Event): [State, Effect[]] {
  switch (event.type) {
    case "PrepareRequested":
      if (state.assignment !== "Idle") return [state, []];
      return [{ ...state, assignment: "Assigning" }, [{ type: "CallRolloutsAssign" }]];
    case "AssignmentReplied":
      if (state.assignment !== "Assigning") return [state, []];
      return [assignmentReplied({ ...state, assignment: "Done" }, event.reply), []];
    case "CallSent":
      return [
        {
          ...state,
          nextSeq: state.nextSeq + 1,
          ...(event.assignment && { assignedWith: state.session }),
        },
        [],
      ];
    case "CallReplied":
      return [event.setCookie ? adopt(state, event.seq, event.setCookie) : state, []];
  }
}

export function essentialSetCookie(setCookies: readonly string[]): string | undefined {
  return setCookies.findLast((setCookie) => cookieName(setCookie) === SHOPIFY_ESSENTIAL_COOKIE);
}

export function isEssentialSetCookie(setCookie: string): boolean {
  return cookieName(setCookie) === SHOPIFY_ESSENTIAL_COOKIE;
}

function assignmentReplied(state: State, reply: AssignmentReply): State {
  if (reply.type !== "Assigned") return state;
  const establishing = state.establishing || state.coldRequest;
  if (reply.setCookie) return { ...adopt(state, reply.seq, reply.setCookie), establishing };
  return {
    ...keepSentSession(state, reply.seq),
    establishing:
      state.establishing || (state.coldRequest && state.assignedWith?.essential !== undefined),
  };
}

// An assignment that succeeds without a cookie leaves its buyer on the session it was sent with,
// even when a call sent before it replied later and holds a different session.
function keepSentSession(state: State, seq: number): State {
  const sent = state.assignedWith;
  if (state.readRequest || !sent || seq <= sessionFrom(state.session)) return state;
  if (sent.essential === undefined) return state;
  const { essential } = sent;
  return {
    ...state,
    session: sent.from === "request" ? { from: seq, essential } : { ...sent, from: seq, essential },
  };
}

function sessionFrom(session: Session): number {
  return session.from === "request" ? 0 : session.from;
}

function adopt(state: State, seq: number, setCookie: string): State {
  if (state.readRequest || seq <= sessionFrom(state.session)) return state;
  const pair = setCookie.split(";", 1)[0] ?? "";
  const essential = pair.slice(pair.indexOf("=") + 1).trim();
  return { ...state, session: { from: seq, essential, setCookie } };
}

function cookieName(setCookie: string): string {
  const pair = setCookie.split(";", 1)[0] ?? "";
  return pair.slice(0, pair.indexOf("=")).trim();
}
