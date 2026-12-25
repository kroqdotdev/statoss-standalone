import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { desc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  alert,
  alertSource,
  issueAlertRule,
  logAlertRule,
  logsSetting,
  app as appTable,
  appKey,
  appNum,
  appRelease,
  issue as issueTable,
  issueHash,
  alertDestination,
  contactMethod,
  coverRequest,
  dashboard,
  dashboardWidget,
  escalationLevel,
  escalationPolicy,
  deploy,
  incident,
  incidentMonitor,
  incidentTemplate,
  incidentUpdate,
  invitation,
  maintenanceSeries,
  member,
  monitor,
  oauthClient,
  oauthGrant,
  oauthToken,
  pageAlertDestination,
  pageViewer,
  savedView,
  schedule,
  scheduleLayer,
  scheduleOverride,
  schemaChange,
  schemaPlan,
  slackWorkspace,
  project,
  statusPage,
  subscriber,
  user,
} from "@/db/schema";
import { planDashboardChange } from "@/lib/api-dashboards";
import { createApiKey } from "@/lib/api-keys";
import { applyChanges, readChanges } from "@/lib/app-schema";
import { setClickHouseForTests, type ChClient } from "@/lib/clickhouse";
import { ensureOwnTeam } from "@/lib/teams";
import { snapshotDb } from "@/lib/test-db";

/*
 * Keeping teams apart (the security page, Teams). Someone in team b calls
 * every server action, dashboard route, API route and MCP tool with team
 * a's ids, and every one must refuse: nothing of a's changes, nothing is
 * sent, nothing of a's comes back. Each call is made again with b's own
 * ids, which must work, so a refusal is the ownership check and not a form
 * that does not read. The session also names team a as its active team,
 * as a person removed from it still would: the membership decides.
 *
 * Every action a module exports is listed here or excused below, so a new
 * one fails this test until it is.
 */

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";
const state = vi.hoisted(() => ({ claimed: "a" as string | null }));

vi.mock("@/lib/session", async () => {
  const { getDrizzle } = await import("@/db");
  const { activeTeam } = await import("@/lib/teams");
  const person = { id: "b", name: "Bo", email: "b@x.test" };
  const session = () => ({
    user: person,
    session: { activeOrganizationId: state.claimed },
  });
  const team = () => activeTeam(getDrizzle(), person, state.claimed);
  return {
    getSession: async () => session(),
    getWritingSession: async () => session(),
    requireSession: async () => session(),
    sessionTeam: () => team(),
    requireTeam: async () => ({ session: session(), team: team() }),
    requireOwner: async () => {
      const t = team();
      if (t.role !== "owner" || t.id !== person.id) throw new Error("notFound");
      return { session: session(), team: t };
    },
    requireStaff: async () => {
      throw new Error("notFound");
    },
  };
});
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
// Work after the answer (cover notices) is left out: only the action's own effects count.
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => undefined,
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
  headers: async () => new Headers(),
}));

// Everything that leaves the process is caught, and counts as an effect.
const sent = vi.hoisted(() => ({
  alerts: vi.fn(),
  mail: vi.fn(),
  usage: vi.fn(),
  checks: vi.fn(),
  drafts: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("@/lib/alerts", async (original) => ({
  ...(await original<typeof import("@/lib/alerts")>()),
  sendAlerts: (
    destinations: Array<{ id: string; kind: string }>,
    event: unknown,
  ) => {
    sent.alerts(destinations, event);
    return Promise.resolve(
      destinations.map((d) => ({
        destinationId: d.id,
        channel: d.kind,
        ok: true,
      })),
    );
  },
}));
vi.mock("@/lib/mail", async (original) => ({
  ...(await original<typeof import("@/lib/mail")>()),
  sendMail: (mail: unknown) => {
    sent.mail(mail);
    return Promise.resolve();
  },
}));
vi.mock("@/lib/scheduler", async (original) => ({
  ...(await original<typeof import("@/lib/scheduler")>()),
  checkMonitorNow: (...args: unknown[]) => {
    sent.checks(...args);
    return Promise.resolve(null);
  },
}));
vi.mock("@/lib/drafts", async (original) => ({
  ...(await original<typeof import("@/lib/drafts")>()),
  draftsEnabled: () => true,
  writeDraft: (...args: unknown[]) => {
    sent.drafts(...args);
    return Promise.resolve({ text: "A draft." });
  },
}));
const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const NOW = Date.now();

type Team = "a" | "b";
/** Each team's API key, made in seed(): its id and its secret. */
const keyIds: Record<Team, string> = { a: "", b: "" };
const secrets: Record<Team, string> = { a: "", b: "" };
/** Each team's dashboard plan, made in seed() with its key. */
const boardPlans: Record<Team, string> = { a: "", b: "" };
const ids = (t: Team) => ({
  team: t,
  page: `p-${t}`,
  monitor: `m-${t}`,
  component: `c-${t}`,
  incident: `i-${t}`,
  update: `u-${t}`,
  maintenance: `w-${t}`,
  template: `t-${t}`,
  subscriber: `s-${t}`,
  /** Another person on the team, by their member id, and an invitation waiting. */
  mate: `${t}3`,
  member: `mem-${t}3`,
  invitation: `inv-${t}`,
  destination: `d-${t}`,
  address: `e-${t}`,
  key: keyIds[t],
  deploy: `dp-${t}`,
  viewer: `v-${t}`,
  source: `src-${t}`,
  alert: `al-${t}`,
  internalIncident: `ii-${t}`,
  schedule: `sc-${t}`,
  layer: `ly-${t}`,
  override: `ov-${t}`,
  policy: `ep-${t}`,
  way: `cm-${t}`,
  cover: `cv-${t}`,
  workspace: `sw-${t}`,
  slack: `ds-${t}`,
  app: `ap-${t}`,
  /** An empty project, and the one the page and the app are in. */
  project: `pr-${t}`,
  projectHome: `ph-${t}`,
  appKey: t.repeat(32),
  issue: `is-${t}`,
  issue2: `is2-${t}`,
  rule: `ru-${t}`,
  ruleSource: `rs-${t}`,
  logRule: `lr-${t}`,
  logRuleSource: `ls-${t}`,
  plan: `pl-${t}`,
  schemaChange: `sch-${t}`,
  dashboard: `db-${t}`,
  widget: `dw-${t}`,
  release: `rl-${t}`,
  /** An event of the issue, in the stand-in ClickHouse below. */
  event: `${t}e`.repeat(16),
  boardPlan: boardPlans[t],
  view: `vw-${t}`,
  /** A log line of the app, in the stand-in ClickHouse below. */
  logLine: `${LOG_NS}-${logIdNum(t).toString(16).padStart(16, "0")}`,
});
type Ids = ReturnType<typeof ids>;

/** Each team's one log line: its time in nanoseconds and its id. */
const LOG_NS = (BigInt(NOW) * BigInt(1_000_000)).toString();
function logIdNum(t: Team): bigint {
  return BigInt(t === "a" ? 10 : 11);
}

/**
 * ClickHouse for the errors calls: one event per team, in its app's
 * first issue, found only by that app's number and hashes.
 */
const fakeClickHouse: ChClient = {
  async query<R>(sql: string, params: Record<string, unknown> = {}) {
    const apps =
      params.app !== undefined
        ? [Number(params.app)]
        : ((params.apps as number[] | undefined) ?? []).map(Number);
    // Logs: one line per team, found only by its app's number.
    if (sql.includes("AS now")) return [{ now: String(NOW) }] as R[];
    if (sql.includes("FROM errors.logs")) {
      if (!sql.includes("AS lid") || params.svc !== undefined) return [];
      return (["a", "b"] as const)
        .filter(
          (t) =>
            apps.includes(t === "a" ? 1 : 2) &&
            (params.tsn === undefined ||
              (params.tsn === LOG_NS && params.id === logIdNum(t).toString())),
        )
        .map((t) => ({
          app_num: t === "a" ? 1 : 2,
          lid: logIdNum(t).toString(),
          tsn: LOG_NS,
          sev: 9,
          stext: "",
          body: `line ${t}`,
          service: "api",
          environment: "",
          release: "",
          source: "json",
          trace_id: "",
          span_id: "",
          attributes: {},
          ph: "1",
          om: String(NOW),
        })) as R[];
    }
    const hashes = (params.hashes as bigint[] | undefined)?.map(String);
    const wanted =
      params.id === undefined ? null : String(params.id).replace(/-/g, "");
    const rows = (["a", "b"] as const)
      .map((t) => ({
        app: t === "a" ? 1 : 2,
        id: ids(t).event,
        hash: `1${t === "a" ? 1 : 2}`,
      }))
      .filter(
        (e) =>
          apps.includes(e.app) &&
          (!hashes || hashes.includes(e.hash)) &&
          (wanted === null || e.id === wanted),
      )
      .map((e) => ({
        ...e,
        app_num: e.app,
        at: String(NOW),
        lvl: "error",
        cat: "",
        title: "Boom",
        culprit: "",
        environment: "",
        release: "",
        body: JSON.stringify({ eventId: e.id, title: "Boom", tags: {} }),
      }));
    return (sql.includes("AS lvl") || sql.includes("body") ? rows : []) as R[];
  },
  async insert() {},
};

function seed() {
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  const { db } = handle;
  for (const t of ["a", "b"] as const) {
    const id = ids(t);
    const person = { id: t, name: t.toUpperCase(), email: `${t}@x.test` };
    db.insert(user)
      .values({ ...person, emailVerified: true })
      .run();
    ensureOwnTeam(db, person);
    db.insert(project)
      .values([
        {
          id: id.project,
          teamId: t,
          name: `Empty ${t}`,
          slug: `empty-${t}`,
          hue: "purple",
          createdAt: NOW,
        },
        {
          id: id.projectHome,
          teamId: t,
          name: `Home ${t}`,
          slug: `home-${t}`,
          hue: "teal",
          createdAt: NOW,
        },
      ])
      .run();
    db.insert(statusPage)
      .values({
        id: id.page,
        userId: t,
        name: `Page ${t}`,
        slug: `page-${t}`,
        customDomain: `status.${t}.example`,
        projectId: id.projectHome,
      })
      .run();
    db.insert(monitor)
      .values([
        {
          id: id.monitor,
          pageId: id.page,
          name: "API",
          url: `https://${t}.example`,
          position: 0,
        },
        {
          id: id.component,
          pageId: id.page,
          name: "Support",
          url: "",
          type: "component",
          position: 1,
        },
      ])
      .run();
    // The window repeats, so stopping it has something to stop.
    db.insert(maintenanceSeries)
      .values({
        id: `${id.maintenance}-series`,
        pageId: id.page,
        cadence: "weekly",
        zone: "UTC",
        firstStartsAt: NOW - 60_000,
        durationMs: 3_660_000,
        title: "Upgrade",
        body: "",
        madeThrough: NOW - 60_000,
      })
      .run();
    db.insert(incident)
      .values([
        {
          id: id.incident,
          pageId: id.page,
          kind: "incident",
          title: "Slow API",
          status: "investigating",
          startedAt: NOW - 60_000,
        },
        {
          id: id.internalIncident,
          pageId: id.page,
          kind: "incident",
          title: "Queue backed up",
          status: "investigating",
          startedAt: NOW - 60_000,
          internal: true,
        },
        {
          id: id.maintenance,
          pageId: id.page,
          kind: "maintenance",
          title: "Upgrade",
          status: "in_progress",
          startedAt: NOW - 60_000,
          endsAt: NOW + 3_600_000,
          seriesId: `${id.maintenance}-series`,
          seriesAt: NOW - 60_000,
        },
      ])
      .run();
    db.insert(incidentMonitor)
      .values({ incidentId: id.incident, monitorId: id.monitor })
      .run();
    db.insert(incidentUpdate)
      .values({
        id: id.update,
        incidentId: id.incident,
        status: "investigating",
        body: "Looking into it.",
        createdAt: NOW - 60_000,
      })
      .run();
    db.insert(incidentTemplate)
      .values({
        id: id.template,
        pageId: id.page,
        name: "Slow",
        kind: "incident",
        title: "Slow",
        body: "Slow.",
      })
      .run();
    db.insert(subscriber)
      .values({
        id: id.subscriber,
        pageId: id.page,
        email: `reader@${t}.example`,
        token: `tok-${t}`,
        confirmedAt: NOW,
      })
      .run();
    db.insert(user)
      .values({ id: id.mate, name: `${t}3`, email: `${id.mate}@x.test` })
      .run();
    db.insert(member)
      .values({
        id: id.member,
        organizationId: t,
        userId: id.mate,
        role: "member",
        createdAt: new Date(NOW),
      })
      .run();
    db.insert(invitation)
      .values({
        id: id.invitation,
        organizationId: t,
        email: `new-${t}@x.test`,
        role: "member",
        status: "pending",
        expiresAt: new Date(NOW + 7 * 24 * 3_600_000),
        createdAt: new Date(NOW),
        inviterId: t,
      })
      .run();
    db.insert(alertDestination)
      .values([
        {
          id: id.destination,
          userId: t,
          kind: "webhook",
          target: `https://hooks.${t}.example/in`,
          secret: `whsec_${t}`,
          confirmedAt: new Date(NOW),
          createdAt: new Date(NOW),
        },
        {
          id: id.address,
          userId: t,
          kind: "email",
          target: `ops@${t}.example`,
          token: `link-${t}`,
          createdAt: new Date(NOW),
        },
        {
          id: id.slack,
          userId: t,
          kind: "slack",
          target: `https://hooks.slack.com/services/${t}`,
          confirmedAt: new Date(NOW),
          createdAt: new Date(NOW),
        },
      ])
      .run();
    db.insert(slackWorkspace)
      .values({
        id: id.workspace,
        teamId: t,
        slackTeamId: `T${t.toUpperCase()}`,
        name: `Slack ${t}`,
        botToken: `xoxb-${t}`,
        createdAt: NOW,
      })
      .run();
    db.insert(pageAlertDestination)
      .values({ pageId: id.page, destinationId: id.destination })
      .run();
    db.insert(deploy)
      .values({ id: id.deploy, pageId: id.page, version: "1.0.0", ts: NOW })
      .run();
    db.insert(pageViewer)
      .values({
        id: id.viewer,
        pageId: id.page,
        email: `viewer@${t}.example`,
        createdAt: new Date(NOW),
      })
      .run();
    db.insert(alertSource)
      .values({
        id: id.source,
        pageId: id.page,
        name: `Grafana ${t}`,
        keyHash: `hash-${t}`,
        key: `${t}`.repeat(32),
        createdAt: NOW,
      })
      .run();
    db.insert(alert)
      .values({
        id: id.alert,
        pageId: id.page,
        sourceId: id.source,
        number: 1,
        dedupKey: "db",
        scope: id.source,
        status: "triggered",
        severity: "critical",
        summary: "Database is down",
        via: "pagerduty",
        createdAt: NOW - 60_000,
        lastTriggeredAt: NOW - 60_000,
      })
      .run();
    db.insert(schedule)
      .values({
        id: id.schedule,
        teamId: t,
        name: "Primary",
        timeZone: "UTC",
        createdAt: NOW,
      })
      .run();
    db.insert(scheduleLayer)
      .values({
        id: id.layer,
        scheduleId: id.schedule,
        position: 0,
        name: "Weekly",
        unit: "week",
        length: 1,
        startsAt: NOW - 86_400_000,
        members: JSON.stringify([t]),
      })
      .run();
    db.insert(scheduleOverride)
      .values({
        id: id.override,
        scheduleId: id.schedule,
        userId: t,
        startsAt: NOW,
        endsAt: NOW + 3_600_000,
        createdAt: NOW,
      })
      .run();
    db.insert(escalationPolicy)
      .values({ id: id.policy, teamId: t, name: "Production", createdAt: NOW })
      .run();
    db.insert(escalationLevel)
      .values({
        id: `el-${t}`,
        policyId: id.policy,
        position: 0,
        delayMinutes: 5,
        targets: JSON.stringify([{ kind: "schedule", id: id.schedule }]),
      })
      .run();
    db.insert(contactMethod)
      .values({
        id: id.way,
        userId: t,
        kind: "ntfy",
        target: `https://ntfy.sh/${t}-phone`,
        createdAt: NOW,
      })
      .run();
    db.insert(appTable)
      .values({
        id: id.app,
        teamId: t,
        num: t === "a" ? 1 : 2,
        name: `Web ${t}`,
        slug: `web-${t}`,
        pageId: id.page,
        projectId: id.projectHome,
        createdAt: NOW,
      })
      .run();
    db.insert(appNum)
      .values({ num: t === "a" ? 1 : 2, appId: id.app })
      .run();
    // Two issues, so a merge has something to merge.
    for (const [n, issueId] of [
      [1, id.issue],
      [2, id.issue2],
    ] as const) {
      db.insert(issueTable)
        .values({
          id: issueId,
          appId: id.app,
          num: n,
          title: `Error ${n}`,
          firstSeen: NOW - 60_000,
          lastSeen: NOW,
          createdAt: NOW,
        })
        .run();
      db.insert(issueHash)
        .values({
          appId: id.app,
          groupHash: `${n}${t === "a" ? 1 : 2}`,
          issueId,
        })
        .run();
    }
    // An issue alert rule, with its source on the team's page.
    db.insert(alertSource)
      .values({
        id: id.ruleSource,
        pageId: id.page,
        name: "New issues",
        kind: "issues",
        keyHash: `issues:${id.ruleSource}`,
        key: "",
        createdAt: NOW,
      })
      .run();
    db.insert(issueAlertRule)
      .values({
        id: id.rule,
        appId: id.app,
        sourceId: id.ruleSource,
        createdAt: NOW,
      })
      .run();
    // A log alert rule, with its source on the team's page.
    db.insert(alertSource)
      .values({
        id: id.logRuleSource,
        pageId: id.page,
        name: "Errors in the logs",
        kind: "logs",
        keyHash: `logs:${id.logRuleSource}`,
        key: "",
        createdAt: NOW,
      })
      .run();
    db.insert(logAlertRule)
      .values({
        id: id.logRule,
        appId: id.app,
        sourceId: id.logRuleSource,
        query: "level:error",
        kind: "match",
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
    // Two keys, so revoking one is allowed.
    db.insert(appKey)
      .values([
        { key: id.appKey, appId: id.app, label: "Default", createdAt: NOW },
        {
          key: (t === "a" ? "1" : "2").repeat(32),
          appId: id.app,
          label: "CI",
          createdAt: NOW + 1,
        },
      ])
      .run();
    const key = createApiKey(
      db,
      { userId: t, name: "CI", access: "write", pageId: null },
      NOW,
    );
    if ("error" in key) throw new Error(key.error);
    keyIds[t] = key.row.id;
    secrets[t] = key.secret;
    // A schema plan the key made, and a change, for apply and undo.
    db.insert(schemaPlan)
      .values({
        id: id.plan,
        appId: id.app,
        version: 0,
        changes: JSON.stringify([
          { op: "keep", kind: "category", key: "billing" },
        ]),
        keyId: key.row.id,
        expiresAt: NOW + 24 * 3_600_000,
      })
      .run();
    // A dashboard with two widgets, so one can move.
    db.insert(dashboard)
      .values({
        id: id.dashboard,
        teamId: t,
        name: `Board ${t}`,
        createdBy: t,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
    db.insert(dashboardWidget)
      .values([
        {
          id: id.widget,
          dashboardId: id.dashboard,
          position: 0,
          kind: "bar",
          title: "Errors",
          query: JSON.stringify({ apps: [id.app], groupBy: "level" }),
          createdAt: NOW,
          updatedAt: NOW,
        },
        {
          id: `dw2-${t}`,
          dashboardId: id.dashboard,
          position: 1,
          kind: "text",
          title: "Notes",
          body: "Deploys go out on Tuesdays.",
          createdAt: NOW,
          updatedAt: NOW,
        },
      ])
      .run();
    db.insert(savedView)
      .values({
        id: id.view,
        teamId: t,
        area: "logs",
        name: `View ${t}`,
        query: "level:error",
        filters: JSON.stringify({ apps: [id.app] }),
        createdBy: t,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
    db.insert(schemaChange)
      .values({
        id: id.schemaChange,
        appId: id.app,
        at: NOW - 60_000,
        actorId: t,
        actor: `${t}@x.test`,
        via: "dashboard",
        summary: "Kept the category billing",
        changes: "[]",
        touched: "[]",
      })
      .run();
    db.insert(appRelease)
      .values({
        id: id.release,
        appId: id.app,
        version: "1.0.0",
        firstSeen: NOW - 60_000,
        createdAt: NOW - 60_000,
      })
      .run();
    // A dashboard plan the key made, kept in memory, for apply.
    boardPlans[t] = planDashboardChange(
      db,
      { key: key.row, userId: t, write: true },
      {
        dashboardId: id.dashboard,
        changes: [{ op: "rename", name: `Board ${t} renamed` }],
      },
      Date.now(),
    ).handle;
  }
  setClickHouseForTests(fakeClickHouse);
  state.claimed = "a";
  for (const spy of Object.values(sent)) spy.mockReset();
  sent.fetch.mockImplementation(async () => new Response("ok"));
  vi.stubGlobal("fetch", sent.fetch);
}

/** Columns a refused call may still write: when b's own key was last used. */
const VOLATILE: Record<string, string[]> = { api_key: ["last_used_at"] };

function snapshot(): string {
  return snapshotDb(globals.__statossDb!.sqlite, VOLATILE);
}

function effects(): number {
  return Object.values(sent).reduce((n, spy) => n + spy.mock.calls.length, 0);
}

function form(fields: Record<string, string | string[]>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields))
    for (const one of Array.isArray(v) ? v : [v]) data.append(k, one);
  return data;
}

/** What a call did: changed the database, sent something, or said it worked. */
async function outcome(call: () => Promise<unknown>) {
  const before = snapshot();
  const sentBefore = effects();
  let result: unknown;
  let thrown: string | null = null;
  try {
    result = await call();
  } catch (err) {
    thrown = err instanceof Error ? err.message : String(err);
  }
  // A refusal sends the person back to /app; a redirect anywhere else,
  // such as a domain provider's page, is the action going ahead.
  const ok =
    (typeof result === "object" &&
      result !== null &&
      ("ok" in result ? result.ok === true : "text" in result)) ||
    (thrown !== null &&
      thrown.startsWith("redirect:") &&
      thrown !== "redirect:/app");
  return {
    changed: snapshot() !== before,
    sent: effects() > sentBefore,
    ok,
    thrown,
    result,
  };
}

/** No row of one team names a row of the other. */
function crossTeamLinks(): string[] {
  const { sqlite } = globals.__statossDb!;
  const found: string[] = [];
  const rows = (q: string) => sqlite.prepare(q).all() as object[];
  const check = (what: string, q: string) => {
    for (const row of rows(q)) found.push(`${what}: ${JSON.stringify(row)}`);
  };
  check(
    "incident_monitor",
    `SELECT im.* FROM incident_monitor im JOIN incident i ON i.id = im.incident_id
     JOIN monitor m ON m.id = im.monitor_id WHERE i.page_id <> m.page_id`,
  );
  check(
    "page_alert_destination",
    `SELECT pad.* FROM page_alert_destination pad JOIN status_page p ON p.id = pad.page_id
     JOIN alert_destination d ON d.id = pad.destination_id WHERE p.user_id <> d.user_id`,
  );
  check(
    "incident_alert",
    `SELECT ia.* FROM incident_alert ia JOIN incident i ON i.id = ia.incident_id
     JOIN alert a ON a.id = ia.alert_id WHERE i.page_id <> a.page_id`,
  );
  check(
    "alert_source_destination",
    `SELECT sd.* FROM alert_source_destination sd JOIN alert_source s ON s.id = sd.source_id
     JOIN status_page p ON p.id = s.page_id JOIN alert_destination d ON d.id = sd.destination_id
     WHERE p.user_id <> d.user_id`,
  );
  check(
    "alert_source_member",
    `SELECT sm.* FROM alert_source_member sm JOIN alert_source s ON s.id = sm.source_id
     JOIN status_page p ON p.id = s.page_id
     WHERE NOT EXISTS (SELECT 1 FROM member m WHERE m.organization_id = p.user_id AND m.user_id = sm.user_id)`,
  );
  check(
    "schedule_layer member",
    `SELECT l.id, j.value FROM schedule_layer l JOIN schedule s ON s.id = l.schedule_id, json_each(l.members) j
     WHERE NOT EXISTS (SELECT 1 FROM member m WHERE m.organization_id = s.team_id AND m.user_id = j.value)`,
  );
  check(
    "schedule slack",
    `SELECT s.id FROM schedule s
     WHERE (s.slack_destination_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM alert_destination d WHERE d.id = s.slack_destination_id AND d.user_id = s.team_id))
        OR (s.slack_workspace_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM slack_workspace w WHERE w.id = s.slack_workspace_id AND w.team_id = s.team_id))`,
  );
  check(
    "cover_request",
    `SELECT c.id FROM cover_request c JOIN schedule s ON s.id = c.schedule_id
     WHERE NOT EXISTS (SELECT 1 FROM member m WHERE m.organization_id = s.team_id AND m.user_id = c.requester_id)
        OR (c.taken_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM member m WHERE m.organization_id = s.team_id AND m.user_id = c.taken_by))`,
  );
  check(
    "schedule_override",
    `SELECT o.id FROM schedule_override o JOIN schedule s ON s.id = o.schedule_id
     WHERE NOT EXISTS (SELECT 1 FROM member m WHERE m.organization_id = s.team_id AND m.user_id = o.user_id)`,
  );
  check(
    "escalation_level target",
    `SELECT l.id, j.value FROM escalation_level l JOIN escalation_policy p ON p.id = l.policy_id, json_each(l.targets) j
     WHERE (json_extract(j.value, '$.kind') = 'user' AND NOT EXISTS (SELECT 1 FROM member m WHERE m.organization_id = p.team_id AND m.user_id = json_extract(j.value, '$.id')))
        OR (json_extract(j.value, '$.kind') = 'schedule' AND NOT EXISTS (SELECT 1 FROM schedule s WHERE s.team_id = p.team_id AND s.id = json_extract(j.value, '$.id')))`,
  );
  check(
    "status_page policy",
    `SELECT p.id FROM status_page p JOIN escalation_policy e ON e.id = p.escalation_policy_id WHERE e.team_id <> p.user_id`,
  );
  check(
    "alert_source policy",
    `SELECT s.id FROM alert_source s JOIN status_page p ON p.id = s.page_id
     JOIN escalation_policy e ON e.id = s.escalation_policy_id WHERE e.team_id <> p.user_id`,
  );
  check(
    "notification_rule",
    `SELECT r.id FROM notification_rule r WHERE r.method <> 'account'
     AND NOT EXISTS (SELECT 1 FROM contact_method c WHERE c.id = r.method AND c.user_id = r.user_id)`,
  );
  check(
    "issue assignee",
    `SELECT i.id FROM issue i JOIN app a ON a.id = i.app_id
     WHERE i.assignee_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM member m WHERE m.organization_id = a.team_id AND m.user_id = i.assignee_id)`,
  );
  for (const table of ["oauth_code", "oauth_grant"])
    check(
      `${table} app`,
      `SELECT g.* FROM ${table} g JOIN app a ON a.id = g.app_id WHERE a.team_id <> g.team_id`,
    );
  check(
    "issue_hash app",
    `SELECT h.group_hash FROM issue_hash h JOIN issue i ON i.id = h.issue_id WHERE i.app_id <> h.app_id`,
  );
  check(
    "issue_alert_rule",
    `SELECT r.id FROM issue_alert_rule r JOIN app a ON a.id = r.app_id
     JOIN alert_source s ON s.id = r.source_id JOIN status_page p ON p.id = s.page_id
     WHERE p.user_id <> a.team_id`,
  );
  check(
    "log_alert_rule",
    `SELECT r.id FROM log_alert_rule r JOIN app a ON a.id = r.app_id
     JOIN alert_source s ON s.id = r.source_id JOIN status_page p ON p.id = s.page_id
     WHERE p.user_id <> a.team_id`,
  );
  check(
    "issue_alert_fire",
    `SELECT f.* FROM issue_alert_fire f JOIN issue_alert_rule r ON r.id = f.rule_id
     JOIN issue i ON i.id = f.issue_id WHERE r.app_id <> i.app_id`,
  );
  check(
    "incident_issue",
    `SELECT ii.* FROM incident_issue ii JOIN incident i ON i.id = ii.incident_id
     JOIN status_page p ON p.id = i.page_id JOIN issue s ON s.id = ii.issue_id
     JOIN app a ON a.id = s.app_id WHERE p.user_id <> a.team_id`,
  );
  check(
    "status_page project",
    `SELECT p.id FROM status_page p JOIN project j ON j.id = p.project_id WHERE j.team_id <> p.user_id`,
  );
  check(
    "app project",
    `SELECT a.id FROM app a JOIN project j ON j.id = a.project_id WHERE j.team_id <> a.team_id`,
  );
  check(
    "app page",
    `SELECT a.id FROM app a JOIN status_page p ON p.id = a.page_id WHERE p.user_id <> a.team_id`,
  );
  check(
    "app_star",
    `SELECT s.* FROM app_star s JOIN app a ON a.id = s.app_id
     WHERE NOT EXISTS (SELECT 1 FROM member m WHERE m.organization_id = a.team_id AND m.user_id = s.user_id)`,
  );
  check(
    "schema_item owner",
    `SELECT s.id FROM schema_item s JOIN app a ON a.id = s.app_id
     WHERE s.owner_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM member m WHERE m.organization_id = a.team_id AND m.user_id = s.owner_id)`,
  );
  check(
    "dashboard_widget app",
    `SELECT w.id, j.value FROM dashboard_widget w JOIN dashboard d ON d.id = w.dashboard_id,
       json_each(json_extract(w.query, '$.apps')) j
     WHERE EXISTS (SELECT 1 FROM app a WHERE a.id = j.value AND a.team_id <> d.team_id)`,
  );
  check(
    "saved_view app",
    `SELECT v.id, j.value FROM saved_view v, json_each(v.filters, '$.apps') j
     WHERE EXISTS (SELECT 1 FROM app a WHERE a.id = j.value AND a.team_id <> v.team_id)`,
  );
  check(
    "api_key",
    `SELECT k.id FROM api_key k JOIN status_page p ON p.id = k.page_id WHERE p.user_id <> k.user_id`,
  );
  for (const [table, column] of [
    ["subscriber", "monitor_ids"],
    ["incident_template", "monitor_ids"],
  ] as const)
    for (const row of rows(
      `SELECT page_id AS pageId, ${column} AS list FROM ${table} WHERE ${column} IS NOT NULL`,
    ) as { pageId: string; list: string }[])
      for (const monitorId of JSON.parse(row.list) as string[]) {
        const m = sqlite
          .prepare("SELECT page_id AS pageId FROM monitor WHERE id = ?")
          .get(monitorId) as { pageId: string } | undefined;
        if (m && m.pageId !== row.pageId)
          found.push(`${table}.${column}: ${monitorId} on ${row.pageId}`);
      }
  return found;
}

beforeEach(seed);

interface ActionCase {
  /** The action's export name. */
  name: string;
  /** Run before both calls, outside what is compared. */
  setup?: () => Promise<unknown>;
  call: (id: Ids) => Promise<unknown>;
}

const app = await import("./app/actions");
const incidents = await import("./app/[pageId]/incidents/actions");
const templates = await import("./app/[pageId]/incidents/templates/actions");
const imports = await import("./app/[pageId]/monitors/import/actions");
const monitorMenus = await import("./app/[pageId]/monitors/actions");
const subscribers = await import("./app/[pageId]/subscribers/actions");
const destinations = await import("./app/account/alerts/actions");
const keys = await import("./app/account/keys/actions");
const sso = await import("./app/account/sso/actions");
const access = await import("./app/[pageId]/settings/access/actions");
const alerts = await import("./app/[pageId]/alerts/actions");
const onCall = await import("./app/on-call/actions");
const apps = await import("./app/apps/actions");
const rules = await import("./app/apps/rule-actions");
const logRules = await import("./app/apps/log-rule-actions");
const logsSettings = await import("./app/account/logs/actions");
const issues = await import("./app/issues/actions");
const schemas = await import("./app/apps/schema-actions");
const boards = await import("./app/dashboards/dashboard-actions");
const consent = await import("./(auth)/oauth/authorize/actions");
const connected = await import("./app/account/connected-apps/actions");
const views = await import("./app/views/actions");
const projectSettings =
  await import("./app/projects/[projectId]/settings/actions");
// The server's own screens, which no team has: its admin alone.
const serverActions = await import("./app/server/actions");
const proberActions = await import("./app/probers/actions");
type AdminAction = (prev: never, data: FormData) => Promise<unknown>;

const none = {} as never;
const hour = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
/** A datetime-local value h hours from now, on a UTC schedule's clock. */
const wall = (h: number) => hour(h).slice(0, 16);

/** A schema change on each team's app, so undoing one has something to undo. */
async function schemaChangeEach(): Promise<void> {
  const { db } = globals.__statossDb!;
  for (const t of ["a", "b"] as const) {
    const a = db
      .select()
      .from(appTable)
      .where(eq(appTable.id, `ap-${t}`))
      .get()!;
    applyChanges(
      db,
      a,
      readChanges([{ op: "keep", kind: "category", key: "billing" }]),
      { id: t, label: `${t}@x.test`, via: "dashboard" },
      NOW,
    );
  }
}

/** The latest schema change of an app, or "" for none. */
function lastSchemaChange(appId: string): string {
  const { db } = globals.__statossDb!;
  return (
    db
      .select({ id: schemaChange.id })
      .from(schemaChange)
      .where(eq(schemaChange.appId, appId))
      .orderBy(desc(schemaChange.at))
      .get()?.id ?? ""
  );
}

/** One schema change, as the dashboard's forms send it. */
const schemaForm = (appId: string, changes: unknown[]) =>
  form({ appId, changes: JSON.stringify(changes) });

/** The OAuth client the consent page is asked about, and a grant by each team's owner to it. */
const OAUTH_CLIENT = "cl_isolation";
const AUTHORIZE_QUERY = new URLSearchParams({
  response_type: "code",
  client_id: OAUTH_CLIENT,
  redirect_uri: "http://127.0.0.1:5000/cb",
  code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  code_challenge_method: "S256",
  state: "st",
  scope: "read write",
}).toString();

async function oauthSetup(): Promise<void> {
  const { db } = globals.__statossDb!;
  db.insert(oauthClient)
    .values({
      id: OAUTH_CLIENT,
      kind: "registered",
      name: "Agent",
      uri: null,
      redirectUris: JSON.stringify(["http://127.0.0.1/cb"]),
      applicationType: "native",
      createdAt: NOW,
      fetchedAt: null,
      expiresAt: null,
    })
    .run();
  for (const t of ["a", "b"] as const)
    db.insert(oauthGrant)
      .values({
        id: `og-${t}`,
        clientId: OAUTH_CLIENT,
        userId: t,
        teamId: t,
        scope: "read",
        appId: null,
        resource: "https://statoss.test/api/v1",
        createdAt: NOW,
        expiresAt: NOW + 86_400_000,
      })
      .run();
}

/** Each action called with one team's ids in everything it names. */
/** A teammate in each team asks for cover; b takes b's. */
async function teammatesAskCover() {
  const { db } = globals.__statossDb!;
  for (const t of ["a", "b"] as const) {
    db.insert(user)
      .values({ id: `${t}2`, name: `${t}2`, email: `${t}2@x.test` })
      .run();
    db.insert(member)
      .values({
        id: `mem-${t}2`,
        organizationId: t,
        userId: `${t}2`,
        role: "member",
        createdAt: new Date(NOW),
      })
      .run();
    db.insert(coverRequest)
      .values({
        id: `cv-${t}`,
        scheduleId: `sc-${t}`,
        requesterId: `${t}2`,
        startsAt: NOW + 3_600_000,
        endsAt: NOW + 7_200_000,
        createdAt: NOW,
      })
      .run();
  }
}

/** Each team's owner asks for cover on their own schedule. */
async function ownersAskCover() {
  const { db } = globals.__statossDb!;
  for (const t of ["a", "b"] as const)
    db.insert(coverRequest)
      .values({
        id: `cv-${t}`,
        scheduleId: `sc-${t}`,
        requesterId: t,
        startsAt: NOW + 3_600_000,
        endsAt: NOW + 7_200_000,
        createdAt: NOW,
      })
      .run();
}

const ACTIONS: ActionCase[] = [
  // On-call
  {
    name: "actOnAlert",
    call: (id) =>
      alerts.actOnAlert(none, form({ alertId: id.alert, act: "acknowledge" })),
  },
  {
    name: "actOnAlertFromMenu",
    call: (id) =>
      alerts.actOnAlertFromMenu(
        form({ alertId: id.alert, act: "acknowledge" }),
      ),
  },
  {
    name: "noteOnAlert",
    call: (id) =>
      alerts.noteOnAlert(none, form({ alertId: id.alert, note: "Looking." })),
  },
  {
    name: "addSource",
    call: (id) =>
      alerts.addSource(none, form({ pageId: id.page, name: "Sentry" })),
  },
  {
    name: "saveSource",
    call: (id) =>
      alerts.saveSource(
        none,
        form({
          pageId: id.page,
          sourceId: id.source,
          name: "Renamed",
          routing: "own",
          repeatMinutes: "10",
          destination: [id.destination],
          member: [id.team],
          paging: id.policy,
        }),
      ),
  },
  {
    name: "incidentFromAlert",
    call: (id) =>
      alerts.incidentFromAlert(
        none,
        form({
          alertId: id.alert,
          title: "From the alert",
          message: "Looking.",
          impact: "partial",
          internal: "on",
        }),
      ),
  },
  {
    name: "addAlertToIncident",
    call: (id) =>
      alerts.addAlertToIncident(
        none,
        form({ alertId: id.alert, incidentId: id.incident }),
      ),
  },
  {
    name: "publishInternal",
    call: (id) =>
      incidents.publishInternal(
        none,
        form({ incidentId: id.internalIncident, notifyShown: "1" }),
      ),
  },
  {
    name: "rotateKey",
    call: (id) =>
      alerts.rotateKey(none, form({ pageId: id.page, sourceId: id.source })),
  },
  {
    name: "removeSource",
    call: (id) =>
      alerts.removeSource(none, form({ pageId: id.page, sourceId: id.source })),
  },
  {
    name: "removeSourceFromMenu",
    call: (id) =>
      alerts.removeSourceFromMenu(
        form({ pageId: id.page, sourceId: id.source }),
      ),
  },
  {
    name: "saveSchedule",
    call: (id) =>
      onCall.saveSchedule(
        none,
        form({
          scheduleId: id.schedule,
          name: "Renamed",
          timeZone: "Europe/Copenhagen",
        }),
      ),
  },
  {
    name: "removeSchedule",
    call: (id) =>
      onCall.removeSchedule(none, form({ scheduleId: id.schedule })),
  },
  {
    name: "removeScheduleFromMenu",
    call: (id) =>
      onCall.removeScheduleFromMenu(form({ scheduleId: id.schedule })),
  },
  {
    name: "saveLayer",
    call: (id) =>
      onCall.saveLayer(
        none,
        form({
          scheduleId: id.schedule,
          layerId: id.layer,
          name: "Daily",
          unit: "day",
          length: "1",
          start: "2026-10-06T09:00",
          member: [id.team],
        }),
      ),
  },
  {
    name: "deleteLayer",
    call: (id) =>
      onCall.deleteLayer(
        none,
        form({ scheduleId: id.schedule, layerId: id.layer }),
      ),
  },
  {
    name: "deleteLayerFromMenu",
    call: (id) =>
      onCall.deleteLayerFromMenu(
        form({ scheduleId: id.schedule, layerId: id.layer }),
      ),
  },
  {
    name: "newOverride",
    call: (id) =>
      onCall.newOverride(
        none,
        form({
          scheduleId: id.schedule,
          userId: id.team,
          start: wall(1),
          end: wall(3),
        }),
      ),
  },
  {
    name: "deleteOverride",
    call: (id) =>
      onCall.deleteOverride(
        none,
        form({ scheduleId: id.schedule, overrideId: id.override }),
      ),
  },
  {
    name: "deleteOverrideFromMenu",
    call: (id) =>
      onCall.deleteOverrideFromMenu(
        form({ scheduleId: id.schedule, overrideId: id.override }),
      ),
  },
  {
    name: "savePolicyLevels",
    call: (id) =>
      onCall.savePolicyLevels(
        none,
        form({
          policyId: id.policy,
          name: "Renamed",
          repeat: "1",
          levels: JSON.stringify([
            { delayMinutes: 10, targets: [{ kind: "user", id: id.team }] },
          ]),
        }),
      ),
  },
  {
    name: "removePolicy",
    call: (id) => onCall.removePolicy(none, form({ policyId: id.policy })),
  },
  {
    name: "removePolicyFromMenu",
    call: (id) => onCall.removePolicyFromMenu(form({ policyId: id.policy })),
  },
  {
    name: "savePagePolicy",
    call: (id) =>
      onCall.savePagePolicy(
        none,
        form({ pageId: id.page, policyId: id.policy }),
      ),
  },
  {
    name: "askCover",
    call: (id) =>
      onCall.askCover(
        none,
        form({
          scheduleId: id.schedule,
          start: "2030-01-01T09:00",
          end: "2030-01-01T17:00",
        }),
      ),
  },
  {
    name: "takeShift",
    setup: teammatesAskCover,
    call: (id) =>
      onCall.takeShift(
        none,
        form({ scheduleId: id.schedule, requestId: id.cover }),
      ),
  },
  {
    name: "takeShiftFromMenu",
    setup: teammatesAskCover,
    call: (id) =>
      onCall.takeShiftFromMenu(
        form({ scheduleId: id.schedule, requestId: id.cover }),
      ),
  },
  {
    name: "withdrawCover",
    setup: ownersAskCover,
    call: (id) =>
      onCall.withdrawCover(
        none,
        form({ scheduleId: id.schedule, requestId: id.cover }),
      ),
  },
  {
    name: "withdrawCoverFromMenu",
    setup: ownersAskCover,
    call: (id) =>
      onCall.withdrawCoverFromMenu(
        form({ scheduleId: id.schedule, requestId: id.cover }),
      ),
  },
  {
    name: "saveScheduleSlack",
    call: (id) =>
      onCall.saveScheduleSlack(
        none,
        form({ scheduleId: id.schedule, destinationId: id.slack }),
      ),
  },
  {
    name: "saveSlackGroup",
    call: (id) =>
      onCall.saveSlackGroup(
        none,
        form({
          scheduleId: id.schedule,
          workspaceId: id.workspace,
          handle: "oncall",
        }),
      ),
  },
  {
    name: "removeSlackGroup",
    setup: async () => {
      const { db } = globals.__statossDb!;
      for (const t of ["a", "b"] as const)
        db.update(schedule)
          .set({
            slackWorkspaceId: `sw-${t}`,
            slackGroupId: "S1",
            slackGroupHandle: "oncall",
          })
          .where(eq(schedule.id, `sc-${t}`))
          .run();
    },
    call: (id) =>
      onCall.removeSlackGroup(none, form({ scheduleId: id.schedule })),
  },
  {
    name: "removeSlackWorkspace",
    call: (id) =>
      onCall.removeSlackWorkspace(none, form({ workspaceId: id.workspace })),
  },
  {
    name: "savePageAcks",
    call: (id) =>
      onCall.savePageAcks(
        none,
        form({ pageId: id.page, ackTimeoutMinutes: "60" }),
      ),
  },
  {
    name: "importOnCall",
    call: (id) =>
      onCall.importOnCall(
        none,
        form({
          pageId: id.page,
          provider: "pagerduty",
          key: "pd-read-only",
          act: "preview",
        }),
      ),
  },
  {
    name: "removeWay",
    call: (id) => onCall.removeWay(none, form({ methodId: id.way })),
  },
  {
    name: "testWay",
    call: (id) => onCall.testWay(none, form({ methodId: id.way })),
  },
  // Pages
  {
    name: "updatePage",
    call: (id) =>
      app.updatePage(
        none,
        form({
          pageId: id.page,
          name: "Renamed",
          slug: `page-${id.team}`,
          repeatAlertMinutes: "0",
        }),
      ),
  },
  {
    name: "updateAlertSettings",
    call: (id) =>
      app.updateAlertSettings(
        none,
        form({
          pageId: id.page,
          destination: [],
          repeatAlertMinutes: "0",
          hasSubscriberOutage: "1",
          when: "after",
          subscriberOutageMinutes: "10",
        }),
      ),
  },
  {
    name: "sendTestAlert",
    call: (id) => app.sendTestAlert(none, form({ pageId: id.page })),
  },
  {
    name: "updateAppearance",
    call: (id) =>
      app.updateAppearance(
        none,
        form({ pageId: id.page, theme: "dark", defaultRange: "90d" }),
      ),
  },
  {
    name: "uploadAsset",
    call: (id) => {
      const data = form({ pageId: id.page, kind: "logo" });
      data.set(
        "file",
        new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], "logo.svg", {
          type: "image/svg+xml",
        }),
      );
      return app.uploadAsset(none, data);
    },
  },
  { name: "finishSetup", call: (id) => app.finishSetup(id.page) },
  {
    name: "saveAccess",
    call: (id) =>
      access.saveAccess(
        none,
        form({ pageId: id.page, private: "on", domains: `${id.team}.example` }),
      ),
  },
  {
    name: "saveAccess, a password",
    call: (id) =>
      access.saveAccess(
        none,
        form({ pageId: id.page, password: "a shared password" }),
      ),
  },
  {
    name: "removePassword",
    call: (id) => access.removePassword(none, form({ pageId: id.page })),
  },
  {
    name: "addViewer",
    call: (id) =>
      access.addViewer(
        none,
        form({ pageId: id.page, email: `new@${id.team}.example` }),
      ),
  },
  {
    name: "removeViewer",
    call: (id) => access.removeViewer(form({ viewerId: id.viewer })),
  },
  {
    name: "signOutViewers",
    call: (id) => access.signOutViewers(none, form({ pageId: id.page })),
  },
  {
    name: "saveAccess, networks",
    call: (id) =>
      access.saveAccess(
        none,
        form({ pageId: id.page, private: "on", networks: "203.0.113.0/24" }),
      ),
  },
  {
    name: "finishAlertStep",
    call: (id) => app.finishAlertStep(form({ pageId: id.page })),
  },
  {
    name: "setCustomDomain",
    call: (id) =>
      app.setCustomDomain(
        none,
        form({ pageId: id.page, domain: `new.${id.team}.example` }),
      ),
  },
  {
    name: "clearCustomDomain",
    call: (id) => app.clearCustomDomain(none, form({ pageId: id.page })),
  },
  {
    name: "deletePage",
    call: (id) => app.deletePage(form({ pageId: id.page })),
  },
  // Monitors
  {
    name: "addMonitor",
    call: (id) =>
      app.addMonitor(
        none,
        form({
          pageId: id.page,
          type: "http",
          name: "Web",
          url: "https://www.example.org",
        }),
      ),
  },
  {
    name: "addMonitors",
    call: (id) =>
      app.addMonitors(
        none,
        form({ pageId: id.page, urls: "https://www.example.org" }),
      ),
  },
  {
    name: "updateMonitor",
    call: (id) =>
      app.updateMonitor(
        none,
        form({
          monitorId: id.monitor,
          name: "Renamed",
          url: "https://renamed.example",
        }),
      ),
  },
  {
    name: "setComponentState",
    call: (id) =>
      app.setComponentState(
        none,
        form({ monitorId: id.component, status: "down" }),
      ),
  },
  {
    name: "moveMonitor",
    call: (id) =>
      app.moveMonitor(form({ monitorId: id.monitor, direction: "down" })),
  },
  {
    name: "checkNow",
    call: (id) => app.checkNow(none, form({ monitorId: id.monitor })),
  },
  {
    name: "checkNowFromMenu",
    call: (id) =>
      monitorMenus.checkNowFromMenu(form({ monitorId: id.monitor })),
  },
  {
    name: "archiveMonitor",
    call: (id) => app.archiveMonitor(form({ monitorId: id.monitor })),
  },
  {
    name: "restoreMonitor",
    call: (id) => app.restoreMonitor(none, form({ monitorId: id.monitor })),
  },
  {
    name: "deleteMonitor",
    call: (id) => app.deleteMonitor(form({ monitorId: id.monitor })),
  },
  {
    name: "addVendorComponents",
    call: (id) =>
      app.addVendorComponents(
        none,
        form({
          pageId: id.page,
          vendorName: "GitHub",
          vendorUrl: "https://www.githubstatus.com",
          pick: "",
        }),
      ),
  },
  {
    name: "applyImport",
    call: (id) =>
      imports.applyImport(
        none,
        form({
          pageId: id.page,
          monitors: JSON.stringify([
            {
              fields: {
                name: "Imported",
                type: "http",
                url: "https://imported.example",
              },
            },
          ]),
          incidents: "[]",
        }),
      ),
  },
  // Incidents
  {
    name: "createIncident",
    call: (id) =>
      incidents.createIncident(
        none,
        form({
          pageId: id.page,
          title: "Down",
          status: "investigating",
          impact: "major",
          message: "Looking.",
          monitorIds: id.monitor,
        }),
      ),
  },
  {
    name: "scheduleMaintenance",
    call: (id) =>
      incidents.scheduleMaintenance(
        none,
        form({
          pageId: id.page,
          title: "Window",
          startsAt: hour(24),
          endsAt: hour(25),
          message: "Planned.",
          monitorIds: id.monitor,
        }),
      ),
  },
  {
    name: "postUpdate",
    call: (id) =>
      incidents.postUpdate(
        none,
        form({
          incidentId: id.incident,
          status: "monitoring",
          message: "Fixed.",
        }),
      ),
  },
  {
    name: "editUpdate",
    call: (id) =>
      incidents.editUpdate(
        none,
        form({
          incidentId: id.incident,
          updateId: id.update,
          message: "Edited.",
        }),
      ),
  },
  {
    name: "endMaintenance",
    call: (id) =>
      incidents.endMaintenance(none, form({ incidentId: id.maintenance })),
  },
  {
    name: "endMaintenanceFromMenu",
    call: (id) =>
      incidents.endMaintenanceFromMenu(form({ incidentId: id.maintenance })),
  },
  {
    name: "resolveIncidentFromMenu",
    call: (id) =>
      incidents.resolveIncidentFromMenu(form({ incidentId: id.incident })),
  },
  {
    name: "stopRepeatingAction",
    call: (id) =>
      incidents.stopRepeatingAction(none, form({ incidentId: id.maintenance })),
  },
  {
    name: "editIncident",
    call: (id) =>
      incidents.editIncident(
        none,
        form({
          incidentId: id.incident,
          title: "Renamed",
          impact: "partial",
          monitorIds: id.monitor,
        }),
      ),
  },
  {
    name: "savePostmortem",
    call: (id) =>
      incidents.savePostmortem(
        none,
        form({ incidentId: id.incident, postmortem: "What happened." }),
      ),
  },
  {
    name: "deleteIncident",
    call: (id) => incidents.deleteIncident(form({ incidentId: id.incident })),
  },
  {
    name: "draftIncidentText",
    call: (id) => incidents.draftIncidentText(id.incident, "update"),
  },
  {
    name: "saveTemplate",
    call: (id) =>
      templates.saveTemplate(
        none,
        form({
          pageId: id.page,
          templateId: id.template,
          name: "Renamed",
          kind: "incident",
          title: "Renamed",
          status: "investigating",
          impact: "partial",
          body: "Body.",
        }),
      ),
  },
  {
    name: "removeTemplate",
    call: (id) =>
      templates.removeTemplate(
        form({ pageId: id.page, templateId: id.template }),
      ),
  },
  // Subscribers
  {
    name: "removeSubscriberAction",
    call: (id) =>
      subscribers.removeSubscriberAction(form({ subscriberId: id.subscriber })),
  },
  {
    name: "addWebhookSubscriberAction",
    call: (id) =>
      subscribers.addWebhookSubscriberAction(
        none,
        form({ pageId: id.page, url: `https://hook.${id.team}.example` }),
      ),
  },
  {
    name: "importSubscribersAction",
    call: (id) =>
      subscribers.importSubscribersAction(
        none,
        form({
          pageId: id.page,
          text: `new@${id.team}.example`,
          go: "1",
          expect: "1",
          asked: "on",
        }),
      ),
  },
  // Alert destinations and keys
  {
    name: "updateAccountDestination",
    call: (id) =>
      destinations.updateAccountDestination(
        none,
        form({
          destinationId: id.destination,
          target: `https://hooks.${id.team}.example/moved`,
          page: id.page,
        }),
      ),
  },
  {
    name: "removeAccountDestination",
    call: (id) =>
      destinations.removeAccountDestination(
        form({ destinationId: id.destination }),
      ),
  },
  {
    name: "resendDestinationLink",
    call: (id) =>
      destinations.resendDestinationLink(
        none,
        form({ destinationId: id.address }),
      ),
  },
  {
    name: "testAccountDestination",
    call: (id) =>
      destinations.testAccountDestination(
        none,
        form({ destinationId: id.destination }),
      ),
  },
  {
    name: "createKey",
    call: (id) =>
      keys.createKey(
        none,
        form({ name: "Deploys", access: "read", pageId: id.page }),
      ),
  },
  {
    name: "revokeKey",
    call: (id) => keys.revokeKey(form({ keyId: id.key })),
  },
  // Apps
  {
    name: "newApp",
    call: (id) =>
      apps.newApp(
        none,
        form({ name: "Shop", platform: "node", pageId: id.page }),
      ),
  },
  {
    name: "saveApp",
    call: (id) =>
      apps.saveApp(
        none,
        form({
          appId: id.app,
          name: "Renamed",
          platform: "go",
          pageId: id.page,
        }),
      ),
  },
  {
    name: "removeApp",
    call: (id) => apps.removeApp(none, form({ appId: id.app })),
  },
  {
    name: "removeAppFromMenu",
    call: (id) => apps.removeAppFromMenu(form({ appId: id.app })),
  },
  // Projects: the settings name the project, and what is moved into it.
  {
    name: "saveProject",
    call: (id) =>
      projectSettings.saveProject(
        none,
        form({
          projectId: id.project,
          name: "Renamed",
          slug: "renamed",
          hue: "blue",
        }),
      ),
  },
  {
    name: "moveAppTo",
    call: (id) =>
      projectSettings.moveAppTo(
        none,
        form({ appId: id.app, projectId: id.project }),
      ),
  },
  {
    name: "movePageTo",
    call: (id) =>
      projectSettings.movePageTo(
        none,
        form({ pageId: id.page, projectId: id.project }),
      ),
  },
  {
    name: "deleteProject",
    call: (id) =>
      projectSettings.deleteProject(none, form({ projectId: id.project })),
  },
  {
    name: "newKey",
    call: (id) => apps.newKey(none, form({ appId: id.app, label: "Deploys" })),
  },
  {
    name: "dropKey",
    call: (id) => apps.dropKey(none, form({ appId: id.app, key: id.appKey })),
  },
  {
    name: "dropKeyFromMenu",
    call: (id) => apps.dropKeyFromMenu(form({ appId: id.app, key: id.appKey })),
  },
  {
    name: "saveKeyProtection",
    call: (id) =>
      apps.saveKeyProtection(
        none,
        form({
          appId: id.app,
          key: id.appKey,
          websites: "example.com",
          ratePerMinute: "300",
        }),
      ),
  },
  {
    name: "saveErrorsShare",
    call: (id) =>
      apps.saveErrorsShare(none, form({ appId: id.app, share: "25" })),
  },
  {
    name: "starApp",
    call: (id) => apps.starApp(none, form({ appId: id.app, on: "1" })),
  },
  {
    name: "starAppFromMenu",
    call: (id) => apps.starAppFromMenu(form({ appId: id.app, on: "1" })),
  },
  // Issues
  {
    name: "changeIssue",
    call: (id) =>
      issues.changeIssue(none, form({ issueId: id.issue, change: "resolve" })),
  },
  {
    name: "commentIssue",
    call: (id) =>
      issues.commentIssue(none, form({ issueId: id.issue, body: "Looking." })),
  },
  {
    name: "mergeIssueGroup",
    call: (id) =>
      issues.mergeIssueGroup(none, form({ issueId: [id.issue, id.issue2] })),
  },
  {
    name: "incidentFromIssue",
    call: (id) =>
      issues.incidentFromIssue(
        none,
        form({
          issueId: id.issue,
          pageId: id.page,
          title: "Checkout failing",
          internal: "on",
        }),
      ),
  },
  {
    name: "addIssueToIncident",
    call: (id) =>
      issues.addIssueToIncident(
        none,
        form({ issueId: id.issue, incidentId: id.incident }),
      ),
  },
  // Issue alert rules
  {
    name: "addRule",
    call: (id) =>
      rules.addRule(
        none,
        form({ appId: id.app, name: "Prod", pageId: id.page, onNew: "on" }),
      ),
  },
  {
    name: "saveRule",
    call: (id) =>
      rules.saveRule(
        none,
        form({
          appId: id.app,
          ruleId: id.rule,
          name: "Renamed",
          pageId: id.page,
          onRegressed: "on",
        }),
      ),
  },
  {
    name: "deleteRule",
    call: (id) =>
      rules.deleteRule(none, form({ appId: id.app, ruleId: id.rule })),
  },
  {
    name: "deleteRuleFromMenu",
    call: (id) =>
      rules.deleteRuleFromMenu(form({ appId: id.app, ruleId: id.rule })),
  },
  // Log alert rules
  {
    name: "addLogRule",
    call: (id) =>
      logRules.addLogRule(
        none,
        form({
          appId: id.app,
          name: "Timeouts",
          pageId: id.page,
          query: "timeout",
          kind: "match",
          threshold: "5",
          windowMinutes: "5",
          confirmMinutes: "0",
          recoverMinutes: "5",
          enabled: "on",
        }),
      ),
  },
  {
    name: "saveLogRule",
    call: (id) =>
      logRules.saveLogRule(
        none,
        form({
          appId: id.app,
          ruleId: id.logRule,
          name: "Renamed",
          pageId: id.page,
          query: "level:error",
          kind: "absent",
          windowMinutes: "10",
          confirmMinutes: "0",
          recoverMinutes: "0",
        }),
      ),
  },
  {
    name: "deleteLogRule",
    call: (id) =>
      logRules.deleteLogRule(none, form({ appId: id.app, ruleId: id.logRule })),
  },
  {
    name: "deleteLogRuleFromMenu",
    call: (id) =>
      logRules.deleteLogRuleFromMenu(
        form({ appId: id.app, ruleId: id.logRule }),
      ),
  },
  {
    name: "previewLogRule",
    call: (id) =>
      logRules.previewLogRule(
        {},
        form({ appId: id.app, query: "", windowMinutes: "5" }),
      ),
  },
  // Levels, categories and fields
  {
    name: "changeSchema",
    call: (id) =>
      schemas.changeSchema(
        none,
        schemaForm(id.app, [
          { op: "set", kind: "category", key: "billing", label: "Billing" },
          {
            op: "add_rule",
            rule: { subject: "logger", value: "payments", category: "billing" },
          },
        ]),
      ),
  },
  {
    name: "undoSchema",
    setup: schemaChangeEach,
    call: (id) =>
      schemas.undoSchema(
        none,
        form({ appId: id.app, changeId: lastSchemaChange(id.app) }),
      ),
  },
  // Dashboards
  {
    name: "renameDashboard",
    call: (id) =>
      boards.renameDashboard(
        none,
        form({ dashboardId: id.dashboard, name: "Renamed" }),
      ),
  },
  {
    name: "deleteDashboard",
    call: (id) =>
      boards.deleteDashboard(none, form({ dashboardId: id.dashboard })),
  },
  {
    name: "deleteDashboardFromMenu",
    call: (id) =>
      boards.deleteDashboardFromMenu(form({ dashboardId: id.dashboard })),
  },
  {
    name: "addWidget",
    call: (id) =>
      boards.addWidget(
        none,
        form({
          dashboardId: id.dashboard,
          kind: "bar",
          groupBy: "level",
          app: id.app,
        }),
      ),
  },
  {
    name: "saveWidget",
    call: (id) =>
      boards.saveWidget(
        none,
        form({
          widgetId: id.widget,
          kind: "table",
          title: "Top issues",
          groupBy: "issue",
          app: id.app,
        }),
      ),
  },
  {
    name: "moveWidget",
    call: (id) =>
      boards.moveWidget(none, form({ widgetId: id.widget, direction: "down" })),
  },
  {
    name: "deleteWidget",
    call: (id) => boards.deleteWidget(none, form({ widgetId: id.widget })),
  },
  {
    name: "addSearchToDashboard",
    call: (id) =>
      boards.addSearchToDashboard(
        none,
        form({
          dashboardId: id.dashboard,
          title: "Errors",
          query: JSON.stringify({ apps: [id.app], levels: ["error"] }),
        }),
      ),
  },
  // Connecting an app (OAuth): the consent page and Connected apps.
  {
    name: "decideOAuth",
    setup: oauthSetup,
    call: (id) =>
      consent.decideOAuth(
        form({
          request: AUTHORIZE_QUERY,
          decision: "allow",
          teamId: id.team,
          scope: "read write",
          appId: id.app,
        }),
      ),
  },
  {
    name: "revokeGrant",
    setup: oauthSetup,
    call: (id) => connected.revokeGrant(form({ grantId: `og-${id.team}` })),
  },
  // Saved views
  {
    name: "saveView",
    call: (id) =>
      views.saveView(
        none,
        form({
          area: "logs",
          name: "Timeouts",
          query: "timeout",
          filters: JSON.stringify({ apps: [id.app], range: "1h" }),
        }),
      ),
  },
  {
    name: "renameView",
    call: (id) =>
      views.renameView(none, form({ viewId: id.view, name: "Renamed" })),
  },
  {
    name: "removeView",
    call: (id) => views.removeView(none, form({ viewId: id.view })),
  },
];

/**
 * Actions that name nothing of another team: they act on the person or
 * the team the session works in, or read something public.
 */
const EXCUSED: Record<string, string> = {
  createPage: "makes a page in the session's team (a's project, below)",
  createEmptyProject: "makes a project in the session's team",
  probeUrl: "tries a URL the form names",
  readVendorPage: "reads a public vendor status page",
  readImport: "reads text the form carries",
  addAccountDestination: "adds to the session's team (its page ticks below)",
  // Single sign-on: every one reads the session's own team's connection.
  saveSso: "sets up the session's own team's connection",
  checkSsoDomain: "checks the session's own team's connection",
  activateSso: "turns on the session's own team's connection",
  setSsoRequired: "changes the session's own team's connection",
  replaceSsoMetadata: "changes the session's own team's connection",
  removeSso: "removes the session's own team's connection",
  makeSsoLink: "makes a setup link for the session's own team",
  withdrawSsoLink: "withdraws the session's own team's setup links",
  // On-call: what the session's team makes, and the person's own settings.
  newSchedule: "makes a schedule in the session's team",
  newPolicy: "makes a policy in the session's team",
  addWay: "adds a way to reach the person signed in",
  saveRules: "sets the rules of the person signed in (a's ways, below)",
  newCalendarLink: "gives the person signed in a new calendar link",
  savePersonZone: "sets the time zone of the person signed in",
  paletteSearch: "searches the session's own team (a's DSN, below)",
  personMenu: "reads the session's own team's use and places",
  newDashboard: "makes a dashboard in the session's team",
  saveLogsLimits:
    "sets the session's own team's logs cap and retention (below)",
};

/** Actions whose own-team call is a mixed case: b's container, a's ids inside. */
const MIXED: Array<{ name: string; call: () => Promise<unknown> }> = [
  {
    name: "createPage puts b's new page in a's project",
    call: () =>
      app.createPage(none, form({ name: "Second", projectId: "pr-a" })),
  },
  {
    name: "newApp puts b's new app in a's project, or on a's page in b's project",
    call: async () => {
      await apps.newApp(
        none,
        form({ name: "Shop", platform: "node", projectId: "pr-a" }),
      );
      await apps.newApp(
        none,
        form({
          name: "Shop",
          platform: "node",
          projectId: "pr-b",
          pageId: "p-a",
        }),
      );
    },
  },
  {
    name: "moveAppTo moves a's app into b's project, and b's app into a's",
    call: async () => {
      await projectSettings.moveAppTo(
        none,
        form({ appId: "ap-a", projectId: "pr-b" }),
      );
      await projectSettings.moveAppTo(
        none,
        form({ appId: "ap-b", projectId: "pr-a" }),
      );
    },
  },
  {
    name: "movePageTo moves a's page into b's project, and b's page into a's",
    call: async () => {
      await projectSettings.movePageTo(
        none,
        form({ pageId: "p-a", projectId: "pr-b" }),
      );
      await projectSettings.movePageTo(
        none,
        form({ pageId: "p-b", projectId: "pr-a" }),
      );
    },
  },
  {
    name: "changeIssue assigns a's person to b's issue",
    call: () =>
      issues.changeIssue(
        none,
        form({ issueId: "is-b", change: "assign", assignee: "a" }),
      ),
  },
  {
    name: "mergeIssueGroup merges a's issue into b's",
    call: () =>
      issues.mergeIssueGroup(none, form({ issueId: ["is-b", "is-a"] })),
  },
  {
    name: "addRule puts b's app's rule on a's page",
    call: () =>
      rules.addRule(
        none,
        form({ appId: "ap-b", name: "X", pageId: "p-a", onNew: "on" }),
      ),
  },
  {
    name: "saveRule moves b's rule onto a's page",
    call: () =>
      rules.saveRule(
        none,
        form({
          appId: "ap-b",
          ruleId: "ru-b",
          name: "X",
          pageId: "p-a",
          onNew: "on",
        }),
      ),
  },
  {
    name: "saveRule ticks a's destination and a's person on b's rule",
    call: () =>
      rules.saveRule(
        none,
        form({
          appId: "ap-b",
          ruleId: "ru-b",
          name: "X",
          pageId: "p-b",
          onNew: "on",
          routing: "own",
          destination: "d-a",
          member: "a",
        }),
      ),
  },
  {
    name: "saveRule pages b's rule through a's policy",
    call: () =>
      rules.saveRule(
        none,
        form({
          appId: "ap-b",
          ruleId: "ru-b",
          name: "X",
          pageId: "p-b",
          onNew: "on",
          paging: "ep-a",
        }),
      ),
  },
  {
    name: "saveRule and deleteRule name a's rule with b's app",
    call: async () => {
      await rules
        .saveRule(
          none,
          form({
            appId: "ap-b",
            ruleId: "ru-a",
            name: "X",
            pageId: "p-b",
            onNew: "on",
          }),
        )
        .catch(() => undefined);
      await rules.deleteRule(none, form({ appId: "ap-b", ruleId: "ru-a" }));
    },
  },
  {
    name: "addLogRule puts b's app's log rule on a's page",
    call: () =>
      logRules.addLogRule(
        none,
        form({
          appId: "ap-b",
          name: "X",
          pageId: "p-a",
          kind: "absent",
          windowMinutes: "5",
        }),
      ),
  },
  {
    name: "saveLogRule moves b's log rule onto a's page, ticks a's destination and person, pages a's policy",
    call: async () => {
      const changes: Record<string, string>[] = [
        { pageId: "p-a" },
        { pageId: "p-b", routing: "own", destination: "d-a", member: "a" },
        { pageId: "p-b", paging: "ep-a" },
      ];
      for (const extra of changes)
        await logRules
          .saveLogRule(
            none,
            form({
              appId: "ap-b",
              ruleId: "lr-b",
              name: "X",
              kind: "absent",
              windowMinutes: "5",
              ...extra,
            }),
          )
          .catch(() => undefined);
    },
  },
  {
    name: "saveLogRule, deleteLogRule and previewLogRule name a's rule or app with b's",
    call: async () => {
      await logRules
        .saveLogRule(
          none,
          form({
            appId: "ap-b",
            ruleId: "lr-a",
            name: "X",
            pageId: "p-b",
            kind: "absent",
            windowMinutes: "5",
          }),
        )
        .catch(() => undefined);
      await logRules
        .deleteLogRule(none, form({ appId: "ap-b", ruleId: "lr-a" }))
        .catch(() => undefined);
      await logRules.previewLogRule(
        {},
        form({ appId: "ap-a", query: "", windowMinutes: "5" }),
      );
    },
  },
  {
    name: "incidentFromIssue opens b's issue's incident on a's page",
    call: () =>
      issues.incidentFromIssue(
        none,
        form({ issueId: "is-b", pageId: "p-a", title: "X", internal: "on" }),
      ),
  },
  {
    name: "addIssueToIncident adds b's issue to a's incident",
    call: () =>
      issues.addIssueToIncident(
        none,
        form({ issueId: "is-b", incidentId: "i-a" }),
      ),
  },
  {
    name: "changeSchema makes a's person the owner of b's category",
    call: async () => {
      await schemas.changeSchema(
        none,
        schemaForm("ap-b", [
          { op: "set", kind: "category", key: "billing", owner: "a@x.test" },
        ]),
      );
      await schemas.changeSchema(
        none,
        schemaForm("ap-b", [
          { op: "set", kind: "category", key: "billing", owner: "a" },
        ]),
      );
    },
  },
  {
    name: "addWidget puts a's app on b's dashboard",
    call: () =>
      boards.addWidget(
        none,
        form({ dashboardId: "db-b", kind: "number", app: ["ap-a", "ap-b"] }),
      ),
  },
  {
    name: "saveWidget puts a's app in b's widget",
    call: () =>
      boards.saveWidget(
        none,
        form({ widgetId: "dw-b", kind: "bar", groupBy: "level", app: "ap-a" }),
      ),
  },
  {
    name: "addSearchToDashboard puts a's app on b's dashboard, or on a new one",
    call: async () => {
      await boards
        .addSearchToDashboard(
          none,
          form({
            dashboardId: "db-b",
            query: JSON.stringify({ apps: ["ap-a"] }),
          }),
        )
        .catch(() => undefined);
      await boards.addSearchToDashboard(
        none,
        form({
          dashboardId: "",
          name: "New",
          query: JSON.stringify({ apps: ["ap-a"] }),
        }),
      );
    },
  },
  {
    name: "dropKey names a's key with b's app",
    call: () =>
      apps.dropKey(none, form({ appId: "ap-b", key: "a".repeat(32) })),
  },
  {
    name: "saveKeyProtection names a's key with b's app",
    call: () =>
      apps.saveKeyProtection(
        none,
        form({
          appId: "ap-b",
          key: "a".repeat(32),
          websites: "example.com",
          ratePerMinute: "300",
        }),
      ),
  },
  {
    name: "saveSource ticks a's destination and a's person on b's source",
    call: () =>
      alerts.saveSource(
        none,
        form({
          pageId: "p-b",
          sourceId: "src-b",
          name: "Grafana b",
          routing: "own",
          repeatMinutes: "5",
          destination: ["d-a", "d-b"],
          member: ["a", "b"],
        }),
      ),
  },
  {
    name: "addAlertToIncident adds b's alert to a's incident",
    call: () =>
      alerts.addAlertToIncident(
        none,
        form({ alertId: "al-b", incidentId: "i-a" }),
      ),
  },
  {
    name: "saveLayer puts a in b's rotation",
    call: () =>
      onCall.saveLayer(
        none,
        form({
          scheduleId: "sc-b",
          layerId: "ly-b",
          name: "Weekly",
          unit: "week",
          length: "1",
          start: "2026-10-06T09:00",
          member: ["b", "a"],
        }),
      ),
  },
  {
    name: "newOverride has a cover b's schedule",
    call: () =>
      onCall.newOverride(
        none,
        form({ scheduleId: "sc-b", userId: "a", start: wall(1), end: wall(2) }),
      ),
  },
  {
    name: "savePolicyLevels pages a and a's schedule from b's policy",
    call: () =>
      onCall.savePolicyLevels(
        none,
        form({
          policyId: "ep-b",
          name: "Production",
          repeat: "0",
          levels: JSON.stringify([
            {
              delayMinutes: 5,
              targets: [
                { kind: "user", id: "a" },
                { kind: "schedule", id: "sc-a" },
              ],
            },
          ]),
        }),
      ),
  },
  {
    name: "savePagePolicy sets a's policy on b's page",
    call: () =>
      onCall.savePagePolicy(none, form({ pageId: "p-b", policyId: "ep-a" })),
  },
  {
    name: "updateAlertSettings sets a's policy on b's page",
    call: () =>
      app.updateAlertSettings(
        none,
        form({
          pageId: "p-b",
          repeatAlertMinutes: "0",
          hasPolicy: "1",
          policyId: "ep-a",
        }),
      ),
  },
  {
    name: "saveSource sets a's policy on b's source",
    call: () =>
      alerts.saveSource(
        none,
        form({
          pageId: "p-b",
          sourceId: "src-b",
          name: "Grafana b",
          routing: "page",
          repeatMinutes: "5",
          paging: "ep-a",
        }),
      ),
  },
  {
    name: "saveRules uses a's way",
    call: () =>
      onCall.saveRules(
        none,
        form({ method: ["cm-a", "cm-b"], delay: ["0", "5"] }),
      ),
  },
  {
    name: "removeSource names a's source on b's page",
    call: () =>
      alerts.removeSource(none, form({ pageId: "p-b", sourceId: "src-a" })),
  },
  {
    name: "updateAlertSettings ticks a's destination on b's page",
    call: () =>
      app.updateAlertSettings(
        none,
        form({
          pageId: "p-b",
          destination: ["d-a", "d-b"],
          repeatAlertMinutes: "0",
        }),
      ),
  },
  {
    name: "createIncident on b's page names a's monitor",
    call: () =>
      incidents.createIncident(
        none,
        form({
          pageId: "p-b",
          title: "Down",
          status: "investigating",
          impact: "major",
          message: "Looking.",
          monitorIds: ["m-a", "m-b"],
        }),
      ),
  },
  {
    name: "scheduleMaintenance on b's page names a's monitor",
    call: () =>
      incidents.scheduleMaintenance(
        none,
        form({
          pageId: "p-b",
          title: "Window",
          startsAt: hour(24),
          endsAt: hour(25),
          message: "Planned.",
          monitorIds: ["m-a", "m-b"],
        }),
      ),
  },
  {
    name: "editIncident on b's incident names a's monitor",
    call: () =>
      incidents.editIncident(
        none,
        form({
          incidentId: "i-b",
          title: "Renamed",
          impact: "partial",
          monitorIds: ["m-a", "m-b"],
        }),
      ),
  },
  {
    name: "editUpdate on b's incident names a's update",
    call: () =>
      incidents.editUpdate(
        none,
        form({ incidentId: "i-b", updateId: "u-a", message: "Edited." }),
      ),
  },
  {
    name: "saveTemplate on b's page names a's template",
    call: () =>
      templates.saveTemplate(
        none,
        form({
          pageId: "p-b",
          templateId: "t-a",
          name: "Renamed",
          kind: "incident",
          title: "Renamed",
          status: "investigating",
          impact: "partial",
          body: "Body.",
          monitorIds: ["m-a", "m-b"],
        }),
      ),
  },
  {
    name: "removeTemplate on b's page names a's template",
    call: () =>
      templates.removeTemplate(form({ pageId: "p-b", templateId: "t-a" })),
  },
  {
    name: "addWebhookSubscriberAction on b's page names a's monitor",
    call: () =>
      subscribers.addWebhookSubscriberAction(
        none,
        form({
          pageId: "p-b",
          url: "https://hook.b.example",
          monitorIds: ["m-a", "m-b"],
        }),
      ),
  },
  {
    name: "addAccountDestination ticks a's page",
    call: () =>
      destinations.addAccountDestination(
        none,
        form({
          kind: "webhook",
          target: "https://hooks.b.example/new",
          page: ["p-a", "p-b"],
        }),
      ),
  },
  {
    name: "updateAccountDestination ticks a's page with b's destination",
    call: () =>
      destinations.updateAccountDestination(
        none,
        form({
          destinationId: "d-b",
          target: "https://hooks.b.example/in",
          page: ["p-a", "p-b"],
        }),
      ),
  },
];

describe("keeping teams apart: server actions", () => {
  it("covers every action the dashboard exports", () => {
    const exported = [
      app,
      incidents,
      templates,
      imports,
      monitorMenus,
      subscribers,
      destinations,
      keys,
      sso,
      access,
      alerts,
      onCall,
      apps,
      rules,
      logRules,
      logsSettings,
      issues,
      schemas,
      boards,
      consent,
      connected,
      views,
      projectSettings,
    ].flatMap((mod) =>
      Object.entries(mod)
        .filter(([, v]) => typeof v === "function")
        .map(([k]) => k),
    );
    const listed = new Set([
      ...ACTIONS.map((c) => c.name),
      ...Object.keys(EXCUSED),
    ]);
    expect(exported.filter((name) => !listed.has(name))).toEqual([]);
  });

  it.each(ACTIONS)("$name refuses another team's ids", async (c) => {
    const { call } = c;
    await c.setup?.();
    const refused = await outcome(() => call(ids("a")));
    expect(refused).toMatchObject({ changed: false, sent: false, ok: false });
    // The same call with the team's own ids works, so the refusal above
    // is the check on the team, not a form that does not read.
    const own = await outcome(() => call(ids("b")));
    expect(
      own.changed || own.sent || own.ok,
      `own call did nothing: ${JSON.stringify({ thrown: own.thrown, result: own.result })}`,
    ).toBe(true);
    expect(crossTeamLinks()).toEqual([]);
  });

  it.each(
    [serverActions, proberActions].flatMap((mod) =>
      Object.entries(mod)
        .filter(([, v]) => typeof v === "function")
        .map(([name, call]) => ({ name, call: call as AdminAction })),
    ),
  )("$name refuses an account that is not the server's admin", async (c) => {
    vi.stubEnv("ADMIN_EMAILS", "a@x.test");
    try {
      const refused = await outcome(() =>
        c.call(none, form({ name: "oslo", region: "europe", key: "signup" })),
      );
      expect(refused).toMatchObject({ changed: false, sent: false, ok: false });
      expect(
        refused.thrown ?? (refused.result as { error?: string }).error,
      ).toMatch(/admin|notFound/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the command palette finds nothing of a's, by name or by DSN", async () => {
    const aDsn = `https://${"a".repeat(32)}@ingest.example.net/1`;
    const bDsn = `https://${"b".repeat(32)}@ingest.example.net/2`;
    const hrefs = async (q: string) =>
      (await apps.paletteSearch(q)).map((h) => h.href);
    expect(await hrefs("Web a")).toEqual([]);
    expect(await hrefs("Page a")).toEqual([]);
    expect(await hrefs(aDsn)).toEqual(["/app/apps"]);
    expect(await hrefs("Web")).toEqual(["/app/apps/ap-b"]);
    expect(await hrefs(bDsn)).toEqual(["/app/apps/ap-b"]);
    expect(await hrefs("Page")).toEqual(["/app/p-b"]);
    // Projects by name, the team's own alone; an app says its project.
    expect(await hrefs("Home a")).toEqual([]);
    expect(await hrefs("Empty a")).toEqual([]);
    expect(await hrefs("Home")).toEqual(["/app/projects/ph-b"]);
    expect((await apps.paletteSearch("Web")).map((h) => h.detail)).toEqual([
      "App in Home b, web-b",
    ]);
  });

  it("the command palette takes % and _ in what is typed as text", async () => {
    const hrefs = async (q: string) =>
      (await apps.paletteSearch(q)).map((h) => h.href);
    // Neither lists every page and app, and _ is not any one character.
    for (const q of ["%", "_", "Pa_e", "W_b", "P%b"])
      expect(await hrefs(q), q).toEqual([]);
  });

  it.each(MIXED)("$name: nothing of a's is used", async ({ call }) => {
    await outcome(call);
    expect(crossTeamLinks()).toEqual([]);
    const { db } = globals.__statossDb!;
    // a's rows are as they were.
    expect(
      db.select().from(incidentUpdate).where(eq(incidentUpdate.id, "u-a")).get()
        ?.body,
    ).toBe("Looking into it.");
    expect(
      db.select().from(alertSource).where(eq(alertSource.id, "rs-a")).get()
        ?.name,
    ).toBe("New issues");
    expect(
      db.select().from(alertSource).where(eq(alertSource.id, "ls-a")).get()
        ?.name,
    ).toBe("Errors in the logs");
    expect(
      db
        .select()
        .from(incidentTemplate)
        .where(eq(incidentTemplate.id, "t-a"))
        .get()?.name,
    ).toBe("Slow");
  });

  it("saveLogsLimits sets only the session's own team's logs settings", async () => {
    const { db } = globals.__statossDb!;
    const result = await logsSettings.saveLogsLimits(
      none,
      form({ capMb: "512", retentionDays: "7" }),
    );
    expect(result).toEqual({ ok: true });
    expect(db.select().from(logsSetting).all()).toEqual([
      expect.objectContaining({
        teamId: "b",
        dailyCapBytes: 512 * 1024 ** 2,
        retentionDays: 7,
      }),
    ]);
  });

  it("updateAlertSettings does not set a's policy on b's page", async () => {
    const refused = await outcome(() =>
      app.updateAlertSettings(
        none,
        form({
          pageId: "p-b",
          repeatAlertMinutes: "0",
          hasPolicy: "1",
          policyId: "ep-a",
        }),
      ),
    );
    expect(refused).toMatchObject({ changed: false, sent: false, ok: false });
    expect(refused.result).toEqual({
      error: "Pick one of the team's policies.",
    });
  });

  it("reaches a project's on-call page only for its alert settings, and only the team's own", async () => {
    const { db } = globals.__statossDb!;
    const { onCallPageOf } = await import("@/lib/on-call-page");
    const own = onCallPageOf(db, "b", ids("b").project)!;
    const theirs = onCallPageOf(db, "a", ids("a").project)!;
    expect(own.internal && theirs.internal).toBe(true);
    // Not b's: refused, as a's status page is.
    const refused = await outcome(() =>
      app.updateAlertSettings(
        none,
        form({ pageId: theirs.id, destination: [], repeatAlertMinutes: "5" }),
      ),
    );
    expect(refused).toMatchObject({ changed: false, sent: false, ok: false });
    // b's own: its alert settings are on-call's and change.
    const done = await outcome(() =>
      app.updateAlertSettings(
        none,
        form({ pageId: own.id, destination: [], repeatAlertMinutes: "5" }),
      ),
    );
    expect(done).toMatchObject({ changed: true, ok: true });
    // Nothing of a status page reaches it, b's own included.
    for (const pageId of [own.id, theirs.id]) {
      const renamed = await outcome(() =>
        app.updatePage(
          none,
          form({ pageId, name: "Renamed", slug: "renamed-page" }),
        ),
      );
      expect(renamed).toMatchObject({ changed: false, ok: false });
    }
  });

  it("puts a source or a rule on a project's on-call only for the team's own project", async () => {
    const { db } = globals.__statossDb!;
    const { onCallPageOf } = await import("@/lib/on-call-page");
    const theirs = onCallPageOf(db, "a", ids("a").project)!;
    // a's project, named as the place for b's source: refused, nothing made.
    const source = await outcome(() =>
      alerts.addSource(
        none,
        form({ pageId: `project:${ids("a").project}`, name: "Sentry" }),
      ),
    );
    expect(source).toMatchObject({ changed: false, sent: false, ok: false });
    // b's app's rule on a's project's on-call page: refused.
    const rule = await outcome(() =>
      rules.addRule(
        none,
        form({ appId: "ap-b", name: "X", pageId: theirs.id, onNew: "on" }),
      ),
    );
    expect(rule).toMatchObject({ changed: false, sent: false, ok: false });
    // b's own project: the source goes on its on-call.
    const own = await outcome(() =>
      alerts.addSource(
        none,
        form({ pageId: `project:${ids("b").project}`, name: "Sentry" }),
      ),
    );
    expect(own).toMatchObject({ changed: true, ok: true });
  });

  it("undoSchema does not undo a's schema change through b's app", async () => {
    await schemaChangeEach();
    const changeId = lastSchemaChange("ap-a");
    const refused = await outcome(() =>
      schemas.undoSchema(none, form({ appId: "ap-b", changeId })),
    );
    expect(refused).toMatchObject({ changed: false, sent: false, ok: false });
    expect(refused.result).toEqual({ error: "There is no such change." });
  });
});

// ---------------------------------------------------------------------------
// The API, with b's key.

type Params = Record<string, string>;

interface RouteCase {
  /** The route's folder under src/app/api/v1. */
  route: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  params: (id: Ids) => Params;
  body?: (id: Ids) => unknown;
  /** An image as the body, for the routes that take one, instead of JSON. */
  raw?: (id: Ids) => { type: string; data: string };
  /** What the team's own call sends out (a check run), where it is more than none. */
  effects?: number;
  /**
   * The query string, for routes that take a team's ids there, or a
   * removal that goes ahead (?confirm=true).
   */
  query?: (id: Ids) => string;
  /** The team's own call sends something (a mail, an alert, a usage report). */
  sends?: boolean;
}

const PAGE = (id: Ids) => ({ pageId: id.page });
const APP = (id: Ids) => ({ app: id.app });
const API: RouteCase[] = [
  { route: "pages/[pageId]", method: "GET", params: PAGE },
  {
    route: "pages/[pageId]",
    method: "PATCH",
    params: PAGE,
    body: () => ({ name: "Renamed" }),
  },
  { route: "pages/[pageId]/status", method: "GET", params: PAGE },
  { route: "pages/[pageId]/monitors", method: "GET", params: PAGE },
  {
    route: "pages/[pageId]/monitors",
    method: "POST",
    params: PAGE,
    body: () => ({ type: "http", name: "Web", url: "https://www.example.org" }),
  },
  {
    route: "pages/[pageId]/monitors/order",
    method: "PUT",
    params: PAGE,
    body: () => ({ groups: [] }),
  },
  ...(["GET", "PATCH", "DELETE"] as const).map((method) => ({
    route: "pages/[pageId]/monitors/[monitorId]",
    method,
    params: (id: Ids) => ({ pageId: id.page, monitorId: id.monitor }),
    body: () => ({ name: "Renamed" }),
  })),
  { route: "pages/[pageId]/incidents", method: "GET", params: PAGE },
  {
    route: "pages/[pageId]/incidents",
    method: "POST",
    params: PAGE,
    body: (id) => ({
      title: "Down",
      status: "investigating",
      impact: "major",
      message: "Looking.",
      monitorIds: [id.monitor],
      notify: false,
    }),
  },
  ...(["GET", "PATCH", "DELETE"] as const).map((method) => ({
    route: "pages/[pageId]/incidents/[incidentId]",
    method,
    params: (id: Ids) => ({ pageId: id.page, incidentId: id.incident }),
    body: () => ({ title: "Renamed" }),
  })),
  {
    route: "pages/[pageId]/incidents/[incidentId]/updates",
    method: "POST",
    params: (id) => ({ pageId: id.page, incidentId: id.incident }),
    body: () => ({ status: "monitoring", message: "Fixed.", notify: false }),
  },
  { route: "pages/[pageId]/deploys", method: "GET", params: PAGE },
  {
    route: "pages/[pageId]/deploys",
    method: "POST",
    params: PAGE,
    body: () => ({ version: "2.0.0" }),
  },
  {
    route: "pages/[pageId]/deploys/[deployId]",
    method: "DELETE",
    params: (id) => ({ pageId: id.page, deployId: id.deploy }),
  },
  { route: "pages/[pageId]/alerts", method: "GET", params: PAGE },
  {
    route: "pages/[pageId]/alerts/[alertId]",
    method: "GET",
    params: (id) => ({ pageId: id.page, alertId: id.alert }),
  },
  {
    route: "pages/[pageId]/alerts/[alertId]/[action]",
    method: "POST",
    params: (id) => ({
      pageId: id.page,
      alertId: id.alert,
      action: "acknowledge",
    }),
  },
  { route: "apps/[app]/schema", method: "GET", params: APP },
  {
    route: "apps/[app]/schema/plan",
    method: "POST",
    params: APP,
    body: () => ({ changes: [{ op: "keep", kind: "category", key: "web" }] }),
  },
  {
    route: "apps/[app]/schema/apply",
    method: "POST",
    params: APP,
    body: (id) => ({ handle: id.plan }),
  },
  { route: "apps/[app]/schema/changes", method: "GET", params: APP },
  {
    route: "apps/[app]/schema/changes/[changeId]/undo",
    method: "POST",
    params: (id) => ({ app: id.app, changeId: id.schemaChange }),
  },
  ...(["GET", "PATCH", "DELETE"] as const).map((method) => ({
    route: "projects/[project]",
    method,
    params: (id: Ids) => ({ project: id.project }),
    body: () => ({ name: "Renamed" }),
  })),
  ...(["GET", "PATCH"] as const).map((method) => ({
    route: "apps/[app]",
    method,
    params: APP,
    body: () => ({ name: "Renamed" }),
  })),
  {
    route: "apps/[app]",
    method: "DELETE",
    params: APP,
    query: () => "?confirm=true",
  },
  { route: "apps/[app]/keys", method: "GET", params: APP },
  {
    route: "apps/[app]/keys",
    method: "POST",
    params: APP,
    body: () => ({ label: "Deploys" }),
  },
  {
    route: "apps/[app]/keys/[key]",
    method: "PATCH",
    params: (id) => ({ app: id.app, key: id.appKey }),
    body: () => ({ allowedWebsites: ["example.com"], ratePerMinute: 300 }),
  },
  {
    route: "apps/[app]/keys/[key]",
    method: "DELETE",
    params: (id) => ({ app: id.app, key: id.appKey }),
    query: () => "?confirm=true",
  },
  { route: "apps/[app]/alert-rules", method: "GET", params: APP },
  {
    route: "apps/[app]/alert-rules",
    method: "POST",
    params: APP,
    body: (id) => ({ name: "Prod", pageId: id.page }),
  },
  ...(["GET", "PATCH"] as const).map((method) => ({
    route: "apps/[app]/alert-rules/[ruleId]",
    method,
    params: (id: Ids) => ({ app: id.app, ruleId: id.rule }),
    body: (id: Ids) => ({ name: "Renamed", pageId: id.page }),
  })),
  {
    route: "apps/[app]/alert-rules/[ruleId]",
    method: "DELETE",
    params: (id) => ({ app: id.app, ruleId: id.rule }),
    query: () => "?confirm=true",
  },
  {
    route: "dashboards/[dashboardId]",
    method: "GET",
    params: (id) => ({ dashboardId: id.dashboard }),
  },
  {
    route: "dashboards/plan",
    method: "POST",
    params: () => ({}),
    body: (id) => ({
      dashboardId: id.dashboard,
      changes: [
        { op: "rename", name: "Renamed" },
        { op: "move_widget", widgetId: id.widget, direction: "down" },
      ],
    }),
  },
  {
    route: "dashboards/apply",
    method: "POST",
    params: () => ({}),
    body: (id) => ({ handle: id.boardPlan }),
  },
  { route: "pages/[pageId]/on-call", method: "GET", params: PAGE },
  // Making and changing pages (src/lib/api-pages.ts). POST /pages takes no id.
  {
    route: "pages/[pageId]",
    method: "DELETE",
    params: PAGE,
    query: (id) => `?confirm=page-${id.team}`,
  },
  ...(["logo", "favicon"] as const).flatMap((kind) => [
    {
      route: `pages/[pageId]/${kind}`,
      method: "PUT" as const,
      params: PAGE,
      raw: () => ({
        type: "image/svg+xml",
        data: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      }),
    },
    {
      route: `pages/[pageId]/${kind}`,
      method: "DELETE" as const,
      params: PAGE,
    },
  ]),
  {
    route: "pages/[pageId]/domain",
    method: "PUT",
    params: PAGE,
    body: (id) => ({ domain: `new.${id.team}.example` }),
  },
  { route: "pages/[pageId]/domain", method: "DELETE", params: PAGE },
  { route: "pages/[pageId]/domain/check", method: "POST", params: PAGE },
  { route: "pages/[pageId]/access", method: "GET", params: PAGE },
  {
    route: "pages/[pageId]/access",
    method: "PATCH",
    params: PAGE,
    body: (id) => ({ private: true, viewerDomains: [`${id.team}.example`] }),
  },
  {
    route: "pages/[pageId]/monitors/[monitorId]/check",
    method: "POST",
    params: (id) => ({ pageId: id.page, monitorId: id.monitor }),
    effects: 1,
  },
  // One app's MCP address: b's key names a's app in the path.
  {
    route: "mcp/apps/[app]",
    method: "POST",
    params: APP,
    body: () => ({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  },
];

// Issues, events, releases and source maps (src/lib/api-issues.ts). The
// lists take a team's apps in the query.
const ISSUE = (id: Ids) => ({ issueId: id.issue });
const NO_PARAMS = () => ({});
API.push(
  {
    route: "issues",
    method: "GET",
    params: NO_PARAMS,
    query: (id) => `?apps=${id.app}`,
  },
  {
    route: "issues",
    method: "PATCH",
    params: NO_PARAMS,
    body: (id) => ({ issueIds: [id.issue], status: "resolved" }),
  },
  { route: "issues/[issueId]", method: "GET", params: ISSUE },
  {
    route: "issues/[issueId]",
    method: "PATCH",
    params: ISSUE,
    body: () => ({ status: "resolved", priority: "low" }),
  },
  { route: "issues/[issueId]/events", method: "GET", params: ISSUE },
  {
    route: "issues/[issueId]/comments",
    method: "POST",
    params: ISSUE,
    body: () => ({ body: "Looking." }),
  },
  {
    route: "issues/merge",
    method: "POST",
    params: NO_PARAMS,
    body: (id) => ({ issueIds: [id.issue, id.issue2], confirm: true }),
  },
  {
    route: "events",
    method: "GET",
    params: NO_PARAMS,
    query: (id) => `?apps=${id.app}`,
  },
  {
    route: "events/[eventId]",
    method: "GET",
    params: (id) => ({ eventId: id.event }),
    query: (id) => `?app=${id.app}`,
  },
  {
    route: "releases",
    method: "GET",
    params: NO_PARAMS,
    query: (id) => `?apps=${id.app}`,
  },
  {
    route: "releases/[releaseId]",
    method: "GET",
    params: (id) => ({ releaseId: id.release }),
  },
  { route: "apps/[app]/sourcemaps", method: "GET", params: APP },
);

// Logs and saved views (src/lib/api-logs.ts). The readers take a team's
// apps in the query; a line is found within the app ?app= names.
const APPS_QUERY = (id: Ids) => `?apps=${id.app}`;
const VIEW = (id: Ids) => ({ viewId: id.view });
API.push(
  ...["logs", "logs/tail", "logs/volume", "logs/facets", "logs/patterns"].map(
    (route) => ({
      route,
      method: "GET" as const,
      params: NO_PARAMS,
      query: APPS_QUERY,
    }),
  ),
  {
    route: "logs/[logId]",
    method: "GET",
    params: (id) => ({ logId: id.logLine }),
    query: (id) => `?app=${id.app}`,
  },
  {
    route: "views/[viewId]",
    method: "PATCH",
    params: VIEW,
    body: () => ({ name: "Renamed" }),
  },
  {
    route: "views/[viewId]",
    method: "DELETE",
    params: VIEW,
    query: () => "?confirm=true",
  },
  { route: "apps/[app]/log-alerts", method: "GET", params: APP },
  {
    route: "apps/[app]/log-alerts",
    method: "POST",
    params: APP,
    body: (id) => ({ name: "Prod", pageId: id.page }),
  },
  ...(["GET", "PATCH"] as const).map((method) => ({
    route: "apps/[app]/log-alerts/[ruleId]",
    method,
    params: (id: Ids) => ({ app: id.app, ruleId: id.logRule }),
    body: (id: Ids) => ({ name: "Renamed", pageId: id.page }),
  })),
  {
    route: "apps/[app]/log-alerts/[ruleId]",
    method: "DELETE",
    params: (id) => ({ app: id.app, ruleId: id.logRule }),
    query: () => "?confirm=true",
  },
  // The account's setup: destinations, a page's alert settings and
  // subscribers, the team and its keys.
  {
    route: "alert-destinations/[destinationId]",
    method: "PATCH",
    params: (id) => ({ destinationId: id.destination }),
    body: (id) => ({ pageIds: [id.page] }),
  },
  {
    route: "alert-destinations/[destinationId]",
    method: "DELETE",
    params: (id) => ({ destinationId: id.destination }),
  },
  {
    route: "alert-destinations/[destinationId]/resend",
    method: "POST",
    params: (id) => ({ destinationId: id.address }),
    sends: true,
  },
  {
    route: "alert-destinations/[destinationId]/test",
    method: "POST",
    params: (id) => ({ destinationId: id.destination }),
    sends: true,
  },
  { route: "pages/[pageId]/alert-settings", method: "GET", params: PAGE },
  {
    route: "pages/[pageId]/alert-settings",
    method: "PATCH",
    params: PAGE,
    body: (id) => ({
      repeatAlertMinutes: 10,
      destinationIds: [id.destination],
    }),
  },
  {
    route: "pages/[pageId]/alert-settings/test",
    method: "POST",
    params: PAGE,
    sends: true,
  },
  { route: "pages/[pageId]/subscribers", method: "GET", params: PAGE },
  {
    route: "pages/[pageId]/subscribers",
    method: "POST",
    params: PAGE,
    body: () => ({ url: "https://hooks.example.test/updates" }),
  },
  {
    route: "pages/[pageId]/subscribers/[subscriberId]",
    method: "DELETE",
    params: (id) => ({ pageId: id.page, subscriberId: id.subscriber }),
  },
  {
    route: "team/invitations/[invitationId]",
    method: "DELETE",
    params: (id) => ({ invitationId: id.invitation }),
  },
  {
    route: "team/members/[memberId]",
    method: "PATCH",
    params: (id) => ({ memberId: id.member }),
    body: () => ({ role: "admin" }),
  },
  {
    route: "team/members/[memberId]",
    method: "DELETE",
    params: (id) => ({ memberId: id.member }),
    sends: true,
  },
  {
    route: "keys/[keyId]",
    method: "DELETE",
    params: (id) => ({ keyId: id.key }),
  },
);

/** Routes that take no id of a team's: the key's own. */
const API_EXCUSED = [
  "me",
  "openapi.json",
  "pages",
  "apps",
  "projects",
  "mcp",
  "mcp/read",
  "dashboards",
  "views",
  // The account's own lists and makers: named in the tests below.
  "alert-destinations",
  "keys",
  "team",
  "team/invitations",
  // An unclaimed agent's own draft: its token names no team.
  "agent/draft",
  // Any other path: a 404 that reads nothing, with or without a key.
  "[[...path]]",
];

/**
 * The /api/0 routes are Sentry's own paths, for sentry-cli. The team is the
 * key's; the organization and project in the path are only names, so no
 * other team's id can be put there. Each route and method names the test
 * in src/lib/sentry-api.test.ts that proves a second team gets nothing of
 * the first's, and the guard below fails for a route that has none.
 */
const SENTRY_PROOFS = [
  ...(
    [
      "organizations/[org]/chunk-upload",
      "organizations/[org]/artifactbundle/assemble",
    ] as const
  ).map((route) => ({
    route,
    method: "POST",
    test: "keeps each team's chunks apart",
  })),
  ...(
    [
      ["organizations/[org]/releases", "POST"],
      ["organizations/[org]/releases/[version]", "GET"],
      ["organizations/[org]/releases/[version]", "PUT"],
      ["organizations/[org]/releases/[version]/deploys", "POST"],
      ["projects/[org]/[project]/releases", "GET"],
      ["projects/[org]/[project]/releases", "POST"],
      ["projects/[org]/[project]/releases/[version]", "GET"],
      ["projects/[org]/[project]/releases/[version]", "PUT"],
    ] as const
  ).map(([route, method]) => ({
    route,
    method,
    test: "keeps each team's releases apart",
  })),
];

/** The Sentry routes that read nothing of a team's. */
const SENTRY_EXCUSED = [
  // The route is /api/0/ itself: it answers the key's own scopes.
  { route: "", method: "GET" },
  // Answers the upload limits to any key; the database is not read.
  { route: "organizations/[org]/chunk-upload", method: "GET" },
];

async function callRoute(
  c: RouteCase,
  params: Params,
  body: unknown,
  query = "",
  raw?: { type: string; data: string },
): Promise<Response> {
  const mod = (await import(`./api/v1/${c.route}/route`)) as Record<
    string,
    (request: Request, ctx: { params: Promise<Params> }) => Promise<Response>
  >;
  const request = new Request(
    `https://statoss.test/api/v1/${c.route}${query}`,
    {
      method: c.method,
      headers: {
        authorization: `Bearer ${secrets.b}`,
        "content-type": raw?.type ?? "application/json",
      },
      body:
        c.method === "GET" || c.method === "DELETE"
          ? undefined
          : (raw?.data ?? JSON.stringify(body ?? {})),
    },
  );
  return mod[c.method](request, { params: Promise.resolve(params) });
}

/** Every route file under src/app/api/v1 and the methods it exports. */
function routeFiles(dir = join(__dirname, "api/v1"), base = ""): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory())
      found.push(...routeFiles(path, base ? `${base}/${name}` : name));
    else if (name === "route.ts") found.push(base);
  }
  return found;
}

describe("keeping teams apart: the API", () => {
  it("covers every route and method", async () => {
    const missing: string[] = [];
    for (const route of routeFiles()) {
      if (API_EXCUSED.includes(route)) continue;
      const mod = (await import(`./api/v1/${route}/route`)) as object;
      for (const method of ["GET", "POST", "PATCH", "PUT", "DELETE"])
        if (
          method in mod &&
          !API.some((c) => c.route === route && c.method === method)
        )
          missing.push(`${method} ${route}`);
    }
    expect(missing).toEqual([]);
  });

  it("covers every Sentry route and method under /api/0", async () => {
    const proofs = readFileSync(
      join(__dirname, "../lib/sentry-api.test.ts"),
      "utf8",
    );
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const route of routeFiles(join(__dirname, "api/0"))) {
      const mod = (await import(
        `./api/0/${route ? `${route}/` : ""}route`
      )) as object;
      for (const method of ["GET", "POST", "PATCH", "PUT", "DELETE"]) {
        if (!(method in mod)) continue;
        const key = `${method} ${route}`;
        seen.add(key);
        const proof = SENTRY_PROOFS.find(
          (p) => p.route === route && p.method === method,
        );
        if (proof) {
          if (!proofs.includes(`it("${proof.test}"`))
            missing.push(`${key}: no test "${proof.test}"`);
        } else if (
          !SENTRY_EXCUSED.some((e) => e.route === route && e.method === method)
        )
          missing.push(key);
      }
    }
    expect(missing).toEqual([]);
    // Nothing named that is not a route any more.
    const named = [...SENTRY_PROOFS, ...SENTRY_EXCUSED].map(
      (p) => `${p.method} ${p.route}`,
    );
    expect(named.filter((n) => !seen.has(n))).toEqual([]);
  });

  it.each(API)("$method $route refuses another team's ids", async (c) => {
    const a = ids("a");
    const b = ids("b");
    // a's ids throughout, then b's page with a's ids below it.
    const tries = [c.params(a)];
    const mixed = { ...c.params(a), pageId: b.page };
    if (Object.keys(mixed).length > 1) tries.push(mixed);
    const sentBefore = effects();
    for (const params of tries) {
      const before = snapshot();
      const res = await callRoute(
        c,
        params,
        c.body?.(a),
        c.query?.(a),
        c.raw?.(a),
      );
      expect(res.status, JSON.stringify(params)).toBe(404);
      expect(snapshot()).toBe(before);
      expect(await res.text()).not.toMatch(/-a\b|\.a\.example|a@x\.test/);
    }
    expect(effects()).toBe(sentBefore);
    const own = await callRoute(
      c,
      c.params(b),
      c.body?.(b),
      c.query?.(b),
      c.raw?.(b),
    );
    expect(own.status, await own.clone().text()).toBeLessThan(300);
    expect(crossTeamLinks()).toEqual([]);
    if (!c.sends) expect(effects()).toBe(sentBefore + (c.effects ?? 0));
  });

  it("lists only the key's own pages", async () => {
    const { GET } = await import("./api/v1/pages/route");
    const res = await GET(
      new Request("https://statoss.test/api/v1/pages", {
        headers: { authorization: `Bearer ${secrets.b}` },
      }),
    );
    const body = await res.text();
    expect(body).toContain("p-b");
    expect(body).not.toContain("p-a");
  });

  it("lists only the key's own projects", async () => {
    const { GET } = await import("./api/v1/projects/route");
    const res = await GET(
      new Request("https://statoss.test/api/v1/projects", {
        headers: { authorization: `Bearer ${secrets.b}` },
      }),
    );
    const body = await res.text();
    expect(body).toContain("pr-b");
    expect(body).toContain("ph-b");
    expect(body).not.toMatch(/pr-a|ph-a|p-a\b|ap-a/);
  });

  it("lists only the key's own apps, and takes none of a's plans or changes on b's app", async () => {
    const { GET } = await import("./api/v1/apps/route");
    const res = await GET(
      new Request("https://statoss.test/api/v1/apps", {
        headers: { authorization: `Bearer ${secrets.b}` },
      }),
    );
    const body = await res.text();
    expect(body).toContain("ap-b");
    expect(body).not.toContain("ap-a");
    const before = snapshot();
    const apply = API.find((c) => c.route === "apps/[app]/schema/apply")!;
    expect(
      (await callRoute(apply, { app: "ap-b" }, { handle: "pl-a" })).status,
    ).toBe(404);
    const undo = API.find((c) => c.route.endsWith("/undo"))!;
    expect(
      (await callRoute(undo, { app: "ap-b", changeId: "sch-a" }, undefined))
        .status,
    ).toBe(404);
    expect(snapshot()).toBe(before);
  });

  it("merges none of a's issues into b's, and finds none of a's events or releases through b's app", async () => {
    const route = (r: string, method = "GET") =>
      API.find((c) => c.route === r && c.method === method)!;
    const before = snapshot();
    for (const res of [
      await callRoute(
        route("issues/merge", "POST"),
        {},
        { issueIds: ["is-b", "is-a"], confirm: true },
      ),
      await callRoute(
        route("issues", "PATCH"),
        {},
        { issueIds: ["is-b", "is-a"], status: "resolved" },
      ),
      await callRoute(
        route("events/[eventId]"),
        { eventId: ids("a").event },
        undefined,
        "?app=ap-b",
      ),
      await callRoute(
        route("releases/[releaseId]"),
        { releaseId: "rl-a" },
        undefined,
        "?app=ap-b",
      ),
      await callRoute(
        route("issues/[issueId]"),
        { issueId: "WEB-A-1" },
        undefined,
      ),
    ])
      expect(res.status).toBe(404);
    expect(snapshot()).toBe(before);
    const listed = await callRoute(route("issues"), {}, undefined);
    const body = await listed.text();
    expect(body).toContain("is-b");
    expect(body).not.toContain("is-a");
  });

  it("takes none of a's monitors into b's incidents", async () => {
    const post = API.find(
      (c) => c.route === "pages/[pageId]/incidents" && c.method === "POST",
    )!;
    await callRoute(
      post,
      { pageId: "p-b" },
      {
        title: "Down",
        status: "investigating",
        impact: "major",
        message: "Looking.",
        monitorIds: ["m-a", "m-b"],
        notify: false,
      },
    );
    const patch = API.find(
      (c) =>
        c.route === "pages/[pageId]/incidents/[incidentId]" &&
        c.method === "PATCH",
    )!;
    await callRoute(
      patch,
      { pageId: "p-b", incidentId: "i-b" },
      {
        monitorIds: ["m-a", "m-b"],
      },
    );
    expect(crossTeamLinks()).toEqual([]);
  });

  it("lists only the key's own dashboards", async () => {
    const res = await callRoute(
      { route: "dashboards", method: "GET", params: () => ({}) },
      {},
      undefined,
    );
    const body = await res.text();
    expect(body).toContain("db-b");
    expect(body).not.toContain("db-a");
  });

  it("lists only the key's own views, and saves none over a's apps", async () => {
    const views = (method: RouteCase["method"]) =>
      ({ route: "views", method, params: () => ({}) }) as RouteCase;
    const listed = await (await callRoute(views("GET"), {}, undefined)).text();
    expect(listed).toContain("vw-b");
    expect(listed).not.toContain("vw-a");
    expect(listed).not.toContain("ap-a");
    const before = snapshot();
    const refused = await callRoute(
      views("POST"),
      {},
      {
        area: "logs",
        name: "Theirs",
        filters: { apps: ["ap-a", "ap-b"] },
      },
    );
    expect(refused.status).toBe(404);
    expect(snapshot()).toBe(before);
    const own = await callRoute(
      views("POST"),
      {},
      {
        area: "logs",
        name: "Mine",
        filters: { apps: ["ap-b"] },
      },
    );
    expect(own.status).toBe(201);
    expect(crossTeamLinks()).toEqual([]);
  });

  it("takes none of a's pages, people, policies, rules, keys, apps or widgets into b's apps and dashboards", async () => {
    const route = (r: string, method: RouteCase["method"], query?: string) =>
      ({ route: r, method, params: () => ({}), query }) as RouteCase;
    const rules = route("apps/[app]/alert-rules", "POST");
    const rule = (method: RouteCase["method"], query?: string) =>
      route("apps/[app]/alert-rules/[ruleId]", method, query);
    const plan = route("dashboards/plan", "POST");
    const logRule = (method: RouteCase["method"], query?: string) =>
      route("apps/[app]/log-alerts/[ruleId]", method, query);
    const aApp = { kind: "number", query: { apps: ["ap-a"] } };
    const tries: Array<[RouteCase, Params, unknown]> = [
      [
        route("apps/[app]/log-alerts", "POST"),
        { app: "ap-b" },
        { name: "X", pageId: "p-a" },
      ],
      [logRule("PATCH"), { app: "ap-b", ruleId: "lr-b" }, { pageId: "p-a" }],
      [
        logRule("PATCH"),
        { app: "ap-b", ruleId: "lr-b" },
        { ownRouting: true, destinationIds: ["d-a"] },
      ],
      [
        logRule("PATCH"),
        { app: "ap-b", ruleId: "lr-b" },
        { ownRouting: true, memberIds: ["a"] },
      ],
      [logRule("PATCH"), { app: "ap-b", ruleId: "lr-b" }, { paging: "ep-a" }],
      [logRule("GET"), { app: "ap-b", ruleId: "lr-a" }, undefined],
      [logRule("PATCH"), { app: "ap-b", ruleId: "lr-a" }, { name: "X" }],
      [
        logRule("DELETE", "?confirm=true"),
        { app: "ap-b", ruleId: "lr-a" },
        undefined,
      ],
      [route("apps", "POST"), {}, { name: "Shop", pageId: "p-a" }],
      [rules, { app: "ap-b" }, { name: "X", pageId: "p-a" }],
      [rule("PATCH"), { app: "ap-b", ruleId: "ru-b" }, { pageId: "p-a" }],
      [
        rule("PATCH"),
        { app: "ap-b", ruleId: "ru-b" },
        { ownRouting: true, destinationIds: ["d-a"] },
      ],
      [
        rule("PATCH"),
        { app: "ap-b", ruleId: "ru-b" },
        { ownRouting: true, memberIds: ["a"] },
      ],
      [rule("PATCH"), { app: "ap-b", ruleId: "ru-b" }, { paging: "ep-a" }],
      [rule("GET"), { app: "ap-b", ruleId: "ru-a" }, undefined],
      [rule("PATCH"), { app: "ap-b", ruleId: "ru-a" }, { name: "X" }],
      [
        rule("DELETE", "?confirm=true"),
        { app: "ap-b", ruleId: "ru-a" },
        undefined,
      ],
      [
        route("apps/[app]/keys/[key]", "DELETE", "?confirm=true"),
        { app: "ap-b", key: "a".repeat(32) },
        undefined,
      ],
      [
        route("apps/[app]/keys/[key]", "PATCH"),
        { app: "ap-b", key: "a".repeat(32) },
        { ratePerMinute: 300 },
      ],
      [
        plan,
        {},
        { dashboardId: "db-b", changes: [{ op: "add_widget", ...aApp }] },
      ],
      [
        plan,
        {},
        {
          dashboardId: "db-b",
          changes: [{ op: "change_widget", widgetId: "dw-a", title: "X" }],
        },
      ],
      [
        plan,
        {},
        {
          changes: [
            { op: "create_dashboard", name: "New" },
            { op: "add_widget", ...aApp },
          ],
        },
      ],
    ];
    const before = snapshot();
    for (const [c, params, body] of tries) {
      const res = await callRoute(c, params, body);
      expect(
        res.status,
        `${c.method} ${c.route} ${JSON.stringify(body)}`,
      ).toBeGreaterThanOrEqual(400);
    }
    expect(snapshot()).toBe(before);
    expect(crossTeamLinks()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The MCP endpoint, with b's key.

async function mcp(body: unknown): Promise<unknown> {
  const { POST } = await import("./api/v1/mcp/route");
  const res = await POST(
    new Request("https://statoss.test/api/v1/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secrets.b}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
  return res.json();
}

async function tool(name: string, args: Record<string, unknown>) {
  const answer = (await mcp({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  })) as { result?: { isError?: boolean; content: { text: string }[] } };
  return {
    error: answer.result?.isError === true,
    text: answer.result?.content.map((c) => c.text).join("") ?? "",
  };
}

const TOOLS: Record<string, (id: Ids) => Record<string, unknown>> = {
  get_status: (id) => ({ pageId: id.page }),
  list_monitors: (id) => ({ pageId: id.page }),
  create_monitor: (id) => ({
    pageId: id.page,
    type: "http",
    url: "https://www.example.org",
  }),
  list_incidents: (id) => ({ pageId: id.page }),
  open_incident: (id) => ({
    pageId: id.page,
    title: "Down",
    message: "Looking.",
    monitorIds: [id.monitor],
    notify: false,
  }),
  schedule_maintenance: (id) => ({
    pageId: id.page,
    title: "Window",
    startsAt: hour(24),
    endsAt: hour(25),
    message: "Planned.",
    monitorIds: [id.monitor],
    notify: false,
  }),
  post_update: (id) => ({
    pageId: id.page,
    incidentId: id.incident,
    status: "monitoring",
    message: "Fixed.",
    notify: false,
  }),
  record_deploy: (id) => ({ pageId: id.page, version: "2.0.0" }),
  list_alerts: (id) => ({ pageId: id.page }),
  get_alert: (id) => ({ pageId: id.page, alertId: id.alert }),
  acknowledge_alert: (id) => ({ pageId: id.page, alertId: id.alert }),
  resolve_alert: (id) => ({ pageId: id.page, alertId: id.alert }),
  snooze_alert: (id) => ({ pageId: id.page, alertId: id.alert, minutes: 60 }),
  get_app_schema: (id) => ({ appId: id.app }),
  list_schema_changes: (id) => ({ appId: id.app }),
  plan_schema_change: (id) => ({
    appId: id.app,
    changes: [{ op: "keep", kind: "category", key: "web" }],
  }),
  apply_schema_change: (id) => ({ appId: id.app, handle: id.plan }),
  undo_schema_change: (id) => ({ appId: id.app, changeId: id.schemaChange }),
  list_issues: (id) => ({ appId: id.app }),
  get_issue: (id) => ({ issueId: id.issue }),
  list_issue_events: (id) => ({ issueId: id.issue }),
  update_issue: (id) => ({ issueId: id.issue, priority: "low" }),
  update_issues: (id) => ({ issueIds: [id.issue], priority: "low" }),
  comment_on_issue: (id) => ({ issueId: id.issue, body: "Looking." }),
  merge_issues: (id) => ({ issueIds: [id.issue, id.issue2], confirm: true }),
  search_events: (id) => ({ apps: [id.app] }),
  get_event: (id) => ({ eventId: id.event, appId: id.app }),
  list_releases: (id) => ({ appId: id.app }),
  get_release: (id) => ({ releaseId: id.release }),
  list_sourcemaps: (id) => ({ appId: id.app }),
  get_project: (id) => ({ projectId: id.project }),
  update_project: (id) => ({ projectId: id.project, name: "Renamed" }),
  get_app: (id) => ({ appId: id.app }),
  create_app: (id) => ({ name: "Shop", pageId: id.page }),
  update_app: (id) => ({ appId: id.app, name: "Renamed" }),
  remove_app: (id) => ({ appId: id.app, confirm: true }),
  list_app_keys: (id) => ({ appId: id.app }),
  add_app_key: (id) => ({ appId: id.app, label: "Deploys" }),
  update_app_key: (id) => ({
    appId: id.app,
    key: id.appKey,
    allowedWebsites: ["example.com"],
    ratePerMinute: 300,
  }),
  revoke_app_key: (id) => ({ appId: id.app, key: id.appKey, confirm: true }),
  list_alert_rules: (id) => ({ appId: id.app }),
  get_alert_rule: (id) => ({ appId: id.app, ruleId: id.rule }),
  create_alert_rule: (id) => ({ appId: id.app, name: "Prod", pageId: id.page }),
  update_alert_rule: (id) => ({
    appId: id.app,
    ruleId: id.rule,
    name: "Renamed",
  }),
  remove_alert_rule: (id) => ({
    appId: id.app,
    ruleId: id.rule,
    confirm: true,
  }),
  get_dashboard: (id) => ({ dashboardId: id.dashboard }),
  plan_dashboard_change: (id) => ({
    dashboardId: id.dashboard,
    changes: [{ op: "rename", name: "Renamed" }],
  }),
  apply_dashboard_change: (id) => ({ handle: id.boardPlan }),
  get_on_call: (id) => ({ pageId: id.page }),
  update_page: (id) => ({ pageId: id.page, name: "Renamed" }),
  set_custom_domain: (id) => ({
    pageId: id.page,
    domain: `new.${id.team}.example`,
  }),
  check_custom_domain: (id) => ({ pageId: id.page }),
  remove_custom_domain: (id) => ({ pageId: id.page }),
  delete_page: (id) => ({ pageId: id.page, confirm: `page-${id.team}` }),
  get_page_access: (id) => ({ pageId: id.page }),
  update_page_access: (id) => ({
    pageId: id.page,
    private: true,
    viewerDomains: [`${id.team}.example`],
  }),
  update_monitor: (id) => ({
    pageId: id.page,
    monitorId: id.monitor,
    name: "Renamed",
  }),
  delete_monitor: (id) => ({ pageId: id.page, monitorId: id.monitor }),
  reorder_monitors: (id) => ({ pageId: id.page, groups: [] }),
  check_monitor: (id) => ({ pageId: id.page, monitorId: id.monitor }),
  update_incident: (id) => ({
    pageId: id.page,
    incidentId: id.incident,
    title: "Renamed",
  }),
  delete_incident: (id) => ({ pageId: id.page, incidentId: id.incident }),
  search_logs: (id) => ({ apps: [id.app] }),
  tail_logs: (id) => ({ apps: [id.app] }),
  get_log: (id) => ({ logId: id.logLine, appId: id.app }),
  log_volume: (id) => ({ apps: [id.app] }),
  log_facets: (id) => ({ apps: [id.app] }),
  log_patterns: (id) => ({ apps: [id.app] }),
  save_view: (id) => ({
    area: "logs",
    name: "Mine",
    filters: { apps: [id.app] },
  }),
  remove_view: (id) => ({ viewId: id.view, confirm: true }),
  list_log_alerts: (id) => ({ appId: id.app }),
  get_log_alert: (id) => ({ appId: id.app, ruleId: id.logRule }),
  create_log_alert: (id) => ({ appId: id.app, name: "Prod", pageId: id.page }),
  update_log_alert: (id) => ({
    appId: id.app,
    ruleId: id.logRule,
    name: "Renamed",
  }),
  remove_log_alert: (id) => ({
    appId: id.app,
    ruleId: id.logRule,
    confirm: true,
  }),
  update_alert_destination: (id) => ({
    destinationId: id.destination,
    pageIds: [id.page],
  }),
  remove_alert_destination: (id) => ({ destinationId: id.destination }),
  resend_destination_link: (id) => ({ destinationId: id.address }),
  test_alert_destination: (id) => ({ destinationId: id.destination }),
  get_alert_settings: (id) => ({ pageId: id.page }),
  update_alert_settings: (id) => ({
    pageId: id.page,
    repeatAlertMinutes: 10,
    destinationIds: [id.destination],
  }),
  test_page_alerts: (id) => ({ pageId: id.page }),
  list_subscribers: (id) => ({ pageId: id.page }),
  add_subscriber: (id) => ({
    pageId: id.page,
    url: "https://hooks.example.test/updates",
  }),
  remove_subscriber: (id) => ({
    pageId: id.page,
    subscriberId: id.subscriber,
  }),
  cancel_invitation: (id) => ({ invitationId: id.invitation }),
  change_member_role: (id) => ({ memberId: id.member, role: "admin" }),
  remove_member: (id) => ({ memberId: id.member }),
  revoke_api_key: (id) => ({ keyId: id.key }),
};

/** Tools that take no id of a team's: they list the key's own. */
const TOOLS_EXCUSED = [
  "create_page",
  "list_pages",
  "create_project",
  "list_projects",
  "list_apps",
  "list_dashboards",
  "list_views",
  // The account's own lists and makers: named in the tests below.
  "list_alert_destinations",
  "add_alert_destination",
  "get_team",
  "invite_member",
  "list_api_keys",
  "create_api_key",
];

describe("keeping teams apart: MCP", () => {
  it("covers every tool", async () => {
    const answer = (await mcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    })) as { result: { tools: { name: string }[] } };
    const names = answer.result.tools.map((t) => t.name);
    expect(
      names.filter((n) => !TOOLS_EXCUSED.includes(n) && !(n in TOOLS)),
    ).toEqual([]);
  });

  it.each(Object.keys(TOOLS))(
    "%s refuses another team's page",
    async (name) => {
      const before = snapshot();
      const refused = await tool(name, TOOLS[name](ids("a")));
      expect(refused.error, refused.text).toBe(true);
      expect(snapshot()).toBe(before);
      const own = await tool(name, TOOLS[name](ids("b")));
      expect(own.error, own.text).toBe(false);
      expect(crossTeamLinks()).toEqual([]);
    },
  );

  it("post_update refuses a's incident on b's page, and incidents take none of a's monitors", async () => {
    const before = snapshot();
    const refused = await tool("post_update", {
      pageId: "p-b",
      incidentId: "i-a",
      message: "Fixed.",
      notify: false,
    });
    expect(refused.error).toBe(true);
    expect(snapshot()).toBe(before);
    await tool("open_incident", {
      pageId: "p-b",
      title: "Down",
      message: "Looking.",
      monitorIds: ["m-a", "m-b"],
      notify: false,
    });
    expect(crossTeamLinks()).toEqual([]);
  });

  it("lists only the key's own pages", async () => {
    const pages = await tool("list_pages", {});
    expect(pages.text).toContain("p-b");
    expect(pages.text).not.toContain("p-a");
  });

  it("lists only the key's own dashboards", async () => {
    const boards = await tool("list_dashboards", {});
    expect(boards.text).toContain("db-b");
    expect(boards.text).not.toContain("db-a");
  });

  it("lists only the key's own views, and changes none of a's", async () => {
    const views = await tool("list_views", {});
    expect(views.text).toContain("vw-b");
    expect(views.text).not.toContain("vw-a");
    const before = snapshot();
    const refused = await tool("save_view", { viewId: "vw-a", name: "Mine" });
    expect(refused.error, refused.text).toBe(true);
    expect(snapshot()).toBe(before);
  });

  it("lists only the key's own apps, and takes none of a's plans or changes on b's app", async () => {
    const apps = await tool("list_apps", {});
    expect(apps.text).toContain("ap-b");
    expect(apps.text).not.toContain("ap-a");
    const before = snapshot();
    for (const [name, args] of [
      ["apply_schema_change", { appId: "ap-b", handle: "pl-a" }],
      ["undo_schema_change", { appId: "ap-b", changeId: "sch-a" }],
    ] as const) {
      const refused = await tool(name, args);
      expect(refused.error, refused.text).toBe(true);
    }
    expect(snapshot()).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// The account's setup, as b: the routes and tools that name none of a team's
// ids in the path, so the ids in a body and the lists are what to keep apart.

describe("keeping teams apart: the account's setup", () => {
  const call = (
    route: string,
    method: RouteCase["method"],
    body?: unknown,
    params: Params = {},
  ) => callRoute({ route, method, params: () => params }, params, body);

  it("lists only the key's own destinations, people, invitations and keys", async () => {
    const destinationsList = await (
      await call("alert-destinations", "GET")
    ).text();
    expect(destinationsList).toContain("d-b");
    expect(destinationsList).not.toContain("d-a");
    const team = await (await call("team", "GET")).text();
    expect(team).toContain("b3@x.test");
    expect(team).toContain("new-b@x.test");
    expect(team).not.toMatch(/a3@x\.test|new-a@x\.test/);
    const keysList = await (await call("keys", "GET")).text();
    expect(keysList).toContain(keyIds.b);
    expect(keysList).not.toContain(keyIds.a);
  });

  it("ticks none of a's pages and none of a's destinations or people", async () => {
    const before = snapshot();
    for (const [route, method, body, params] of [
      [
        "alert-destinations",
        "POST",
        {
          kind: "webhook",
          target: "https://hooks.b.example/new",
          pageIds: ["p-a"],
        },
        {},
      ],
      [
        "alert-destinations/[destinationId]",
        "PATCH",
        { pageIds: ["p-a"] },
        { destinationId: "d-b" },
      ],
      [
        "pages/[pageId]/alert-settings",
        "PATCH",
        { destinationIds: ["d-a"] },
        { pageId: "p-b" },
      ],
      [
        "pages/[pageId]/alert-settings",
        "PATCH",
        { memberIds: ["a3"] },
        { pageId: "p-b" },
      ],
      ["keys", "POST", { name: "Theirs", pageId: "p-a" }, {}],
    ] as const) {
      const res = await call(route, method, body, params);
      expect(res.status, `${method} ${route}`).toBe(400);
    }
    expect(snapshot()).toBe(before);
    expect(crossTeamLinks()).toEqual([]);
  });

  it("invites into b's team, and makes keys for b's, whatever a's ids say", async () => {
    const { db } = globals.__statossDb!;
    const invited = await call("team/invitations", "POST", {
      email: "fresh@x.test",
      role: "member",
    });
    expect(invited.status).toBe(201);
    expect(
      db
        .select({ team: invitation.organizationId })
        .from(invitation)
        .where(eq(invitation.email, "fresh@x.test"))
        .get(),
    ).toEqual({ team: "b" });
    const made = await call("keys", "POST", { name: "Mine", pageId: "p-b" });
    expect(made.status).toBe(201);
  });

  const asB = async (name: string, args: Record<string, unknown>) => {
    const res = await tool(name, args);
    return res;
  };

  it("the tools list only the key's own, and tick none of a's", async () => {
    const lists = await asB("list_alert_destinations", {});
    expect(lists.text).toContain("d-b");
    expect(lists.text).not.toContain("d-a");
    const team = await asB("get_team", {});
    expect(team.text).toContain("b3@x.test");
    expect(team.text).not.toContain("a3@x.test");
    const keysList = await asB("list_api_keys", {});
    expect(keysList.text).toContain(keyIds.b);
    expect(keysList.text).not.toContain(keyIds.a);
    const before = snapshot();
    for (const [name, args] of [
      [
        "add_alert_destination",
        {
          kind: "webhook",
          target: "https://hooks.b.example/new",
          pageIds: ["p-a"],
        },
      ],
      ["create_api_key", { name: "Theirs", pageId: "p-a" }],
    ] as const) {
      const refused = await asB(name, args);
      expect(refused.error, refused.text).toBe(true);
    }
    expect(snapshot()).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Connecting an app (OAuth), as b.

describe("keeping teams apart: connecting apps", () => {
  it("decideOAuth takes none of a's apps into a grant for b's team", async () => {
    await oauthSetup();
    const refused = await outcome(() =>
      consent.decideOAuth(
        form({
          request: AUTHORIZE_QUERY,
          decision: "allow",
          teamId: "b",
          scope: "read",
          appId: "ap-a",
        }),
      ),
    );
    expect(refused).toMatchObject({ changed: false, ok: false });
    expect(crossTeamLinks()).toEqual([]);
  });

  it("an access token for b's team reaches none of a's pages or apps", async () => {
    await oauthSetup();
    const { db } = globals.__statossDb!;
    const { ACCESS_PREFIX, hashSecret } = await import("@/lib/oauth");
    const token = `${ACCESS_PREFIX}isolation-token`;
    db.insert(oauthToken)
      .values({
        id: "ot-b",
        grantId: "og-b",
        kind: "access",
        tokenHash: hashSecret(token),
        scope: "read",
        createdAt: NOW,
        expiresAt: NOW + 3_600_000,
      })
      .run();
    const as = (path: string, init: RequestInit = {}) =>
      new Request(`https://statoss.test/api/v1/${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
      });
    const page = await import("./api/v1/pages/[pageId]/route");
    for (const [id, status] of [
      ["p-a", 404],
      ["p-b", 200],
    ] as const)
      expect(
        (
          await page.GET(as(`pages/${id}`), {
            params: Promise.resolve({ pageId: id }),
          })
        ).status,
      ).toBe(status);
    const list = await import("./api/v1/apps/route");
    const apps = await (await list.GET(as("apps"))).text();
    expect(apps).toContain("ap-b");
    expect(apps).not.toContain("ap-a");
    const one = await import("./api/v1/mcp/apps/[app]/route");
    for (const [id, status] of [
      ["ap-a", 404],
      ["ap-b", 200],
    ] as const)
      expect(
        (
          await one.POST(
            as(`mcp/apps/${id}`, {
              method: "POST",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
              }),
            }),
            { params: Promise.resolve({ app: id }) },
          )
        ).status,
      ).toBe(status);
  });
});

// ---------------------------------------------------------------------------
// Dashboard routes, signed in to team b.

describe("keeping teams apart: dashboard routes", () => {
  it("serves none of a's checks or monitor export", async () => {
    const checks = await import("./app/[pageId]/checks/route");
    const exported = await import("./app/[pageId]/monitors/export/route");
    for (const [t, status] of [
      ["a", 404],
      ["b", 200],
    ] as const) {
      const page = ids(t).page;
      const detail = await checks.GET(
        new Request(
          `https://statoss.test/app/${page}/checks?monitor=m-${t}&from=${NOW - 3_600_000}&to=${NOW}`,
        ),
        { params: Promise.resolve({ pageId: page }) },
      );
      expect(detail.status === 404).toBe(status === 404);
      const csv = await exported.GET(
        new Request(`https://statoss.test/app/${page}/monitors/export`),
        { params: Promise.resolve({ pageId: page }) },
      );
      expect(csv.status).toBe(status);
    }
  });

  it("serves none of a's log lines, older pages, tail or open line", async () => {
    // Every logs query answers one line of the app it names.
    setClickHouseForTests({
      async query<R>(sql: string, params: Record<string, unknown> = {}) {
        if (sql.includes("AS now")) return [{ now: String(NOW) }] as R[];
        if (!sql.includes("FROM errors.logs")) return [];
        const num = Number(
          params.app ?? (params.apps as number[] | undefined)?.[0] ?? 0,
        );
        return [
          {
            app_num: num,
            lid: "1",
            tsn: `${NOW}000000`,
            om: String(NOW),
            sev: 17,
            stext: "error",
            body: `Boom in ${num}`,
            service: "api",
            environment: "",
            release: "",
            source: "json",
            trace_id: "",
            span_id: "",
            attributes: {},
            ph: "42",
          },
        ] as R[];
      },
      async insert() {},
    });
    const tail = await import("./app/logs/tail/route");
    const more = await import("./app/logs/more/route");
    const line = await import("./app/logs/line/route");
    const lineId = `${NOW}000000-0000000000000001`;
    const at = (path: string) => new Request(`https://statoss.test${path}`);
    for (const [t, status] of [
      ["a", 404],
      ["b", 200],
    ] as const) {
      const app = ids(t).app;
      const scope = `apps=${app}&q=level:error`;
      const tailed = await tail.GET(at(`/app/logs/tail?${scope}`));
      expect(tailed.status).toBe(status);
      const older = await more.GET(
        at(
          `/app/logs/more?${scope}&from=${NOW - 3_600_000}&to=${NOW}&before=${lineId}`,
        ),
      );
      expect(older.status).toBe(status);
      const opened = await line.GET(
        at(`/app/logs/line?app=${app}&id=${lineId}`),
      );
      expect(opened.status).toBe(status);
      if (status === 200) {
        const lines = (await tailed.json()) as { logs: { appId: string }[] };
        expect(lines.logs.map((l) => l.appId)).toEqual([app]);
        const body = (await opened.json()) as { line: { appId: string } };
        expect(body.line.appId).toBe(app);
      }
    }
    // a's app among b's: refused whole, not answered for b's alone.
    const both = await tail.GET(at("/app/logs/tail?apps=ap-a,ap-b"));
    expect(both.status).toBe(404);
  });

  it("finishes no Slack connection started by team a", async () => {
    const { alertsSlackUrl } = await import("@/lib/slack-subscribe");
    const { GET } = await import("./api/slack/callback/route");
    const started = new URL(alertsSlackUrl("a", "p-a", NOW));
    const back = new URL("https://statoss.test/api/slack/callback");
    back.searchParams.set("state", started.searchParams.get("state") ?? "");
    back.searchParams.set("code", "slack-code");
    const before = snapshot();
    const res = await GET(new Request(back));
    expect(res.status).toBe(303);
    expect(snapshot()).toBe(before);
    expect(sent.fetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Dashboard pages render on the server and are not called here; each one
// must at least look its page up within the session's team.

describe("keeping teams apart: dashboard pages", () => {
  it("look up every page within the session's team", () => {
    const GUARD = /ownedPage\(|userPage\(|statusPage\.userId, team\.id/;
    // Draws links from the id in the address and reads nothing.
    const READS_NOTHING = ["[pageId]/(tabs)/settings/layout.tsx"];
    // The alerts pages sit in the on-call group, under the same address.
    const roots = ["app/[pageId]", "app/(on-call)/[pageId]"].map((r) =>
      join(__dirname, r),
    );
    const base = join(__dirname, "app") + "/";
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/^(page|layout|route)\.tsx?$/.test(name)) files.push(path);
      }
    };
    for (const root of roots) walk(root);
    expect(files.length).toBeGreaterThan(10);
    expect(
      files
        .filter(
          (f) =>
            !READS_NOTHING.includes(f.slice(base.length)) &&
            !GUARD.test(readFileSync(f, "utf8")),
        )
        .map((f) => f.slice(base.length)),
    ).toEqual([]);
    // Both folders are walked: the group's pages are not left out.
    expect(files.some((f) => f.includes("(on-call)"))).toBe(true);
  });

  it("look up every project within the session's team", () => {
    const read = (path: string) => readFileSync(join(__dirname, path), "utf8");
    // The frame of a project's screens, and each screen again for itself:
    // a layout is not run on every navigation.
    expect(read("app/projects/[projectId]/layout.tsx")).toContain(
      "teamProject(getDrizzle(), team.id, projectId)",
    );
    for (const page of [
      "app/projects/[projectId]/page.tsx",
      "app/projects/[projectId]/settings/page.tsx",
    ]) {
      const text = read(page);
      expect(text, page).toContain("teamProjects(db, team.id)");
      expect(text, page).toContain("if (!project) notFound();");
    }
    // Monitors, Incidents and Status page are one part, which looks it up.
    for (const tab of ["monitors", "incidents", "status-page"])
      expect(read(`app/projects/[projectId]/${tab}/page.tsx`), tab).toContain(
        "<ProjectPages projectId={projectId}",
      );
    const part = read("../components/app/projects/ProjectPages.tsx");
    expect(part).toContain("teamProjects(db, team.id)");
    expect(part).toContain("if (!project) notFound();");
    // A new page or a new app for a named project: one of the team's, or a 404.
    expect(read("app/new/page.tsx")).toContain(
      "teamProject(db, team.id, wanted)",
    );
    expect(read("app/apps/new/page.tsx")).toContain(
      "teamProjects(db, team.id)",
    );
  });

  it("look up log alert rules through the team's app, and logs settings by the team", () => {
    const read = (path: string) => readFileSync(join(__dirname, path), "utf8");
    for (const page of [
      "app/apps/[appId]/log-alerts/new/page.tsx",
      "app/apps/[appId]/log-alerts/[ruleId]/page.tsx",
    ]) {
      const text = read(page);
      expect(text).toContain("await requireTeam()");
      expect(text).toContain("teamApp(db, team.id, appId)");
    }
    expect(read("app/apps/[appId]/log-alerts/[ruleId]/page.tsx")).toContain(
      "appLogRule(db, a.id, ruleId)",
    );
    const settings = read("app/account/logs/page.tsx");
    expect(settings).toContain("await requireTeam()");
    expect(settings).toContain("logsSettingsOf(db, team.id)");
    expect(settings).toContain("teamApps(db, team.id)");
  });
});
