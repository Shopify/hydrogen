import { defineConfig } from "oxfmt";

export default defineConfig({
  printWidth: 100,
  tabWidth: 2,
  useTabs: false,
  semi: true,
  singleQuote: false,
  trailingComma: "all",
  sortImports: true,
  sortTailwindcss: true,
  sortPackageJson: true,
  ignorePatterns: [
    ".changeset/pre.json",
    "dist/**",
    "build/**",
    ".next/**",
    "node_modules/**",
    "**/vendor/**",
    "**/generated/**",
    "**/public/*",
    "**/static/*",
    "**/playwright-report/**",
    "**/.react-router/**",
    "**/.last-run.json",
    "pnpm-lock.yaml",
    // Kept in the layout its own linter requires.
    "slices.yml",
    "patches/**",
    // MiniOxygen keeps its existing formatting instead of being reformatted.
    "packages/mini-oxygen/**",
    "*.md",
    "*.svg",
    "*.ico",
    "*.png",
    "*.jpg",
    "*.type-test.ts",
  ],
});
