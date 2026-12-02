import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";

import { checkoutToken, observeCheckoutNavigation } from "./checkout-navigation.ts";

describe("checkoutToken", () => {
  it.each([
    {
      case: "a Hydrogen checkout URL with a locale and a query",
      url: "https://checkout.example.com/checkouts/cn/hWNabc123/en-us?_r=x",
    },
    { case: "a Liquid checkout URL", url: "https://shop.myshopify.com/checkouts/cn/hWNabc123" },
    { case: "a trailing slash", url: "https://shop.example/checkouts/cn/hWNabc123/" },
    { case: "a hash", url: "https://shop.example/checkouts/cn/hWNabc123#step" },
  ])("reads the token of $case", ({ url }) => {
    expect(checkoutToken(url)).toBe("hWNabc123");
  });

  it.each([
    { case: "a cart permalink", url: "https://shop.example/cart/c/hWNabc123?key=k" },
    {
      case: "a Shop Pay URL (singular checkout)",
      url: "https://shop.app/checkout/123/cn/hWNabc123/en-us/shoppay",
    },
    { case: "a /checkouts/c/ URL", url: "https://shop.example/checkouts/c/hWNabc123/en-us" },
    { case: "a product page", url: "https://shop.example/products/board" },
    { case: "an empty token", url: "https://shop.example/checkouts/cn/" },
    { case: "an empty token before a locale", url: "https://shop.example/checkouts/cn//en-us" },
    {
      case: "a checkout path that does not start the path",
      url: "https://shop.example/x/checkouts/cn/t",
    },
    { case: "the checkout path in the query", url: "https://shop.example/?next=/checkouts/cn/t" },
    { case: "a URL that cannot be parsed", url: "not a url" },
    { case: "the empty URL of a new page", url: "about:blank" },
  ])("returns undefined for $case", ({ url }) => {
    expect(checkoutToken(url)).toBeUndefined();
  });
});

/** A fake page that only emits `framenavigated`, with a main frame and an iframe. */
function fakePage() {
  const listeners: Array<(frame: { url: () => string }) => void> = [];
  const mainFrame = { url: () => "" };
  const page = {
    on: (event: string, listener: (frame: { url: () => string }) => void) => {
      if (event === "framenavigated") listeners.push(listener);
    },
    mainFrame: () => mainFrame,
  };
  const navigate = (url: string, { iframe = false } = {}): void => {
    const frame = iframe ? { url: () => url } : mainFrame;
    if (!iframe) mainFrame.url = () => url;
    for (const listener of listeners) listener(frame);
  };
  return { page: page as unknown as Page, navigate };
}

describe("observeCheckoutNavigation", () => {
  it("keeps the first checkout navigation of the main frame and notifies once", () => {
    const { page, navigate } = fakePage();
    const log = observeCheckoutNavigation(page);
    let notified = 0;
    log.onRecorded(() => (notified += 1));

    navigate("https://shop.example/products/board");
    navigate("https://shop.example/cart");
    expect(log.first).toBeUndefined();
    expect(notified).toBe(0);

    navigate("https://checkout.example/checkouts/cn/first/en-us");
    navigate("https://checkout.example/checkouts/cn/second/en-us");

    expect(log.first).toEqual({ token: "first" });
    expect(notified).toBe(1);
  });

  it("ignores navigations of other frames", () => {
    const { page, navigate } = fakePage();
    const log = observeCheckoutNavigation(page);
    let notified = 0;
    log.onRecorded(() => (notified += 1));

    navigate("https://checkout.example/checkouts/cn/framed/en-us", { iframe: true });

    expect(log.first).toBeUndefined();
    expect(notified).toBe(0);
  });

  it("does not notify a listener added after the checkout navigation", () => {
    const { page, navigate } = fakePage();
    const log = observeCheckoutNavigation(page);
    navigate("https://checkout.example/checkouts/cn/token");
    let notified = 0;

    log.onRecorded(() => (notified += 1));
    navigate("https://checkout.example/checkouts/cn/other");

    expect(log.first).toEqual({ token: "token" });
    expect(notified).toBe(0);
  });
});
