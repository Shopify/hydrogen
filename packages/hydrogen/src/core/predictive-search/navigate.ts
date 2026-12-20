import { navigateToSearch } from "../search/search-submit";
import { PREDICTIVE_SEARCH_QUERY_PARAM } from "./constants";
import { getPredictiveSearchFormAttributes, readPredictiveSearchFormTerm } from "./form";

/**
 * Opens the search page for a search that the buyer submits from a form outside the search page.
 * Call it only for a submission that `isSameTabGetSubmission` accepts, and cancel the native
 * submission before the call.
 *
 * As in a native GET submission, the URL is the `formaction` of the submit button, or else the
 * form's action, with the string fields of the form, such as a hidden `type` field, and the field
 * of the submit button. The `q` term is trimmed, and an empty term is dropped. An empty term sends
 * no event.
 *
 * @internal
 */
export function navigateFromSearchForm(
  form: HTMLFormElement,
  onNavigate: (url: string) => unknown,
  submitter?: HTMLElement | null,
): void {
  const formData = new FormData(form, submitter);
  const query = readPredictiveSearchFormTerm(formData).trim();
  const params = new URLSearchParams();
  for (const [name, value] of formData) {
    if (typeof value !== "string") continue;
    if (name !== PREDICTIVE_SEARCH_QUERY_PARAM) params.append(name, value);
    else if (query && !params.has(name)) params.append(name, query);
  }
  const action =
    submitter?.getAttribute("formaction") ??
    form.getAttribute("action") ??
    getPredictiveSearchFormAttributes().action;
  // As in a native GET submission, the form fields replace the query string of the action.
  const [path = ""] = action.split("#", 1);
  const base = path.split("?")[0];
  const search = params.toString();
  const url = `${base}${search ? `?${search}` : ""}${action.slice(path.length)}`;
  navigateToSearch(form, query, url, onNavigate);
}

/**
 * Whether the browser would submit `form` as a GET request in the current tab. The `formmethod`
 * and `formtarget` of the submit button override the form's `method` and `target`.
 *
 * @internal
 */
export function isSameTabGetSubmission(
  form: HTMLFormElement,
  submitter?: HTMLElement | null,
): boolean {
  const method = submitter?.getAttribute("formmethod") ?? form.getAttribute("method");
  // A missing or invalid method submits as GET.
  if (method && /^(post|dialog)$/i.test(method)) return false;
  const target = submitter?.getAttribute("formtarget") ?? form.getAttribute("target");
  return opensInCurrentTab(form, target);
}

/** Whether `target` of a link or a form opens in the current tab. An empty one takes `<base target>`. */
function opensInCurrentTab(element: Element, target: string | null): boolean {
  target ||= element.ownerDocument.querySelector("base[target]")?.getAttribute("target") ?? null;
  return !target || target.toLowerCase() === "_self";
}

/**
 * Whether `target` is a form element. Unlike `instanceof HTMLFormElement`, it holds for a form of
 * another window, such as an iframe.
 *
 * @internal
 */
export function isFormElement(target: EventTarget | null): target is HTMLFormElement {
  return isElement(target) && target.localName === "form";
}

/** Unlike `instanceof Element`, it holds for an element of another window, such as an iframe. */
function isElement(target: EventTarget | null): target is Element {
  return target !== null && "nodeType" in target && target.nodeType === Node.ELEMENT_NODE;
}

/**
 * Attributes and a click handler for a link to the search page.
 *
 * @publicDocs
 */
export interface SearchLinkProps {
  /** The search page URL, for a click with a modifier key, a middle click, and pages without JavaScript. */
  href: string;
  /** Sends `shopify:search:update` and calls `onNavigate` for a plain left click. */
  onClick: (
    event: Pick<
      MouseEvent,
      | "altKey"
      | "button"
      | "ctrlKey"
      | "currentTarget"
      | "defaultPrevented"
      | "metaKey"
      | "preventDefault"
      | "shiftKey"
    >,
  ) => void;
}

/**
 * Returns the attributes for a link to the search page, such as a "View all results" link or a
 * query suggestion of predictive search. Spread them on an `<a>` element, or on a router link
 * that takes `href`.
 *
 * Use it only for links to the search page. Product, collection, page, and article links from
 * `getPredictiveSearchItemUrl` also have the `q` parameter, so they would send an incorrect
 * search event.
 *
 * A plain left click cancels the browser navigation, sends Shopify's `shopify:search:update`
 * event with the trimmed `q` term, the filters, and the sort of `url`, and calls `onNavigate` with
 * `url`. A click with a modifier key, another mouse button, a link with a `target` (or else a
 * `<base target>`) other than `_self` or with a `download` attribute, or a URL without a term
 * keeps the browser's behavior.
 *
 * @param url - The search page URL with the term in the `q` parameter, such as from
 * `getSearchResultUrl` or `getPredictiveSearchItemUrl` (query suggestions only).
 * @param options - `onNavigate` opens the URL with your router.
 * @returns The `href` and the `onClick` handler of the link.
 * @example
 * ```tsx
 * <a {...getSearchLinkProps(getSearchResultUrl({ baseUrl: "/search", term }), {
 *   onNavigate: (url) => navigate(url),
 * })}>View all results</a>
 * ```
 * @publicDocs
 */
export function getSearchLinkProps(
  url: string,
  { onNavigate }: { onNavigate: (url: string) => unknown },
): SearchLinkProps {
  return {
    href: url,
    onClick(event) {
      if (!isPlainLinkClick(event)) return;
      const query = new URL(url, location.href).searchParams
        .get(PREDICTIVE_SEARCH_QUERY_PARAM)
        ?.trim();
      if (!query) return;
      event.preventDefault();
      navigateToSearch(event.currentTarget ?? document, query, url, onNavigate);
    },
  };
}

/** Whether the browser would open the link in the current tab for this click. */
function isPlainLinkClick(event: Parameters<SearchLinkProps["onClick"]>[0]): boolean {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  const link = event.currentTarget;
  if (!isElement(link)) return true;
  return opensInCurrentTab(link, link.getAttribute("target")) && !link.hasAttribute("download");
}
