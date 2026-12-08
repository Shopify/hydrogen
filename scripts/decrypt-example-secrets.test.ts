import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { parseEnv } from "node:util";

import { shop, storefrontConfig } from "../examples/shared/config.ts";
import { writeExampleEnvFiles } from "./decrypt-example-secrets.ts";

function createRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "example-secrets-"));
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  return root;
}

test("writes public values only when the checkout has no secrets file", (t) => {
  const root = createRoot({
    ".gitignore": ".env\n",
    "examples/demo/package.json": JSON.stringify({ scripts: { dev: "vite" } }),
    "examples/demo/.env.example": 'SESSION_SECRET="local"\nPRIVATE_STOREFRONT_API_TOKEN=""\n',
    "templates/react-router/.env.example": 'PUBLIC_STORE_DOMAIN=""\n',
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const result = writeExampleEnvFiles(root);

  assert.equal(result.decrypted, false);
  assert.deepEqual(result.paths, [
    join(root, "examples/demo/.env"),
    join(root, "templates/react-router/.env"),
  ]);
  assert.equal(
    readFileSync(join(root, "examples/demo/.env"), "utf8"),
    '# BEGIN generated example env\nSESSION_SECRET="local"\nPRIVATE_STOREFRONT_API_TOKEN=""\n# END generated example env\n',
  );
  assert.equal(
    readFileSync(join(root, "templates/react-router/.env"), "utf8"),
    `# BEGIN generated example env\nPUBLIC_STORE_DOMAIN="${storefrontConfig.storeDomain}"\n\nPUBLIC_STOREFRONT_ID="${shop.storefrontId}"\n# END generated example env\n`,
  );
});

test("keeps the private token that a .env already has when the checkout has no secrets file", (t) => {
  const root = createRoot({
    ".gitignore": ".env\n",
    "examples/demo/package.json": JSON.stringify({ scripts: { dev: "vite" } }),
    "examples/demo/.env.example": 'SESSION_SECRET="local"\nPRIVATE_STOREFRONT_API_TOKEN=""\n',
    "examples/demo/.env": 'PRIVATE_STOREFRONT_API_TOKEN="hand-set"\n',
    "templates/react-router/.env.example": 'PUBLIC_STORE_DOMAIN=""\n',
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const expected =
    'PRIVATE_STOREFRONT_API_TOKEN="hand-set"\n\n# BEGIN generated example env\nSESSION_SECRET="local"\nPRIVATE_STOREFRONT_API_TOKEN="hand-set"\n# END generated example env\n';

  writeExampleEnvFiles(root);
  assert.equal(readFileSync(join(root, "examples/demo/.env"), "utf8"), expected);

  writeExampleEnvFiles(root);
  const contents = readFileSync(join(root, "examples/demo/.env"), "utf8");
  assert.equal(contents, expected);
  assert.equal(parseEnv(contents).PRIVATE_STOREFRONT_API_TOKEN, "hand-set");
});

test("writes no key that starts with _ from the decrypted secrets file", (t) => {
  const root = createRoot({
    ".gitignore": ".env\n",
    "examples/shared/secrets.ejson": "{}\n",
    "examples/demo/package.json": JSON.stringify({ scripts: { dev: "vite" } }),
    "examples/demo/.env.example": 'SESSION_SECRET="local"\nPRIVATE_STOREFRONT_API_TOKEN=""\n',
    "examples/bare/package.json": JSON.stringify({ scripts: { dev: "vite" } }),
    "templates/react-router/.env.example": 'PUBLIC_STORE_DOMAIN=""\n',
    "decrypted.json": JSON.stringify({
      _public_key: "v2:public",
      _ejson_v2_session_1dbe1fa4: "c2Vzc2lvbg==",
      _comment: "synthetic test document",
      [storefrontConfig.privateStorefrontTokenEnvKey]: "synthetic-token",
    }),
    "bin/ejson": '#!/bin/sh\ncat "$FAKE_EJSON_OUTPUT"\n',
  });
  chmodSync(join(root, "bin/ejson"), 0o755);
  const { PATH, FAKE_EJSON_OUTPUT } = process.env;
  process.env.PATH = `${join(root, "bin")}${delimiter}${PATH ?? ""}`;
  process.env.FAKE_EJSON_OUTPUT = join(root, "decrypted.json");
  t.after(() => {
    process.env.PATH = PATH;
    if (FAKE_EJSON_OUTPUT === undefined) delete process.env.FAKE_EJSON_OUTPUT;
    else process.env.FAKE_EJSON_OUTPUT = FAKE_EJSON_OUTPUT;
    rmSync(root, { recursive: true, force: true });
  });

  const result = writeExampleEnvFiles(root);

  assert.equal(result.decrypted, true);
  assert.equal(
    readFileSync(join(root, "examples/demo/.env"), "utf8"),
    '# BEGIN generated example env\nSESSION_SECRET="local"\nPRIVATE_STOREFRONT_API_TOKEN="synthetic-token"\n# END generated example env\n',
  );
  assert.equal(
    readFileSync(join(root, "examples/bare/.env"), "utf8"),
    '# BEGIN generated example secrets\nPRIVATE_STOREFRONT_API_TOKEN="synthetic-token"\n# END generated example secrets\n',
  );
  assert.equal(
    readFileSync(join(root, "templates/react-router/.env"), "utf8"),
    `# BEGIN generated example env\nPUBLIC_STORE_DOMAIN="${storefrontConfig.storeDomain}"\n\nPRIVATE_STOREFRONT_API_TOKEN="synthetic-token"\nPUBLIC_STOREFRONT_ID="${shop.storefrontId}"\n# END generated example env\n`,
  );
});
