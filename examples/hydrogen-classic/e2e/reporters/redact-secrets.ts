import { readFileSync, writeFileSync } from "node:fs";

import type {
  Reporter,
  TestCase,
  TestError,
  TestResult,
  TestStep,
} from "@playwright/test/reporter";

import { getTestSecrets } from "../fixtures/test-secrets";

const REDACTED = "[redacted]";

type Attachment = TestResult["attachments"][number];

function isText(contentType: string) {
  return contentType.startsWith("text/") || contentType.startsWith("application/json");
}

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
  return [loadtestHeader, process.env.OXYGEN_AUTH_BYPASS_TOKEN].filter((secret): secret is string =>
    Boolean(secret),
  );
}

function secretsPattern(secrets: string[]): RegExp | null {
  if (!secrets.length) return null;
  const escaped = secrets.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // Header names are case-insensitive, so match the secrets in any case.
  return new RegExp(escaped.join("|"), "gi");
}

/**
 * Playwright writes every header of an API request into the call log of its
 * errors, also when tracing is off. The E2E tests send secrets in headers
 * (`extraHTTPHeaders`), and CI prints the errors and keeps them in the HTML
 * report. Playwright also writes the errors into the `error-context`
 * attachment, a Markdown file that the HTML reporter copies into its `data`
 * folder. This reporter replaces the secrets in each error and in each text
 * attachment before the reporters after it print or save the results, so list
 * it first in the `reporter` option, before a reporter that prints to the
 * terminal.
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
    for (const attachment of result.attachments) this.redactAttachment(attachment);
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

  private redactAttachment(attachment: Attachment) {
    if (!this.pattern || !isText(attachment.contentType)) return;
    if (attachment.body) {
      attachment.body = Buffer.from(this.redact(attachment.body.toString("utf8")));
    }
    if (!attachment.path) return;
    let redacted: string | undefined;
    try {
      // The file is in the test output folder. The HTML reporter reads it at
      // the end of the run, after this change.
      const text = readFileSync(attachment.path, "utf8");
      redacted = this.redact(text);
      if (redacted !== text) writeFileSync(attachment.path, redacted);
    } catch (error) {
      // The file can still hold a secret, so no other reporter may copy it.
      // Keep the redacted text when the read worked.
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        this.redact(
          `redact-secrets: attachment "${attachment.name}" stays out of the report: ${reason}\n`,
        ),
      );
      delete attachment.path;
      attachment.body = Buffer.from(
        redacted ?? this.redact(`The redaction reporter could not read this file: ${reason}`),
      );
    }
  }

  private redact(text: string) {
    return this.pattern ? text.replace(this.pattern, REDACTED) : text;
  }
}
