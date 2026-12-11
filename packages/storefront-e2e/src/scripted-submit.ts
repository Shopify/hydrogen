import { expect, type Locator, type Page, type Request } from "@playwright/test";

/**
 * What a click did to a form, as a submit listener on the window saw it.
 *
 * - `script`: the page's script handled the submission.
 * - `browser`: no script handled it, so the browser would load the form's action as a new document.
 * - `none`: the click submitted no form.
 * - `unknown`: the page loaded another document before the listener could report.
 */
export type SubmitOutcome = "script" | "browser" | "none" | "unknown";

type SubmitWatcher = {
  outcome: SubmitOutcome;
  stop: () => void;
};

/**
 * Clicks a submit button until the page's script handles the form submission.
 *
 * A click before the page hydrates submits the form natively. The browser then loads the form's
 * action as a new document, and the script never runs its optimistic update or opens the cart
 * drawer. A submit listener on the window runs after the page's own listeners, so the event's
 * `defaultPrevented` flag says whether the script took over. When it did not, the listener stops
 * the native submission, and the next poll clicks again. A button that submits no form is clicked
 * once.
 */
export async function clickScriptedSubmit(
  page: Page,
  button: Locator,
  timeout: number,
): Promise<void> {
  await expect
    .poll(async () => clickAndWatchSubmit(page, button), {
      message:
        "Expected the page's script to handle the form submission. Each click submitted the form natively, as a click before hydration does.",
      timeout,
    })
    .not.toBe("browser");
}

/**
 * Whether the page's script sent the request, as opposed to a document load such as a form that
 * the browser submitted itself. Hold only these requests: a held document load keeps the page
 * waiting for its navigation, so later locator calls wait too.
 */
export function isScriptRequest(request: Request): boolean {
  const resourceType = request.resourceType();
  return resourceType === "fetch" || resourceType === "xhr";
}

async function clickAndWatchSubmit(page: Page, button: Locator): Promise<SubmitOutcome> {
  const watcher = await page.evaluateHandle(watchNextSubmit);
  try {
    await button.click();
  } catch (error) {
    await watcher.evaluate(stopWatching).catch(() => undefined);
    throw error;
  }
  // A script can load another document after it handles the submission. That discards the
  // listener, and the outcome is unknown, so the poll does not click again.
  return await watcher.evaluate(stopWatching).catch((): SubmitOutcome => "unknown");
}

function watchNextSubmit(): SubmitWatcher {
  const watcher: SubmitWatcher = { outcome: "none", stop: () => undefined };
  const onSubmit = (event: Event): void => {
    if (event.defaultPrevented) {
      watcher.outcome = "script";
      return;
    }
    event.preventDefault();
    watcher.outcome = "browser";
  };
  window.addEventListener("submit", onSubmit);
  watcher.stop = () => window.removeEventListener("submit", onSubmit);
  return watcher;
}

function stopWatching(watcher: SubmitWatcher): SubmitOutcome {
  watcher.stop();
  return watcher.outcome;
}
