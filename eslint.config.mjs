import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import eslintConfigPrettier from "eslint-config-prettier";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  eslintConfigPrettier,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "drizzle/**",
    "data/**",
    "reports/**",
    // The SDK's and the CLI's build output.
    "sdk/dist/**",
    "cli/dist/**",
    // The Python SDK, and the packages its local environment holds.
    "sdk-python/**",
    // The Rust SDK, and its build output.
    "sdk-rust/**",
    // Minified bundles kept byte for byte as sentry-cli made them.
    "src/lib/source-map-fixtures/**",
    // Agent worktrees are whole copies of the repo.
    ".claude/**",
  ]),
]);

export default eslintConfig;
