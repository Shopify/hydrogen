import { getLogger } from "../core/logging";
import {
  readDocument,
  type DocumentDefinition,
  type DocumentSelection as Selection,
} from "../graphql/document";
import { STOREFRONT_ABSTRACT_TYPES } from "../graphql/generated/storefront-abstract-types";

type FieldNode = Extract<Selection, { kind: "field" }>;
type FragmentSpreadNode = Extract<Selection, { kind: "spread" }>;
type InlineFragmentNode = Extract<Selection, { kind: "inline" }>;
type Directives = Pick<FieldNode, "directives">;

const log = getLogger("storefront-api");

/**
 * Where a document's deferred fields sit, for one object in the response. `fields` holds the plans
 * of the object's fields that have their own selections, and `deferred` the fields that arrive in a
 * later part.
 */
export type DeferPlan = {
  fields: PlannedField[];
  deferred: PlannedField[];
  /** The object types for which each response key arrives with the object. */
  keys: Map<string, ObjectTypes[]>;
};

/**
 * The object types that a selection can apply to, from the type conditions of the fragments around
 * it: each fragment narrows the set. `undefined` means any type.
 */
export type ObjectTypes = readonly string[] | undefined;

export type PlannedField = {
  key: string;
  plan: DeferPlan;
  /** The object types the field applies to. The object's `__typename` tells the client which. */
  types: ObjectTypes;
};

/**
 * A `@defer` that the client can't stream. Keep the rules in sync with `InferDeferRuleViolation`
 * in `src/graphql/type-resolver.ts`, which catches each one except a response key clash that comes
 * from different selections or through a fragment spread, and `@include` or `@skip` on or around a
 * fragment spread.
 */
export class StorefrontDeferRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorefrontDeferRuleError";
  }
}

type FragmentDefinition = { selections: Selection[]; typeCondition: string };

type PlanContext = {
  fragments: Map<string, FragmentDefinition>;
  /** The fragments being spread on the way to the current selection, to stop at a cycle. */
  spreading: Set<string>;
  /** How many deferred fields the plan has, to tell whether one selection added any. */
  deferredCount: number;
};

/** The fragment that a selection sits in, for the object that the selection reads. */
type Scope = {
  /** The type condition of the nearest fragment with one, if any. */
  typeCondition?: string;
  /** The object types the selection can apply to, narrowed by every fragment on the way. */
  types: ObjectTypes;
  /** Whether that fragment selects `__typename`, which tells the client the object's type. */
  selectsTypename: boolean;
  /** Whether an inline fragment on the way has `@include` or `@skip`. */
  conditional: boolean;
};

const UNTYPED: Scope = { types: undefined, selectsTypename: false, conditional: false };

/**
 * Reads where a document defers fields. Returns `undefined` when the document defers nothing or
 * doesn't parse, so the Storefront API reports a syntax error as it does for any other document.
 * Throws a `StorefrontDeferRuleError` for a `@defer` that the client can't stream.
 */
export function createDeferPlan(queryText: string): DeferPlan | undefined {
  let definitions: DocumentDefinition[];
  try {
    definitions = readDocument(queryText);
  } catch (error) {
    // The Storefront API reports a document that isn't valid GraphQL.
    log.warn("couldn't read a document with @defer, so its response won't stream", { error });
    return undefined;
  }

  const context: PlanContext = { fragments: new Map(), spreading: new Set(), deferredCount: 0 };
  for (const definition of definitions) {
    if (definition.kind === "fragment") context.fragments.set(definition.name, definition);
  }

  const root = createPlanNode();
  for (const definition of definitions) {
    if (definition.kind === "operation")
      addSelections(definition.selections, root, UNTYPED, context);
  }

  if (context.deferredCount === 0) return undefined;
  assertNoKeyClash(root);
  return root;
}

function addSelections(
  selections: Selection[],
  plan: DeferPlan,
  scope: Scope,
  context: PlanContext,
) {
  for (const selection of selections) {
    if (selection.kind === "field") addField(selection, plan, scope, context);
    else if (selection.kind === "spread") addSpread(selection, plan, scope, context);
    else if (isDeferred(selection)) addDeferredField(selection, plan, scope, context);
    else addSelections(selection.selections, plan, enterFragment(selection, scope), context);
  }
}

function addDeferredField(
  fragment: InlineFragmentNode,
  plan: DeferPlan,
  scope: Scope,
  context: PlanContext,
) {
  const field = getDeferredField(fragment);
  if (scope.conditional) throw conditionalError();
  assertTypedScope(scope);

  const { key } = field;
  if (sharesKey(plan, key, scope.types)) throw keyClashError(key);

  const child = createPlanNode();
  if (field.selections) addSelections(field.selections, child, UNTYPED, context);
  plan.deferred.push({ key, plan: child, types: scope.types });
  context.deferredCount++;
}

function addField(field: FieldNode, plan: DeferPlan, scope: Scope, context: PlanContext) {
  const { key } = field;
  if (plan.deferred.some((deferred) => overlaps(deferred, key, scope.types))) {
    throw keyClashError(key);
  }
  const keyTypes = plan.keys.get(key) ?? [];
  keyTypes.push(scope.types);
  plan.keys.set(key, keyTypes);
  if (!field.selections) return;

  let child = plan.fields.find(
    (planned) => planned.key === key && sameTypes(planned.types, scope.types),
  );
  if (!child) {
    child = { key, plan: createPlanNode(), types: scope.types };
    plan.fields.push(child);
  }
  // Only this selection's deferred fields count: another selection of the field can add its own.
  const deferredBefore = context.deferredCount;
  addSelections(field.selections, child.plan, UNTYPED, context);
  if (context.deferredCount === deferredBefore) return;
  // A skipped selection can leave the field's object in place through another selection of the
  // same field, so the deferred part would never arrive.
  if (scope.conditional || hasConditionalDirective(field)) throw conditionalError();
  // The client places the field's deferred fields only on objects of the fragment's type.
  assertTypedScope(scope);
}

function addSpread(
  spread: FragmentSpreadNode,
  plan: DeferPlan,
  scope: Scope,
  context: PlanContext,
) {
  if (isDeferred(spread)) {
    throw new StorefrontDeferRuleError(
      "`@defer` isn't supported on fragment spreads. Use an inline fragment, such as `... @defer { field }`.",
    );
  }

  const { name } = spread;
  const fragment = context.fragments.get(name);
  // The Storefront API rejects an unknown or cyclic fragment, so the plan skips it.
  if (!fragment || context.spreading.has(name)) return;

  context.spreading.add(name);
  addSelections(
    fragment.selections,
    plan,
    {
      typeCondition: fragment.typeCondition,
      types: narrowTypes(scope.types, fragment.typeCondition),
      selectsTypename: selectsTypename(fragment.selections),
      conditional: scope.conditional || hasConditionalDirective(spread),
    },
    context,
  );
  context.spreading.delete(name);
}

function enterFragment(fragment: InlineFragmentNode, scope: Scope): Scope {
  const conditional = scope.conditional || hasConditionalDirective(fragment);
  if (fragment.typeCondition === undefined) return { ...scope, conditional };
  return {
    typeCondition: fragment.typeCondition,
    types: narrowTypes(scope.types, fragment.typeCondition),
    selectsTypename: selectsTypename(fragment.selections),
    conditional,
  };
}

function getDeferredField(fragment: InlineFragmentNode): FieldNode {
  if (fragment.typeCondition !== undefined) {
    throw new StorefrontDeferRuleError(
      "A deferred fragment can't have a type condition. Put `... @defer { field }` inside the typed fragment instead.",
    );
  }
  if (hasConditionalDirective(fragment)) throw conditionalError();

  const defer = fragment.directives.find(({ name }) => name === "defer");
  if (defer?.argumentNames.includes("if") === true) {
    throw new StorefrontDeferRuleError(
      "`@defer` doesn't support the `if` argument. Write two documents instead.",
    );
  }

  const [field, ...rest] = fragment.selections;
  if (field?.kind !== "field" || rest.length > 0) {
    throw new StorefrontDeferRuleError(
      "A deferred fragment must select exactly one field, such as `... @defer { cart { id } }`.",
    );
  }
  if (hasConditionalDirective(field)) throw conditionalError();

  return field;
}

function assertTypedScope(scope: Scope) {
  if (scope.typeCondition === undefined) return;
  if (!scope.selectsTypename) {
    throw new StorefrontDeferRuleError(
      "A typed fragment that holds a `@defer`, at any depth, needs `__typename` in that fragment, so the client knows which objects it applies to.",
    );
  }
  if (scope.typeCondition in STOREFRONT_ABSTRACT_TYPES) {
    throw new StorefrontDeferRuleError(
      "A `@defer` can't sit in a fragment on an interface or union. Use a fragment on an object type, such as `... on Product`.",
    );
  }
}

/**
 * Throws when a deferred field shares its response key with another field on objects that both
 * selections can read, including through fields that different typed fragments select.
 */
function assertNoKeyClash(plan: DeferPlan) {
  for (const deferred of plan.deferred) assertNoKeyClash(deferred.plan);
  for (const [index, field] of plan.fields.entries()) {
    assertNoKeyClash(field.plan);
    for (const other of plan.fields.slice(index + 1)) {
      if (field.key === other.key && typesOverlap(field.types, other.types)) {
        assertPlansAgree(field.plan, other.plan);
      }
    }
  }
}

function assertPlansAgree(a: DeferPlan, b: DeferPlan) {
  for (const [first, second] of [
    [a, b],
    [b, a],
  ]) {
    for (const deferred of first.deferred) {
      if (sharesKey(second, deferred.key, deferred.types)) throw keyClashError(deferred.key);
    }
  }
  for (const field of a.fields) {
    for (const other of b.fields) {
      if (field.key === other.key && typesOverlap(field.types, other.types)) {
        assertPlansAgree(field.plan, other.plan);
      }
    }
  }
}

/** Whether a field with `key` for `types` would share an object's key with a field of `plan`. */
function sharesKey(plan: DeferPlan, key: string, types: ObjectTypes) {
  return (
    (plan.keys.get(key) ?? []).some((keyTypes) => typesOverlap(keyTypes, types)) ||
    plan.deferred.some((deferred) => overlaps(deferred, key, types))
  );
}

function isDeferred(selection: Directives) {
  return selection.directives.some(({ name }) => name === "defer");
}

function hasConditionalDirective(selection: Directives) {
  return selection.directives.some(({ name }) => name === "include" || name === "skip");
}

/** Whether the selections always read `__typename`, which a skipped selection wouldn't. */
function selectsTypename(selections: Selection[]) {
  return selections.some(
    (selection) =>
      selection.kind === "field" &&
      selection.key === "__typename" &&
      selection.name === "__typename" &&
      !hasConditionalDirective(selection),
  );
}

/** The object types a type condition covers: an interface's or union's, or the object type itself. */
function possibleTypes(typeCondition: string): readonly string[] {
  return STOREFRONT_ABSTRACT_TYPES[typeCondition] ?? [typeCondition];
}

/** The object types of a selection inside a fragment on `typeCondition`, within `types`. */
function narrowTypes(types: ObjectTypes, typeCondition: string): ObjectTypes {
  const conditionTypes = possibleTypes(typeCondition);
  return types === undefined
    ? conditionTypes
    : types.filter((type) => conditionTypes.includes(type));
}

/** Whether one object can match both sets of object types. */
function typesOverlap(a: ObjectTypes, b: ObjectTypes) {
  return a === undefined || b === undefined || a.some((type) => b.includes(type));
}

function sameTypes(a: ObjectTypes, b: ObjectTypes) {
  return a?.join() === b?.join();
}

/** Whether a field for `types` applies to an object with this `__typename`. */
export function typesInclude(types: ObjectTypes, typename: unknown) {
  return types === undefined || (typeof typename === "string" && types.includes(typename));
}

/** Whether a deferred field and a field with `key` for `types` can share an object. */
function overlaps(deferred: PlannedField, key: string, types: ObjectTypes) {
  return deferred.key === key && typesOverlap(deferred.types, types);
}

function createPlanNode(): DeferPlan {
  return { fields: [], deferred: [], keys: new Map() };
}

function keyClashError(key: string) {
  // The deferred field's promise would replace the other field's value.
  return new StorefrontDeferRuleError(
    `The deferred field \`${key}\` shares its response key with another field. Give one of them an alias.`,
  );
}

function conditionalError() {
  return new StorefrontDeferRuleError(
    "`@include` and `@skip` aren't supported on a deferred fragment or on any selection around one. Write two documents instead.",
  );
}
