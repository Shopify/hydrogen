import type {
  Reporter,
  TestCase,
  TestError,
  TestResult,
  TestStep,
} from '@playwright/test/reporter';

import {getTestSecrets} from '../fixtures/test-secrets';

const REDACTED = '[redacted]';

/**
 * Returns the secrets that the E2E tests send in HTTP headers: the name of the
 * loadtest header and the Oxygen auth bypass token.
 */
function getHeaderSecrets(): string[] {
  let loadtestHeader: string | undefined;
  try {
    loadtestHeader = getTestSecrets().loadtest_header;
  } catch {
    // Without the test secrets, the tests send no loadtest header.
  }
  return [loadtestHeader, process.env.OXYGEN_AUTH_BYPASS_TOKEN].filter(
    (secret): secret is string => Boolean(secret),
  );
}

function secretsPattern(secrets: string[]): RegExp | null {
  if (!secrets.length) return null;
  const escaped = secrets.map((secret) =>
    secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  );
  // Header names are case-insensitive, so match the secrets in any case.
  return new RegExp(escaped.join('|'), 'gi');
}

/**
 * Playwright writes every header of an API request into the call log of its
 * errors, also when tracing is off. The E2E tests send secrets in headers
 * (`extraHTTPHeaders`), and CI prints the errors and keeps them in the HTML
 * report. This reporter replaces the secrets in each error before the
 * reporters after it print or save the results, so list it first in the
 * `reporter` option, before a reporter that prints to the terminal.
 */
export default class RedactSecretsReporter implements Reporter {
  private readonly pattern = secretsPattern(getHeaderSecrets());

  printsToStdio() {
    return false;
  }

  onStepEnd(_test: TestCase, _result: TestResult, step: TestStep) {
    if (step.error) this.redactError(step.error);
  }

  onTestEnd(_test: TestCase, result: TestResult) {
    for (const error of result.errors) this.redactError(error);
    if (result.error) this.redactError(result.error);
  }

  onError(error: TestError) {
    this.redactError(error);
  }

  private redactError(error: TestError) {
    if (error.message) error.message = this.redact(error.message);
    if (error.stack) error.stack = this.redact(error.stack);
    if (error.value) error.value = this.redact(error.value);
    if (error.snippet) error.snippet = this.redact(error.snippet);
    if (error.cause) this.redactError(error.cause);
  }

  private redact(text: string) {
    return this.pattern ? text.replace(this.pattern, REDACTED) : text;
  }
}
