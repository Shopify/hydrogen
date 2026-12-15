import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
const header = 'x-test-Redact-Header';
const token = 'redact.test+token';

// Exercise the real reporter order without starting a storefront.
const config = `
import base from '../playwright.config';
export default {
  ...base,
  // On GitHub Actions the PR diff includes this test's dummy secrets.
  captureGitInfo: {diff: false},
  retries: 0,
  workers: 1,
  outputDir: __dirname + '/results',
  reporter: base.reporter.map(([name, options]) =>
    name === 'html' ? [name, {open: 'never', outputFolder: __dirname + '/report'}] : [name, options],
  ),
  projects: [{name: 'redact', testDir: __dirname}],
};
`;

const spec = `
import {createServer} from 'node:http';
import {expect, test} from '@playwright/test';

const headers = {'oxygen-auth-bypass-token': process.env.OXYGEN_AUTH_BYPASS_TOKEN};
const server = createServer((req, res) => {
  if (req.url === '/slow') return;
  res.writeHead(500).end();
});
let origin;
test.beforeAll(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});
test.afterAll(() => {
  server.closeAllConnections();
  server.close();
});
// Playwright 1.58 only writes error-context.md when it has a page snapshot.
test.beforeEach(async ({page}, testInfo) => {
  await page.setContent('<h1>' + testInfo.title + '</h1>');
});
test('request timeout', async ({request}) => {
  await request.get(origin + '/slow', {headers, timeout: 500});
});
test('failed response assertion', async ({request}) => {
  await expect(await request.get(origin + '/fail', {headers})).toBeOK();
});
`;

function readReport(dir) {
  // Playwright embeds a ZIP of JSON files, not the raw error text.
  const html = readFileSync(join(dir, 'report/index.html'), 'utf8');
  const match = html.match(/data:application\/zip;base64,([A-Za-z0-9+/=]+)/);
  assert.ok(match, 'Missing embedded Playwright report');
  const archive = join(dir, 'report.zip');
  writeFileSync(archive, Buffer.from(match[1], 'base64'));
  return execFileSync('unzip', ['-p', archive], {encoding: 'utf8'});
}

function assertNoSecrets(name, text) {
  for (const secret of [header, token]) {
    assert.ok(
      !text.toLowerCase().includes(secret.toLowerCase()),
      `${name} exposed ${secret}`,
    );
  }
}

test('Playwright redacts header secrets in the terminal and HTML report', () => {
  const dir = mkdtempSync(join(root, '.redact-test-'));
  try {
    // Stub the EJSON executable so the real config only sees dummy secrets.
    writeFileSync(
      join(dir, 'ejson'),
      `#!/bin/sh\necho '{"e2e-testing":{"loadtest_header":"${header}"}}'\n`,
      {mode: 0o700},
    );
    writeFileSync(join(dir, 'playwright.config.ts'), config);
    writeFileSync(join(dir, 'redact.spec.ts'), spec);
    const result = spawnSync(process.execPath, [cli, 'test'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        CI: '1',
        FORCE_COLOR: '0',
        EJSON_PRIVATE_KEY: '',
        OXYGEN_AUTH_BYPASS_TOKEN: token,
      },
      timeout: 60_000,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(output, /2 failed/);
    for (const [name, text] of [
      ['terminal', output],
      ['HTML', readReport(dir)],
    ]) {
      assert.match(text, /Call log/);
      assertNoSecrets(name, text);
      assert.match(text, /\[redacted\]: true/i);
      assert.match(text, /oxygen-auth-bypass-token: \[redacted\]/i);
    }

    // The embedded report only references these files by path.
    for (const folder of ['results', 'report/data']) {
      const path = join(dir, folder);
      const files = readdirSync(path, {recursive: true}).filter((file) =>
        file.endsWith('.md'),
      );
      assert.ok(files.length, `Missing Markdown attachments in ${folder}`);
      for (const file of files) {
        assertNoSecrets(
          `${folder}/${file}`,
          readFileSync(join(path, file), 'utf8'),
        );
      }
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
