import {
  CoreHeaders,
  Headers as MiniflareHeaders,
  type Request as MiniflareRequest,
} from 'miniflare';

export const OMIT_SEC_FETCH_MODE_HEADER = 'x-mini-oxygen-omit-sec-fetch-mode';

/**
 * Prepares request headers for Miniflare 4's `dispatchFetch()`.
 *
 * Miniflare 4 dispatches via undici `fetch()`, which overwrites `Sec-Fetch-Mode`
 * with `"cors"` on every request. Copying the caller's value into
 * `CoreHeaders.SEC_FETCH_MODE` (`MF-Sec-Fetch-Mode`) lets Miniflare's entry
 * worker restore it. When the caller omitted `Sec-Fetch-Mode`, an optional
 * per-instance token tells MiniOxygen's routing worker to strip the synthesized
 * header so the worker sees it as absent.
 */
export function getMiniflareDispatchHeaders(
  request: MiniflareRequest | Request | string | URL,
  omitSecFetchModeToken?: string,
): MiniflareHeaders {
  const headers = new MiniflareHeaders();
  if (typeof request !== 'string' && !(request instanceof URL)) {
    request.headers.forEach((value, key) => {
      headers.append(key, value);
    });
  }
  const secFetchMode = headers.get('sec-fetch-mode');

  if (secFetchMode) {
    headers.set(CoreHeaders.SEC_FETCH_MODE, secFetchMode);
    headers.delete(OMIT_SEC_FETCH_MODE_HEADER);
  } else {
    headers.delete(CoreHeaders.SEC_FETCH_MODE);
    if (omitSecFetchModeToken) {
      headers.set(OMIT_SEC_FETCH_MODE_HEADER, omitSecFetchModeToken);
    } else {
      headers.delete(OMIT_SEC_FETCH_MODE_HEADER);
    }
  }

  return headers;
}

// https://shopify.dev/docs/custom-storefronts/oxygen/worker-runtime-apis#custom-headers
export const OXYGEN_HEADERS_MAP = {
  ip: {name: 'oxygen-buyer-ip', defaultValue: '127.0.0.1'},
  longitude: {name: 'oxygen-buyer-longitude', defaultValue: '-122.40140'},
  latitude: {name: 'oxygen-buyer-latitude', defaultValue: '37.78855'},
  continent: {name: 'oxygen-buyer-continent', defaultValue: 'NA'},
  country: {name: 'oxygen-buyer-country', defaultValue: 'US'},
  region: {name: 'oxygen-buyer-region', defaultValue: 'California'},
  regionCode: {name: 'oxygen-buyer-region-code', defaultValue: 'CA'},
  city: {name: 'oxygen-buyer-city', defaultValue: 'San Francisco'},
  postalCode: {name: 'oxygen-buyer-postal-code', defaultValue: '94105'},
  metroCode: {name: 'oxygen-buyer-metro-code', defaultValue: '807'},
  isEuCountry: {name: 'oxygen-buyer-is-eu-country', defaultValue: ''},
  timezone: {
    name: 'oxygen-buyer-timezone',
    defaultValue: 'America/Los_Angeles',
  },

  // Not documented but available in Oxygen:
  deploymentId: {name: 'oxygen-buyer-deployment-id', defaultValue: 'local'},
  shopId: {name: 'oxygen-buyer-shop-id', defaultValue: 'development'},
  storefrontId: {
    name: 'oxygen-buyer-storefront-id',
    defaultValue: 'development',
  },
} as const;
