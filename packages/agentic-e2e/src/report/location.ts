import { fileURLToPath } from "node:url";

/**
 * The folder of the saved results and of the default journey report: `agentic-e2e-report/` in
 * this package, ignored by git, like Playwright's `playwright-report/`. From the module location,
 * not the working directory. Tests replace this module, so they never write here.
 */
export const REPORT_DIR = fileURLToPath(new URL("../../agentic-e2e-report", import.meta.url));
