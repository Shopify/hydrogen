import type { getShopifyScriptTags } from "@shopify/hydrogen";

type ShopifyScriptTags = ReturnType<typeof getShopifyScriptTags>;
type ShopifyLinkTag = ShopifyScriptTags["links"][number];
type ShopifyScriptTag = ShopifyScriptTags["scripts"][number];

// Unhead types each head tag by its kind: a link by its `rel`, and a script by its `src`, `type`
// and inline content. Hydrogen gives each tag as plain HTML attributes, so these helpers turn each
// tag into the kind of tag that `useHead` takes.

export function toHeadLink({ attributes }: ShopifyLinkTag) {
  const { rel, href, as, crossorigin } = attributes;
  if (href === undefined) throw new Error("A Shopify link tag has no href.");
  if (rel === "prefetch") return { rel, href, as, crossorigin };
  if (rel === "preconnect") return { rel, href, crossorigin };
  throw new Error(`Unsupported rel on a Shopify link tag: ${String(rel)}`);
}

export function toHeadScript({ attributes = {}, innerHTML }: ShopifyScriptTag) {
  const { src, type, async, defer, crossorigin, ...shared } = attributes;
  if (src === undefined) {
    if (innerHTML === undefined || type !== undefined) {
      throw new Error(`Unsupported inline Shopify script tag: ${shared.id ?? "without an id"}`);
    }
    return { ...shared, innerHTML };
  }
  if (type === "module") return { ...shared, src, type: "module" as const, async, crossorigin };
  if (type === undefined) return { ...shared, src, async, defer, crossorigin };
  throw new Error(`Unsupported type on a Shopify script tag: ${type}`);
}
