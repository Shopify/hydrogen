import { z } from "zod";

import { MAX_STRING } from "./standard-events.ts";
import { publicStorefrontClient, readData, type StorefrontLocale } from "./storefront.ts";

export const PRODUCTS_PER_PAGE = 50;
export const PAGE_LIMIT = 5;
/** `pinNonDefaultVariant` examines at most this many variants of each product. */
export const VARIANTS_PER_PRODUCT = 10;
/**
 * `pinVariantWithTwoUnits` checks at most this many variants in one run. Each check creates one
 * cart on the shop that nothing uses.
 */
export const STOCK_CHECK_LIMIT = 5;
/** The quantity that the stock check puts in its cart. */
const STOCK_CHECK_QUANTITY = 2;

export type PinnedVariant = {
  productHandle: string;
  productTitle: string;
  variantId: string;
  selectedOptions: Array<{ name: string; value: string }>;
};

/** What a pin function returns: the pinned store data, or why nothing could be pinned. */
export type Pin<P> = { status: "pinned"; pinned: P } | { status: "skipped"; reason: string };

// Not `$country` or `$language`: the client would fill those from its locale. The pin functions
// pass the discovered context explicitly, with `inContext`. The same applies to
// `VARIANT_CHOICE_QUERY`.
const CATALOG_QUERY = `query AgenticE2ECatalog($first: Int!, $after: String, $storefrontCountry: CountryCode!, $storefrontLanguage: LanguageCode!) @inContext(country: $storefrontCountry, language: $storefrontLanguage) {
  products(first: $first, after: $after, sortKey: ID, query: "available_for_sale:true") {
    pageInfo { hasNextPage endCursor }
    nodes {
      title handle requiresSellingPlan
      selectedOrFirstAvailableVariant { id availableForSale selectedOptions { name value } }
    }
  }
}`;

const VARIANT_CHOICE_QUERY = `query AgenticE2EVariantChoice($first: Int!, $after: String, $variants: Int!, $storefrontCountry: CountryCode!, $storefrontLanguage: LanguageCode!) @inContext(country: $storefrontCountry, language: $storefrontLanguage) {
  products(first: $first, after: $after, sortKey: ID, query: "available_for_sale:true") {
    pageInfo { hasNextPage endCursor }
    nodes {
      title handle requiresSellingPlan
      selectedOrFirstAvailableVariant { id }
      variants(first: $variants) { nodes { id availableForSale selectedOptions { name value } } }
    }
  }
}`;

// A tokenless `cartCreate` with one line. It reads only the line quantities, the variant of each
// line (to find the checked line), and `userErrors`: not the cart ID or the checkout URL.
const STOCK_CHECK_MUTATION = `mutation AgenticE2EStockCheck($lines: [CartLineInput!]!, $storefrontCountry: CountryCode!, $storefrontLanguage: LanguageCode!) @inContext(country: $storefrontCountry, language: $storefrontLanguage) {
  cartCreate(input: { lines: $lines }) {
    cart { lines(first: 10) { nodes { quantity merchandise { ... on ProductVariant { id } } } } }
    userErrors { code message }
  }
}`;

const stockCheckSchema = z.object({
  cartCreate: z.object({
    cart: z
      .object({
        lines: z.object({
          nodes: z.array(
            z.object({
              quantity: z.number(),
              merchandise: z.object({ id: z.string().optional() }),
            }),
          ),
        }),
      })
      .nullable(),
    userErrors: z.array(z.object({ code: z.string().nullable(), message: z.string() })),
  }),
});

const selectedOptionsSchema = z.array(z.object({ name: z.string(), value: z.string() }));

/** A page of `products` with `pageInfo` and nodes that match `product`. */
function catalogPageSchema<Product extends z.ZodType>(product: Product) {
  return z.object({
    products: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      nodes: z.array(product),
    }),
  });
}

const defaultVariantPageSchema = catalogPageSchema(
  z.object({
    title: z.string(),
    handle: z.string(),
    requiresSellingPlan: z.boolean(),
    // Nullable in the schema: the field must be present, but it can be null.
    selectedOrFirstAvailableVariant: z
      .object({
        id: z.string(),
        availableForSale: z.boolean(),
        selectedOptions: selectedOptionsSchema,
      })
      .nullable(),
  }),
);
type CatalogProduct = z.infer<typeof defaultVariantPageSchema>["products"]["nodes"][number];

const variantChoicePageSchema = catalogPageSchema(
  z.object({
    title: z.string(),
    handle: z.string(),
    requiresSellingPlan: z.boolean(),
    selectedOrFirstAvailableVariant: z.object({ id: z.string() }).nullable(),
    variants: z.object({
      nodes: z.array(
        z.object({
          id: z.string(),
          availableForSale: z.boolean(),
          selectedOptions: selectedOptionsSchema,
        }),
      ),
    }),
  }),
);
type VariantChoiceProduct = z.infer<typeof variantChoicePageSchema>["products"]["nodes"][number];

type PageInfo = { hasNextPage: boolean; endCursor: string | null };

/**
 * Pins the `selectedOrFirstAvailableVariant` of the first product, in product ID order, that does
 * not require a selling plan and whose variant is available for sale in `context`. Reads at most
 * `PAGE_LIMIT` pages. API and response-shape errors throw.
 */
export async function pinVariant(
  storefrontUrl: URL,
  context: StorefrontLocale,
  signal: AbortSignal,
): Promise<Pin<PinnedVariant>> {
  const client = publicStorefrontClient(storefrontUrl);
  return searchCatalog(
    () => "No eligible variant",
    async (after) => {
      const products = await readDefaultVariantPage(client, after, context, signal);
      return {
        pageInfo: products.pageInfo,
        found: found(firstPin(products.nodes, defaultVariant)),
      };
    },
  );
}

/**
 * Pins the first of the variants that `pinVariant` examines, in the same order, of which the shop
 * accepts {@link STOCK_CHECK_QUANTITY} units. For each variant, one tokenless `cartCreate` in
 * `context` asks for that quantity. The variant is accepted when the cart has a line of that
 * variant with exactly that quantity and there are no `userErrors`. Each check creates one cart
 * that nothing uses, so at most {@link STOCK_CHECK_LIMIT} variants are checked. Reads at most
 * `PAGE_LIMIT` pages. API and response-shape errors throw.
 */
export async function pinVariantWithTwoUnits(
  storefrontUrl: URL,
  context: StorefrontLocale,
  signal: AbortSignal,
): Promise<Pin<PinnedVariant>> {
  const client = publicStorefrontClient(storefrontUrl);
  let checked = 0;
  const notFound = (): string =>
    checked === 0
      ? "No eligible variant"
      : `No variant could be added to a cart with ${STOCK_CHECK_QUANTITY} units (${checked} eligible ${checked === 1 ? "variant" : "variants"} checked)`;
  return searchCatalog(notFound, async (after) => {
    const products = await readDefaultVariantPage(client, after, context, signal);
    for (const candidate of products.nodes.map(defaultVariant)) {
      if (candidate === undefined) continue;
      checked += 1;
      if (await acceptsStockCheck(client, candidate.variantId, context, signal)) {
        return { pageInfo: products.pageInfo, found: found(candidate) };
      }
      if (checked === STOCK_CHECK_LIMIT) {
        const reason = `${notFound()}: the ${STOCK_CHECK_LIMIT}-variant check limit was reached.`;
        return { pageInfo: products.pageInfo, found: { status: "skipped", reason } };
      }
    }
    return { pageInfo: products.pageInfo, found: undefined };
  });
}

type StorefrontClient = ReturnType<typeof publicStorefrontClient>;

/** The `@inContext` variables of every catalog query and mutation: the discovered context. */
function inContext(context: StorefrontLocale) {
  return { storefrontCountry: context.country, storefrontLanguage: context.language };
}

async function readDefaultVariantPage(
  client: StorefrontClient,
  after: string | null,
  context: StorefrontLocale,
  signal: AbortSignal,
) {
  const variables = {
    first: PRODUCTS_PER_PAGE,
    after,
    ...inContext(context),
  };
  const result = await client.graphql(CATALOG_QUERY, { variables, signal });
  return readData(result, defaultVariantPageSchema).products;
}

/** One `cartCreate` with {@link STOCK_CHECK_QUANTITY} units of the variant. */
async function acceptsStockCheck(
  client: StorefrontClient,
  variantId: string,
  context: StorefrontLocale,
  signal: AbortSignal,
): Promise<boolean> {
  const variables = {
    lines: [{ merchandiseId: variantId, quantity: STOCK_CHECK_QUANTITY }],
    ...inContext(context),
  };
  const result = await client.graphql(STOCK_CHECK_MUTATION, { variables, signal });
  const { cart, userErrors } = readData(result, stockCheckSchema).cartCreate;
  if (userErrors.length > 0 || cart === null) return false;
  return cart.lines.nodes.some(
    (line) => line.merchandise.id === variantId && line.quantity === STOCK_CHECK_QUANTITY,
  );
}

/**
 * Pins a variant that is not the default one. It takes the first product, in product ID order,
 * that does not require a selling plan, has a `selectedOrFirstAvailableVariant` (the default), and
 * has at least 2 variants available for sale in `context` among its first `VARIANTS_PER_PRODUCT`
 * variants. It pins the first of those, in API order, that is not the default. Reads at most
 * `PAGE_LIMIT` pages. API and response-shape errors throw.
 */
export async function pinNonDefaultVariant(
  storefrontUrl: URL,
  context: StorefrontLocale,
  signal: AbortSignal,
): Promise<Pin<PinnedVariant>> {
  const client = publicStorefrontClient(storefrontUrl);
  return searchCatalog(
    () => "No product with at least 2 variants available for sale",
    async (after) => {
      const variables = {
        first: PRODUCTS_PER_PAGE,
        after,
        variants: VARIANTS_PER_PRODUCT,
        ...inContext(context),
      };
      const result = await client.graphql(VARIANT_CHOICE_QUERY, { variables, signal });
      const { products } = readData(result, variantChoicePageSchema);
      return {
        pageInfo: products.pageInfo,
        found: found(firstPin(products.nodes, nonDefaultVariant)),
      };
    },
  );
}

/**
 * Reads catalog pages with `readPage`, from the first page on, until a page has a result (a pin,
 * or a skip that ends the search), the catalog ends, or `PAGE_LIMIT` pages were read. `notFound`
 * starts the skip reason. It is read when the search ends.
 */
async function searchCatalog(
  notFound: () => string,
  readPage: (
    after: string | null,
  ) => Promise<{ pageInfo: PageInfo; found: Pin<PinnedVariant> | undefined }>,
): Promise<Pin<PinnedVariant>> {
  let after: string | null = null;
  for (let page = 1; page <= PAGE_LIMIT; page++) {
    const { pageInfo, found: result } = await readPage(after);
    if (result !== undefined) return result;
    if (!pageInfo.hasNextPage) {
      return { status: "skipped", reason: `${notFound()}: the catalog was searched to the end.` };
    }
    if (pageInfo.endCursor === null) {
      throw new Error(`Catalog pagination returned no cursor after page ${page}.`);
    }
    after = pageInfo.endCursor;
  }
  return {
    status: "skipped",
    reason: `${notFound()}: the ${PAGE_LIMIT}-page limit was reached (${PRODUCTS_PER_PAGE} products per page).`,
  };
}

function found(pinned: PinnedVariant | undefined): Pin<PinnedVariant> | undefined {
  return pinned === undefined ? undefined : { status: "pinned", pinned };
}

function firstPin<Product>(
  products: Product[],
  pick: (product: Product) => PinnedVariant | undefined,
): PinnedVariant | undefined {
  return products.map(pick).find((variant) => variant !== undefined);
}

function defaultVariant(product: CatalogProduct): PinnedVariant | undefined {
  const variant = product.selectedOrFirstAvailableVariant;
  if (product.requiresSellingPlan || variant?.availableForSale !== true) return undefined;
  return pinnedVariant(product, variant);
}

function nonDefaultVariant(product: VariantChoiceProduct): PinnedVariant | undefined {
  const defaultId = product.selectedOrFirstAvailableVariant?.id;
  if (product.requiresSellingPlan || defaultId === undefined) return undefined;
  const available = product.variants.nodes.filter((variant) => variant.availableForSale);
  if (available.length < 2) return undefined;
  const variant = available.find((candidate) => candidate.id !== defaultId);
  return variant === undefined ? undefined : pinnedVariant(product, variant);
}

function pinnedVariant(
  product: { handle: string; title: string },
  variant: { id: string; selectedOptions: PinnedVariant["selectedOptions"] },
): PinnedVariant {
  return {
    productHandle: product.handle,
    productTitle: product.title,
    variantId: variant.id,
    selectedOptions: variant.selectedOptions,
  };
}

/** `pinCollectionProduct` and `pinCollectionFilter` read at most this many collections. */
export const COLLECTIONS_SEARCHED = 20;
/**
 * `pinCollectionProduct` and `pinCollectionFilter` read at most this many products of each
 * collection.
 */
export const PRODUCTS_PER_COLLECTION = 50;

/** The pin of `browse-from-collection`: one collection and one product in it. */
export type PinnedCollectionProduct = {
  collectionHandle: string;
  productHandle: string;
  productTitle: string;
};

// No product filter and no sort key: the products come in the collection's default order, as on
// the storefront's collection page.
const COLLECTION_PRODUCT_QUERY = `query AgenticE2ECollectionProduct($collections: Int!, $products: Int!, $storefrontCountry: CountryCode!, $storefrontLanguage: LanguageCode!) @inContext(country: $storefrontCountry, language: $storefrontLanguage) {
  collections(first: $collections) {
    nodes {
      handle
      products(first: $products) { nodes { handle title availableForSale } }
    }
  }
}`;

const collectionProductSchema = z.object({
  collections: z.object({
    nodes: z.array(
      z.object({
        handle: z.string(),
        products: z.object({
          nodes: z.array(
            z.object({ handle: z.string(), title: z.string(), availableForSale: z.boolean() }),
          ),
        }),
      }),
    ),
  }),
});

/**
 * Pins the first of the first {@link COLLECTIONS_SEARCHED} collections, in API order, that has an
 * eligible product among its first {@link PRODUCTS_PER_COLLECTION} products, in the collection's
 * default order, and the first eligible product in it. Eligible: available for sale in `context`,
 * and no other product read for that collection has the same title (the agent finds the product
 * by its title). One request. API and response-shape errors throw.
 */
export async function pinCollectionProduct(
  storefrontUrl: URL,
  context: StorefrontLocale,
  signal: AbortSignal,
): Promise<Pin<PinnedCollectionProduct>> {
  const client = publicStorefrontClient(storefrontUrl);
  const variables = {
    collections: COLLECTIONS_SEARCHED,
    products: PRODUCTS_PER_COLLECTION,
    ...inContext(context),
  };
  const result = await client.graphql(COLLECTION_PRODUCT_QUERY, { variables, signal });
  const collections = readData(result, collectionProductSchema).collections.nodes;
  for (const collection of collections) {
    const products = collection.products.nodes;
    const product = products.find(
      (candidate) =>
        candidate.availableForSale &&
        products.filter((other) => other.title === candidate.title).length === 1,
    );
    if (product !== undefined) {
      return {
        status: "pinned",
        pinned: {
          collectionHandle: collection.handle,
          productHandle: product.handle,
          productTitle: product.title,
        },
      };
    }
  }
  const searched = `${collections.length} ${collections.length === 1 ? "collection" : "collections"} searched`;
  return {
    status: "skipped",
    reason: `No collection has a product that is available for sale and has a unique title among its first ${PRODUCTS_PER_COLLECTION} products (${searched}).`,
  };
}

/** The filter kinds that `pinCollectionFilter` can pin: the key of the filter's `input`. */
const FILTER_KINDS = new Set([
  "productType",
  "productVendor",
  "tag",
  "category",
  "variantOption",
  "productMetafield",
  "variantMetafield",
]);
/**
 * `pinCollectionFilter` checks at most this many candidate values with a filtered product query.
 */
export const FILTER_CHECK_LIMIT = 5;

/** A Storefront API `ProductFilter`: the parsed `input` of a filter value. */
export type ProductFilter = Record<string, unknown>;

/** The pin of `filter-collection`: one filter value of one collection. */
export type PinnedCollectionFilter = {
  collectionHandle: string;
  filterLabel: string;
  valueLabel: string;
  /** The parsed `input` of the value. */
  productFilter: ProductFilter;
  /** The value's `count`: the number of the collection's products that match it. */
  count: number;
};

// `filters` describe every product of the collection, not only the products that are read.
const COLLECTION_FILTERS_QUERY = `query AgenticE2ECollectionFilters($collections: Int!, $products: Int!, $storefrontCountry: CountryCode!, $storefrontLanguage: LanguageCode!) @inContext(country: $storefrontCountry, language: $storefrontLanguage) {
  collections(first: $collections) {
    nodes {
      handle
      products(first: $products) {
        nodes { id }
        filters { label type values { label count input } }
      }
    }
  }
}`;

const COLLECTION_FILTER_CHECK_QUERY = `query AgenticE2ECollectionFilterCheck($handle: String!, $first: Int!, $filters: [ProductFilter!], $storefrontCountry: CountryCode!, $storefrontLanguage: LanguageCode!) @inContext(country: $storefrontCountry, language: $storefrontLanguage) {
  collection(handle: $handle) {
    products(first: $first, filters: $filters) { pageInfo { hasNextPage } nodes { id } }
  }
}`;

const collectionFiltersSchema = z.object({
  collections: z.object({
    nodes: z.array(
      z.object({
        handle: z.string(),
        products: z.object({
          nodes: z.array(z.object({ id: z.string() })),
          filters: z.array(
            z.object({
              label: z.string(),
              type: z.string(),
              values: z.array(z.object({ label: z.string(), count: z.int(), input: z.string() })),
            }),
          ),
        }),
      }),
    ),
  }),
});
type CollectionFilter = z.infer<
  typeof collectionFiltersSchema
>["collections"]["nodes"][number]["products"]["filters"][number];

const collectionFilterCheckSchema = z.object({
  collection: z
    .object({
      products: z.object({
        pageInfo: z.object({ hasNextPage: z.boolean() }),
        nodes: z.array(z.object({ id: z.string() })),
      }),
    })
    .nullable(),
});

/**
 * Pins one filter value of one of the first {@link COLLECTIONS_SEARCHED} collections. One request
 * reads, for each collection, its filters and its first {@link PRODUCTS_PER_COLLECTION} product
 * IDs. An eligible value:
 *
 * - is in a filter of type `LIST` whose `input` kind is in {@link FILTER_KINDS}. This leaves out
 *   availability, price, `BOOLEAN` filters, and `taxonomyMetafield` (Hydrogen sends another shape
 *   for it, Shopify/hydrogen#4242);
 * - has a `count` of at least 1 that is lower than the number of products read, so the filter
 *   removes products from the collection page;
 * - has a non-empty label that no other value of its filter has, in a filter with a non-empty
 *   label that no other filter of the collection has (the agent finds them by their labels);
 * - has no string longer than {@link MAX_STRING} in its `input` (the event recorder records a
 *   longer string as `null`).
 *
 * The candidates are tried by `count`, smallest first, then in API order. For each, one more
 * request reads `products(first: count + 1, filters: [input])` of the collection: the value is
 * pinned when it returns exactly `count` products and no next page. At most
 * {@link FILTER_CHECK_LIMIT} candidates are checked. API and response-shape errors throw.
 */
export async function pinCollectionFilter(
  storefrontUrl: URL,
  context: StorefrontLocale,
  signal: AbortSignal,
): Promise<Pin<PinnedCollectionFilter>> {
  const client = publicStorefrontClient(storefrontUrl);
  const variables = {
    collections: COLLECTIONS_SEARCHED,
    products: PRODUCTS_PER_COLLECTION,
    ...inContext(context),
  };
  const result = await client.graphql(COLLECTION_FILTERS_QUERY, { variables, signal });
  const collections = readData(result, collectionFiltersSchema).collections.nodes;
  const candidates = collections
    .flatMap((collection) =>
      eligibleValues(collection.products.filters, collection.products.nodes.length).map(
        (value) => ({ collectionHandle: collection.handle, ...value }),
      ),
    )
    // A stable sort: API order for the same count.
    .toSorted((first, second) => first.count - second.count);
  if (candidates.length === 0) {
    const searched = `${collections.length} ${collections.length === 1 ? "collection" : "collections"} searched`;
    return {
      status: "skipped",
      reason: `No collection has a LIST filter value that removes some of its first ${PRODUCTS_PER_COLLECTION} products and has unique labels (${searched}).`,
    };
  }
  const checked = candidates.slice(0, FILTER_CHECK_LIMIT);
  for (const candidate of checked) {
    const checkVariables = {
      handle: candidate.collectionHandle,
      first: candidate.count + 1,
      filters: [candidate.productFilter],
      ...inContext(context),
    };
    const check = await client.graphql(COLLECTION_FILTER_CHECK_QUERY, {
      variables: checkVariables,
      signal,
    });
    const products = readData(check, collectionFilterCheckSchema).collection?.products;
    if (products?.nodes.length === candidate.count && !products.pageInfo.hasNextPage) {
      return { status: "pinned", pinned: candidate };
    }
  }
  const limit =
    checked.length < candidates.length
      ? `: the ${FILTER_CHECK_LIMIT}-value check limit was reached`
      : "";
  return {
    status: "skipped",
    reason: `No filter value returned exactly its count of products in a filtered product query (${checked.length} ${checked.length === 1 ? "value" : "values"} checked)${limit}.`,
  };
}

/** The eligible values of one collection's filters, in API order. See `pinCollectionFilter`. */
function eligibleValues(
  filters: CollectionFilter[],
  productsRead: number,
): Array<Omit<PinnedCollectionFilter, "collectionHandle">> {
  const filterLabels = filters.map((filter) => filter.label);
  return filters.flatMap((filter) => {
    if (filter.type !== "LIST" || !isUniqueLabel(filter.label, filterLabels)) return [];
    const valueLabels = filter.values.map((value) => value.label);
    return filter.values.flatMap((value) => {
      const productFilter = parseFilterInput(value.input);
      if (
        productFilter === undefined ||
        value.count < 1 ||
        value.count >= productsRead ||
        !isUniqueLabel(value.label, valueLabels)
      ) {
        return [];
      }
      return [
        { filterLabel: filter.label, valueLabel: value.label, productFilter, count: value.count },
      ];
    });
  });
}

function isUniqueLabel(label: string, labels: string[]): boolean {
  return label.trim() !== "" && labels.filter((other) => other === label).length === 1;
}

/**
 * The parsed `input`, when it is an object with one key in {@link FILTER_KINDS} and no string
 * longer than {@link MAX_STRING}. Else `undefined`.
 */
function parseFilterInput(input: string): ProductFilter | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return undefined;
  }
  const filter = productFilterSchema.safeParse(parsed);
  if (!filter.success || Array.isArray(parsed)) return undefined;
  const keys = Object.keys(filter.data);
  const [kind] = keys;
  if (keys.length !== 1 || kind === undefined || !FILTER_KINDS.has(kind)) return undefined;
  return hasLongString(filter.data) ? undefined : filter.data;
}

const productFilterSchema = z.record(z.string(), z.unknown());

function hasLongString(value: unknown): boolean {
  if (typeof value === "string") return value.length > MAX_STRING;
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some(hasLongString);
}

/** `pinSearchProduct` reads at most this many products, and searches for each one's title. */
export const SEARCH_CANDIDATES = 10;
/** `pinSearchProduct` reads this many results of each search. */
export const SEARCH_RESULTS = 10;
/** The pinned product must be among this many first search results. */
export const SEARCH_TOP_RESULTS = 3;
/** The longest title that `pinSearchProduct` searches for, in JavaScript string code units. */
export const MAX_SEARCH_TITLE_LENGTH = 200;

/** The pin of `search-for-product`: one product, found by a search for its title. */
export type PinnedSearchProduct = {
  productHandle: string;
  productTitle: string;
};

const SEARCH_CANDIDATES_QUERY = `query AgenticE2ESearchCandidates($first: Int!, $storefrontCountry: CountryCode!, $storefrontLanguage: LanguageCode!) @inContext(country: $storefrontCountry, language: $storefrontLanguage) {
  products(first: $first, sortKey: ID, query: "available_for_sale:true") { nodes { handle title } }
}`;

// The arguments of the React Router template's search page for a new search: only products, by
// relevance, with no filter, no `unavailableProducts` argument (the API default), and no `prefix`.
// The template reads 9 results for each page. This query reads `SEARCH_RESULTS`.
const SEARCH_CHECK_QUERY = `query AgenticE2ESearchCheck($term: String!, $first: Int!, $storefrontCountry: CountryCode!, $storefrontLanguage: LanguageCode!) @inContext(country: $storefrontCountry, language: $storefrontLanguage) {
  search(query: $term, types: [PRODUCT], sortKey: RELEVANCE, first: $first) {
    nodes { ... on Product { handle title } }
  }
}`;

const searchCandidatesSchema = z.object({
  products: z.object({ nodes: z.array(z.object({ handle: z.string(), title: z.string() })) }),
});

const searchCheckSchema = z.object({
  search: z.object({ nodes: z.array(z.object({ handle: z.string(), title: z.string() })) }),
});

/**
 * The form of a search term or a product title that `search-for-product` compares: Unicode NFC,
 * no leading or trailing whitespace, each run of whitespace as one space, and lower case
 * (`toLowerCase`, which does not depend on a locale).
 */
export function normalizeSearchText(value: string): string {
  return value.normalize("NFC").trim().replaceAll(/\s+/gu, " ").toLowerCase();
}

/**
 * Pins a product that a search for its title finds. It reads the first {@link SEARCH_CANDIDATES}
 * products available for sale in `context`, in product ID order. For each one whose title has 1
 * to {@link MAX_SEARCH_TITLE_LENGTH} characters and no leading or trailing whitespace, in that
 * order, it runs one product search for the title, in `context`, and reads the first
 * {@link SEARCH_RESULTS} results. It pins the first product that is among the first
 * {@link SEARCH_TOP_RESULTS} results and whose title, compared with
 * {@link normalizeSearchText}, no other result has. At most 1 + {@link SEARCH_CANDIDATES}
 * requests. API and response-shape errors throw.
 */
export async function pinSearchProduct(
  storefrontUrl: URL,
  context: StorefrontLocale,
  signal: AbortSignal,
): Promise<Pin<PinnedSearchProduct>> {
  const client = publicStorefrontClient(storefrontUrl);
  const candidates = await client.graphql(SEARCH_CANDIDATES_QUERY, {
    variables: { first: SEARCH_CANDIDATES, ...inContext(context) },
    signal,
  });
  const products = readData(candidates, searchCandidatesSchema).products.nodes;
  let searched = 0;
  for (const product of products) {
    const { title } = product;
    if (title === "" || title.length > MAX_SEARCH_TITLE_LENGTH || title.trim() !== title) continue;
    searched += 1;
    const result = await client.graphql(SEARCH_CHECK_QUERY, {
      variables: { term: title, first: SEARCH_RESULTS, ...inContext(context) },
      signal,
    });
    const results = readData(result, searchCheckSchema).search.nodes;
    const normalized = normalizeSearchText(title);
    const top = results
      .slice(0, SEARCH_TOP_RESULTS)
      .some((candidate) => candidate.handle === product.handle);
    const sameTitle = results.some(
      (other) => other.handle !== product.handle && normalizeSearchText(other.title) === normalized,
    );
    if (top && !sameTitle) {
      return { status: "pinned", pinned: { productHandle: product.handle, productTitle: title } };
    }
  }
  return {
    status: "skipped",
    reason: `No product available for sale is found by a search for its title: among the first ${SEARCH_CANDIDATES} products, none has a title of 1 to ${MAX_SEARCH_TITLE_LENGTH} characters, without leading or trailing spaces, whose product search shows it in the first ${SEARCH_TOP_RESULTS} results and no other result with the same title (${searched} ${searched === 1 ? "title" : "titles"} searched).`,
  };
}

/** `/` on the URL's origin: the home page. */
export function homeUrl(storefrontUrl: URL): URL {
  return new URL("/", storefrontUrl.origin);
}

/** `/collections/<handle>` on the URL's origin. */
export function collectionUrl(storefrontUrl: URL, handle: string): URL {
  return new URL(`/collections/${encodeURIComponent(handle)}`, storefrontUrl.origin);
}

/** `/products/<handle>` on the URL's origin. */
export function productUrl(storefrontUrl: URL, handle: string): URL {
  return new URL(`/products/${encodeURIComponent(handle)}`, storefrontUrl.origin);
}
