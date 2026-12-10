---
"@shopify/hydrogen": patch
---

Retry the mkcert download up to three times with a short backoff when GitHub answers with a server error or the network fails. The pinned SHA-256 check still runs on the downloaded file.
