import { helpFor, parse } from "./args.ts";
import type { Io } from "./context.ts";
import { CliError } from "./errors.ts";
import {
  issuesChange,
  issuesComment,
  issuesGet,
  issuesList,
} from "./issues.ts";
import { logsSearch, logsTail } from "./logs.ts";
import { releasesDeploy, releasesFinalize, releasesNew } from "./releases.ts";
import { schemaCommand } from "./schema.ts";
import { sourcemapsUpload } from "./sourcemaps.ts";
import { VERSION } from "./version.ts";

export type { Io } from "./context.ts";

/** Runs the CLI on its arguments (without node and the script); the exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  try {
    const { command, positionals, values } = parse(argv);
    if (values.version) {
      io.out(VERSION);
      return 0;
    }
    if (values.help || command === null) {
      io.out(helpFor(command).trimEnd());
      return command === null && !values.help && argv.length > 0 ? 1 : 0;
    }
    switch (command) {
      case "schema":
        return await schemaCommand(values, io);
      case "sourcemaps upload":
        return await sourcemapsUpload(positionals[0], values, io);
      case "releases new":
        return await releasesNew(positionals[0], values, io);
      case "releases finalize":
        return await releasesFinalize(positionals[0], values, io);
      case "releases deploy":
        return await releasesDeploy(positionals[0], values, io);
      case "logs tail":
        return await logsTail(positionals[0], values, io);
      case "logs search":
        return await logsSearch(positionals[0], values, io);
      case "issues list":
        return await issuesList(positionals[0], values, io);
      case "issues get":
        return await issuesGet(positionals[0], values, io);
      case "issues resolve":
        return await issuesChange("resolve", positionals, values, io);
      case "issues reopen":
        return await issuesChange("reopen", positionals, values, io);
      case "issues archive":
        return await issuesChange("archive", positionals, values, io);
      case "issues update":
        return await issuesChange("update", positionals, values, io);
      case "issues comment":
        return await issuesComment(positionals[0], positionals[1], values, io);
      case "sourcemaps":
      case "releases":
      case "logs":
      case "issues":
        io.out(helpFor(command).trimEnd());
        return 1;
    }
  } catch (err) {
    if (err instanceof CliError) {
      io.err(err.message);
      return err.exitCode;
    }
    throw err;
  }
}
