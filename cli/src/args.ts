import { parseArgs } from "node:util";
import { CliError } from "./errors.ts";
import { VERSION } from "./version.ts";

/** Every option of every command; each command takes some of them. */
const OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  url: { type: "string" },
  key: { type: "string" },
  config: { type: "string" },
  app: { type: "string" },
  apply: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  prune: { type: "boolean" },
  "dry-run": { type: "boolean" },
  release: { type: "string" },
  dist: { type: "string" },
  env: { type: "string", short: "e" },
  name: { type: "string" },
  since: { type: "string" },
  limit: { type: "string", short: "n" },
  json: { type: "boolean" },
  tab: { type: "string" },
  sort: { type: "string" },
  status: { type: "string" },
  priority: { type: "string" },
  assign: { type: "string" },
  unassign: { type: "boolean" },
  "next-release": { type: "boolean" },
  until: { type: "string" },
  reviewed: { type: "boolean" },
} as const;

type Option = keyof typeof OPTIONS;

export interface Values {
  help?: boolean;
  version?: boolean;
  url?: string;
  key?: string;
  config?: string;
  app?: string;
  apply?: boolean;
  yes?: boolean;
  prune?: boolean;
  "dry-run"?: boolean;
  release?: string;
  dist?: string;
  env?: string;
  name?: string;
  since?: string;
  limit?: string;
  json?: boolean;
  tab?: string;
  sort?: string;
  status?: string;
  priority?: string;
  assign?: string;
  unassign?: boolean;
  "next-release"?: boolean;
  until?: string;
  reviewed?: boolean;
}

export type Command =
  | "schema"
  | "sourcemaps upload"
  | "releases new"
  | "releases finalize"
  | "releases deploy"
  | "logs tail"
  | "logs search"
  | "issues list"
  | "issues get"
  | "issues resolve"
  | "issues reopen"
  | "issues archive"
  | "issues update"
  | "issues comment";

type Group = "sourcemaps" | "releases" | "logs" | "issues";

export interface Args {
  /** Null for none; a group ("sourcemaps", "releases", "logs", "issues") when only it was named. */
  command: Command | Group | null;
  /** What follows the command's words. */
  positionals: string[];
  values: Values;
}

const COMMON: Option[] = ["help", "url", "key", "config", "app"];

const TAKES: Record<Command, Option[]> = {
  schema: [...COMMON, "apply", "yes", "prune"],
  "sourcemaps upload": [...COMMON, "release", "dist", "dry-run"],
  "releases new": COMMON,
  "releases finalize": COMMON,
  "releases deploy": [...COMMON, "env", "name"],
  "logs tail": [...COMMON, "env", "json"],
  "logs search": [...COMMON, "env", "since", "limit", "json"],
  "issues list": [...COMMON, "env", "tab", "sort", "since", "limit", "json"],
  "issues get": [...COMMON, "env", "since", "json"],
  "issues resolve": [...COMMON, "next-release", "json"],
  "issues reopen": [...COMMON, "json"],
  "issues archive": [...COMMON, "until", "json"],
  "issues update": [
    ...COMMON,
    "status",
    "until",
    "next-release",
    "priority",
    "assign",
    "unassign",
    "reviewed",
    "json",
  ],
  "issues comment": [...COMMON, "json"],
};

/** How many words each command takes after its name, and what they are. */
const POSITIONALS: Record<Command, string[]> = {
  schema: [],
  "sourcemaps upload": ["<dir>"],
  "releases new": ["<version>"],
  "releases finalize": ["<version>"],
  "releases deploy": ["<version>"],
  "logs tail": ["[query]"],
  "logs search": ["<query>"],
  "issues list": ["[query]"],
  "issues get": ["<issue>"],
  "issues resolve": ["<issue...>"],
  "issues reopen": ["<issue...>"],
  "issues archive": ["<issue...>"],
  "issues update": ["<issue...>"],
  "issues comment": ["<issue>", "<text...>"],
};

/** Commands whose words are a search, however many: they are joined by spaces. */
const QUERY: Partial<Record<Command, true>> = {
  "logs tail": true,
  "logs search": true,
  "issues list": true,
};

/** Commands whose words after the first are one text, however many. */
const TEXT_AFTER_FIRST: Partial<Record<Command, true>> = {
  "issues comment": true,
};

const SUBCOMMANDS: Record<Group, string[]> = {
  sourcemaps: ["upload"],
  releases: ["new", "finalize", "deploy"],
  logs: ["tail", "search"],
  issues: ["list", "get", "resolve", "reopen", "archive", "update", "comment"],
};

/** The option a parseArgs error names, as typed. */
function named(message: string): string {
  return /'(-[^' ]+)/.exec(message)?.[1] ?? "an option";
}

/**
 * Reads the command line: the command, its words and its options, each
 * option checked against what the command takes.
 */
export function parse(argv: string[]): Args {
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({
      args: argv,
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    }) as { values: Values; positionals: string[] };
  } catch (err) {
    const code = (err as { code?: string }).code;
    const message = err instanceof Error ? err.message : String(err);
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION")
      throw new CliError(`Unknown option ${named(message)}.`);
    if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE")
      throw new CliError(`${named(message)} needs a value.`);
    throw new CliError(message);
  }
  const { values } = parsed;
  // --version answers alone, wherever it stands.
  if (values.version) return { command: null, positionals: [], values };
  let words = parsed.positionals;
  // "statoss help releases" reads as "statoss releases --help".
  if (words[0] === "help") {
    values.help = true;
    words = words.slice(1);
  }
  const [first, second, ...rest] = words;
  if (first === undefined) return { command: null, positionals: [], values };
  let command: Args["command"];
  let positionals: string[];
  if (first === "schema") {
    command = "schema";
    positionals = words.slice(1);
  } else if (first in SUBCOMMANDS) {
    if (second === undefined)
      return {
        command: first as Group,
        positionals: [],
        values,
      };
    if (!SUBCOMMANDS[first as Group].includes(second))
      throw new CliError(
        `Unknown command ${first} ${second}. Run statoss ${first} --help.`,
      );
    command = `${first} ${second}` as Command;
    positionals = rest;
  } else {
    throw new CliError(`Unknown command ${first}. Run statoss --help.`);
  }
  const takes = TAKES[command];
  for (const [name, value] of Object.entries(values))
    if (value !== undefined && !takes.includes(name as Option))
      throw new CliError(`statoss ${command} has no --${name}.`);
  if (QUERY[command]) {
    const query = positionals.join(" ").trim();
    positionals = query ? [query] : [];
  }
  if (TEXT_AFTER_FIRST[command] && positionals.length > 1) {
    const text = positionals.slice(1).join(" ").trim();
    positionals = text ? [positionals[0], text] : [positionals[0]];
  }
  if (!values.help) {
    const wanted = POSITIONALS[command];
    // A word in brackets may be left out; one ending in ... may be more.
    const required = wanted.filter((w) => !w.startsWith("["));
    const many = wanted.at(-1)?.endsWith("...>") === true;
    if (positionals.length < required.length)
      throw new CliError(
        `statoss ${command} needs ${required.slice(positionals.length).join(" ")}.`,
      );
    if (!many && positionals.length > wanted.length)
      throw new CliError(
        `statoss ${command} takes ${wanted.length === 0 ? "no words" : wanted.join(" ")}, not ${positionals.slice(wanted.length).join(" ")}.`,
      );
  }
  return { command, positionals, values };
}

// Help

/** Options as a list, the flags in a column of their own. */
function options(rows: Array<[string, string]>): string {
  return rows
    .map(
      ([flag, what]) =>
        `  ${flag.padEnd(21)}${what.split("\n").join(`\n${" ".repeat(23)}`)}`,
    )
    .join("\n");
}

const CONNECTION: Array<[string, string]> = [
  ["--url <url>", "Your StatOSS server's address (STATOSS_URL)"],
  ["--key <key>", "Write API key (STATOSS_API_KEY)"],
  ["--config <file>", "Config file (statoss.config.ts, .mjs, .js or .json)"],
];

const APP: [string, string] = [
  "--app <app>",
  "App slug or id (default: the config's app)",
];

const APP_OR_ALL: [string, string] = [
  "--app <app>",
  "App slug or id (default: the config's app); without\none, every app of the key with that release",
];

/** The logs commands read, so any key does. */
const READING: Array<[string, string]> = [
  ["--url <url>", "Your StatOSS server's address (STATOSS_URL)"],
  ["--key <key>", "API key (STATOSS_API_KEY); a read key does"],
  ["--config <file>", "Config file (statoss.config.ts, .mjs, .js or .json)"],
];

const LOG_FILTERS: Array<[string, string]> = [
  [
    "--app <app>",
    "App slug or id, or several split by commas (default:\nthe config's app, else every app of the key)",
  ],
  ["-e, --env <name>", "Only this environment"],
];

/** Issue changes need a write key. */
const ISSUE_WRITE: Array<[string, string]> = [
  [
    "--app <app>",
    "Hold the change to this app, by slug or id (short ids\nsuch as WEB-12 name their app already)",
  ],
  ["--json", "Each issue after, as one line of the API's JSON"],
  ...CONNECTION,
];

const ISSUE_REFS =
  "Issues by short id (WEB-12) or id; 100 go in one request, which changes\nall of them or none.";

const HELP: Record<Exclude<Args["command"], null> | "main", string> = {
  main: `statoss ${VERSION}

Usage: statoss <command> [options]

Commands:
  schema                         Show what the config's schema would change
  schema --apply                 Apply those changes
  sourcemaps upload <dir>        Add debug IDs to minified files, upload their maps
  releases new <version>         Make a release
  releases finalize <version>    Mark a release as released
  releases deploy <version>      Record a deploy of a release
  logs tail [query]              Print log lines as they arrive
  logs search <query>            Print the log lines a search finds
  issues list [query]            List issues, as the dashboard does
  issues get <issue>             Show an issue with its latest event
  issues resolve <issue...>      Resolve issues, now or in the next release
  issues reopen <issue...>       Mark issues unresolved
  issues archive <issue...>      Archive issues, for good or --until a time
  issues update <issue...>       Change status, priority, assignee, reviewed
  issues comment <issue> <text>  Comment on an issue

Options:
${options([
  ...CONNECTION,
  ["-h, --help", "Help, for a command too: statoss <command> --help"],
  ["-v, --version", "The version"],
])}
`,
  schema: `Usage: statoss schema [--apply] [--yes] [--prune] [--app <app>]

Plans the config's schema for the app and prints the plan.

${options([
  ["--apply", "Apply the plan, after a yes"],
  ["-y, --yes", "Apply without asking; needed without a terminal"],
  ["--prune", "Also remove kept values and rules the schema leaves out"],
  APP,
  ...CONNECTION,
])}

Exit codes: 0 done or no change, 1 an error, 2 the plan was not applied.
`,
  sourcemaps: `Usage: statoss sourcemaps upload <dir> [--release <version>] [--dist <name>] [--app <app>]

Run statoss sourcemaps upload --help for its options.
`,
  "sourcemaps upload": `Usage: statoss sourcemaps upload <dir> [--release <version>] [--dist <name>] [--app <app>]

Gives each .js, .mjs and .cjs file in <dir> that has a source map a debug ID,
in the file and in its map, as sentry-cli's sourcemaps inject does, then
uploads the maps.

${options([
  ["--release <version>", "The release the maps belong to"],
  ["--dist <name>", "The distribution"],
  APP,
  ["--dry-run", "List what would be done; change and upload nothing"],
  ...CONNECTION,
])}
`,
  releases: `Usage:
  statoss releases new <version> [--app <app>]
  statoss releases finalize <version> [--app <app>]
  statoss releases deploy <version> --env <name> [--name <name>] [--app <app>]

Run statoss releases <command> --help for its options.
`,
  "releases new": `Usage: statoss releases new <version> [--app <app>]

${options([APP, ...CONNECTION])}
`,
  "releases finalize": `Usage: statoss releases finalize <version> [--app <app>]

${options([APP_OR_ALL, ...CONNECTION])}
`,
  "releases deploy": `Usage: statoss releases deploy <version> --env <name> [--name <name>] [--app <app>]

${options([
  ["-e, --env <name>", "The environment, such as production"],
  ["--name <name>", "A name for the deploy"],
  APP_OR_ALL,
  ...CONNECTION,
])}
`,
  logs: `Usage:
  statoss logs tail [query] [--app <app>] [--env <name>] [--json]
  statoss logs search <query> [--since 1h] [--limit <n>] [--app <app>] [--env <name>] [--json]

Run statoss logs <command> --help for its options.
`,
  "logs tail": `Usage: statoss logs tail [query] [--app <app>] [--env <name>] [--json]

Prints the newest 50 lines, then new lines every 2 seconds, until Ctrl-C.
The query is the Logs search box's: level:>=warn service:api "timed out".
Put -- before a query that starts with -, as in statoss logs tail -- -level:debug.

${options([
  ...LOG_FILTERS,
  ["--json", "One line of JSON per log line"],
  ...READING,
])}
`,
  "logs search": `Usage: statoss logs search <query> [--since 1h] [--limit <n>] [--app <app>] [--env <name>] [--json]

Prints the lines the search finds, newest first.
Put -- before a query that starts with -.

${options([
  [
    "--since <time>",
    "How far back: 15m, 1h, 24h, 7d (default 24h), or a\ntime such as 2026-10-08T09:00:00Z (at most 31 days back)",
  ],
  ["-n, --limit <n>", "At most this many lines (default 100, at most 1000)"],
  ...LOG_FILTERS,
  ["--json", "One line of JSON per log line"],
  ...READING,
])}
`,
  issues: `Usage:
  statoss issues list [query] [--tab <tab>] [--sort <sort>] [--since 14d] [--limit <n>] [--app <app>] [--env <name>] [--json]
  statoss issues get <issue> [--since 14d] [--env <name>] [--json]
  statoss issues resolve <issue...> [--next-release]
  statoss issues reopen <issue...>
  statoss issues archive <issue...> [--until <time>]
  statoss issues update <issue...> [--status <status>] [--priority <p>] [--assign <who> | --unassign] [--reviewed] [--next-release]
  statoss issues comment <issue> <text>

Run statoss issues <command> --help for its options.
`,
  "issues list": `Usage: statoss issues list [query] [--tab <tab>] [--sort <sort>] [--since 14d] [--limit <n>] [--app <app>] [--env <name>] [--json]

Prints the issues seen in the span, one a line: short id, status, priority,
events, last seen and title. The query is the Issues search box's:
level:error priority:high assigned:me is:unresolved age:-24h.
Put -- before a query that starts with -.

${options([
  [
    "--tab <tab>",
    "unresolved (default), review, regressed, archived,\nresolved, or all",
  ],
  ["--sort <sort>", "last (default), first, events or users"],
  ["--since <range>", "1h, 24h, 7d, 14d (default), 30d or 90d"],
  ["-n, --limit <n>", "At most this many issues (default 25, at most 1000)"],
  ...LOG_FILTERS,
  ["--json", "One line of JSON per issue"],
  ...READING,
])}
`,
  "issues get": `Usage: statoss issues get <issue> [--since 14d] [--env <name>] [--json]

Prints the issue, its latest event's exception and stack trace (newest frame
first) and its latest activity. --json prints all the API has: breadcrumbs,
tags, source lines.

${options([
  ["--since <range>", "Counts over 1h, 24h, 7d, 14d (default), 30d or 90d"],
  ["-e, --env <name>", "Counts for this environment"],
  ["--app <app>", "Look for the issue only in this app"],
  ["--json", "The issue as the API's JSON, on one line"],
  ...READING,
])}
`,
  "issues resolve": `Usage: statoss issues resolve <issue...> [--next-release]

Resolves the issues, and their alerts.
${ISSUE_REFS}

${options([
  [
    "--next-release",
    "Resolve once a release after the app's newest reports\nin, instead of now",
  ],
  ...ISSUE_WRITE,
])}
`,
  "issues reopen": `Usage: statoss issues reopen <issue...>

Marks the issues unresolved.
${ISSUE_REFS}

${options(ISSUE_WRITE)}
`,
  "issues archive": `Usage: statoss issues archive <issue...> [--until <time>]

Archives the issues, and resolves their alerts.
${ISSUE_REFS}

${options([
  [
    "--until <time>",
    "When the archive ends, such as 2026-12-01T00:00:00Z,\nwithin a year (default: for good)",
  ],
  ...ISSUE_WRITE,
])}
`,
  "issues update": `Usage: statoss issues update <issue...> [--status <status>] [--priority <p>] [--assign <who> | --unassign] [--reviewed] [--next-release]

Makes one change to the issues.
${ISSUE_REFS}

${options([
  ["--status <status>", "unresolved, resolved or archived"],
  ["--until <time>", "With --status archived: when the archive ends"],
  [
    "--next-release",
    "Resolve once a release after the app's newest reports in",
  ],
  ["--priority <p>", "high, medium or low"],
  ["--assign <who>", "A team member's email or id"],
  ["--unassign", "Assign to nobody"],
  ["--reviewed", "Take off the For review tab"],
  ...ISSUE_WRITE,
])}
`,
  "issues comment": `Usage: statoss issues comment <issue> <text>

Adds the text to the issue's activity, in the name of the key's maker.
The words after the issue are the comment, up to 5,000 characters.
Put -- before text that starts with -, as in statoss issues comment -- WEB-1 -1 from me.

${options(ISSUE_WRITE)}
`,
};

export function helpFor(command: Args["command"]): string {
  return HELP[command ?? "main"];
}
