import {beforeEach, describe, it, expectTypeOf, vi} from 'vitest';
import {
  Cache,
  createShopifyRequestContext,
  createStorefrontClient,
  gql,
} from '../core';
import type {
  StorefrontApi,
  StorefrontGraphqlResult,
  GraphQLFormattedError,
  PrivateStorefrontClient,
  StorefrontQueryString,
  StorefrontDeferredResult,
} from './index';
import type {
  CachingStrategy,
  I18nConfig,
  ShopifyI18n,
  ShopifyRequestContext,
} from '../core';
import type {SourceOf} from '../graphql';
import type {InferDeferRuleViolation} from '../graphql/type-resolver';
import type * as StorefrontExports from './index';
import type {ResultOf, VariablesOf} from 'gql.tada';

const DEFAULT_LOCALE = {country: 'US', language: 'EN'} as const;
const DEFAULT_I18N = {defaultLocale: DEFAULT_LOCALE} as const satisfies ShopifyI18n;

const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({data: {}}))));
vi.stubGlobal('fetch', fetchMock);

function createTestRequestContext(i18n: ShopifyI18n = DEFAULT_I18N) {
  return createShopifyRequestContext({request: {headers: new Headers()}, i18n});
}

function createBuyerRequestContext(i18n: ShopifyI18n = DEFAULT_I18N) {
  return createShopifyRequestContext({
    request: {headers: new Headers()},
    i18n,
    buyerIp: '1.2.3.4',
  });
}

const SHOP_QUERY = gql(`query { shop { name } }`);
const PRODUCT_QUERY = gql(
  `query Product($handle: String!, $country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) { product(handle: $handle) { title } }`,
);
const OPTIONAL_VARS_QUERY = gql(
  `query OptVars($country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) { shop { name } }`,
);
const PRODUCT_CARD_FRAGMENT = gql(
  `fragment ProductCard on Product { title handle }`,
);
const SHOP_FIELDS_FRAGMENT = gql(
  `fragment ShopFields on Shop { description }`,
);
const PRODUCT_WITH_COMPOSED_FRAGMENT_QUERY = gql(
  `query ProductWithComposedFragment($handle: String!) { product(handle: $handle) { ...ProductCard } }`,
  [PRODUCT_CARD_FRAGMENT],
);
const SHOP_WITH_BRANDED_COMPOSED_FRAGMENT_QUERY = gql(
  gql(`query ShopWithBrandedComposedFragment { shop { name ...ShopFields } }`),
  [SHOP_FIELDS_FRAGMENT],
);
const SHOP_WITH_COMMA_SEPARATED_BRANDED_COMPOSED_FRAGMENT_QUERY = gql(
  gql(`query { shop { name, ...ShopFields } }`),
  [SHOP_FIELDS_FRAGMENT],
);
const IMAGE_FRAGMENT = gql(`fragment Image on Image { url altText }`);
const PRODUCT_CARD_WITH_IMAGE_FRAGMENT = gql(
  `fragment ProductCardWithImage on Product { handle featuredImage { ...Image } }`,
  [IMAGE_FRAGMENT],
);
const COLLECTION_CARD_WITH_IMAGE_FRAGMENT = gql(
  `fragment CollectionCardWithImage on Collection { handle image { ...Image } }`,
  [IMAGE_FRAGMENT],
);
const HOME_WITH_SHARED_SUB_FRAGMENT_QUERY = gql(
  `query HomeWithSharedSubFragment { collections(first: 1) { nodes { ...CollectionCardWithImage } } products(first: 1) { nodes { ...ProductCardWithImage } } }`,
  [PRODUCT_CARD_WITH_IMAGE_FRAGMENT, COLLECTION_CARD_WITH_IMAGE_FRAGMENT],
);
const SHOP_FIELDS_FRAGMENT_LIST: (typeof SHOP_FIELDS_FRAGMENT)[] = [SHOP_FIELDS_FRAGMENT];
const SHOP_WITH_FRAGMENT_LIST_QUERY = gql(
  `query ShopWithFragmentList { shop { name ...ShopFields } }`,
  SHOP_FIELDS_FRAGMENT_LIST,
);
const SHOP_WITH_BRANDED_FRAGMENT_LIST_QUERY = gql(
  gql(`query ShopWithBrandedFragmentList { shop { name ...ShopFields } }`),
  SHOP_FIELDS_FRAGMENT_LIST,
);
const PRODUCT_WITH_FRAGMENT_FIRST_QUERY = gql(
  `fragment ProductSummary on Product { title handle }
   query ProductWithFragmentFirst($handle: String!) { product(handle: $handle) { ...ProductSummary } }`,
);
const CART_CREATE_MUTATION = gql(
  `mutation CartCreate($input: CartInput!) { cartCreate(input: $input) { cart { id } } }`,
);
const MULTI_OPERATION_DOCUMENT = gql(
  `query A { shop { name } } query B { shop { description } }`,
);

const keyValueCache = {
  get(_key: string) {
    return undefined;
  },
  set(_key: string, _value: unknown, _options?: {ttl?: number}) {},
};

const customFetchWithCache = async (
  _input: Parameters<typeof fetch>[0],
  _init: Parameters<typeof fetch>[1],
  _options: {key: unknown; strategy: CachingStrategy},
) => Response.json({data: {shop: {name: 'Test Shop'}}});

describe('type tests', () => {
  beforeEach(() => {
    fetchMock.mockClear();
  });

  it('does not expose the gql factory', () => {
    type StorefrontModule = typeof StorefrontExports;
    type MissingExport<Name extends string> = Name extends keyof StorefrontModule ? never : true;

    expectTypeOf<MissingExport<'createStorefrontGql'>>().toEqualTypeOf<true>();
  });

  const publicClient = createStorefrontClient({
    type: 'public',
    requestContext: createTestRequestContext(),
    config: {
      storeDomain: 'test.myshopify.com',
      publicStorefrontToken: 'pub-token',
    },
  });

  describe('result inference', () => {
    it('infers result shape as { data, errors? }', () => {
      type Result = Awaited<ReturnType<typeof publicClient.graphql<typeof SHOP_QUERY>>>;
      expectTypeOf<Result>().toHaveProperty('data');
      expectTypeOf<Result>().toHaveProperty('errors');
    });

    it('result data is ResultOf<Doc> | null before narrowing', () => {
      type Result = StorefrontGraphqlResult<typeof SHOP_QUERY>;
      expectTypeOf<Result['data']>().toEqualTypeOf<ResultOf<typeof SHOP_QUERY> | null>();
    });

    it('narrows data to non-null when errors are absent', () => {
      type Result = StorefrontGraphqlResult<typeof SHOP_QUERY>;
      type CleanSuccess = Extract<Result, { errors?: undefined }>;
      // The discriminated union's payoff: no errors ⟹ data is the full result, non-null.
      expectTypeOf<CleanSuccess['data']>().toEqualTypeOf<ResultOf<typeof SHOP_QUERY>>();
    });

    it('keeps data nullable on the errors-present branch', () => {
      type Result = StorefrontGraphqlResult<typeof SHOP_QUERY>;
      type Errored = Extract<Result, { errors: GraphQLFormattedError[] }>;
      expectTypeOf<Errored['data']>().toEqualTypeOf<ResultOf<typeof SHOP_QUERY> | null>();
    });
  });

  describe('variable ergonomics', () => {
    it('optional variables do not require options arg', () => {
      () => publicClient.graphql(OPTIONAL_VARS_QUERY);
    });

    it('required variables enforce options arg', () => {
      () =>
        // @ts-expect-error — missing required variables (handle)
        publicClient.graphql(PRODUCT_QUERY);
    });
  });

  describe('i18n variable ownership', () => {
    it('keeps same-named scalar variables caller-owned and required', () => {
      const QUERY = gql(
        `query Promo($country: String!, $language: Boolean!, $handle: String! = "all") { product(handle: $handle) { metafield(namespace: "promo", key: $country) @include(if: $language) { value } } }`,
      );
      () => publicClient.graphql(QUERY, {variables: {country: 'promo-key', language: true}});
      // @ts-expect-error — missing required caller-owned variables (country, language)
      () => publicClient.graphql(QUERY);
      // @ts-expect-error — country and language stay required when other variables are passed
      () => publicClient.graphql(QUERY, {variables: {handle: 'all'}});
      // @ts-expect-error — country is a String here
      () => publicClient.graphql(QUERY, {variables: {country: 5, language: true}});
    });

    it('keeps other enums and swapped i18n enums caller-owned', () => {
      const OTHER_ENUM_QUERY = gql(
        `query Q($language: ProductSortKeys!) { products(first: 5, sortKey: $language) { nodes { id } } }`,
      );
      () => publicClient.graphql(OTHER_ENUM_QUERY, {variables: {language: 'TITLE'}});
      // @ts-expect-error — missing required caller-owned variable (language)
      () => publicClient.graphql(OTHER_ENUM_QUERY);

      const SWAPPED_QUERY = gql(
        `query Q($country: LanguageCode!, $language: CountryCode!) { shop { name } }`,
      );
      () => publicClient.graphql(SWAPPED_QUERY, {variables: {country: 'EN', language: 'US'}});
      // @ts-expect-error — missing required caller-owned variables (country, language)
      () => publicClient.graphql(SWAPPED_QUERY);
    });

    it('keeps list variables caller-owned with their nullability', () => {
      const REQUIRED_LIST_QUERY = gql(`query Q($country: [CountryCode!]!) { shop { name } }`);
      () => publicClient.graphql(REQUIRED_LIST_QUERY, {variables: {country: ['US', 'CA']}});
      // @ts-expect-error — missing required caller-owned list (country)
      () => publicClient.graphql(REQUIRED_LIST_QUERY);

      const OPTIONAL_LIST_QUERY = gql(`query Q($language: [LanguageCode!]) { shop { name } }`);
      () => publicClient.graphql(OPTIONAL_LIST_QUERY);
      () => publicClient.graphql(OPTIONAL_LIST_QUERY, {variables: {language: ['EN']}});
    });

    it('reads declarations past comments and commas, not inside strings', () => {
      const QUERY = gql(
        `query Q($handle: String = "$language: LanguageCode",, $country: # market
          CountryCode!, $language: String!,) @inContext(country: $country) { product(handle: $handle) { title } }`,
      );
      () => publicClient.graphql(QUERY, {variables: {language: 'key'}});
      // @ts-expect-error — language is a caller-owned String here
      () => publicClient.graphql(QUERY);
      // @ts-expect-error — country comes from the request context
      () => publicClient.graphql(QUERY, {variables: {language: 'key', country: 'CA'}});
    });

    it('matches the exact i18n enums for documents without source text', () => {
      type Country = StorefrontApi.VariablesOf<typeof OPTIONAL_VARS_QUERY>['country'];
      type TadaDoc = import('gql.tada').TadaDocumentNode<
        {shop: {name: string}},
        {country?: Country; language: string}
      >;
      const doc = null as unknown as TadaDoc;
      () => publicClient.graphql(doc, {variables: {language: 'key'}});
      // @ts-expect-error — language is a caller-owned String here
      () => publicClient.graphql(doc);
      // @ts-expect-error — country comes from the request context
      () => publicClient.graphql(doc, {variables: {language: 'key', country: 'CA'}});
    });
  });

  describe('StorefrontApi namespace', () => {
    it('exports ResultOf', () => {
      type R = StorefrontApi.ResultOf<typeof SHOP_QUERY>;
      expectTypeOf<R>().toEqualTypeOf<ResultOf<typeof SHOP_QUERY>>();
    });

    it('exports VariablesOf', () => {
      type V = StorefrontApi.VariablesOf<typeof PRODUCT_QUERY>;
      expectTypeOf<V>().toEqualTypeOf<VariablesOf<typeof PRODUCT_QUERY>>();
    });
  });

  describe('per-type contextual typing (autocomplete)', () => {
    it('public client accepts publicStorefrontToken alongside required fields', () => {
      createStorefrontClient({
        type: 'public',
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          publicStorefrontToken: 'pub-token',
        },
      });
    });

    it('public client accepts all optional fields from PublicClientOptions', () => {
      createStorefrontClient({
        type: 'public',
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          publicStorefrontToken: 'pub-token',
          storefrontId: '1000014875',
          fetch: globalThis.fetch,
          defaultTimeoutInMs: 5000,
        },
      });
    });

    it('private client accepts all optional fields from PrivateClientOptions', () => {
      createStorefrontClient({
        type: 'private',
        requestContext: createBuyerRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          privateStorefrontToken: 'priv-token',
          storefrontId: '1000014875',
          fetch: globalThis.fetch,
          defaultTimeoutInMs: 5000,
        },
      });
    });

    it('private no buyer context client accepts all optional fields', () => {
      createStorefrontClient({
        type: 'private_no_buyer_context',
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          privateStorefrontToken: 'priv-token',
          storefrontId: '1000014875',
          fetch: globalThis.fetch,
          defaultTimeoutInMs: 5000,
        },
      });
    });
  });

  describe('automatic rollouts opt-in', () => {
    const config = {
      storeDomain: 'test.myshopify.com',
      privateStorefrontToken: 'priv-token',
    };

    it('accepts a boolean opt-in without an assignment method', () => {
      const client = createStorefrontClient({
        type: 'private',
        requestContext: createShopifyRequestContext({request: {method: 'POST', headers: new Headers()}, i18n: DEFAULT_I18N, buyerIp: '127.0.0.1'}),
        config: {...config, rollouts: true},
      });
      // @ts-expect-error assignment is automatic, not a public method
      client.prepareRollouts;
    });

    it('is absent on public and private_no_buyer_context clients', () => {
      const publicRolloutsClient = createStorefrontClient({
        type: 'public',
        requestContext: createTestRequestContext(),
        config: {storeDomain: 'test.myshopify.com'},
      });
      const noBuyerClient = createStorefrontClient({
        type: 'private_no_buyer_context',
        requestContext: createTestRequestContext(),
        config,
      });
      // @ts-expect-error assignment is automatic, not a public method
      publicRolloutsClient.prepareRollouts;
      // @ts-expect-error assignment is automatic, not a public method
      noBuyerClient.prepareRollouts;
    });
  });

  it('keeps the boolean rollout opt-in private-client-only', () => {
    createStorefrontClient({
      type: 'private',
      requestContext: createShopifyRequestContext({request: {method: 'POST', headers: new Headers()}, i18n: DEFAULT_I18N, buyerIp: '127.0.0.1'}),
      config: {storeDomain: 'test.myshopify.com', privateStorefrontToken: 'token', rollouts: false},
    });
    createStorefrontClient({
      type: 'private',
      requestContext: createShopifyRequestContext({request: {method: 'POST', headers: new Headers()}, i18n: DEFAULT_I18N, buyerIp: '127.0.0.1'}),
      config: {storeDomain: 'test.myshopify.com', privateStorefrontToken: 'token',
        // @ts-expect-error the opt-in is a boolean, not a scope object
        rollouts: {scope: 'checkout'}},
    });
    createStorefrontClient({
      type: 'public',
      requestContext: createTestRequestContext(),
      config: {storeDomain: 'test.myshopify.com',
        // @ts-expect-error public clients cannot opt into checkout assignment
        rollouts: true},
    });
    createStorefrontClient({
      type: 'private_no_buyer_context',
      requestContext: createTestRequestContext(),
      config: {storeDomain: 'test.myshopify.com', privateStorefrontToken: 'token',
        // @ts-expect-error assignment requires buyer context
        rollouts: true},
    });
  });

  describe('discriminated union enforcement', () => {
    it('rejects private clients without buyerIp on requestContext', () => {
      () =>
        // @ts-expect-error — private clients require a buyer request context
        createStorefrontClient({
          type: 'private',
          requestContext: createTestRequestContext(),
          config: {
            storeDomain: 'test.myshopify.com',
            privateStorefrontToken: 'priv-token',
          },
        });
    });

    it('rejects invalid type string', () => {
      () => createStorefrontClient({
        // @ts-expect-error — type must be a valid client type
        type: 'invalid',
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
        },
      });
    });

    it('rejects plain requestContext objects', () => {
      createStorefrontClient({
        type: 'public',
        // @ts-expect-error — requestContext must come from createShopifyRequestContext()
        requestContext: {
          requestGroupId: 'group-id',
          locale: {...DEFAULT_LOCALE, pathPrefix: ''},
          i18n: {...DEFAULT_LOCALE, pathPrefix: ''},
          getForwardedRequestHeaders() {
            return new Headers();
          },
          applyStorefrontRequestHeaders() {
            return 0;
          },
          captureSubrequestHeaders() {},
          applyResponseHeaders() {},
        },
        config: {
          storeDomain: 'test.myshopify.com',
        },
      });
    });

    it('accepts requestContext from the factory', () => {
      createStorefrontClient({
        type: 'public',
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
        },
      });
    });

    it('exposes i18n and locale from requestContext', () => {
      const i18n = {
        defaultLocale: {
          country: 'ES',
          language: 'ES',
          market: 'spain' as const,
        },
      } as const;
      const requestContext = createShopifyRequestContext({
        request: {
          headers: new Headers(),
        },
        i18n,
      });

      const client = createStorefrontClient({
        type: 'public',
        requestContext,
        config: {
          storeDomain: 'test.myshopify.com',
        },
      });

      expectTypeOf(client.requestContext).toEqualTypeOf<typeof requestContext>();
      expectTypeOf(client.i18n).toEqualTypeOf<typeof client.locale>();
      expectTypeOf(client.locale.pathPrefix).toEqualTypeOf<string>();
      expectTypeOf(client.locale.market).toEqualTypeOf<'spain'>();
    });

    it('keeps the legacy I18nConfig input and output shape', () => {
      const requestContext = createShopifyRequestContext({
        request: {headers: new Headers()},
        i18n: {country: 'ES', language: 'ES', market: 'spain'},
      });

      const client = createStorefrontClient({
        type: 'public',
        requestContext,
        config: {storeDomain: 'test.myshopify.com'},
      });

      expectTypeOf(requestContext.i18n.market).toEqualTypeOf<'spain'>();
      expectTypeOf(requestContext.i18n.pathPrefix).toEqualTypeOf<string>();
      expectTypeOf(requestContext.locale).toEqualTypeOf(requestContext.i18n);
      expectTypeOf(client.i18n.country).toEqualTypeOf<'ES'>();
      expectTypeOf<
        ShopifyRequestContext<{country: 'US'; language: 'EN'}>['i18n']['pathPrefix']
      >().toEqualTypeOf<string>();
      expectTypeOf<I18nConfig>().toHaveProperty('pathPrefix');
    });

    it('rejects a locale override with a legacy I18nConfig', () => {
      createShopifyRequestContext({
        request: {headers: new Headers()},
        // @ts-expect-error — a legacy I18nConfig already pins the locale, so `locale` needs a definition
        i18n: {country: 'ES', language: 'ES'},
        locale: {country: 'ES', language: 'ES'},
      });
    });

    it('rejects clients without requestContext', () => {
      // @ts-expect-error — requestContext is required
      () => createStorefrontClient({
        type: 'public',
        config: {
          storeDomain: 'test.myshopify.com',
        },
      });
    });

    it('rejects buyerIp on public clients', () => {
      createStorefrontClient({
        type: 'public',
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          publicStorefrontToken: 'pub-token',
          // @ts-expect-error — buyerIp is private-client only
          buyerIp: '1.2.3.4',
        },
      });
    });

    it('rejects buyerIp on private no buyer context clients', () => {
      createStorefrontClient({
        type: 'private_no_buyer_context',
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          privateStorefrontToken: 'priv-token',
          // @ts-expect-error — no-buyer-context clients do not carry buyer identity
          buyerIp: '1.2.3.4',
        },
      });
    });

    it('rejects both public and private tokens', () => {
      createStorefrontClient({
        type: 'private',
        requestContext: createBuyerRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          privateStorefrontToken: 'priv-token',
          // @ts-expect-error — choose either public or private token path
          publicStorefrontToken: 'pub-token',
        },
      });
    });
  });

  describe('buyerIp', () => {
    it('preserves a static buyer IP on the request context type', () => {
      const requestContext = createBuyerRequestContext();

      expectTypeOf(requestContext.buyerIp).toEqualTypeOf<string>();
      expectTypeOf<PrivateStorefrontClient['requestContext']['buyerIp']>().toEqualTypeOf<string>();

      // @ts-expect-error — buyerIp is immutable after context creation
      requestContext.buyerIp = '4.3.2.1';
    });

    it('rejects requestGroupId next to buyerIp', () => {
      createStorefrontClient({
        type: 'private',
        requestContext: createBuyerRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          privateStorefrontToken: 'priv-token',
          // @ts-expect-error — requestGroupId belongs to requestContext
          requestGroupId: 'g',
        },
      });
    });

    it('rejects buyerIp callbacks', () => {
      createShopifyRequestContext({
        request: {headers: new Headers()},
        i18n: DEFAULT_I18N,
        // @ts-expect-error — resolve request-derived buyerIp before creating the context
        buyerIp: (_request: Request) => '1.2.3.4',
      });
    });

    it('rejects buyerIp in private client config', () => {
      createStorefrontClient({
        type: 'private',
        requestContext: createBuyerRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          privateStorefrontToken: 'priv-token',
          // @ts-expect-error — buyerIp belongs to requestContext
          buyerIp: '1.2.3.4',
        },
      });
    });
  });

  describe('requestContext at client creation', () => {
    it('private client requires requestContext', () => {
      // @ts-expect-error — requestContext is required
      () => createStorefrontClient({
        type: 'private',
        config: {
          storeDomain: 'test.myshopify.com',
          privateStorefrontToken: 'priv-token',
        },
      });
    });

    it('private client accepts requestContext at client creation', () => {
      const client = createStorefrontClient({
        type: 'private',
        requestContext: createBuyerRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          privateStorefrontToken: 'priv-token',
        },
      });
      () => client.graphql(SHOP_QUERY);
    });

    it('rejects raw request at client creation', () => {
      createStorefrontClient({
        type: 'private',
        requestContext: createBuyerRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          privateStorefrontToken: 'priv-token',
          // @ts-expect-error — pass createShopifyRequestContext({request, i18n}) instead
          request: new Request('http://localhost'),
        },
      });
    });

  });

  describe('public client graphql signature', () => {
    it('accepts no-variable query without options', () => {
      () => publicClient.graphql(SHOP_QUERY);
    });

    it('accepts variables-only options', () => {
      () =>
        publicClient.graphql(PRODUCT_QUERY, {
          variables: {handle: 'snowboard'},
        });
    });

    it('accepts per-call abort signal', () => {
      () =>
        publicClient.graphql(SHOP_QUERY, {
          signal: new AbortController().signal,
        });
      () =>
        publicClient.graphql(PRODUCT_QUERY, {
          signal: new AbortController().signal,
          variables: {handle: 'snowboard'},
        });
    });

    it('rejects request in graphql options', () => {
      () =>
        // @ts-expect-error — request is captured by createShopifyRequestContext()
        publicClient.graphql(SHOP_QUERY, {request: new Request('http://localhost')});
    });
  });

  describe('cache-configured graphql signature', () => {
    const cacheClient = createStorefrontClient({
      type: 'public',
      requestContext: createTestRequestContext(),
      config: {
        storeDomain: 'test.myshopify.com',
        publicStorefrontToken: 'pub-token',
        cache: keyValueCache,
      },
    });

    it('accepts cache options for query documents', () => {
      () =>
        cacheClient.graphql(SHOP_QUERY, {
          cache: Cache.long(),
        });
      () =>
        cacheClient.graphql(PRODUCT_QUERY, {
          variables: {handle: 'snowboard'},
          cache: Cache({maxAge: 60, staleWhileRevalidate: 300}),
        });
      () =>
        cacheClient.graphql(`query { shop { name } }`, {
          cache: Cache.none(),
        });
    });

    it('rejects cache options when no client cache is configured', () => {
      () =>
        // @ts-expect-error — cache is available only when the client config has cache.
        publicClient.graphql(SHOP_QUERY, {cache: Cache.long()});
    });

    it('accepts cache options when the configured cache is possibly undefined', () => {
      const maybeCache = Math.random() > 0.5 ? keyValueCache : undefined;
      const maybeCacheClient = createStorefrontClient({
        type: 'public',
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          publicStorefrontToken: 'pub-token',
          cache: maybeCache,
        },
      });

      // Deliberate: optional property inference strips `undefined`, so cache
      // definiteness is undecidable at the type level (and consumer tsconfigs
      // control inference anyway). A maybe-undefined cache unlocks cache
      // options; the runtime StorefrontCacheConfigError guard rejects them
      // when the cache turned out to be absent.
      () => maybeCacheClient.graphql(SHOP_QUERY, {cache: Cache.long()});
    });

    it('accepts cache options when cache is configured with a custom origin fetch', () => {
      const customOriginClient = createStorefrontClient({
        type: 'public',
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          publicStorefrontToken: 'pub-token',
          cache: keyValueCache,
          fetch: async () => Response.json({data: {shop: {name: 'Test Shop'}}}),
        },
      });

      () =>
        customOriginClient.graphql(SHOP_QUERY, {
          cache: Cache.long(),
        });
    });

    it('does not infer cache options from a custom fetch third argument anymore', () => {
      const customFetchOnlyClient = createStorefrontClient({
        type: 'public',
        requestContext: createTestRequestContext(),
        config: {
          storeDomain: 'test.myshopify.com',
          publicStorefrontToken: 'pub-token',
          fetch: customFetchWithCache,
        },
      });

      () =>
        // @ts-expect-error — cache is enabled by client config, not fetch arity.
        customFetchOnlyClient.graphql(SHOP_QUERY, {cache: Cache.long()});
    });

    it('rejects cache options for mutations', () => {
      () =>
        cacheClient.graphql(CART_CREATE_MUTATION, {
          variables: {input: {}},
          // @ts-expect-error — mutations are not cacheable.
          cache: Cache.long(),
        });

      () =>
        cacheClient.graphql(`mutation CartCreate { cartCreate(input: {}) { cart { id } } }`, {
          // @ts-expect-error — raw mutation strings are not cacheable.
          cache: Cache.long(),
        });
    });

    it('rejects cache options for multi-operation documents', () => {
      () =>
        cacheClient.graphql(MULTI_OPERATION_DOCUMENT, {
          // @ts-expect-error — multi-operation documents are not cacheable in v1.
          cache: Cache.long(),
        });
    });

    it('rejects cache options for widened strings', () => {
      const query: string = 'query { shop { name } }';
      () =>
        // @ts-expect-error — operation kind is unknown for widened strings.
        cacheClient.graphql(query, {cache: Cache.long()});
    });
  });

  describe('private client graphql signature', () => {
    const privateClient = createStorefrontClient({
      type: 'private',
      requestContext: createBuyerRequestContext(),
      config: {
        storeDomain: 'test.myshopify.com',
        privateStorefrontToken: 'priv-token',
      },
    });

    it('accepts no-variable query without options', () => {
      () => privateClient.graphql(SHOP_QUERY);
    });

    it('accepts variables', () => {
      () =>
        privateClient.graphql(PRODUCT_QUERY, {
          variables: {handle: 'snowboard'},
        });
    });
  });

  describe('private no buyer context client graphql signature', () => {
    const client = createStorefrontClient({
      type: 'private_no_buyer_context',
      requestContext: createTestRequestContext(),
      config: {
        storeDomain: 'test.myshopify.com',
        privateStorefrontToken: 'priv-token',
      },
    });

    it('accepts call without request', () => {
      () => client.graphql(SHOP_QUERY);
    });

    it('accepts call with variables and no request', () => {
      () =>
        client.graphql(PRODUCT_QUERY, {
          variables: {handle: 'snowboard'},
        });
    });
  });

  describe('branded string (StorefrontQueryString)', () => {
    it('gql() returns a type assignable to string', () => {
      const q = gql(`query { shop { name } }`);
      expectTypeOf(q).toMatchTypeOf<string>();
    });

    it('gql() return is a StorefrontQueryString', () => {
      const q = gql(`query { shop { name } }`);
      expectTypeOf(q).toMatchTypeOf<StorefrontQueryString>();
    });

    it('ResultOf extracts result type from StorefrontQueryString', () => {
      type R = ResultOf<typeof SHOP_QUERY>;
      expectTypeOf<R>().not.toBeNever();
      expectTypeOf<R>().toHaveProperty('shop');
    });

    it('ResultOf includes fields from composed fragment arrays', () => {
      type R = ResultOf<typeof PRODUCT_WITH_COMPOSED_FRAGMENT_QUERY>;
      type Product = NonNullable<R['product']>;

      expectTypeOf<Product>().not.toBeAny();
      expectTypeOf<Product>().toHaveProperty('title');
      expectTypeOf<Product>().toHaveProperty('handle');
    });

    it('ResultOf includes fields when composing from a StorefrontQueryString', () => {
      type R = ResultOf<typeof SHOP_WITH_BRANDED_COMPOSED_FRAGMENT_QUERY>;
      type Shop = R['shop'];

      expectTypeOf<Shop>().not.toBeAny();
      expectTypeOf<Shop>().toHaveProperty('name');
      expectTypeOf<Shop>().toHaveProperty('description');
    });

    it('ResultOf includes fields when two composed fragments share a sub-fragment', () => {
      type R = ResultOf<typeof HOME_WITH_SHARED_SUB_FRAGMENT_QUERY>;
      type Product = R['products']['nodes'][number];
      type Collection = R['collections']['nodes'][number];

      expectTypeOf<Product>().not.toBeAny();
      expectTypeOf<NonNullable<Product['featuredImage']>>().toHaveProperty('url');
      expectTypeOf<NonNullable<Collection['image']>>().toHaveProperty('altText');
    });

    it('widens the source to string when the fragment array is not a tuple', () => {
      expectTypeOf<SourceOf<typeof SHOP_WITH_FRAGMENT_LIST_QUERY>>().toEqualTypeOf<string>();
      expectTypeOf<
        SourceOf<typeof SHOP_WITH_BRANDED_FRAGMENT_LIST_QUERY>
      >().toEqualTypeOf<string>();
    });

    it('ResultOf uses the operation when a document starts with a fragment', () => {
      type R = ResultOf<typeof PRODUCT_WITH_FRAGMENT_FIRST_QUERY>;
      type Product = NonNullable<R['product']>;

      expectTypeOf<Product>().not.toBeAny();
      expectTypeOf<Product>().toHaveProperty('title');
      expectTypeOf<Product>().toHaveProperty('handle');
    });

    it('client.graphql result data includes fields from composed fragment arrays', () => {
      type Result = Awaited<
        ReturnType<typeof publicClient.graphql<typeof PRODUCT_WITH_COMPOSED_FRAGMENT_QUERY>>
      >;
      type Product = NonNullable<NonNullable<Result['data']>['product']>;

      expectTypeOf<Product>().not.toBeAny();
      expectTypeOf<Product>().toHaveProperty('title');
      expectTypeOf<Product>().toHaveProperty('handle');
    });

    it('client.graphql result data includes fields when composing from a StorefrontQueryString', () => {
      type Result = Awaited<
        ReturnType<typeof publicClient.graphql<typeof SHOP_WITH_BRANDED_COMPOSED_FRAGMENT_QUERY>>
      >;
      type Shop = NonNullable<NonNullable<Result['data']>['shop']>;

      expectTypeOf<Shop>().not.toBeAny();
      expectTypeOf<Shop>().toHaveProperty('name');
      expectTypeOf<Shop>().toHaveProperty('description');
    });

    it('client.graphql infers fields from a composed StorefrontQueryString argument', () => {
      async function getShop() {
        const result = await publicClient.graphql(SHOP_WITH_BRANDED_COMPOSED_FRAGMENT_QUERY);
        type Shop = NonNullable<NonNullable<typeof result.data>['shop']>;

        expectTypeOf<Shop>().not.toBeAny();
        expectTypeOf<Shop>().toHaveProperty('name');
        expectTypeOf<Shop>().toHaveProperty('description');
      }

      void getShop;
    });

    it('client.graphql infers fields from the comma-separated composed query shape', () => {
      async function getShop() {
        const result = await publicClient.graphql(
          SHOP_WITH_COMMA_SEPARATED_BRANDED_COMPOSED_FRAGMENT_QUERY,
        );
        type Shop = NonNullable<NonNullable<typeof result.data>['shop']>;

        expectTypeOf<Shop>().not.toBeAny();
        expectTypeOf<Shop>().toHaveProperty('name');
        expectTypeOf<Shop>().toHaveProperty('description');
      }

      void getShop;
    });

    it('VariablesOf extracts variables from StorefrontQueryString', () => {
      type V = VariablesOf<typeof PRODUCT_QUERY>;
      expectTypeOf<V>().not.toBeNever();
      expectTypeOf<V>().toHaveProperty('handle');
    });

    it('arbitrary string is not assignable to StorefrontQueryString', () => {
      const s = 'random string';
      // @ts-expect-error — plain string is not assignable to StorefrontQueryString
      const _: StorefrontQueryString = s;
    });
  });

  describe('raw string overload on graphql()', () => {
    it('accepts a raw string literal and infers result', () => {
      type Result = Awaited<ReturnType<typeof publicClient.graphql<`query { shop { name } }`>>>;
      expectTypeOf<Result['data']>().not.toBeNever();
    });

    it('accepts a raw string with variables and enforces them', () => {
      () =>
        publicClient.graphql(
          `query Product($handle: String!, $country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) { product(handle: $handle) { title } }`,
          {variables: {handle: 'snowboard'}},
        );
    });

    it('rejects raw string with missing required variables', () => {
      () =>
        // @ts-expect-error — missing required variable (handle)
        publicClient.graphql(
          `query Product($handle: String!, $country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) { product(handle: $handle) { title } }`,
        );
    });

    it('raw string with no variables does not require options', () => {
      () => publicClient.graphql(`query { shop { name } }`);
    });

    it('branded gql() query still works (overload 1 takes priority)', () => {
      const q = gql(`query { shop { name } }`);
      () => publicClient.graphql(q);
    });
  });
});

describe('@defer type tests', () => {
  const client = createStorefrontClient({
    type: 'public',
    requestContext: createTestRequestContext(),
    config: {storeDomain: 'test.myshopify.com', cache: keyValueCache},
  });

  it('types a deferred field as a promise of its result, in place', () => {
    async () => {
      const result = await client.graphql(
        gql(`mutation Discounts($cartId: ID!, $codes: [String!]!) {
          cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $codes) {
            userErrors { message }
            ... @defer { asyncCart: cart { id } }
          }
        }`),
        {variables: {cartId: 'gid://shopify/Cart/1', codes: []}},
      );
      if (result.errors) return;

      const update = result.data.cartDiscountCodesUpdate;
      expectTypeOf(update?.userErrors).toEqualTypeOf<{message: string}[] | undefined>();
      expectTypeOf(update?.asyncCart).toEqualTypeOf<
        Promise<StorefrontDeferredResult<{id: string} | null>> | undefined
      >();
    };
  });

  it('types each list item and each nested deferred field', () => {
    async () => {
      const result = await client.graphql(
        `query { products(first: 2) { nodes { id ... @defer { featuredImage { url ... @defer { altText } } } } } }`,
      );
      if (result.errors) return;

      type Image = {url: string; altText: Promise<StorefrontDeferredResult<string | null>>};
      type Product = (typeof result.data.products.nodes)[number];
      expectTypeOf<Product['featuredImage']>().toEqualTypeOf<
        Promise<StorefrontDeferredResult<Image | null>>
      >();
    };
  });

  it('rejects a @defer that the client cannot stream', () => {
    () =>
      // @ts-expect-error — a deferred fragment must select exactly one field.
      client.graphql(`query { shop { ... @defer { name description } } }`);
    () =>
      client.graphql(
        // @ts-expect-error — `@defer` isn't supported on fragment spreads.
        gql(`query { shop { ...ShopFields @defer } }`, [SHOP_FIELDS_FRAGMENT]),
      );
  });

  it('names the rule that each unsupported @defer breaks', () => {
    expectTypeOf<
      InferDeferRuleViolation<`query { shop { ... @defer { name description } } }`>
    >().toEqualTypeOf<'A deferred fragment must select exactly one field, such as `... @defer { cart { id } }`.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { shop { ... on Shop @defer { name } } }`>
    >().toEqualTypeOf<'A deferred fragment can\'t have a type condition. Put `... @defer { field }` inside the typed fragment instead.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { shop { ... @defer(if: true) { name } } }`>
    >().toEqualTypeOf<'`@defer` doesn\'t support the `if` argument. Write two documents instead.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { shop { ...ShopFields @defer } } fragment ShopFields on Shop { name }`>
    >().toEqualTypeOf<'`@defer` isn\'t supported on fragment spreads. Use an inline fragment, such as `... @defer { field }`.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query($x: Boolean!) { shop { ... @defer @include(if: $x) { name } } }`>
    >().toEqualTypeOf<'`@include` and `@skip` aren\'t supported on a deferred fragment or on any selection around one. Write two documents instead.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query($x: Boolean!) { shop { ... @defer { name @skip(if: $x) } } }`>
    >().toEqualTypeOf<'`@include` and `@skip` aren\'t supported on a deferred fragment or on any selection around one. Write two documents instead.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { shop { name ... @defer { name } } }`>
    >().toEqualTypeOf<'A deferred field shares its response key with another field. Give one of them an alias.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { shop { ... @defer { name } ... @defer { name } } }`>
    >().toEqualTypeOf<'A deferred field shares its response key with another field. Give one of them an alias.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Product { ... @defer { title } } } }`>
    >().toEqualTypeOf<'A typed fragment that holds a `@defer`, at any depth, needs `__typename` in that fragment, so the client knows which objects it applies to.'>();
    expectTypeOf<
      InferDeferRuleViolation<`fragment CartFields on Cart { id ... @defer { checkoutUrl } }`>
    >().toEqualTypeOf<'A typed fragment that holds a `@defer`, at any depth, needs `__typename` in that fragment, so the client knows which objects it applies to.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on HasMetafields { __typename ... @defer { metafields(identifiers: []) { id } } } } }`>
    >().toEqualTypeOf<'A `@defer` can\'t sit in a fragment on an interface or union. Use a fragment on an object type, such as `... on Product`.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query($x: Boolean!) { shop { ... @include(if: $x) { ... @defer { description } } } }`>
    >().toEqualTypeOf<'`@include` and `@skip` aren\'t supported on a deferred fragment or on any selection around one. Write two documents instead.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query($x: Boolean!) { shop { brand @include(if: $x) { ... @defer { slogan } } } }`>
    >().toEqualTypeOf<'`@include` and `@skip` aren\'t supported on a deferred fragment or on any selection around one. Write two documents instead.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query($x: Boolean!) { shop { ... @include(if: $x) { brand { ... @defer { slogan } } } } }`>
    >().toEqualTypeOf<'`@include` and `@skip` aren\'t supported on a deferred fragment or on any selection around one. Write two documents instead.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Product { seo { ... @defer { title } } } } }`>
    >().toEqualTypeOf<'A typed fragment that holds a `@defer`, at any depth, needs `__typename` in that fragment, so the client knows which objects it applies to.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Product { __typename ... @defer { title } } } }`>
    >().toEqualTypeOf<never>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Node { id } ... on Product { __typename ... @defer { id } } } }`>
    >().toEqualTypeOf<'A deferred field shares its response key with another field. Give one of them an alias.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Collection { __typename title } ... on Product { __typename ... @defer { title } } } }`>
    >().toEqualTypeOf<never>();
    expectTypeOf<
      InferDeferRuleViolation<`query { ... @defer { product(handle: "board") { ... on HasMetafields { __typename ... @defer { metafield(namespace: "a", key: "b") { value } } } } } }`>
    >().toEqualTypeOf<'A `@defer` can\'t sit in a fragment on an interface or union. Use a fragment on an object type, such as `... on Product`.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { product(handle: "board") { ... on HasMetafields { __typename seo { ...SeoTitle } } } } fragment SeoTitle on SEO { __typename ... @defer { title } }`>
    >().toEqualTypeOf<'A `@defer` can\'t sit in a fragment on an interface or union. Use a fragment on an object type, such as `... on Product`.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Product { __typename: __typename ... @defer { title } } } }`>
    >().toEqualTypeOf<never>();
    expectTypeOf<
      InferDeferRuleViolation<`query($x: Boolean!) { nodes(ids: []) { ... on Product { __typename @include(if: $x) ... @defer { title } } } }`>
    >().toEqualTypeOf<'A typed fragment that holds a `@defer`, at any depth, needs `__typename` in that fragment, so the client knows which objects it applies to.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Product { __typename: id ... @defer { title } } } }`>
    >().toEqualTypeOf<'A typed fragment that holds a `@defer`, at any depth, needs `__typename` in that fragment, so the client knows which objects it applies to.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Collection { __typename seo { title } } ... on Product { __typename seo { ... @defer { title } } } } }`>
    >().toEqualTypeOf<never>();
  });

  it('checks a deferred key only against the keys of fragments that can match the same object', () => {
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Node { ... on Product { id } ... on Collection { __typename ... @defer { id } } } } }`>
    >().toEqualTypeOf<never>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Product { id } ... on Node { ... on Collection { __typename ... @defer { id } } } } }`>
    >().toEqualTypeOf<never>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Product { id } ... on Node { ... on Product { __typename ... @defer { id } } } } }`>
    >().toEqualTypeOf<'A deferred field shares its response key with another field. Give one of them an alias.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ... on Node { id ... on Product { __typename ... @defer { id } } } } }`>
    >().toEqualTypeOf<'A deferred field shares its response key with another field. Give one of them an alias.'>();
    expectTypeOf<
      InferDeferRuleViolation<`query { shop { name ... { ... @defer { name } } } }`>
    >().toEqualTypeOf<'A deferred field shares its response key with another field. Give one of them an alias.'>();
  });

  it('stops at a fragment cycle while collecting the keys next to a typed @defer', () => {
    expectTypeOf<
      InferDeferRuleViolation<`query { nodes(ids: []) { ...A ... on Product { __typename ... @defer { title } } } } fragment A on Node { id ...B } fragment B on Node { ...A }`>
    >().toEqualTypeOf<never>();
  });

  it('types a deferred field in a typed fragment only on its type', () => {
    async () => {
      const result = await client.graphql(
        `query { nodes(ids: []) { id ... on Product { __typename ... @defer { title } } } }`,
      );
      if (result.errors) return;

      type Node = (typeof result.data.nodes)[number];
      expectTypeOf<Extract<NonNullable<Node>, {__typename: 'Product'}>['title']>().toEqualTypeOf<
        Promise<StorefrontDeferredResult<string>>
      >();
      expectTypeOf<Extract<NonNullable<Node>, {__typename?: 'Collection'}>>().not.toHaveProperty(
        'title',
      );
    };
  });

  it('does not offer cache options for a query with @defer', () => {
    () =>
      client.graphql(`query { shop { name ... @defer { description } } }`, {
        // @ts-expect-error — a streamed response can't be cached.
        cache: Cache.long(),
      });
  });
});
