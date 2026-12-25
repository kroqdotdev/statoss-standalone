import { getDrizzle } from "@/db";
import { ISSUE_PRIORITIES, ISSUE_THROTTLES } from "@/db/schema";
import type { Caller } from "./api";
import {
  addAppKey,
  confirmed,
  createAlertRule,
  createAppFor,
  getAlertRule,
  getApp,
  listAlertRules,
  listAppKeys,
  removeAlertRule,
  removeAppFor,
  revokeAppKey,
  updateAlertRule,
  updateAppFor,
  updateAppKey,
} from "./api-apps";
import {
  applyDashboardChange,
  DASHBOARD_OPS,
  getDashboard,
  listDashboards,
  planDashboardChange,
} from "./api-dashboards";
import { onCallNow } from "./api-on-call";
import { WIDGET_KINDS } from "@/db/schema";
import { RANGES } from "./filters";
import { EVENT_MINUTES } from "./issue-alerts";
import { objectSchema, type McpTool } from "./mcp";
import { onCallOn } from "./on-call";
import { GROUP_BYS, MEASURES, WIDGET_SEARCH } from "./widgets";

/**
 * MCP tools for apps and their keys, issue alert rules, dashboards and
 * who is on call (step 17). Each answers with what the REST call answers,
 * from the same module. A tool that works within one app names the
 * argument that says which in `appArg`, so the per-app address can fix it.
 */

const APP_ID = {
  type: "string",
  description: "The app's id or slug, from list_apps.",
};
const LIMIT = {
  type: "integer",
  description: "How many, from 1 to 100. Default 25.",
};
const CURSOR = {
  type: "string",
  description: "The cursor the last page gave, for the next.",
};
const CONFIRM = {
  type: "boolean",
  description:
    "true goes ahead. Left out, the answer says what it would do and nothing changes; show that to the person first.",
};
const RULE_ID = {
  type: "string",
  description: "The rule id, from list_alert_rules.",
};
const DASHBOARD_ID = {
  type: "string",
  description: "The dashboard id, from list_dashboards.",
};

const str = (description: string, extra: Record<string, unknown> = {}) => ({
  type: "string",
  description,
  ...extra,
});
const bool = (description: string) => ({ type: "boolean", description });
const int = (description: string) => ({ type: "integer", description });
const strings = (description: string) => ({
  type: "array",
  description,
  items: { type: "string" },
});

/** What protects a key that sits in a web page. */
const KEY_PROTECTION = {
  allowedWebsites: strings(
    "Host names the key may be used from, with a leading *. for the sites below one (example.com, *.example.com); up to 50. Intake refuses a request whose Origin or Referer names another host and takes one with neither. Empty allows any website.",
  ),
  ratePerMinute: int("Events a minute the key may send, 10 to 1200."),
};

/** The fields of a rule, all optional: a new rule takes the defaults, a change keeps the rest. */
const RULE_FIELDS = {
  name: str("The rule's name."),
  pageId: str(
    "The page whose on-call takes the alerts: a status page, or the app's project's on-call page (internal: true in a rule). Default the app's page, else its project's on-call, made with the first rule when the project has no status page.",
  ),
  enabled: bool("Off keeps the rule without alerting."),
  onNew: bool("Alert on a new issue. Default true for a new rule."),
  onRegressed: bool("Alert on a regression. Default true for a new rule."),
  onEscalating: bool(
    "Alert when an issue escalates: an hour with at least 50 events and ten times its hourly average.",
  ),
  eventCount: int(
    "Alert when an issue takes so many events in eventMinutes; 0 is off.",
  ),
  eventMinutes: int(
    `The minutes eventCount is counted over: ${EVENT_MINUTES.join(", ")}.`,
  ),
  minPriority: str("The issue's priority at least this.", {
    enum: [...ISSUE_PRIORITIES],
  }),
  minLevel: str(
    "The event's level at least this: debug, info, warning, error or fatal. Null for any.",
  ),
  environments: strings("Environments an event must be in; empty for any."),
  release: str(
    "The release an event must name; ending in * matches the start. Null for any.",
  ),
  tags: {
    type: "array",
    description: "Tags an event must all have.",
    items: {
      type: "object",
      properties: { key: { type: "string" }, value: { type: "string" } },
      required: ["key", "value"],
    },
  },
  categories: strings(
    "Category keys, one of which the issue's category must read as; empty for any.",
  ),
  throttle: str(
    "How often one issue may alert: once per release and once per regression, or at most every 30, 60, 1440 or 10080 minutes.",
    { enum: [...ISSUE_THROTTLES] },
  ),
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

/** The fields of a widget for add_widget and change_widget. */
const WIDGET_CHANGE = {
  type: "object",
  properties: {
    op: { type: "string", enum: [...DASHBOARD_OPS] },
    name: str("create_dashboard, rename: the dashboard's name."),
    widgetId: str(
      "change_widget, move_widget, remove_widget: the widget id, from get_dashboard.",
    ),
    kind: str("add_widget, change_widget: what it shows.", {
      enum: [...WIDGET_KINDS],
    }),
    title: str("The widget's title; empty for the name its query gives it."),
    width: str("half or full.", { enum: ["half", "full"] }),
    body: str("text widgets: the text."),
    query: {
      type: "object",
      description:
        "What it counts: apps (ids; empty for every app), measure, groupBy, field (for groupBy field), levels, categories, fields ([{key, value}]) and text.",
      properties: {
        apps: { type: "array", items: { type: "string" } },
        measure: { type: "string", enum: [...MEASURES] },
        groupBy: { type: "string", enum: [...GROUP_BYS] },
        field: { type: "string" },
        levels: { type: "array", items: { type: "string" } },
        categories: { type: "array", items: { type: "string" } },
        fields: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              value: { type: "string" },
            },
          },
        },
        text: { type: "string" },
        search: { type: "string", description: WIDGET_SEARCH },
      },
    },
    position: int("move_widget: the place to move to, from 0."),
    direction: str("move_widget, instead of position: up or down.", {
      enum: ["up", "down"],
    }),
  },
  required: ["op"],
};

const db = () => getDrizzle();
const ref = (args: Record<string, unknown>) => String(args.appId ?? "");

/** A tool's arguments as a REST body: without the ids the path would carry. */
function bodyOf(args: Record<string, unknown>): Record<string, unknown> {
  const body = { ...args };
  delete body.appId;
  delete body.ruleId;
  return body;
}

/** Apps and their keys. */
function appTools(caller: Caller, request: Request | null): McpTool[] {
  return [
    {
      name: "get_app",
      appArg: "appId",
      description:
        "One app: its name, slug, platform, page, DSN (null for a read key), and when it first and last sent an event.",
      inputSchema: objectSchema({ appId: APP_ID }, ["appId"]),
      run: (args) => getApp(db(), caller, ref(args)),
    },
    {
      name: "create_app",
      write: true,
      description:
        "Makes an app with its first key and answers with its DSN. Owner and admins' keys only. Needs a write key.",
      inputSchema: objectSchema(
        {
          name: str("The app's name."),
          platform: str(
            "What the setup snippet is for: javascript, node, nextjs, react, python, go, php or ruby.",
          ),
          pageId: str(
            "The status page it shows on, from list_pages. A key held to a page uses that page.",
          ),
          projectId: str(
            "The project it goes in, from list_projects; its page must be in it. Left out, its page's project, else a new one.",
          ),
          repository: str(
            "The GitHub repository its code is in, as owner/name.",
          ),
        },
        ["name"],
      ),
      run: (args) => createAppFor(db(), caller, request, args, Date.now()),
    },
    {
      name: "update_app",
      write: true,
      appArg: "appId",
      annotations: { destructiveHint: true },
      description:
        "Changes an app's name, slug, platform, page, project, errorsShare or repository; what is left out stays. Needs a write key.",
      inputSchema: objectSchema(
        {
          appId: APP_ID,
          name: str("The new name."),
          slug: str(
            "Lowercase letters, digits and dashes, unique in the team.",
          ),
          platform: str("The platform, or empty for none."),
          pageId: str(
            "The page it shows on, or empty for none. One in another project takes the app to that project.",
          ),
          projectId: str(
            "The project to move it to, from list_projects. Its page stays only if the page is in that project too.",
          ),
          errorsShare: int(
            "The percent of the team's monthly errors the app may use, 1 to 100 (50 unless set). Past it intake refuses the app's errors until the month turns.",
          ),
          repository: str(
            "The GitHub repository its code is in, as owner/name, or empty for none.",
          ),
        },
        ["appId"],
      ),
      run: (args) =>
        updateAppFor(db(), caller, request, ref(args), bodyOf(args)),
    },
    {
      name: "remove_app",
      write: true,
      appArg: "appId",
      annotations: { destructiveHint: true },
      description:
        "Removes an app with its keys, alert rules and issues. Without confirm it only says what would go. Needs a write key.",
      inputSchema: objectSchema({ appId: APP_ID, confirm: CONFIRM }, ["appId"]),
      run: (args) =>
        removeAppFor(
          db(),
          caller,
          request,
          ref(args),
          confirmed(args.confirm),
          Date.now(),
        ),
    },
    {
      name: "list_app_keys",
      write: true,
      appArg: "appId",
      description:
        "An app's DSN keys, newest first, the revoked ones too, each with its DSN. Needs a write key.",
      inputSchema: objectSchema(
        { appId: APP_ID, limit: LIMIT, cursor: CURSOR },
        ["appId"],
      ),
      run: (args) => listAppKeys(db(), caller, ref(args), args),
    },
    {
      name: "add_app_key",
      write: true,
      appArg: "appId",
      description:
        "Adds a DSN key to an app, up to 10 live ones. A key for a web page can be given its allowed websites and a lower rate at once. Needs a write key.",
      inputSchema: objectSchema(
        {
          appId: APP_ID,
          label: str("What the key is for."),
          ...KEY_PROTECTION,
        },
        ["appId"],
      ),
      run: (args) =>
        addAppKey(db(), caller, request, ref(args), args, Date.now()),
    },
    {
      name: "update_app_key",
      write: true,
      appArg: "appId",
      description:
        "Protects a key that sits in a web page, where anyone can read it: its allowed websites and its events a minute. What is left out stays. A revoked key cannot be changed. Needs a write key.",
      inputSchema: objectSchema(
        {
          appId: APP_ID,
          key: str("The key, from list_app_keys."),
          ...KEY_PROTECTION,
        },
        ["appId", "key"],
      ),
      run: (args) =>
        updateAppKey(
          db(),
          caller,
          request,
          ref(args),
          String(args.key ?? ""),
          bodyOf(args),
        ),
    },
    {
      name: "revoke_app_key",
      write: true,
      appArg: "appId",
      annotations: { destructiveHint: true },
      description:
        "Revokes a DSN key: intake refuses events sent with it from then on. The last live key stays. Without confirm it only says what it would do. Needs a write key.",
      inputSchema: objectSchema(
        {
          appId: APP_ID,
          key: str("The key, from list_app_keys."),
          confirm: CONFIRM,
        },
        ["appId", "key"],
      ),
      run: (args) =>
        revokeAppKey(
          db(),
          caller,
          request,
          ref(args),
          String(args.key ?? ""),
          confirmed(args.confirm),
          Date.now(),
        ),
    },
  ];
}

/** Issue alert rules: on-call alerts, for teams with on-call. */
function ruleTools(caller: Caller, request: Request | null): McpTool[] {
  return [
    {
      name: "list_alert_rules",
      appArg: "appId",
      description:
        "An app's issue alert rules, newest first: when each alerts, on which page, and who it pages.",
      inputSchema: objectSchema(
        { appId: APP_ID, limit: LIMIT, cursor: CURSOR },
        ["appId"],
      ),
      run: (args) => listAlertRules(db(), caller, ref(args), args),
    },
    {
      name: "get_alert_rule",
      appArg: "appId",
      description: "One issue alert rule.",
      inputSchema: objectSchema({ appId: APP_ID, ruleId: RULE_ID }, [
        "appId",
        "ruleId",
      ]),
      run: (args) =>
        getAlertRule(db(), caller, ref(args), String(args.ruleId ?? "")),
    },
    {
      name: "create_alert_rule",
      write: true,
      appArg: "appId",
      description:
        "Makes an issue alert rule. Left out, a field takes the default rule's: new and regressed high-priority issues, once per release, to the page's destinations, paging nobody. Needs a write key.",
      inputSchema: objectSchema({ appId: APP_ID, ...RULE_FIELDS }, ["appId"]),
      run: (args) =>
        createAlertRule(
          db(),
          caller,
          request,
          ref(args),
          bodyOf(args),
          Date.now(),
        ),
    },
    {
      name: "update_alert_rule",
      write: true,
      appArg: "appId",
      annotations: { destructiveHint: true },
      description:
        "Changes an issue alert rule; what is left out stays. Needs a write key.",
      inputSchema: objectSchema(
        { appId: APP_ID, ruleId: RULE_ID, ...RULE_FIELDS },
        ["appId", "ruleId"],
      ),
      run: (args) =>
        updateAlertRule(
          db(),
          caller,
          request,
          ref(args),
          String(args.ruleId ?? ""),
          bodyOf(args),
        ),
    },
    {
      name: "remove_alert_rule",
      write: true,
      appArg: "appId",
      annotations: { destructiveHint: true },
      description:
        "Removes an issue alert rule and resolves its open alerts; their issues stay as they are. Without confirm it only says what it would do. Needs a write key.",
      inputSchema: objectSchema(
        { appId: APP_ID, ruleId: RULE_ID, confirm: CONFIRM },
        ["appId", "ruleId"],
      ),
      run: (args) =>
        removeAlertRule(
          db(),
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

/** The team's own dashboards and their widgets. */
function dashboardTools(caller: Caller, request: Request | null): McpTool[] {
  return [
    {
      name: "list_dashboards",
      description:
        "The team's own dashboards, newest first, each with how many widgets it holds.",
      inputSchema: objectSchema({ limit: LIMIT, cursor: CURSOR }),
      run: (args) => listDashboards(db(), caller, args),
    },
    {
      name: "get_dashboard",
      description:
        "A dashboard with its widgets in order: each one's kind, title, width and query. With data, each widget's numbers over the range.",
      inputSchema: objectSchema(
        {
          dashboardId: DASHBOARD_ID,
          data: bool("true adds each widget's numbers."),
          range: str("With data: how far back. Default 14d.", {
            enum: [...RANGES],
          }),
          environment: str("With data: one environment's events only."),
        },
        ["dashboardId"],
      ),
      run: (args) =>
        getDashboard(
          db(),
          caller,
          String(args.dashboardId ?? ""),
          args,
          Date.now(),
        ),
    },
    {
      name: "plan_dashboard_change",
      write: true,
      description:
        "Checks changes to a dashboard without making them, and answers with what each would do and a handle for apply_dashboard_change. Give dashboardId and changes, or, for a new dashboard, changes that start with create_dashboard. Show the result to the person; when confirm is true (a removal), apply it only after they say yes. Needs a write key.",
      inputSchema: objectSchema(
        {
          dashboardId: DASHBOARD_ID,
          changes: {
            type: "array",
            description: "Up to 50 changes, made in order as one.",
            items: WIDGET_CHANGE,
          },
        },
        ["changes"],
      ),
      run: (args) =>
        planDashboardChange(
          db(),
          caller,
          { dashboardId: args.dashboardId, changes: args.changes },
          Date.now(),
        ),
    },
    {
      name: "apply_dashboard_change",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Makes the changes plan_dashboard_change checked, by its handle, within 15 minutes and if the dashboard has not changed since. Needs a write key.",
      inputSchema: objectSchema(
        {
          handle: str("The handle plan_dashboard_change gave."),
        },
        ["handle"],
      ),
      run: (args) =>
        applyDashboardChange(db(), caller, request, args.handle, Date.now()),
    },
  ];
}

/**
 * The tools of this module a caller gets: apps and dashboards with errors,
 * alert rules with errors and on-call, who is on call with on-call.
 */
export function appAccountTools(
  caller: Caller,
  request: Request | null,
): McpTool[] {
  const errors = true;
  const onCall = onCallOn();
  return [
    ...(errors ? appTools(caller, request) : []),
    ...(errors && onCall ? ruleTools(caller, request) : []),
    ...(errors ? dashboardTools(caller, request) : []),
    ...(onCall
      ? [
          {
            name: "get_on_call",
            description:
              "Who is on call now for a page: each of the team's schedules with whoever is on call and until when, and each policy that pages for the page, level by level, with who it would page now.",
            inputSchema: objectSchema(
              { pageId: str("The page id, from list_pages.") },
              ["pageId"],
            ),
            run: (args: Record<string, unknown>) =>
              onCallNow(db(), caller, String(args.pageId ?? ""), Date.now()),
          } satisfies McpTool,
        ]
      : []),
  ];
}
