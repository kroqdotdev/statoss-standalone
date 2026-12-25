// Builds dist/esm and dist/cjs with the repository's TypeScript.
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const sdk = join(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");

rmSync(join(sdk, "dist"), { recursive: true, force: true });
for (const config of ["tsconfig.json", "tsconfig.cjs.json"]) {
  execFileSync(process.execPath, [tsc, "-p", join(sdk, config)], {
    stdio: "inherit",
  });
}
// sdk/package.json says "type": "module"; this marks the CJS build as CommonJS.
writeFileSync(join(sdk, "dist/cjs/package.json"), '{ "type": "commonjs" }\n');
