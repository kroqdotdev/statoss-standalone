// Builds dist with the repository's TypeScript. The sources run in Node as
// they are (erasable syntax only, imports with their .ts extension); the
// build rewrites those imports to .js.
import { execFileSync } from "node:child_process";
import { chmodSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");

rmSync(join(cli, "dist"), { recursive: true, force: true });
execFileSync(process.execPath, [tsc, "-p", join(cli, "tsconfig.json")], {
  stdio: "inherit",
});
chmodSync(join(cli, "dist/bin.js"), 0o755);
