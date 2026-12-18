---
"@shopify/mini-oxygen": minor
---

Expose `compatibilityDate` directly on `OxygenPluginOptions` in `@shopify/mini-oxygen/vite` with calendar-date validation, and check `environments.ssr.build.outDir` before falling back to `dist/server` during `vite preview`.
