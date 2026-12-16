---
"@shopify/mini-oxygen": patch
---

MiniOxygen no longer opens the `workerd` inspector socket when `debug` is `false`, which is the default in the dev and preview servers. Previously, MiniOxygen started the inspector in the background on every run so it could read worker logs. Pass `debug: true` when you need to attach a debugger to the worker.

Terminal logs now come from `workerd` structured stdout logs and a tail handler instead of the inspector:

- Standard `console.log`, `console.info`, `console.debug`, `console.warn`, and `console.error` calls and uncaught worker exceptions still print in the terminal with source-mapped stack traces.
- `console.table` (as well as `console.dir`, `console.trace`, and `console.assert`) is not emitted by `workerd` structured logs and no longer prints in the terminal.
- Uncaught worker exceptions no longer print `Error.cause` in the terminal, and `Error.cause` stacks logged through `console.error` are not source-mapped.
