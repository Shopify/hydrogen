import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { keyFileName } from "./setup-example-secrets-key.ts";

const V2_PUBLIC_KEY_BYTES = 1665;

// public_key and key_id from Shopify/ejson v1.7.0 testdata/v2_vectors.json, a synthetic key.
const EJSON_V2_VECTOR_PUBLIC_KEY =
  "v2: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";

test("names a v1 key file after the public key", () => {
  const publicKey = "0123456789abcdef".repeat(4);

  assert.equal(keyFileName(publicKey), publicKey);
});

test("names a v2 key file as ejson does", () => {
  assert.equal(
    keyFileName(EJSON_V2_VECTOR_PUBLIC_KEY),
    "ejv2-ade5b85233761fe864ce834dd944a40803d36ecf386409675c77985a9fd777aa66ac3b7d3302d6398035a12c0eb2560a",
  );
});

test("refuses a value that is not a v1 or v2 public key", () => {
  const cases = [
    "",
    "0123456789abcdef".repeat(4).slice(1),
    `v2:${Buffer.alloc(V2_PUBLIC_KEY_BYTES - 1, 7).toString("base64")}`,
    `v2:${Buffer.alloc(V2_PUBLIC_KEY_BYTES, 7).toString("base64")}\n`,
    `v3:${Buffer.alloc(V2_PUBLIC_KEY_BYTES, 7).toString("base64")}`,
  ];

  for (const publicKey of cases) {
    assert.throws(() => keyFileName(publicKey), /Not an EJSON v1 or v2 public key/, publicKey);
  }
});

test("says what to do when the checkout has no secrets file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "setup-example-secrets-key-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const script = join(root, "scripts/setup-example-secrets-key.ts");
  copyFileSync(fileURLToPath(new URL("./setup-example-secrets-key.ts", import.meta.url)), script);
  const keyDir = join(root, "keys");

  const result = spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, EJSON_KEYDIR: keyDir },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /^This checkout has no examples\/shared\/secrets\.ejson/);
  assert.match(result.stderr, /Set HYDROGEN_E2E_SECRETS_FILE/);
  assert.equal(existsSync(keyDir), false);
});
