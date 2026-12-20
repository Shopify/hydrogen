import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import packageJson from "../package.json" with { type: "json" };
import { assert } from "./core/test-utils";

const require = createRequire(import.meta.url);
const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const TS_PLUGIN_EXPORT_PATH = "./ts-plugin";
// pack + tar + spawn on a cold CI runner can exceed vitest's 5s default.
const TS_PLUGIN_PACK_TIMEOUT_MS = 30_000;
// Type-checking a consumer loads every published declaration, gql.tada's included.
const DEVELOPMENT_TYPES_TIMEOUT_MS = 30_000;
const STANDARD_EVENTS_SCRIPT_URL = "https://cdn.shopify.com/storefront/standard-events.js";
const URL_IMPORT = /\bimport\((?:\s|\/\*.*?\*\/|\/\/[^\n]*)*["'`]https?:[^)]*\)/gs;
const STANDARD_EVENTS_INSPECTOR_ID = "shopify-standard-events-inspector";
const COPY_GENERATED_GRAPHQL_ASSETS_SCRIPT_PATH = resolve(
  PACKAGE_ROOT,
  "scripts/copy-generated-graphql-assets.ts",
);

const GENERATED_GRAPHQL_EXPORTS = [
  "./customer-account-api-types",
  "./customer-account.schema.json",
  "./storefront-api-types",
  "./storefront.schema.json",
] as const;

const BROWSER_ENTRY_DECLARATIONS = [
  "dist/core/index.d.mts",
  "dist/react/index.d.mts",
  "dist/vue/index.d.mts",
] as const;

const FRAMEWORK_BROWSER_ENTRY_DECLARATIONS = [
  "dist/react/index.d.mts",
  "dist/vue/index.d.mts",
] as const;

const PUBLIC_ENTRY_DECLARATIONS = [
  ...BROWSER_ENTRY_DECLARATIONS,
  "dist/customer-account/index.d.mts",
] as const;

const NON_RUNTIME_EXPORTS = new Set([
  ...GENERATED_GRAPHQL_EXPORTS,
  "./package.json",
  "./skills/*",
  TS_PLUGIN_EXPORT_PATH,
  "./vite",
]);
const runtimeExports = Object.entries(packageJson.exports).filter(
  ([subpath]) => !NON_RUNTIME_EXPORTS.has(subpath),
);
const DEVELOPMENT_DIR = resolve(PACKAGE_ROOT, "dist/development") + sep;

describe("package metadata", () => {
  it("ships a CLI wrapper that exists before the package is built", () => {
    expect(packageJson.bin.hydrogen).toBe("./bin/hydrogen.mjs");
    expect(existsSync(resolve(PACKAGE_ROOT, packageJson.bin.hydrogen))).toBe(true);
  });

  it("exports package metadata", () => {
    expect(packageJson.exports["./package.json"]).toBe("./package.json");
  });

  it("ships development builds for every runtime export", () => {
    for (const [subpath, target] of runtimeExports) {
      if (typeof target === "string" || !("import" in target)) {
        throw new Error(`${subpath} has no conditional exports`);
      }

      for (const key of ["import", "default", "types"] as const) {
        const conditions = target[key];
        if (typeof conditions !== "object" || typeof conditions.development !== "string") {
          throw new Error(`${subpath} has no development ${key}`);
        }
        const file = resolve(PACKAGE_ROOT, conditions.development);
        expect(file.startsWith(DEVELOPMENT_DIR), `${subpath} ${key}: ${file}`).toBe(true);
        expect(statSync(file).isFile(), file).toBe(true);
      }
    }
  });

  it("resolves every ESM entry point for require-based resolvers", () => {
    const esmEntries = Object.entries(packageJson.exports).flatMap(([exportPath, target]) =>
      typeof target === "object" && "import" in target
        ? [
            {
              exportPath,
              importTargets:
                typeof target.import === "string" ? [target.import] : Object.values(target.import),
            },
          ]
        : [],
    );
    expect(esmEntries.map(({ exportPath }) => exportPath)).toContain("./react");

    for (const { exportPath, importTargets } of esmEntries) {
      expect(importTargets.map((target) => resolve(PACKAGE_ROOT, target))).toContain(
        require.resolve(`@shopify/hydrogen${exportPath.slice(1)}`),
      );
    }
  });

  it("resolves the same development entries for import and require", () => {
    const script = `
      import assert from "node:assert/strict";
      import { createRequire } from "node:module";
      import { fileURLToPath } from "node:url";
      const require = createRequire(import.meta.url);
      const [developmentDir, ...entries] = process.argv.slice(1);
      for (const entry of entries) {
        const file = fileURLToPath(import.meta.resolve(entry));
        assert.equal(require.resolve(entry), file, entry);
        assert.ok(file.startsWith(developmentDir), file);
      }
    `;
    const entries = runtimeExports.map(([subpath]) => packageJson.name + subpath.slice(1));
    execFileSync(
      process.execPath,
      [
        "--conditions=development",
        "--input-type=module",
        "-e",
        script,
        DEVELOPMENT_DIR,
        ...entries,
      ],
      { cwd: PACKAGE_ROOT, env: { ...process.env, NODE_OPTIONS: undefined } },
    );
  });

  it("shares cart buyer identity between development package exports", () => {
    execFileSync(
      process.execPath,
      [
        "--conditions=development",
        "--input-type=module",
        "-e",
        `import { createCartServerHandlers } from "@shopify/hydrogen";
import { createCustomerAccountServerHandlers, createCustomerSession } from "@shopify/hydrogen/customer-account";

const customerSession = createCustomerSession({ shopId: "123", customerAccountApiClientId: "client" });
const cartServerHandlers = createCartServerHandlers({ customerSession });
createCustomerAccountServerHandlers({ customerSession, cartServerHandlers });`,
      ],
      { cwd: PACKAGE_ROOT },
    );
  });

  it("exports copied generated GraphQL assets from dist", () => {
    execFileSync(process.execPath, [COPY_GENERATED_GRAPHQL_ASSETS_SCRIPT_PATH]);

    for (const exportPath of GENERATED_GRAPHQL_EXPORTS) {
      const exportTarget = packageJson.exports[exportPath];

      expect(exportTarget).toMatch(/^\.\/dist\//);
      expect(existsSync(resolve(PACKAGE_ROOT, exportTarget))).toBe(true);
    }
  });

  it("does not ship generated GraphQL assets from src", () => {
    const sourceEntries = packageJson.files.filter(
      (entry: string) => entry === "src" || entry.startsWith("src/"),
    );
    expect(sourceEntries).toEqual([]);
  });

  it("exports a loadable TypeScript plugin", () => {
    const exportTarget = packageJson.exports[TS_PLUGIN_EXPORT_PATH];
    expect(exportTarget).toEqual({
      types: "./dist/ts-plugin/index.d.cts",
      require: "./dist/ts-plugin/index.cjs",
      default: "./dist/ts-plugin/index.cjs",
    });
    expect(existsSync(resolve(PACKAGE_ROOT, exportTarget.types))).toBe(true);
    expect(existsSync(resolve(PACKAGE_ROOT, exportTarget.require))).toBe(true);

    execFileSync(
      process.execPath,
      [
        "-e",
        `const plugin = require("@shopify/hydrogen/ts-plugin");
const typescript = require("typescript/lib/tsserverlibrary");
if (typeof plugin !== "function" || typeof plugin({typescript}).create !== "function") throw new Error("Invalid TypeScript plugin export");`,
      ],
      { cwd: PACKAGE_ROOT },
    );
  });

  it(
    "is loadable by tsserver's plugin resolver from the packed tarball",
    () => {
      // tsserver resolves `compilerOptions.plugins` with TypeScript's legacy JS
      // resolver, which ignores package `exports`. Node's `require.resolve` would
      // pass even when editors cannot load the plugin, and workspace symlinks can
      // hide files missing from the published tarball.
      const tempDir = mkdtempSync(join(tmpdir(), "hydrogen-ts-plugin-"));
      const consumerNodeModules = join(tempDir, "node_modules");

      try {
        const packOutput = execFileSync("pnpm", ["pack", "--json", "--pack-destination", tempDir], {
          cwd: PACKAGE_ROOT,
          encoding: "utf8",
        });
        const packResult: unknown = JSON.parse(packOutput);
        const tarballPath =
          typeof packResult === "object" &&
          packResult !== null &&
          "filename" in packResult &&
          typeof packResult.filename === "string"
            ? packResult.filename
            : undefined;
        assert(tarballPath, "pnpm pack --json did not report a tarball filename");

        const installedPackageDir = join(consumerNodeModules, "@shopify/hydrogen");
        mkdirSync(installedPackageDir, { recursive: true });
        execFileSync("tar", [
          "-xzf",
          tarballPath,
          "--strip-components=1",
          "-C",
          installedPackageDir,
        ]);

        // `gql.tada` is a runtime dependency; a real install places it next to
        // the package. Symlink it in so the child never leans on the pnpm-provided
        // NODE_PATH that vitest inherits.
        const gqlTadaDir = dirname(require.resolve("gql.tada/package.json"));
        symlinkSync(gqlTadaDir, join(consumerNodeModules, "gql.tada"), "dir");

        execFileSync(
          process.execPath,
          [
            "-e",
            `const typescript = require("typescript/lib/tsserverlibrary");
const result = typescript.sys.require(process.argv[1], "@shopify/hydrogen/ts-plugin");
if (result.error) throw result.error;
if (typeof result.module !== "function" || typeof result.module({typescript}).create !== "function") throw new Error("Invalid TypeScript plugin export");`,
            consumerNodeModules,
          ],
          {
            // cwd only affects the inline script's own `require("typescript/...")`.
            cwd: PACKAGE_ROOT,
            env: { ...process.env, NODE_PATH: undefined },
          },
        );
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
    TS_PLUGIN_PACK_TIMEOUT_MS,
  );

  it("keeps @publicDocs on the declarations the docs harvester seeds from", () => {
    const scriptsTypes = readFileSync(
      resolve(PACKAGE_ROOT, "dist/core/shopify-scripts/types.d.mts"),
      "utf8",
    );

    expect(scriptsTypes).toMatch(/\* @publicDocs\s+\*\/\s+type ShopifyScriptsOptions = /);
  });

  it("centralizes Shopify globals in global types", () => {
    const declaration = readFileSync(resolve(PACKAGE_ROOT, "dist/globals.d.mts"), "utf8");

    expect("./globals" in packageJson.exports).toBe(false);
    expect(declaration).toContain("ShopifyStandardActions");
    expect(declaration).toContain("actions: ShopifyStandardActions;");
    expect(declaration).toContain("analytics?: StorefrontAnalytics;");
    expect(declaration).toContain("currency?: {");
    expect(declaration).toContain("active: string;");
    expect(declaration).toContain("customerPrivacy: {");
    expect(declaration).toContain("routes: {");
    expect(declaration).toContain("root: string;");
    expect(declaration).toMatch(/\/\*\* @private \*\/\s+apiProxyPrefix\?:/);
    expect(declaration).toMatch(/\/\*\* @private \*\/\s+match\?:/);
    expect(declaration).toMatch(/\/\*\* @private \*\/\s+resolve\?:/);
    expect(declaration).toMatch(
      /resolve\?: \(url: string\) => string;\s+(?:\/\*\*[\s\S]*?\*\/\s+)?navigate\?:/,
    );
    expect(declaration).not.toMatch(/@internal \*\/\s+navigate\?:/);
    expect(declaration).toMatch(/@publicDocs\s+\*\/\s+type ShopifyGlobal = \{/);
    expect(declaration).toContain("type ShopifyGlobal = {");
    expect(declaration).toContain("Shopify?: ShopifyGlobal;");
    expect(declaration).toContain("export { ShopifyGlobal };");
    expect(declaration).not.toContain("headless:");
    expect(declaration).not.toContain("interface Shopify");
    expect(declaration).not.toContain("__DEV__");
    expect(declaration).not.toContain("__HYDROGEN_VERSION__");
    expect(declaration).not.toContain("type ShopifyCustomerPrivacyApi");
    expect(declaration).not.toContain("type ShopifyHeadlessGlobal");
    expect(declaration).not.toContain("type ShopifyRoutesGlobal");
  });

  it("does not duplicate Shopify globals in standard actions types", () => {
    const declaration = readFileSync(
      resolve(PACKAGE_ROOT, "dist/vendor/standard-actions.d.mts"),
      "utf8",
    );

    expect(declaration).not.toContain("interface Shopify");
  });

  it("exports ShopifyGlobal from public browser entry types", () => {
    for (const declarationPath of BROWSER_ENTRY_DECLARATIONS) {
      const declaration = readFileSync(resolve(PACKAGE_ROOT, declarationPath), "utf8");

      expect(declaration).toContain('from "../globals.mjs"');
      expect(declaration).toContain("type ShopifyGlobal");
      expect(declaration).not.toMatch(/\btype Shopify\s*=/);
      expect(declaration).not.toContain("type ShopifyCustomerPrivacyApi");
      expect(declaration).not.toContain("type ShopifyHeadlessGlobal");
      expect(declaration).not.toContain("type ShopifyRoutesGlobal");
    }
  });

  it("exports Shopify script helpers from public browser entry types", () => {
    const coreDeclaration = readFileSync(resolve(PACKAGE_ROOT, "dist/core/index.d.mts"), "utf8");

    expect(coreDeclaration).toContain("./shopify-scripts/");
    expect(coreDeclaration).toContain("getShopifyScriptTags");
    expect(coreDeclaration).toContain("initializeShopifyScripts");
    expect(coreDeclaration).toContain("renderShopifyScriptTags");
    expect(coreDeclaration).not.toContain("loadShopifyWebMcpTools");
    expect(coreDeclaration).not.toContain("setShopifyRouting");

    for (const declarationPath of FRAMEWORK_BROWSER_ENTRY_DECLARATIONS) {
      const declaration = readFileSync(resolve(PACKAGE_ROOT, declarationPath), "utf8");

      expect(declaration).toContain("shopify-scripts.mjs");
      expect(declaration).toContain("ShopifyScripts");
    }
  });

  it("does not expose internal build constants in public entry types", () => {
    for (const declarationPath of PUBLIC_ENTRY_DECLARATIONS) {
      const declaration = readFileSync(resolve(PACKAGE_ROOT, declarationPath), "utf8");

      expect(declaration).not.toContain("__DEV__");
      expect(declaration).not.toContain("__HYDROGEN_VERSION__");
    }
  });

  it("selects shared CSP defaults through the development package condition", () => {
    const script = `
      import { createContentSecurityPolicy, getShopifyCspDirectives } from "@shopify/hydrogen";
      process.stdout.write(JSON.stringify({
        header: createContentSecurityPolicy({ nonce: false }).header,
        extendedHeader: createContentSecurityPolicy({
          nonce: false,
          directives: { connectSrc: ["https://analytics.example"] },
        }).header,
        defaults: getShopifyCspDirectives(),
      }));
    `;
    const readPolicy = (
      conditions: string[],
      nodeEnv: string,
    ): {
      header: string;
      extendedHeader: string;
      defaults: { connectSrc: string[]; scriptSrc: string[]; styleSrc: string[] };
    } =>
      JSON.parse(
        execFileSync(process.execPath, [...conditions, "--input-type=module", "-e", script], {
          cwd: PACKAGE_ROOT,
          encoding: "utf8",
          env: { ...process.env, NODE_ENV: nodeEnv, NODE_OPTIONS: undefined },
        }),
      );

    // The package condition, not NODE_ENV, selects the compiled CSP behavior.
    const production = readPolicy([], "development");
    const development = readPolicy(["--conditions=development"], "production");
    for (const host of ["localhost", "127.0.0.1", "tryhydrogen.dev"]) {
      expect(production.header).not.toContain(host);
      expect(development.header).toContain(host);
      expect(production.extendedHeader).not.toContain(host);
      expect(development.extendedHeader).toContain(host);
      expect(production.defaults.connectSrc.some((source) => source.includes(host))).toBe(false);
      expect(development.defaults.connectSrc.some((source) => source.includes(host))).toBe(true);
    }
    expect(production.extendedHeader).toContain("https://analytics.example");
    expect(development.extendedHeader).toContain("https://analytics.example");
    expect(development.header).toContain("wss://*.tryhydrogen.dev:*");
    expect(development.defaults.scriptSrc).toEqual(production.defaults.scriptSrc);
    expect(development.defaults.styleSrc).toEqual(production.defaults.styleSrc);
    const scriptSrc = development.header
      .split(";")
      .find((part) => part.trim().startsWith("script-src "));
    assert(scriptSrc, "expected the development script-src directive");
    expect(scriptSrc).not.toMatch(/unsafe-inline|unsafe-eval/);
  });

  it(
    "types the development condition's entries, including the GraphiQL route option",
    () => {
      const consumerPath = resolve(PACKAGE_ROOT, "development-types-consumer.ts");
      const consumer = `
        import { createCartServerHandlers, handleShopifyRoutes } from "@shopify/hydrogen";
        import {
          createCustomerAccountServerHandlers,
          createCustomerSession,
        } from "@shopify/hydrogen/customer-account";
        import { ShopifyScripts as ReactShopifyScripts } from "@shopify/hydrogen/react";
        import { ShopifyScripts as VueShopifyScripts } from "@shopify/hydrogen/vue";
        export type Entries = [typeof ReactShopifyScripts, typeof VueShopifyScripts];
        const customerSession = createCustomerSession({
          shopId: "123",
          customerAccountApiClientId: "client",
        });
        const cartServerHandlers = createCartServerHandlers({ customerSession });
        export const accountHandlers = createCustomerAccountServerHandlers({
          customerSession,
          cartServerHandlers,
        });
        type RouteOptions = Parameters<typeof handleShopifyRoutes>[0];
        export const hasGraphiqlOption: "graphiql" extends keyof RouteOptions ? true : false = true;
      `;
      const typeErrors = (customConditions: string[]) => {
        const options: ts.CompilerOptions = {
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          target: ts.ScriptTarget.ES2024,
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          jsx: ts.JsxEmit.ReactJSX,
          customConditions,
        };
        const host = ts.createCompilerHost(options);
        const { fileExists, readFile, getSourceFile } = host;
        host.fileExists = (file) => file === consumerPath || fileExists(file);
        host.readFile = (file) => (file === consumerPath ? consumer : readFile(file));
        host.getSourceFile = (file, languageVersion, ...rest) =>
          file === consumerPath
            ? ts.createSourceFile(file, consumer, languageVersion)
            : getSourceFile(file, languageVersion, ...rest);
        const program = ts.createProgram([consumerPath], options, host);
        return ts
          .getPreEmitDiagnostics(program)
          .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      };

      expect(typeErrors(["development"])).toEqual([]);
      expect(typeErrors([])).toEqual([`Type 'true' is not assignable to type 'false'.`]);
    },
    DEVELOPMENT_TYPES_TIMEOUT_MS,
  );

  it.each([
    { build: "default", conditions: [] },
    { build: "development", conditions: ["--conditions=development"] },
  ])(
    "sends the account widget's marketing consent query to the unstable API with a client from the $build build",
    ({ conditions }) => {
      const script = `
        import { createShopifyRequestContext, createStorefrontClient } from "@shopify/hydrogen";
        import { queryAccountWidgetShop } from "./dist/customer-account/widget-data.mjs";

        const urls = [];
        const shop = { id: "gid://shopify/Shop/1", socialLoginProviders: [], customerAccountTranslations: [] };
        const fetch = async (url) => {
          urls.push(String(url));
          return new Response(JSON.stringify({ data: { shop } }), {
            headers: { "content-type": "application/json" },
          });
        };
        const requestContext = createShopifyRequestContext({
          request: new Request("https://example.com/"),
          i18n: { defaultLocale: { country: "US", language: "EN" } },
          buyerIp: "127.0.0.1",
        });
        const storefrontClient = createStorefrontClient({
          type: "private",
          requestContext,
          config: { storeDomain: "test-store.myshopify.com", privateStorefrontToken: "token", fetch },
        });
        await queryAccountWidgetShop(storefrontClient, new AbortController().signal);
        process.stdout.write(JSON.stringify(urls));
      `;
      const urls: string[] = JSON.parse(
        execFileSync(process.execPath, [...conditions, "--input-type=module", "-e", script], {
          cwd: PACKAGE_ROOT,
          encoding: "utf8",
          env: { ...process.env, NODE_OPTIONS: undefined },
        }),
      );

      expect(urls.filter((url) => url.includes("/api/unstable/"))).toHaveLength(1);
    },
  );

  it("only includes the standard events inspector in the development build", () => {
    const productionShopifyScripts = readFileSync(
      resolve(PACKAGE_ROOT, "dist/core/shopify-scripts/index.mjs"),
      "utf8",
    );
    const developmentShopifyScripts = readFileSync(
      resolve(PACKAGE_ROOT, "dist/development/core/shopify-scripts/index.mjs"),
      "utf8",
    );

    expect(productionShopifyScripts).not.toContain(STANDARD_EVENTS_INSPECTOR_ID);
    expect(developmentShopifyScripts).toContain(STANDARD_EVENTS_INSPECTOR_ID);
  });

  it("shares cart buyer identity sync between development package exports", () => {
    execFileSync(
      process.execPath,
      [
        "--conditions=development",
        "--input-type=module",
        "-e",
        `import { createCartServerHandlers } from "@shopify/hydrogen";
import { createCustomerAccountServerHandlers, createCustomerSession } from "@shopify/hydrogen/customer-account";

const customerSession = createCustomerSession({ shopId: "123", customerAccountApiClientId: "client" });
const cartServerHandlers = createCartServerHandlers({ customerSession });
createCustomerAccountServerHandlers({ customerSession, cartServerHandlers });`,
      ],
      { cwd: PACKAGE_ROOT, env: { ...process.env, NODE_OPTIONS: undefined } },
    );
  });

  it("only includes the locale checks in the development build", () => {
    // One unguarded call to a check is enough for the production build to emit their module.
    const localeCheckModules = readdirSync(resolve(PACKAGE_ROOT, "dist"), {
      encoding: "utf8",
      recursive: true,
    }).filter((file) => file.endsWith("locale-checks.mjs"));

    expect(localeCheckModules).toEqual([
      join("development", "core", "shopify-scripts", "locale-checks.mjs"),
    ]);
  });

  it("only ships the development entry's JavaScript in the development build", () => {
    // The production build types the development entry but must not emit its code.
    const developmentOnlyModules = readdirSync(resolve(PACKAGE_ROOT, "dist"), {
      encoding: "utf8",
      recursive: true,
    }).filter((file) =>
      /(?:^|[/\\])(?:development|graphiql|[^/\\]+\.development)\.mjs$/.test(file),
    );

    expect(developmentOnlyModules.toSorted()).toEqual([
      join("development", "core", "development.mjs"),
      join("development", "core", "request-routing", "handle-shopify-routes.development.mjs"),
      join("development", "core", "request-routing", "interceptors", "graphiql.mjs"),
    ]);
  });

  it("tells consumer bundlers to leave URL imports to the browser", () => {
    const distDirectory = resolve(PACKAGE_ROOT, "dist");
    const urlImports = readdirSync(distDirectory, { encoding: "utf8", recursive: true })
      .filter((file) => file.endsWith(".mjs"))
      .flatMap(
        (file) => readFileSync(resolve(distDirectory, file), "utf8").match(URL_IMPORT) ?? [],
      );

    expect(urlImports).toEqual(
      expect.arrayContaining([expect.stringContaining(STANDARD_EVENTS_SCRIPT_URL)]),
    );
    for (const urlImport of urlImports) {
      expect(urlImport).toContain("/* webpackIgnore: true */");
    }
  });
});
