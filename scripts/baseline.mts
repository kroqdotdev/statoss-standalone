import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

/*
 * Makes drizzle/0000_baseline.sql from src/db/schema.ts, with the parts
 * Drizzle cannot write added to it. Only for the time before the first
 * release: a database that has run the baseline would run the new one again
 * and fail, so afterwards a change of schema is a migration on top
 * (`pnpm db:generate`). A database made with an older baseline has to be
 * deleted.
 *
 *   pnpm db:baseline           refuses when there are migrations on top
 *   pnpm db:baseline --force   folds them into the baseline
 */

const OUT = "drizzle";
const BASELINE = "0000_baseline.sql";

/**
 * Tables whose rows are stored once, in their key's order. The checks and
 * the rollups are nearly all of the database, and a rowid table would keep
 * each key a second time in an index.
 */
const WITHOUT_ROWID = [
  "check_result",
  "check_region",
  "check_hour",
  "check_day",
  "check_location_hour",
  "check_location_day",
];

/**
 * Every new monitor gets the next number, whoever inserts it. A number is
 * never handed out again while a check row still carries it: a monitor
 * deleted with foreign keys off (the sqlite3 shell's default) leaves its
 * rows, and a new monitor must not inherit them. Both maxima are one seek.
 */
const MONITOR_NUM_TRIGGER = `-- Gives every new monitor the next number, which its checks are keyed by.
CREATE TRIGGER \`monitor_num_assign\` AFTER INSERT ON \`monitor\` WHEN NEW.\`num\` IS NULL
BEGIN
	UPDATE \`monitor\` SET \`num\` = MAX(
		COALESCE((SELECT MAX(\`num\`) FROM \`monitor\`), 0),
		COALESCE((SELECT MAX(\`monitor_num\`) FROM \`check_result\`), 0)
	) + 1 WHERE \`id\` = NEW.\`id\`;
END;`;

const BREAK = "--> statement-breakpoint";

function withoutRowid(sql: string, table: string): string {
  const start = sql.indexOf(`CREATE TABLE \`${table}\` (`);
  const end = sql.indexOf("\n);", start);
  if (start === -1 || end === -1)
    throw new Error(`The generated baseline does not create ${table}`);
  return `${sql.slice(0, end)}\n) WITHOUT ROWID;${sql.slice(end + 3)}`;
}

function byHand(sql: string): string {
  const tables = WITHOUT_ROWID.reduce(withoutRowid, sql.trimEnd());
  return `-- Made by scripts/baseline.mts from src/db/schema.ts; do not edit it here.
${tables}
${BREAK}
${MONITOR_NUM_TRIGGER}
`;
}

const later = existsSync(OUT)
  ? readdirSync(OUT).filter((f) => f.endsWith(".sql") && f !== BASELINE)
  : [];
if (later.length > 0 && !process.argv.includes("--force")) {
  console.error(
    `drizzle/ has ${later.length} migrations on top of the baseline (${later[0]}). Run with --force to fold them into it; databases that have run them then have to be deleted.`,
  );
  process.exit(1);
}

// Made beside drizzle/ and swapped in once it has run, so a schema that
// does not work leaves the old one as it was.
const fresh = mkdtempSync(".baseline-");
try {
  execFileSync(
    "node_modules/.bin/drizzle-kit",
    [
      "generate",
      "--dialect=sqlite",
      "--schema=./src/db/schema.ts",
      `--out=./${fresh}`,
      "--name=baseline",
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const file = join(fresh, BASELINE);
  writeFileSync(file, byHand(readFileSync(file, "utf8")));

  const sqlite = new Database(":memory:");
  migrate(drizzle(sqlite), { migrationsFolder: fresh });
  const tables = sqlite
    .prepare(
      "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'",
    )
    .pluck()
    .get();
  sqlite.close();

  rmSync(OUT, { recursive: true, force: true });
  cpSync(fresh, OUT, { recursive: true });
  console.log(`${OUT}/${BASELINE}: ${tables} tables`);
} finally {
  rmSync(fresh, { recursive: true, force: true });
}
