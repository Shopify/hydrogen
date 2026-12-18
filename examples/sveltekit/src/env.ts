import { defineEnvVars } from "@sveltejs/kit/env";

// SvelteKit exposes only the environment variables that this file declares, through
// `$app/env/private` and `$app/env/public`. See https://svelte.dev/docs/kit/environment-variables
// Each one is optional: without a token, the example runs against mock.shop.
const optional = (value: string | undefined) => value;

export const variables = defineEnvVars({
  PRIVATE_STOREFRONT_API_TOKEN: {
    description:
      'The Storefront API private token of the shared store. Run "pnpm run examples:secrets:decrypt" to write it to .env.',
    schema: optional,
  },
  MOCK_SHOP: {
    description: "Set to 1 to use mock.shop, also when the token is set.",
    schema: optional,
  },
  PUBLIC_STORE_DOMAIN: {
    description:
      "A mock.shop domain, such as pets.mock.shop, selects that catalog. The shared store ignores any other value.",
    // Only the server reads it, so it stays out of the browser bundle.
    schema: optional,
  },
});
