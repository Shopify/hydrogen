import { describe, expectTypeOf, it } from "vitest";

import type { CollectionData, SearchCollectionData } from "./collection";
import type { CollectionViewCollection, CollectionViewOptions } from "./collection-view";
import type {
  CollectionController,
  CollectionControllerStore,
  createCollectionController,
} from "./controller";
import type { AvailableFilter, AvailableFilterValue } from "./state";

type BaseFilterValue = {
  id: string;
  label: string;
  count: number;
  input: string;
};

type QuerySwatch = {
  color?: string | null;
  image?: { previewImage?: { url: string } | null } | null;
} | null;

type ValueWithSwatch = BaseFilterValue & {
  swatch: QuerySwatch;
};

describe("collection filter types", () => {
  it("preserves swatch only when selected by the query value type", () => {
    expectTypeOf<AvailableFilterValue>().toEqualTypeOf<BaseFilterValue>();

    // @ts-expect-error swatch is not available unless the query value type selects it.
    expectTypeOf<AvailableFilterValue["swatch"]>();

    expectTypeOf<AvailableFilterValue<ValueWithSwatch>["swatch"]>().toEqualTypeOf<QuerySwatch>();
    expectTypeOf<AvailableFilter<ValueWithSwatch>["values"][number]["swatch"]>().toEqualTypeOf<
      QuerySwatch
    >();
  });
});

describe("collection view types", () => {
  it("accepts a full query type", () => {
    expectTypeOf<{
      collection: { id: string; handle: string; title: string; products: { nodes: [] } };
      productsCount: number;
    }>().toMatchTypeOf<CollectionViewOptions>();
    expectTypeOf<{ id: null; handle: string }>().toMatchTypeOf<CollectionViewCollection>();
  });

  it("requires the collection ID", () => {
    // @ts-expect-error a query that forgets `id` must fail typechecking.
    expectTypeOf<{ handle: string }>().toMatchTypeOf<CollectionViewCollection>();
  });
});

describe("collection controller types", () => {
  type Create = typeof createCollectionController;
  const options = { urlSearch: "", navigate: () => {} };

  it("gives update() only the data type of the page", () => {
    const collection = (create: Create) =>
      create({ ...options, data: { handle: "shoes", dataSearch: "" } });
    const search = (create: Create) =>
      create({ ...options, data: { dataSearch: "q=hat", totalCount: 3 } });
    const either = (create: Create, data: CollectionData | SearchCollectionData) =>
      create({ ...options, data });

    expectTypeOf<ReturnType<typeof collection>>().toEqualTypeOf<
      CollectionController<CollectionData>
    >();
    expectTypeOf<ReturnType<typeof search>>().toEqualTypeOf<
      CollectionController<SearchCollectionData>
    >();
    expectTypeOf<ReturnType<typeof either>>().toEqualTypeOf<CollectionController>();
  });

  it("hides the store methods that the controller calls", () => {
    expectTypeOf<CollectionControllerStore>().not.toHaveProperty("settle");
    expectTypeOf<CollectionControllerStore>().not.toHaveProperty("syncFromParams");
    expectTypeOf<CollectionControllerStore>().not.toHaveProperty("matchesParams");
    expectTypeOf<CollectionControllerStore>().not.toHaveProperty("setOnBrowseChange");
  });
});
