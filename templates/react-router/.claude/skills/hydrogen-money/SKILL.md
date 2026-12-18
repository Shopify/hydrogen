---
name: hydrogen-money
description: >
  Guide for formatting Shopify money values in Hydrogen storefronts. Use when
  rendering product prices, compare-at prices, cart totals, collection price
  ranges, Shop Pay prices, or any MoneyV2 amount/currencyCode values.
metadata:
  source: "@shopify/hydrogen"
  version: "2026.10.5"
  hash: "sha256:3f906e3703d0996d4f8e386acbd6a008cfe56e497bc318ed4800de440ccbe62b"
---

# Money Formatting

Use Hydrogen's `formatMoney()` for Storefront API `MoneyV2` values. Never build money strings by concatenating currency symbols or computing totals client-side.

```ts
import { formatMoney, type MoneyV2 } from "@shopify/hydrogen";

// `locale` should come from the resolved market. Default only in
// single-market storefronts; market-aware stores must pass the active locale.
export function formatPrice(money: MoneyV2, locale = "en-US"): string {
  return formatMoney(money, { locale }).toString();
}
```

## Rules

- Display server-provided money fields: `variant.price`, `variant.compareAtPrice`, `product.priceRange.minVariantPrice`, `line.cost.totalAmount`, `cart.cost.subtotalAmount`, etc.
- Do not multiply quantity by unit price in the browser. Cart totals are affected by discounts, duties, tax, rounding, and selling plans.
- Use the active market locale when the app has markets. Do not hardcode `en-US` in market-aware storefronts.
- Prefer a small app wrapper such as `formatPrice()` so locale and display options are consistent.
- Use `withoutTrailingZeros` only for presentation choices, never by editing amount strings manually.
- For price ranges, pass a readonly array of `MoneyV2` values to `formatMoney([...])`.

## Structured Output

`formatMoney()` returns an object. Use `.localizedString` or `.toString()`
when you need the formatted text. React rejects the object itself as a child.
Keep the object when you need structured fields for a custom layout. A single
price exposes these fields:

- `localizedString` - full display string, same as `toString()`.
- `amount` - localized numeric portion without currency.
- `numericAmount` - parsed number; do not use for cart totals or currency math.
- `currencySymbol`, `currencyNarrowSymbol`, `currencyName` - currency display variants.
- `parts` - `Intl.NumberFormatPart[]` for custom markup.
- `withoutTrailingZeros`, `withoutTrailingZerosAndCurrency` - presentation-only variants.

For a price range, `formatMoney([min, max], options)` returns a range object.
Use `.localizedString` or `.toString()` for the formatted range text. Read `min`,
`max`, or `currencyCode` when you need the range data. All input prices must use
the same currency.

## Examples

```tsx
<p>{formatPrice(selectedVariant?.price ?? product.priceRange.minVariantPrice, locale)}</p>
```

```ts
const range = formatMoney(
  [product.priceRange.minVariantPrice, product.priceRange.maxVariantPrice],
  { locale, withoutTrailingZeros: true },
).toString();
```

## Anti-Patterns

- `"$" + amount`
- `Number(amount).toFixed(2)`
- `line.quantity * Number(line.merchandise.price.amount)`
- Showing cart totals at full opacity while a related cart mutation is pending.
