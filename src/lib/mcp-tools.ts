import { getDrizzle, getSqlite } from "@/db";
import { RULE_MATCHES, RULE_SUBJECTS, SCHEMA_KINDS } from "@/db/schema";
import { budgetTotals, describeBudget, errorBudget } from "./budget";
import {
  ApiError,
  callerPage,
  callerPages,
  deployResource,
  incidentMonitors,
  incidentResource,
  internalArg,
  monitorResource,
  pageResource,
  reminders,
  repeatOf,
  requireWrite,
  timestamp,
  type Caller,
} from "./api";
import { actOnPageAlert, getPageAlert, listPageAlerts } from "./api-alerts";
import { createMonitorFor, postUpdateFor } from "./api-page-items";
import { appsInProject } from "./api-projects";
import {
  appResource,
  applySchema,
  keyApp,
  planSchema,
  schemaHistory,
  schemaResource,
  undoSchema,
  writableApp,
} from "./api-schema";
import { FIELD_TYPES, LIKES, SCHEMA_COLORS } from "./app-schema";
import { auditKey } from "./audit";
import { bumpDataVersion } from "./data-version";
import { recordDeploy } from "./deploys";
import { openIncident, scheduleMaintenance } from "./incident-ops";
import { allIncidents, incidentView } from "./incidents";
import { objectSchema, type McpTool } from "./mcp";
import { accountSetupTools } from "./mcp-tools-account";
import { appAccountTools } from "./mcp-tools-apps";
import { issueTools } from "./mcp-tools-issues";
import { logTools, viewTools } from "./mcp-tools-logs";
import { MONITOR_FIELDS, pageTools } from "./mcp-tools-pages";
import { listArchivedMonitors, listMonitors } from "./monitor-ops";
import { onCallOn } from "./on-call";
import { statusJson } from "./public-feeds";
import { findPageBySlug, type PageWithMonitors } from "./status-data";

/**
 * The tools behind the two MCP endpoints: a public one next to every page
 * that reads, and a keyed one over the account that reads and, with a
 * write key, changes things. Both answer with the API's resources so an
 * agent sees the same shapes a script would.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function budgetLine(page: PageWithMonitors, now: number): string | null {
  const checked = page.monitors.filter((m) => m.type !== "component");
  if (page.uptimeTarget === null || checked.length === 0) return null;
  return describeBudget(
    errorBudget(
      budgetTotals(
        getSqlite(),
        checked.map((m) => m.id),
        now,
      ),
      page.uptimeTarget,
    ),
  );
}

/** monitorIds from the arguments, or checkpointIds, its name before 14 Sep 2026. */
function monitorIdsArg(args: Record<string, unknown>): string[] {
  const ids = args.monitorIds ?? args.checkpointIds;
  return Array.isArray(ids) ? ids.map(String) : [];
}

/** The monitors an incident names: `monitors` with a state each, or plain ids. */
function namedMonitors(args: Record<string, unknown>): {
  monitorIds: string[];
  monitorImpacts?: Record<string, string>;
} {
  if (args.monitors === undefined || args.monitors === null)
    return { monitorIds: monitorIdsArg(args) };
  const named = incidentMonitors(args);
  return {
    monitorIds: named.monitorIds ?? [],
    monitorImpacts: named.monitorImpacts,
  };
}

/** A tool's yes-or-no argument; left out, the default. */
function flag(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean")
    throw new ApiError(400, "Pass true or false.", "bad_request");
  return value;
}

const MONITOR_STATES = {
  type: "array",
  description:
    "Monitors affected, each with the state its row shows while the incident is open. Instead of monitorIds.",
  items: {
    type: "object",
    properties: {
      id: { type: "string", description: "A monitor id." },
      impact: {
        type: "string",
        description: "none, degraded, partial or major.",
        enum: ["none", "degraded", "partial", "major"],
      },
    },
    required: ["id"],
  },
};

const NOTIFY = {
  type: "boolean",
  description: "false posts it without telling subscribers. Default true.",
};

/** What anyone may ask about one page. */
export function publicTools(page: PageWithMonitors): McpTool[] {
  return [
    {
      name: "get_status",
      description: `The current status of ${page.name}: the headline state, every monitor with its state and 24-hour uptime, open incidents and planned maintenance.`,
      inputSchema: objectSchema({}),
      run: () => statusJson(page, Date.now()),
    },
    {
      name: "list_incidents",
      description: `Incidents and maintenance on ${page.name} from the last 30 days, newest first, with every update.`,
      inputSchema: objectSchema({}),
      run: () => {
        const now = Date.now();
        return allIncidents(getDrizzle(), page.id, 100, false, false)
          .filter(
            (i) => i.startedAt > now - 30 * DAY_MS || i.resolvedAt === null,
          )
          .map(incidentResource);
      },
    },
    {
      name: "get_error_budget",
      description: `How ${page.name} is doing over the past 30 days against its uptime target, in one sentence. Empty when the page has no target.`,
      inputSchema: objectSchema({}),
      run: () =>
        budgetLine(page, Date.now()) ?? "This page has no uptime target.",
    },
  ];
}

const PAGE_ID = {
  type: "string",
  description: "The page id, from list_pages.",
};

/**
 * What a key may be shown over the account, asked in `request`: a read key
 * gets no tool that writes.
 */
export function accountTools(
  caller: Caller,
  request: Request | null = null,
): McpTool[] {
  const held = heldTools(caller, request);
  return caller.write ? held : held.filter((t) => !t.write);
}

/** A tool kept out of the list that answers a call with a refusal instead of running. */
export function refused(tool: McpTool, message: string): McpTool {
  return {
    ...tool,
    hidden: true,
    run: () => {
      throw new ApiError(403, message, "read_only");
    },
  };
}

/**
 * accountTools for answering calls: the tools that write stay out of a
 * read caller's list, but a call to one is answered with "This key can only
 * read." rather than as an unknown tool.
 */
export function callableTools(
  caller: Caller,
  request: Request | null = null,
): McpTool[] {
  const held = heldTools(caller, request);
  return caller.write
    ? held
    : held.map((t) => (t.write ? refused(t, "This key can only read.") : t));
}

/** Every tool the caller's account and token reach, whether or not it can write. */
function heldTools(caller: Caller, request: Request | null): McpTool[] {
  const db = getDrizzle();
  const page = (args: Record<string, unknown>) =>
    callerPage(caller, String(args.pageId ?? ""));
  const write = () => requireWrite(caller);
  const onCall = onCallOn();
  // A read key is shown only what it can call, as the docs say.
  const tools: McpTool[] = [
    {
      name: "list_pages",
      description:
        "Every status page this key reaches, with ids and addresses.",
      inputSchema: objectSchema({}),
      run: () => callerPages(caller).map(pageResource),
    },
    {
      name: "get_status",
      description:
        "The current status of a page: headline state, monitors, open incidents, planned maintenance, and the past 30 days against the uptime target.",
      inputSchema: objectSchema({ pageId: PAGE_ID }, ["pageId"]),
      run: (args) => {
        const p = page(args);
        const full = findPageBySlug(p.slug);
        if (!full) throw new ApiError(404, "No such page.", "not_found");
        const now = Date.now();
        return { ...statusJson(full, now), errorBudget: budgetLine(full, now) };
      },
    },
    {
      name: "list_monitors",
      aliases: ["list_checkpoints"],
      description:
        "The monitors on a page with their type, target, state and last result. archived true lists the archived ones instead.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          archived: {
            type: "boolean",
            description: "List the archived monitors instead, latest first.",
          },
        },
        ["pageId"],
      ),
      run: (args) => {
        const p = page(args);
        const now = Date.now();
        return (
          args.archived === true
            ? listArchivedMonitors(db, p.id)
            : listMonitors(db, p.id)
        ).map((m) => monitorResource(m, caller, now));
      },
    },
    {
      name: "create_monitor",
      aliases: ["create_checkpoint"],
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Adds a monitor. type is http (needs url), tcp (host, port), dns (host, dnsType, dnsExpect), ping (host), certificate (host, port, warnDays), domain (host, warnDays), heartbeat (periodMinutes, graceMinutes) or component. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          ...MONITOR_FIELDS,
        },
        ["pageId", "type"],
      ),
      run: (args) => {
        write();
        const { pageId, ...body } = args;
        return createMonitorFor(caller, request, String(pageId ?? ""), body);
      },
    },
    {
      name: "list_incidents",
      description:
        "Incidents and maintenance on a page, newest first, with every update.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          open: { type: "boolean", description: "Only what is still open." },
        },
        ["pageId"],
      ),
      run: (args) => {
        const p = page(args);
        return allIncidents(db, p.id, 100, Boolean(args.open)).map(
          incidentResource,
        );
      },
    },
    {
      name: "open_incident",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Opens an incident on a page and tells its subscribers, unless notify is false. status is investigating, identified or monitoring; impact is none, degraded, partial or major. Each monitor can get a state of its own through monitors; the incident's impact is then the worst of them. startedAt backdates it; with resolvedAt as well it is filed as over and nobody is told. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          title: {
            type: "string",
            description: "What is wrong, in a few words.",
          },
          status: {
            type: "string",
            description: "investigating, identified or monitoring.",
            enum: ["investigating", "identified", "monitoring"],
          },
          impact: {
            type: "string",
            description: "none, degraded, partial or major.",
            enum: ["none", "degraded", "partial", "major"],
          },
          message: { type: "string", description: "The first update." },
          monitorIds: {
            type: "array",
            description:
              "Monitor ids affected, each in the incident's impact. Empty means the whole page.",
            items: { type: "string" },
          },
          monitors: MONITOR_STATES,
          startedAt: {
            type: "string",
            description:
              "When it began, ISO 8601, up to a year back. Default now.",
          },
          resolvedAt: {
            type: "string",
            description:
              "When it ended, ISO 8601, for one entered after it was over. Nobody is told.",
          },
          notify: NOTIFY,
          // On-call only, so the tool reads as before for everyone else.
          ...(onCall
            ? {
                internal: {
                  type: "boolean",
                  description:
                    "true keeps it off the page and tells nobody, until it is published in the dashboard or through the API.",
                },
              }
            : {}),
        },
        ["pageId", "title"],
      ),
      run: (args) => {
        write();
        const p = page(args);
        const named = namedMonitors(args);
        const result = openIncident(
          db,
          p,
          {
            title: String(args.title ?? ""),
            status: String(args.status ?? "investigating"),
            impact: String(args.impact ?? "partial"),
            message: String(args.message ?? ""),
            monitorIds: named.monitorIds,
            monitorImpacts: named.monitorImpacts,
            startedAt: timestamp(args.startedAt, "startedAt"),
            resolvedAt: timestamp(args.resolvedAt, "resolvedAt"),
            notify: flag(args.notify, true),
            internal: internalArg(caller, args.internal),
          },
          Date.now(),
        );
        if ("error" in result)
          throw new ApiError(400, result.error, "bad_request");
        auditKey(
          caller,
          request,
          "incident.opened",
          {
            type: "incident",
            id: result.incident.id,
            label: result.incident.title,
          },
          p.name,
        );
        const view = incidentView(db, result.incident.id);
        return view ? incidentResource(view) : null;
      },
    },
    {
      name: "schedule_maintenance",
      write: true,
      annotations: { openWorldHint: true },
      description:
        'Plans a maintenance window and tells subscribers, unless notify is false (then they hear nothing about it, at the start or the end). Times are ISO 8601. remind picks the reminders subscribers get before it starts: "day", "hour" (the default), both, or [] for none. repeat makes it repeat weekly, monthly or monthly-weekday in timezone; each window after the first is planned a week before it starts. Needs a write key.',
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          title: { type: "string", description: "What is being done." },
          startsAt: {
            type: "string",
            description: "When it starts, ISO 8601.",
          },
          endsAt: {
            type: "string",
            description: "When it ends, ISO 8601, within 7 days of the start.",
          },
          message: { type: "string", description: "The notice." },
          monitorIds: {
            type: "array",
            description: "Monitor ids covered. Empty means the whole page.",
            items: { type: "string" },
          },
          notify: {
            type: "boolean",
            description:
              "false keeps subscribers out of it, at the start and the end. Default true.",
          },
          remind: {
            type: "array",
            description:
              'Reminders before it starts: "day", "hour". Default ["hour"].',
            items: { type: "string", enum: ["day", "hour"] },
          },
          repeat: {
            type: "string",
            description:
              "weekly (the same weekday), monthly (the same date) or monthly-weekday (the second Tuesday). Left out, it happens once.",
            enum: ["weekly", "monthly", "monthly-weekday"],
          },
          timezone: {
            type: "string",
            description:
              "With repeat: the IANA zone its time repeats in, e.g. Europe/Copenhagen. Default UTC.",
          },
        },
        ["pageId", "title", "startsAt", "endsAt"],
      ),
      run: (args) => {
        write();
        const p = page(args);
        const result = scheduleMaintenance(
          db,
          p,
          {
            title: String(args.title ?? ""),
            startsAt: Date.parse(String(args.startsAt ?? "")),
            endsAt: Date.parse(String(args.endsAt ?? "")),
            message: String(args.message ?? ""),
            monitorIds: monitorIdsArg(args),
            quiet: !flag(args.notify, true),
            remind: reminders(args),
            repeat: repeatOf(args),
          },
          Date.now(),
        );
        if ("error" in result)
          throw new ApiError(400, result.error, "bad_request");
        auditKey(
          caller,
          request,
          "maintenance.scheduled",
          {
            type: "incident",
            id: result.incident.id,
            label: result.incident.title,
          },
          p.name,
        );
        const view = incidentView(db, result.incident.id);
        return view ? incidentResource(view) : null;
      },
    },
    {
      name: "post_update",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Posts an update on an incident and tells subscribers, unless notify is false. status resolved closes an incident; completed ends a maintenance window now. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          incidentId: {
            type: "string",
            description: "The incident id, from list_incidents.",
          },
          status: {
            type: "string",
            description:
              "investigating, identified, monitoring or resolved; completed ends a maintenance window.",
            enum: [
              "investigating",
              "identified",
              "monitoring",
              "resolved",
              "completed",
            ],
          },
          message: {
            type: "string",
            description: "The update. Not needed to end a maintenance window.",
          },
          notify: NOTIFY,
        },
        ["pageId", "incidentId"],
      ),
      run: (args) => {
        write();
        return postUpdateFor(
          caller,
          request,
          String(args.pageId ?? ""),
          String(args.incidentId ?? ""),
          { ...args, notify: flag(args.notify, true) },
        );
      },
    },
    {
      name: "record_deploy",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Marks a deploy on the page's response-time chart. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          version: { type: "string", description: "A version, tag or commit." },
          url: { type: "string", description: "Where the release lives." },
          note: { type: "string", description: "A line about it." },
        },
        ["pageId", "version"],
      ),
      run: (args) => {
        write();
        const p = page(args);
        const result = recordDeploy(
          db,
          p.id,
          {
            version: String(args.version ?? ""),
            url: args.url === undefined ? null : String(args.url),
            note: args.note === undefined ? null : String(args.note),
          },
          Date.now(),
        );
        if ("error" in result)
          throw new ApiError(400, result.error, "bad_request");
        // As the REST route does: the cached long ranges draw the marker.
        bumpDataVersion();
        auditKey(
          caller,
          request,
          "deploy.marked",
          {
            type: "deploy",
            id: result.deploy.id,
            label: result.deploy.version,
          },
          p.name,
        );
        return deployResource(result.deploy);
      },
    },
    ...pageTools(caller, request),
    ...(onCall ? alertTools(caller, request) : []),
    ...schemaTools(caller, request),
    ...issueTools(caller, request),
    ...viewTools(caller),
    ...logTools(caller, request),
    ...appAccountTools(caller, request),
    ...accountSetupTools(caller, request),
  ];
  // A token held to one app reaches no page and nothing of the team's
  // beyond it: the app's own tools, and list_apps to find it.
  return caller.oauth?.appId
    ? tools.filter((t) => t.appArg || t.name === "list_apps")
    : tools;
}

const APP_ID = {
  type: "string",
  description: "The app's id or slug, from list_apps.",
};

/** One change to an app's schema. */
const SCHEMA_CHANGE = {
  type: "object",
  properties: {
    op: {
      type: "string",
      enum: [
        "keep",
        "set",
        "move",
        "merge",
        "unmerge",
        "remove",
        "add_rule",
        "move_rule",
        "remove_rule",
      ],
      description:
        "keep, set, move, merge, unmerge or remove a level, category or field; add_rule, move_rule or remove_rule.",
    },
    kind: {
      type: "string",
      enum: [...SCHEMA_KINDS],
      description: "level, category or field; every op but the rule ones.",
    },
    key: {
      type: "string",
      description:
        "The value as events carry it: a level, a category or a tag key.",
    },
    label: {
      type: "string",
      description: "set: the name shown. Empty shows the key.",
    },
    color: {
      type: "string",
      enum: [...SCHEMA_COLORS, ""],
      description: "set, level or category. Empty for the default.",
    },
    like: {
      type: "string",
      enum: [...LIKES],
      description: "set, level: the severity range it ranks in.",
    },
    severity: {
      type: "integer",
      description: "set, level: 1 to 24, inside the range of like.",
    },
    hidden: {
      type: "boolean",
      description: "set, category: left out of filters and lists.",
    },
    owner: {
      type: "string",
      description: "set, category: a team member's email. Empty for none.",
    },
    type: {
      type: "string",
      enum: [...FIELD_TYPES],
      description: "set, field: text or number.",
    },
    unit: {
      type: "string",
      description: "set, field: what a number counts, such as ms.",
    },
    filterable: {
      type: "boolean",
      description: "set, field: a filter in Explore and a search on Issues.",
    },
    position: {
      type: "integer",
      description: "move, move_rule, add_rule: the place, from 0.",
    },
    into: {
      type: "string",
      description: "merge: the key of its kind it reads as from then on.",
    },
    id: {
      type: "string",
      description: "move_rule, remove_rule: the rule id, from get_app_schema.",
    },
    rule: {
      type: "object",
      description:
        "add_rule: what it tests and the level, category or both it sets.",
      properties: {
        subject: { type: "string", enum: [...RULE_SUBJECTS] },
        tagKey: { type: "string", description: "The tag, for subject tag." },
        match: { type: "string", enum: [...RULE_MATCHES] },
        value: { type: "string" },
        level: { type: "string" },
        category: { type: "string" },
      },
      required: ["subject", "value"],
    },
  },
  required: ["op"],
};

/** Errors: the apps a key reaches and their schemas, for teams that have errors. */
function schemaTools(caller: Caller, request: Request | null): McpTool[] {
  const db = getDrizzle();
  return [
    {
      name: "list_apps",
      description:
        "The apps this key reaches, each a service that sends errors, with its id and slug. With project, only that project's.",
      inputSchema: objectSchema({
        project: {
          type: "string",
          description: "A project's id or slug, from list_projects.",
        },
      }),
      run: (args) => appsInProject(db, caller, args.project).map(appResource),
    },
    {
      name: "get_app_schema",
      appArg: "appId",
      description:
        "An app's levels, categories and fields and the rules that sort its events into them, with the schema's version.",
      inputSchema: objectSchema({ appId: APP_ID }, ["appId"]),
      run: (args) =>
        schemaResource(db, keyApp(db, caller, String(args.appId ?? ""))),
    },
    {
      name: "list_schema_changes",
      appArg: "appId",
      description:
        "An app's schema changes, newest first: who made each, how, what it did, and whether it was undone.",
      inputSchema: objectSchema(
        {
          appId: APP_ID,
          limit: {
            type: "integer",
            description: "How many, from 1 to 100. Default 20.",
          },
        },
        ["appId"],
      ),
      run: (args) =>
        schemaHistory(
          db,
          keyApp(db, caller, String(args.appId ?? "")),
          args.limit,
        ),
    },
    {
      name: "plan_schema_change",
      appArg: "appId",
      write: true,
      description:
        "Checks changes to an app's schema without making them, and answers with what each would do, any warnings and a handle for apply_schema_change. Give either changes, or a whole schema as desired (levels, categories, fields, rules) for the server to work out the changes; prune also removes kept values it leaves out. Show the result to the person; when confirm is true (a merge or a remove), apply it only after they say yes. Needs a write key.",
      inputSchema: objectSchema(
        {
          appId: APP_ID,
          changes: {
            type: "array",
            description:
              "Up to 50 changes, made in order as one. Setting anything on a seen value keeps it.",
            items: SCHEMA_CHANGE,
          },
          desired: {
            type: "object",
            description:
              'A whole schema: {"levels": {"payment-failed": {"like": "error"}}, "categories": {"billing": {"label": "Billing"}}, "fields": {"route": {"filterable": true}}, "rules": [...]}, each value with only the settings to set.',
          },
          prune: {
            type: "boolean",
            description:
              "With desired: also remove kept values and rules it leaves out.",
          },
        },
        ["appId"],
      ),
      run: (args) =>
        planSchema(
          db,
          caller,
          writableApp(db, caller, String(args.appId ?? "")),
          { changes: args.changes, desired: args.desired, prune: args.prune },
          Date.now(),
        ),
    },
    {
      name: "apply_schema_change",
      appArg: "appId",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Makes the changes plan_schema_change checked, by its handle, within 15 minutes and if the schema has not changed since. Needs a write key.",
      inputSchema: objectSchema(
        {
          appId: APP_ID,
          handle: {
            type: "string",
            description: "The handle plan_schema_change gave.",
          },
        },
        ["appId", "handle"],
      ),
      run: (args) =>
        applySchema(
          db,
          caller,
          request,
          writableApp(db, caller, String(args.appId ?? "")),
          args.handle,
          "mcp",
          Date.now(),
        ),
    },
    {
      name: "undo_schema_change",
      appArg: "appId",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Undoes an applied change by its id, from list_schema_changes or apply_schema_change, if nothing it touched has changed since; the undo is a change of its own. Needs a write key.",
      inputSchema: objectSchema(
        {
          appId: APP_ID,
          changeId: {
            type: "string",
            description:
              "The change id, from list_schema_changes or apply_schema_change.",
          },
        },
        ["appId", "changeId"],
      ),
      run: (args) =>
        undoSchema(
          db,
          caller,
          request,
          writableApp(db, caller, String(args.appId ?? "")),
          String(args.changeId ?? ""),
          "mcp",
          Date.now(),
        ),
    },
  ];
}

const ALERT_ID = {
  type: "string",
  description: "The alert id, from list_alerts.",
};

/** On-call: a page's alerts, for teams that have it. */
function alertTools(caller: Caller, request: Request | null): McpTool[] {
  const act = (
    name: string,
    verb: "acknowledge" | "resolve",
    description: string,
  ): McpTool => ({
    name,
    write: true,
    // They change an alert in place, and tell Slack and whoever was paged.
    annotations: { destructiveHint: true, openWorldHint: true },
    description,
    inputSchema: objectSchema(
      {
        pageId: PAGE_ID,
        alertId: ALERT_ID,
        note: {
          type: "string",
          description: "A line for the alert's timeline.",
        },
      },
      ["pageId", "alertId"],
    ),
    run: (args) =>
      actOnPageAlert(
        caller,
        request,
        String(args.pageId ?? ""),
        String(args.alertId ?? ""),
        verb,
        typeof args.note === "string" && args.note.trim() !== ""
          ? args.note
          : null,
      ),
  });
  return [
    {
      name: "list_alerts",
      description:
        "A page's open alerts, triggered first, or its resolved ones with status resolved.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          status: {
            type: "string",
            description: "open (the default) or resolved.",
            enum: ["open", "resolved"],
          },
        },
        ["pageId"],
      ),
      run: (args) =>
        listPageAlerts(caller, String(args.pageId ?? ""), args.status),
    },
    {
      name: "get_alert",
      description: "One alert with what its sender said and its timeline.",
      inputSchema: objectSchema({ pageId: PAGE_ID, alertId: ALERT_ID }, [
        "pageId",
        "alertId",
      ]),
      run: (args) =>
        getPageAlert(
          caller,
          String(args.pageId ?? ""),
          String(args.alertId ?? ""),
        ),
    },
    act(
      "acknowledge_alert",
      "acknowledge",
      "Acknowledges a triggered alert, which stops its repeats. Needs a write key.",
    ),
    act(
      "resolve_alert",
      "resolve",
      "Resolves an open alert. Needs a write key.",
    ),
    {
      name: "snooze_alert",
      write: true,
      annotations: { destructiveHint: true, openWorldHint: true },
      description:
        "Snoozes an open alert: nobody is paged or reminded until the minutes run out, when it is triggered again if still open. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          alertId: ALERT_ID,
          minutes: {
            type: "integer",
            description: "How long, from 1 to 10080 (a week).",
          },
          note: {
            type: "string",
            description: "A line for the alert's timeline.",
          },
        },
        ["pageId", "alertId", "minutes"],
      ),
      run: (args) =>
        actOnPageAlert(
          caller,
          request,
          String(args.pageId ?? ""),
          String(args.alertId ?? ""),
          "snooze",
          typeof args.note === "string" && args.note.trim() !== ""
            ? args.note
            : null,
          args.minutes,
        ),
    },
  ];
}
