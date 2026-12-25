import { basename } from "node:path";
import type { Values } from "./args.ts";
import { CONFIG_FILES } from "./config.ts";
import { appOf, configOf, connect, type Io } from "./context.ts";
import { CliError } from "./errors.ts";
import { planLines, type PlanAnswer } from "./plan.ts";

/** Exit code of a plan that was not applied: refused, or no one to ask. */
export const NOT_APPLIED = 2;

/**
 * statoss schema: plans the config's schema for its app and prints the
 * plan; with --apply, applies it after a yes. The server works out the
 * changes from the whole schema.
 */
export async function schemaCommand(values: Values, io: Io): Promise<number> {
  const config = await configOf(values, io);
  if (!config)
    throw new CliError(
      `There is no ${CONFIG_FILES[0]} here (or .mjs, .js, .json). Make one, or pass --config.`,
    );
  const name = basename(config.file);
  const app = appOf(values, config);
  if (!app)
    throw new CliError(`Name the app in ${name} (app: "web") or with --app.`);
  if (!config.schema) throw new CliError(`${name} has no schema.`);
  const client = connect(values, io);
  // As JSON: what defineSchema returns, or a plain object, without
  // anything JSON leaves out. The server refuses keys it does not know.
  const desired = JSON.parse(JSON.stringify(config.schema)) as unknown;
  const path = `/api/v1/apps/${encodeURIComponent(app)}/schema`;
  const plan = await client.request<PlanAnswer>("POST", `${path}/plan`, {
    json: { desired, prune: values.prune === true },
    idempotent: true,
  });
  for (const line of planLines(app, plan)) io.out(line);
  if (plan.handle === null) return 0;
  if (!values.apply) {
    io.out("Not applied. Run statoss schema --apply to apply it.");
    return 0;
  }
  if (!values.yes) {
    if (!io.interactive) {
      io.err(
        "Not applied: there is no terminal to ask on. Pass --yes to apply.",
      );
      return NOT_APPLIED;
    }
    const answer = await io.ask("Apply these changes? [y/N] ");
    if (!/^y(es)?$/i.test(answer.trim())) {
      io.out("Not applied.");
      return NOT_APPLIED;
    }
  }
  const applied = await client.request<{ schema: { version: number } }>(
    "POST",
    `${path}/apply`,
    { json: { handle: plan.handle } },
  );
  io.out(`Applied. ${app} is at schema version ${applied.schema.version}.`);
  return 0;
}
