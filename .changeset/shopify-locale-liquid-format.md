---
"@shopify/hydrogen": patch
---

`window.Shopify.locale` now has the format that Liquid storefronts use for regional language codes: `PT_BR` is `pt-BR`, `PT_PT` is `pt-PT`, `ZH_CN` is `zh-CN` and `ZH_TW` is `zh-TW`. Before, `ShopifyScripts` wrote them in lowercase with an underscore, such as `pt_br`, which is not a valid BCP 47 tag, so `Intl` APIs threw on it. Other codes do not change: `EN` is still `en`. The `locale` type of `ShopifyGlobal` lists the new tags.

`window.Shopify.components.config.language` does not change: it keeps the lowercase code with an underscore, such as `pt_br`, which Shopify's storefront web components read.
