import { getDrizzle } from "@/db";
import { LOG_ALERT_KINDS, VIEW_AREAS } from "@/db/schema";
import type { Caller } from "./api";
import { confirmed } from "./api-apps";
import {
  createLogAlert,
  createViewFor,
  getLogAlert,
  listLogAlerts,
  removeLogAlert,
  updateLogAlert,
  getLogFor,
  listViewsFor,
  logFacetsFor,
  logPatternsFor,
  logVolumeFor,
  removeViewFor,
  searchLogsFor,
  tailLogsFor,
  updateViewFor,
} from "./api-logs";
import { LOG_RANGES } from "./logs";
import { objectSchema, type McpTool } from "./mcp";
import { onCallOn } from "./on-call";

/**
 * Logs, saved views and log alert rules on the keyed MCP endpoint,
 * answering what the REST calls answer (src/lib/api-logs.ts). The readers
 * and the rules take `appId`, which holds them to one app; an app's own
 * address fills it. Views are the team's, so they take none. Log alerts
 * are on-call alerts: their tools come with on-call.
 */

const APP_ID = {
  type: "string",
  description:
    "An app's id or slug, from list_apps. Holds the call to that app.",
};
const APPS = {
  type: "array",
  items: { type: "string" },
  description:
    "Apps by id or slug, from list_apps, up to 50; every app the key reaches when left out. appId wins over it.",
};
const Q = {
  type: "string",
  description:
    'The search (/docs/search on this server) as Logs reads it: words and "phrases" in the body, /regex/, key:value for an attribute or a column (service:, env:, release:, source:, trace:, pattern:) with * at either end, key:[a, b], key:>500, key:/regex/, has:key, level:error or level:>=warn, -term or !key:value to leave out, a OR b. Terms are joined by AND.',
};
const ENVIRONMENT = {
  type: "string",
  description:
    "An environment's name, such as production. Every one when left out.",
};
const RANGE = {
  type: "string",
  enum: [...LOG_RANGES],
  description: "How far back. 24h when left out; from and to win over it.",
};
const FROM = {
  type: "string",
  description: "The start, ISO 8601. With to, at most 31 days.",
};
const TO = {
  type: "string",
  description: "The end, ISO 8601, not included. Now when left out.",
};
const VIEW_ID = {
  type: "string",
  description: "The view's id, from list_views.",
};

/** The tools, for a team with logs; accountTools leaves out the writing ones for a read key. */
export function logTools(caller: Caller, request: Request | null): McpTool[] {
  return [
    ...lineTools(caller),
    ...(onCallOn() ? logAlertTools(caller, request) : []),
  ];
}

/** Lines. */
function lineTools(caller: Caller): McpTool[] {
  const db = getDrizzle();
  const window = { range: RANGE, from: FROM, to: TO };
  return [
    {
      name: "search_logs",
      appArg: "appId",
      description:
        "Log lines that match, newest first: each with its time to the nanosecond, level (and the app's label for it), body, service, environment, release, trace and span ids, attributes and pattern. Pages with cursor. get_log reads one with the lines around it.",
      inputSchema: objectSchema({
        appId: APP_ID,
        apps: APPS,
        q: Q,
        environment: ENVIRONMENT,
        ...window,
        cursor: {
          type: "string",
          description: "The cursor the last page gave, for the next one.",
        },
        limit: {
          type: "integer",
          description: "How many, from 1 to 100. Default 50.",
        },
      }),
      run: (args) => searchLogsFor(db, caller, args, Date.now()),
    },
    {
      name: "tail_logs",
      appArg: "appId",
      description:
        "Follows lines as they are written: without after, the newest 50 and a token; with after (the token the last call gave), the lines written since, oldest first, up to 500. A line shows once it has been written for three seconds. Call again with the new after to go on.",
      inputSchema: objectSchema({
        appId: APP_ID,
        apps: APPS,
        q: Q,
        environment: ENVIRONMENT,
        after: {
          type: "string",
          description: "The after the last call gave.",
        },
        limit: {
          type: "integer",
          description: "How many, from 1 to 500.",
        },
      }),
      run: (args) => tailLogsFor(db, caller, args),
    },
    {
      name: "get_log",
      appArg: "appId",
      description:
        "One line by its id, with the 25 lines before and after it from its app and service (oldest first), and the issues whose events carry its trace.",
      inputSchema: objectSchema(
        {
          logId: {
            type: "string",
            description: "The line's id, as search_logs gives it.",
          },
          appId: APP_ID,
        },
        ["logId", "appId"],
      ),
      run: (args) => getLogFor(db, caller, String(args.logId ?? ""), args),
    },
    {
      name: "log_volume",
      appArg: "appId",
      description:
        "Lines per time bucket (60 to 120 buckets over the range) by level: fatal, error, warning, info, debug, trace, with totals.",
      inputSchema: objectSchema({
        appId: APP_ID,
        apps: APPS,
        q: Q,
        environment: ENVIRONMENT,
        ...window,
      }),
      run: (args) => logVolumeFor(db, caller, args, Date.now()),
    },
    {
      name: "log_facets",
      appArg: "appId",
      description:
        "What the matching lines hold: counts by level, app, service and environment, and the 20 commonest attribute keys with their 10 commonest values. With no search, over the newest minutes holding about 100,000 lines (sampled says when older lines were left out); with one, over the whole range. Value counts are approximate.",
      inputSchema: objectSchema({
        appId: APP_ID,
        apps: APPS,
        q: Q,
        environment: ENVIRONMENT,
        ...window,
      }),
      run: (args) => logFacetsFor(db, caller, args, Date.now()),
    },
    {
      name: "log_patterns",
      appArg: "appId",
      description:
        "The commonest patterns of the matching lines (the body with numbers, ids, addresses and quoted strings masked as <*>), most lines first: each with its newest line, first and last seen and its level mix. pattern:<hash> in q finds a pattern's lines; -pattern:<hash> leaves them out.",
      inputSchema: objectSchema({
        appId: APP_ID,
        apps: APPS,
        q: Q,
        environment: ENVIRONMENT,
        ...window,
        limit: {
          type: "integer",
          description: "How many, from 1 to 50. Default 50.",
        },
      }),
      run: (args) => logPatternsFor(db, caller, args, Date.now()),
    },
  ];
}

/**
 * Saved views: a team with errors has them on Issues and Explore, and on
 * Logs with logs (api-logs.ts checks the area).
 */
export function viewTools(caller: Caller): McpTool[] {
  const db = getDrizzle();
  return [
    {
      name: "list_views",
      description:
        "The team's saved views: a name, the search and the filter bar, each with the link that opens it. In one area (logs, issues, explore) or all.",
      inputSchema: objectSchema({
        area: {
          type: "string",
          enum: [...VIEW_AREAS],
          description: "logs, issues or explore. Every area when left out.",
        },
      }),
      run: (args) => listViewsFor(db, caller, args),
    },
    {
      name: "save_view",
      write: true,
      description:
        "Saves a search and filters under a name for the team, or with viewId changes one (filters replaced whole). Up to 100 views in an area. Needs a write key.",
      inputSchema: objectSchema(
        {
          viewId: {
            type: "string",
            description:
              "A view to change, from list_views. A new one when left out.",
          },
          area: {
            type: "string",
            enum: [...VIEW_AREAS],
            description: "logs, issues or explore. Not changed with viewId.",
          },
          name: { type: "string", description: "Up to 80 characters." },
          query: {
            type: "string",
            description:
              "The area's search box as written, in the search language all three share. It must read.",
          },
          filters: {
            type: "object",
            description:
              'The filter bar: apps ("all", "my" or app ids or slugs), environment and range; issues also tab and sort; explore also level, category, field and value.',
          },
        },
        [],
      ),
      run: (args) =>
        args.viewId === undefined || args.viewId === null || args.viewId === ""
          ? createViewFor(db, caller, args, Date.now())
          : updateViewFor(db, caller, String(args.viewId), args, Date.now()),
    },
    {
      name: "remove_view",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Removes a saved view for everyone on the team. Without confirm it changes nothing and answers what it would do: show that to the person, and call again with confirm true only after they say yes. Needs a write key.",
      inputSchema: objectSchema(
        {
          viewId: VIEW_ID,
          confirm: { type: "boolean", description: "true removes it." },
        },
        ["viewId"],
      ),
      run: (args) =>
        removeViewFor(db, caller, String(args.viewId ?? ""), args.confirm),
    },
  ];
}

const RULE_APP_ID = {
  type: "string",
  description: "The app's id or slug, from list_apps.",
};
const RULE_ID = {
  type: "string",
  description: "The rule id, from list_log_alerts.",
};
const int = (description: string) => ({ type: "integer", description });
const bool = (description: string) => ({ type: "boolean", description });
const str = (description: string) => ({ type: "string", description });
const strings = (description: string) => ({
  type: "array",
  items: { type: "string" },
  description,
});

/** The fields of a log rule, all optional: a new rule takes the defaults, a change keeps the rest. */
const LOG_RULE_FIELDS = {
  name: str("The rule's name."),
  pageId: str(
    "The page whose on-call takes the alerts: a status page, or the app's project's on-call page (internal: true in a rule). Default the app's page, else its project's on-call, made with the first rule when the project has no status page.",
  ),
  enabled: bool("Off keeps the rule without alerting."),
  query: { ...Q, description: `The lines it counts. ${Q.description}` },
  kind: {
    type: "string",
    enum: [...LOG_ALERT_KINDS],
    description:
      "match: at least threshold lines in the window; fewer: fewer than threshold; absent: no line at all. Default match.",
  },
  threshold: int("Lines, 1 to 100,000,000. Default 10; not for absent."),
  windowMinutes: int("The window, 1 to 1,440 minutes. Default 5."),
  confirmMinutes: int(
    "How long the condition holds before it fires, 0 to 60 minutes. Default 0, at once.",
  ),
  recoverMinutes: int(
    "How long it is false before the alert resolves, 0 to 60 minutes. Default 5.",
  ),
  environments: strings("Environments a line must be in; empty for any."),
  ownRouting: bool(
    "true sends to destinationIds and memberIds; false to the page's destinations.",
  ),
  repeatMinutes: int("Minutes between repeats while triggered; 0 for none."),
  groupMinutes: int("Minutes in which later alerts join the first; 0 is off."),
  destinationIds: strings("With ownRouting: the team's alert destinations."),
  memberIds: strings("With ownRouting: people in the team to notify."),
  paging: str(
    'Who is paged: "page" (the page\'s escalation policy), "none", or a policy id.',
  ),
};

/** A tool's arguments as a REST body: without the ids the path would carry. */
function bodyOf(args: Record<string, unknown>): Record<string, unknown> {
  const body = { ...args };
  delete body.appId;
  delete body.ruleId;
  delete body.confirm;
  return body;
}

/** An app's log alert rules: a search and a condition that opens an on-call alert. */
function logAlertTools(caller: Caller, request: Request | null): McpTool[] {
  const db = getDrizzle();
  const ref = (args: Record<string, unknown>) => String(args.appId ?? "");
  return [
    {
      name: "list_log_alerts",
      appArg: "appId",
      description:
        "An app's log alert rules, newest first: the search, the condition (at least, fewer than or no lines in a window), on which page, who it pages, and whether it is firing.",
      inputSchema: objectSchema(
        {
          appId: RULE_APP_ID,
          limit: int("How many, from 1 to 100. Default 25."),
          cursor: str("The cursor the last page gave, for the next."),
        },
        ["appId"],
      ),
      run: (args) => listLogAlerts(db, caller, ref(args), args),
    },
    {
      name: "get_log_alert",
      appArg: "appId",
      description:
        "One log alert rule, with its last count and a link to its search.",
      inputSchema: objectSchema({ appId: RULE_APP_ID, ruleId: RULE_ID }, [
        "appId",
        "ruleId",
      ]),
      run: (args) =>
        getLogAlert(db, caller, ref(args), String(args.ruleId ?? "")),
    },
    {
      name: "create_log_alert",
      write: true,
      appArg: "appId",
      description:
        "Makes a log alert rule. Left out, a field takes the default rule's: at least 10 lines in 5 minutes, at once, resolving after 5 quiet minutes, to the page's destinations, paging nobody. Needs a write key.",
      inputSchema: objectSchema({ appId: RULE_APP_ID, ...LOG_RULE_FIELDS }, [
        "appId",
      ]),
      run: (args) =>
        createLogAlert(
          db,
          caller,
          request,
          ref(args),
          bodyOf(args),
          Date.now(),
        ),
    },
    {
      name: "update_log_alert",
      write: true,
      appArg: "appId",
      annotations: { destructiveHint: true },
      description:
        "Changes a log alert rule; what is left out stays. Its condition starts over, and turning it off resolves its alert. Needs a write key.",
      inputSchema: objectSchema(
        { appId: RULE_APP_ID, ruleId: RULE_ID, ...LOG_RULE_FIELDS },
        ["appId", "ruleId"],
      ),
      run: (args) =>
        updateLogAlert(
          db,
          caller,
          request,
          ref(args),
          String(args.ruleId ?? ""),
          bodyOf(args),
          Date.now(),
        ),
    },
    {
      name: "remove_log_alert",
      write: true,
      appArg: "appId",
      annotations: { destructiveHint: true },
      description:
        "Removes a log alert rule and resolves its open alert. Without confirm it changes nothing and answers what it would do: show that to the person, and call again with confirm true only after they say yes. Needs a write key.",
      inputSchema: objectSchema(
        {
          appId: RULE_APP_ID,
          ruleId: RULE_ID,
          confirm: bool("true removes it."),
        },
        ["appId", "ruleId"],
      ),
      run: (args) =>
        removeLogAlert(
          db,
          caller,
          request,
          ref(args),
          String(args.ruleId ?? ""),
          confirmed(args.confirm),
          Date.now(),
        ),
    },
  ];
}
