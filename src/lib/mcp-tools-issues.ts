import { getDrizzle } from "@/db";
import { ISSUE_PRIORITIES, ISSUE_STATUSES } from "@/db/schema";
import type { Caller } from "./api";
import {
  commentOnIssue,
  getEvent,
  getIssue,
  getRelease,
  listIssueEvents,
  listIssuesFor,
  listReleasesFor,
  listSourceMaps,
  mergeIssuesFor,
  searchEvents,
  updateIssue,
  updateIssuesFor,
} from "./api-issues";
import { RANGES } from "./filters";
import { ISSUE_SORTS, LIST_TABS } from "./issues";
import { objectSchema, type McpTool } from "./mcp";

/**
 * Issues, events, releases and source map bundles on the keyed MCP
 * endpoint, answering what the REST calls answer (src/lib/api-issues.ts).
 * Each takes `appId`, which holds it to one app; an app's own address
 * fills it.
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
    "Apps by id or slug, from list_apps; every app the key reaches when left out. appId wins over it.",
};
const ISSUE_ID = {
  type: "string",
  description: "The issue's id, or its short id such as WEB-12.",
};
const ENVIRONMENT = {
  type: "string",
  description:
    "An environment's name, such as production. Every one when left out.",
};
const RANGE = {
  type: "string",
  enum: [...RANGES],
  description: "How far back. 14d when left out.",
};
const CURSOR = {
  type: "string",
  description: "The cursor the last page gave, for the next one.",
};
const LIMIT = {
  type: "integer",
  description: "How many, from 1 to 100. Default 25.",
};

/** What update_issue and update_issues change. */
const CHANGES = {
  status: {
    type: "string",
    enum: [...ISSUE_STATUSES],
    description: "resolved, unresolved or archived.",
  },
  until: {
    type: "string",
    description:
      "With archived: when the archive ends, ISO 8601, within a year. For good when left out.",
  },
  resolveInNextRelease: {
    type: "boolean",
    description:
      "true: resolves once a release after the app's newest reports in.",
  },
  priority: {
    type: "string",
    enum: [...ISSUE_PRIORITIES],
    description: "high, medium or low.",
  },
  assignee: {
    type: ["string", "null"],
    description: "A team member's email or id; empty or null for nobody.",
  },
  reviewed: {
    type: "boolean",
    description: "true takes it off the For review tab.",
  },
};

/** The tools, for a team with errors; accountTools leaves out the writing ones for a read key. */
export function issueTools(caller: Caller, request: Request | null): McpTool[] {
  const db = getDrizzle();
  return [
    {
      name: "list_issues",
      appArg: "appId",
      description:
        "Issues as the dashboard lists them, with counts for the environment and range: a tab (unresolved by default), a sort, and q in the search language (/docs/search on this server) as Issues reads it: words, /regex/, level:error, category:billing, priority:high, assigned:me, is:unresolved, age:-24h, field:value, with -term or !key:value to leave out, a OR b, key:[a, b], * at either end of a value, key:>500 and has:key. Pages with cursor.",
      inputSchema: objectSchema({
        appId: APP_ID,
        apps: APPS,
        environment: ENVIRONMENT,
        range: RANGE,
        tab: {
          type: "string",
          enum: [...LIST_TABS],
          description:
            "unresolved, review, regressed, archived, resolved, or all for every status.",
        },
        sort: {
          type: "string",
          enum: [...ISSUE_SORTS],
          description: "last (seen), first (seen), events or users.",
        },
        q: { type: "string", description: "The search, as Issues reads it." },
        cursor: CURSOR,
        limit: LIMIT,
      }),
      run: (args) => listIssuesFor(db, caller, args, Date.now()),
    },
    {
      name: "get_issue",
      appArg: "appId",
      description:
        "One issue: its level and category as its app's schema shows them, counts for the environment and range, first and last release, its latest event in short (exception type and value, frames oldest first with file, function, line and source lines, the last 20 breadcrumbs, tags), the most common tag values, and its activity with comments.",
      inputSchema: objectSchema(
        {
          issueId: ISSUE_ID,
          appId: APP_ID,
          environment: ENVIRONMENT,
          range: RANGE,
        },
        ["issueId"],
      ),
      run: (args) =>
        getIssue(db, caller, String(args.issueId ?? ""), args, Date.now()),
    },
    {
      name: "list_issue_events",
      appArg: "appId",
      description:
        "An issue's events, newest first, in an environment and within a range when given. get_event reads one whole.",
      inputSchema: objectSchema(
        {
          issueId: ISSUE_ID,
          appId: APP_ID,
          environment: ENVIRONMENT,
          range: {
            type: "string",
            enum: [...RANGES],
            description: "How far back. Every event kept when left out.",
          },
          cursor: CURSOR,
          limit: LIMIT,
        },
        ["issueId"],
      ),
      run: (args) =>
        listIssueEvents(
          db,
          caller,
          String(args.issueId ?? ""),
          args,
          Date.now(),
        ),
    },
    {
      name: "update_issue",
      appArg: "appId",
      write: true,
      annotations: { destructiveHint: true, openWorldHint: true },
      description:
        "Changes an issue: status (resolved, unresolved, archived, with until for an archive that ends), resolveInNextRelease, priority, assignee (a team member's email or id, or null), reviewed. Resolving or archiving resolves its alerts, which tells whoever they went to. Needs a write key.",
      inputSchema: objectSchema(
        {
          issueId: ISSUE_ID,
          appId: APP_ID,
          ...CHANGES,
        },
        ["issueId"],
      ),
      run: (args) =>
        updateIssue(db, caller, String(args.issueId ?? ""), args, Date.now()),
    },
    {
      name: "update_issues",
      appArg: "appId",
      write: true,
      annotations: { destructiveHint: true, openWorldHint: true },
      description:
        "Makes one change to up to 100 issues at once, as update_issue does to one: status (resolved, unresolved, archived, with until), resolveInNextRelease, priority, assignee, reviewed. Every issue must be found, or nothing changes. Resolving or archiving resolves their alerts, which tells whoever they went to. Needs a write key.",
      inputSchema: objectSchema(
        {
          issueIds: {
            type: "array",
            items: { type: "string" },
            description: "1 to 100 issues, by id or short id.",
          },
          appId: APP_ID,
          ...CHANGES,
        },
        ["issueIds"],
      ),
      run: (args) => updateIssuesFor(db, caller, args, Date.now()),
    },
    {
      name: "comment_on_issue",
      appArg: "appId",
      write: true,
      description:
        "Adds a comment to an issue's activity, in the name of the key's maker. Needs a write key.",
      inputSchema: objectSchema(
        {
          issueId: ISSUE_ID,
          appId: APP_ID,
          body: {
            type: "string",
            description: "The comment, up to 5,000 characters.",
          },
        },
        ["issueId", "body"],
      ),
      run: (args) =>
        commentOnIssue(
          db,
          caller,
          String(args.issueId ?? ""),
          args,
          Date.now(),
        ),
    },
    {
      name: "merge_issues",
      appArg: "appId",
      write: true,
      annotations: { destructiveHint: true, openWorldHint: true },
      description:
        "Merges issues of one app into the oldest: their events, hashes and activity move to it and the others are removed, with their alerts resolved. Cannot be undone. Without confirm it changes nothing and answers what it would do: show that to the person, and call again with confirm true only after they say yes. Needs a write key.",
      inputSchema: objectSchema(
        {
          issueIds: {
            type: "array",
            items: { type: "string" },
            description: "2 to 50 issues, by id or short id.",
          },
          appId: APP_ID,
          confirm: {
            type: "boolean",
            description: "true makes the merge.",
          },
        },
        ["issueIds"],
      ),
      run: (args) => mergeIssuesFor(db, caller, request, args, Date.now()),
    },
    {
      name: "search_events",
      appArg: "appId",
      description:
        "Events as Explore finds them, newest first: in an environment and range, at levels and in categories (by key or label), with fields holding values, and with words in the title, culprit or message. q is the search language (/docs/search on this server) as Explore reads it: words, phrases and /regex/ in the title, culprit or message, level:, category:, field:value, with -term or !key:value to leave out, a OR b, key:[a, b], * at either end of a value, key:>500 and has:key. Pages with cursor.",
      inputSchema: objectSchema({
        appId: APP_ID,
        apps: APPS,
        environment: ENVIRONMENT,
        range: RANGE,
        level: {
          type: "array",
          items: { type: "string" },
          description: "Levels, by key or label.",
        },
        category: {
          type: "array",
          items: { type: "string" },
          description: "Categories, by key or label.",
        },
        fields: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            'Fields and the value each must hold: {"route": "/pay"}. Up to 10.',
        },
        q: { type: "string", description: "The search, as Explore reads it." },
        cursor: CURSOR,
        limit: LIMIT,
      }),
      run: (args) => searchEvents(db, caller, args, Date.now()),
    },
    {
      name: "get_event",
      appArg: "appId",
      description:
        "One event by its id, whole as it was stored and scrubbed: exceptions and frames with variables, breadcrumbs, request, user, contexts, tags, extra, the grouping used, and its issue.",
      inputSchema: objectSchema(
        {
          eventId: {
            type: "string",
            description: "The event id: 32 hex digits, dashes or not.",
          },
          appId: APP_ID,
        },
        ["eventId"],
      ),
      run: (args) => getEvent(db, caller, String(args.eventId ?? ""), args),
    },
    {
      name: "list_releases",
      appArg: "appId",
      description:
        "Releases of the key's apps, newest first, each with its events and the issues it brought, brought back and resolved. Pages with cursor.",
      inputSchema: objectSchema({
        appId: APP_ID,
        apps: APPS,
        cursor: CURSOR,
        limit: LIMIT,
      }),
      run: (args) => listReleasesFor(db, caller, args),
    },
    {
      name: "get_release",
      appArg: "appId",
      description:
        "One release, by id or, with appId, by version: its new, regressed and resolved issues, and the deploy marker of its version on the app's page.",
      inputSchema: objectSchema(
        {
          releaseId: {
            type: "string",
            description: "The release id, or its version with appId.",
          },
          appId: APP_ID,
        },
        ["releaseId"],
      ),
      run: (args) => getRelease(db, caller, String(args.releaseId ?? ""), args),
    },
    {
      name: "list_sourcemaps",
      appArg: "appId",
      description:
        "An app's uploaded source map bundles, newest first: release, dist, how many maps and their debug ids, size. Pages with cursor.",
      inputSchema: objectSchema(
        {
          appId: APP_ID,
          release: {
            type: "string",
            description: "Only the bundles of this release.",
          },
          cursor: CURSOR,
          limit: LIMIT,
        },
        ["appId"],
      ),
      run: (args) => listSourceMaps(db, caller, String(args.appId ?? ""), args),
    },
  ];
}
