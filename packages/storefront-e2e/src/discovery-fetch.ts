const DISCOVERY_RETRY_DELAYS_MS = [500, 1_500] as const;
const RETRYABLE_DISCOVERY_STATUSES = new Set([429, 500, 502, 503, 504]);

export type DiscoveryFetch = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
) => Promise<Response>;

type RetryingDiscoveryFetchOptions = {
  readonly fetchImpl?: DiscoveryFetch;
  readonly retryDelaysMs?: readonly number[];
};

export function createRetryingDiscoveryFetch({
  fetchImpl = globalThis.fetch,
  retryDelaysMs = DISCOVERY_RETRY_DELAYS_MS,
}: RetryingDiscoveryFetchOptions = {}): DiscoveryFetch {
  const maxAttempts = retryDelaysMs.length + 1;

  return async (input, init) => {
    const callerSignal = init?.signal ?? undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      callerSignal?.throwIfAborted();
      const canRetry = attempt < maxAttempts - 1;
      const result = await tryDiscoveryAttempt(fetchImpl, input, init);

      if (result.kind === "response") {
        if (!canRetry || !RETRYABLE_DISCOVERY_STATUSES.has(result.response.status)) {
          return result.response;
        }
        await result.response.body?.cancel().catch(() => undefined);
      } else if (!canRetry || callerSignal?.aborted) {
        throw result.error;
      }

      await delayWithSignal(retryDelaysMs[attempt], callerSignal);
    }

    throw new Error("Discovery fetch exhausted retry attempts");
  };
}

type DiscoveryAttemptResult =
  | { readonly kind: "response"; readonly response: Response }
  | { readonly kind: "error"; readonly error: unknown };

async function tryDiscoveryAttempt(
  fetchImpl: DiscoveryFetch,
  input: Parameters<typeof globalThis.fetch>[0],
  init: Parameters<typeof globalThis.fetch>[1],
): Promise<DiscoveryAttemptResult> {
  try {
    return { kind: "response", response: await fetchImpl(input, init) };
  } catch (error: unknown) {
    return { kind: "error", error };
  }
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
