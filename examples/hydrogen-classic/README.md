# Hydrogen classic: Skeleton

This example mirrors the **Skeleton** template of classic Hydrogen (Hydrogen 2026-04 and earlier) and carries its E2E and parity suite. It exists for backward compatibility: it keeps parity with classic Hydrogen while the example moves to the APIs of Hydrogen 2026-10 or later ([`HYDROGEN_CART_PARITY.md`](./HYDROGEN_CART_PARITY.md) lists the known gaps). It is not a from-scratch framework example, and it is not a starter for new storefronts. To start a new storefront, use the React Router template in [`templates/react-router`](../../templates/react-router/).

Hydrogen is Shopify’s stack for headless commerce. Hydrogen is designed to dovetail with [React Router](https://reactrouter.com/), the modern multi-strategy router for React. This template contains a **minimal setup** of components, queries and tooling to get started with Hydrogen.

[Check out Hydrogen docs](https://shopify.dev/custom-storefronts/hydrogen)
[Get familiar with React Router](https://reactrouter.com/start/framework/routing)

## What's included

- React Router
- Hydrogen
- Oxygen
- Vite
- Shopify CLI
- ESLint
- Prettier
- GraphQL generator
- TypeScript and JavaScript flavors
- Minimal setup of components and routes

## Getting started

**Requirements:**

- Node.js version 22.x or 24.x

```bash
npm create @shopify/hydrogen@latest
```

## Building for production

```bash
npm run build
```

## Local development

```bash
npm run dev
```

## Setup for using Customer Account API (`/account` section)

Follow step 1 and 2 of <https://shopify.dev/docs/custom-storefronts/building-with-the-customer-account-api/hydrogen#step-1-set-up-a-public-domain-for-local-development>

For local account testing, use the Customer Account push flow:

```bash
pnpm --dir examples/hydrogen-classic dev:https
```
