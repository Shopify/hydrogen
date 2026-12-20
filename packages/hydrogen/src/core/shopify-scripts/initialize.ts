import { initializeCustomConsent } from "../analytics/custom-consent";
import { getLogger } from "../logging";
import { configureShopifyRouting } from "./global";
import { warnOnLocaleChangingNavigation } from "./locale-checks";
import { initializeShopifyPageViewEvents } from "./page-view";
import type { InitializeShopifyScriptsOptions } from "./types";
import { observeNavigation } from "./utils/navigation";
import { defineViewEventElement } from "./view-event-element";
import { loadShopifyWebMcpTools } from "./webmcp";

const log = getLogger("consent");

/**
 * Starts Shopify's scripts in the browser for frameworks without a Hydrogen binding. Call it after
 * hydration, with the consent configuration that you passed to `getShopifyScriptTags`.
 *
 * The function sets up `window.Shopify.routes`, registers the `VIEW_EVENT_TAG_NAME` element, and
 * sends a page view event on load and after each navigation to another page. On a path that
 * `window.Shopify.routes` matches, the path names the page, and on search also the `q` term, so a
 * query change such as a selected variant, a filter or a sort doesn't send one. On another path, each
 * change of the path or query sends one. In the custom banner consent mode, Hydrogen calls your
 * setup callback after the Customer Privacy API loads. A custom banner configuration without a
 * setup callback logs a warning, and analytics events stay blocked. When the browser supports
 * WebMCP, the function also loads Shopify's WebMCP tools. Set `webMcp` to `false` to skip them.
 *
 * @param options - The consent configuration, the route settings, and whether to load WebMCP tools.
 * @returns A promise that resolves after the WebMCP tools load or fail to load, or right away when the function skips WebMCP.
 *
 * @publicDocs
 */
export function initializeShopifyScripts({
  consent,
  navigate,
  nonce,
  routes,
  webMcp = true,
}: InitializeShopifyScriptsOptions): Promise<boolean | void> {
  configureShopifyRouting({ navigate, routes });
  initializeShopifyPageViewEvents();
  defineViewEventElement();
  if (__DEV__) observeNavigation(warnOnLocaleChangingNavigation);

  if (consent?.mode === "custom-banner") {
    if (typeof consent.setup !== "function") {
      log.warn(
        "custom-banner requires a consent.setup callback; analytics delivery remains blocked until setup completes",
      );
    } else {
      try {
        initializeCustomConsent(consent.setup);
      } catch (error) {
        log.error("custom consent initialization failed", { error });
      }
    }
  }

  if (!webMcp) return Promise.resolve();

  return loadShopifyWebMcpTools(nonce);
}
