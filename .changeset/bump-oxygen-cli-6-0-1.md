---
'@shopify/cli-hydrogen': patch
---

Update `@shopify/oxygen-cli` to `6.0.1` so file upload retries rebuild the `FormData` body and read stream on each attempt, fail fast on non-retryable `4xx` storage rejections, and include the HTTP status and GCS error code in failure messages. Remove the obsolete client-side routability verification task (the `--no-verify` flag remains accepted as a hidden no-op).
