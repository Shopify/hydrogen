import type { GraphQLFormattedError } from "../../client/types";
import { tokenize } from "../../graphql/tokens";
import { getLogger } from "../logging";
import { isObjectRecord } from "../utils/record";
import { type AssignmentReply, essentialSetCookie } from "./session";

// Keep checkout-only assignment independent of the storefront's configured API version.
export const ROLLOUTS_ASSIGN_API_VERSION = "2027-01";
const ROLLOUTS_ASSIGN_TIMEOUT_IN_MS = 1_000;
const CART_ADD_FIELDS = new Set(["cartCreate", "cartLinesAdd"]);
const ROLLOUTS_ASSIGN_MUTATION = `
  mutation RolloutsAssign($country: CountryCode, $language: LanguageCode)
  @inContext(country: $country, language: $language) {
    rolloutsAssign {
      userErrors {
        code
        field
        message
      }
    }
  }
`;

const log = getLogger("rollouts");

type RolloutsAssignResult = { data?: unknown; errors?: GraphQLFormattedError[]; headers: Headers };

export type RolloutsAssignSend = (
  mutation: string,
  signal: AbortSignal,
) => Promise<[result: RolloutsAssignResult, sent: number]>;

export async function assignRollouts(send: RolloutsAssignSend): Promise<AssignmentReply> {
  try {
    const deadline = AbortSignal.timeout(ROLLOUTS_ASSIGN_TIMEOUT_IN_MS);
    const [result, sent] = await Promise.race([
      send(ROLLOUTS_ASSIGN_MUTATION, deadline),
      rejectOnAbort(deadline),
    ]);
    const reply = parseReply(result, sent);
    if (reply.type !== "Assigned") {
      log.warn("rollouts assignment returned no assignment", {
        reply: reply.type,
        errors: result.errors?.map(({ message }) => message),
      });
    }
    return reply;
  } catch (error) {
    log.warn("rollouts assignment failed", { error });
    return { type: "Failed" };
  }
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function parseReply(result: RolloutsAssignResult, sent: number): AssignmentReply {
  if (result.errors) return { type: "Rejected" };
  const payload = isObjectRecord(result.data) ? result.data.rolloutsAssign : undefined;
  const userErrors = isObjectRecord(payload) ? payload.userErrors : undefined;
  if (!Array.isArray(userErrors)) return { type: "Malformed" };
  if (userErrors.length > 0) return { type: "Rejected" };
  return {
    type: "Assigned",
    seq: sent,
    setCookie: essentialSetCookie(result.headers.getSetCookie()),
  };
}

// Use field names, not operation names or text matches: custom cart mutations can use aliases
// and fragments, and a string or variable default must never start an assignment.
export function isCartAddMutation(source: string): boolean {
  // A text match only rules a document out, which skips tokenizing unrelated operations. A comment or
  // string can also contain a field name, so a match still goes through the parser.
  if (!Array.from(CART_ADD_FIELDS).some((field) => source.includes(field))) return false;

  const tokens = Array.from(tokenize(source), ({ value }) => value);
  type Selection = { adds: boolean; spreads: string[] };
  const fragments = new Map<string, Selection>();
  let operation: Selection | undefined;
  let mutation = false;
  let index = 0;

  function skipGroup(open: string, close: string) {
    if (tokens[index] !== open) return;
    let depth = 0;
    do {
      const token = tokens[index++];
      if (token === open) depth++;
      else if (token === close) depth--;
    } while (index < tokens.length && depth > 0);
  }

  function skipDirectives() {
    while (tokens[index] === "@") {
      index += 2;
      skipGroup("(", ")");
    }
  }

  function selection(): Selection {
    const result: Selection = { adds: false, spreads: [] };
    if (tokens[index] !== "{") return result;
    index++;
    while (index < tokens.length && tokens[index] !== "}") {
      if (tokens[index] === ".") {
        index += 3;
        if (tokens[index] === "on") {
          index += 2;
        } else if (tokens[index] !== "@" && tokens[index] !== "{") {
          result.spreads.push(tokens[index++]);
          skipDirectives();
          continue;
        }
        skipDirectives();
        const inline = selection();
        result.adds ||= inline.adds;
        result.spreads.push(...inline.spreads);
        continue;
      }
      let field = tokens[index++];
      if (tokens[index] === ":") {
        index++;
        field = tokens[index++];
      }
      result.adds ||= CART_ADD_FIELDS.has(field);
      skipGroup("(", ")");
      skipDirectives();
      skipGroup("{", "}");
    }
    if (tokens[index] === "}") index++;
    return result;
  }

  while (index < tokens.length) {
    const kind = tokens[index++];
    const fragmentName = kind === "fragment" ? tokens[index] : undefined;
    if (kind === "{") index--;
    while (index < tokens.length && tokens[index] !== "{") {
      if (tokens[index] === "(") skipGroup("(", ")");
      else index++;
    }
    const root = selection();
    if (fragmentName) fragments.set(fragmentName, root);
    else if (!operation) {
      operation = root;
      mutation = kind === "mutation";
    }
  }

  const visited = new Set<string>();
  function addsCart(root: Selection): boolean {
    if (root.adds) return true;
    return root.spreads.some((name) => {
      if (visited.has(name)) return false;
      visited.add(name);
      const fragment = fragments.get(name);
      return fragment !== undefined && addsCart(fragment);
    });
  }
  return mutation && operation !== undefined && addsCart(operation);
}
