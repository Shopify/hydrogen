import type { Frame, Page } from "playwright-core";

/**
 * The first checkout navigation of the main frame. `token` is the cart token of the checkout: keep
 * it in memory only, never in a result, a reason, a progress line, a warning, or a log.
 */
export type CheckoutNavigation = { token: string };

/**
 * `/checkouts/cn/<token>` at the start of the path, then `/` (a locale segment such as `/en-us`
 * follows) or the end of the path.
 */
const CHECKOUT_PATH = /^\/checkouts\/cn\/([^/]+)(?:\/|$)/;

/**
 * The cart token of a checkout URL on any host: the path segment after `/checkouts/cn/`. The query
 * does not matter. `undefined` for any other URL, such as `/cart/c/<token>`, `/checkouts/c/…`, or
 * Shop Pay's `/checkout/…/cn/…` (singular "checkout").
 */
export function checkoutToken(url: string): string | undefined {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return undefined;
  }
  return CHECKOUT_PATH.exec(pathname)?.[1];
}

/** Keeps the first checkout navigation that it receives, in memory only. */
export class CheckoutNavigationLog {
  #first: CheckoutNavigation | undefined;
  readonly #listeners = new Set<() => void>();

  /** The first checkout navigation, or `undefined`. */
  get first(): CheckoutNavigation | undefined {
    return this.#first;
  }

  /** Records `url` when it is the first checkout URL. Later checkout URLs are ignored. */
  receive(url: string): void {
    if (this.#first !== undefined) return;
    const token = checkoutToken(url);
    if (token === undefined) return;
    this.#first = { token };
    for (const listener of this.#listeners) listener();
    this.#listeners.clear();
  }

  /**
   * Calls `listener` once, when the first checkout navigation is recorded. A listener added after
   * that is never called: read {@link first} instead.
   */
  onRecorded(listener: () => void): void {
    if (this.#first === undefined) this.#listeners.add(listener);
  }

  /**
   * Resolves with {@link first}: at once when it is recorded, else when it is recorded, after `ms`,
   * or when `signal` aborts. `undefined` when none is recorded by then.
   */
  async waitForFirst(ms: number, signal: AbortSignal): Promise<CheckoutNavigation | undefined> {
    if (this.#first !== undefined || signal.aborted) return this.#first;
    const { promise, resolve } = Promise.withResolvers<void>();
    const done = (): void => resolve();
    const timer = setTimeout(done, ms);
    this.#listeners.add(done);
    signal.addEventListener("abort", done, { once: true });
    try {
      await promise;
    } finally {
      clearTimeout(timer);
      this.#listeners.delete(done);
      signal.removeEventListener("abort", done);
    }
    return this.#first;
  }
}

/**
 * Starts recording on `page`. Call it before the first navigation. Only navigations of the main
 * frame of this page count: frames, popups, and new tabs are not observed. Nothing is blocked or
 * routed: the checkout page still loads.
 */
export function observeCheckoutNavigation(page: Page): CheckoutNavigationLog {
  const log = new CheckoutNavigationLog();
  page.on("framenavigated", (frame: Frame) => {
    if (frame === page.mainFrame()) log.receive(frame.url());
  });
  return log;
}
