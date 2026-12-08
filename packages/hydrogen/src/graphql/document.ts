import { tokenize } from "./tokens";

// A minimal GraphQL document reader for the `@defer` planner in `src/client/deferred-plan.ts`. It
// keeps only what the planner reads: selections, response keys, type conditions, and directive
// names with their argument names. It skips argument values without reading them.

type DocumentDirective = { name: string; argumentNames: string[] };

export type DocumentSelection =
  | {
      kind: "field";
      /** The alias, or the field's name without one. */
      key: string;
      name: string;
      directives: DocumentDirective[];
      selections?: DocumentSelection[];
    }
  | { kind: "spread"; name: string; directives: DocumentDirective[] }
  | {
      kind: "inline";
      typeCondition?: string;
      directives: DocumentDirective[];
      selections: DocumentSelection[];
    };

export type DocumentDefinition =
  | { kind: "operation"; selections: DocumentSelection[] }
  | { kind: "fragment"; name: string; typeCondition: string; selections: DocumentSelection[] };

const NAME = /^[_A-Za-z]/;
const OPENING = new Set(["(", "[", "{"]);
const CLOSING = new Set([")", "]", "}"]);

/**
 * Reads the selections of a GraphQL document. Throws a `SyntaxError` for text it can't read, with a
 * message that leaves the document's text out of logs. It
 * doesn't validate the document: the Storefront API reports what it accepts but shouldn't.
 */
export function readDocument(text: string): DocumentDefinition[] {
  const tokens = Array.from(tokenize(text), ({ value }) => value);
  let index = 0;

  const peek = (offset = 0) => tokens[index + offset];
  const next = () => {
    const token = tokens[index++];
    if (token === undefined) throw new SyntaxError("Unexpected end of the GraphQL document");
    return token;
  };
  const expect = (expected: string) => {
    const token = next();
    if (token !== expected) throw new SyntaxError(`Expected "${expected}" in the GraphQL document`);
  };
  const name = () => {
    const token = next();
    if (!NAME.test(token)) throw new SyntaxError("Expected a name in the GraphQL document");
    return token;
  };
  // The tokenizer yields `...` as three `.` tokens.
  const atSpread = () => peek() === "." && peek(1) === "." && peek(2) === ".";

  /** Skips a balanced `(…)`, `[…]` or `{…}` group. */
  const skipGroup = () => {
    let depth = 0;
    do {
      const token = next();
      if (OPENING.has(token)) depth++;
      else if (CLOSING.has(token)) depth--;
    } while (depth > 0);
  };

  /**
   * Skips an argument value. The tokenizer splits numbers and variables into several tokens, so
   * the value runs until the next argument's `name:` or the closing `)`.
   */
  const skipValue = () => {
    do {
      if (OPENING.has(peek() ?? "")) skipGroup();
      else next();
    } while (peek() !== ")" && !(NAME.test(peek() ?? "") && peek(1) === ":"));
  };

  const directives = (): DocumentDirective[] => {
    const read: DocumentDirective[] = [];
    while (peek() === "@") {
      index++;
      const directive: DocumentDirective = { name: name(), argumentNames: [] };
      if (peek() === "(") {
        index++;
        while (peek() !== ")") {
          directive.argumentNames.push(name());
          expect(":");
          skipValue();
        }
        index++;
      }
      read.push(directive);
    }
    return read;
  };

  const selectionSet = (): DocumentSelection[] => {
    expect("{");
    const selections: DocumentSelection[] = [];
    while (peek() !== "}") selections.push(selection());
    index++;
    return selections;
  };

  const selection = (): DocumentSelection => {
    if (atSpread()) {
      index += 3;
      const token = peek();
      if (token !== undefined && token !== "on" && NAME.test(token)) {
        return { kind: "spread", name: name(), directives: directives() };
      }
      let typeCondition: string | undefined;
      if (token === "on") {
        index++;
        typeCondition = name();
      }
      return {
        kind: "inline",
        typeCondition,
        directives: directives(),
        selections: selectionSet(),
      };
    }

    const key = name();
    let fieldName = key;
    if (peek() === ":") {
      index++;
      fieldName = name();
    }
    if (peek() === "(") skipGroup();
    const read = directives();
    return {
      kind: "field",
      key,
      name: fieldName,
      directives: read,
      selections: peek() === "{" ? selectionSet() : undefined,
    };
  };

  const definitions: DocumentDefinition[] = [];
  while (index < tokens.length) {
    const token = peek();
    if (token === "{") {
      definitions.push({ kind: "operation", selections: selectionSet() });
    } else if (token === "fragment") {
      index++;
      const fragmentName = name();
      expect("on");
      const typeCondition = name();
      directives();
      definitions.push({
        kind: "fragment",
        name: fragmentName,
        typeCondition,
        selections: selectionSet(),
      });
    } else if (token === "query" || token === "mutation" || token === "subscription") {
      index++;
      if (NAME.test(peek() ?? "")) name();
      if (peek() === "(") skipGroup();
      directives();
      definitions.push({ kind: "operation", selections: selectionSet() });
    } else {
      throw new SyntaxError("Unexpected token in the GraphQL document");
    }
  }
  return definitions;
}
