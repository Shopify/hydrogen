import { accessSync, constants, mkdirSync, rmdirSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { shopifyProxyModel, type ModelConfig } from "./agent/model-config.ts";
import type { AgentStep } from "./agent/stagehand-agent.ts";
import { errorMessage } from "./async.ts";
import { withInterruptSignals } from "./interrupt.ts";
import type { TestCapture } from "./report/capture.ts";
import { buildReport, type ReportRun, type ReportTest } from "./report/html.ts";
import { REPORT_DIR } from "./report/location.ts";
import { buildResults, type SavedTest } from "./report/results.ts";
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

/** The width of the test name column in the `Tests:` section of the help. */
const TEST_LIST_NAME_WIDTH = Math.max(...TEST_NAMES.map((name) => name.length)) + 2;
/** The `Tests:` section of the help, with the `help` text of each test. */
const TEST_LIST = TEST_NAMES.map(
  (test) =>
    `  ${test.padEnd(TEST_LIST_NAME_WIDTH)}${wrap(
      testDefinition(test).help,
      68,
      " ".repeat(TEST_LIST_NAME_WIDTH + 2),
    )}`,
).join("\n");

export const USAGE = `Usage: pnpm agentic-e2e <url> [--test <name>] [--json] [--report[=<file>]]

Runs every test in the list below, in order, one at a time. With --test, runs only that test.
Each test asks the Storefront API at the origin of <url> for the active country and language,
pins the store data that it needs, opens a page in a new headless browser session, asks an AI
agent to do one task, checks the result in code (from Shopify Standard Events, except in
hand-off-to-checkout), and prints one result line when it ends. The cart tests pin one eligible
variant, open its product page, and ask the agent to add exactly 1 unit of that variant to the
cart (and, in change-quantity-and-remove, to change its quantity and remove it). They check the
cart events and do not read the cart.
browse-from-collection pins a collection and a product in it, opens the collection page, and asks
the agent to open that product's page. hand-off-to-checkout pins a variant, opens its product
page, asks the agent to add it and go to checkout, checks that the browser navigated to checkout,
and reads the Storefront API cart of that checkout. filter-collection pins a filter value of a
collection, opens the collection page, and asks the agent to apply that filter value.
search-for-product pins a product that the Storefront API search finds by its title, opens the
home page, and asks the agent to search for that title and open the product's page from the
results. Each test is one agent run (one paid model run), so a run without --test makes
${TEST_NAMES.length} agent runs. After each agent run, at most one debrief model request reads
the agent's step notes and how the run ended, and, when the test did not pass, its stop rule did
not end the run, and the agent did not fail, asks why. It sends only text, never a screenshot,
but the step notes can quote page content.
Requires SHOPIFY_PROXY_KEY.

Output: one table line for each test, with the status, the test name, and the reason when the
status is not pass:

  pass           add-to-cart
  fail           choose-a-variant             An add event did not hold exactly 1 unit of the pinned variant.

When stdout and stderr are both an interactive terminal and CI is not set, a spinner line on
stderr shows the test that is running. Its result line then replaces it. Never with --json.

With --json, one JSON result line for each test on stdout instead (with the context, the pinned
data, the agent outcome, and the debrief's friction and interview), and the progress lines on
stderr.

After the last test (also after an interrupt), every run saves results.json in a new folder of
this package, ignored by git: agentic-e2e-report/<host>-<YYYYMMDD-HHMMSS>/. It has the JSON
result line of each test and, for each agent run, its step numbers and texts (redacted).
stderr then gets "Results: file:///...". A failed save is one stderr line, never a status.

With --report, also one HTML journey report file after the last test, with the results
and a screenshot after each agent step. The screenshots and the agent's notes can show page
content: check the file before you share it. The report does not change stdout or any result.

<url> must be the storefront root URL, such as https://your-storefront.example/. A path such
as /en-ca is not supported.

Tests:
${TEST_LIST}

Options:
${TEST_OPTION}
  --json         Print JSON result lines and the progress lines, for scripts and triage.
  --report[=<file>]
                 Write the journey report, with step screenshots. Default <file>: report.html
                 in the folder of the run, next to results.json. A relative <file> starts from
                 the folder where you ran the command. Use --report=<file>, no space.
  -h, --help     Show this help.

Exit codes: 1 if a test failed; else 2 if a test was indeterminate; else 3 if every test was
skipped; else 0 (at least one pass). 64 usage error. An interrupt ends the test that is running
as indeterminate and runs no later test. When an interrupt stops the run before every test ran,
the exit code is 2, or 1 when a test failed, also when the test that was running already had its
result.
Use pnpm -s to print only the result lines on stdout. Without -s, pnpm adds its own lines.`;

export type CliArgs =
  | {
      kind: "run";
      url: URL;
      tests: readonly TestName[];
      json: boolean;
      /** The absolute path of the journey report file. Absent without `--report`. */
      reportFile?: string;
      /** The folder of this run, made before the run for a bare `--report`. Else made at the end. */
      runFolder?: string;
    }
  | { kind: "help" }
  | { kind: "error"; message: string };

/** The result of one test. The JSON result line adds the test name as its first key. */
type Result = RunResult<Pinned>;

/** `startedAt` is the start of the run: the time in the default report file name. */
export function parseCliArgs(argv: readonly string[], startedAt = new Date()): CliArgs {
  // `parseArgs` has no option with an optional value, so `--report` is read here: a bare
  // `--report` asks for the default path, and `--report=<file>` sets the path.
  const { reportArgs, rest } = splitReportArgs(argv);
  if (reportArgs.length > 1) return { kind: "error", message: "--report can be given only once." };
  const [reportArg] = reportArgs;
  let positionals: string[];
  let testValue: string | undefined;
  let json: boolean;
  try {
    const parsed = parseArgs({
      args: rest,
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
  if (reportArg === "--report" && positionals.length > 1) {
    return {
      kind: "error",
      message: "Expected exactly one URL. Use --report=<file> to set the report path.",
    };
  }
  const [input, ...extra] = positionals;
  if (input === undefined || extra.length > 0) {
    return { kind: "error", message: "Expected exactly one URL." };
  }
  const args = parseUrl(input, tests, json);
  return args.kind !== "run" || reportArg === undefined
    ? args
    : withReport(args, reportArg, startedAt);
}

function isReportArg(arg: string): boolean {
  return arg === "--report" || arg.startsWith("--report=");
}

/**
 * The `--report` arguments of `argv`, and the other arguments for `parseArgs`. An argument after
 * `--` is a positional, and the argument after `--test` is its value, also when it looks like
 * `--report`: `parseArgs` then reports it as a missing or ambiguous value, as for any option.
 */
function splitReportArgs(argv: readonly string[]): { reportArgs: string[]; rest: string[] } {
  const reportArgs: string[] = [];
  const rest: string[] = [];
  let terminated = false;
  let testValueNext = false;
  for (const arg of argv) {
    if (!terminated && !testValueNext && isReportArg(arg)) {
      reportArgs.push(arg);
      continue;
    }
    rest.push(arg);
    const isTestValue: boolean = testValueNext;
    testValueNext = !terminated && !isTestValue && arg === "--test";
    if (!isTestValue && arg === "--") terminated = true;
  }
  return { reportArgs, rest };
}

/** `args` with the absolute report path of `reportArg`, or the error of the path. */
function withReport(
  args: Extract<CliArgs, { kind: "run" }>,
  reportArg: string,
  startedAt: Date,
): CliArgs {
  if (reportArg === "--report") {
    // `report.html` in the folder of this run, next to `results.json`.
    let runFolder: string;
    try {
      runFolder = createRunFolder(args.url, startedAt);
    } catch (error) {
      return {
        kind: "error",
        message: `The report folder cannot be created: ${errorMessage(error)}`,
      };
    }
    const reportFile = resolveReportPath(runFolder, "report.html");
    if (typeof reportFile === "string") return { ...args, reportFile, runFolder };
    rmdirSync(runFolder);
    return reportFile;
  }
  // The folder where the user ran the command: pnpm sets INIT_CWD to it, and runs the package
  // script in the package folder.
  const initCwd = process.env.INIT_CWD;
  const base = initCwd === undefined || initCwd === "" ? process.cwd() : initCwd;
  const reportFile = resolveReportPath(base, reportArg.slice("--report=".length));
  return typeof reportFile === "string" ? { ...args, reportFile } : reportFile;
}

/** `<host>-<YYYYMMDD-HHMMSS>`, in local time: the name of the folder of one run. */
export function runFolderName(url: URL, now: Date): string {
  const host = url.host.toLowerCase().replaceAll(/[^a-z0-9.-]/g, "-");
  const date = `${now.getFullYear()}${twoDigits(now.getMonth() + 1)}${twoDigits(now.getDate())}`;
  const time = `${twoDigits(now.getHours())}${twoDigits(now.getMinutes())}${twoDigits(now.getSeconds())}`;
  return `${host}-${date}-${time}`;
}

/** How many names `createRunFolder` tries for runs of the same host in the same second. */
const MAX_RUN_FOLDERS = 100;

/**
 * Makes a new folder for this run in `REPORT_DIR` and returns its path. It never reuses the
 * folder of another run: for the same host and second, the name gets `-2`, `-3`, and so on.
 * Throws when it cannot make one.
 */
function createRunFolder(url: URL, startedAt: Date): string {
  mkdirSync(REPORT_DIR, { recursive: true });
  const name = runFolderName(url, startedAt);
  for (let attempt = 1; ; attempt += 1) {
    const folder = path.join(REPORT_DIR, attempt === 1 ? name : `${name}-${attempt}`);
    try {
      mkdirSync(folder);
      return folder;
    } catch (error) {
      if (Reflect.get(Object(error), "code") !== "EEXIST" || attempt >= MAX_RUN_FOLDERS)
        throw error;
    }
  }
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * The absolute report path: `value` resolved from `base`. Its directory must exist and be
 * writable, and it must not be a directory; an existing file must be writable. A path that cannot
 * be checked (for example a symlink loop, or a name that is too long) is an error too.
 */
function resolveReportPath(
  base: string,
  value: string,
): string | { kind: "error"; message: string } {
  if (value === "") return { kind: "error", message: "--report needs a file path." };
  const file = path.resolve(base, value);
  const directory = path.dirname(file);
  try {
    if (!isDirectory(directory)) {
      return { kind: "error", message: `The report directory does not exist: ${directory}` };
    }
    if (isDirectory(file)) {
      return { kind: "error", message: `The report path is a directory: ${file}` };
    }
    if (!canWrite(directory)) {
      return { kind: "error", message: `The report directory is not writable: ${directory}` };
    }
    if (statSync(file, { throwIfNoEntry: false }) !== undefined && !canWrite(file)) {
      return { kind: "error", message: `The report file is not writable: ${file}` };
    }
  } catch (error) {
    return { kind: "error", message: `The report path cannot be used: ${errorMessage(error)}` };
  }
  return file;
}

function isDirectory(target: string): boolean {
  return statSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
}

function canWrite(target: string): boolean {
  try {
    accessSync(target, constants.W_OK);
    return true;
  } catch {
    return false;
  }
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
  // One clock: the default report file name and the report's start time.
  const startedAt = new Date();
  const args = parseCliArgs(argv, startedAt);
  if (args.kind === "help") {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (args.kind === "error") {
    process.stderr.write(`${args.message}\n\n${USAGE}\n`);
    return EXIT_CODES.usage;
  }
  return runTests(args, startedAt);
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
async function runTests(
  { url, tests, json, reportFile, runFolder }: Extract<CliArgs, { kind: "run" }>,
  startedAt: Date,
): Promise<number> {
  const started = performance.now();
  const results: ReportTest[] = [];
  const saved: SavedTest[] = [];
  // A temporary line on stderr, never with `--json`. stdout gets only the result lines.
  const spinner =
    !json && canAnimate(process, process.env) ? createSpinner(process.stderr) : SILENT_SPINNER;
  // Every stderr line erases the spinner line first. Warnings (interrupt, cleanup, report) are
  // written in both modes.
  const warn: Log = (line) => {
    spinner.clear();
    process.stderr.write(`${line}\n`);
  };
  // Progress lines only with `--json`.
  const progress: Log = json ? warn : () => undefined;
  const print = (
    test: TestName,
    result: Result,
    capture?: TestCapture,
    steps: readonly AgentStep[] = [],
  ): void => {
    // `test` is the first key of every JSON result line.
    const line = json ? JSON.stringify({ test, ...result }) : formatResultLine(test, result);
    process.stdout.write(`${line}\n`);
    results.push({ test, result, capture });
    saved.push({ test, result, steps });
  };
  /**
   * The exit code, after `results.json` and the journey report are written. Each file is written
   * on its own, and a failure is one stderr line that never changes the exit code.
   */
  const finish = async (apiKey: string | undefined): Promise<number> => {
    const statuses = results.map(({ result }) => result.status);
    // Fewer results than tests: the interrupt stopped the run. The tests that did not run print
    // no line, but count as one `indeterminate`, so the exit is never 0 or 3.
    const code = suiteExitCode(
      statuses.length < tests.length ? [...statuses, "indeterminate"] : statuses,
    );
    // The spinner is stopped: the last test ended.
    try {
      const resultsFile = path.join(runFolder ?? createRunFolder(url, startedAt), "results.json");
      await writeFile(resultsFile, buildResults(saved, apiKey), { flag: "wx" });
      warn(`Results: ${pathToFileURL(resultsFile).href}`);
    } catch (error) {
      warn(`Results not written: ${errorMessage(error)}`);
    }
    if (reportFile === undefined) return code;
    const run: ReportRun = {
      storefront: url.href,
      startedAt,
      durationMs: performance.now() - started,
      exitCode: code,
      tests: results,
      apiKey,
    };
    try {
      await writeFile(reportFile, buildReport(run));
      // A file URL, which many terminals make clickable. Plain text, without escape sequences.
      warn(`Report: ${pathToFileURL(reportFile).href}`);
    } catch (error) {
      warn(`Report not written: ${errorMessage(error)}`);
    }
    return code;
  };
  let model: ModelConfig;
  try {
    // Checked once, before any Storefront API request or browser.
    model = shopifyProxyModel(process.env);
  } catch (error) {
    const reason = errorMessage(error);
    for (const test of tests) print(test, indeterminate(reason, progress));
    return withInterruptSignals(async () => finish(undefined), warn);
  }
  // The debrief runs in every run: results.json has its answer. Its progress line is shown only
  // with --json.
  const debrief = true;
  // The report is written while the interrupt handlers are attached: a second signal during the
  // write does not kill the process.
  return withInterruptSignals(async (interrupt) => {
    // Kept only after a successful read: after a failed read, the next test reads again.
    let context: StorefrontContext | undefined;
    const readContext = async (): Promise<StorefrontContext> =>
      (context ??= await discoverContext(url, interrupt));
    for (const test of tests) {
      if (interrupt.aborted) break;
      progress(`Running test ${test}`);
      // Filled only for the journey report.
      const capture: TestCapture | undefined = reportFile === undefined ? undefined : { steps: [] };
      // The agent steps for `results.json`, without screenshots.
      const steps: AgentStep[] = [];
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
          debrief,
          capture,
          steps,
        );
      } finally {
        // On every path, also a thrown error: the timer stops and the line is erased.
        spinner.stop();
      }
      print(test, result, capture, steps);
    }
    return finish(model.apiKey);
  }, warn);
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
