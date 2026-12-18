import { describe, expect, it, vi } from "vitest";

import { createRetryingDiscoveryFetch } from "./discovery-fetch";

const GRAPHQL_URL = "http://localhost:4204/api/2026-10/graphql.json";

describe("createRetryingDiscoveryFetch", () => {
  it("retries transient 502 responses and returns the recovered response", async () => {
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('{"error":"fetch failed"}', { status: 502 }))
      .mockResolvedValueOnce(new Response('{"data":{"products":{"nodes":[]}}}', { status: 200 }));

    const retryingFetch = createRetryingDiscoveryFetch({
      fetchImpl,
      retryDelaysMs: [0, 0],
    });
    const response = await retryingFetch(GRAPHQL_URL, { method: "POST" });

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries transient network errors and returns once the call succeeds", async () => {
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response('{"data":{}}', { status: 200 }));

    const retryingFetch = createRetryingDiscoveryFetch({
      fetchImpl,
      retryDelaysMs: [0, 0],
    });
    const response = await retryingFetch(GRAPHQL_URL, { method: "POST" });

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries 429 rate-limit responses and returns the recovered response", async () => {
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response('{"data":{}}', { status: 200 }));

    const retryingFetch = createRetryingDiscoveryFetch({
      fetchImpl,
      retryDelaysMs: [0, 0],
    });
    const response = await retryingFetch(GRAPHQL_URL, { method: "POST" });

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not retry 4xx client errors other than 429", async () => {
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));

    const retryingFetch = createRetryingDiscoveryFetch({
      fetchImpl,
      retryDelaysMs: [0, 0],
    });
    const response = await retryingFetch(GRAPHQL_URL, { method: "POST" });

    expect(response.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("forwards the caller init and signal untouched without shortening the request budget", async () => {
    const controller = new AbortController();
    const init: RequestInit = { method: "POST", signal: controller.signal };
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('{"data":{}}', { status: 200 }));

    const retryingFetch = createRetryingDiscoveryFetch({
      fetchImpl,
      retryDelaysMs: [0, 0],
    });
    await retryingFetch(GRAPHQL_URL, init);

    expect(fetchImpl).toHaveBeenCalledWith(GRAPHQL_URL, init);
  });

  it("returns the final 502 response after exhausting retries", async () => {
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response('{"error":"fetch failed"}', { status: 502 }));

    const retryingFetch = createRetryingDiscoveryFetch({
      fetchImpl,
      retryDelaysMs: [0, 0],
    });
    const response = await retryingFetch(GRAPHQL_URL, { method: "POST" });

    expect(response.status).toBe(502);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("stops retrying immediately when the caller signal aborts", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      controller.abort(new DOMException("caller aborted", "AbortError"));
      throw controller.signal.reason;
    });

    const retryingFetch = createRetryingDiscoveryFetch({
      fetchImpl,
      retryDelaysMs: [0, 0],
    });

    await expect(
      retryingFetch(GRAPHQL_URL, { method: "POST", signal: controller.signal }),
    ).rejects.toThrow("caller aborted");

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("aborts immediately during retry backoff when the caller signal aborts", async () => {
    const controller = new AbortController();
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('{"error":"fetch failed"}', { status: 502 }));

    const retryingFetch = createRetryingDiscoveryFetch({
      fetchImpl,
      retryDelaysMs: [10_000],
    });

    const pending = retryingFetch(GRAPHQL_URL, { method: "POST", signal: controller.signal });
    setTimeout(
      () => controller.abort(new DOMException("aborted during backoff", "AbortError")),
      10,
    );

    await expect(pending).rejects.toThrow("aborted during backoff");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
