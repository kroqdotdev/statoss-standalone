import { and, asc, eq, ne } from "drizzle-orm";
import type { Db } from "@/db";
import {
  schedule,
  slackMember,
  slackWorkspace,
  user,
  type Schedule,
  type SlackWorkspace,
} from "@/db/schema";
import { env } from "./env";
import { newId } from "./ids";
import { signSlackState, slackRedirectUri } from "./slack-subscribe";

/**
 * A Slack user group per schedule, kept to whoever is on call, so
 * "@oncall-web" in Slack reaches them. A team connects a workspace once,
 * through StatOSS's Slack app with a bot token that may look people up by
 * email and change user groups; each schedule then names its group's
 * handle. User groups need a paid Slack plan.
 */

/** What the app asks of a workspace for on-call groups. */
export const ONCALL_SCOPES = [
  "usergroups:read",
  "usergroups:write",
  "users:read",
  "users:read.email",
];

/** A person's Slack id is looked up again after this, or a day when not found. */
const FOUND_MS = 7 * 24 * 60 * 60_000;
const MISSING_MS = 24 * 60 * 60_000;

export const HANDLE_MAX = 21;

/** Slack's consent screen for connecting a workspace for on-call groups. */
export function oncallSlackUrl(
  teamId: string,
  scheduleId: string | null,
  now: number,
): string {
  const url = new URL(`${env.slackApiUrl}/oauth/v2/authorize`);
  url.searchParams.set("client_id", env.slack?.clientId ?? "");
  url.searchParams.set("scope", ONCALL_SCOPES.join(","));
  url.searchParams.set("redirect_uri", slackRedirectUri());
  url.searchParams.set(
    "state",
    signSlackState({ purpose: "oncall", userId: teamId, scheduleId }, now),
  );
  return url.toString();
}

interface SlackAnswer {
  ok?: boolean;
  error?: string;
  [k: string]: unknown;
}

/** One call to Slack's Web API with a bot token, as a form. */
export async function slackApi(
  fetchFn: typeof fetch,
  token: string,
  method: string,
  params: Record<string, string>,
): Promise<SlackAnswer> {
  const res = await fetchFn(`${env.slackApiUrl}/api/${method}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => null)) as SlackAnswer | null;
  return body ?? { ok: false, error: `http_${res.status}` };
}

/** Trades the code from Slack for the workspace's bot token. Null when Slack says no. */
export async function exchangeOncallCode(
  code: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ slackTeamId: string; name: string; botToken: string } | null> {
  const slack = env.slack;
  if (!slack) return null;
  const res = await fetchFn(`${env.slackApiUrl}/api/oauth.v2.access`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: slack.clientId,
      client_secret: slack.clientSecret,
      code,
      redirect_uri: slackRedirectUri(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    access_token?: string;
    token_type?: string;
    team?: { id?: string; name?: string };
  } | null;
  if (
    !body?.ok ||
    body.token_type !== "bot" ||
    !body.access_token ||
    !body.team?.id
  ) {
    console.error(`[slack] on-call code refused: ${body?.error ?? res.status}`);
    return null;
  }
  return {
    slackTeamId: body.team.id,
    name: (body.team.name ?? body.team.id).slice(0, 120),
    botToken: body.access_token,
  };
}

/** Keeps a connected workspace, or its new token when it was connected before. */
export function saveWorkspace(
  db: Db,
  teamId: string,
  ws: { slackTeamId: string; name: string; botToken: string },
  now: number,
): SlackWorkspace {
  db.insert(slackWorkspace)
    .values({ id: newId(), teamId, ...ws, createdAt: now })
    .onConflictDoUpdate({
      target: [slackWorkspace.teamId, slackWorkspace.slackTeamId],
      set: { name: ws.name, botToken: ws.botToken },
    })
    .run();
  return db
    .select()
    .from(slackWorkspace)
    .where(
      and(
        eq(slackWorkspace.teamId, teamId),
        eq(slackWorkspace.slackTeamId, ws.slackTeamId),
      ),
    )
    .get()!;
}

export function teamWorkspaces(db: Db, teamId: string): SlackWorkspace[] {
  return db
    .select()
    .from(slackWorkspace)
    .where(eq(slackWorkspace.teamId, teamId))
    .orderBy(asc(slackWorkspace.createdAt))
    .all();
}

export function teamWorkspace(
  db: Db,
  teamId: string,
  id: string,
): SlackWorkspace | undefined {
  return db
    .select()
    .from(slackWorkspace)
    .where(and(eq(slackWorkspace.id, id), eq(slackWorkspace.teamId, teamId)))
    .get();
}

const NO_GROUP = {
  slackWorkspaceId: null,
  slackGroupId: null,
  slackGroupHandle: null,
  slackGroupMembers: null,
  slackGroupError: null,
  slackGroupSyncedAt: null,
} as const;

/** Forgets a workspace; its schedules stop keeping their groups. */
export function removeWorkspace(db: Db, ws: SlackWorkspace): void {
  db.transaction((tx) => {
    tx.update(schedule)
      .set(NO_GROUP)
      .where(
        and(
          eq(schedule.teamId, ws.teamId),
          eq(schedule.slackWorkspaceId, ws.id),
        ),
      )
      .run();
    tx.delete(slackWorkspace).where(eq(slackWorkspace.id, ws.id)).run();
  });
}

/** What Slack's refusals mean to an owner. */
export function slackProblem(error: string | undefined): string {
  switch (error) {
    case "paid_teams_only":
    case "plan_upgrade_required":
      return "User groups need a paid Slack plan.";
    case "permission_denied":
    case "no_permission":
    case "missing_scope":
      return "This Slack workspace lets only some people change user groups. Ask a Slack admin to allow apps to, or connect the workspace again.";
    case "invalid_auth":
    case "account_inactive":
    case "token_revoked":
    case "not_authed":
      return "StatOSS was removed from this Slack workspace. Connect it again.";
    case "name_already_exists":
      return "Slack has a group with that name already. Pick another handle.";
    case "handle_already_exists":
      return "Someone in this Slack workspace has that handle. Pick another.";
    default:
      return `Slack said ${error ?? "no"}.`;
  }
}

/** "oncall-web": a handle as Slack takes it, or null when it cannot be one. */
export function readHandle(given: string): string | null {
  const handle = given.trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9][a-z0-9._-]*$/.test(handle) && handle.length <= HANDLE_MAX
    ? handle
    : null;
}

interface SlackGroup {
  id?: string;
  handle?: string;
  description?: string;
  date_delete?: number;
}

/** What StatOSS writes in the description of a group it makes. */
const OURS = "kept by StatOSS.";

/**
 * Gives a schedule a Slack user group: a group StatOSS made with that
 * handle (turned back on when it was turned off), or a new one. A group
 * someone else made is refused, since keeping it would replace its
 * members, and so is one another schedule keeps. Says what went wrong,
 * or null.
 */
export async function linkGroup(
  db: Db,
  s: Schedule,
  ws: SlackWorkspace,
  given: string,
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  const handle = readHandle(given);
  if (!handle)
    return `A handle is up to ${HANDLE_MAX} lowercase letters, digits, dots, dashes and underscores.`;
  const list = await slackApi(fetchFn, ws.botToken, "usergroups.list", {
    include_disabled: "true",
  });
  if (!list.ok) return slackProblem(list.error);
  const groups = (list.usergroups as SlackGroup[] | undefined) ?? [];
  let group = groups.find((g) => g.handle === handle);
  if (group && !group.description?.endsWith(OURS))
    return `Slack has a group @${handle} already. Pick a new handle.`;
  const kept = db
    .select({ name: schedule.name })
    .from(schedule)
    .where(
      and(
        eq(schedule.teamId, s.teamId),
        eq(schedule.slackWorkspaceId, ws.id),
        eq(schedule.slackGroupHandle, handle),
        ne(schedule.id, s.id),
      ),
    )
    .get();
  if (kept)
    return `${kept.name} keeps @${handle} already. Pick another handle.`;
  if (group?.id && group.date_delete) {
    const on = await slackApi(fetchFn, ws.botToken, "usergroups.enable", {
      usergroup: group.id,
    });
    if (!on.ok) return slackProblem(on.error);
  }
  if (!group) {
    const made = await slackApi(fetchFn, ws.botToken, "usergroups.create", {
      name: `${s.name} on call`.slice(0, 80),
      handle,
      description: `Whoever is on call for ${s.name}, ${OURS}`,
    });
    if (!made.ok) return slackProblem(made.error);
    group = made.usergroup as SlackGroup | undefined;
  }
  if (!group?.id) return slackProblem(undefined);
  db.update(schedule)
    .set({
      ...NO_GROUP,
      slackWorkspaceId: ws.id,
      slackGroupId: group.id,
      slackGroupHandle: handle,
    })
    .where(eq(schedule.id, s.id))
    .run();
  return null;
}

/** Stops keeping a schedule's group; the group stays in Slack as it was. */
export function unlinkGroup(db: Db, s: Schedule): void {
  db.update(schedule).set(NO_GROUP).where(eq(schedule.id, s.id)).run();
}

/** A person's Slack id in a workspace, by their email, looked up at most daily. */
export async function slackIdOf(
  db: Db,
  ws: SlackWorkspace,
  userId: string,
  now: number,
  fetchFn: typeof fetch,
): Promise<string | null> {
  const known = db
    .select()
    .from(slackMember)
    .where(
      and(eq(slackMember.workspaceId, ws.id), eq(slackMember.userId, userId)),
    )
    .get();
  if (
    known &&
    now - known.checkedAt < (known.slackUserId ? FOUND_MS : MISSING_MS)
  )
    return known.slackUserId;
  const email = db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, userId))
    .get()?.email;
  if (!email) return null;
  const answer = await slackApi(fetchFn, ws.botToken, "users.lookupByEmail", {
    email,
  });
  // Anything but "not found" leaves what was known.
  if (!answer.ok && answer.error !== "users_not_found")
    throw new Error(slackProblem(answer.error));
  const id = answer.ok
    ? ((answer.user as { id?: string } | undefined)?.id ?? null)
    : null;
  db.insert(slackMember)
    .values({ workspaceId: ws.id, userId, slackUserId: id, checkedAt: now })
    .onConflictDoUpdate({
      target: [slackMember.workspaceId, slackMember.userId],
      set: { slackUserId: id, checkedAt: now },
    })
    .run();
  return id;
}

/** How often a group in step is put again, in case someone changed it in Slack. */
const RESYNC_MS = 6 * 60 * 60_000;
/** How long after a failure the next try waits. */
const RETRY_MS = 15 * 60_000;

/**
 * Puts whoever is on call in a schedule's group, when it changed, the
 * last try failed a while ago, or it has not been put for hours. Nobody
 * on call leaves the group as it is: Slack keeps at least one member.
 */
export async function syncGroup(
  db: Db,
  s: Schedule,
  who: string | null,
  now: number,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  if (!s.slackWorkspaceId || !s.slackGroupId || !who) return;
  const ws = teamWorkspace(db, s.teamId, s.slackWorkspaceId);
  if (!ws) return;
  const since = now - (s.slackGroupSyncedAt ?? 0);
  if (s.slackGroupError !== null && since < RETRY_MS) return;
  const record = (set: Partial<typeof schedule.$inferInsert>) =>
    db
      .update(schedule)
      .set({ slackGroupSyncedAt: now, ...set })
      .where(eq(schedule.id, s.id))
      .run();
  let slackId: string | null;
  try {
    slackId = await slackIdOf(db, ws, who, now, fetchFn);
  } catch (err) {
    return void record({
      slackGroupError: err instanceof Error ? err.message : String(err),
    });
  }
  if (!slackId) {
    const email = db
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, who))
      .get()?.email;
    return void record({
      slackGroupError: `Nobody in ${ws.name} has the address ${email ?? "of the person on call"}.`,
    });
  }
  if (
    s.slackGroupMembers === slackId &&
    s.slackGroupError === null &&
    since < RESYNC_MS
  )
    return;
  const answer = await slackApi(
    fetchFn,
    ws.botToken,
    "usergroups.users.update",
    {
      usergroup: s.slackGroupId,
      users: slackId,
    },
  ).catch((err: unknown) => ({
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  }));
  record(
    answer.ok
      ? { slackGroupMembers: slackId, slackGroupError: null }
      : { slackGroupError: slackProblem(answer.error) },
  );
}
