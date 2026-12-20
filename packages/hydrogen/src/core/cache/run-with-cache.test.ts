import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Cache as CacheStrategy, createRunWithCache } from "./index";
import type { KeyValueCacheLike } from "./store";

class MemoryKeyValueCache implements KeyValueCacheLike {
  readonly store = new Map<string, unknown>();
  readonly setOptions = new Map<string, unknown>();

  get(key: string) {
    return this.store.get(key);
  }

  set(key: string, value: unknown, options?: Parameters<KeyValueCacheLike["set"]>[2]) {
    this.store.set(key, value);
    this.setOptions.set(key, options);
  }

  delete(key: string) {
    return this.store.delete(key);
  }
}

class MemoryWebCache implements Pick<Cache, "match" | "put" | "delete"> {
  readonly store = new Map<string, Response>();

  async match(request: Request) {
    const response = this.store.get(request.url);
    return response?.clone();
  }

  async put(request: Request, response: Response) {
    this.store.set(request.url, response.clone());
  }

  async delete(request: Request) {
    return this.store.delete(request.url);
  }
}

class SharedWebCache extends MemoryWebCache {
  async put(request: Request, response: Response) {
    const directives = (response.headers.get("cache-control") ?? "")
      .split(",")
      .map((directive) => directive.trim().toLowerCase());
    if (directives.includes("private")) return;

    await super.put(request, response);
  }
}

class SlowSetKeyValueCache extends MemoryKeyValueCache {
  readonly setDeferred = Promise.withResolvers<void>();

  async set(key: string, value: unknown, options?: Parameters<KeyValueCacheLike["set"]>[2]) {
    await this.setDeferred.promise;
    return super.set(key, value, options);
  }
}

const strategy = CacheStrategy.short({ maxAge: 1, staleWhileRevalidate: 9, staleIfError: 20 });

describe("createRunWithCache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("caches key/value results and returns cached data while fresh", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const run = vi.fn(async () => ({ data: { value: "fresh" }, shouldCache: true }));

    await expect(runWithCache({ key: ["product", "handle"], strategy }, run)).resolves.toEqual({
      data: { value: "fresh" },
      cacheStatus: "miss",
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);

    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    await expect(runWithCache({ key: ["product", "handle"], strategy }, run)).resolves.toEqual({
      data: { value: "fresh" },
      cacheStatus: "hit",
    });

    expect(run).toHaveBeenCalledTimes(1);
  });

  it("stores results before resolving when waitUntil is not provided", async () => {
    const cache = new MemoryKeyValueCache();
    const runWithCache = createRunWithCache({ cache });
    const run = vi.fn(async () => ({ data: { value: "stored" }, shouldCache: true }));

    await expect(runWithCache({ key: "no-wait-until", strategy }, run)).resolves.toEqual({
      data: { value: "stored" },
      cacheStatus: "miss",
    });
    await expect(runWithCache({ key: "no-wait-until", strategy }, run)).resolves.toEqual({
      data: { value: "stored" },
      cacheStatus: "hit",
    });

    expect(run).toHaveBeenCalledTimes(1);
  });

  it("stores key/value envelopes with retention ttl derived from the strategy", async () => {
    const cache = new MemoryKeyValueCache();
    const runWithCache = createRunWithCache({ cache });

    await expect(
      runWithCache({ key: "kv-key", strategy }, async () => ({
        data: { ok: true },
        shouldCache: true,
      })),
    ).resolves.toEqual({
      data: { ok: true },
      cacheStatus: "miss",
    });

    expect([...cache.setOptions.values()]).toEqual([{ ttl: 30 }]);
  });

  it("supports array keys without colliding with equivalent string keys", async () => {
    const cache = new MemoryKeyValueCache();
    const runWithCache = createRunWithCache({ cache });
    const run = vi.fn(async (value: string) => ({ data: { value }, shouldCache: true }));

    await expect(
      runWithCache({ key: ["product", "handle"], strategy }, () => run("array")),
    ).resolves.toEqual({
      data: { value: "array" },
      cacheStatus: "miss",
    });
    await expect(
      runWithCache({ key: JSON.stringify(["product", "handle"]), strategy }, () => run("string")),
    ).resolves.toEqual({
      data: { value: "string" },
      cacheStatus: "miss",
    });

    expect(run).toHaveBeenCalledTimes(2);
    expect(cache.store.size).toBe(2);
  });

  it("supports non-finite numbers as distinct array key values", async () => {
    const cache = new MemoryKeyValueCache();
    const runWithCache = createRunWithCache({ cache });
    const run = vi.fn(async (value: string) => ({ data: { value }, shouldCache: true }));

    await runWithCache({ key: ["number", Number.NaN], strategy }, () => run("nan"));
    await runWithCache({ key: ["number", Infinity], strategy }, () => run("infinity"));

    expect(run).toHaveBeenCalledTimes(2);
    expect(cache.store.size).toBe(2);
  });

  it("rejects sparse array keys", async () => {
    const cache = new MemoryKeyValueCache();
    const runWithCache = createRunWithCache({ cache });
    const sparseKey = ["bad", "empty-slot"];
    delete sparseKey[1];

    await expect(
      runWithCache({ key: sparseKey, strategy }, async () => ({
        data: { value: "uncalled" },
        shouldCache: true,
      })),
    ).rejects.toThrow("Cache key arrays cannot contain empty slots.");

    expect(cache.store.size).toBe(0);
  });

  it("stores Web Cache envelopes with a synthetic GET request and retention cache-control", async () => {
    const cache = new MemoryWebCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });

    await expect(
      runWithCache({ key: "web-key", strategy }, async () => ({
        data: { ok: true },
        shouldCache: true,
      })),
    ).resolves.toEqual({
      data: { ok: true },
      cacheStatus: "miss",
    });

    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    expect(cache.store.size).toBe(1);

    const [[requestUrl, storedResponse]] = [...cache.store.entries()];
    expect(requestUrl).toBe(
      "https://hydrogen.cache/h2:16b687cde821ecfae7c7e4d1ff71c3fec975f52f72dfab31348aad0392aa601a",
    );
    expect(storedResponse.headers.get("cache-control")).toBe("public, max-age=30");

    await expect(storedResponse.clone().json()).resolves.toMatchObject({
      version: 1,
      strategy,
      value: { ok: true },
    });
  });

  it("never serves a private result to another caller from a Web Cache that refuses private responses", async () => {
    const cache = new SharedWebCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const run = vi.fn(async (caller: string) => ({ data: { caller }, shouldCache: true }));
    const privateStrategy = CacheStrategy({ mode: "private", maxAge: 60 });
    const publicStrategy = CacheStrategy({ mode: "public", maxAge: 60 });

    await expect(
      runWithCache({ key: "account", strategy: privateStrategy }, () => run("first")),
    ).resolves.toEqual({ data: { caller: "first" }, cacheStatus: "miss" });
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    await expect(
      runWithCache({ key: "account", strategy: privateStrategy }, () => run("second")),
    ).resolves.toEqual({ data: { caller: "second" }, cacheStatus: "miss" });
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    expect(run).toHaveBeenCalledTimes(2);
    expect(cache.store.size).toBe(0);

    await runWithCache({ key: "catalog", strategy: publicStrategy }, () => run("first"));
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    await expect(
      runWithCache({ key: "catalog", strategy: publicStrategy }, () => run("second")),
    ).resolves.toEqual({ data: { caller: "first" }, cacheStatus: "hit" });
    expect(cache.store.size).toBe(1);
  });

  it("ignores malformed envelopes without a strategy", async () => {
    const cache = new MemoryKeyValueCache();
    const runWithCache = createRunWithCache({ cache });
    const run = vi.fn(async () => ({ data: { value: "fresh" }, shouldCache: true }));

    cache.store.set("h2:c033828c71e703a57f93c9dfdd695ccad0e8a8871c83b44d6631e38f5dda3075", {
      version: 1,
      value: { value: "bad" },
      storedAt: Date.now(),
    });

    await expect(runWithCache({ key: "malformed", strategy }, run)).resolves.toEqual({
      data: { value: "fresh" },
      cacheStatus: "miss",
    });

    expect(run).toHaveBeenCalledTimes(1);
  });

  it("skips storage when shouldCache is false", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const run = vi.fn(async () => ({ data: { value: "uncached" }, shouldCache: false }));

    await expect(runWithCache({ key: "skip", strategy }, run)).resolves.toEqual({
      data: { value: "uncached" },
      cacheStatus: "miss",
    });
    await expect(runWithCache({ key: "skip", strategy }, run)).resolves.toEqual({
      data: { value: "uncached" },
      cacheStatus: "miss",
    });

    expect(run).toHaveBeenCalledTimes(2);
    expect(waitUntil).not.toHaveBeenCalled();
    expect(cache.store.size).toBe(0);
  });

  it("bypasses cache for Cache.none", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const run = vi.fn(async () => ({ data: { value: "value" }, shouldCache: true }));

    await expect(
      runWithCache({ key: "none", strategy: CacheStrategy.none() }, run),
    ).resolves.toEqual({
      data: { value: "value" },
      cacheStatus: "bypass",
    });
    await expect(
      runWithCache({ key: "none", strategy: CacheStrategy.none() }, run),
    ).resolves.toEqual({
      data: { value: "value" },
      cacheStatus: "bypass",
    });
    await expect(
      runWithCache({ key: ["none", Number.NaN], strategy: CacheStrategy.none() }, run),
    ).resolves.toEqual({
      data: { value: "value" },
      cacheStatus: "bypass",
    });

    expect(run).toHaveBeenCalledTimes(3);
    expect(waitUntil).not.toHaveBeenCalled();
    expect(cache.store.size).toBe(0);
  });

  it("throws when the callback does not return a cache decision", async () => {
    const cache = new MemoryKeyValueCache();
    const runWithCache = createRunWithCache({ cache });

    await expect(
      runWithCache({ key: "bad", strategy }, async () => JSON.parse('"bad"')),
    ).rejects.toThrow("runWithCache callback must return {data, shouldCache}.");
  });

  it("serves stale data and schedules one revalidation for concurrent stale hits", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const revalidation = Promise.withResolvers<{
      data: { value: string };
      shouldCache: boolean;
    }>();
    const run = vi
      .fn()
      .mockResolvedValueOnce({ data: { value: "first" }, shouldCache: true })
      .mockReturnValueOnce(revalidation.promise);

    await runWithCache({ key: "stale", strategy }, run);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    vi.advanceTimersByTime(2000);

    const firstStale = runWithCache({ key: "stale", strategy }, run);
    const secondStale = runWithCache({ key: "stale", strategy }, run);

    await expect(Promise.all([firstStale, secondStale])).resolves.toEqual([
      { data: { value: "first" }, cacheStatus: "hit" },
      { data: { value: "first" }, cacheStatus: "hit" },
    ]);

    expect(waitUntil).toHaveBeenCalledTimes(2);
    revalidation.resolve({ data: { value: "second" }, shouldCache: true });
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    expect(run.mock.calls).toEqual([[{ background: false }], [{ background: true }]]);

    await expect(runWithCache({ key: "stale", strategy }, run)).resolves.toEqual({
      data: { value: "second" },
      cacheStatus: "hit",
    });
  });

  it("shares the refresh lock across runners that wrap the same store", async () => {
    const store = new MemoryKeyValueCache();
    // A new cache object per request over the same store, as `caches.open` gives.
    const wrap = () => ({
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown, options?: Parameters<KeyValueCacheLike["set"]>[2]) =>
        store.set(key, value, options),
      delete: (key: string) => store.delete(key),
    });
    const waitUntil = vi.fn();
    await createRunWithCache({ cache: wrap(), waitUntil })(
      { key: "shared", strategy },
      async () => ({ data: { value: "first" }, shouldCache: true }),
    );
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    waitUntil.mockClear();

    vi.advanceTimersByTime(2000);
    const refresh = Promise.withResolvers<{ data: { value: string }; shouldCache: boolean }>();
    const run = vi.fn().mockReturnValueOnce(refresh.promise);
    await createRunWithCache({ cache: wrap(), waitUntil })({ key: "shared", strategy }, run);
    await createRunWithCache({ cache: wrap(), waitUntil })({ key: "shared", strategy }, run);
    await createRunWithCache({ cache: wrap(), waitUntil })({ key: "shared", strategy }, run);

    expect(waitUntil).toHaveBeenCalledTimes(1);
    refresh.resolve({ data: { value: "second" }, shouldCache: true });
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    expect(run.mock.calls).toEqual([[{ background: true }]]);
  });

  it("lets a new refresh start once a stuck refresh's lock expires", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const longStale = CacheStrategy.short({ maxAge: 1, staleWhileRevalidate: 300 });
    await runWithCache({ key: "stuck", strategy: longStale }, async () => ({
      data: { value: "first" },
      shouldCache: true,
    }));
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    waitUntil.mockClear();

    vi.advanceTimersByTime(2000);
    const stuck = vi.fn().mockReturnValueOnce(new Promise(() => {}));
    await runWithCache({ key: "stuck", strategy: longStale }, stuck);
    await runWithCache({ key: "stuck", strategy: longStale }, stuck);
    expect(stuck).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(31_000);
    waitUntil.mockClear();
    const next = vi.fn().mockResolvedValue({ data: { value: "third" }, shouldCache: true });
    await runWithCache({ key: "stuck", strategy: longStale }, next);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    expect(next).toHaveBeenCalledWith({ background: true });
  });

  it("does not let a late-settling expired refresh clear a newer refresh's lock", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const longStale = CacheStrategy.short({ maxAge: 1, staleWhileRevalidate: 300 });
    await runWithCache({ key: "late-settle", strategy: longStale }, async () => ({
      data: { value: "first" },
      shouldCache: true,
    }));
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    waitUntil.mockClear();

    vi.advanceTimersByTime(2000);
    const firstRefresh = Promise.withResolvers<{ data: { value: string }; shouldCache: boolean }>();
    const secondRefresh = Promise.withResolvers<{
      data: { value: string };
      shouldCache: boolean;
    }>();
    const run = vi
      .fn()
      .mockReturnValueOnce(firstRefresh.promise)
      .mockReturnValueOnce(secondRefresh.promise);

    await runWithCache({ key: "late-settle", strategy: longStale }, run);
    const firstScheduled = waitUntil.mock.calls[0]?.[0];

    vi.advanceTimersByTime(31_000);
    await runWithCache({ key: "late-settle", strategy: longStale }, run);
    expect(waitUntil).toHaveBeenCalledTimes(2);
    const secondScheduled = waitUntil.mock.calls[1]?.[0];

    // Resolve the expired first refresh while the second is still in flight; its
    // cleanup must not remove the second refresh's lock.
    firstRefresh.resolve({ data: { value: "late" }, shouldCache: false });
    await firstScheduled;

    await runWithCache({ key: "late-settle", strategy: longStale }, run);
    expect(run).toHaveBeenCalledTimes(2);

    secondRefresh.resolve({ data: { value: "second" }, shouldCache: true });
    await secondScheduled;
  });

  it("prunes expired locks for other keys when a new lock is set", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const longStale = CacheStrategy.short({ maxAge: 1, staleWhileRevalidate: 300 });
    const startTime = Date.now();

    await runWithCache({ key: "expired-a", strategy: longStale }, async () => ({
      data: { value: "a" },
      shouldCache: true,
    }));
    await runWithCache({ key: "other-b", strategy: longStale }, async () => ({
      data: { value: "b" },
      shouldCache: true,
    }));
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    waitUntil.mockClear();

    vi.advanceTimersByTime(2000);
    const stuckA = vi.fn().mockReturnValueOnce(new Promise(() => {}));
    await runWithCache({ key: "expired-a", strategy: longStale }, stuckA);
    expect(stuckA).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(31_000);
    waitUntil.mockClear();
    const refreshB = vi.fn().mockResolvedValue({ data: { value: "b2" }, shouldCache: true });
    await runWithCache({ key: "other-b", strategy: longStale }, refreshB);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    expect(refreshB).toHaveBeenCalledTimes(1);

    // Rewind inside the original 30s lock window: if "expired-a" were still in the
    // map, its lock would look active again and skip this refresh.
    vi.setSystemTime(startTime + 10_000);
    waitUntil.mockClear();
    const retryA = vi.fn().mockResolvedValue({ data: { value: "a2" }, shouldCache: true });
    await runWithCache({ key: "expired-a", strategy: longStale }, retryA);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    expect(retryA).toHaveBeenCalledWith({ background: true });
  });

  it("refreshes a stale entry once while its refresh is in flight", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const refresh = Promise.withResolvers<{ data: { value: string }; shouldCache: boolean }>();
    const run = vi
      .fn()
      .mockResolvedValueOnce({ data: { value: "first" }, shouldCache: true })
      .mockReturnValue(refresh.promise);

    await runWithCache({ key: "stale", strategy }, run);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    vi.advanceTimersByTime(2000);

    await Promise.all([1, 2, 3].map(() => runWithCache({ key: "stale", strategy }, run)));
    refresh.resolve({ data: { value: "second" }, shouldCache: true });
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    expect(run.mock.calls).toEqual([[{ background: false }], [{ background: true }]]);
  });

  it("allows a new stale refresh after the previous one failed", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const run = vi
      .fn()
      .mockResolvedValueOnce({ data: { value: "first" }, shouldCache: true })
      .mockRejectedValueOnce(new Error("origin down"))
      .mockResolvedValue({ data: { value: "second" }, shouldCache: true });

    await runWithCache({ key: "stale", strategy }, run);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    vi.advanceTimersByTime(2000);

    await runWithCache({ key: "stale", strategy }, run);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    await runWithCache({ key: "stale", strategy }, run);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    expect(run.mock.calls).toEqual([
      [{ background: false }],
      [{ background: true }],
      [{ background: true }],
    ]);
  });

  it("allows a new stale refresh after the previous one skipped caching", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const run = vi
      .fn()
      .mockResolvedValueOnce({ data: { value: "first" }, shouldCache: true })
      .mockResolvedValueOnce({ data: { value: "skip" }, shouldCache: false })
      .mockResolvedValue({ data: { value: "second" }, shouldCache: true });

    await runWithCache({ key: "stale-skip", strategy }, run);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    vi.advanceTimersByTime(2000);

    await runWithCache({ key: "stale-skip", strategy }, run);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    await runWithCache({ key: "stale-skip", strategy }, run);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    expect(run.mock.calls).toEqual([
      [{ background: false }],
      [{ background: true }],
      [{ background: true }],
    ]);
  });

  it("serves stale-if-error data when synchronous refresh fails", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const run = vi
      .fn()
      .mockResolvedValueOnce({ data: { value: "first" }, shouldCache: true })
      .mockRejectedValueOnce(new Error("origin failed"));

    await runWithCache({ key: "stale-if-error", strategy }, run);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    vi.advanceTimersByTime(12000);

    await expect(runWithCache({ key: "stale-if-error", strategy }, run)).resolves.toEqual({
      data: { value: "first" },
      cacheStatus: "hit",
    });

    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps stale-if-error fallback independent from pending stale revalidation", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const revalidation = Promise.withResolvers<{
      data: { value: string };
      shouldCache: boolean;
    }>();
    const run = vi
      .fn()
      .mockResolvedValueOnce({ data: { value: "first" }, shouldCache: true })
      .mockReturnValueOnce(revalidation.promise)
      .mockRejectedValueOnce(new Error("origin failed"));

    await runWithCache({ key: "shared-refresh", strategy }, run);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    vi.advanceTimersByTime(2000);

    await expect(runWithCache({ key: "shared-refresh", strategy }, run)).resolves.toEqual({
      data: { value: "first" },
      cacheStatus: "hit",
    });

    vi.advanceTimersByTime(10_000);

    const staleIfErrorRefresh = runWithCache({ key: "shared-refresh", strategy }, run);

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));

    revalidation.resolve({ data: { value: "second" }, shouldCache: true });
    await expect(staleIfErrorRefresh).resolves.toEqual({
      data: { value: "first" },
      cacheStatus: "hit",
    });
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    expect(run).toHaveBeenCalledTimes(3);
  });

  it("runs concurrent cold misses independently", async () => {
    const cache = new MemoryKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const firstRun = Promise.withResolvers<{
      data: { value: string };
      shouldCache: boolean;
    }>();
    const secondRun = Promise.withResolvers<{
      data: { value: string };
      shouldCache: boolean;
    }>();
    const firstCallback = vi.fn(() => firstRun.promise);
    const secondCallback = vi.fn(() => secondRun.promise);

    const first = runWithCache({ key: "concurrent-miss", strategy }, firstCallback);
    const second = runWithCache({ key: "concurrent-miss", strategy }, secondCallback);

    await vi.waitFor(() => {
      expect(firstCallback).toHaveBeenCalledTimes(1);
      expect(secondCallback).toHaveBeenCalledTimes(1);
    });

    firstRun.resolve({ data: { value: "first" }, shouldCache: true });
    secondRun.resolve({ data: { value: "second" }, shouldCache: true });

    await expect(Promise.all([first, second])).resolves.toEqual([
      { data: { value: "first" }, cacheStatus: "miss" },
      { data: { value: "second" }, cacheStatus: "miss" },
    ]);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    expect(firstCallback).toHaveBeenCalledTimes(1);
    expect(secondCallback).toHaveBeenCalledTimes(1);
  });

  it("does not reuse pending cache writes as in-memory data", async () => {
    const cache = new SlowSetKeyValueCache();
    const waitUntil = vi.fn();
    const runWithCache = createRunWithCache({ cache, waitUntil });
    const run = vi.fn(async () => ({ data: { value: "first" }, shouldCache: true }));

    await expect(runWithCache({ key: "slow-set", strategy }, run)).resolves.toEqual({
      data: { value: "first" },
      cacheStatus: "miss",
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(cache.store.size).toBe(0);

    await expect(runWithCache({ key: "slow-set", strategy }, run)).resolves.toEqual({
      data: { value: "first" },
      cacheStatus: "miss",
    });

    expect(run).toHaveBeenCalledTimes(2);

    cache.setDeferred.resolve();
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    expect(cache.store.size).toBe(1);
  });
});
