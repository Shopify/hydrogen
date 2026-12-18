import { AbortSuiteError, type SkipTestGroupError } from "./suite-errors";

type GraphQLError = {
  readonly message: string;
};

type SuiteError = typeof AbortSuiteError | typeof SkipTestGroupError;

const GRAPHQL_DISCOVERY_TIMEOUT_MS = 30_000;
const ROUTE_AVAILABILITY_TIMEOUT_MS = 12_000;
const ROUTE_AVAILABILITY_RETRY_DELAYS_MS = [500, 1_500] as const;
const RETRYABLE_ROUTE_STATUSES = new Set([500, 502, 503, 504]);

export function createGraphQLDiscoverySignal(): AbortSignal {
  return AbortSignal.timeout(GRAPHQL_DISCOVERY_TIMEOUT_MS);
}

type RouteValidationInput = {
  readonly storefrontBaseUrl: string;
  readonly path: string;
  readonly reason: string;
  readonly unavailableError?: SuiteError;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly retryDelaysMs?: readonly number[];
};

export async function assertRouteAvailable({
  storefrontBaseUrl,
  path,
  reason,
  unavailableError = AbortSuiteError,
  fetchImpl = globalThis.fetch,
  timeoutMs = ROUTE_AVAILABILITY_TIMEOUT_MS,
  retryDelaysMs = ROUTE_AVAILABILITY_RETRY_DELAYS_MS,
}: RouteValidationInput): Promise<void> {
  const url = new URL(path, storefrontBaseUrl);
  const maxAttempts = retryDelaysMs.length + 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const outcome = await probeRouteOnce(url, fetchImpl, timeoutMs);
    if (outcome.ok) return;

    const canRetry = attempt < maxAttempts - 1 && outcome.retryable;
    if (canRetry) {
      await delay(retryDelaysMs[attempt]);
      continue;
    }

    throw new unavailableError(`${reason}: ${outcome.detail}`);
  }
}

type ProbeOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryable: boolean; readonly detail: string };

async function probeRouteOnce(
  url: URL,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<ProbeOutcome> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { ok: true };

    return {
      ok: false,
      retryable: RETRYABLE_ROUTE_STATUSES.has(response.status),
      detail: `${url.pathname} returned HTTP ${response.status}`,
    };
  } catch (error: unknown) {
    return {
      ok: false,
      retryable: true,
      detail: formatUnknownError(error),
    };
  }
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function abortOnGraphQLErrors(
  label: string,
  errors: readonly GraphQLError[] | undefined,
): void {
  if (errors === undefined || errors.length === 0) return;

  throw new AbortSuiteError(
    `${label} is not available because of an error: ${errors
      .map((error) => error.message)
      .join("; ")}`,
  );
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
