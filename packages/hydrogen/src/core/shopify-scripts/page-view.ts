import type * as StandardEventsModule from "../../../vendor/standard-events";
import { stripTrailingSlash } from "../standard-routes/path";
import { SHOPIFY_PERF_KIT_SCRIPT_ID } from "./constants";
import { loadStandardEvents } from "./load-standard-events";
import { observeNavigation } from "./utils/navigation";

let cleanupPageViewEvents: (() => void) | undefined;

// A configured search path, such as `/pages/search`, can also match a standard route, and the
// matcher tries the standard routes first. So the path is also compared with the search path that
// the routes resolve to.
const isSearchPath = (pathname: string) => {
  const searchUrl = window.Shopify?.routes?.resolve?.("/search");
  return (
    !!searchUrl &&
    stripTrailingSlash(new URL(searchUrl, window.location.href).pathname) ===
      stripTrailingSlash(pathname)
  );
};

// On a known route, the path names the page, so a query such as a selected variant, a filter or a
// sort stays on it. Search also keeps `q`, because a new term shows other results. On another path,
// the path and the query both name the page.
const getPageKey = () => {
  const { href, pathname, search } = window.location;
  const route = window.Shopify?.routes?.match?.(href)?.route;
  if (!route) return `${pathname}${search}`;
  if (route === "search" || isSearchPath(pathname)) {
    return `${pathname}?q=${new URLSearchParams(search).get("q") ?? ""}`;
  }
  return pathname;
};
const getPageTemplate = (url = window.location.href) =>
  window.Shopify?.routes?.match?.(url)?.pageTemplateName ?? "unknown";

export function initializeShopifyPageViewEvents(
  importStandardEvents: () => Promise<
    Pick<typeof StandardEventsModule, "PageViewEvent">
  > = loadStandardEvents,
) {
  if (cleanupPageViewEvents) return cleanupPageViewEvents;

  // Update the PerfKit script with the current page type since it
  // might miss the initial page view if it was loaded after the script.
  document
    .getElementById(SHOPIFY_PERF_KIT_SCRIPT_ID)
    ?.setAttribute("data-page-type", getPageTemplate());

  const standardEventsPromise = importStandardEvents().catch(() => undefined);
  let lastPageKey = getPageKey();
  let scheduledNavigation: number | undefined;

  const emitPageView = () => {
    const page = {
      template: getPageTemplate(),
      title: document.title,
      url: window.location.href,
    } satisfies StandardEventsModule.PageViewEvent["page"];

    void standardEventsPromise.then((StandardEvents) => {
      if (!StandardEvents) return;
      document.dispatchEvent(new StandardEvents.PageViewEvent({ page }));
    });
  };

  const stopObservingNavigation = observeNavigation(() => {
    const pageKey = getPageKey();
    if (pageKey === lastPageKey) return;

    lastPageKey = pageKey;
    if (scheduledNavigation !== undefined) {
      cancelAnimationFrame(scheduledNavigation);
    }
    scheduledNavigation = requestAnimationFrame(() => {
      scheduledNavigation = undefined;
      emitPageView();
    });
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", emitPageView, { once: true });
  } else {
    emitPageView();
  }

  cleanupPageViewEvents = () => {
    document.removeEventListener("DOMContentLoaded", emitPageView);
    stopObservingNavigation();
    if (scheduledNavigation !== undefined) cancelAnimationFrame(scheduledNavigation);
    cleanupPageViewEvents = undefined;
  };

  return cleanupPageViewEvents;
}
