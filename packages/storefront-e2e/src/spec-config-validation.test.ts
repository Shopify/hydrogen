import { describe, expect, it, vi } from "vitest";

import { assertRouteAvailable } from "./spec-config-validation";
import { AbortSuiteError, SkipTestGroupError } from "./suite-errors";

const BASE_URL = "http://localhost:4203/";
const PRODUCT_PATH = "/products/slides?Size=Small";
const REASON = `Make sure you have a route handler for ${PRODUCT_PATH}`;

describe("assertRouteAvailable", () => {
  it("succeeds on the first 200 response without retrying", async () => {
    const fetchImpl = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response("ok"));

    await assertRouteAvailable({
      storefrontBaseUrl: BASE_URL,
      path: PRODUCT_PATH,
      reason: REASON,
      fetchImpl,
      retryDelaysMs: [0, 0],
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries transient timeouts and succeeds once the route responds", async () => {
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      )
      .mockResolvedValueOnce(new Response("ok"));

    await assertRouteAvailable({
      storefrontBaseUrl: BASE_URL,
      path: PRODUCT_PATH,
      reason: REASON,
      fetchImpl,
      retryDelaysMs: [0, 0],
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries transient 5xx responses and succeeds once the route recovers", async () => {
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(new Response("service unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("ok"));

    await assertRouteAvailable({
      storefrontBaseUrl: BASE_URL,
      path: PRODUCT_PATH,
      reason: REASON,
      fetchImpl,
      retryDelaysMs: [0, 0],
    });

    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not retry 404 responses so missing routes fail immediately", async () => {
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("not found", { status: 404 }));

    await expect(
      assertRouteAvailable({
        storefrontBaseUrl: BASE_URL,
        path: PRODUCT_PATH,
        reason: REASON,
        fetchImpl,
        retryDelaysMs: [0, 0],
      }),
    ).rejects.toThrow(new AbortSuiteError(`${REASON}: /products/slides returned HTTP 404`));

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("throws the configured unavailableError after exhausting retries on persistent timeouts", async () => {
    const fetchImpl = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      );

    await expect(
      assertRouteAvailable({
        storefrontBaseUrl: BASE_URL,
        path: PRODUCT_PATH,
        reason: REASON,
        unavailableError: SkipTestGroupError,
        fetchImpl,
        retryDelaysMs: [0, 0],
      }),
    ).rejects.toThrow(
      new SkipTestGroupError(`${REASON}: The operation was aborted due to timeout`),
    );

    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});
