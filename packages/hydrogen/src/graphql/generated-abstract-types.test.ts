import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import { STOREFRONT_ABSTRACT_TYPES } from "./generated/storefront-abstract-types";

it("lists every interface and union of the committed schema, so the @defer planner can match type conditions", () => {
  const schema: {
    __schema: {
      types: { kind: string; name: string; possibleTypes?: { name: string }[] | null }[];
    };
  } = JSON.parse(
    readFileSync(new URL("./generated/storefront.schema.json", import.meta.url), "utf-8"),
  );
  const fromSchema = Object.fromEntries(
    schema.__schema.types
      .filter((type) => type.kind === "INTERFACE" || type.kind === "UNION")
      .map((type) => [type.name, (type.possibleTypes ?? []).map(({ name }) => name).toSorted()]),
  );

  // Run `pnpm run codegen` after a schema update to regenerate the list.
  expect(STOREFRONT_ABSTRACT_TYPES).toEqual(fromSchema);
});
