---
"@shopify/hydrogen": patch
---

Fix `hydrogen gql check` failing on Windows with `[Network] fetch failed`. On Windows, gql.tada read an absolute schema path such as `C:\...` as a URL and tried to fetch it. Hydrogen now passes the schema paths in their namespaced form (`\\?\C:\...`), which gql.tada reads from disk, also when the project and the Hydrogen package are on different drives.
