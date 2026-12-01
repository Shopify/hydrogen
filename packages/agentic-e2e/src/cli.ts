import path from "node:path";
import { parseArgs } from "node:util";

import { shopifyProxyModel, type ModelConfig } from "./agent/model-config.ts";
import { errorMessage } from "./async.ts";
import { withInterruptSignals } from "./interrupt.ts";
import { indeterminate, runTest, type Log, type RunResult } from "./run.ts";
import { discoverContext, type StorefrontContext } from "./shopify/storefront.ts";
import { canAnimate, createSpinner, SILENT_SPINNER } from "./spinner.ts";
import { TEST_NAMES, testDefinition, type Pinned, type TestName } from "./tests.ts";

export const EXIT_CODES = { pass: 0, fail: 1, indeterminate: 2, skipped: 3, usage: 64 } as const;

/** The `--test` line of the help, with every test name. */
const TEST_OPTION = `  --test <name>  ${wrap(
  `Run only this test: ${TEST_NAMES.slice(0, -1).join(", ")}, or ${TEST_NAMES[TEST_NAMES.length - 1]}. Default: every test.`,
  79,
  " ".repeat(17),
)}`;

export const USAGE = `Usage: pnpm agentic-e2e <url> [--test <name>] [--json]

Runs every test in the list below, in order, one at a time. With --test, runs only that test.
Each test asks the Storefront API at the origin of <url> for the active country and language,
pins the store data that it needs, opens a page in a new headless browser session, asks an AI
agent to do one task, checks Shopify Standard Events in code, and prints one result line when it
ends. The cart tests pin one eligible variant, open its product page, and ask the agent to add
exactly 1 unit of that variant to the cart (and, in change-quantity-and-remove, to change its
quantity and remove it). They check the cart events and do not read the cart.
browse-from-collection pins a collection and a product in it, opens the collection page, and asks
the agent to open that product's page. Each test is one agent run (one paid model run), so a run
without --test makes ${TEST_NAMES.length} agent runs.
Requires SHOPIFY_PROXY_KEY.

Output: one table line for each test, with the status, the test name, and the reason when the
status is not pass:

  pass           add-to-cart
  fail           choose-a-variant             An add event did not hold exactly 1 unit of the pinned variant.

When stdout and stderr are both an interactive terminal and CI is not set, a spinner line on
stderr shows the test that is running. Its result line then replaces it. Never with --json.

With --json, one JSON result line for each test on stdout instead (with the context, the pinned
data, and the agent outcome), and the progress lines on stderr.

<url> must be the storefront root URL, such as https://your-storefront.example/. A path such
as /en-ca is not supported.

Tests:
  add-to-cart                 Pins the API default variant, selectedOrFirstAvailableVariant.
  choose-a-variant            Pins an available variant that is not the API default. The command
                              does not check which variant the page selects first, so a pass does
                              not prove that the agent changed the selection.
  change-quantity-and-remove  Pins the API default variant, selectedOrFirstAvailableVariant, when
                              a tokenless cartCreate accepts 2 units of it (at most 5 variants are
                              checked, and each check leaves one unused cart on the shop). The
                              agent adds 1 unit, changes the quantity to 2 and back to 1 in the
                              cart, and removes the item.
  browse-from-collection      Pins, among the first 20 collections, the first one that has a
                              product available for sale whose title is unique among its first 50
                              products, and that product. Opens /collections/<handle>. The agent
                              opens the product's page from the collection page. Passes when the
                              page dispatched shopify:collection:view for the collection, and then
                              shopify:product:view with context "page" for the product.

Options:
${TEST_OPTION}
  --json         Print JSON result lines and the progress lines, for scripts and triage.
  -h, --help     Show this help.

Exit codes: 1 if a test failed; else 2 if a test was indeterminate; else 3 if every test was
skipped; else 0 (at least one pass). 64 usage error. An interrupt ends the test that is running
as indeterminate and runs no later test. When an interrupt stops the run before every test ran,
the exit code is 2, or 1 when a test failed, also when the test that was running already had its
result.
Use pnpm -s to print only the result lines on stdout. Without -s, pnpm adds its own lines.`;

export type CliArgs =
  | { kind: "run"; url: URL; tests: readonly TestName[]; json: boolean }
  | { kind: "help" }
  | { kind: "error"; message: string };

/** The result of one test. The JSON result line adds the test name as its first key. */
type Result = RunResult<Pinned>;

export function parseCliArgs(argv: readonly string[]): CliArgs {
  let positionals: string[];
  let testValue: string | undefined;
  let json: boolean;
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        test: { type: "string" },
        json: { type: "boolean" },
      },
    });
    if (parsed.values.help === true) return { kind: "help" };
    positionals = parsed.positionals;
    testValue = parsed.values.test;
    json = parsed.values.json === true;
  } catch (error) {
    return { kind: "error", message: errorMessage(error) };
  }
  const tests = parseTests(testValue);
  if (tests === undefined) {
    return { kind: "error", message: `Unknown test: ${JSON.stringify(testValue)}. ${VALID_TESTS}` };
  }
  const [input, ...extra] = positionals;
  if (input === undefined || extra.length > 0) {
    return { kind: "error", message: "Expected exactly one URL." };
  }
  return parseUrl(input, tests, json);
}

const VALID_TESTS = `Valid tests: ${TEST_NAMES.join(", ")}.`;

/** Every test when the flag is absent. `undefined` for a name that is not a test. */
function parseTests(value: string | undefined): readonly TestName[] | undefined {
  if (value === undefined) return TEST_NAMES;
  const test = TEST_NAMES.find((name) => name === value);
  return test === undefined ? undefined : [test];
}

function parseUrl(input: string, tests: readonly TestName[], json: boolean): CliArgs {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { kind: "error", message: `Not a valid URL: ${input}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { kind: "error", message: `URL must use http or https, received ${url.protocol}` };
  }
  if (url.username !== "" || url.password !== "") {
    return { kind: "error", message: "URL must not contain credentials." };
  }
  if (url.pathname !== "/") {
    return {
      kind: "error",
      message: `URL must be the storefront root URL, such as https://your-storefront.example/, received path ${url.pathname}`,
    };
  }
  return { kind: "run", url, tests, json };
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.kind === "help") {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (args.kind === "error") {
    process.stderr.write(`${args.message}\n\n${USAGE}\n`);
    return EXIT_CODES.usage;
  }
  return runTests(args.url, args.tests, args.json);
}

const STATUS_WIDTH = 15;
/** Fixed for every run, also with `--test`, so the reason column does not move. */
const NAME_WIDTH = Math.max(...TEST_NAMES.map((name) => name.length)) + 3;

/**
 * One table line of a result, without the line break: the status, the test name, and the reason
 * for every status except `pass`. Each run of whitespace or control characters in the reason
 * becomes one space. No trailing spaces.
 */
export function formatResultLine(
  test: TestName,
  result: Pick<Result, "status" | "reason">,
): string {
  const status = `  ${result.status.padEnd(STATUS_WIDTH)}`;
  const reason = result.reason.replaceAll(/[\s\p{Cc}]+/gu, " ").trim();
  if (result.status === "pass" || reason === "") return `${status}${test}`;
  return `${status}${test.padEnd(NAME_WIDTH)}${reason}`;
}

/** The spinner line of the test that is running: the test name in the column of the table. */
function formatRunningLine(test: TestName, frame: string): string {
  return `  ${`${frame} running`.padEnd(STATUS_WIDTH)}${test}`;
}

/**
 * The exit code of a run of one or more tests: any `fail` is 1, else any `indeterminate` is 2,
 * else every `skipped` is 3, else 0. No result decides nothing: 2.
 */
export function suiteExitCode(statuses: readonly Result["status"][]): number {
  if (statuses.includes("fail")) return EXIT_CODES.fail;
  if (statuses.includes("indeterminate")) return EXIT_CODES.indeterminate;
  if (statuses.includes("pass")) return EXIT_CODES.pass;
  return statuses.length > 0 ? EXIT_CODES.skipped : EXIT_CODES.indeterminate;
}

/**
 * Runs `tests` in order, one at a time, and prints the result line of each test when it ends. A
 * result of any status does not stop the later tests. An interrupt does: the test that is running
 * ends `indeterminate` (or keeps a verdict it already had), the later tests do not run and print
 * no line, and the exit is 2, or 1 when a result is `fail`.
 */
async function runTests(url: URL, tests: readonly TestName[], json: boolean): Promise<number> {
  const statuses: Result["status"][] = [];
  // A temporary line on stderr, never with `--json`. stdout gets only the result lines.
  const spinner =
    !json && canAnimate(process, process.env) ? createSpinner(process.stderr) : SILENT_SPINNER;
  // Every stderr line erases the spinner line first. Warnings (interrupt, cleanup) are written in
  // both modes.
  const warn: Log = (line) => {
    spinner.clear();
    process.stderr.write(`${line}\n`);
  };
  // Progress lines only with `--json`.
  const progress: Log = json ? warn : () => undefined;
  const print = (test: TestName, result: Result): void => {
    // `test` is the first key of every JSON result line.
    const line = json ? JSON.stringify({ test, ...result }) : formatResultLine(test, result);
    process.stdout.write(`${line}\n`);
    statuses.push(result.status);
  };
  let model: ModelConfig;
  try {
    // Checked once, before any Storefront API request or browser.
    model = shopifyProxyModel(process.env);
  } catch (error) {
    const reason = errorMessage(error);
    for (const test of tests) print(test, indeterminate(reason, progress));
    return suiteExitCode(statuses);
  }
  await withInterruptSignals(async (interrupt) => {
    // Kept only after a successful read: after a failed read, the next test reads again.
    let context: StorefrontContext | undefined;
    const readContext = async (): Promise<StorefrontContext> =>
      (context ??= await discoverContext(url, interrupt));
    for (const test of tests) {
      if (interrupt.aborted) return;
      progress(`Running test ${test}`);
      spinner.start((frame) => formatRunningLine(test, frame));
      let result: Result;
      try {
        result = await runTest(
          url,
          test,
          testDefinition(test),
          model,
          readContext,
          interrupt,
          progress,
          warn,
        );
      } finally {
        // On every path, also a thrown error: the timer stops and the line is erased.
        spinner.stop();
      }
      print(test, result);
    }
  }, warn);
  // Fewer results than tests: the interrupt stopped the run. The tests that did not run print no
  // line, but count as one `indeterminate`, so the exit is never 0 or 3.
  return suiteExitCode(statuses.length < tests.length ? [...statuses, "indeterminate"] : statuses);
}

/**
 * Breaks `text` at spaces into lines of at most `width` characters (a longer word stays whole).
 * Each line after the first starts with `indent`.
 */
function wrap(text: string, width: number, indent: string): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  lines.push(line);
  return lines.join(`\n${indent}`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === import.meta.filename) {
  const code = await main(process.argv.slice(2));
  // Exit explicitly: after an interrupt, Stagehand can keep a model request or a timer open,
  // and the process would not end. Flush the result line to stdout first.
  process.stdout.write("", () => process.exit(code));
}
