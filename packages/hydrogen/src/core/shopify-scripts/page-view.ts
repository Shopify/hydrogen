import type * as StandardEventsModule from "../../../vendor/standard-events";
import { SHOPIFY_PERF_KIT_SCRIPT_ID } from "./constants";
import { importStandardEventsFromCDN } from "./standard-events";
import { observeNavigation } from "./utils/navigation";

let cleanupPageViewEvents: (() => void) | undefined;

const getPageKey = () => `${window.location.pathname}${window.location.search}`;
const getPageTemplate = (url = window.location.href) =>
  window.Shopify?.routes?.match?.(url)?.pageTemplateName ?? "unknown";

export function initializeShopifyPageViewEvents(
  importStandardEvents: () => Promise<
    Pick<typeof StandardEventsModule, "PageViewEvent">
  > = importStandardEventsFromCDN,
) {
  if (cleanupPageViewEvents) return cleanupPageViewEvents;

  // Update the PerfKit script with the current page type since it
  // might miss the initial page view if it was loaded after the script.
  document
    .getElementById(SHOPIFY_PERF_KIT_SCRIPT_ID)
    ?.setAttribute("data-page-type", getPageTemplate());

  const standardEventsPromise = importStandardEvents().catch(() => undefined);
  let lastPageKey = getPageKey();
  let lastPathname = window.location.pathname;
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

  const stopObservingNavigation = observeNavigation((type) => {
    const pageKey = getPageKey();
    if (pageKey === lastPageKey) return;

    const { pathname } = window.location;
    // A replacement that keeps the path writes UI state into the URL, such as a selected variant,
    // so the buyer is still on the same page.
    const isSamePageReplace = type === "replace" && pathname === lastPathname;
    lastPageKey = pageKey;
    lastPathname = pathname;
    if (isSamePageReplace) return;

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
