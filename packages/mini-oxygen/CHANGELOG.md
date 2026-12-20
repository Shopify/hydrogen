# @shopify/mini-oxygen

## 4.5.0

### Minor Changes

- Expose `compatibilityDate` directly on `OxygenPluginOptions` in `@shopify/mini-oxygen/vite` with calendar-date validation, and check `environments.ssr.build.outDir` before falling back to `dist/server` during `vite preview`.

### Patch Changes

- Cancel pending file-watcher reload timers when disposing the Node MiniOxygen runtime so file changes cannot trigger reloads after `dispose()`.
- Forward the incoming `Sec-Fetch-Mode` request header through Miniflare instead of letting every dispatched request arrive as `cors`. In `vite dev`, `vite preview`, and `createMiniOxygen`, omit `Sec-Fetch-Mode` when the caller does not send it (`@shopify/mini-oxygen/node` still delivers `cors` when the header is absent). Workers running in MiniOxygen now see the browser's `Sec-Fetch-Mode` header, so Shopify discount links (`/discount/{code}`) apply codes and redirect in local `vite dev` and `vite preview`.
- Security fix: MiniOxygen no longer opens the `workerd` inspector socket when `debug` is `false` (the default in the dev and preview servers). Previously, MiniOxygen started the inspector on every run to read worker logs, leaving the local inspector port open even when debugging was off.
  
  When `debug` is `false`, terminal logs come from `workerd` structured stdout logs and a tail handler instead of the inspector. Standard `console.log`, `console.info`, `console.debug`, `console.warn`, and `console.error` calls and uncaught worker exceptions still print in the terminal with source-mapped stack traces.
  
  Pass `debug: true` when you need features that depend on the inspector:
  
  - Attaching a debugger (Chrome DevTools or VS Code) to the worker.
  - `console.table`, `console.dir`, `console.trace`, and `console.assert` output in the terminal (`workerd` structured logs do not emit these).
  - Inspector-formatted objects, Maps, Sets, and source-mapped `Error.cause` stacks logged through `console.error`.

## 4.4.0

### Minor Changes

- 6127d88: The Oxygen Vite plugin now uses the newest compatibility date its bundled Workers runtime supports, in both local development and the `oxygen.json` written for deployments, so local development and production run the same Workers behaviour.
  
  Previously the date came from your installed Hydrogen version, for example `2026-10-01` for Hydrogen 2026.10. The date now changes when you update `@shopify/mini-oxygen`, not when you update Hydrogen. This release uses `2026-07-30`.
  
  If you're on Hydrogen 2026.10 and don't set `compatibilityDate`, your production date moves back from `2026-10-01` to `2026-07-30`. To keep a specific date, set `compatibilityDate` explicitly. It still takes precedence in `oxygen.json`. Local development runs it too, or warns and runs the runtime's date if the runtime doesn't support it yet.

### Patch Changes

- d02b355: Update `body-parser` to 1.20.9 to pick up security fixes for [GHSA-v422-hmwv-36x6](https://github.com/expressjs/body-parser/security/advisories/GHSA-v422-hmwv-36x6) and [GHSA-27r3-jxmh-p828](https://github.com/expressjs/body-parser/security/advisories/GHSA-27r3-jxmh-p828).
- 69a2191: Bump `undici` to 7.30.2 to pick up the upstream security fixes released in that version.

## 4.3.0

### Minor Changes

- babb77e: Upgrade Miniflare from v3 to v4, so local development runs on a 2026 Workers runtime instead of one from March 2025.
  
  Before, MiniOxygen quietly ran every worker with the March 2025 compatibility date, whatever date you set or Hydrogen inferred. It now runs the date you ask for. If the bundled runtime doesn't support that date yet, MiniOxygen runs the newest date it does support and prints a warning. The `compatibility_date` written to `oxygen.json` for deployments is unchanged. You can remove any `compatibilityDate` override that was only there to make local development start.
  
  If the Workers runtime fails to start, MiniOxygen now shows the runtime's own error message instead of a generic one. In `vite dev`, a failed start fails that request and the next request retries, instead of stopping the dev server.
  
  MiniOxygen re-exports `Request`, `Response`, and `fetch` from Miniflare. Those are now undici 7 classes instead of undici 5.

### Patch Changes

- 35db41b: Add the `traceparent` header to local requests, matching the trace context Oxygen sets in production.
- b695c43: Bump `undici` from 7.24.0 to 7.30.1 to pick up upstream security fixes.
- 783b18a: The `oxygen()` Vite plugin now writes `oxygen.json` in builds that use the Vite Environment API, such as React Router 8 or React Router 7 with `future.v8_viteEnvironmentApi`. Before, it skipped the file in those builds, so Oxygen ran the worker on its fallback compatibility date, `2022-10-31`. That date has no `Headers.getSetCookie()`, so Hydrogen's Storefront API client failed every request.

## 4.2.3

### Patch Changes

- Keep the `https:` scheme in the request URL your worker receives when the Vite dev server runs over HTTPS. Previously MiniOxygen always passed an `http:` URL, so code that relies on `new URL(request.url).origin`, such as Customer Account OAuth, saw the wrong origin during local HTTPS development. ([#4059](https://github.com/Shopify/hydrogen/pull/4059)) by [@fredericoo](https://github.com/fredericoo)

## 4.2.2

### Patch Changes

- Support HTTP/2 requests in MiniOxygen's Vite request conversion. ([#3939](https://github.com/Shopify/hydrogen/pull/3939)) by [@fredericoo](https://github.com/fredericoo)

## 4.2.1

### Patch Changes

- Improve the reliability of local debugger connections. ([#3883](https://github.com/Shopify/hydrogen/pull/3883)) by [@frandiox](https://github.com/frandiox)

## 4.2.0

### Minor Changes

- - Make the Oxygen Vite plugin self-sufficient by inferring a compatibility date from the resolved Hydrogen package when one is not provided. ([#3819](https://github.com/Shopify/hydrogen/pull/3819)) by [@frandiox](https://github.com/frandiox)

  - Worker-specific resolve conditions now apply only to the SSR worker environment so browser/client modules continue using Vite's normal client conditions.
  - `oxygen.json` is now emitted only during SSR builds.
  - The Oxygen Vite plugin now loads Vite environment variables as Mini Oxygen bindings when no env bindings are provided by plugin options or the Hydrogen CLI.
  - `vite preview` can now run the built Oxygen worker in Mini Oxygen, with an optional `previewEntry` override for custom worker output paths.

### Patch Changes

- Fix `~/` path alias resolution in the MiniOxygen SSR environment ([#3823](https://github.com/Shopify/hydrogen/pull/3823)) by [@jibin7jose](https://github.com/jibin7jose)

  The Oxygen Vite plugin now captures the user's `resolve.tsconfigPaths` setting
  from the top-level Vite config and forwards it to the custom SSR environment
  returned by `configEnvironment()`. Because Vite environments are isolated, the
  top-level resolve config does not automatically apply to custom environments
  created by plugins, so tsconfig path aliases (e.g. `~/assets/favicon.svg`)
  would fail to resolve at runtime.

  Fixes #3816

## 4.1.0

### Minor Changes

- Add support for Vite 7 and Vite 8. Hydrogen remains backwards-compatible with Vite 5+. ([#3617](https://github.com/Shopify/hydrogen/pull/3617)) by [@frandiox](https://github.com/frandiox)

  Mini Oxygen's dev server has been refactored to use the [Vite Environment API](https://vite.dev/guide/api-environment), which is the standard way to run non-browser runtimes in Vite. This replaces the previous custom middleware approach with a first-class `FetchableDevEnvironment`, improving compatibility with Vite's built-in HMR and module invalidation.

  New Hydrogen projects created with `npm create @shopify/hydrogen` will default to Vite 8. The `vite-tsconfig-paths` plugin is no longer needed in the skeleton template since Vite 8 supports `resolve.tsconfigPaths` natively.

## 4.0.2

### Patch Changes

- Bumps undici from 7.21.0 to 7.24.0 to address security vulnerabilities ([#3581](https://github.com/Shopify/hydrogen/pull/3581)) by [@dependabot](https://github.com/apps/dependabot)

## 4.0.1

### Patch Changes

- Updated `undici` to `7.21.0` and `body-parser` to `1.20.4` to resolve known vulnerabilities. ([#3461](https://github.com/Shopify/hydrogen/pull/3461)) by [@fredericoo](https://github.com/fredericoo)

## 4.0.0

### Major Changes

- Fix OAuth redirect handling and stabilize Customer Account API development flag ([#3082](https://github.com/Shopify/hydrogen/pull/3082)) by [@juanpprieto](https://github.com/juanpprieto)

  ## MiniOxygen: Fixed redirect handling for OAuth flows

  MiniOxygen now correctly handles external redirects by passing them to the browser instead of following them internally. This ensures OAuth/PKCE authentication flows work properly with React Router's `redirectDocument()` function.

  **What changed:**
  - Miniflare's `dispatchFetch` now uses `{redirect: 'manual'}` to prevent automatic redirect following
  - Fixed `Headers.getSetCookie()` method for proper multi-cookie support
  - Added comprehensive test coverage for redirect scenarios

  **Before:** External redirects were followed internally, breaking OAuth flows

  ```js
  // Redirects were automatically followed by Miniflare
  const response = await mf.dispatchFetch(request);
  ```

  **After:** Redirects are passed to the browser for proper handling

  ```js
  // Redirects are now returned as-is for the browser to handle
  const response = await mf.dispatchFetch(request, {redirect: 'manual'});
  ```

  ## CLI: Stabilized Customer Account API development flag

  The `--customer-account-push` flag is now stable and ready for production use. This flag enables tunneling for local development with Customer Account API OAuth flows.

  **Before:**

  ```bash
  # Flag was experimental with __unstable suffix
  shopify hydrogen dev --customer-account-push__unstable
  ```

  **After:**

  ```bash
  # Flag is now stable
  shopify hydrogen dev --customer-account-push

  # Or use environment variable
  SHOPIFY_HYDROGEN_FLAG_CUSTOMER_ACCOUNT_PUSH=true npm run dev
  ```

  This flag automatically:
  - Creates a tunnel for your local development server
  - Configures the Customer Account API OAuth callback URLs
  - Enables testing of the full authentication flow locally

### Minor Changes

- Upgrade Miniflare from v2 to v4 in mini-oxygen package. ([#3039](https://github.com/Shopify/hydrogen/pull/3039)) by [@kdaviduik](https://github.com/kdaviduik)
  - Internal MiniOxygen API has been refactored to work with Miniflare v4's new architecture.
  - Simplified MiniOxygen class - no longer extends MiniflareCore.
  - Updated global fetch handling to use Miniflare v4's `outboundService` API.
  - Fixed test infrastructure to use project-relative temporary directories.
  - Added support for Oxygen compatibility parameters (`compatibilityDate`, `compatibilityFlags`).
  - Removed dependency on multiple `@miniflare/*` packages in favor of the consolidated `miniflare` package.

### Patch Changes

- Fix defer/streaming in development & preview ([#3039](https://github.com/Shopify/hydrogen/pull/3039)) by [@kdaviduik](https://github.com/kdaviduik)

## 3.2.1

### Patch Changes

- Update resolve conditions for vite 6 ([#2863](https://github.com/Shopify/hydrogen/pull/2863)) by [@juanpprieto](https://github.com/juanpprieto)

## 3.2.0

### Minor Changes

- Add support for HTTP proxies with the environment variables `SHOPIFY_HTTP_PROXY` and `SHOPIFY_HTTPS_PROXY`. Define one of these variables before starting the Hydrogen dev server to make all requests go through a proxy server. ([#2831](https://github.com/Shopify/hydrogen/pull/2831)) by [@blittle](https://github.com/blittle)

  If your proxy uses authentication, provide the auth in the following format:

  ```bash
  SHOPIFY_HTTP_PROXY=http://user:pass@yourproxy.com:PORT
  ```

## 3.1.2

### Patch Changes

- Bump body-parser, codegen, semver, and ws packages ([#2776](https://github.com/Shopify/hydrogen/pull/2776)) by [@wizardlyhel](https://github.com/wizardlyhel)

- Bump Remix to 2.16.1 and vite to 6.2.0 ([#2784](https://github.com/Shopify/hydrogen/pull/2784)) by [@wizardlyhel](https://github.com/wizardlyhel)

## 3.1.1

### Patch Changes

- Bump vite, Remix versions and tailwind v4 alpha to beta ([#2696](https://github.com/Shopify/hydrogen/pull/2696)) by [@wizardlyhel](https://github.com/wizardlyhel)

- Bump undici package to 6.21.1 ([#2731](https://github.com/Shopify/hydrogen/pull/2731)) by [@wizardlyhel](https://github.com/wizardlyhel)

## 3.1.0

### Minor Changes

- [**Breaking change**] by [@wizardlyhel](https://github.com/wizardlyhel)

  Support worker compatibility date that aligns with SFAPI release.

  Starting from this major version, on each deploy to Oxygen, Hydrogen will be on Cloudflare worker compatibility date `2024-10-01`. Onwards, Hydrogen will update worker compatibility date on every SFAPI release.

  There is no specific project update that needs to be done in order to get this feature. However, please ensure your project is working properly in an Oxygen deployment when updating to this Hydrogen version. ([#2380](https://github.com/Shopify/hydrogen/pull/2380))

## 3.0.6

### Patch Changes

- Update internal version of the worker runtime. ([#2567](https://github.com/Shopify/hydrogen/pull/2567)) by [@frandiox](https://github.com/frandiox)

## 3.0.5

### Patch Changes

- Prevent infinite redirects when a double slash exists in the URL ([#2449](https://github.com/Shopify/hydrogen/pull/2449)) by [@blittle](https://github.com/blittle)

- Add oxygen-buyer-postal-code and oxygen-buyer-metro-code headers ([#2429](https://github.com/Shopify/hydrogen/pull/2429)) by [@jgodson](https://github.com/jgodson)

## 3.0.4

### Patch Changes

- Security updates ([#2263](https://github.com/Shopify/hydrogen/pull/2263)) by [@dependabot](https://github.com/apps/dependabot)

## 3.0.3

### Patch Changes

- Update server in development when entry point (`<root>/server.js`) changes. ([#2153](https://github.com/Shopify/hydrogen/pull/2153)) by [@frandiox](https://github.com/frandiox)

- Improve errors when a CJS dependency needs to be added to Vite's ssr.optimizeDeps.include. ([#2106](https://github.com/Shopify/hydrogen/pull/2106)) by [@frandiox](https://github.com/frandiox)

## 3.0.2

### Patch Changes

- Fix issue where `undici` dependency couldn't be found in some situations. ([#2065](https://github.com/Shopify/hydrogen/pull/2065)) by [@frandiox](https://github.com/frandiox)

- Fix HMR when changing files imported into routes. ([#2077](https://github.com/Shopify/hydrogen/pull/2077)) by [@frandiox](https://github.com/frandiox)

## 3.0.1

### Patch Changes

- Fixed compatibility with Node 21. ([#2003](https://github.com/Shopify/hydrogen/pull/2003)) by [@frandiox](https://github.com/frandiox)

- Fix an SSR HMR issue related to hanging promises during development. ([#2019](https://github.com/Shopify/hydrogen/pull/2019)) by [@frandiox](https://github.com/frandiox)

## 3.0.0

### Major Changes

- The default runtime exported from `@shopify/mini-oxygen` is now based on workerd. ([#1891](https://github.com/Shopify/hydrogen/pull/1891)) by [@frandiox](https://github.com/frandiox)

  The previous Node.js sandbox runtime has been moved to the `@shopify/mini-oxygen/node` export.

  Example usage:

  ```js
  import {createMiniOxygen} from '@shopify/mini-oxygen';

  const miniOxygen = createMiniOxygen({
    workers: [
      {
        name: 'main',
        modules: true,
        script: `export default {
          async fetch() {
            const response = await fetch("https://hydrogen.shopify.dev");
            return response;
          }
        }`,
      },
    ],
  });

  const response = await miniOxygen.dispatchFetch('http://placeholder');
  console.log(await response.text());

  await miniOxygen.dispose();
  ```

### Minor Changes

- Export new Vite plugin from `@shopify/mini-oxygen/vite`. It integrates Vite with MiniOxygen by running the application code within a worker. ([#1935](https://github.com/Shopify/hydrogen/pull/1935)) by [@frandiox](https://github.com/frandiox)

## 2.2.5

### Patch Changes

- Fix step-debugging when running in the Node.js sandbox ([#1501](https://github.com/Shopify/hydrogen/pull/1501)) by [@frandiox](https://github.com/frandiox)

## 2.2.4

### Patch Changes

- Update all Node.js dependencies to version 18. (Not a breaking change, since Node.js 18 is already required by Remix v2.) ([#1543](https://github.com/Shopify/hydrogen/pull/1543)) by [@michenly](https://github.com/michenly)

- Fix how peer dependencies are resolved. ([#1489](https://github.com/Shopify/hydrogen/pull/1489)) by [@frandiox](https://github.com/frandiox)

## 2.2.3

### Patch Changes

- Increase the request body size limit to 100mb when running locally. ([#1421](https://github.com/Shopify/hydrogen/pull/1421)) by [@frandiox](https://github.com/frandiox)

## 2.2.2

### Patch Changes

- 8863d40: Update @types/connect from 3.4.35 to 3.4.36

## 2.2.1

### Patch Changes

- fc405c0: Fix error stack traces when using `script` option. The sourcemap for the script is loaded using the path passed in `workerFile`.
- df9af93: Add `request-id` header to requests like in Oxygen production.

## 2.2.0

### Minor Changes

- 11a5d6c: - Add a `globalFetch` option to allow for custom fetch implementations.
  - Allow returning responses from the `onRequest` hook to intercept requests. This allows for custom handling of requests in a Node.js environment without going into the app sandbox. When returning a response from `onRequest`, the `onResponse` hook will not be called.
  - Pass a `defaultDispatcher` function as the second parameter to the `onRequest` hook. Calling this function will dispatch the request to the app sandbox as usual and return the response within the context of the hook. This is useful to wrap each request handling in AsyncLocalStorage.

## 2.1.3

### Patch Changes

- defd46c: Update @miniflare/\* from 2.14.0 to 2.14.1
- 6e55835: Update vitest from 0.34.2 to 0.34.3
- caf5b81: Update typescript from 5.1.6 to 5.2.2
- bf27739: Update @miniflare/cache from 2.14.0 to 2.14.1
- e8b1e07: Update eslint from 8.47.0 to 8.48.0

## 2.1.2

### Patch Changes

- 600fa5f: Update @types/source-map-support from 0.5.6 to 0.5.7
- 1a2e508: When the port provided is not available, use the next available port instead of a random one.

## 2.1.1

### Patch Changes

- 189af3d: Update eslint-config-prettier from 8.10.0 to 9.0.0
- 9683ef6: Update @shopify/eslint-plugin from 42.1.0 to 43.0.0
- 907b6f2: Add the nonce found in response headers to the auto-reload script.

## 2.1.0

### Minor Changes

- c8fa291: move typescript to devDependencies

### Patch Changes

- 21481d0: Update inquirer from 9.2.9 to 9.2.10
- 9eba0a6: Update eslint from 8.46.0 to 8.47.0
- 9da7e5c: Update prettier from 3.0.1 to 3.0.2
- 86c1273: Update vitest from 0.34.1 to 0.34.2
- 8ac4d8f: Avoid server crash on unhandled promises.

## 2.0.2

### Patch Changes

- e174b07: Update vitest from 0.33.0 to 0.34.1
- ba984f0: Update eslint-config-prettier from 8.9.0 to 8.10.0
- 9e3e87b: Update prettier from 3.0.0 to 3.0.1
- 151daa6: Add a new `script` option as an alternative to `workerFile`. This option is used to pass the worker code directly instead of a file path. The `reload` methods also supports `script` to manually reload the worker code.
  Expose `MiniOxygenOptions` type.
- c23dcbe: Expose the internal `createMiniOxygen` function to create a MiniOxygen instance without starting a server.
  The function `startServer` has not changed.

## 2.0.1

### Patch Changes

- 4ab2a98: Update eslint-config-prettier from 8.8.0 to 8.9.0
- d9cb363: Update inquirer from 9.2.8 to 9.2.9
- d86b580: Update eslint from 8.45.0 to 8.46.0

## 2.0.0

### Major Changes

- 33dc296: - Mini Oxygen can no longer be used in a standalone fashion
  - It is now built as ESM module
  - Support for the JSON based configuration file is dropped and as such the `oxygen-gen-config` command no longer exists
  - The `preview` function has been renamed to `startServer`
  - `startServer` is now a named export

## 1.7.0

### Minor Changes

- Add reload method that sets new env vars and reloads Miniflare.
- 8572625: Add compatability date to match production version of Oxygen

## 1.6.0

- Change minioxygen's events route to avoid conflicts with actual routes. ([PR](https://github.com/Shopify/mini-oxygen/pull/436))

## 1.5.0

- Dependency updates
- Re add hooks that were accidently removed. ([PR](https://github.com/Shopify/mini-oxygen/pull/416))
- Added ability to set oxygen headers along with default values for them ([PR](https://github.com/Shopify/mini-oxygen/pull/417))

## 1.4.0

- Allows mini-oxygen to proxy requests to a HTTP proxy server. ([PR](https://github.com/Shopify/mini-oxygen/pull/275))

## 1.3.1

### Patch Changes

- 0530ad2: Downgrade get-port to a non esm version

## 0.2.0

### Minor Changes

- c6b07bd: The `ui` object is deprecated in favor of a single `log` function. The deprecated object had one accepted method, `say`, that handled logging, so this change simplifies the interface.

  The `ui.say` was a relic from the first version of the Hydrogen CLI package (now removed in favor of the Shopify CLI) and we no longer need to abide by the restrictions imposed by that dependent package.

### Patch Changes

- b7a00c2: - Enables streams constructor compatibility.
  - Upgrades Miniflare dependencies to 2.8.2.
