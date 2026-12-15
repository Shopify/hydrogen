import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve, toNamespacedPath, win32 } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { checkGraphQL, getSchemaDirectory } from "./gql";

const TSCONFIG_PATH_ARGUMENT_INDEX = 3;
const tempDirectories: string[] = [];

function createTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "hydrogen-gql-test-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("checkGraphQL", () => {
  it("runs gql.tada check with Hydrogen schemas and cleans up its temporary config", async () => {
    const cwd = createTempDirectory();
    const packageRoot = createTempDirectory();
    const tsconfigPath = join(cwd, "tsconfig.json");
    const gqlTadaCliPath = join(packageRoot, "node_modules/gql.tada/bin/cli.js");
    let didRunCommand = false;
    let temporaryTsconfigPath = "";

    writeFileSync(tsconfigPath, JSON.stringify({ compilerOptions: { strict: true } }));
    mkdirSync(join(packageRoot, "dist"));

    await checkGraphQL({
      args: ["--fail-on-warn", "--level", "warn"],
      cwd,
      gqlTadaCliPath,
      packageRoot,
      runCommand: async (command, args, options) => {
        didRunCommand = true;
        temporaryTsconfigPath = args[TSCONFIG_PATH_ARGUMENT_INDEX];
        expect(command).toBe(process.execPath);
        expect(options).toEqual({ cwd });
        expect(args).toEqual([
          gqlTadaCliPath,
          "check",
          "--tsconfig",
          temporaryTsconfigPath,
          "--level",
          "warn",
          "--fail-on-warn",
        ]);
        expect(JSON.parse(readFileSync(temporaryTsconfigPath, "utf8"))).toEqual({
          extends: tsconfigPath,
          compilerOptions: {
            plugins: [
              {
                name: "gql.tada/ts-plugin",
                schemas: [
                  {
                    name: "storefront",
                    schema: toNamespacedPath(join(packageRoot, "dist", "storefront.schema.json")),
                    tadaOutputLocation: "storefront-graphql-env.d.ts",
                  },
                  {
                    name: "customer-account",
                    schema: toNamespacedPath(
                      join(packageRoot, "dist", "customer-account.schema.json"),
                    ),
                    tadaOutputLocation: "customer-account-graphql-env.d.ts",
                  },
                ],
                trackFieldUsage: false,
              },
            ],
          },
        });
      },
    });

    expect(didRunCommand).toBe(true);
    expect(existsSync(temporaryTsconfigPath)).toBe(false);
  });

  it("accepts a custom tsconfig path", async () => {
    const cwd = createTempDirectory();
    const packageRoot = createTempDirectory();
    const configuredTsconfigPath = join(cwd, "config/tsconfig.app.json");
    const gqlTadaCliPath = join(packageRoot, "gql-tada.js");
    let didRunCommand = false;
    mkdirSync(join(cwd, "config"));
    mkdirSync(join(packageRoot, "dist"));
    writeFileSync(configuredTsconfigPath, "{}");

    await checkGraphQL({
      args: ["--tsconfig", "config/tsconfig.app.json"],
      cwd,
      gqlTadaCliPath,
      packageRoot,
      runCommand: async (_command, args) => {
        didRunCommand = true;
        const shadowConfig = JSON.parse(readFileSync(args[TSCONFIG_PATH_ARGUMENT_INDEX], "utf8"));
        expect(shadowConfig.extends).toBe(configuredTsconfigPath);

        // gql.tada fetches a schema that parses as a URL, and resolves any other schema from the
        // folder of the temporary tsconfig, which here is not `cwd`.
        const [storefront] = shadowConfig.compilerOptions.plugins[0].schemas;
        expect(URL.canParse(storefront.schema)).toBe(false);
        expect(resolve(dirname(args[TSCONFIG_PATH_ARGUMENT_INDEX]), storefront.schema)).toBe(
          toNamespacedPath(join(packageRoot, "dist", "storefront.schema.json")),
        );
      },
    });

    expect(didRunCommand).toBe(true);
  });

  it("rejects unknown diagnostic levels", async () => {
    await expect(checkGraphQL({ args: ["--level", "verbose"] })).rejects.toThrow(
      "Invalid diagnostic level: verbose",
    );
  });
});

function isUrl(value: string): boolean {
  return URL.canParse(value);
}

describe("getSchemaDirectory (Windows paths)", () => {
  it("documents why absolute Windows paths are a problem", () => {
    expect(isUrl("C:\\pkg\\dist\\storefront.schema.json")).toBe(true);
  });

  it("returns a namespaced path that gql.tada will not treat as a URL", () => {
    const result = getSchemaDirectory("C:\\proj\\node_modules\\@shopify\\hydrogen", win32);

    expect(result).toBe("\\\\?\\C:\\proj\\node_modules\\@shopify\\hydrogen\\dist");
    expect(isUrl(win32.join(result, "storefront.schema.json"))).toBe(false);
  });

  it("resolves to the same file from a project on another drive", () => {
    const schema = win32.join(getSchemaDirectory("C:\\pkg", win32), "storefront.schema.json");

    // gql.tada resolves the schema from the folder of the temporary tsconfig.
    expect(win32.resolve("D:\\proj\\app", schema)).toBe(
      "\\\\?\\C:\\pkg\\dist\\storefront.schema.json",
    );
  });

  it("returns a namespaced UNC path that gql.tada will not treat as a URL", () => {
    const result = getSchemaDirectory("\\\\server\\share\\pkg", win32);

    expect(result).toBe("\\\\?\\UNC\\server\\share\\pkg\\dist");
    expect(isUrl(win32.join(result, "storefront.schema.json"))).toBe(false);
  });

  it("does not change a POSIX path", () => {
    expect(getSchemaDirectory("/pkg", posix)).toBe("/pkg/dist");
  });
});
