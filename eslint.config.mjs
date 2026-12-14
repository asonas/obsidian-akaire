import tsparser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
// The rule's own brand list. A `brands` option replaces it, so extend it.
import { DEFAULT_BRANDS } from "eslint-plugin-obsidianmd/dist/lib/rules/ui/brands.js";

export default defineConfig([
  ...obsidianmd.configs.recommended,
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tsparser,
      parserOptions: { project: "./tsconfig.json" },
    },
    rules: {
      // `any` is banned project-wide. Validate at the boundary into `unknown`,
      // then narrow with type guards or explicit assertions.
      "@typescript-eslint/no-explicit-any": "error",
      "obsidianmd/ui/sentence-case": ["error", { brands: [...DEFAULT_BRANDS, "ChatGPT"] }],
    },
  },
  {
    ignores: ["dist/**", "node_modules/**", "test/**"],
  },
]);
