/**
 * Type-level GraphQL result and variables resolver.
 *
 * Uses gql.tada's exported document parser to parse a GraphQL query string
 * into an AST, then walks the AST against a generated introspection schema to
 * compute result and variables types. The resolver uses no gql.tada internal types.
 */
import type { parseDocument } from "gql.tada";

import type { StorefrontDeferredResult } from "../client/types";
import type { introspection } from "./generated/graphql-env";
import type { StorefrontScalars } from "./scalars";

// ---------------------------------------------------------------------------
// Schema preparation
// ---------------------------------------------------------------------------

type DefaultScalars = {
  readonly ID: string;
  readonly Boolean: boolean;
  readonly String: string;
  readonly Float: number;
  readonly Int: number;
};

type ScalarMap<CustomScalars extends Record<string, unknown>> = {
  [P in keyof CustomScalars | keyof DefaultScalars]: {
    name: P;
    type: P extends keyof CustomScalars
      ? CustomScalars[P]
      : P extends keyof DefaultScalars
        ? DefaultScalars[P]
        : never;
  };
};

export type GraphQLSchemaFor<
  SchemaIntrospection extends {
    name: any;
    query: string;
    mutation?: any;
    subscription?: any;
    types: { [name: string]: any };
  },
  CustomScalars extends Record<string, unknown>,
> = {
  name: SchemaIntrospection["name"];
  query: SchemaIntrospection["query"];
  mutation: SchemaIntrospection["mutation"];
  subscription: SchemaIntrospection["subscription"];
  types: ScalarMap<CustomScalars> & SchemaIntrospection["types"];
};

type StorefrontSchema = GraphQLSchemaFor<introspection, StorefrontScalars>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Obj<T> = T extends { [key: string | number]: any } ? { [K in keyof T]: T[K] } : never;

type ObjectLikeType = {
  kind: "OBJECT" | "INTERFACE" | "UNION";
  name: string;
  fields: { [key: string]: any };
};

export type SchemaLike = {
  name?: any;
  query: string;
  mutation?: any;
  subscription?: any;
  types: { [name: string]: any };
};

// ---------------------------------------------------------------------------
// Output type resolution (selection → result shape)
// ---------------------------------------------------------------------------

type FieldAlias<Node> = Node extends { alias: undefined; name: any }
  ? Node["name"]["value"]
  : Node extends { alias: any }
    ? Node["alias"]["value"]
    : never;

type IsDeferred<Node> = Node extends { directives: any[] }
  ? Node["directives"][number]["name"]["value"] & "defer" extends never
    ? false
    : true
  : false;

/** A deferred fragment's single field, which arrives in a later part of the response. */
type DeferredFields<Fields> = { [K in keyof Fields]: Promise<StorefrontDeferredResult<Fields[K]>> };

type IsConditional<Node> = Node extends { directives: any[] }
  ? Node["directives"][number]["name"]["value"] & ("include" | "skip" | "defer") extends never
    ? false
    : true
  : false;

type TypeDirective<Node> = Node extends { directives: any[] }
  ? Node["directives"][number]["name"]["value"] & ("required" | "_required") extends never
    ? Node["directives"][number]["name"]["value"] & ("optional" | "_optional") extends never
      ? void
      : true
    : false
  : void;

type UnwrapOutputType<
  Type,
  SelectionSet,
  Schema extends SchemaLike,
  Fragments extends { [name: string]: any },
  IsOptional,
> = Type extends { readonly kind: "NON_NULL"; readonly ofType: any }
  ? UnwrapOutputType<
      Type["ofType"],
      SelectionSet,
      Schema,
      Fragments,
      IsOptional extends void ? false : IsOptional
    >
  : Type extends { readonly kind: "LIST"; readonly ofType: any }
    ? IsOptional extends false
      ? Array<UnwrapOutputType<Type["ofType"], SelectionSet, Schema, Fragments, void>>
      : null | Array<UnwrapOutputType<Type["ofType"], SelectionSet, Schema, Fragments, void>>
    : Type extends { readonly name: string }
      ? Schema["types"][Type["name"]] extends ObjectLikeType
        ? SelectionSet extends { kind: "SelectionSet"; selections: any }
          ? IsOptional extends false
            ? ResolveSelection<
                SelectionSet["selections"],
                Schema["types"][Type["name"]],
                Schema,
                Fragments
              >
            : null | ResolveSelection<
                SelectionSet["selections"],
                Schema["types"][Type["name"]],
                Schema,
                Fragments
              >
          : unknown
        : Schema["types"][Type["name"]] extends { type: any }
          ? IsOptional extends false
            ? Schema["types"][Type["name"]]["type"]
            : Schema["types"][Type["name"]]["type"] | null
          : IsOptional extends false
            ? Schema["types"][Type["name"]]["enumValues"]
            : Schema["types"][Type["name"]]["enumValues"] | null
      : unknown;

type TypenameOf<Type> =
  | (Type extends { name: any } ? Type["name"] : never)
  | (Type extends { possibleTypes: any } ? Type["possibleTypes"] : never);

type SpreadSubtype<
  Node,
  BaseType extends ObjectLikeType,
  Schema extends SchemaLike,
  Fragments extends { [name: string]: any },
> = Node extends { kind: "InlineFragment"; typeCondition?: any }
  ? Node["typeCondition"] extends { kind: "NamedType"; name: any }
    ? Schema["types"][Node["typeCondition"]["name"]["value"]]
    : BaseType
  : Node extends { kind: "FragmentSpread"; name: any }
    ? Node["name"]["value"] extends keyof Fragments
      ? Schema["types"][Fragments[Node["name"]["value"]]["typeCondition"]["name"]["value"]]
      : void
    : void;

type FragmentSelection<
  Node,
  PossibleType extends string,
  Type extends ObjectLikeType,
  Schema extends SchemaLike,
  Fragments extends { [name: string]: any },
> = Node extends { kind: "InlineFragment"; selectionSet: any }
  ? SelectionWalker<Node["selectionSet"]["selections"], PossibleType, Type, Schema, Fragments>
  : Node extends { kind: "FragmentSpread"; name: any }
    ? Node["name"]["value"] extends keyof Fragments
      ? SelectionWalker<
          Fragments[Node["name"]["value"]]["selectionSet"]["selections"],
          PossibleType,
          Type,
          Schema,
          Fragments
        >
      : never
    : never;

interface SelectionAcc<Fields extends {} = {}, Rest = unknown> {
  fields: Fields;
  rest: Rest;
}

type SelectionWalker<
  Selections,
  PossibleType extends string,
  Type extends ObjectLikeType,
  Schema extends SchemaLike,
  Fragments extends { [name: string]: any },
  Acc extends SelectionAcc = SelectionAcc,
> = Selections extends [infer Node, ...infer Rest]
  ? SelectionWalker<
      Rest,
      PossibleType,
      Type,
      Schema,
      Fragments,
      Node extends { kind: "FragmentSpread" | "InlineFragment" }
        ? SpreadSubtype<Node, Type, Schema, Fragments> extends infer Sub extends ObjectLikeType
          ? PossibleType extends TypenameOf<Sub>
            ? IsDeferred<Node> extends true
              ? SelectionAcc<
                  Acc["fields"] &
                    DeferredFields<FragmentSelection<Node, PossibleType, Sub, Schema, Fragments>>,
                  Acc["rest"]
                >
              : IsConditional<Node> extends true
                ? SelectionAcc<
                    Acc["fields"],
                    Acc["rest"] &
                      ({} | FragmentSelection<Node, PossibleType, Sub, Schema, Fragments>)
                  >
                : SelectionAcc<
                    Acc["fields"] & FragmentSelection<Node, PossibleType, Sub, Schema, Fragments>,
                    Acc["rest"]
                  >
            : Acc
          : Acc
        : Node extends { kind: "Field"; name: any; selectionSet: any }
          ? IsConditional<Node> extends true
            ? SelectionAcc<
                Acc["fields"] & {
                  [P in FieldAlias<Node>]?: Node["name"]["value"] extends "__typename"
                    ? PossibleType
                    : UnwrapOutputType<
                        Type["fields"][Node["name"]["value"]]["type"],
                        Node["selectionSet"],
                        Schema,
                        Fragments,
                        TypeDirective<Node>
                      >;
                },
                Acc["rest"]
              >
            : SelectionAcc<
                Acc["fields"] & {
                  [P in FieldAlias<Node>]: Node["name"]["value"] extends "__typename"
                    ? PossibleType
                    : UnwrapOutputType<
                        Type["fields"][Node["name"]["value"]]["type"],
                        Node["selectionSet"],
                        Schema,
                        Fragments,
                        TypeDirective<Node>
                      >;
                },
                Acc["rest"]
              >
          : Acc
    >
  : Acc["rest"] extends infer T
    ? Obj<Acc["fields"] & T>
    : never;

type ResolveSelection<
  Selections,
  Type extends ObjectLikeType,
  Schema extends SchemaLike,
  Fragments extends { [name: string]: any },
> = Type extends { kind: "UNION" | "INTERFACE"; possibleTypes: any }
  ? {
      [PT in Type["possibleTypes"]]: SelectionWalker<
        Selections,
        PT,
        Type,
        Schema,
        Fragments,
        SelectionAcc<{ __typename?: PT }>
      >;
    }[Type["possibleTypes"]]
  : Type extends { kind: "OBJECT"; name: any }
    ? SelectionWalker<Selections, Type["name"], Type, Schema, Fragments>
    : {};

// ---------------------------------------------------------------------------
// Fragment map builder
// ---------------------------------------------------------------------------

type FragmentMap<Defs, Map = {}> = Defs extends readonly [infer Def, ...infer Rest]
  ? FragmentMap<
      Rest,
      Def extends { kind: "FragmentDefinition"; name: any }
        ? { [N in Def["name"]["value"]]: Def } & Map
        : Map
    >
  : Map;

type FirstOperation<Defs> = Defs extends readonly [infer Def, ...infer Rest]
  ? Def extends { kind: "OperationDefinition" }
    ? Def
    : FirstOperation<Rest>
  : never;

/** The document's only operation, or `never` when the document has no operations or several. */
type SingleOperation<Defs, Operation = never> = Defs extends readonly [infer Def, ...infer Rest]
  ? Def extends { kind: "OperationDefinition" }
    ? [Operation] extends [never]
      ? SingleOperation<Rest, Def>
      : never
    : SingleOperation<Rest, Operation>
  : Operation;

type FirstFragment<Defs> = Defs extends readonly [infer Def, ...infer Rest]
  ? Def extends { kind: "FragmentDefinition" }
    ? Def
    : FirstFragment<Rest>
  : never;

// ---------------------------------------------------------------------------
// Operation/document type resolution
// ---------------------------------------------------------------------------

type OperationType<
  Def,
  Schema extends SchemaLike,
  Fragments extends { [name: string]: any },
> = Def extends { kind: "OperationDefinition"; selectionSet: any; operation: any }
  ? Schema["types"][Schema[Def["operation"]]] extends infer T extends ObjectLikeType
    ? ResolveSelection<Def["selectionSet"]["selections"], T, Schema, Fragments>
    : {}
  : never;

type FragmentType<
  Def,
  Schema extends SchemaLike,
  Fragments extends { [name: string]: any },
> = Def extends { kind: "FragmentDefinition"; selectionSet: any; typeCondition: any }
  ? Schema["types"][Def["typeCondition"]["name"]["value"]] extends infer T extends ObjectLikeType
    ? ResolveSelection<Def["selectionSet"]["selections"], T, Schema, Fragments>
    : never
  : never;

type DocumentType<Doc, Schema extends SchemaLike> = Doc extends {
  kind: "Document";
  definitions: infer Defs extends readonly unknown[];
}
  ? FirstOperation<Defs> extends infer Operation
    ? [Operation] extends [never]
      ? FragmentType<FirstFragment<Defs>, Schema, FragmentMap<Defs>>
      : OperationType<Operation, Schema, FragmentMap<Defs>>
    : never
  : never;

// ---------------------------------------------------------------------------
// Variables resolution
// ---------------------------------------------------------------------------

type ResolveInputScalar<
  TypeName,
  Schema extends SchemaLike,
> = TypeName extends keyof Schema["types"]
  ? Schema["types"][TypeName] extends { kind: "INPUT_OBJECT"; inputFields: any; isOneOf?: any }
    ? Schema["types"][TypeName]["isOneOf"] extends true
      ? InputObjectOneOf<Schema["types"][TypeName]["inputFields"], Schema>
      : InputObject<Schema["types"][TypeName]["inputFields"], Schema>
    : Schema["types"][TypeName] extends { type: any }
      ? Schema["types"][TypeName]["type"]
      : Schema["types"][TypeName]["enumValues"]
  : never;

type InputObject<Fields, Schema extends SchemaLike, Acc = {}> = Fields extends [
  infer F,
  ...infer Rest,
]
  ? InputObject<
      Rest,
      Schema,
      (F extends { name: any; type: any }
        ? F extends { defaultValue?: undefined | null; type: { kind: "NON_NULL" } }
          ? { [N in F["name"]]: UnwrapInputRef<F["type"], Schema, true> }
          : { [N in F["name"]]?: UnwrapInputRef<F["type"], Schema, true> | null }
        : {}) &
        Acc
    >
  : Obj<Acc>;

type InputObjectOneOf<Fields, Schema extends SchemaLike, Acc = never> = Fields extends [
  infer F,
  ...infer Rest,
]
  ? InputObjectOneOf<
      Rest,
      Schema,
      | (F extends { name: any; type: any }
          ? { [N in F["name"]]: UnwrapInputRef<F["type"], Schema, false> }
          : never)
      | Acc
    >
  : Acc;

type UnwrapInputRef<Type, Schema extends SchemaLike, IsOptional> = Type extends {
  kind: "NON_NULL";
  ofType: any;
}
  ? UnwrapInputRef<Type["ofType"], Schema, false>
  : Type extends { kind: "LIST"; ofType: any }
    ? IsOptional extends false
      ? Array<UnwrapInputRef<Type["ofType"], Schema, true>>
      : null | Array<UnwrapInputRef<Type["ofType"], Schema, true>>
    : Type extends { name: any }
      ? IsOptional extends false
        ? ResolveInputScalar<Type["name"], Schema>
        : null | ResolveInputScalar<Type["name"], Schema>
      : unknown;

type UnwrapVarTypeRef<Type, Schema extends SchemaLike, IsOptional> = Type extends {
  kind: "NonNullType";
  type: any;
}
  ? UnwrapVarTypeRef<Type["type"], Schema, false>
  : Type extends { kind: "ListType"; type: any }
    ? IsOptional extends false
      ? Array<UnwrapVarTypeRef<Type["type"], Schema, true>>
      : null | Array<UnwrapVarTypeRef<Type["type"], Schema, true>>
    : Type extends { kind: "NamedType"; name: any }
      ? IsOptional extends false
        ? ResolveInputScalar<Type["name"]["value"], Schema>
        : null | ResolveInputScalar<Type["name"]["value"], Schema>
      : unknown;

type VariablesWalker<Vars, Schema extends SchemaLike, Acc = {}> = Vars extends [
  infer V,
  ...infer Rest,
]
  ? VariablesWalker<
      Rest,
      Schema,
      (V extends { kind: "VariableDefinition"; variable: any; type: any }
        ? V extends { defaultValue: undefined; type: { kind: "NonNullType" } }
          ? { [N in V["variable"]["name"]["value"]]: UnwrapVarTypeRef<V["type"], Schema, true> }
          : { [N in V["variable"]["name"]["value"]]?: UnwrapVarTypeRef<V["type"], Schema, true> }
        : {}) &
        Acc
    >
  : Obj<Acc>;

type VariablesType<Doc, Schema extends SchemaLike> = Doc extends {
  kind: "Document";
  definitions: infer Defs extends readonly unknown[];
}
  ? FirstOperation<Defs> extends { variableDefinitions: any }
    ? VariablesWalker<FirstOperation<Defs>["variableDefinitions"], Schema>
    : {}
  : {};

/** The operation kind of a parsed document with one operation. Resolves to `"unknown"` for any other document. */
type OperationKindType<Doc> = Doc extends {
  kind: "Document";
  definitions: infer Defs extends readonly unknown[];
}
  ? [SingleOperation<Defs>] extends [never]
    ? "unknown"
    : SingleOperation<Defs> extends { operation: infer Operation extends string }
      ? Operation
      : "unknown"
  : "unknown";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type InferResultForSchema<T extends string, Schema extends SchemaLike> =
  parseDocument<T> extends infer Doc
    ? Doc extends never
      ? never
      : DocumentType<Doc, Schema>
    : never;

export type InferVariablesForSchema<T extends string, Schema extends SchemaLike> =
  parseDocument<T> extends infer Doc
    ? Doc extends never
      ? never
      : VariablesType<Doc, Schema>
    : never;

/**
 * The result type of a Storefront API query string, from Hydrogen's bundled schema.
 *
 * Use the type for a result shape outside a GraphQL call, such as a component prop type. Pass the
 * query text as a string literal type. For a `gql` document, use `StorefrontApi.ResultOf`. The
 * type resolves to `never` for a `gql` document.
 *
 * @publicDocs
 */
export type InferResult<T extends string> = InferResultForSchema<T, StorefrontSchema>;

/**
 * The variables type of a Storefront API query string, from Hydrogen's bundled schema.
 *
 * Use the type for a variables shape outside a GraphQL call, such as a loader parameter type. Pass
 * the query text as a string literal type. For a `gql` document, use `StorefrontApi.VariablesOf`.
 * The type resolves to `never` for a `gql` document.
 *
 * @publicDocs
 */
export type InferVariables<T extends string> = InferVariablesForSchema<T, StorefrontSchema>;

/** The operation kind of a query string, such as `query`. Resolves to `unknown` unless the query text has exactly one operation. */
export type InferOperationKind<T extends string> =
  parseDocument<T> extends infer Doc
    ? [Doc] extends [never]
      ? "unknown"
      : OperationKindType<Doc>
    : "unknown";

// ---------------------------------------------------------------------------
// @defer rules
// ---------------------------------------------------------------------------

// Keep these rules in sync with `createDeferPlan` in `src/client/deferred-plan.ts`.

type DirectiveNames<Node> = Node extends { directives: readonly (infer Directive)[] }
  ? Directive extends { name: { value: infer Name } }
    ? Name
    : never
  : never;

type DeferDirectiveArgumentNames<Node> = Node extends { directives: readonly (infer Directive)[] }
  ? Directive extends { name: { value: "defer" }; arguments: readonly (infer Argument)[] }
    ? Argument extends { name: { value: infer Name } }
      ? Name
      : never
    : never
  : never;

/**
 * The fragment that a selection sits in, for the object that the selection reads: the nearest type
 * condition, whether that fragment selects `__typename`, and whether an inline fragment on the way
 * has `@include` or `@skip`.
 */
type DeferScope = {
  condition: string | undefined;
  selectsTypename: boolean;
  conditional: boolean;
  /** Response keys that other selections of the same object fill, outside this fragment. */
  outerKeys: OuterKey;
};
/** A response key, with the type condition of the fragment whose field fills it. */
type OuterKey = readonly [key: string, condition: string | undefined];
type UntypedScope = {
  condition: undefined;
  selectsTypename: false;
  conditional: false;
  outerKeys: never;
};

/**
 * `true` for a field that always reads `__typename` into the `__typename` key, aliased or not. A
 * field with `@include` or `@skip` doesn't count: when it's skipped, the client can't tell the
 * object's type.
 */
type TypenameField<Selection> = Selection extends { kind: "Field"; name: { value: "__typename" } }
  ? FieldAlias<Selection> extends "__typename"
    ? IsConditionalNode<Selection> extends true
      ? never
      : true
    : never
  : never;

type SelectsTypename<Selections> = Selections extends readonly (infer Selection)[]
  ? [TypenameField<Selection>] extends [never]
    ? false
    : true
  : false;

type IsConditionalNode<Node> = ("include" | "skip") & DirectiveNames<Node> extends never
  ? false
  : true;

type FragmentScope<
  Node,
  Scope extends DeferScope,
  OuterKeys extends OuterKey = never,
> = Node extends {
  typeCondition: { name: { value: infer Condition extends string } };
  selectionSet: { selections: infer Selections };
}
  ? {
      condition: Condition;
      selectsTypename: SelectsTypename<Selections>;
      conditional: IsConditionalNode<Node> extends true ? true : Scope["conditional"];
      outerKeys: Scope["outerKeys"] | OuterKeys;
    }
  : {
      condition: Scope["condition"];
      selectsTypename: Scope["selectsTypename"];
      conditional: IsConditionalNode<Node> extends true ? true : Scope["conditional"];
      outerKeys: Scope["outerKeys"] | OuterKeys;
    };

/** The object type names of a type: itself for an object type, its possible types otherwise. */
type PossibleTypes<Name> = Name extends keyof StorefrontSchema["types"]
  ? StorefrontSchema["types"][Name] extends { possibleTypes: infer Types }
    ? Types
    : Name
  : Name;

/** Whether one object can match both type conditions. `undefined` stands for no condition. */
type ConditionsOverlap<A, B> = A extends string
  ? B extends string
    ? [PossibleTypes<A> & PossibleTypes<B>] extends [never]
      ? false
      : true
    : true
  : true;

/**
 * The response keys of the fields that `Selections` fill on an object under `Condition`, outside
 * deferred fragments, each with `Where`: the type condition of the fragment that holds its field. A
 * typed fragment counts when its type condition can match the same object. `Seen` stops at a
 * fragment cycle, which a document can hold while it's being edited.
 */
type ObjectKeys<
  Selections,
  Condition,
  Fragments,
  Where,
  Seen extends string = never,
> = Selections extends readonly (infer Selection)[]
  ? SelectionObjectKeys<Selection, Condition, Fragments, Where, Seen>
  : never;

type SelectionObjectKeys<
  Selection,
  Condition,
  Fragments,
  Where,
  Seen extends string,
> = Selection extends { kind: "Field" }
  ? readonly [FieldAlias<Selection>, Where]
  : IsDeferred<Selection> extends true
    ? never
    : Selection extends { selectionSet: { selections: infer Inner } }
      ? Selection extends { typeCondition: { name: { value: infer Own } } }
        ? ConditionsOverlap<Own, Condition> extends true
          ? ObjectKeys<Inner, Condition, Fragments, Own, Seen>
          : never
        : ObjectKeys<Inner, Condition, Fragments, Where, Seen>
      : Selection extends { kind: "FragmentSpread"; name: { value: infer Name extends string } }
        ? [Name] extends [Seen]
          ? never
          : Extract<Fragments, { name: { value: Name }; typeCondition: unknown }> extends {
                typeCondition: { name: { value: infer Own } };
                selectionSet: { selections: infer Inner };
              }
            ? ConditionsOverlap<Own, Condition> extends true
              ? ObjectKeys<Inner, Condition, Fragments, Own, Seen | Name>
              : never
            : never
        : never;

/** `true` when an outer key is `Key` and its fragment can match an object under `Condition`. */
type OuterKeyClash<Key, OuterKeys, Condition> = OuterKeys extends readonly [Key, infer Where]
  ? ConditionsOverlap<Where, Condition>
  : never;

/** Whether `Selections` holds a `@defer` at any depth, through fragment spreads too. */
type ContainsDefer<
  Selections,
  Fragments,
  Seen extends string = never,
> = Selections extends readonly [infer Node, ...infer Rest]
  ? IsDeferred<Node> extends true
    ? true
    : // `true extends`: a union of results holds a `@defer` when any member does.
      true extends (
          Node extends { selectionSet: { selections: infer Inner } }
            ? ContainsDefer<Inner, Fragments, Seen>
            : SpreadContainsDefer<Node, Fragments, Seen>
        )
      ? true
      : ContainsDefer<Rest, Fragments, Seen>
  : false;

/**
 * Whether a fragment spread's fragment holds a `@defer`. `Fragments` is the union of the document's
 * definitions, and `Seen` stops at a fragment cycle.
 */
type SpreadContainsDefer<Node, Fragments, Seen extends string> = Node extends {
  kind: "FragmentSpread";
  name: { value: infer Name extends string };
}
  ? [Name] extends [Seen]
    ? false
    : Extract<Fragments, { name: { value: Name }; typeCondition: unknown }> extends {
          selectionSet: { selections: infer Inner };
        }
      ? ContainsDefer<Inner, Fragments, Seen | Name>
      : false
  : false;

/** The response key of a field, or of a deferred fragment's field. */
type SelectionKey<Selection> = Selection extends { kind: "Field" }
  ? FieldAlias<Selection>
  : IsDeferred<Selection> extends true
    ? Selection extends { selectionSet: { selections: readonly [infer Field] } }
      ? FieldAlias<Field>
      : never
    : never;

/** Whether more than one of `Siblings`, the deferred field's own fragment included, uses `Key`. */
type KeyUsedTwice<Siblings, Key, Seen extends boolean = false> = Siblings extends readonly [
  infer Selection,
  ...infer Rest,
]
  ? [Key] extends [SelectionKey<Selection>]
    ? Seen extends true
      ? true
      : KeyUsedTwice<Rest, Key, true>
    : KeyUsedTwice<Rest, Key, Seen>
  : false;

type IsAbstractType<Name> = Name extends keyof StorefrontSchema["types"]
  ? StorefrontSchema["types"][Name] extends { kind: "INTERFACE" | "UNION" }
    ? true
    : false
  : false;

type TypenameViolation =
  "A typed fragment that holds a `@defer`, at any depth, needs `__typename` in that fragment, so the client knows which objects it applies to.";
type AbstractTypeViolation =
  "A `@defer` can't sit in a fragment on an interface or union. Use a fragment on an object type, such as `... on Product`.";
type KeyClashViolation =
  "A deferred field shares its response key with another field. Give one of them an alias.";
type ConditionalDeferViolation =
  "`@include` and `@skip` aren't supported on a deferred fragment or on any selection around one. Write two documents instead.";

/** The violation of a typed scope that holds a `@defer`, if any. */
type TypedScopeViolation<Scope extends DeferScope> = Scope["condition"] extends string
  ? Scope["selectsTypename"] extends false
    ? TypenameViolation
    : IsAbstractType<Scope["condition"]> extends true
      ? AbstractTypeViolation
      : never
  : never;

type DeferredFieldViolation<Field, Scope extends DeferScope, Siblings> =
  IsConditionalNode<Field> extends true
    ? ConditionalDeferViolation
    : Scope["conditional"] extends true
      ? ConditionalDeferViolation
      : [TypedScopeViolation<Scope>] extends [never]
        ? KeyUsedTwice<Siblings, FieldAlias<Field>> extends true
          ? KeyClashViolation
          : true extends OuterKeyClash<FieldAlias<Field>, Scope["outerKeys"], Scope["condition"]>
            ? KeyClashViolation
            : never
        : TypedScopeViolation<Scope>;

type InlineDeferViolation<
  Node,
  Selections,
  Scope extends DeferScope,
  Siblings,
  Fragments,
> = Node extends {
  typeCondition: { kind: "NamedType" };
}
  ? "A deferred fragment can't have a type condition. Put `... @defer { field }` inside the typed fragment instead."
  : IsConditionalNode<Node> extends true
    ? ConditionalDeferViolation
    : "if" extends DeferDirectiveArgumentNames<Node>
      ? "`@defer` doesn't support the `if` argument. Write two documents instead."
      : Selections extends readonly [infer Field extends { kind: "Field" }]
        ?
            | DeferredFieldViolation<Field, Scope, Siblings>
            // The deferred field's own selections start a new object, with the same rules.
            | (Field extends { selectionSet: { selections: infer Inner } }
                ? DeferViolationInSelections<Inner, UntypedScope, Fragments>
                : never)
        : "A deferred fragment must select exactly one field, such as `... @defer { cart { id } }`.";

/** A field's selections start a new object; a typed scope around a nested `@defer` needs `__typename`. */
type FieldViolation<Field, Inner, Scope extends DeferScope, Fragments> =
  | DeferViolationInSelections<Inner, UntypedScope, Fragments>
  | (true extends ContainsDefer<Inner, Fragments>
      ? Scope["conditional"] extends true
        ? ConditionalDeferViolation
        : IsConditionalNode<Field> extends true
          ? ConditionalDeferViolation
          : TypedScopeViolation<Scope>
      : never);

type DeferViolationInSelections<
  Selections,
  Scope extends DeferScope,
  Fragments,
  Siblings = Selections,
  Before extends readonly unknown[] = [],
> = Selections extends readonly [infer Node, ...infer Rest]
  ?
      | (Node extends { kind: "FragmentSpread" }
          ? IsDeferred<Node> extends true
            ? "`@defer` isn't supported on fragment spreads. Use an inline fragment, such as `... @defer { field }`."
            : never
          : Node extends { selectionSet: { selections: infer Inner } }
            ? Node extends { kind: "InlineFragment" }
              ? IsDeferred<Node> extends true
                ? InlineDeferViolation<Node, Inner, Scope, Siblings, Fragments>
                : DeferViolationInSelections<
                    Inner,
                    FragmentScope<
                      Node,
                      Scope,
                      FragmentOuterKeys<Node, [...Before, ...Rest], Scope, Fragments>
                    >,
                    Fragments
                  >
              : FieldViolation<Node, Inner, Scope, Fragments>
            : never)
      | DeferViolationInSelections<Rest, Scope, Fragments, Siblings, [...Before, Node]>
  : never;

/**
 * For an inline fragment, the keys that the other selections of its object fill, such as
 * `... on Node { id }` next to `... on Product { … }`, or `name` next to `... { … }`. A typed
 * fragment collects the keys under its own type condition, an untyped one under the enclosing one.
 */
type FragmentOuterKeys<Node, Others, Scope extends DeferScope, Fragments> = Node extends {
  typeCondition: { name: { value: infer Condition } };
}
  ? ObjectKeys<Others, Condition, Fragments, Scope["condition"]>
  : ObjectKeys<Others, Scope["condition"], Fragments, Scope["condition"]>;

/**
 * The message for each `@defer` in a query string that the Storefront API client can't stream
 * safely, or `never` when every `@defer` follows the rules. The messages name the rules: a deferred
 * fragment is inline, without a type condition, `if`, `@include`, or `@skip`, and selects exactly
 * one field whose response key no other field in the selection uses. No inline fragment or field
 * around it has `@include` or `@skip`, and a typed fragment that holds it, at any depth, selects
 * `__typename` and is on an object type.
 */
export type InferDeferRuleViolation<T extends string> = T extends `${string}@defer${string}`
  ? parseDocument<T> extends { definitions: infer Defs extends readonly unknown[] }
    ? DefinitionViolation<Defs[number], Defs[number]>
    : never
  : never;

/**
 * The violations of each definition, checked one at a time. A fragment definition's type condition
 * scopes its selections; an operation has none.
 */
type DefinitionViolation<Def, Definitions> = Def extends {
  selectionSet: { selections: infer Selections };
}
  ? DeferViolationInSelections<Selections, FragmentScope<Def, UntypedScope>, Definitions>
  : never;

type DeclaredNameOfType<Definition, Types> = Definition extends {
  variable: { name: { value: infer Name extends keyof Types } };
  type: infer Type;
}
  ? (Type extends { kind: "NonNullType"; type: infer Inner } ? Inner : Type) extends {
      kind: "NamedType";
      name: { value: Types[Name] };
    }
    ? Name
    : never
  : never;

/**
 * Names of the first operation's variables that are declared with the named
 * type `Types` maps them to, nullable or non-null. List types never match.
 */
export type InferVariableNamesDeclaredAs<T extends string, Types extends Record<string, string>> =
  parseDocument<T> extends infer Doc
    ? Doc extends { kind: "Document"; definitions: infer Defs extends readonly unknown[] }
      ? FirstOperation<Defs> extends { variableDefinitions: infer Vars extends readonly unknown[] }
        ? DeclaredNameOfType<Vars[number], Types>
        : never
      : never
    : never;

type IsExactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/**
 * Names of the variables whose resolved type is exactly the enum `Types` maps
 * them to in `Introspection`. Documents without source text only expose
 * resolved variable types, so an exact enum match stands in for the declared
 * type that `InferVariableNamesDeclaredAs` reads from the source.
 */
export type InferVariableNamesByEnumValue<
  Variables,
  Types extends Record<string, string>,
  Introspection extends { types: Record<Types[keyof Types], { enumValues: unknown }> },
> = {
  [K in keyof Variables & keyof Types]-?: IsExactly<
    NonNullable<Variables[K]>,
    Introspection["types"][Types[K]]["enumValues"]
  > extends true
    ? K
    : never;
}[keyof Variables & keyof Types];
