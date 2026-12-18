import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import { recordScreenshots, type TestCapture } from "./capture.ts";

const SHOT = { type: "jpeg", quality: 50, fullPage: false, timeout: 3_000, caret: "initial" };
const FINAL_SHOT = { ...SHOT, quality: 60, timeout: 5_000 };
const step = (number: number) => ({
  step: number,
  actions: ["act: click"],
  text: `Step ${number}.`,
});

/** A page whose screenshots return `shots` in order, and that can open a popup. */
function fakePage(...shots: Array<Promise<Buffer>>) {
  const popupListeners: Array<() => void> = [];
  const screenshot = vi.fn<() => Promise<Buffer>>();
  for (const shot of shots) screenshot.mockReturnValueOnce(shot);
  const page = {
    screenshot,
    on: vi.fn((event: string, listener: () => void) => {
      if (event === "popup") popupListeners.push(listener);
    }),
  };
  return {
    page: page as unknown as Pick<Page, "screenshot" | "on">,
    screenshot,
    openPopup: () => {
      for (const listener of popupListeners) listener();
    },
  };
}

describe("recordScreenshots", () => {
  it("records each step at once and starts its screenshot without waiting, then adds the screenshots that ended at settle", async () => {
    const { promise: second, resolve } = Promise.withResolvers<Buffer>();
    const { page, screenshot } = fakePage(Promise.reject(new Error("Target closed")), second);
    const capture: TestCapture = { steps: [] };
    const recorder = recordScreenshots(page, capture, new AbortController().signal);
    const agentStep = step(2);

    // Each call returns before its screenshot ended: the agent loop does not wait for it.
    recorder.onStep(step(1));
    recorder.onStep(agentStep);

    // The steps are there before any screenshot ended, so an interrupt keeps them.
    expect(capture.steps).toEqual([step(1), step(2)]);
    expect(screenshot.mock.calls).toEqual([[SHOT], [SHOT]]);
    resolve(Buffer.from("after step 2"));
    await expect(recorder.settle()).resolves.toBeUndefined();

    // Step 1 failed. The agent's own step object does not get the screenshot of its report step.
    expect(capture.steps).toEqual([
      step(1),
      { ...step(2), screenshot: Buffer.from("after step 2") },
    ]);
    expect(agentStep).toEqual(step(2));
  });

  it("drops a screenshot that ends after a later step ended, because it can show that step", async () => {
    const { promise: first, resolve } = Promise.withResolvers<Buffer>();
    const { page } = fakePage(first, Promise.resolve(Buffer.from("after step 2")));
    const capture: TestCapture = { steps: [] };
    const recorder = recordScreenshots(page, capture, new AbortController().signal);

    recorder.onStep(step(1));
    recorder.onStep(step(2));
    resolve(Buffer.from("the page after step 2"));
    await recorder.settle();

    expect(capture.steps).toEqual([
      step(1),
      { ...step(2), screenshot: Buffer.from("after step 2") },
    ]);
  });

  it("takes no screenshot after the page opened a popup, drops one that ends after it, and marks both steps", async () => {
    const { promise: first, resolve } = Promise.withResolvers<Buffer>();
    const { page, screenshot, openPopup } = fakePage(first);
    const capture: TestCapture = { steps: [] };
    const recorder = recordScreenshots(page, capture, new AbortController().signal);
    const agentSteps = [step(1), step(2)];

    recorder.onStep(agentSteps[0] ?? step(1));
    // The agent now works on the popup: this page's image would not show its steps.
    openPopup();
    recorder.onStep(agentSteps[1] ?? step(2));
    resolve(Buffer.from("the opener page"));
    await recorder.settle();

    expect(screenshot).toHaveBeenCalledOnce();
    expect(capture.steps).toStrictEqual([
      { ...step(1), skippedForPopup: true },
      { ...step(2), skippedForPopup: true },
    ]);
    // The agent's own step objects get no mark.
    expect(agentSteps).toStrictEqual([step(1), step(2)]);
  });

  it("keeps a screenshot that ended before the popup, and marks no step whose screenshot was missing for another reason", async () => {
    const { promise: first, reject } = Promise.withResolvers<Buffer>();
    const { promise: second, resolve: endSecond } = Promise.withResolvers<Buffer>();
    const { page, screenshot, openPopup } = fakePage(
      first,
      second,
      Promise.resolve(Buffer.from("after step 3")),
    );
    const capture: TestCapture = { steps: [] };
    const recorder = recordScreenshots(page, capture, new AbortController().signal);

    recorder.onStep(step(1));
    recorder.onStep(step(2));
    recorder.onStep(step(3));
    await new Promise(setImmediate);
    openPopup();
    // Step 1 fails and step 2 ended after step 3: both are missing without the popup too.
    reject(new Error("Target closed"));
    endSecond(Buffer.from("the page after step 3"));
    recorder.onStep(step(4));
    await recorder.settle();

    expect(screenshot).toHaveBeenCalledTimes(3);
    expect(capture.steps).toStrictEqual([
      step(1),
      step(2),
      { ...step(3), screenshot: Buffer.from("after step 3") },
      { ...step(4), skippedForPopup: true },
    ]);
  });

  it("drops a screenshot that ends after the stop rule stopped the run, with no later step", async () => {
    const { promise: first, resolve } = Promise.withResolvers<Buffer>();
    const { page } = fakePage(first);
    const capture: TestCapture = { steps: [] };
    const stop = new AbortController();
    const recorder = recordScreenshots(page, capture, stop.signal);

    recorder.onStep(step(1));
    // An action of step 2 changes the page and stops the run before step 2 ends: no onStep(2).
    stop.abort();
    resolve(Buffer.from("the page after the stopping action"));
    await recorder.settle();

    expect(capture.steps).toStrictEqual([step(1)]);
  });

  it("marks no step whose screenshot the stop dropped, also when a popup opens after the stop", async () => {
    const { promise: first, resolve } = Promise.withResolvers<Buffer>();
    const { page, openPopup } = fakePage(first);
    const capture: TestCapture = { steps: [] };
    const stop = new AbortController();
    const recorder = recordScreenshots(page, capture, stop.signal);

    recorder.onStep(step(1));
    stop.abort();
    openPopup();
    resolve(Buffer.from("the page after the stopping action"));
    await recorder.settle();

    expect(capture.steps).toStrictEqual([step(1)]);
  });

  it("keeps the screenshot of the last step of a run that ended by itself, also when it ends late", async () => {
    const { promise: last, resolve } = Promise.withResolvers<Buffer>();
    const { page } = fakePage(Promise.resolve(Buffer.from("after step 1")), last);
    const capture: TestCapture = { steps: [] };
    const recorder = recordScreenshots(page, capture, new AbortController().signal);

    recorder.onStep(step(1));
    // The last step (for example `done`) ends right before the run returns. Nothing aborts `stop`.
    recorder.onStep(step(2));
    resolve(Buffer.from("after step 2"));
    await recorder.settle();

    expect(capture.steps).toEqual([
      step(1),
      { ...step(2), screenshot: Buffer.from("after step 2") },
    ]);
  });

  it("keeps a screenshot that ended before the stop", async () => {
    const { promise: first, resolve } = Promise.withResolvers<Buffer>();
    const { page } = fakePage(first);
    const capture: TestCapture = { steps: [] };
    const stop = new AbortController();
    const recorder = recordScreenshots(page, capture, stop.signal);

    recorder.onStep(step(1));
    resolve(Buffer.from("after step 1"));
    // Let the screenshot end (all pending callbacks run), then the stop comes.
    await new Promise(setImmediate);
    stop.abort();
    await recorder.settle();

    expect(capture.steps).toEqual([{ ...step(1), screenshot: Buffer.from("after step 1") }]);
  });

  it("takes the final page after the step screenshots settled, also after the stop rule stopped the run", async () => {
    const { promise: first, resolve: endFirst } = Promise.withResolvers<Buffer>();
    const { promise: final, resolve: endFinal } = Promise.withResolvers<Buffer>();
    const { page, screenshot } = fakePage(first, final);
    const capture: TestCapture = { steps: [] };
    const stop = new AbortController();
    const recorder = recordScreenshots(page, capture, stop.signal);

    recorder.onStep(step(1));
    endFirst(Buffer.from("after step 1"));
    await new Promise(setImmediate);
    stop.abort();
    const finishing = recorder.finish(new AbortController().signal);
    await new Promise(setImmediate);
    expect(screenshot.mock.calls).toEqual([[SHOT], [FINAL_SHOT]]);
    endFinal(Buffer.from("the final page"));
    await finishing;

    expect(capture).toEqual({
      steps: [{ ...step(1), screenshot: Buffer.from("after step 1") }],
      finalScreenshot: Buffer.from("the final page"),
    });
  });

  it("takes no final screenshot after the page opened a popup, and keeps the step screenshots that ended before it", async () => {
    const { page, screenshot, openPopup } = fakePage(Promise.resolve(Buffer.from("after step 1")));
    const capture: TestCapture = { steps: [] };
    const recorder = recordScreenshots(page, capture, new AbortController().signal);

    recorder.onStep(step(1));
    await new Promise(setImmediate);
    // The agent then works on the popup: the opener's image would not show the end of the run.
    openPopup();
    await recorder.finish(new AbortController().signal);

    expect(screenshot.mock.calls).toEqual([[SHOT]]);
    expect(capture).toStrictEqual({
      steps: [{ ...step(1), screenshot: Buffer.from("after step 1") }],
      finalSkippedForPopup: true,
    });
  });

  it("drops a final screenshot that ends after the page opened a popup", async () => {
    const { promise: final, resolve } = Promise.withResolvers<Buffer>();
    const { page, screenshot, openPopup } = fakePage(final);
    const capture: TestCapture = { steps: [] };
    const recorder = recordScreenshots(page, capture, new AbortController().signal);

    const finishing = recorder.finish(new AbortController().signal);
    await new Promise(setImmediate);
    expect(screenshot.mock.calls).toEqual([[FINAL_SHOT]]);
    openPopup();
    resolve(Buffer.from("the opener page"));
    await finishing;

    expect(capture.finalScreenshot).toBeUndefined();
    expect(capture.finalSkippedForPopup).toBe(true);
  });

  it("marks no final screenshot that failed, with or without a popup during it", async () => {
    const { page } = fakePage(Promise.reject(new Error("Target closed")));
    const capture: TestCapture = { steps: [] };
    const { promise: final, reject } = Promise.withResolvers<Buffer>();
    const popup = fakePage(final);
    const popupCapture: TestCapture = { steps: [] };
    const popupRecorder = recordScreenshots(popup.page, popupCapture, new AbortController().signal);

    await recordScreenshots(page, capture, new AbortController().signal).finish(
      new AbortController().signal,
    );
    const finishing = popupRecorder.finish(new AbortController().signal);
    await new Promise(setImmediate);
    popup.openPopup();
    reject(new Error("Target closed"));
    await finishing;

    for (const failed of [capture, popupCapture]) {
      expect(failed.finalScreenshot).toBeUndefined();
      expect(failed).not.toHaveProperty("finalSkippedForPopup");
    }
  });
});
