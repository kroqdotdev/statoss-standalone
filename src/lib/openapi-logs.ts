import { LOG_ALERT_KINDS, VIEW_AREAS } from "@/db/schema";
import { RANGES } from "./filters";
import { ISSUE_SORTS, ISSUE_TABS } from "./issues";
import {
  CONFIRM_MAX,
  MAX_LOG_RULES,
  RECOVER_MAX,
  THRESHOLD_MAX,
  WINDOW_MAX,
  WINDOW_MIN,
} from "./log-alerts";
import { LOG_LEVELS } from "./log-query";
import { GROUP_CHOICES, REPEAT_CHOICES } from "./on-call";
import {
  LOG_DEFAULT_RANGE,
  LOG_LIMIT_DEFAULT,
  LOG_LIMIT_MAX,
  LOG_RANGES,
  PATTERNS_MAX,
  TAIL_MAX,
} from "./logs";

/**
 * Logs, saved views and log alert rules in the OpenAPI document. openapi.ts adds these with the apps routes once logs open to
 * every team (LOGS_OPEN).
 */

type Schema = Record<string, unknown>;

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
const LEVELS = LOG_LEVELS.map((l) => l.like);

const lineProperties: Record<string, Schema> = {
  id: str(
    "The line's id: its time in nanoseconds, a dash and 16 hex digits. With the app, it finds the line.",
  ),
  appId: str("The app's id."),
  appSlug: str("The app's slug."),
  time: str("When the line says it happened, ISO 8601 to the nanosecond."),
  severity: int("OpenTelemetry's severity, 1 to 24.", {
    minimum: 1,
    maximum: 24,
  }),
  level: str(
    "The level as sent, else its range's word: fatal, error, warning, info, debug or trace.",
  ),
  levelLabel: str(
    "The app's own name for the level when it has the level, else the range's.",
  ),
  body: str("The message, cut at 64 KiB."),
  service: str("The service that wrote it; empty when none said."),
  environment: str("Empty when none said."),
  release: str("Empty when none said."),
  source: str("How it came in.", {
    enum: ["sentry", "otlp", "json", "heroku", "vercel", "fly"],
  }),
  traceId: str("Lower-case hex; empty when none."),
  spanId: str("Lower-case hex; empty when none."),
  attributes: {
    type: "object",
    additionalProperties: { type: "string" },
    description: "Everything else, flattened with dots; secrets as [Filtered].",
  },
  pattern: str(
    "The pattern's hash as a decimal string; pattern:<hash> in q finds its lines.",
  ),
};

const LEVEL_COUNTS = obj(
  Object.fromEntries(LEVELS.map((l) => [l, int(`Lines in the ${l} range.`)])),
);
const FACET_VALUE = obj({
  value: str("A value; empty for lines without one."),
  count: int("Lines with it."),
});

const viewFilters = obj({
  apps: {
    oneOf: [
      str('"all" or "my" (the starred ones).', { enum: ["all", "my"] }),
      list(str("An app id.")),
    ],
    description:
      'The apps: "all", "my", or app ids. Slugs are taken on the way in and kept as ids.',
  },
  environment: nullable(str("An environment's name; null for every one.")),
  range: str(
    `How far back: ${LOG_RANGES.join(", ")} for logs; ${RANGES.join(", ")} for issues and explore.`,
  ),
  tab: str("Issues only.", { enum: [...ISSUE_TABS] }),
  sort: str("Issues only.", { enum: [...ISSUE_SORTS] }),
  level: str("Explore only: a level's key."),
  category: str("Explore only: a category's key."),
  field: str("Explore only: a field's key."),
  value: str("Explore only: the value the field holds."),
});

const viewProperties: Record<string, Schema> = {
  id: str("The view id."),
  area: str("Where it opens.", { enum: [...VIEW_AREAS] }),
  name: str("Up to 80 characters."),
  query: str("The area's search box as written."),
  filters: ref("ViewFilters"),
  createdBy: nullable(str("The person who saved it.")),
  createdAt: TIME,
  updatedAt: TIME,
  url: str("The area with the view open."),
};

const LOG_RULE_FIELDS: Record<string, Schema> = {
  name: str("The rule's name, up to 80 characters."),
  pageId: str(
    "The page whose on-call takes its alerts: a status page, or the app's project's on-call page. A new rule takes the app's page unless given, else the key's, else its project's on-call, made with the first rule when the project has no status page.",
  ),
  enabled: bool("Off keeps the rule without checking it."),
  query: str("The lines it counts: the Logs search; empty for every line."),
  kind: str(
    "match: at least threshold lines in the window; fewer: fewer than threshold; absent: no line at all.",
    { enum: [...LOG_ALERT_KINDS] },
  ),
  threshold: int("Lines; not for absent.", {
    minimum: 1,
    maximum: THRESHOLD_MAX,
  }),
  windowMinutes: int("The window the lines are counted over.", {
    minimum: WINDOW_MIN,
    maximum: WINDOW_MAX,
  }),
  confirmMinutes: int(
    "How long the condition holds before it fires; 0 is at once.",
    { minimum: 0, maximum: CONFIRM_MAX },
  ),
  recoverMinutes: int(
    "How long it is false before the alert resolves; 0 is at once.",
    { minimum: 0, maximum: RECOVER_MAX },
  ),
  environments: list(str("Environments a line must be in; empty for any.")),
  ownRouting: bool(
    "true sends to destinationIds and memberIds; false to where the page's alerts go.",
  ),
  repeatMinutes: int("Minutes between repeats while triggered; 0 for none.", {
    enum: [...REPEAT_CHOICES],
  }),
  groupMinutes: int("Minutes in which later alerts join the first; 0 is off.", {
    enum: [...GROUP_CHOICES],
  }),
  destinationIds: list(str("With ownRouting: the team's alert destinations.")),
  memberIds: list(str("With ownRouting: people in the team to notify.")),
  paging: str(
    'Who is paged: "page" (the page\'s escalation policy), "none", or the id of one of the team\'s policies.',
  ),
};

export const logSchemas: Record<string, Schema> = {
  LogLine: obj(lineProperties),
  LogList: obj({
    logs: { ...list(ref("LogLine")), description: "Newest first." },
    cursor: nullable(
      str("Pass it as cursor for the next page; null on the last."),
    ),
  }),
  LogTail: obj({
    logs: {
      ...list(ref("LogLine")),
      description: "In the order they were written, oldest first.",
    },
    after: str("Pass it as after on the next call."),
  }),
  LogDetail: obj({
    ...lineProperties,
    context: obj({
      before: {
        ...list(ref("LogLine")),
        description: "Up to 25 lines before it, oldest first.",
      },
      after: {
        ...list(ref("LogLine")),
        description: "Up to 25 lines after it, oldest first.",
      },
    }),
    issues: {
      ...list(ref("Issue")),
      description:
        "The issues whose events carry the line's trace, among the apps the key reaches; counts are null.",
    },
  }),
  LevelCounts: LEVEL_COUNTS,
  LogVolume: obj({
    from: TIME,
    to: TIME,
    interval: int("Seconds each bucket covers."),
    source: str(
      "volume: the per-minute sums, with no search; lines: counted from the lines.",
      { enum: ["volume", "lines"] },
    ),
    total: int("Lines in all buckets."),
    levels: ref("LevelCounts"),
    buckets: {
      ...list(
        obj({ time: TIME, total: int("Lines."), levels: ref("LevelCounts") }),
      ),
      description: "Oldest first, empty buckets as zeros.",
    },
  }),
  FacetValue: FACET_VALUE,
  LogFacets: obj({
    lines: int("Lines the facets were counted over."),
    sampled: bool(
      "True when older lines in the range were left out: facets count the newest minutes holding about 100,000 lines, or with a search the newest 100,000 lines that match it.",
    ),
    levels: list(
      obj({
        level: str("A severity range.", { enum: [...LEVELS] }),
        label: str("Its name."),
        count: int("Lines."),
      }),
    ),
    apps: {
      ...list(
        obj({
          appId: str("An app's id."),
          appSlug: str("Its slug."),
          count: int("Lines."),
        }),
      ),
      description: "The apps the lines came from, most lines first.",
    },
    services: {
      ...list(ref("FacetValue")),
      description: "The 20 commonest, counts approximate.",
    },
    environments: {
      ...list(ref("FacetValue")),
      description: "The 20 commonest, counts approximate.",
    },
    attributes: {
      ...list(
        obj({
          key: str("An attribute key."),
          count: int("Lines with it."),
          values: {
            ...list(ref("FacetValue")),
            description:
              "Its 10 commonest values, counts approximate; values over 100 characters are counted toward the key, not listed.",
          },
        }),
      ),
      description: "The 20 commonest keys.",
    },
  }),
  LogPattern: obj({
    hash: str("The pattern's hash as a decimal string."),
    text: str("The body with what varies masked as <*>."),
    sample: str("Its newest line's body."),
    sampleId: str("Its newest line's id."),
    sampleAppId: str("Its newest line's app."),
    count: int("Lines."),
    firstSeen: TIME,
    lastSeen: str("ISO 8601 to the nanosecond."),
    levels: ref("LevelCounts"),
  }),
  LogPatternList: obj({
    patterns: {
      ...list(ref("LogPattern")),
      description: "Most lines first.",
    },
  }),
  LogAlert: obj({
    id: str("The rule id."),
    appId: str("The app whose lines it counts."),
    ...LOG_RULE_FIELDS,
    internal: bool(
      "true when pageId is the project's on-call page, which is no status page.",
    ),
    summary: str("Its condition and search, in words."),
    firing: bool("Whether its alert is open."),
    waitingForLines: bool(
      "fewer and absent: true until a check has found the condition false once (for absent, a line; for fewer, at least threshold lines). Until then the rule does not fire, so one made before its app sends anything waits for the first lines. Editing the search, kind or environments starts the wait again. False while the rule is firing, and always for match.",
    ),
    lastCheckedAt: nullable(TIME),
    lastCount: nullable(int("Lines in the window at the last check.")),
    lastFiredAt: nullable(TIME),
    lastError: nullable(
      str(
        "What ClickHouse said when it refused the search; the rule is not checked until it is changed. A search too heavy to count is set apart for an hour and says so.",
      ),
    ),
    searchUrl: str("The Logs area at its search and window."),
    createdAt: TIME,
    updatedAt: TIME,
  }),
  LogAlertInput: obj(LOG_RULE_FIELDS),
};

/** The saved views schemas: with errors, as views are (Issues and Explore too). */
export const viewSchemas: Record<string, Schema> = {
  ViewFilters: viewFilters,
  SavedView: obj(viewProperties),
  SavedViewList: obj({
    views: { ...list(ref("SavedView")), description: "By area, then name." },
  }),
  SavedViewInput: obj(
    {
      area: str("Where it opens.", { enum: [...VIEW_AREAS] }),
      name: str("Up to 80 characters."),
      query: str(
        "The area's search box as written (/docs/search): up to 2,000 characters for logs, 500 for issues, 200 for explore. It must read.",
      ),
      filters: ref("ViewFilters"),
    },
    ["area", "name"],
  ),
  SavedViewPatch: obj({
    name: str("Up to 80 characters."),
    query: str("The area's search box as written."),
    filters: {
      ...ref("ViewFilters"),
      description: "Replaced whole.",
    },
  }),
  SavedViewRemoval: obj({
    done: bool("false: nothing changed, this is what it would do."),
    confirm: bool("Send confirm: true to go ahead."),
    summary: str("What it would do, in words."),
    view: ref("SavedView"),
  }),
};

export const logTags = [
  {
    name: "Logs",
    description:
      "Log lines of the key's apps: search, live tail, one line with the lines around it, volume, facets and patterns.",
  },
  {
    name: "Log alerts",
    description:
      "An app's log alert rules: a search and a condition over a window that opens an on-call alert.",
  },
];

const errorText: Record<number, string> = {
  400: "The query or body did not pass validation.",
  401: "No key, or a key that is not valid.",
  403: "A read-only key on a write route, or a token for someone who does not manage the team.",
  404: "Nothing by that id that this key reaches, or the team has no logs.",
  422: "too_broad: ClickHouse stopped the search at its limits (8 seconds and the row caps). Narrow the range or the search.",
  429: "More than 120 requests in a minute on this key. Retry-After says in how many seconds the minute is up.",
  500: "Something went wrong on the server.",
  503: "Logs could not be read just now; try again shortly.",
};

const errors = (...codes: number[]) =>
  Object.fromEntries(
    codes.map((c) => [
      String(c),
      {
        description: errorText[c],
        ...(c === 429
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
    ]),
  );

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

const jsonBody = (schema: Schema, example: unknown) => ({
  required: true,
  content: { "application/json": { schema, example } },
});

const query = (name: string, description: string, schema: Schema = {}) => ({
  name,
  in: "query",
  schema: { type: "string", ...schema },
  description,
});

const Q = query(
  "q",
  'The search (/docs/search) as Logs reads it, up to 2,000 characters: words and "phrases" in the body, /regex/, key:value for an attribute or a column (service:, env:, release:, source:, trace:, pattern:) with * at either end, key:[a, b], key:>500, key:/regex/, has:key, level:error or level:>=warn, -term or !key:value to leave out, a OR b.',
);
const APPS = query(
  "apps",
  "Apps by id or slug, comma-separated, up to 50; every app the key reaches when left out.",
);
const ENVIRONMENT = query(
  "environment",
  "An environment's name; every one when left out.",
);
const WINDOW = [
  query("range", "How far back.", {
    enum: [...LOG_RANGES],
    default: LOG_DEFAULT_RANGE,
  }),
  query(
    "from",
    "The start, ISO 8601 or milliseconds since 1970; with to, at most 31 days. from and to win over range.",
  ),
  query(
    "to",
    "The end, ISO 8601 or milliseconds, not included; now when left out.",
  ),
];
const VIEW_PARAM = {
  name: "viewId",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The view id, from GET /views.",
};
const APP_PARAM = {
  name: "app",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The app's id or slug, from GET /apps.",
};
const RULE_PARAM = {
  name: "ruleId",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The rule id, from the list of rules.",
};
const LIST_PARAMS = [
  {
    name: "limit",
    in: "query",
    schema: { type: "integer", default: 25, minimum: 1, maximum: 100 },
    description: "How many, from 1 to 100.",
  },
  query("cursor", "The cursor the last page gave, for the next one."),
];
const RULES_ON_CALL =
  "Log alerts are on-call alerts: these paths answer 404 when the server allows no alert sources (maxAlertSources is 0).";

const exampleLine = {
  id: "1791460800123456789-3f2a9c41d0b7e655",
  appId: "6e5d4c3b-7777-4b8a-9c0d-1e2f3a4b5c6d",
  appSlug: "checkout-api",
  time: "2026-10-08T12:00:00.123456789Z",
  severity: 17,
  level: "error",
  levelLabel: "Error",
  body: "POST /pay 502 upstream timed out after 30s",
  service: "checkout",
  environment: "production",
  release: "checkout-api@2.14.0",
  source: "otlp",
  traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
  spanId: "00f067aa0ba902b7",
  attributes: { "http.route": "/pay", "http.status_code": "502" },
  pattern: "8423917740921178124",
};

export const viewTags = [
  {
    name: "Views",
    description:
      "Saved views: a search and the filter bar kept under a name for the team, in Logs, Issues and Explore.",
  },
];

/** The logs and log alert routes. */
export function logPaths() {
  const reading = errors(400, 401, 404, 422, 429, 500, 503);
  return {
    "/logs": {
      get: {
        tags: ["Logs"],
        operationId: "searchLogs",
        summary: "Search logs",
        description:
          "Lines of the key's apps that match q in the environment and range, newest first, a page at a time.",
        parameters: [
          Q,
          APPS,
          ENVIRONMENT,
          ...WINDOW,
          query("cursor", "The cursor the last page gave, for the next one."),
          {
            name: "limit",
            in: "query",
            schema: {
              type: "integer",
              default: LOG_LIMIT_DEFAULT,
              minimum: 1,
              maximum: LOG_LIMIT_MAX,
            },
          },
        ],
        responses: {
          "200": jsonResponse("The lines.", ref("LogList"), {
            logs: [exampleLine],
            cursor: null,
          }),
          ...reading,
        },
      },
    },
    "/logs/tail": {
      get: {
        tags: ["Logs"],
        operationId: "tailLogs",
        summary: "Tail logs",
        description:
          "Lines written after the token, in the order they were written, oldest first; without after, the newest 50 written in the last hour and a token. A line shows once it has been written for three seconds. Poll with the after each answer gives.",
        parameters: [
          Q,
          APPS,
          ENVIRONMENT,
          query("after", "The after the last call gave."),
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: TAIL_MAX },
            description: "500 with after, 50 without, when left out.",
          },
        ],
        responses: {
          "200": jsonResponse("The lines and the token.", ref("LogTail")),
          ...reading,
        },
      },
    },
    "/logs/{logId}": {
      get: {
        tags: ["Logs"],
        operationId: "getLog",
        summary: "A log line",
        description:
          "The line, the 25 lines before and after it from its app and service, and the issues whose events carry its trace.",
        parameters: [
          {
            name: "logId",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "The line's id, as a list gives it.",
          },
          {
            ...query("app", "The line's app, by id or slug."),
            required: true,
          },
        ],
        responses: {
          "200": jsonResponse("The line.", ref("LogDetail")),
          ...errors(400, 401, 404, 429, 500, 503),
        },
      },
    },
    "/logs/volume": {
      get: {
        tags: ["Logs"],
        operationId: "logVolume",
        summary: "Log volume",
        description:
          "Lines per bucket by severity range, 60 to 120 buckets over the range widened to whole buckets. With no search, from the per-minute sums kept 400 days; with one, counted from the lines.",
        parameters: [Q, APPS, ENVIRONMENT, ...WINDOW],
        responses: {
          "200": jsonResponse("The buckets.", ref("LogVolume")),
          ...reading,
        },
      },
    },
    "/logs/facets": {
      get: {
        tags: ["Logs"],
        operationId: "logFacets",
        summary: "Log facets",
        description:
          "Counts by level, app, service and environment, and the 20 commonest attribute keys with their 10 commonest values (counts approximate), over the newest minutes holding about 100,000 lines, or with a search over the whole range.",
        parameters: [Q, APPS, ENVIRONMENT, ...WINDOW],
        responses: {
          "200": jsonResponse("The facets.", ref("LogFacets")),
          ...reading,
        },
      },
    },
    "/logs/patterns": {
      get: {
        tags: ["Logs"],
        operationId: "logPatterns",
        summary: "Log patterns",
        description:
          "The commonest patterns of the lines that match (numbers, ids, addresses and quoted strings masked as <*>), most lines first, each with its newest line, first and last seen and its level mix.",
        parameters: [
          Q,
          APPS,
          ENVIRONMENT,
          ...WINDOW,
          {
            name: "limit",
            in: "query",
            schema: {
              type: "integer",
              default: PATTERNS_MAX,
              minimum: 1,
              maximum: PATTERNS_MAX,
            },
          },
        ],
        responses: {
          "200": jsonResponse("The patterns.", ref("LogPatternList")),
          ...reading,
        },
      },
    },
    "/apps/{app}/log-alerts": {
      get: {
        tags: ["Log alerts"],
        operationId: "listLogAlerts",
        summary: "List an app's log alerts",
        description: `Its log alert rules on pages the key reaches, newest first. ${RULES_ON_CALL}`,
        parameters: [APP_PARAM, ...LIST_PARAMS],
        responses: {
          "200": jsonResponse(
            "The rules.",
            obj({
              logAlerts: list(ref("LogAlert")),
              cursor: nullable(
                str(
                  "Give it as ?cursor= for the next page; null when nothing is left.",
                ),
              ),
            }),
          ),
          ...errors(400, 401, 404, 429, 500),
        },
      },
      post: {
        tags: ["Log alerts"],
        operationId: "createLogAlert",
        summary: "Make a log alert",
        description: `What the body leaves out takes the default rule's: at least 10 lines in 5 minutes, firing at once and resolving after 5 quiet minutes, to the page's destinations, paging nobody. At most ${MAX_LOG_RULES} rules per app. ${RULES_ON_CALL}`,
        parameters: [APP_PARAM],
        requestBody: jsonBody(ref("LogAlertInput"), {
          name: "Checkout 5xx",
          query: "service:checkout http.status_code:>=500",
          threshold: 20,
          windowMinutes: 5,
          environments: ["production"],
        }),
        responses: {
          "201": jsonResponse("The rule.", obj({ logAlert: ref("LogAlert") })),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/apps/{app}/log-alerts/{ruleId}": {
      get: {
        tags: ["Log alerts"],
        operationId: "getLogAlert",
        summary: "One log alert",
        description: RULES_ON_CALL,
        parameters: [APP_PARAM, RULE_PARAM],
        responses: {
          "200": jsonResponse("The rule.", obj({ logAlert: ref("LogAlert") })),
          ...errors(401, 404, 429, 500),
        },
      },
      patch: {
        tags: ["Log alerts"],
        operationId: "updateLogAlert",
        summary: "Change a log alert",
        description: `What the body leaves out stays. Its condition starts over; turning it off resolves its alert. ${RULES_ON_CALL}`,
        parameters: [APP_PARAM, RULE_PARAM],
        requestBody: jsonBody(ref("LogAlertInput"), { enabled: false }),
        responses: {
          "200": jsonResponse(
            "The rule after.",
            obj({ logAlert: ref("LogAlert") }),
          ),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
      delete: {
        tags: ["Log alerts"],
        operationId: "removeLogAlert",
        summary: "Remove a log alert",
        description: `Resolves its open alert. Without confirm, answers with what it would do. ${RULES_ON_CALL}`,
        parameters: [
          APP_PARAM,
          RULE_PARAM,
          query(
            "confirm",
            'true goes ahead; "confirm": true in the body does the same. Left out, the answer says what would happen and nothing changes.',
            { type: "boolean" },
          ),
        ],
        responses: {
          "200": jsonResponse(
            "Without confirm: what it would do.",
            obj({
              done: bool("false: nothing changed yet."),
              confirm: bool("true: send confirm to go ahead."),
              summary: str("What it would do, in words."),
              logAlert: ref("LogAlert"),
              openAlerts: int("Its open alerts, resolved on removal."),
            }),
          ),
          "204": { description: "Removed." },
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
  };
}

/** The saved views routes. */
export function viewPaths() {
  return {
    "/views": {
      get: {
        tags: ["Views"],
        operationId: "listViews",
        summary: "List saved views",
        description:
          "The team's saved views, by area then name. A key held to a page sees only its apps in each.",
        parameters: [
          query("area", "Only this area's; every area when left out.", {
            enum: [...VIEW_AREAS],
          }),
        ],
        responses: {
          "200": jsonResponse("The views.", ref("SavedViewList")),
          ...errors(400, 401, 404, 429, 500),
        },
      },
      post: {
        tags: ["Views"],
        operationId: "createView",
        summary: "Save a view",
        description:
          "Saves a search and the filter bar under a name for the team; up to 100 in an area. A key held to a page names its apps in filters.apps.",
        requestBody: jsonBody(ref("SavedViewInput"), {
          area: "logs",
          name: "Checkout errors",
          query: "service:checkout level:>=error",
          filters: { apps: ["checkout-api"], environment: "production" },
        }),
        responses: {
          "201": jsonResponse("The view.", ref("SavedView")),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/views/{viewId}": {
      patch: {
        tags: ["Views"],
        operationId: "updateView",
        summary: "Change a view",
        description:
          "Any of name, query and filters; filters are replaced whole.",
        parameters: [VIEW_PARAM],
        requestBody: jsonBody(ref("SavedViewPatch"), {
          name: "Checkout 5xx",
        }),
        responses: {
          "200": jsonResponse("The view after.", ref("SavedView")),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
      delete: {
        tags: ["Views"],
        operationId: "removeView",
        summary: "Remove a view",
        description:
          'Removes it for everyone on the team. Without "confirm": true in the body (or ?confirm=true) nothing changes and the answer says what it would do.',
        parameters: [
          VIEW_PARAM,
          query(
            "confirm",
            'true goes ahead; "confirm": true in the body does the same. Left out, the answer says what would happen and nothing changes.',
            { type: "boolean" },
          ),
        ],
        responses: {
          "200": jsonResponse(
            "What it would do, without confirm.",
            ref("SavedViewRemoval"),
          ),
          "204": { description: "Removed." },
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
  };
}
