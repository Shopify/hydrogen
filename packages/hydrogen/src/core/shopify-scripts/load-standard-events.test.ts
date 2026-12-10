import { beforeEach, describe, expect, it, vi } from "vitest";

const importStandardEventsFromCDN = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("./standard-events", () => ({ importStandardEventsFromCDN }));

let loader: typeof import("./load-standard-events");

describe("withStandardEvents", () => {
  beforeEach(async () => {
    vi.resetModules();
    importStandardEventsFromCDN.mockReset();
    loader = await import("./load-standard-events");
  });

  it("loads the module once, in order, and then runs right away", async () => {
    const module = { name: "standard-events" };
    importStandardEventsFromCDN.mockResolvedValue(module);
    const order: string[] = [];

    loader.withStandardEvents(() => order.push("first"), vi.fn());
    loader.withStandardEvents(() => order.push("second"), vi.fn());
    expect(order).toStrictEqual([]);
    await loader.loadStandardEvents();
    loader.withStandardEvents((loaded) => {
      expect(loaded).toBe(module);
      order.push("warm");
    }, vi.fn());

    expect(order).toStrictEqual(["first", "second", "warm"]);
    expect(importStandardEventsFromCDN).toHaveBeenCalledOnce();
  });

  it("calls onError when the module can't load, and loads it again on the next call", async () => {
    const error = new Error("offline");
    importStandardEventsFromCDN.mockRejectedValueOnce(error).mockResolvedValueOnce({});
    const onError = vi.fn();
    const run = vi.fn();

    loader.withStandardEvents(run, onError);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(error));
    loader.withStandardEvents(run, onError);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());

    expect(importStandardEventsFromCDN).toHaveBeenCalledTimes(2);
  });
});
