import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const hydrogenRoot = fileURLToPath(new URL("..", import.meta.url));
const playwrightCli = fileURLToPath(import.meta.resolve("@playwright/test/cli"));

// Each run makes new dummy secrets. In GitHub Actions, Playwright adds the
// diff of a pull request to the HTML report, and that diff can show this file.
const LOADTEST_HEADER = `x-shopify-loadtest-Redact-${randomUUID()}`;
const BYPASS_TOKEN = `redact-test-${randomUUID()}`;

// Runs the real Playwright config, with its reporters, against a spec whose
// API requests fail. Each error then has a call log that lists the request
// headers.
const config = `
import base from ${JSON.stringify(join(hydrogenRoot, "playwright.config.ts"))};

const reportDir = process.env.REDACT_TEST_DIR;
export default {
  ...base,
  retries: 0,
  workers: 1,
  outputDir: reportDir + "/test-results",
  reporter: base.reporter.map(([name, options]) =>
    name === "html" ? [name, { ...options, open: "never", outputFolder: reportDir + "/report" }] : [name, options],
  ),
  projects: [{ name: "redact", testDir: reportDir }],
};
`;

const spec = `
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";

const headers = { "oxygen-auth-bypass-token": process.env.OXYGEN_AUTH_BYPASS_TOKEN };
let origin;
let server;

test.beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/slow") return;
    response.statusCode = 500;
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

test.afterAll(() => {
  server.closeAllConnections();
  server.close();
});

test("request that times out", async ({ request }) => {
  await request.get(origin + "/slow", { headers, timeout: 500 });
});

test("response that is not OK", async ({ request }, testInfo) => {
  // A file that the reporter cannot rewrite, unless the run has root rights.
  testInfo.attachments.push({
    name: "read-only",
    contentType: "text/plain",
    path: process.env.REDACT_READ_ONLY_FILE,
  });
  // A path that the reporter cannot read, in each environment.
  testInfo.attachments.push({
    name: "unreadable",
    contentType: "text/plain",
    path: process.env.REDACT_TEST_DIR,
  });
  await expect(await request.get(origin + "/fail", { headers })).toBeOK();
});
`;

/** Returns the text of each file in the zip that the HTML report embeds. */
function readHtmlReportData(reportDir: string): string {
  const html = readFileSync(join(reportDir, "index.html"), "utf8");
  const match = html.match(/data:application\/zip;base64,([A-Za-z0-9+/=]+)/);
  assert.ok(match, "The HTML report embeds no data");
  const zip = Buffer.from(match[1], "base64");
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const texts: string[] = [];
  let offset = zip.readUInt32LE(end + 16);
  for (let index = zip.readUInt16LE(end + 10); index > 0; index--) {
    // Each central directory entry gives the method, size and offset of one file.
    const method = zip.readUInt16LE(offset + 10);
    const size = zip.readUInt32LE(offset + 20);
    const local = zip.readUInt32LE(offset + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    texts.push((method === 8 ? inflateRawSync(data) : data).toString("utf8"));
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return texts.join("\n");
}

function assertNoSecrets(text: string, where: string) {
  for (const secret of [LOADTEST_HEADER, BYPASS_TOKEN]) {
    assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `${where} shows ${secret}`);
  }
}

function assertRedacted(text: string, where: string) {
  assertNoSecrets(text, where);
  assert.ok(text.includes("[redacted]"), `${where} shows no [redacted] placeholder`);
}

/** Returns the path and the text of each file in a folder and its subfolders. */
function readFiles(folder: string): Array<[string, string]> {
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .map((name) => join(folder, name))
    .filter((file) => statSync(file).isFile())
    .map((file) => [file, readFileSync(file, "utf8")]);
}

test("errors and attachments in the terminal and the HTML report show no header secrets", () => {
  mkdirSync(join(hydrogenRoot, ".tmp"), { recursive: true });
  const dir = mkdtempSync(join(hydrogenRoot, ".tmp", "redact-secrets-"));
  // Outside the checkout, whose file system can ignore the file mode.
  const fixtureDir = mkdtempSync(join(tmpdir(), "redact-secrets-"));
  const readOnlyFile = join(fixtureDir, "read-only.txt");
  try {
    writeFileSync(join(dir, "playwright.config.ts"), config);
    writeFileSync(join(dir, "leak.spec.ts"), spec);
    writeFileSync(join(dir, "secrets.json"), JSON.stringify({ loadtest_header: LOADTEST_HEADER }));
    writeFileSync(readOnlyFile, `token: ${BYPASS_TOKEN}\n`);
    chmodSync(readOnlyFile, 0o444);

    const result = spawnSync(
      process.execPath,
      [playwrightCli, "test", "--config", join(dir, "playwright.config.ts")],
      {
        cwd: hydrogenRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          CI: "1",
          FORCE_COLOR: "0",
          HYDROGEN_E2E_SECRETS_FILE: join(dir, "secrets.json"),
          OXYGEN_AUTH_BYPASS_TOKEN: BYPASS_TOKEN,
          REDACT_READ_ONLY_FILE: readOnlyFile,
          REDACT_TEST_DIR: dir,
        },
        timeout: 120_000,
      },
    );
    const output = `${result.stdout}\n${result.stderr}`;

    assert.equal(result.status, 1, `Both tests must fail:\n${output}`);
    assert.match(output, /2 failed/);
    assert.match(output, /Call log/);
    assertRedacted(output, "The terminal output");
    // A failure on one attachment must not stop the redaction of the others.
    assert.match(output, /redact-secrets: attachment "unreadable" stays out of the report/);

    const reportDir = join(dir, "report");
    const reportData = readHtmlReportData(reportDir);
    assertRedacted(reportData, "The data in the HTML report");
    assert.match(reportData, /The redaction reporter could not read this file/);
    // Each file that the run writes, such as the error-context attachments
    // that the HTML report copies into its data folder.
    const reportFiles = readFiles(reportDir);
    const files = [...reportFiles, ...readFiles(join(dir, "test-results"))];
    for (const [file, text] of files) assertNoSecrets(text, relative(dir, file));
    const attachments = files.filter(
      ([file]) => file.startsWith(join(reportDir, "data")) && file.endsWith(".md"),
    );
    assert.equal(attachments.length, 2, "The HTML report must have 2 error-context attachments");
    for (const [file, text] of attachments) assertRedacted(text, relative(dir, file));
    // The read-only file is in the report with its token redacted: as the
    // attachment's body, or as a copy of the file when the run could rewrite it.
    const reportText = [reportData, ...reportFiles.map(([, text]) => text)].join("\n");
    assert.match(reportText, /token: \[redacted\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});
