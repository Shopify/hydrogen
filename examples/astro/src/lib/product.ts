import {
  canAddToCart,
  createCartStore,
  createProductFormStore,
  gql,
  type StorefrontApi,
} from "@shopify/hydrogen";

const PRODUCT_VARIANT_FRAGMENT = gql(`
  fragment ProductVariantFields on ProductVariant {
    id
    title
    availableForSale
    sku
    selectedOptions {
      name
      value
    }
    price {
      amount
      currencyCode
    }
    compareAtPrice {
      amount
      currencyCode
    }
    image {
      id
      url
      altText
      width
      height
    }
    product {
      title
      handle
    }
  }
`);

// The option fields, the encoded variant fields and the adjacent variants let
// `createProductFormStore` tell which option values exist and which ones are selected.
export const PRODUCT_QUERY = gql(
  `
  query Product($handle: String!, $selectedOptions: [SelectedOptionInput!]!) {
    product(handle: $handle) {
      id
      handle
      title
      vendor
      description
      requiresSellingPlan
      encodedVariantExistence
      encodedVariantAvailability
      priceRange {
        minVariantPrice {
          amount
          currencyCode
        }
      }
      images(first: 10) {
        nodes {
          url
          altText
        }
      }
      options {
        name
        optionValues {
          name
          firstSelectableVariant {
            ...ProductVariantFields
          }
          swatch {
            color
          }
        }
      }
      selectedOrFirstAvailableVariant(
        selectedOptions: $selectedOptions
        ignoreUnknownOptions: true
        caseInsensitiveMatch: true
      ) {
        ...ProductVariantFields
      }
      adjacentVariants(
        selectedOptions: $selectedOptions
        ignoreUnknownOptions: true
        caseInsensitiveMatch: true
      ) {
        ...ProductVariantFields
      }
    }
    products(first: 4) {
      nodes {
        handle
        title
        featuredImage {
          url
          altText
        }
        priceRange {
          minVariantPrice {
            amount
            currencyCode
          }
        }
      }
    }
  }
`,
  [PRODUCT_VARIANT_FRAGMENT],
);

export type ProductData = NonNullable<StorefrontApi.ResultOf<typeof PRODUCT_QUERY>["product"]>;

/**
 * Works out the option grid and the selected variant on the server. The product form store reads
 * which option values exist from the product's encoded fields. Here it reads no cart, so an empty
 * cart store is enough.
 */
export function getProductSelection(product: ProductData) {
  const productForm = createProductFormStore(
    product,
    createCartStore({ initialData: { cart: null } }),
  );
  const { options, selectedVariant } = productForm.getState();
  productForm.destroy();

  return { options, selectedVariant, addable: canAddToCart(product, options) };
}

export type ProductSelection = ReturnType<typeof getProductSelection>;
