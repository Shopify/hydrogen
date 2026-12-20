// @vitest-environment happy-dom
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { getSearchLinkProps } from "./navigate";

vi.mock("../shopify-scripts/standard-events", async () => {
  const { fakeStandardEvents } = await import("../collection/__tests__/fake-standard-events");
  return { importStandardEventsFromCDN: () => Promise.resolve(fakeStandardEvents) };
});

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  document.body.replaceChildren();
});

/** Clicks a search link with `attributes`, and returns whether the click kept the browser's behavior. */
function clickSearchLink(attributes: Record<string, string>, onNavigate = vi.fn()): boolean {
  const link = document.createElement("a");
  const { href, onClick } = getSearchLinkProps("/search?q=hat", { onNavigate });
  link.href = href;
  for (const [name, value] of Object.entries(attributes)) link.setAttribute(name, value);
  link.addEventListener("click", (event) => onClick(event));
  let native = false;
  link.addEventListener("click", (event) => {
    native = !event.defaultPrevented;
    event.preventDefault();
  });
  document.body.append(link);
  link.click();
  expect(onNavigate).toHaveBeenCalledTimes(native ? 0 : 1);
  return native;
}

describe("getSearchLinkProps", () => {
  it("keeps the target and download checks for a link of another window, such as an iframe", () => {
    // happy-dom shares its element classes between windows. In a browser, `instanceof` is `false`
    // for an element of an iframe.
    Object.defineProperty(Element, Symbol.hasInstance, { value: () => false, configurable: true });
    try {
      expect(clickSearchLink({ target: "_blank" })).toBe(true);
      expect(clickSearchLink({ download: "" })).toBe(true);
      expect(clickSearchLink({})).toBe(false);
    } finally {
      Reflect.deleteProperty(Element, Symbol.hasInstance);
    }
  });

  it("keeps the browser's behavior for a link that the page's base opens in another target", () => {
    const base = document.createElement("base");
    base.target = "results";
    document.head.append(base);
    onTestFinished(() => base.remove());

    expect(clickSearchLink({})).toBe(true);
    expect(clickSearchLink({ target: "" })).toBe(true);
    expect(clickSearchLink({ target: "_SELF" })).toBe(false);
  });
});
