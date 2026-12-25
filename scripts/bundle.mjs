// Makes one plain JavaScript file of each command the container has, since
// the image holds neither the sources nor TypeScript: .next/cli/admin.mjs
// and .next/cli/import-kuma.mjs. better-sqlite3 stays outside; they load the
// server's own.
//
//   node scripts/bundle.mjs

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
// tsx brings esbuild; it needs no line of its own in package.json.
const fromTsx = createRequire(
  createRequire(import.meta.url).resolve("tsx/package.json"),
);
const { build } = fromTsx("esbuild");

await build({
  absWorkingDir: root,
  entryPoints: ["scripts/admin.mts", "scripts/import-kuma.mts"],
  outdir: ".next/cli",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["better-sqlite3"],
  // CommonJS packages in the bundle ask for Node's modules with require.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  logLevel: "warning",
});
