export const CACHE_CONTROL_HEADER = "Cache-Control";
export const CONSENT_MANAGEMENT_HEADER = "Shopify-Storefront-Consent-Management";
export const HYDROGEN_VERSION_HEADER = "X-Hydrogen-Version";
export const SURROGATE_CONTROL_HEADER = "Surrogate-Control";
export const REQUEST_GROUP_ID_HEADER = "Custom-Storefront-Request-Group-ID";
export const SDK_VARIANT_HEADER = "X-SDK-Variant";
export const SDK_VARIANT_SOURCE_HEADER = "X-SDK-Variant-Source";
export const SDK_VERSION_HEADER = "X-SDK-Version";
export const SEC_GPC_HEADER = "Sec-GPC";
export const SHOPIFY_STOREFRONT_ORIGIN_HEADER = "Sec-Shopify-Storefront-Origin";
export const STOREFRONT_ID_HEADER = "Shopify-Storefront-Id";
export const SHOPIFY_STOREFRONT_S_HEADER = "Shopify-Storefront-S";
export const SHOPIFY_STOREFRONT_Y_HEADER = "Shopify-Storefront-Y";
export const SHOPIFY_UNIQUE_TOKEN_HEADER = "X-Shopify-UniqueToken";
export const SHOPIFY_VISIT_TOKEN_HEADER = "X-Shopify-VisitToken";
export const STOREFRONT_ACCESS_TOKEN_HEADER = "X-Shopify-Storefront-Access-Token";
export const STOREFRONT_BUYER_IP_HEADER = "Shopify-Storefront-Buyer-IP";
export const STOREFRONT_BUYER_AUTHORITY_HEADER = "Shopify-Storefront-Buyer-Authority";
export const STOREFRONT_BUYER_JA4_HEADER = "Shopify-Storefront-Buyer-JA4";
export const STOREFRONT_BUYER_USER_AGENT_HEADER = "Shopify-Storefront-Buyer-User-Agent";
export const STOREFRONT_BUYER_SIGNATURE_HEADER = "Shopify-Storefront-Buyer-Signature";
export const STOREFRONT_BUYER_SIGNATURE_INPUT_HEADER = "Shopify-Storefront-Buyer-Signature-Input";
export const STOREFRONT_BUYER_SIGNATURE_AGENT_HEADER = "Shopify-Storefront-Buyer-Signature-Agent";
export const BUYER_SIGNALS_INPUT_HEADER = "Shopify-Buyer-Signals-Input";
export const BUYER_SIGNALS_SIGNATURE_HEADER = "Shopify-Buyer-Signals-Signature";
export const STOREFRONT_PRIVATE_TOKEN_HEADER = "Shopify-Storefront-Private-Token";
export const STOREFRONT_URL_HEADER = "x-storefront-url";

export type StandardHeaderName =
  | "accept"
  | "accept-encoding"
  | "accept-language"
  | "access-control-request-headers"
  | "access-control-request-method"
  | typeof CACHE_CONTROL_HEADER
  | "cf-connecting-ip"
  | "connection"
  | "content-length"
  | "content-type"
  | "cookie"
  | "forwarded"
  | "host"
  | "keep-alive"
  | "origin"
  | "oxygen-buyer-ip"
  | "proxy-authenticate"
  | "proxy-authorization"
  | "referer"
  | typeof SEC_GPC_HEADER
  | "signature"
  | "signature-agent"
  | "signature-input"
  | typeof SURROGATE_CONTROL_HEADER
  | "te"
  | "trailer"
  | "transfer-encoding"
  | "true-client-ip"
  | "upgrade"
  | "user-agent"
  | "x-client-ip"
  | "x-forwarded-for"
  | "x-forwarded-host"
  | "x-forwarded-port"
  | "x-forwarded-proto"
  | "x-forwarded-scheme"
  | "x-forwarded-ssl"
  | "x-real-ip"
  | "x-requested-with"
  | "x-shopify-client-ip";

export type ShopifyHeaderName =
  | typeof BUYER_SIGNALS_INPUT_HEADER
  | typeof BUYER_SIGNALS_SIGNATURE_HEADER
  | typeof CONSENT_MANAGEMENT_HEADER
  | typeof HYDROGEN_VERSION_HEADER
  | typeof REQUEST_GROUP_ID_HEADER
  | typeof SDK_VARIANT_HEADER
  | typeof SDK_VARIANT_SOURCE_HEADER
  | typeof SDK_VERSION_HEADER
  | typeof SHOPIFY_STOREFRONT_ORIGIN_HEADER
  | typeof SHOPIFY_STOREFRONT_S_HEADER
  | typeof SHOPIFY_STOREFRONT_Y_HEADER
  | typeof SHOPIFY_UNIQUE_TOKEN_HEADER
  | typeof SHOPIFY_VISIT_TOKEN_HEADER
  | typeof STOREFRONT_ACCESS_TOKEN_HEADER
  | typeof STOREFRONT_BUYER_AUTHORITY_HEADER
  | typeof STOREFRONT_BUYER_IP_HEADER
  | typeof STOREFRONT_BUYER_JA4_HEADER
  | typeof STOREFRONT_BUYER_SIGNATURE_AGENT_HEADER
  | typeof STOREFRONT_BUYER_SIGNATURE_HEADER
  | typeof STOREFRONT_BUYER_SIGNATURE_INPUT_HEADER
  | typeof STOREFRONT_BUYER_USER_AGENT_HEADER
  | typeof STOREFRONT_ID_HEADER
  | typeof STOREFRONT_PRIVATE_TOKEN_HEADER
  | typeof STOREFRONT_URL_HEADER;

type KnownHeaderName = StandardHeaderName | ShopifyHeaderName;

export function defineHeaderList<const HeaderNames extends readonly KnownHeaderName[]>(
  ...headerNames: HeaderNames
): HeaderNames {
  return headerNames;
}

export function extractHeaders(
  getter: (key: string) => string | null,
  allowlist: readonly string[],
): [string, string][] {
  return allowlist.reduce<[string, string][]>((acc, key) => {
    const value = getter(key);
    if (value != null) acc.push([key, value]);
    return acc;
  }, []);
}

export function applyPrivateResponseCacheHeaders(headers: Headers): void {
  headers.set(CACHE_CONTROL_HEADER, "private, no-store, max-age=0, must-revalidate");
  deleteTargetedCacheHeaders(headers);
}

export function applyNoStoreResponseCacheHeaders(headers: Headers): void {
  headers.set(CACHE_CONTROL_HEADER, "no-store");
  deleteTargetedCacheHeaders(headers);
}

function deleteTargetedCacheHeaders(headers: Headers): void {
  for (const header of Array.from(headers.keys())) {
    // Delete every vendor `*-Cache-Control` header (`CDN-`, `Cloudflare-CDN-`, `Oxygen-`, ...):
    // targeted caches such as Oxygen's full-page cache prefer their own header over
    // `Cache-Control`, so leaving one in place would override the `Cache-Control` value.
    if (
      /^.+-cache-control$/i.test(header) ||
      header.toLowerCase() === SURROGATE_CONTROL_HEADER.toLowerCase()
    ) {
      headers.delete(header);
    }
  }
}

const COMMON_PROXY_HEADER_ALLOWLIST = defineHeaderList(
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "cookie",
  "origin",
  "referer",
  "user-agent",
);

export const SFAPI_REQUEST_HEADER_ALLOWLIST = defineHeaderList(
  ...COMMON_PROXY_HEADER_ALLOWLIST,
  "content-length",
  "access-control-request-headers",
  "access-control-request-method",
  STOREFRONT_ACCESS_TOKEN_HEADER,
  STOREFRONT_PRIVATE_TOKEN_HEADER,
  SHOPIFY_UNIQUE_TOKEN_HEADER,
  SHOPIFY_VISIT_TOKEN_HEADER,
);

export const MCP_REQUEST_HEADER_ALLOWLIST = defineHeaderList(...COMMON_PROXY_HEADER_ALLOWLIST);

export const AJAX_API_REQUEST_HEADER_ALLOWLIST = defineHeaderList(
  ...COMMON_PROXY_HEADER_ALLOWLIST,
  "content-length",
  "x-requested-with",
);

// Hop-by-hop headers must not be forwarded by proxies. `host` and
// `content-length` are also removed so fetch can derive them for the upstream
// request. See https://www.rfc-editor.org/rfc/rfc9110.html#section-7.6.1
// Client IP and forwarding headers are removed because the caller controls them.
// Buyer signal headers are removed for the same reason: on Oxygen, only the platform's
// outbound worker may set them, from the original request it received.
export const PROXY_REQUEST_HEADER_DENYLIST = defineHeaderList(
  BUYER_SIGNALS_INPUT_HEADER,
  BUYER_SIGNALS_SIGNATURE_HEADER,
  "cf-connecting-ip",
  "connection",
  "content-length",
  "forwarded",
  "host",
  "keep-alive",
  "oxygen-buyer-ip",
  "proxy-authenticate",
  "proxy-authorization",
  STOREFRONT_BUYER_AUTHORITY_HEADER,
  STOREFRONT_BUYER_IP_HEADER,
  STOREFRONT_BUYER_JA4_HEADER,
  STOREFRONT_BUYER_SIGNATURE_AGENT_HEADER,
  STOREFRONT_BUYER_SIGNATURE_HEADER,
  STOREFRONT_BUYER_SIGNATURE_INPUT_HEADER,
  STOREFRONT_BUYER_USER_AGENT_HEADER,
  "te",
  "trailer",
  "transfer-encoding",
  "true-client-ip",
  "upgrade",
  "x-client-ip",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
  "x-forwarded-scheme",
  "x-forwarded-ssl",
  "x-real-ip",
  "x-shopify-client-ip",
);

// Web Bot Auth (RFC 9421) fields sign the storefront authority the buyer requested.
// A proxy that sends the request to the store's `myshopify.com` domain changes that
// authority, so a forwarded signature can never verify there. Shopify then records a
// signature mismatch instead of an unsigned request. On Oxygen, the platform forwards
// the buyer's original fields in separate, signed headers.
export const WEB_BOT_AUTH_REQUEST_HEADERS = defineHeaderList(
  "signature",
  "signature-agent",
  "signature-input",
);

export const STOREFRONT_PROXY_REQUEST_HEADER_DENYLIST = defineHeaderList(
  ...PROXY_REQUEST_HEADER_DENYLIST,
  ...WEB_BOT_AUTH_REQUEST_HEADERS,
);
