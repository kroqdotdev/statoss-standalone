import { ISSUE_PRIORITIES, ISSUE_STATUSES } from "@/db/schema";
import { SCHEMA_COLORS } from "./app-schema";
import { DEFAULT_RANGE, RANGES } from "./filters";
import { ISSUE_SORTS, LIST_TABS } from "./issues";

/**
 * Issues, events, releases and source map bundles in the OpenAPI document. openapi.ts adds these to the document with the
 * apps routes, once errors open to every team.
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
const CURSOR = nullable(
  str("Pass it as cursor for the next page; null on the last."),
);
const APP_REF = obj({
  id: str("The app id."),
  name: str("The app's name."),
  slug: str("The app's slug."),
});
const SHOWN = (what: string) =>
  obj({
    key: str(`The ${what} it reads as, merges followed.`),
    label: str("The name shown."),
    color: str("A colour by name.", { enum: [...SCHEMA_COLORS] }),
  });

const issueProperties: Record<string, Schema> = {
  id: str("The issue id."),
  shortId: str("The app's slug upper-cased and a number: WEB-12."),
  app: APP_REF,
  title: str("The exception's type and value, or the message."),
  culprit: str("Where it happened: a function and file, or a transaction."),
  type: str("error for an exception, default for a message.", {
    enum: ["error", "default"],
  }),
  platform: str("As the SDK sent it, such as node or javascript."),
  level: SHOWN("level"),
  category: nullable(SHOWN("category")),
  status: str("Where it stands.", { enum: [...ISSUE_STATUSES] }),
  substatus: nullable(
    str("Why it is unresolved; null when it is not.", {
      enum: ["new", "ongoing", "regressed"],
    }),
  ),
  priority: str("Set by its level until someone sets it.", {
    enum: [...ISSUE_PRIORITIES],
  }),
  assignee: nullable(
    obj({
      id: str("The person's id."),
      name: str("Their name."),
      email: str("Their email."),
    }),
  ),
  firstSeen: TIME,
  lastSeen: TIME,
  firstRelease: nullable(str("The release its first event named.")),
  lastRelease: nullable(str("The release its latest event named.")),
  timesSeen: int("Events counted since it was made."),
  counts: nullable(
    obj({
      events: int("Events in the environment and range asked."),
      users: int("Users they reached, as far as events say."),
    }),
  ),
  resolvedAt: nullable(TIME),
  resolvedInRelease: nullable(str("The release that resolved it.")),
  archivedUntil: nullable(TIME),
  resolveInNextRelease: nullable(
    obj({
      after: nullable(
        str("The app's newest release when asked; null when it had none."),
      ),
      since: TIME,
    }),
  ),
  reviewed: bool("Taken off the For review tab."),
  url: str("The issue in the dashboard."),
};

const releaseProperties: Record<string, Schema> = {
  id: str("The release id."),
  app: APP_REF,
  version: str("As events and sentry-cli name it."),
  firstSeen: nullable(TIME),
  lastSeen: nullable(TIME),
  events: int("Events that named it."),
  releasedAt: nullable(TIME),
  createdAt: TIME,
  newIssues: int("Issues its events brought."),
  regressions: int("Issues it brought back."),
  resolved: int("Issues it resolved, from resolve in the next release."),
};

const EVENT_ROW = obj({
  id: str("The event id, 32 hex digits."),
  timestamp: TIME,
  app: APP_REF,
  issue: nullable(
    obj({ id: str("The issue id."), shortId: str("Such as WEB-12.") }),
  ),
  level: SHOWN("level"),
  category: nullable(SHOWN("category")),
  title: str("The exception's type and value, or the message."),
  culprit: str("Where it happened."),
  environment: nullable(str("As sent.")),
  release: nullable(str("As sent.")),
});

/** What PATCH /issues/{issueId} and PATCH /issues change. */
const ISSUE_PATCH_PROPERTIES: Record<string, Schema> = {
  status: str("A new status.", { enum: [...ISSUE_STATUSES] }),
  until: str(
    "With archived: when the archive ends, ISO 8601, within a year. For good when left out.",
    { format: "date-time" },
  ),
  resolveInNextRelease: bool(
    "true: resolves once a release after the app's newest reports in. Not with status.",
  ),
  priority: str("high, medium or low.", { enum: [...ISSUE_PRIORITIES] }),
  assignee: nullable(str("A team member's email or id; null for nobody.")),
  reviewed: bool("true takes it off the For review tab."),
};

export const issueSchemas: Record<string, Schema> = {
  Issue: obj(issueProperties),
  IssueFrame: obj({
    file: str("The file's name."),
    path: nullable(str("Its full path or URL.")),
    function: nullable(str("The function.")),
    module: nullable(str("The module.")),
    line: nullable(int("The line.")),
    column: nullable(int("The column.")),
    inApp: bool("The app's own code, not a library's."),
    preContext: list(str("Source lines before the line.")),
    contextLine: nullable(str("The line itself.")),
    postContext: list(str("Source lines after the line.")),
  }),
  IssueBreadcrumb: obj({
    timestamp: nullable(TIME),
    type: str("Such as default, http or navigation."),
    category: str("Such as console, fetch or ui.click."),
    level: str("As sent."),
    message: str("What happened."),
    data: nullable({ type: "object", description: "As sent, scrubbed." }),
  }),
  IssueEventSummary: obj({
    id: str("The event id, 32 hex digits."),
    timestamp: TIME,
    received: TIME,
    level: str("As the SDK sent it."),
    platform: str("As sent."),
    environment: nullable(str("As sent.")),
    release: nullable(str("As sent.")),
    transaction: nullable(str("As sent.")),
    message: nullable(
      str("The formatted message, else the exception's value."),
    ),
    handled: nullable(bool("False when an exception was not handled.")),
    exception: nullable(
      obj({
        type: str("The thrown exception's type."),
        value: str("Its message."),
        module: nullable(str("Its module.")),
        mechanism: nullable(str("How the SDK caught it.")),
      }),
    ),
    chained: list(
      obj({
        type: str("An exception it was chained to."),
        value: str("Its message."),
      }),
    ),
    frames: {
      ...list(ref("IssueFrame")),
      description:
        "The thrown exception's frames, else the message's stack: oldest first, the last where it was thrown.",
    },
    breadcrumbs: {
      ...list(ref("IssueBreadcrumb")),
      description: "The last 20, oldest first.",
    },
    tags: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "The event's tags.",
    },
  }),
  IssueTag: obj({
    key: str("The tag."),
    label: str("Its name in the app's schema."),
    total: int("Events in the range that carried it."),
    values: list(
      obj({ value: str("A value."), count: int("Events with it.") }),
    ),
  }),
  IssueActivity: obj({
    id: str("The line's id."),
    at: TIME,
    kind: str(
      "comment, resolved, unresolved, archived, regressed, resolve-next, priority, assigned, merged or first-seen.",
    ),
    by: nullable(str("Who: a person's name or email; null for StatOSS.")),
    body: str("The comment, or what changed."),
  }),
  IssueDetail: obj({
    ...issueProperties,
    latestEvent: nullable(ref("IssueEventSummary")),
    tags: {
      ...list(ref("IssueTag")),
      description:
        "Each tag's five most common values in the range, among the issue's newest 50,000 events when it has more.",
    },
    activity: {
      ...list(ref("IssueActivity")),
      description: "The latest 50, newest first.",
    },
    eventsError: nullable(
      str(
        "Set when events could not be read: counts, tags and the event are then empty.",
      ),
    ),
  }),
  IssueList: obj({
    issues: list(ref("Issue")),
    total: int("Issues that matched, of at most the 1,000 seen latest."),
    cursor: CURSOR,
    countsError: nullable(str("Set when counts could not be read.")),
  }),
  IssuePatch: obj(ISSUE_PATCH_PROPERTIES),
  IssueBulkPatch: obj(
    {
      issueIds: list(str("1 to 100 issues, by id or short id.")),
      appId: str("Holds the change to this app, by id or slug."),
      ...ISSUE_PATCH_PROPERTIES,
    },
    ["issueIds"],
  ),
  IssueBulkResult: obj({
    issues: {
      ...list(ref("Issue")),
      description: "The issues after, in the order asked.",
    },
  }),
  IssueComment: obj({
    id: nullable(str("The activity line's id.")),
    at: TIME,
    by: nullable(str("The key's maker.")),
    body: str("The comment."),
  }),
  IssueMerge: obj({
    merged: bool("false: nothing changed, this is what it would do."),
    summary: str("What it did or would do, in words."),
    into: ref("Issue"),
    from: {
      ...list(ref("Issue")),
      description: "The issues merged away, as they were.",
    },
  }),
  EventRow: EVENT_ROW,
  EventList: obj({ events: list(ref("EventRow")), cursor: CURSOR }),
  Event: obj({
    id: str("The event id, 32 hex digits."),
    app: APP_REF,
    issue: nullable(
      obj({ id: str("The issue id."), shortId: str("Such as WEB-12.") }),
    ),
    event: {
      type: "object",
      description:
        "The event as StoredEvent keeps it, scrubbed as it was stored.",
    },
  }),
  Release: obj(releaseProperties),
  ReleaseList: obj({ releases: list(ref("Release")), cursor: CURSOR }),
  ReleaseDetail: obj({
    ...releaseProperties,
    issues: obj({
      new: list(ref("Issue")),
      regressed: list(ref("Issue")),
      resolved: list(ref("Issue")),
    }),
    deploy: nullable(ref("Deploy")),
  }),
  SourceMapBundle: obj({
    id: str("The bundle id."),
    checksum: str("The sha1 of its zip."),
    release: nullable(str("The release it was uploaded for.")),
    dist: nullable(str("The dist it was uploaded for.")),
    maps: int("Source maps stored from it."),
    debugIds: list(str("A map's debug id.")),
    size: int("Bytes of the zip."),
    createdAt: TIME,
  }),
  SourceMapList: obj({
    app: ref("App"),
    bundles: list(ref("SourceMapBundle")),
    cursor: CURSOR,
  }),
};

export const issueTags = [
  {
    name: "Issues",
    description:
      "The events of an app grouped into issues, as the dashboard's Issues lists them, and the changes people make to them.",
  },
  {
    name: "Events",
    description: "Events as Explore finds them, and one whole.",
  },
  {
    name: "Releases",
    description:
      "Releases read from events or made by sentry-cli, and the source map bundles uploaded for them.",
  },
];

const errorText: Record<number, string> = {
  400: "The query or body did not pass validation.",
  401: "No key, or a key that is not valid.",
  403: "A read-only key on a write route.",
  404: "Nothing by that id that this key reaches.",
  429: "More than 120 requests in a minute on this key. Retry-After says in how many seconds the minute is up.",
  500: "Something went wrong on the server.",
  503: "Events could not be read just now; try again shortly.",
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

const APPS = query(
  "apps",
  "Apps by id or slug, comma-separated; every app the key reaches when left out.",
);
const ENVIRONMENT = query(
  "environment",
  "An environment's name; every one when left out.",
);
const RANGE = query("range", "How far back.", {
  enum: [...RANGES],
  default: DEFAULT_RANGE,
});
const CURSOR_PARAM = query(
  "cursor",
  "The cursor the last page gave, for the next one.",
);
const LIMIT = {
  name: "limit",
  in: "query",
  schema: { type: "integer", default: 25, minimum: 1, maximum: 100 },
};
const ISSUE_PARAM = {
  name: "issueId",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The issue's id, or its short id such as WEB-12.",
};

const exampleIssue = {
  id: "2b7e1c4d-8888-4f1a-9b2c-3d4e5f6a7b8c",
  shortId: "CHECKOUT-API-12",
  app: {
    id: "6e5d4c3b-7777-4b8a-9c0d-1e2f3a4b5c6d",
    name: "Checkout API",
    slug: "checkout-api",
  },
  title: "TypeError: Cannot read properties of undefined (reading 'total')",
  culprit: "priceCart (src/cart.ts)",
  type: "error",
  platform: "node",
  level: { key: "error", label: "Error", color: "red" },
  category: { key: "billing", label: "Billing", color: "plum" },
  status: "unresolved",
  substatus: "new",
  priority: "high",
  assignee: null,
  firstSeen: "2026-10-08T09:12:44.000Z",
  lastSeen: "2026-10-08T11:58:02.000Z",
  firstRelease: "checkout-api@2.14.0",
  lastRelease: "checkout-api@2.14.0",
  timesSeen: 214,
  counts: { events: 214, users: 37 },
  resolvedAt: null,
  resolvedInRelease: null,
  archivedUntil: null,
  resolveInNextRelease: null,
  reviewed: false,
  url: "https://status.example.com/app/issues/2b7e1c4d-8888-4f1a-9b2c-3d4e5f6a7b8c",
};

/** The issues, events, releases and source map routes. */
export function issuePaths() {
  return {
    "/issues": {
      get: {
        tags: ["Issues"],
        operationId: "listIssues",
        summary: "List issues",
        description:
          "Issues of the key's apps seen in the range, as the dashboard lists them, with counts for the environment and range. q is the search language (/docs/search) as Issues reads it: words in the title and culprit, /regex/, level:, category:, priority:, assigned:, is:, age:, firstSeen:, lastSeen:, times_seen: and fields such as browser:Firefox, with -term or !key:value to leave out, a OR b, key:[a, b], * at either end of a value, key:>500 and has:key. Of the 1,000 seen latest. A search that does not read answers 400 with why.",
        parameters: [
          APPS,
          ENVIRONMENT,
          RANGE,
          query("tab", "Which issues; all for every status.", {
            enum: [...LIST_TABS],
            default: "unresolved",
          }),
          query("sort", "last and first are by when seen.", {
            enum: [...ISSUE_SORTS],
            default: "last",
          }),
          query("q", "The search (/docs/search), up to 500 characters."),
          CURSOR_PARAM,
          LIMIT,
        ],
        responses: {
          "200": jsonResponse("The issues.", ref("IssueList"), {
            issues: [exampleIssue],
            total: 1,
            cursor: null,
            countsError: null,
          }),
          ...errors(400, 401, 404, 429, 500),
        },
      },
      patch: {
        tags: ["Issues"],
        operationId: "updateIssues",
        summary: "Change many issues",
        description:
          "One change to up to 100 issues at once, by id or short id, in any of the key's apps: any of status, resolveInNextRelease, priority, assignee and reviewed, as PATCH /issues/{issueId} takes them. Every issue must be found, or nothing changes. Resolving or archiving resolves their alerts, which tells whoever they went to.",
        requestBody: jsonBody(ref("IssueBulkPatch"), {
          issueIds: ["CHECKOUT-API-12", "CHECKOUT-API-15"],
          status: "resolved",
        }),
        responses: {
          "200": jsonResponse("The issues after.", ref("IssueBulkResult")),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/issues/{issueId}": {
      get: {
        tags: ["Issues"],
        operationId: "getIssue",
        summary: "An issue",
        description:
          "The issue with counts and its tags' common values over the environment and range, its latest event in short (exception, frames with source lines, the last 20 breadcrumbs, tags) and its activity. If events cannot be read, the issue still comes back, with eventsError set.",
        parameters: [ISSUE_PARAM, ENVIRONMENT, RANGE],
        responses: {
          "200": jsonResponse("The issue.", ref("IssueDetail")),
          ...errors(400, 401, 404, 429, 500),
        },
      },
      patch: {
        tags: ["Issues"],
        operationId: "updateIssue",
        summary: "Change an issue",
        description:
          "Any of status, resolveInNextRelease, priority, assignee and reviewed, made in that order. Resolving or archiving resolves the issue's alerts, which tells whoever they went to.",
        parameters: [ISSUE_PARAM],
        requestBody: jsonBody(ref("IssuePatch"), {
          status: "resolved",
          assignee: "ana@example.com",
        }),
        responses: {
          "200": jsonResponse("The issue after.", ref("Issue")),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/issues/{issueId}/events": {
      get: {
        tags: ["Issues"],
        operationId: "listIssueEvents",
        summary: "An issue's events",
        description:
          "Newest first, in the environment, and within the range when one is given; every event kept otherwise.",
        parameters: [
          ISSUE_PARAM,
          ENVIRONMENT,
          query("range", "How far back; every event kept when left out.", {
            enum: [...RANGES],
          }),
          CURSOR_PARAM,
          LIMIT,
        ],
        responses: {
          "200": jsonResponse("The events.", ref("EventList")),
          ...errors(400, 401, 404, 429, 500, 503),
        },
      },
    },
    "/issues/{issueId}/comments": {
      post: {
        tags: ["Issues"],
        operationId: "commentOnIssue",
        summary: "Comment on an issue",
        description:
          "Adds a comment to its activity, in the name of the key's maker.",
        parameters: [ISSUE_PARAM],
        requestBody: jsonBody(
          obj({ body: str("Up to 5,000 characters.") }, ["body"]),
          { body: "Fixed in 2.14.1, deploying now." },
        ),
        responses: {
          "201": jsonResponse("The comment.", ref("IssueComment")),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/issues/merge": {
      post: {
        tags: ["Issues"],
        operationId: "mergeIssues",
        summary: "Merge issues",
        description:
          'Merges issues of one app into the oldest: their events, hashes and activity move to it and the others are removed, with their alerts resolved. A merge cannot be undone, so without "confirm": true the answer says what it would do and nothing changes.',
        requestBody: jsonBody(
          obj(
            {
              issueIds: list(str("2 to 50 issues, by id or short id.")),
              confirm: bool("true makes the merge."),
            },
            ["issueIds"],
          ),
          { issueIds: ["CHECKOUT-API-12", "CHECKOUT-API-15"], confirm: true },
        ),
        responses: {
          "200": jsonResponse("What it did, or would do.", ref("IssueMerge")),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/events": {
      get: {
        tags: ["Events"],
        operationId: "searchEvents",
        summary: "Search events",
        description:
          "Events as Explore finds them, newest first: in the apps, environment and range, at the levels and in the categories (by key or label), with each field holding its value, and matching q. q is the search language (/docs/search) as Explore reads it: words, phrases and /regex/ in the title, culprit or message, level:, category: and fields, with -term or !key:value to leave out, a OR b, key:[a, b], * at either end of a value, key:>500 and has:key. A search that does not read answers 400 with why.",
        parameters: [
          APPS,
          ENVIRONMENT,
          RANGE,
          query("level", "A level by key or label; give it again for more."),
          query(
            "category",
            "A category by key or label; give it again for more.",
          ),
          query(
            "field",
            "key:value, such as route:/pay; give it again for more, up to 10.",
          ),
          query("q", "The search (/docs/search), up to 200 characters."),
          CURSOR_PARAM,
          LIMIT,
        ],
        responses: {
          "200": jsonResponse("The events.", ref("EventList")),
          ...errors(400, 401, 404, 429, 500, 503),
        },
      },
    },
    "/events/{eventId}": {
      get: {
        tags: ["Events"],
        operationId: "getEvent",
        summary: "An event",
        description:
          "The whole event as it was stored, scrubbed, with its issue: exceptions and frames with variables, breadcrumbs, request, user, contexts, tags, extra and the grouping used.",
        parameters: [
          {
            name: "eventId",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "32 hex digits, dashes or not.",
          },
          query(
            "app",
            "The app's id or slug; every app the key reaches when left out.",
          ),
        ],
        responses: {
          "200": jsonResponse("The event.", ref("Event")),
          ...errors(401, 404, 429, 500, 503),
        },
      },
    },
    "/releases": {
      get: {
        tags: ["Releases"],
        operationId: "listReleases",
        summary: "List releases",
        description:
          "Releases of the key's apps, newest first by their first event, with the issues each brought, brought back and resolved.",
        parameters: [APPS, CURSOR_PARAM, LIMIT],
        responses: {
          "200": jsonResponse("The releases.", ref("ReleaseList")),
          ...errors(400, 401, 404, 429, 500),
        },
      },
    },
    "/releases/{releaseId}": {
      get: {
        tags: ["Releases"],
        operationId: "getRelease",
        summary: "A release",
        description:
          "Its new, regressed and resolved issues, up to 200 each, and the deploy marker of its version on the app's page.",
        parameters: [
          {
            name: "releaseId",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "The release id, or its version with app.",
          },
          query("app", "The app's id or slug, to name the release by version."),
        ],
        responses: {
          "200": jsonResponse("The release.", ref("ReleaseDetail")),
          ...errors(401, 404, 429, 500),
        },
      },
    },
    "/apps/{app}/sourcemaps": {
      get: {
        tags: ["Releases"],
        operationId: "listSourceMaps",
        summary: "List source map bundles",
        description:
          "The bundles sentry-cli uploaded for the app, newest first, with the debug ids of their maps.",
        parameters: [
          {
            name: "app",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "The app's id or slug, from GET /apps.",
          },
          query("release", "Only the bundles of this release."),
          CURSOR_PARAM,
          LIMIT,
        ],
        responses: {
          "200": jsonResponse("The bundles.", ref("SourceMapList")),
          ...errors(400, 401, 404, 429, 500),
        },
      },
    },
  };
}
