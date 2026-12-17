import { describe, expectTypeOf, it } from "vitest";

import {
  createPredictiveSearchServerHandlers,
  type PredictiveSearchDataFromHandlers,
} from "../core/index";
import { gql } from "../graphql";
import {
  usePredictiveSearch,
  usePredictiveSearchForm,
  type PredictiveSearchFormPropsOptions,
} from "./predictive-search";

const predictiveSearchHandlers = createPredictiveSearchServerHandlers({
  fragments: {
    product: gql(`
      fragment PredictiveSearchProductFragment on Product {
        vendor
      }
    `),
  },
});

type SearchData = PredictiveSearchDataFromHandlers<typeof predictiveSearchHandlers>;

describe("predictive search Vue types", () => {
  it("types state from custom predictive search server handlers", () => {
    function Consumer() {
      const state = usePredictiveSearch<SearchData>();
      type Product = (typeof state.value)["result"]["items"]["products"][number];

      expectTypeOf<Product["vendor"]>().toEqualTypeOf<string>();
    }

    void Consumer;
  });

  it("types selectors from custom predictive search server handlers", () => {
    function Consumer() {
      const vendor = usePredictiveSearch<SearchData, string>(
        (state) => state.result.items.products[0]?.vendor ?? "",
      );

      expectTypeOf(vendor.value).toEqualTypeOf<string>();
    }

    void Consumer;
  });

  it("takes onNavigate, or onSubmit and preventDefault, on the search form", () => {
    function Consumer() {
      const { formProps } = usePredictiveSearchForm();

      formProps({ class: "search", onNavigate: (url) => url });
      formProps({ preventDefault: true, onSubmit: () => {} });

      // @ts-expect-error onNavigate submits the form, so it replaces onSubmit
      formProps({ onNavigate: () => {}, onSubmit: () => {} });

      // @ts-expect-error onNavigate cancels the native submission already
      formProps({ onNavigate: () => {}, preventDefault: true });
    }

    void Consumer;
  });

  it("forwards the rest of the form props options with a wrapped onSubmit", () => {
    function SearchForm(props: PredictiveSearchFormPropsOptions) {
      const { formProps } = usePredictiveSearchForm();
      const { onSubmit, ...rest } = props;

      formProps({
        ...rest,
        onSubmit: (event, term) => {
          onSubmit?.(event, term);
        },
      });
    }

    void SearchForm;
  });
});
