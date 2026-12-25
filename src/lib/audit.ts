import { and, desc, eq, getTableColumns, lt, or, sql } from "drizzle-orm";
import { headers } from "next/headers";
import type { Db } from "@/db";
import { getDrizzle } from "@/db";
import { auditEvent, member } from "@/db/schema";
import type { Caller } from "./api";
import { newId } from "./ids";
import { setting } from "./settings";
import { edgeClientAddress } from "./trusted-proxies";

/*
 * A team's audit log: sign-ins, people and roles, API keys, pages,
 * monitors, incidents, alert destinations, subscribers and single sign-on,
 * each with who, when and from which address; kept for the recordDays setting. Read by the
 * owner and admins under Settings, Audit log, where it downloads as CSV.
 */

/** Every action the log records, and how the log page says it. */
export const AUDIT_ACTIONS = {
  "signed-in": "Signed in",
  "two-factor.on": "Turned on two-factor sign-in",
  "two-factor.off": "Turned off two-factor sign-in",
  "password.changed": "Changed their password",
  "person.invited": "Invited",
  "invitation.cancelled": "Cancelled the invitation to",
  "person.joined": "Joined the team",
  "person.removed": "Removed",
  "person.left": "Left the team",
  "role.changed": "Changed the role of",
  "team.renamed": "Renamed the team",
  "team.two-factor": "Changed the team's two-factor requirement",
  "api-key.created": "Made the API key",
  "api-key.revoked": "Revoked the API key",
  "oauth.granted": "Connected the app",
  "oauth.revoked": "Disconnected the app",
  "project.created": "Made the project",
  "project.changed": "Changed the project",
  "project.removed": "Removed the project",
  "page.created": "Made the page",
  "page.changed": "Changed the page",
  "page.deleted": "Deleted the page",
  "monitor.created": "Added the monitor",
  "monitor.changed": "Changed the monitor",
  "monitor.deleted": "Removed the monitor",
  "monitor.archived": "Archived the monitor",
  "monitor.restored": "Restored the monitor",
  "monitors.reordered": "Reordered the monitors on",
  "component.state": "Set the state of",
  "import.applied": "Imported monitors into",
  "deploy.marked": "Marked the deploy",
  "deploy.removed": "Removed the deploy marker",
  "incident.opened": "Opened the incident",
  "incident.updated": "Posted an update to",
  "incident.edited": "Edited the incident",
  "incident.deleted": "Deleted the incident",
  "incident.published": "Published the internal incident",
  "incident.alert-added": "Added an alert to the incident",
  "incident.issue-added": "Added an issue to the incident",
  "postmortem.saved": "Saved the post-mortem of",
  "maintenance.scheduled": "Scheduled the maintenance",
  "maintenance.ended": "Ended the maintenance",
  "maintenance.stopped": "Stopped repeating the maintenance",
  "template.saved": "Saved the template",
  "template.removed": "Removed the template",
  "destination.added": "Added the alert destination",
  "destination.changed": "Changed the alert destination",
  "destination.removed": "Removed the alert destination",
  "source.created": "Added the alert source",
  "source.changed": "Changed the alert source",
  "source.key": "Gave a new key to the alert source",
  "source.removed": "Removed the alert source",
  "alert.acknowledged": "Acknowledged the alert",
  "alert.unacknowledged": "Took back the acknowledgement of the alert",
  "alert.resolved": "Resolved the alert",
  "alert.snoozed": "Snoozed the alert",
  "app.created": "Added the app",
  "app.changed": "Changed the app",
  "app.removed": "Removed the app",
  "app.key": "Added a key to the app",
  "app.key-revoked": "Revoked a key of the app",
  "app.key-protection":
    "Changed the allowed websites or rate of a key of the app",
  "issues.merged": "Merged issues",
  "rule.created": "Added the issue alert rule",
  "rule.changed": "Changed the issue alert rule",
  "rule.removed": "Removed the issue alert rule",
  "log-rule.created": "Added the log alert rule",
  "log-rule.changed": "Changed the log alert rule",
  "log-rule.removed": "Removed the log alert rule",
  "logs.changed": "Changed the daily cap or retention of logs",
  "logs.addon": "Switched the logs add-on",
  "schema.changed": "Changed the levels, categories or fields of the app",
  "schema.undone":
    "Undid a change to the levels, categories or fields of the app",
  "dashboard.created": "Made the dashboard",
  "dashboard.changed": "Changed the dashboard",
  "dashboard.removed": "Removed the dashboard",
  "cover.requested": "Asked for cover on the on-call schedule",
  "cover.taken": "Took a shift on the on-call schedule",
  "cover.cancelled": "Withdrew a request for cover on the on-call schedule",
  "slack.connected": "Connected a Slack workspace for on-call",
  "slack.removed": "Removed a Slack workspace from on-call",
  "server.changed": "Changed the server setting",
  "schedule.created": "Added the on-call schedule",
  "schedule.changed": "Changed the on-call schedule",
  "schedule.removed": "Removed the on-call schedule",
  "override.added": "Added an override to the on-call schedule",
  "override.removed": "Removed an override from the on-call schedule",
  "policy.created": "Added the escalation policy",
  "policy.changed": "Changed the escalation policy",
  "policy.removed": "Removed the escalation policy",
  "paging.changed": "Changed who is paged for",
  "oncall.imported": "Imported on-call from",
  "viewer.added": "Added the viewer",
  "viewer.removed": "Removed the viewer",
  "viewers.signed-out": "Signed every viewer out of",
  "subscriber.added": "Added the subscriber",
  "subscriber.removed": "Removed the subscriber",
  "webhook.added": "Added the webhook subscriber",
  "channel.added": "Added the channel subscriber",
  "subscribers.imported": "Imported subscribers to",
  "subscribers.exported": "Downloaded the subscribers of",
  "sso.saved": "Saved the single sign-on setup for",
  "sso.domain": "Proved the domain",
  "sso.on": "Turned on single sign-on for",
  "sso.required": "Changed whether single sign-on is required for",
  "sso.metadata": "Gave new SAML metadata for",
  "sso.removed": "Removed single sign-on for",
  "sso.link": "Made a single sign-on setup link for",
  "sso.link-withdrawn": "Withdrew the single sign-on setup link",
} as const;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

export interface AuditActor {
  id: string | null;
  label: string;
  address: string | null;
}

export interface AuditTarget {
  type: string;
  id?: string | null;
  label?: string | null;
}

/** Writes one event. */
export function recordAudit(
  db: Db,
  teamId: string,
  actor: AuditActor,
  action: AuditAction,
  target?: AuditTarget,
  detail?: string,
  now = Date.now(),
): void {
  // What was done is done; a write that fails (a locked database) must
  // not turn it into an error for the person who did it.
  try {
    insertEvent(db, teamId, actor, action, target, detail, now);
  } catch (err) {
    console.error("[audit] event not written", action, err);
  }
}

function insertEvent(
  db: Db,
  teamId: string,
  actor: AuditActor,
  action: AuditAction,
  target: AuditTarget | undefined,
  detail: string | undefined,
  now: number,
): void {
  db.insert(auditEvent)
    .values({
      id: newId(),
      teamId,
      at: new Date(now),
      actorId: actor.id,
      actor: actor.label.slice(0, 200),
      address: actor.address,
      action,
      targetType: target?.type ?? null,
      targetId: target?.id ?? null,
      targetLabel: target?.label?.slice(0, 200) ?? null,
      detail: detail?.slice(0, 200) ?? null,
    })
    .run();
}

/** The address a request came from, or null when there is none to say. */
export function addressOf(from: Headers): string | null {
  return edgeClientAddress(from);
}

/** The person behind a dashboard action, from the request being served. */
export async function sessionActor(user: {
  id: string;
  email: string;
}): Promise<AuditActor> {
  return { id: user.id, label: user.email, address: await requestAddress() };
}

/**
 * The address of the request being served; none outside one, where the
 * action is still recorded rather than failing after its work is done.
 */
async function requestAddress(): Promise<string | null> {
  try {
    return addressOf(await headers());
  } catch {
    return null;
  }
}

/**
 * Records a dashboard action by the signed-in person in the team they
 * work in.
 */
export async function audit(
  teamId: string,
  user: { id: string; email: string },
  action: AuditAction,
  target?: AuditTarget,
  detail?: string,
): Promise<void> {
  recordAudit(
    getDrizzle(),
    teamId,
    await sessionActor(user),
    action,
    target,
    detail,
    Date.now(),
  );
}

/**
 * Logs what went with someone who left or was removed: the invitations
 * they sent and the API keys they made.
 */
export async function auditForgotten(
  teamId: string,
  by: { id: string; email: string },
  who: string,
  gone: {
    invitations: string[];
    keys: Array<{ id: string; name: string; prefix: string }>;
  },
): Promise<void> {
  for (const email of gone.invitations)
    await audit(
      teamId,
      by,
      "invitation.cancelled",
      { type: "person", label: email },
      `sent by ${who}`,
    );
  for (const key of gone.keys)
    await audit(
      teamId,
      by,
      "api-key.revoked",
      { type: "api-key", id: key.id, label: `${key.name} (${key.prefix}...)` },
      `made by ${who}`,
    );
}

/** Who did something through the API: the key, or the person through an OAuth client. */
export function callerActor(caller: Caller): {
  id: string | null;
  label: string;
} {
  if (caller.oauth)
    return {
      id: caller.oauth.personId,
      label: `${caller.oauth.personEmail} via ${caller.oauth.clientName}`,
    };
  return {
    id: caller.key.createdBy ?? null,
    label: `API key ${caller.key.name} (${caller.key.prefix}...)`,
  };
}

/**
 * Who changed an alert through the API, as alerts show it: a key as they
 * have always named it, a person through an OAuth client as the audit log
 * does.
 */
export function alertActor(caller: Caller): {
  by: string;
  userId: string | null;
} {
  const who = callerActor(caller);
  return {
    by: caller.oauth ? who.label : `API key ${caller.key.name}`,
    userId: who.id,
  };
}

/** Records something an API key did, as the key; an OAuth client's, as its person. */
export function auditKey(
  caller: Caller,
  request: Request | null,
  action: AuditAction,
  target?: AuditTarget,
  detail?: string,
): void {
  recordAudit(
    getDrizzle(),
    caller.userId,
    {
      ...callerActor(caller),
      address: request ? addressOf(request.headers) : null,
    },
    action,
    target,
    detail,
  );
}

/**
 * Something a person did for themselves (a sign-in, two-factor on or off),
 * in every team they are on that keeps the log.
 */
export function auditPerson(
  db: Db,
  person: { id: string; email: string },
  action: AuditAction,
  address: string | null,
  detail?: string,
  now = Date.now(),
): void {
  const teams = db
    .select({ teamId: member.organizationId })
    .from(member)
    .where(eq(member.userId, person.id))
    .all();
  for (const { teamId } of teams)
    recordAudit(
      db,
      teamId,
      { id: person.id, label: person.email, address },
      action,
      undefined,
      detail,
      now,
    );
}

const DAY_MS = 24 * 60 * 60_000;

/** Drops events older than the server keeps them. */
export function pruneAudit(db: Db, now: number): number {
  return db
    .delete(auditEvent)
    .where(lt(auditEvent.at, new Date(now - setting("recordDays") * DAY_MS)))
    .run().changes;
}

/** An event, with its place in the order it was written. */
export type AuditRow = typeof auditEvent.$inferSelect & { seq: number };

/** SQLite's row number: events written in the same millisecond keep their order. */
const SEQ = sql<number>`rowid`;

/**
 * A page of the team's events, newest first, from after the event `after`
 * (a cursor from auditCursor) if given, or with no limit the whole log.
 */
export function auditEvents(
  db: Db,
  teamId: string,
  options: { after?: string; limit?: number | null } = {},
): AuditRow[] {
  const [at, seq] = (options.after ?? "").split(".").map(Number);
  const query = db
    .select({ ...getTableColumns(auditEvent), seq: SEQ })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.teamId, teamId),
        Number.isFinite(at) && Number.isFinite(seq)
          ? or(
              lt(auditEvent.at, new Date(at)),
              and(eq(auditEvent.at, new Date(at)), lt(SEQ, seq)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(auditEvent.at), desc(SEQ));
  return options.limit === null
    ? query.all()
    : query.limit(options.limit ?? 100).all();
}

/** Where the next page starts: after this row. */
export function auditCursor(row: AuditRow): string {
  return `${row.at.getTime()}.${row.seq}`;
}

/** How the log says an event: the action, then what it was done to. */
export function describeAudit(
  row: Pick<AuditRow, "action" | "targetLabel" | "detail">,
): string {
  const said =
    AUDIT_ACTIONS[row.action as AuditAction] ?? row.action.replace(/\./g, " ");
  const what = row.targetLabel ? ` ${row.targetLabel}` : "";
  const more = row.detail ? ` (${row.detail})` : "";
  return `${said}${what}${more}`;
}

/**
 * A CSV cell. A value a spreadsheet would read as a formula (a page named
 * "=HYPERLINK(...)", say) gets a leading quote so it stays text.
 */
function csvCell(value: string | null): string {
  if (value === null) return "";
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const CSV_COLUMNS = [
  "time",
  "actor",
  "actor_id",
  "address",
  "action",
  "description",
  "target_type",
  "target_id",
  "target",
  "detail",
];

/** Events as CSV, times in UTC. */
export function auditCsv(rows: AuditRow[]): string {
  const lines = [
    CSV_COLUMNS.join(","),
    ...rows.map((r) =>
      [
        r.at.toISOString(),
        r.actor,
        r.actorId,
        r.address,
        r.action,
        describeAudit(r),
        r.targetType,
        r.targetId,
        r.targetLabel,
        r.detail,
      ]
        .map(csvCell)
        .join(","),
    ),
  ];
  return lines.join("\r\n") + "\r\n";
}
