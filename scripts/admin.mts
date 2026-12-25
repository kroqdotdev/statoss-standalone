// The admin commands: `pnpm admin <command>` from a clone, `admin <command>`
// in the container (scripts/bundle.mjs makes it one file for the image).
// See ADMIN_USAGE in src/lib/config-file/admin-commands.ts.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hashPassword } from "better-auth/crypto";
import { getDrizzle } from "../src/db";
import {
  ADMIN_USAGE,
  AdminError,
  runAdmin,
} from "../src/lib/config-file/admin-commands";
import { settleDbPath } from "../src/lib/legacy";

const OPTIONS = ["--stdin", "--two-factor-off"];

async function main(argv: string[]): Promise<number> {
  const args = argv.filter((a) => !a.startsWith("-"));
  const flags = argv.filter((a) => a.startsWith("-"));
  if (argv.length === 0 || flags.includes("--help") || flags.includes("-h")) {
    process.stdout.write(ADMIN_USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  const unknown = flags.find((f) => !OPTIONS.includes(f));
  if (unknown) throw new AdminError(`there is no option ${unknown}`);
  const password =
    flags.includes("--stdin") || args[0] === "hash-password"
      ? readFileSync(0, "utf8").replace(/\r?\n$/, "")
      : undefined;
  if (args[0] === "hash-password") {
    if (!password) throw new AdminError("give the password on standard input");
    console.log(await hashPassword(password));
    return 0;
  }
  // The migrations are read from ./drizzle, next to the scripts' folder.
  if (!existsSync("./drizzle"))
    process.chdir(fileURLToPath(new URL("..", import.meta.url)));
  settleDbPath(() => {});
  console.log(
    await runAdmin(getDrizzle(), {
      args,
      password,
      twoFactorOff: flags.includes("--two-factor-off"),
    }),
  );
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.exitCode = 1;
    if (!(err instanceof AdminError)) throw err;
    process.stderr.write(`admin: ${err.message}\n\n${ADMIN_USAGE}`);
  },
);
