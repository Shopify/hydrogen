---
'@shopify/cli-hydrogen': patch
---

- Forward `SIGINT`, `SIGTERM`, and `SIGQUIT` to the respawned `--experimental-vm-modules` child process in `hydrogen debug cpu` and wait for it to stop cleanly before exiting the parent CLI process.
- Pass watch cancellation through to `react-router typegen` in `hydrogen codegen --json --watch` and skip starting GraphQL generation once the watcher has been stopped.
