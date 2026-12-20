import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../hydrate-e2e-env-secrets.ts", import.meta.url));

const storeEnv = 'PUBLIC_STORE_DOMAIN="shop.example"\nPRIVATE_STOREFRONT_API_TOKEN=""\n';

function createRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "hydrate-e2e-env-secrets-"));
  const envsDir = join(root, "examples/hydrogen-classic/e2e/envs");
  mkdirSync(envsDir, { recursive: true });
  writeFileSync(join(envsDir, ".env.store"), storeEnv);
  writeFileSync(join(envsDir, ".env.customerAccount"), 'SHOP_ID="1"\n');
  return root;
}

function runScript(root: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "EJSON_PRIVATE_KEY",
    "HYDROGEN_E2E_ENVS_DIR",
    "HYDROGEN_E2E_SECRETS_FILE",
    "RUNNER_TEMP",
  ]) {
    delete env[key];
  }
  return spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, ...extraEnv },
  });
}

test("copies the env files and writes no secrets when the checkout has no secrets files", (t) => {
  const root = createRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const result = runScript(root);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Skipped examples\/shared\/secrets\.ejson/);
  assert.match(result.stderr, /Skipped examples\/hydrogen-classic\/secrets\.ejson/);
  const generatedDir = join(root, "examples/hydrogen-classic/.tmp");
  assert.equal(readFileSync(join(generatedDir, "e2e-envs/.env.store"), "utf8"), storeEnv);
  assert.equal(
    readFileSync(join(generatedDir, "e2e-envs/.env.customerAccount"), "utf8"),
    'SHOP_ID="1"\n',
  );
  assert.equal(existsSync(join(generatedDir, "e2e-secrets.json")), false);
});

test("keeps the file at HYDROGEN_E2E_SECRETS_FILE when the checkout has no secrets files", (t) => {
  const root = createRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const secretsFile = join(root, "examples/hydrogen-classic/.tmp/my-secrets.json");
  mkdirSync(join(root, "examples/hydrogen-classic/.tmp"), { recursive: true });
  writeFileSync(secretsFile, '{"loadtest_header":"mine"}\n');

  const result = runScript(root, { HYDROGEN_E2E_SECRETS_FILE: ".tmp/my-secrets.json" });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(secretsFile, "utf8"), '{"loadtest_header":"mine"}\n');
});
