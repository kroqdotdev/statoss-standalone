// import-kuma: brings an Uptime Kuma database or backup over, into the
// database or as a configuration, with a summary on stderr.
//
//   import-kuma --apply <kuma.db | Kuma's data folder | backup.json>
//   import-kuma <same file> > config.yaml
//   import-kuma --env <same file> > .env
//
// `pnpm import-kuma` from a clone, and the import-kuma command in the image
// (scripts/bundle.mjs).

import { existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { convertKuma } from "../src/lib/kuma/convert.mts";
import { readKuma } from "../src/lib/kuma/read.mts";

const USAGE = `Usage: import-kuma [--apply | --env] <kuma.db, Kuma's data folder, or a Kuma 1 backup .json>

Prints a config.yaml for StatOSS, made from an Uptime Kuma database or
backup, and a summary of what came across on stderr.

  --apply   write the pages and monitors into the database instead, where
            the dashboard has them from then on
  --env     print the secrets the configuration refers to, as NAME=value
            lines for a .env file, instead of the configuration

With Docker, mount the folder Kuma keeps its data in, and give the path
inside the container:

  docker run --rm -v uptime-kuma:/kuma:ro ghcr.io/kroqdotdev/statoss-standalone import-kuma /kuma > config.yaml
`;

/** Writes the import into the server's database. */
async function apply(result: ReturnType<typeof convertKuma>): Promise<void> {
  // Loaded only here: printing needs neither the app nor its database.
  if (!existsSync("./drizzle"))
    process.chdir(fileURLToPath(new URL("..", import.meta.url)));
  const { settleDbPath } = await import("../src/lib/legacy");
  const { getDrizzle, getSqlite } = await import("../src/db");
  const { applyKuma } = await import("../src/lib/kuma/apply");
  settleDbPath(() => {});
  const { pages, monitors } = await applyKuma(
    { db: getDrizzle(), sqlite: getSqlite() },
    result,
    (message) => process.stderr.write(`import-kuma: ${message}\n`),
  );
  process.stdout.write(
    `Made ${pages.length} ${pages.length === 1 ? "page" : "pages"} with ${monitors} monitors: ${pages.join(", ")}.\n`,
  );
}

async function main(argv: string[]): Promise<number> {
  const args = argv.filter((a) => a !== "--env" && a !== "--apply");
  const wantEnv = argv.includes("--env");
  const wantApply = argv.includes("--apply");
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }
  const unknown =
    args.find((a) => a.startsWith("-")) ??
    (wantEnv && wantApply ? "--env with --apply" : undefined);
  if (args.length !== 1 || unknown) {
    process.stderr.write(
      unknown ? `import-kuma: unknown option ${unknown}\n\n${USAGE}` : USAGE,
    );
    return 2;
  }
  const path = resolve(args[0]);
  let result;
  try {
    // The header names the file read: kuma.db in a folder that was given.
    let file = basename(path);
    try {
      if (statSync(path).isDirectory()) file = join(file, "kuma.db");
    } catch {
      // readKuma says what is wrong with the path.
    }
    result = convertKuma(readKuma(path), { file });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`import-kuma: ${message}\n`);
    if (message.startsWith("there is no"))
      process.stderr.write(
        "In Docker, give the path inside the container, where the file or folder is mounted.\n",
      );
    return 1;
  }
  if (!wantEnv) process.stderr.write(result.summary);
  if (!wantApply) process.stdout.write(wantEnv ? result.env : result.yaml);
  else
    try {
      await apply(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `import-kuma: ${message}\nNothing was written to the database.\n`,
      );
      return 1;
    }
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
