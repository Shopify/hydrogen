import type { Page } from "playwright-core";

import type { AgentStep } from "../agent/stagehand-agent.ts";
import { untilAborted } from "../async.ts";

/** One agent step in the journey report. */
export type ReportStep = AgentStep & {
  /** A JPEG of the viewport after the step. Absent when it was not taken or failed. */
  screenshot?: Uint8Array;
  /** Only when the screenshot is absent because the page opened a popup (a new tab). */
  skippedForPopup?: true;
};

/** What the journey report shows of one test, besides its result. Filled while the test runs. */
export type TestCapture = {
  steps: ReportStep[];
  /** A JPEG of the viewport of the final page, after the confirmed Stagehand detach. */
  finalScreenshot?: Uint8Array;
  /** Only when `finalScreenshot` is absent because the page opened a popup (a new tab). */
  finalSkippedForPopup?: true;
};

const SCREENSHOT_OPTIONS = {
  type: "jpeg",
  quality: 50,
  fullPage: false,
  timeout: 3_000,
  // The default, "hide", changes the inline style of the page's inputs for the screenshot.
  caret: "initial",
} as const;
const FINAL_SCREENSHOT_OPTIONS = { ...SCREENSHOT_OPTIONS, quality: 60, timeout: 5_000 } as const;
/** A screenshot that would be kept, but the page opened a popup first. */
const POPUP = "popup";

type StepScreenshots = {
  /**
   * The `onStep` callback of the agent run: adds a copy of the step to `capture.steps` and starts
   * its screenshot, without waiting.
   */
  onStep: (step: AgentStep) => void;
  /**
   * Waits for the screenshots started so far, and adds each one to its step in `capture.steps`.
   * Never rejects; it can run again.
   */
  settle: () => Promise<void>;
  /**
   * After the verdict, with the page open: `settle`, then a JPEG of the viewport of the final page
   * in `capture.finalScreenshot`. It is absent when it fails, the interrupt aborts, or the page
   * opened a popup (before or during the screenshot), as the agent then works there. Only the popup
   * sets `capture.finalSkippedForPopup`. Never rejects.
   */
  finish: (interrupt: AbortSignal) => Promise<void>;
};

/**
 * Records each agent step as it ends, so a run that an interrupt stops keeps the steps it reached,
 * and starts one screenshot after each step without waiting for it, so the agent loop and the stop
 * by the test's stop rule do not wait. A screenshot can end late, after the agent acted again, so
 * when it ends it is dropped if it failed, a popup opened, a later step ended, or `stop` aborted.
 * A screenshot that ended earlier is kept, and a run that ends by itself does not abort `stop`.
 * A step whose screenshot is absent only because of the popup gets `skippedForPopup`.
 */
export function recordScreenshots(
  page: Pick<Page, "screenshot" | "on">,
  capture: TestCapture,
  stop: AbortSignal,
): StepScreenshots {
  const shots = new Map<number, Promise<Uint8Array | typeof POPUP | undefined>>();
  let lastStep = 0;
  // Set at the first popup: the last step then, and whether the stop had already come.
  let popup: { lastStep: number; stopped: boolean } | undefined;
  page.on("popup", () => {
    popup ??= { lastStep, stopped: stop.aborted };
  });
  const settle = async (): Promise<void> => {
    for (const step of capture.steps) {
      const screenshot = await shots.get(step.step);
      if (screenshot === POPUP) step.skippedForPopup = true;
      else if (screenshot !== undefined) step.screenshot = screenshot;
    }
  };
  return {
    onStep: (step) => {
      lastStep = step.step;
      // A copy: `settle` adds the screenshot to the report step, not to the agent step.
      if (popup !== undefined) {
        capture.steps.push({ ...step, skippedForPopup: true });
        return;
      }
      capture.steps.push({ ...step });
      shots.set(
        step.step,
        page.screenshot(SCREENSHOT_OPTIONS).then(
          (image) => {
            if (popup === undefined)
              return lastStep === step.step && !stop.aborted ? image : undefined;
            // A later step or the stop before the popup drops it for its own reason.
            return popup.lastStep === step.step && !popup.stopped ? POPUP : undefined;
          },
          () => undefined,
        ),
      );
    },
    settle,
    finish: async (interrupt) => {
      await untilAborted(settle(), interrupt).catch(() => undefined);
      if (popup !== undefined) {
        capture.finalSkippedForPopup = true;
        return;
      }
      const image = await untilAborted(page.screenshot(FINAL_SCREENSHOT_OPTIONS), interrupt).catch(
        () => undefined,
      );
      if (popup === undefined) capture.finalScreenshot = image;
      else if (image !== undefined) capture.finalSkippedForPopup = true;
    },
  };
}
