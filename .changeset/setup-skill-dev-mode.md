---
"@shopify/hydrogen": patch
---

The `hydrogen-setup` skill now checks `/graphiql`, the route Hydrogen serves in development, instead of `/api/graphiql`, which doesn't exist. It also explains that development mode comes from the `development` export condition. A Vite app whose SSR leaves Hydrogen external must add `@shopify/hydrogen` to `ssr.noExternal`, and a Node server without a bundler must set the condition with `--conditions=development` in its development scripts only, or with `NODE_OPTIONS` when a script starts the server in a child process. Its framework table lists Remix 3.
