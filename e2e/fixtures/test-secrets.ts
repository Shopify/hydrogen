/**
 * Test secrets loading module.
 *
 * Reads E2E test secrets from environment variables named
 * `HYDROGEN_E2E_<KEY>`, where `<KEY>` is the secret's name in upper case:
 * `HYDROGEN_E2E_GIFT_CARD_CODE_1` gives the secret `gift_card_code_1`.
 *
 * - Local: export the variables in your shell
 * - CI: GitHub Actions secrets with the same names
 */

/**
 * All E2E test secrets that the environment sets, by their snake_case name.
 *
 * @example
 * // With HYDROGEN_E2E_GIFT_CARD_CODE_1=abc123 in the environment:
 * const secrets = getTestSecrets();
 * const code = secrets.gift_card_code_1; // "abc123"
 */
export type TestSecrets = Record<string, string>;

const ENV_PREFIX = 'HYDROGEN_E2E_';

/**
 * Reads every `HYDROGEN_E2E_*` environment variable that has a value.
 */
export function getTestSecrets(): TestSecrets {
  const secrets: TestSecrets = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith(ENV_PREFIX) && value) {
      secrets[name.slice(ENV_PREFIX.length).toLowerCase()] = value;
    }
  }

  return secrets;
}

/**
 * The environment variable that holds a secret.
 *
 * @example
 * secretEnvName('gift_card_code_1'); // "HYDROGEN_E2E_GIFT_CARD_CODE_1"
 */
export function secretEnvName(key: string): string {
  return `${ENV_PREFIX}${key.toUpperCase()}`;
}

/**
 * Helper to get a required secret, throwing a clear error if missing.
 *
 * @example
 * const code = getRequiredSecret('gift_card_code_1');
 */
export function getRequiredSecret(key: string): string {
  const value = getTestSecrets()[key];

  if (!value) {
    throw new Error(
      `Required secret "${key}" is not set.\n` +
        `Set ${secretEnvName(key)} in the environment (a GitHub Actions secret in CI).`,
    );
  }

  return value;
}

/**
 * Returns the loadtest header as a key-value pair for use in Playwright's
 * `extraHTTPHeaders`. Falls back to an empty object if the header is not set.
 *
 * WARNING: Any spec that calls `test.use({ extraHTTPHeaders })` must spread
 * these headers, otherwise the loadtest header is silently lost because
 * Playwright replaces (not merges) extraHTTPHeaders.
 */
export function getLoadtestHeaders(): Record<string, string> {
  const header = getTestSecrets().loadtest_header;
  if (header) return {[header]: 'true'};

  // The loadtest header is required for customer account OTP bypass —
  // without it, tests fail cryptically minutes later with a redirect timeout.
  console.warn(
    `[loadtest-headers] ${secretEnvName('loadtest_header')} is not set.\n` +
      'Customer account tests will fail without it.',
  );
  return {};
}
