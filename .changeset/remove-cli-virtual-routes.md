---
'@shopify/cli-hydrogen': patch
---

Stop bundling unused Classic Remix Compiler virtual routes and remove unused virtual-route dependencies from `@shopify/cli-hydrogen`. Virtual routes continue to be provided by `@shopify/hydrogen`'s Vite plugin.
