---
"@shopify/mini-oxygen": patch
---

Security fix: MiniOxygen no longer opens the `workerd` inspector socket when `debug` is `false` (the default in the dev and preview servers). Previously, MiniOxygen started the inspector on every run to read worker logs, leaving the local inspector port open even when debugging was off.

When `debug` is `false`, terminal logs come from `workerd` structured stdout logs and a tail handler instead of the inspector. Standard `console.log`, `console.info`, `console.debug`, `console.warn`, and `console.error` calls and uncaught worker exceptions still print in the terminal with source-mapped stack traces.

Pass `debug: true` when you need features that depend on the inspector:

- Attaching a debugger (Chrome DevTools or VS Code) to the worker.
- `console.table`, `console.dir`, `console.trace`, and `console.assert` output in the terminal (`workerd` structured logs do not emit these).
- Inspector-formatted objects, Maps, Sets, and source-mapped `Error.cause` stacks logged through `console.error`.
