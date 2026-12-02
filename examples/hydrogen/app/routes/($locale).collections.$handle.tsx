import { VIEW_EVENT_TAG_NAME, getCollectionViewAttributes, gql } from "@shopify/hydrogen";
import { createElement } from "react";
import { redirect, useLoaderData } from "react-router";

import { PaginatedResourceSection } from "~/components/PaginatedResourceSection";
import { ProductItem } from "~/components/ProductItem";
import type { ProductItemData } from "~/components/ProductItem";
import { CollectionView as CollectionViewedAnalytics } from "~/lib/analytics";
import { localizePath } from "~/lib/locale-path";
import { getPaginationVariables } from "~/lib/pagination";
import { redirectIfHandleIsLocalized } from "~/lib/redirect";

import type { Route } from "./+types/($locale).collections.$handle";

export const meta: Route.MetaFunction = ({ data }) => {
  return [{ title: `Hydrogen | ${data?.collection.title ?? ""} Collection` }];
};

export async function loader(args: Route.LoaderArgs) {
  // Start fetching non-critical data without blocking time to first byte
  const deferredData = loadDeferredData();

  // Await the critical data required to render initial state of the page
  const criticalData = await loadCriticalData(args);

  return { ...deferredData, ...criticalData };
}

/**
 * Load data necessary for rendering content above the fold. This is the critical data
 * needed to render the page. If it's unavailable, the whole page should 400 or 500 error.
 */
async function loadCriticalData({ context, params, request }: Route.LoaderArgs) {
  const { handle } = params;
  const { storefront } = context;
  const paginationVariables = getPaginationVariables(request, {
    pageBy: 8,
  });

  if (!handle) {
    throw redirect(localizePath("/collections", storefront.locale.pathPrefix));
  }

  const { collection } = await storefront.query(COLLECTION_QUERY, {
    variables: { handle, ...paginationVariables },
  });

  if (!collection) {
    throw new Response(`Collection ${handle} not found`, {
      status: 404,
    });
  }

  // The API handle might be localized, so redirect to the localized handle
  redirectIfHandleIsLocalized(request, { handle, data: collection });

  return { collection };
}

/**
 * Load data for rendering content below the fold. This data is deferred and will be
 * fetched after the initial page load. If it's unavailable, the page should still 200.
 * Make sure to not throw any errors here, as it will cause the page to 500.
 */
function loadDeferredData() {
  return {};
}

export default function Collection() {
  const { collection } = useLoaderData<typeof loader>();

  return (
    <div className="collection">
      <h1>{collection.title}</h1>
      <p className="collection-description">{collection.description}</p>
      <PaginatedResourceSection<ProductItemData>
        connection={collection.products}
        resourcesClassName="products-grid"
        wrapResources={(resources, nodes) =>
          // Count `nodes`: it includes the pages that Pagination restores on Back or reload.
          // The page has no filters or sort, so it renders the view element without
          // `CollectionProvider`, which the `CollectionView` component needs. React Router keeps
          // this route mounted across collections, so the key gives each collection a new
          // element, which sends the view.
          createElement(
            VIEW_EVENT_TAG_NAME,
            {
              key: collection.handle,
              class: "block",
              ...getCollectionViewAttributes({ collection, productsCount: nodes.length }),
            },
            resources,
          )
        }
      >
        {({ node: product, index }) => (
          <ProductItem
            key={product.id}
            product={product}
            context="collection"
            loading={index < 8 ? "eager" : undefined}
          />
        )}
      </PaginatedResourceSection>
      <CollectionViewedAnalytics
        collection={{
          id: collection.id,
          handle: collection.handle,
        }}
      />
    </div>
  );
}

const PRODUCT_ITEM_FRAGMENT = gql(`
  fragment MoneyProductItem on MoneyV2 {
    amount
    currencyCode
  }
  fragment ProductItem on Product {
    id
    handle
    title
    featuredImage {
      id
      altText
      url
      width
      height
    }
    priceRange {
      minVariantPrice {
        ...MoneyProductItem
      }
      maxVariantPrice {
        ...MoneyProductItem
      }
    }
  }
`);

// NOTE: https://shopify.dev/docs/api/storefront/2022-04/objects/collection
const COLLECTION_QUERY = gql(
  `
  query Collection(
    $handle: String!
    $country: CountryCode
    $language: LanguageCode
    $first: Int
    $last: Int
    $startCursor: String
    $endCursor: String
  ) @inContext(country: $country, language: $language) {
    collection(handle: $handle) {
      id
      handle
      title
      description
      products(
        first: $first,
        last: $last,
        before: $startCursor,
        after: $endCursor
      ) {
        nodes {
          ...ProductItem
        }
        pageInfo {
          hasPreviousPage
          hasNextPage
          endCursor
          startCursor
        }
      }
    }
  }
`,
  [PRODUCT_ITEM_FRAGMENT],
);
