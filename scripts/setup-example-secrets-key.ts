#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const secretsPath = resolve(root, "examples/shared/secrets.ejson");

// EJSON v1 public keys are 32 bytes in hex. EJSON v2 (post-quantum hybrid) public keys are
// "v2:" and the base64 of a 1,665-byte MLKEM1024-P384 key. Both private keys are 32 bytes in hex.
const V1_PUBLIC_KEY = /^[a-f0-9]{64}$/i;
const V2_PUBLIC_KEY_PREFIX = "v2:";
const V2_PUBLIC_KEY_BYTES = 1665;
const PRIVATE_KEY = /^[a-f0-9]{64}$/i;

/**
 * The name of the file that holds the private key in ejson's keydir: the public key itself for a
 * v1 key, and "ejv2-" with the hex SHA-384 of the public key's bytes for a v2 key.
 */
export function keyFileName(publicKey: string): string {
  if (V1_PUBLIC_KEY.test(publicKey)) return publicKey;

  const bytes = decodeV2PublicKey(publicKey);
  if (bytes) return `ejv2-${createHash("sha384").update(bytes).digest("hex")}`;

  throw new Error(`Not an EJSON v1 or v2 public key: ${publicKey.slice(0, 16)}…`);
}

function decodeV2PublicKey(publicKey: string): Buffer | undefined {
  if (!publicKey.startsWith(V2_PUBLIC_KEY_PREFIX)) return undefined;

  const encoded = publicKey.slice(V2_PUBLIC_KEY_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;

  const bytes = Buffer.from(encoded, "base64");
  return bytes.length === V2_PUBLIC_KEY_BYTES ? bytes : undefined;
}

function runCli(): void {
  if (!existsSync(secretsPath)) {
    process.stderr.write(
      "This checkout has no examples/shared/secrets.ejson, so it has no EJSON key to set up.\n" +
        "A clone of the public repository has no secrets.ejson files. Instead:\n" +
        "  Run pnpm run examples:secrets:decrypt to write the examples' env files with public values.\n" +
        "  Set HYDROGEN_E2E_SECRETS_FILE to a JSON file of the E2E test secrets.\n",
    );
    process.exit(1);
  }

  const keyDir = process.env.EJSON_KEYDIR || "/opt/ejson/keys";

  try {
    const keyPath = resolve(keyDir, keyFileName(getPublicKey()));
    const privateKey = getPrivateKey();

    mkdirSync(keyDir, { recursive: true });
    writeFileSync(keyPath, `${privateKey}\n`, { mode: 0o600 });
    chmodSync(keyPath, 0o600);

    execFileSync("ejson", ["decrypt", secretsPath], {
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
    });

    process.stderr.write(`Saved the EJSON private key at ${keyPath}\n`);
    process.stderr.write("Verified examples/shared/secrets.ejson can decrypt.\n");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Failed to configure example secrets key: ${message}\n\n`);
    process.stderr.write(
      "Copy the EJSON private key to your clipboard, then run:\n" +
        "  pnpm run examples:secrets:setup\n\n" +
        "If /opt/ejson/keys is not writable, either create it first or set EJSON_KEYDIR.\n" +
        "A secrets file with an EJSON v2 public key needs ejson 1.7.0 or later.\n",
    );
    process.exit(1);
  }
}

function getPublicKey(): string {
  const secrets = JSON.parse(readFileSync(secretsPath, "utf8")) as {
    _public_key?: unknown;
  };
  if (typeof secrets._public_key === "string") return secrets._public_key;

  throw new Error(`Could not read _public_key from ${secretsPath}`);
}

function getPrivateKey(): string {
  const privateKey = process.env.EJSON_PRIVATE_KEY?.trim() || readClipboard().trim();
  if (PRIVATE_KEY.test(privateKey)) return privateKey;

  throw new Error("Clipboard or EJSON_PRIVATE_KEY does not contain a valid EJSON private key");
}

function readClipboard(): string {
  return execFileSync("pbpaste", { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function isDirectInvocation(): boolean {
  const entrypoint = process.argv[1];
  // import.meta.url has symlinks resolved, and argv[1] doesn't.
  return Boolean(entrypoint && import.meta.url === pathToFileURL(realpathSync(entrypoint)).href);
}

if (isDirectInvocation()) runCli();
