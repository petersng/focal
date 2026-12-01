import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import globals from "globals";
import tseslint from "typescript-eslint";

const testFiles = [
  "packages/*/test/**",
  "test/**",
  "packages/*/vitest.config.ts",
  "packages/web/test/**",
  "packages/server/e2e/**",
  "packages/server/playwright.config.ts",
];

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/coverage/**",
      "docs/superpowers/**",
      "packages/core/eval/corpus/**",
      "packages/core/eval/corpus-local/**",
      "packages/core/eval/results/**",
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      // projectService only finds the nearest tsconfig.json, which excludes tests and eval; use the check configs.
      parserOptions: { project: ["packages/*/tsconfig.check.json"], tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // A leading underscore marks an intentionally unused parameter.
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    // Sanitizers and their tests match control characters on purpose.
    files: [
      "packages/core/src/analyzers/snippet.ts",
      "packages/cli/test/properties.test.ts",
      "packages/cli/test/report.test.ts",
    ],
    rules: { "no-control-regex": "off" },
  },
  {
    files: ["packages/core/eval/**/*.ts"],
    rules: {
      // Stubs implement async interfaces without awaiting.
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    files: testFiles,
    rules: {
      // Fakes implement async interfaces without awaiting.
      "@typescript-eslint/require-await": "off",
      // Asserting on vi.fn() mocks reads methods unbound.
      "@typescript-eslint/unbound-method": "off",
      // Tests may type SDK payloads and fixtures as any; reading them still goes through the no-unsafe-* rules.
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    files: ["packages/web/**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
  },
  { files: ["**/*.js"], extends: [tseslint.configs.disableTypeChecked] },
  prettier,
);
