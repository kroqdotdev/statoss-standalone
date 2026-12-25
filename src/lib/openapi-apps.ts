import {
  ALERT_SEVERITIES,
  ALERT_STATUSES,
  ALERT_VIAS,
  ISSUE_PRIORITIES,
  ISSUE_THROTTLES,
  WIDGET_WIDTHS,
} from "@/db/schema";
import { SNOOZE_MAX_MINUTES } from "./alert-records";
import { DASHBOARD_OPS } from "./api-dashboards";
import { PLATFORMS } from "./apps";
import { WIDGET_KINDS } from "@/db/schema";
import { RANGES } from "./filters";
import { EVENT_MINUTES } from "./issue-alerts";
import { GROUP_CHOICES, REPEAT_CHOICES } from "./on-call";
import { GROUP_BYS, MEASURES, WIDGET_SEARCH } from "./widgets";

/**
 * The OpenAPI paths and shapes of step 17's apps, keys, alert rules and
 * dashboards (shown with errors, ERRORS_OPEN) and of who is on call (shown
 * with on-call, ON_CALL_OPEN). openapi.ts merges them into the document.
 */

type Schema = Record<string, unknown>;

/** The platform ids an app takes, as the setup snippets are written for them. */
const PLATFORM_IDS = PLATFORMS.map((p) => p.id);

const str = (description: string, extra: Schema = {}): Schema => ({
  type: "string",
  description,
  ...extra,
});
const int = (description: string, extra: Schema = {}): Schema => ({
  type: "integer",
  description,
  ...extra,
});
const bool = (description: string): Schema => ({
  type: "boolean",
  description,
});
const nullable = (schema: Schema): Schema =>
  typeof schema.type === "string"
    ? { ...schema, type: [schema.type, "null"] }
    : { oneOf: [schema, { type: "null" }] };
const ref = (name: string): Schema => ({
  $ref: `#/components/schemas/${name}`,
});
const list = (items: Schema): Schema => ({ type: "array", items });
const obj = (
  properties: Record<string, Schema>,
  required: string[] = [],
): Schema => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
});
const TIME = str("ISO 8601, UTC.", { format: "date-time" });
const strings = (description: string): Schema => ({
  ...list({ type: "string" }),
  description,
});

const ERROR_TEXT: Record<number, string> = {
  400: "The body or the query did not pass validation.",
  401: "No key, or a key that is not valid.",
  403: "A read-only key on a write route.",
  404: "Nothing by that id that this key reaches.",
  409: "Something changed since, or it cannot be done as things stand.",
  429: "More than 120 requests in a minute on this key. Retry-After says in how many seconds the minute is up.",
  500: "Something went wrong on the server.",
};

function errors(...codes: Array<number | [number, string]>) {
  return Object.fromEntries(
    codes.map((c) => {
      const [code, text] = Array.isArray(c) ? c : [c, ERROR_TEXT[c]];
      return [
        String(code),
        {
          description: text,
          ...(code === 429
            ? {
                headers: {
                  "Retry-After": {
                    description: "Seconds until the minute is up.",
                    schema: { type: "integer" },
                  },
                },
              }
            : {}),
          content: { "application/json": { schema: ref("Error") } },
        },
      ];
    }),
  );
}

const jsonBody = (schema: Schema, example: unknown) => ({
  required: true,
  content: { "application/json": { schema, example } },
});

const jsonResponse = (
  description: string,
  schema: Schema,
  example?: unknown,
) => ({
  description,
  content: {
    "application/json": {
      schema,
      ...(example !== undefined ? { example } : {}),
    },
  },
});

const pathParam = (name: string, description: string) => ({
  name,
  in: "path",
  required: true,
  schema: { type: "string" },
  description,
});

const APP_PARAM = pathParam("app", "The app's id or slug, from GET /apps.");
const RULE_PARAM = pathParam("ruleId", "The rule id, from the list of rules.");
const DASHBOARD_PARAM = pathParam(
  "dashboardId",
  "The dashboard id, from GET /dashboards.",
);
const PAGE_PARAM = pathParam("pageId", "The page id, from GET /pages.");

const LIST_PARAMS = [
  {
    name: "limit",
    in: "query",
    schema: { type: "integer", default: 25, minimum: 1, maximum: 100 },
    description: "How many, from 1 to 100.",
  },
  {
    name: "cursor",
    in: "query",
    schema: { type: "string" },
    description: "The cursor the last page gave, for the next.",
  },
];

const CONFIRM_PARAM = {
  name: "confirm",
  in: "query",
  schema: { type: "boolean" },
  description:
    'true goes ahead; "confirm": true in the body does the same. Left out, the answer says what would happen and nothing changes.',
};

const CURSOR = nullable(
  str("Give it as ?cursor= for the next page; null when nothing is left."),
);

const REMOVAL = {
  done: bool("false: nothing changed yet."),
  confirm: bool("true: send confirm to go ahead."),
  summary: str("What it would do, in words."),
};

const RULE_FIELDS: Record<string, Schema> = {
  name: str("The rule's name, up to 80 characters."),
  pageId: str(
    "The page whose on-call takes its alerts: a status page, or the app's project's on-call page. A new rule takes the app's page unless given, else the key's, else its project's on-call, made with the first rule when the project has no status page.",
  ),
  enabled: bool("Off keeps the rule without alerting."),
  onNew: bool("Alerts on a new issue."),
  onRegressed: bool("Alerts on a regression."),
  onEscalating: bool(
    "Alerts when an issue escalates: an hour with at least 50 events and ten times its hourly average over the week before.",
  ),
  eventCount: int(
    "Alerts when an issue takes so many events in eventMinutes; 0 is off.",
    { minimum: 0, maximum: 1_000_000 },
  ),
  eventMinutes: int("The minutes eventCount is counted over.", {
    enum: [...EVENT_MINUTES],
  }),
  minPriority: str("The issue's priority at least this; low takes any.", {
    enum: [...ISSUE_PRIORITIES],
  }),
  minLevel: nullable(
    str("The event's level at least this; null for any.", {
      enum: ["debug", "info", "warning", "error", "fatal"],
    }),
  ),
  environments: strings(
    "Up to 10 environments an event must be in; empty for any.",
  ),
  release: nullable(
    str(
      "The release an event must name; ending in * matches the start. Null for any.",
    ),
  ),
  tags: {
    ...list(obj({ key: str("The tag."), value: str("Its value.") })),
    description:
      "Up to 5 tags an event must all have. Also taken as an object of key and value.",
  },
  categories: strings(
    "Up to 20 category keys, one of which the issue's category reads as through the app's schema; empty for any.",
  ),
  throttle: str(
    "How often one issue may alert: release (once per release and once per regression, once a day without a release), or at most every 30, 60, 1440 or 10080 minutes.",
    { enum: [...ISSUE_THROTTLES] },
  ),
  ownRouting: bool(
    "true sends to destinationIds and memberIds; false to where the page's alerts go.",
  ),
  repeatMinutes: int("Minutes between repeats while triggered; 0 for none.", {
    enum: [...REPEAT_CHOICES],
  }),
  groupMinutes: int("Minutes in which later alerts join the first; 0 is off.", {
    enum: [...GROUP_CHOICES],
  }),
  destinationIds: strings("With ownRouting: the team's alert destinations."),
  memberIds: strings("With ownRouting: people in the team to notify."),
  paging: str(
    'Who is paged: "page" (the page\'s escalation policy), "none", or the id of one of the team\'s policies.',
  ),
};

const WIDGET_QUERY = obj({
  apps: strings("App ids; none means every app the key reaches."),
  measure: str("What it counts.", { enum: [...MEASURES] }),
  groupBy: str("What it groups by.", { enum: [...GROUP_BYS] }),
  field: nullable(str("The field to group by, for groupBy field.")),
  levels: strings("Levels to keep, by key or label; none for all."),
  categories: strings("Categories to keep, by key or label; none for all."),
  fields: list(
    obj({ key: str("A field, by key or label."), value: str("Its value.") }),
  ),
  text: str("Words in the title, culprit or message."),
  search: str(WIDGET_SEARCH),
});

const WIDGET_FIELDS: Record<string, Schema> = {
  kind: str(
    "bar or line: over time, one series per group; number: the total; table: the top ten groups; text: words the team writes.",
    { enum: [...WIDGET_KINDS] },
  ),
  title: str("Its title; empty for the name its query gives it."),
  width: str("Half or full width.", { enum: [...WIDGET_WIDTHS] }),
  query: {
    ...ref("WidgetQuery"),
    description: "What it counts; not for text.",
  },
  body: nullable(str("text widgets: the text, up to 2,000 characters.")),
};

const GROUP = {
  key: nullable(
    str(
      "The group as events carry it; null for Other, the rest of the events.",
    ),
  ),
  label: str("The group as it is shown, through the app's schema."),
  color: nullable(str("A CSS colour, or null for the chart's own.")),
};

const PERSON = obj({
  id: str("Their user id."),
  name: str("Their name, or email."),
  email: str("Their email."),
});

/** Shapes of the apps, keys, rules and dashboards: with errors. */
export const appsApiSchemas: Record<string, Schema> = {
  AppDetail: obj({
    id: str("The app id."),
    name: str("The app's name."),
    slug: str("Unique in the team. Works wherever an app id does."),
    num: int("The number in its DSN."),
    platform: nullable(
      str("What the setup snippet is written for.", {
        enum: [...PLATFORM_IDS, null],
      }),
    ),
    pageId: nullable(str("The status page it shows on, if any.")),
    projectId: nullable(str("The project it is in, from GET /projects.")),
    errorsShare: int(
      "The percent of the team's monthly errors the app may use; past it intake refuses the app's errors until the month turns. 50 unless set.",
      { minimum: 1, maximum: 100 },
    ),
    repository: nullable(
      str(
        "The GitHub repository its code is in, as owner/name. Coding agents open its issues in this project.",
      ),
    ),
    createdAt: TIME,
    dsn: nullable(
      str(
        "The DSN of its oldest live key. Only for a key with write access; null for a read key.",
      ),
    ),
    firstEventAt: nullable(TIME),
    lastEventAt: nullable(TIME),
  }),
  AppKey: obj({
    key: nullable(
      str(
        "32 hex characters, the public part of the DSN. Revoking takes it. Only for a key with write access; null for a read key.",
      ),
    ),
    label: str("What it is for."),
    dsn: nullable(
      str(
        "The DSN an SDK is given. Only for a key with write access; null for a read key.",
      ),
    ),
    allowedWebsites: strings(
      "The websites the key may be used from: host names, with a leading *. for the sites below one. Empty allows any website. Intake refuses a request whose Origin or Referer names another host; a request with neither header is taken.",
    ),
    ratePerMinute: int(
      "Events a minute the key may send before intake answers 429.",
      { minimum: 10, maximum: 1200 },
    ),
    createdAt: TIME,
    revokedAt: nullable(TIME),
  }),
  AlertRule: obj({
    id: str("The rule id."),
    appId: str("The app it watches."),
    ...RULE_FIELDS,
    internal: bool(
      "true when pageId is the project's on-call page, which is no status page.",
    ),
    summary: str("What it alerts on and how often, in words."),
    createdAt: TIME,
    lastFiredAt: nullable(TIME),
  }),
  AlertRuleInput: obj(RULE_FIELDS),
  WidgetQuery: WIDGET_QUERY,
  Widget: obj({
    id: str("The widget id."),
    position: int("Its place on the dashboard, from 0."),
    ...WIDGET_FIELDS,
    query: nullable(ref("WidgetQuery")),
    shownTitle: str("Its title, or the name its query gives it."),
    createdAt: TIME,
    updatedAt: TIME,
    data: {
      ...nullable(ref("WidgetData")),
      description:
        "Only with ?data=1: its numbers over the range; null for a text widget or when they could not be read.",
    },
    dataError: nullable(
      str(
        "Only with ?data=1: why data is null, such as that the numbers could not be read; null otherwise.",
      ),
    ),
  }),
  WidgetData: obj({
    from: TIME,
    to: TIME,
    bucketMs: int("Each point's span, in milliseconds."),
    total: int("Events, or users summed across apps."),
    groups: int("How many groups there were before the largest were kept."),
    series: list(
      obj({
        ...GROUP,
        total: int("Its total."),
        points: list(int("One per bucket, oldest first.")),
      }),
    ),
    rows: list(
      obj({
        ...GROUP,
        value: int("Its total."),
        shortId: str("Grouped by issue: the issue's short id."),
        url: str("Grouped by issue: the issue in the dashboard."),
      }),
    ),
  }),
  DashboardLine: obj({
    id: str("The dashboard id."),
    name: str("Its name."),
    widgets: int("How many widgets it holds, up to 30."),
    createdAt: TIME,
    updatedAt: TIME,
  }),
  Dashboard: obj({
    id: str("The dashboard id."),
    name: str("Its name."),
    createdAt: TIME,
    updatedAt: TIME,
    widgets: list(ref("Widget")),
    range: str("With data: the range read.", { enum: [...RANGES] }),
    environment: nullable(str("With data: the environment read, or null.")),
    from: TIME,
    to: TIME,
  }),
  DashboardChange: obj(
    {
      op: str("What to do.", { enum: [...DASHBOARD_OPS] }),
      name: str("create_dashboard, rename: the name, up to 80 characters."),
      widgetId: str(
        "change_widget, move_widget, remove_widget: the widget id.",
      ),
      ...WIDGET_FIELDS,
      position: int("move_widget: the place to move to, from 0."),
      direction: str("move_widget, instead of position.", {
        enum: ["up", "down"],
      }),
    },
    ["op"],
  ),
  DashboardEffect: obj({
    what: str("The dashboard or widget, in words: widget Events by level."),
    action: str("What happens to it.", {
      enum: ["made", "renamed", "removed", "added", "changed", "moved"],
    }),
    before: nullable({
      type: "object",
      description: "Before; null when made or added.",
    }),
    after: nullable({
      type: "object",
      description: "After; null when removed.",
    }),
  }),
  DashboardPlan: obj({
    handle: str("Give it to apply, with the same key, within 15 minutes."),
    expiresAt: TIME,
    dashboardId: nullable(str("The dashboard; null when the plan makes one.")),
    summary: str("What the changes do, in words."),
    effects: list(ref("DashboardEffect")),
    warnings: list(str("Something to know first.")),
    confirm: bool("A removal: an agent asks its person before applying."),
  }),
  DashboardApplied: obj({
    dashboard: nullable(ref("Dashboard")),
    summary: str("What the changes did."),
    effects: list(ref("DashboardEffect")),
  }),
};

const ALERT_FIELDS: Record<string, Schema> = {
  id: str("The alert id."),
  pageId: str("The page it is on."),
  internal: bool(
    "true when the page is a project's on-call page, which is no status page.",
  ),
  number: int("Counts up per page: #12 in the dashboard."),
  status: str("triggered, acknowledged or resolved.", {
    enum: [...ALERT_STATUSES],
  }),
  severity: str("critical, error, warning or info.", {
    enum: [...ALERT_SEVERITIES],
  }),
  summary: str("What the sender says happened."),
  affected: nullable(str("What the sender says is affected.")),
  from: str("The source's name, or the monitor's for an outage."),
  count: int("How many times it came in."),
  createdAt: TIME,
  acknowledgedAt: nullable(TIME),
  acknowledgedBy: nullable(str("Who acknowledged it.")),
  resolvedAt: nullable(TIME),
  resolvedBy: nullable(str("Who or what resolved it.")),
  acknowledgedUntil: nullable({
    ...TIME,
    description:
      "When the acknowledgement or snooze runs out and it is triggered again; null for good.",
  }),
  snoozed: bool("true when acknowledgedUntil is a snooze."),
  heldByMaintenance: bool(
    "Waiting for a maintenance window over the whole page to end.",
  ),
  groupedInto: nullable(str("The alert it joined, when it is in a group.")),
  grouped: int("How many open alerts joined it."),
  url: str("The alert in the dashboard."),
};

/** Shapes of who is on call and the alerts: with on-call. */
export const onCallSchemas: Record<string, Schema> = {
  Alert: obj(ALERT_FIELDS),
  AlertDetail: obj({
    ...ALERT_FIELDS,
    dedupKey: str("What later events name it by while it is open."),
    via: str("Which way it came in.", { enum: [...ALERT_VIAS] }),
    details: obj({
      description: nullable(str("The sender's description.")),
      fields: {
        ...list(list({ type: "string" })),
        description:
          "The sender's details, each a list of a name and its value.",
      },
      links: list(obj({ href: str("The address."), text: str("Its text.") })),
      tags: strings("The sender's tags."),
    }),
    timeline: list(
      obj({
        at: TIME,
        kind: str(
          "triggered, retriggered, acknowledged, unacknowledged, resolved, note, notified, repeated, paged, snoozed or grouped.",
        ),
        by: nullable(str("Who or what did it.")),
        body: nullable(str("What was said or done.")),
      }),
    ),
  }),
  OnCall: obj({
    pageId: str("The page."),
    at: TIME,
    schedules: list(
      obj({
        id: str("The schedule id."),
        name: str("Its name."),
        timeZone: str("The zone its turns are in."),
        onCall: nullable(PERSON),
        until: nullable({
          ...TIME,
          description:
            "When their turn ends; null when nobody is on call, or not within 31 days.",
        }),
      }),
    ),
    policies: list(
      obj({
        id: str("The escalation policy id."),
        name: str("Its name."),
        repeat: int("How many times it runs again from the top."),
        forPage: bool("The page's own policy."),
        sources: list(
          obj({ id: str("A source on the page."), name: str("Its name.") }),
        ),
        levels: list(
          obj({
            level: int("1 for the first."),
            delayMinutes: int("How long it waits for an acknowledgement."),
            targets: list(
              obj({
                kind: str("A person or a schedule.", {
                  enum: ["user", "schedule"],
                }),
                id: str("Their id."),
                name: str("Their name."),
              }),
            ),
            pages: {
              ...list(PERSON),
              description: "Who it would page now.",
            },
          }),
        ),
      }),
    ),
  }),
};

const exampleKey = {
  key: "3f2c9a1b7d6e4f5a8b9c0d1e2f3a4b5c",
  label: "Default",
  dsn: "https://3f2c9a1b7d6e4f5a8b9c0d1e2f3a4b5c@ingest.example.com/42",
  allowedWebsites: [],
  ratePerMinute: 1200,
  createdAt: "2026-09-01T08:00:00.000Z",
  revokedAt: null,
};

const exampleApp = {
  id: "6e5d4c3b-7777-4b8a-9c0d-1e2f3a4b5c6d",
  name: "Checkout API",
  slug: "checkout-api",
  num: 42,
  platform: "node",
  pageId: "9b1d4f2a-1111-4e3c-9a8b-7c6d5e4f3a2b",
  projectId: "3c2b1a09-5555-4d6e-8f7a-9b8c7d6e5f4a",
  errorsShare: 50,
  repository: "acme/checkout-api",
  createdAt: "2026-09-01T08:00:00.000Z",
  dsn: exampleKey.dsn,
  firstEventAt: "2026-09-01T08:12:00.000Z",
  lastEventAt: "2026-10-08T11:58:00.000Z",
};

const exampleRule = {
  id: "2b3c4d5e-8888-4f6a-9b0c-1d2e3f4a5b6c",
  appId: exampleApp.id,
  name: "New and regressed issues",
  pageId: exampleApp.pageId,
  internal: false,
  enabled: true,
  onNew: true,
  onRegressed: true,
  onEscalating: false,
  eventCount: 0,
  eventMinutes: 60,
  minPriority: "high",
  minLevel: null,
  environments: ["production"],
  release: null,
  tags: [],
  categories: [],
  throttle: "release",
  ownRouting: false,
  repeatMinutes: 0,
  groupMinutes: 0,
  destinationIds: [],
  memberIds: [],
  paging: "none",
  summary:
    "New issues, regressions; high priority; production; once per release",
  createdAt: "2026-09-02T10:00:00.000Z",
  lastFiredAt: null,
};

const exampleWidget = {
  id: "4d5e6f7a-9999-4b1c-8d2e-3f4a5b6c7d8e",
  position: 0,
  kind: "bar",
  title: "",
  shownTitle: "Events by level",
  width: "full",
  query: {
    apps: [exampleApp.id],
    measure: "events",
    groupBy: "level",
    field: null,
    levels: [],
    categories: [],
    fields: [],
    text: "",
  },
  body: null,
  createdAt: "2026-10-01T09:00:00.000Z",
  updatedAt: "2026-10-01T09:00:00.000Z",
};

const exampleDashboardPlan = {
  handle: "d9V2cXJ0eW1vZGVsZGFzaA",
  expiresAt: "2026-10-08T12:15:00.000Z",
  dashboardId: "8a7b6c5d-aaaa-4e3f-9a1b-2c3d4e5f6a7b",
  summary: "Added the widget Events by level",
  effects: [
    {
      what: "widget Events by level",
      action: "added",
      before: null,
      after: { position: 1, kind: "bar", width: "full" },
    },
  ],
  warnings: [],
  confirm: false,
};

const removal = (fields: Record<string, Schema>) =>
  obj({ ...REMOVAL, ...fields });

/**
 * The paths of the apps, keys, alert rules and dashboards: with errors.
 * "/apps" carries only POST here; openapi.ts merges it with GET.
 */
export function appsApiPaths() {
  const detail = jsonResponse("The app.", obj({ app: ref("AppDetail") }), {
    app: exampleApp,
  });
  const rule = (description: string) =>
    jsonResponse(description, obj({ alertRule: ref("AlertRule") }), {
      alertRule: exampleRule,
    });
  const RULES_ON_CALL =
    "Issue alerts are on-call alerts: these paths answer 404 when the server allows no alert sources (maxAlertSources is 0).";
  return {
    "/apps": {
      post: {
        tags: ["Apps"],
        operationId: "createApp",
        summary: "Make an app",
        description:
          "Makes an app with its first key. A key held to a page puts it on that page; any other key may name one of the team's pages, or none. It goes in projectId's project, else its page's project, else a new project of its name. At most 100 apps.",
        requestBody: jsonBody(
          obj(
            {
              name: str("Up to 80 characters."),
              platform: nullable(
                str(`One of ${PLATFORM_IDS.join(", ")}, or null.`, {
                  enum: [...PLATFORM_IDS, null],
                }),
              ),
              pageId: nullable(str("The status page it shows on.")),
              projectId: nullable(
                str(
                  "The project it goes in, from GET /projects; its page must be in it. Left out, its page's project, else a new one.",
                ),
              ),
              repository: nullable(
                str(
                  "The GitHub repository, as owner/name or its address, or null.",
                ),
              ),
            },
            ["name"],
          ),
          { name: "Checkout API", platform: "node", pageId: exampleApp.pageId },
        ),
        responses: {
          "201": jsonResponse(
            "The app and its first key.",
            obj({ app: ref("AppDetail"), key: ref("AppKey") }),
            { app: exampleApp, key: exampleKey },
          ),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/apps/{app}": {
      get: {
        tags: ["Apps"],
        operationId: "getApp",
        summary: "One app",
        description:
          "Its name, slug, platform, page, the DSN of its oldest live key (null for a read key), and when it first and last sent an event.",
        parameters: [APP_PARAM],
        responses: {
          "200": detail,
          ...errors(401, 404, 429, 500),
        },
      },
      patch: {
        tags: ["Apps"],
        operationId: "updateApp",
        summary: "Change an app",
        description:
          "Name, slug, platform, page, project, errorsShare or repository; what the body leaves out stays. A key held to a page cannot move the app off it or to another project. An app shows on a page of its own project. A pageId in another project, sent without projectId, moves the app to that page's project. A projectId alone keeps its page only if the page is in that project too, and leaves it on none otherwise; with both, the page must be in the project. A project the app leaves empty goes with it.",
        parameters: [APP_PARAM],
        requestBody: jsonBody(
          obj({
            name: str("Up to 80 characters."),
            slug: str("Lowercase letters, digits and dashes, up to 40."),
            platform: nullable(
              str(`One of ${PLATFORM_IDS.join(", ")}, or null.`, {
                enum: [...PLATFORM_IDS, null],
              }),
            ),
            pageId: nullable(
              str(
                "The page it shows on, or null. One in another project takes the app to that project.",
              ),
            ),
            projectId: str("The project to move it to, from GET /projects."),
            errorsShare: int(
              "The percent of the team's monthly errors the app may use, 1 to 100. Past it intake refuses the app's errors until the month turns; the team's own quota holds as well.",
              { minimum: 1, maximum: 100 },
            ),
            repository: nullable(
              str(
                "The GitHub repository, as owner/name or its address, or null for none.",
              ),
            ),
          }),
          { name: "Checkout", slug: "checkout", errorsShare: 25 },
        ),
        responses: {
          "200": detail,
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
      delete: {
        tags: ["Apps"],
        operationId: "removeApp",
        summary: "Remove an app",
        description:
          "Removes the app with its keys, alert rules and issues; its rules' open alerts are resolved. Without confirm, answers with what would go and changes nothing.",
        parameters: [APP_PARAM, CONFIRM_PARAM],
        responses: {
          "200": jsonResponse(
            "Without confirm: what would go.",
            removal({
              app: ref("App"),
              keys: int("Live keys."),
              alertRules: int("Alert rules."),
              issues: int("Issues."),
            }),
          ),
          "204": { description: "Removed." },
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/apps/{app}/keys": {
      get: {
        tags: ["Apps"],
        operationId: "listAppKeys",
        summary: "List an app's keys",
        description:
          "Its keys, newest first, the revoked ones too. A read key gets each key's label and times; the key and its DSN are null.",
        parameters: [APP_PARAM, ...LIST_PARAMS],
        responses: {
          "200": jsonResponse(
            "The keys.",
            obj({ keys: list(ref("AppKey")), cursor: CURSOR }),
            { keys: [exampleKey], cursor: null },
          ),
          ...errors(400, 401, 404, 429, 500),
        },
      },
      post: {
        tags: ["Apps"],
        operationId: "addAppKey",
        summary: "Add a key",
        description:
          "Up to 10 live keys per app. A key for a web page can be given its allowed websites and a lower rate at once.",
        parameters: [APP_PARAM],
        requestBody: jsonBody(
          obj({
            label: str("What it is for, up to 60 characters."),
            allowedWebsites: strings(
              "Host names, with a leading *. for the sites below one; up to 50. Left out or empty allows any website.",
            ),
            ratePerMinute: int("Events a minute, 10 to 1200. Left out, 1200.", {
              minimum: 10,
              maximum: 1200,
            }),
          }),
          {
            label: "Website",
            allowedWebsites: ["example.com", "*.example.com"],
            ratePerMinute: 300,
          },
        ),
        responses: {
          "201": jsonResponse("The key.", obj({ key: ref("AppKey") })),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/apps/{app}/keys/{key}": {
      patch: {
        tags: ["Apps"],
        operationId: "updateAppKey",
        summary: "Change a key's allowed websites or rate",
        description:
          "Protects a key that sits in a web page, where anyone can read it: allowedWebsites lists the hosts it may be used from (intake refuses a request whose Origin or Referer names another; a request with neither is taken), ratePerMinute lowers the events a minute it may send. What the body leaves out stays. A revoked key cannot be changed.",
        parameters: [
          APP_PARAM,
          pathParam("key", "The key, from the list of keys."),
        ],
        requestBody: jsonBody(
          obj({
            allowedWebsites: strings(
              "Host names, with a leading *. for the sites below one; up to 50. Empty allows any website.",
            ),
            ratePerMinute: int("Events a minute, 10 to 1200.", {
              minimum: 10,
              maximum: 1200,
            }),
          }),
          {
            allowedWebsites: ["example.com", "*.example.com"],
            ratePerMinute: 300,
          },
        ),
        responses: {
          "200": jsonResponse("The key.", obj({ key: ref("AppKey") })),
          ...errors(400, 401, 403, 404, [409, "The key is revoked."], 429, 500),
        },
      },
      delete: {
        tags: ["Apps"],
        operationId: "revokeAppKey",
        summary: "Revoke a key",
        description:
          "Intake refuses events sent with it from then on. The last live key stays: add another first. Without confirm, answers with what it would do.",
        parameters: [
          APP_PARAM,
          pathParam("key", "The key, from the list of keys."),
          CONFIRM_PARAM,
        ],
        responses: {
          "200": jsonResponse(
            "Without confirm: what it would do.",
            removal({ key: ref("AppKey") }),
          ),
          "204": { description: "Revoked." },
          ...errors(
            400,
            401,
            403,
            404,
            [409, "Revoked already, or the last live key."],
            429,
            500,
          ),
        },
      },
    },
    "/apps/{app}/alert-rules": {
      get: {
        tags: ["Alert rules"],
        operationId: "listAlertRules",
        summary: "List an app's alert rules",
        description: `Its issue alert rules, newest first. ${RULES_ON_CALL}`,
        parameters: [APP_PARAM, ...LIST_PARAMS],
        responses: {
          "200": jsonResponse(
            "The rules.",
            obj({ alertRules: list(ref("AlertRule")), cursor: CURSOR }),
            { alertRules: [exampleRule], cursor: null },
          ),
          ...errors(400, 401, 404, 429, 500),
        },
      },
      post: {
        tags: ["Alert rules"],
        operationId: "createAlertRule",
        summary: "Make an alert rule",
        description: `What the body leaves out takes the default rule's: new and regressed high-priority issues, once per release, to the page's destinations, paging nobody. At most 20 rules per app. ${RULES_ON_CALL}`,
        parameters: [APP_PARAM],
        requestBody: jsonBody(ref("AlertRuleInput"), {
          name: "Checkout errors",
          onNew: true,
          onRegressed: true,
          minLevel: "error",
          environments: ["production"],
        }),
        responses: {
          "201": rule("The rule."),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/apps/{app}/alert-rules/{ruleId}": {
      get: {
        tags: ["Alert rules"],
        operationId: "getAlertRule",
        summary: "One alert rule",
        description: RULES_ON_CALL,
        parameters: [APP_PARAM, RULE_PARAM],
        responses: {
          "200": rule("The rule."),
          ...errors(401, 404, 429, 500),
        },
      },
      patch: {
        tags: ["Alert rules"],
        operationId: "updateAlertRule",
        summary: "Change an alert rule",
        description: `What the body leaves out stays. ${RULES_ON_CALL}`,
        parameters: [APP_PARAM, RULE_PARAM],
        requestBody: jsonBody(ref("AlertRuleInput"), { enabled: false }),
        responses: {
          "200": rule("The rule after."),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
      delete: {
        tags: ["Alert rules"],
        operationId: "removeAlertRule",
        summary: "Remove an alert rule",
        description: `Resolves its open alerts; their issues stay as they are. Without confirm, answers with what it would do. ${RULES_ON_CALL}`,
        parameters: [APP_PARAM, RULE_PARAM, CONFIRM_PARAM],
        responses: {
          "200": jsonResponse(
            "Without confirm: what it would do.",
            removal({
              alertRule: ref("AlertRule"),
              openAlerts: int("Its open alerts, resolved on removal."),
            }),
          ),
          "204": { description: "Removed." },
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/dashboards": {
      get: {
        tags: ["Dashboards"],
        operationId: "listDashboards",
        summary: "List dashboards",
        description:
          "The team's own dashboards, newest first. Each app's own dashboard is not among them: it follows the app's schema.",
        parameters: LIST_PARAMS,
        responses: {
          "200": jsonResponse(
            "The dashboards.",
            obj({ dashboards: list(ref("DashboardLine")), cursor: CURSOR }),
          ),
          ...errors(400, 401, 404, 429, 500),
        },
      },
    },
    "/dashboards/{dashboardId}": {
      get: {
        tags: ["Dashboards"],
        operationId: "getDashboard",
        summary: "One dashboard",
        description:
          "Its widgets in order. With data=1, each widget's numbers (data, or dataError when they could not be read) over the range, from the apps the key reaches. A key held to a page sees only that page's apps in queries and numbers.",
        parameters: [
          DASHBOARD_PARAM,
          {
            name: "data",
            in: "query",
            schema: { type: "boolean" },
            description: "1 adds each widget's numbers.",
          },
          {
            name: "range",
            in: "query",
            schema: { type: "string", enum: [...RANGES], default: "14d" },
            description: "With data: how far back, up to now.",
          },
          {
            name: "environment",
            in: "query",
            schema: { type: "string" },
            description: "With data: one environment's events only.",
          },
        ],
        responses: {
          "200": jsonResponse(
            "The dashboard. With data, each widget also has data (WidgetData) and dataError.",
            obj({ dashboard: ref("Dashboard") }),
            {
              dashboard: {
                id: exampleDashboardPlan.dashboardId,
                name: "Checkout",
                createdAt: "2026-10-01T09:00:00.000Z",
                updatedAt: "2026-10-01T09:00:00.000Z",
                widgets: [exampleWidget],
              },
            },
          ),
          ...errors(400, 401, 404, 429, 500),
        },
      },
    },
    "/dashboards/plan": {
      post: {
        tags: ["Dashboards"],
        operationId: "planDashboardChange",
        summary: "Plan a change",
        description:
          "Checks up to 50 changes to one dashboard (dashboardId), or to a new one (changes starting with create_dashboard), without making them, and answers with what each would do and a handle that apply takes within 15 minutes, with the same key. confirm is true for a removal. A key held to a page cannot change a dashboard that shows other apps.",
        requestBody: jsonBody(
          obj(
            {
              dashboardId: str(
                "The dashboard; left out with create_dashboard.",
              ),
              changes: list(ref("DashboardChange")),
            },
            ["changes"],
          ),
          {
            dashboardId: exampleDashboardPlan.dashboardId,
            changes: [
              {
                op: "add_widget",
                kind: "bar",
                width: "full",
                query: { apps: [exampleApp.id], groupBy: "level" },
              },
            ],
          },
        ),
        responses: {
          "200": jsonResponse(
            "The plan.",
            ref("DashboardPlan"),
            exampleDashboardPlan,
          ),
          ...errors(
            400,
            401,
            [
              403,
              "A read-only key, or a key held to a page on a dashboard that shows other apps.",
            ],
            404,
            429,
            500,
          ),
        },
      },
    },
    "/dashboards/apply": {
      post: {
        tags: ["Dashboards"],
        operationId: "applyDashboardChange",
        summary: "Apply a plan",
        description:
          "Makes the planned changes, all of them or none, if the dashboard has not changed since the plan.",
        requestBody: jsonBody(
          obj({ handle: str("The handle plan gave.") }, ["handle"]),
          { handle: exampleDashboardPlan.handle },
        ),
        responses: {
          "200": jsonResponse(
            "The dashboard after (null when removed), and what changed.",
            ref("DashboardApplied"),
          ),
          ...errors(400, 401, 403, 404, 409, 429, 500),
        },
      },
    },
  };
}

/** The tags of the paths above, after Apps. */
export const appsApiTags = [
  {
    name: "Alert rules",
    description:
      "When an app's issues alert: new, regressed, escalating, or so many events in so many minutes. On-call alerts.",
  },
  {
    name: "Dashboards",
    description:
      "The team's own dashboards of widgets, read with their numbers, changed by plan then apply.",
  },
];

export const onCallTag = {
  name: "On call",
  description:
    "Who is on call now, by schedule and by escalation policy level, and a page's alerts.",
};

const exampleAlert = {
  id: "9d1c2b3a-0000-4b8a-9c0d-1e2f3a4b5c6d",
  pageId: "6e5d4c3b-1111-4b8a-9c0d-1e2f3a4b5c6d",
  internal: false,
  number: 12,
  status: "triggered",
  severity: "critical",
  summary: "Checkout is down",
  affected: "checkout-api",
  from: "Checkout API",
  count: 1,
  createdAt: "2026-10-08T09:30:00.000Z",
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  resolvedBy: null,
  acknowledgedUntil: null,
  snoozed: false,
  heldByMaintenance: false,
  groupedInto: null,
  grouped: 0,
  url: "https://status.example.com/app/6e5d4c3b-1111-4b8a-9c0d-1e2f3a4b5c6d/alerts/9d1c2b3a-0000-4b8a-9c0d-1e2f3a4b5c6d",
};

const ALERT_PARAM = pathParam(
  "alertId",
  "The alert id, from the list of alerts.",
);

/** The path of who is on call, and of a page's alerts: with on-call. */
export function onCallPaths() {
  return {
    "/pages/{pageId}/alerts": {
      get: {
        tags: ["On call"],
        operationId: "listAlerts",
        summary: "List a page's alerts",
        description:
          "Its open alerts, triggered before acknowledged, or with status=resolved the last 100 resolved. Alerts that joined another's group are shown under it. The page can be a project's on-call page, whose id an alert rule with internal: true carries; GET /pages does not list it. Without on-call, a 404.",
        parameters: [
          PAGE_PARAM,
          {
            name: "status",
            in: "query",
            schema: {
              type: "string",
              enum: ["open", "resolved"],
              default: "open",
            },
            description: "open, or resolved for the last 100.",
          },
        ],
        responses: {
          "200": jsonResponse(
            "The alerts.",
            obj({ alerts: list(ref("Alert")) }),
            { alerts: [exampleAlert] },
          ),
          ...errors(400, 401, 404, 429, 500),
        },
      },
    },
    "/pages/{pageId}/alerts/{alertId}": {
      get: {
        tags: ["On call"],
        operationId: "getAlert",
        summary: "One alert",
        description:
          "The alert with what its sender said and its timeline. Without on-call, a 404.",
        parameters: [PAGE_PARAM, ALERT_PARAM],
        responses: {
          "200": jsonResponse("The alert.", obj({ alert: ref("AlertDetail") })),
          ...errors(401, 404, 429, 500),
        },
      },
    },
    "/pages/{pageId}/alerts/{alertId}/{action}": {
      post: {
        tags: ["On call"],
        operationId: "actOnAlert",
        summary: "Acknowledge, unacknowledge, resolve or snooze an alert",
        description: `Needs a write key. snooze needs minutes, a whole number from 1 to ${SNOOZE_MAX_MINUTES}: nobody is paged or reminded until they run out, when the alert is triggered again if still open. A 409 when the alert is past that already. Without on-call, a 404.`,
        parameters: [
          PAGE_PARAM,
          ALERT_PARAM,
          {
            ...pathParam("action", "What to do."),
            schema: {
              type: "string",
              enum: ["acknowledge", "unacknowledge", "resolve", "snooze"],
            },
          },
        ],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: obj({
                note: str("Added to the alert's timeline."),
                minutes: int(
                  `snooze: how long, from 1 to ${SNOOZE_MAX_MINUTES}.`,
                  { minimum: 1, maximum: SNOOZE_MAX_MINUTES },
                ),
              }),
              example: { note: "Looking into it." },
            },
          },
        },
        responses: {
          "200": jsonResponse("The alert after.", obj({ alert: ref("Alert") })),
          ...errors(400, 401, 403, 404, 409, 429, 500),
        },
      },
    },
    "/pages/{pageId}/on-call": {
      get: {
        tags: ["On call"],
        operationId: "getOnCall",
        summary: "Who is on call",
        description:
          "Each of the team's schedules with whoever is on call now and until when, and each policy that pages for the page (its own, and those its sources page through), level by level, with who it would page now. A 404 when the server allows no alert sources.",
        parameters: [PAGE_PARAM],
        responses: {
          "200": jsonResponse("Who is on call.", ref("OnCall")),
          ...errors(401, 404, 429, 500),
        },
      },
    },
  };
}

/** Paths merged per path: an operation of `b` joins `a`'s under the same path. */
export function mergePaths<
  A extends Record<string, object>,
  B extends Record<string, object>,
>(a: A, b: B): A & B {
  const out: Record<string, object> = { ...a };
  for (const [path, item] of Object.entries(b))
    out[path] = { ...(out[path] ?? {}), ...item };
  return out as A & B;
}
