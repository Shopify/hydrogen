import { localHttps } from "@shopify/hydrogen/vite";
import adapter from "@sveltejs/adapter-node";
import { sveltekit } from "@sveltejs/kit/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

import { getExampleShopifyCspDirectives } from "../shared/csp.ts";

const enabled = process.env.npm_lifecycle_event === "dev:https";
const httpsOptions = { enabled };

const shopifyDirectives = getExampleShopifyCspDirectives({ hashes: true });
// SvelteKit quotes CSP keywords and hashes itself.
const unquote = (source: string) => source.replace(/^'|'$/g, "");
const directives = Object.fromEntries(
  Object.entries({
    ...shopifyDirectives,
    styleSrc: [...shopifyDirectives.styleSrc, "https://fonts.googleapis.com"],
    fontSrc: [...shopifyDirectives.fontSrc, "https://fonts.gstatic.com"],
  }).map(([name, sources]) => [
    name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
    sources.map(unquote),
  ]),
);

export default defineConfig({
  plugins: [
    localHttps(httpsOptions),
    tailwindcss(),
    sveltekit({
      compilerOptions: {
        // Force runes mode for the project, except for libraries. Can be removed in svelte 6.
        runes: ({ filename }) =>
          filename.split(/[/\\]/).includes("node_modules") ? undefined : true,
      },
      csp: { mode: "hash", directives },
      alias: {
        "@shared": "../shared",
      },
      adapter: adapter(),
    }),
  ],
});
