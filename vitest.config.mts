import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: [
      "src/**/*.test.ts",
      "intake/**/*.test.ts",
      "sdk/**/*.test.ts",
      "cli/**/*.test.ts",
      "cli-alias/**/*.test.ts",
    ],
    // A test that reaches the database without wiring an in-memory handle
    // must not open and migrate the developer's real file, nor sort mail
    // with a key or an API address from the developer's shell.
    env: { DB_PATH: ":memory:", ANTHROPIC_API_KEY: "", ANTHROPIC_BASE_URL: "" },
  },
});
