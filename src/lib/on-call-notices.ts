import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alertDestination,
  user,
  type CoverRequest,
  type Schedule,
} from "@/db/schema";
import { postSlackText } from "./alerts";
import { renderEmail } from "./emails/layout";
import { env } from "./env";
import { formatUtcWhen, formatWindow } from "./format";
import { alertsFrom, sendMail, type SendMail } from "./mail";
import {
  inTeam,
  scheduleLayers,
  scheduleShifts,
  teamMemberIds,
} from "./schedules";
import { escapeSlack } from "./slack-subscribe";

/**
 * What on-call tells people outside of alerts: a cover request to the
 * schedule's people and its Slack channel, who took it, and handoffs in
 * the channel. Each send fails on its own and is logged.
 */

export interface NoticeDeps {
  mail: SendMail;
  fetch: typeof fetch;
}

const liveDeps: NoticeDeps = { mail: sendMail, fetch };

function appBase(): string {
  return env.appUrl.replace(/\/$/, "");
}

export function scheduleUrl(scheduleId: string): string {
  return `${appBase()}/app/on-call/schedules/${scheduleId}`;
}

/** The incoming webhook of the Slack channel a schedule tells, if it has one. */
export function scheduleSlack(db: Db, s: Schedule): string | null {
  if (!s.slackDestinationId) return null;
  return (
    db
      .select({ url: alertDestination.target })
      .from(alertDestination)
      .where(
        and(
          eq(alertDestination.id, s.slackDestinationId),
          eq(alertDestination.userId, s.teamId),
          eq(alertDestination.kind, "slack"),
          isNotNull(alertDestination.confirmedAt),
        ),
      )
      .get()?.url ?? null
  );
}

function people(
  db: Db,
  ids: string[],
): Map<string, { name: string; email: string }> {
  if (ids.length === 0) return new Map();
  return new Map(
    db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(inArray(user.id, ids))
      .all()
      .map((u) => [u.id, { name: u.name || u.email, email: u.email }]),
  );
}

/** "today, 18:00 to 23:00 (Europe/Copenhagen)": on the schedule's clock. */
function stretch(s: Schedule, start: number, end: number, now: number): string {
  return `${formatWindow(start, end, now, s.timeZone)} (${s.timeZone})`;
}

async function slack(
  db: Db,
  s: Schedule,
  text: string,
  deps: NoticeDeps,
): Promise<void> {
  const url = scheduleSlack(db, s);
  if (!url) return;
  await postSlackText(deps.fetch, url, text).catch((err: unknown) =>
    console.error("[on-call] slack notice failed", s.id, err),
  );
}

async function mail(
  to: string,
  subject: string,
  paragraphs: string[],
  action: { label: string; url: string },
  deps: NoticeDeps,
): Promise<void> {
  await deps
    .mail({
      from: alertsFrom(),
      to,
      subject,
      ...renderEmail({ heading: subject, paragraphs, action }),
    })
    .catch((err: unknown) =>
      console.error("[on-call] notice mail failed", err),
    );
}

/**
 * Who hears of a cover request: the people in the schedule's rotations,
 * or the whole team when it has none, but not the one asking.
 */
function coverAudience(db: Db, s: Schedule, requesterId: string): string[] {
  const rotation = [
    ...new Set(scheduleLayers(db, s.id).flatMap((l) => l.members)),
  ];
  const ids =
    rotation.length > 0
      ? inTeam(db, s.teamId, rotation)
      : teamMemberIds(db, s.teamId);
  return [...ids].filter((id) => id !== requesterId);
}

/** Asks the schedule's people, and its channel, to take a stretch. */
export async function tellCoverAsked(
  db: Db,
  s: Schedule,
  r: CoverRequest,
  now: number,
  deps: NoticeDeps = liveDeps,
): Promise<void> {
  const audience = coverAudience(db, s, r.requesterId);
  const who = people(db, [r.requesterId, ...audience]);
  const asker = who.get(r.requesterId)?.name ?? "Someone";
  const subject = `${asker} asks for cover on ${s.name}`;
  const when = `${stretch(s, r.startsAt, r.endsAt, now)}.`;
  const lines = [when, ...(r.note ? [r.note] : [])];
  const url = `${scheduleUrl(s.id)}#cover`;
  await Promise.all(
    audience.map((id) => {
      const p = who.get(id);
      return p
        ? mail(p.email, subject, lines, { label: "Take the shift", url }, deps)
        : Promise.resolve();
    }),
  );
  await slack(
    db,
    s,
    [
      `*${escapeSlack(subject)}*`,
      ...lines.map(escapeSlack),
      `<${url}|Take the shift>`,
    ].join("\n"),
    deps,
  );
}

/** Tells the person who asked, and the channel, who took their stretch. */
export async function tellCoverTaken(
  db: Db,
  s: Schedule,
  r: CoverRequest,
  now: number,
  deps: NoticeDeps = liveDeps,
): Promise<void> {
  if (!r.takenBy) return;
  const who = people(db, [r.requesterId, r.takenBy]);
  const taker = who.get(r.takenBy)?.name ?? "Someone";
  const asker = who.get(r.requesterId);
  const when = `${stretch(s, Math.max(r.startsAt, r.takenAt ?? now), r.endsAt, now)}.`;
  if (asker)
    await mail(
      asker.email,
      `${taker} takes your shift on ${s.name}`,
      [when],
      { label: "Open the schedule", url: scheduleUrl(s.id) },
      deps,
    );
  await slack(
    db,
    s,
    escapeSlack(
      `${taker} takes ${asker?.name ?? "someone"}'s shift on ${s.name}: ${when}`,
    ),
    deps,
  );
}

/** Says in the schedule's channel who is on call now, and until when. */
export async function tellHandoff(
  db: Db,
  s: Schedule,
  to: string | null,
  now: number,
  deps: NoticeDeps = liveDeps,
): Promise<void> {
  if (!scheduleSlack(db, s)) return;
  if (!to) {
    await slack(
      db,
      s,
      escapeSlack(`Nobody is on call for ${s.name} now.`),
      deps,
    );
    return;
  }
  const name = people(db, [to]).get(to)?.name ?? "Someone";
  const shift = scheduleShifts(db, s, now, now + 31 * 24 * 60 * 60_000).find(
    (x) => x.start <= now && now < x.end && x.userId === to,
  );
  const until = shift
    ? `, until ${formatUtcWhen(shift.end, now, s.timeZone)} (${s.timeZone})`
    : "";
  await slack(
    db,
    s,
    escapeSlack(`${name} is on call for ${s.name} now${until}.`),
    deps,
  );
}
