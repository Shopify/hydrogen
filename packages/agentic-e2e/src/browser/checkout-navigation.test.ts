import type { Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CheckoutNavigationLog,
  checkoutToken,
  observeCheckoutNavigation,
} from "./checkout-navigation.ts";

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

describe("CheckoutNavigationLog.waitForFirst", () => {
  const CHECKOUT = "https://checkout.example/checkouts/cn/token/en-us";

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves at once with a recorded checkout navigation, with no timer", async () => {
    vi.useFakeTimers();
    const log = new CheckoutNavigationLog();
    log.receive(CHECKOUT);

    const waiting = log.waitForFirst(5_000, new AbortController().signal);

    expect(vi.getTimerCount()).toBe(0);
    await expect(waiting).resolves.toEqual({ token: "token" });
  });

  it("resolves when the checkout navigation is recorded during the wait", async () => {
    vi.useFakeTimers();
    const log = new CheckoutNavigationLog();
    let result: unknown = "pending";
    const waiting = log.waitForFirst(5_000, new AbortController().signal).then((first) => {
      result = first;
    });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(result).toBe("pending");
    log.receive(CHECKOUT);
    await waiting;

    expect(result).toEqual({ token: "token" });
    // The timer is cleared.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves with undefined when no checkout navigation is recorded within the limit", async () => {
    vi.useFakeTimers();
    const log = new CheckoutNavigationLog();
    let result: unknown = "pending";
    const waiting = log.waitForFirst(5_000, new AbortController().signal).then((first) => {
      result = first;
    });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(result).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await waiting;

    expect(result).toBeUndefined();
  });

  it("resolves with undefined on the interrupt, and at once when it already happened", async () => {
    vi.useFakeTimers();
    const log = new CheckoutNavigationLog();
    const interrupt = new AbortController();
    const waiting = log.waitForFirst(5_000, interrupt.signal);

    interrupt.abort(new Error("Interrupted by SIGINT."));

    await expect(waiting).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    await expect(log.waitForFirst(5_000, interrupt.signal)).resolves.toBeUndefined();
  });
});
