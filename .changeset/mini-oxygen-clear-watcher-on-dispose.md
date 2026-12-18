---
"@shopify/mini-oxygen": patch
---

Cancel pending file-watcher reload timers when disposing the Node MiniOxygen runtime so file changes cannot trigger reloads after `dispose()`.
