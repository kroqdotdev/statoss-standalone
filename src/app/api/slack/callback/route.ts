import { onCallOn } from "@/lib/on-call";
import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import {
  addDestination,
  destinationCount,
  destinationName,
  findDestination,
  fullPages,
  MAX_DESTINATIONS,
  tickDestination,
} from "@/lib/alert-destinations";
import { audit } from "@/lib/audit";
import { env } from "@/lib/env";
import { OAUTH_TRIPS, pageHref } from "@/lib/page-routes";
import { rateLimited } from "@/lib/api";
import { visitorKey } from "@/lib/trusted-proxies";
import { pageUrl } from "@/lib/pages";
import {
  addSlackSubscriber,
  exchangeSlackCode,
  readSlackState,
  slackWelcomePayload,
} from "@/lib/slack-subscribe";
import { getSession, sessionTeam } from "@/lib/session";
import { teamSchedule } from "@/lib/schedules";
import { exchangeOncallCode, saveWorkspace } from "@/lib/slack-groups";
import { canManage } from "@/lib/teams";
import { subscriberByUrl, subscriberLinks } from "@/lib/subscribers";

export const dynamic = "force-dynamic";

/**
 * An owner back from "Connect Slack": the channel joins the account's
 * alert destinations, ticked on the page it was connected from. Only the
 * owner who started it, still signed in, can finish it.
 */
async function connectAlerts(
  state: { userId: string; pageId: string | null },
  code: string | null,
  now: number,
): Promise<Response> {
  const app = env.appUrl.replace(/\/$/, "");
  const session = await getSession();
  // The state names the team that asked; the session must still be in it.
  if (!session || sessionTeam(session).id !== state.userId)
    return Response.redirect(`${app}/app`, 303);
  const db = getDrizzle();
  const page = state.pageId
    ? db
        .select({ id: statusPage.id })
        .from(statusPage)
        .where(
          and(
            eq(statusPage.id, state.pageId),
            eq(statusPage.userId, state.userId),
          ),
        )
        .get()
    : undefined;
  const path = page ? `/app/${page.id}/settings/alerts` : "/app/account/alerts";
  const back = (notice: string | null) =>
    Response.redirect(
      `${app}${path}${notice === null ? "" : `?slack=${notice}`}`,
      303,
    );
  // The owner pressed Cancel on Slack's screen.
  if (!code) return back(null);
  const install = await exchangeSlackCode(code).catch((err: unknown) => {
    console.error("[slack] exchange failed", err);
    return null;
  });
  if (!install) return back("failed");
  const input = {
    kind: "slack" as const,
    target: install.webhookUrl,
    label: install.label,
    externalId: install.channelKey,
  };
  if (
    !findDestination(db, state.userId, input) &&
    destinationCount(db, state.userId) >= MAX_DESTINATIONS
  )
    return back("full");
  if (page && fullPages(db, [page.id]).length > 0) return back("page-full");
  const { row, created } = addDestination(db, state.userId, input, now);
  if (page) tickDestination(db, page.id, row.id);
  if (created)
    await audit(state.userId, session.user, "destination.added", {
      type: "destination",
      id: row.id,
      label: destinationName(row),
    });
  revalidatePath(path);
  return back("connected");
}

/**
 * An owner back from connecting a workspace for on-call groups: its bot
 * token is kept for the team, and they go back to the schedule they came
 * from, or the list.
 */
async function connectOnCall(
  state: { userId: string; scheduleId: string | null },
  code: string | null,
  now: number,
): Promise<Response> {
  const app = env.appUrl.replace(/\/$/, "");
  const session = await getSession();
  if (!session || sessionTeam(session).id !== state.userId)
    return Response.redirect(`${app}/app`, 303);
  const team = sessionTeam(session);
  const db = getDrizzle();
  const s = state.scheduleId
    ? teamSchedule(db, state.userId, state.scheduleId)
    : undefined;
  const path = s ? `/app/on-call/schedules/${s.id}` : "/app/on-call/schedules";
  const back = (notice: string | null) =>
    Response.redirect(
      `${app}${path}${notice === null ? "" : `?slack=${notice}`}#slack`,
      303,
    );
  if (!code) return back(null);
  if (!canManage(team) || !onCallOn()) return back("failed");
  const install = await exchangeOncallCode(code).catch((err: unknown) => {
    console.error("[slack] on-call exchange failed", err);
    return null;
  });
  if (!install) return back("failed");
  const ws = saveWorkspace(db, state.userId, install, now);
  await audit(state.userId, session.user, "slack.connected", {
    type: "slack-workspace",
    id: ws.id,
    label: ws.name,
  });
  revalidatePath("/app/on-call", "layout");
  return back("connected");
}

/**
 * Where Slack sends people back. After a visitor's "Add to Slack", the
 * state names the page and what they ticked; the code becomes the
 * channel's webhook, which is recorded as a subscriber, and the visitor
 * goes back to the page with a notice. After an owner's "Connect Slack",
 * the channel becomes an alert destination.
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const now = Date.now();
  // Each way back trades a code under our app's name: not in a loop.
  if (rateLimited(`oauth-back:${visitorKey(request)}`, now, 1, OAUTH_TRIPS))
    return new Response("Too many tries. Wait a few minutes.", { status: 429 });
  const state = readSlackState(params.get("state") ?? "", now);
  if (!state) return Response.redirect(env.appUrl, 303);
  if (state.purpose === "alerts")
    return connectAlerts(state, params.get("code"), now);
  if (state.purpose === "oncall")
    return connectOnCall(state, params.get("code"), now);
  const db = getDrizzle();
  const page = db
    .select()
    .from(statusPage)
    .where(eq(statusPage.id, state.pageId))
    .get();
  if (!page) return Response.redirect(env.appUrl, 303);
  const url = pageUrl(page);
  const back = (notice: string | null) =>
    Response.redirect(
      notice === null
        ? pageHref(url)
        : `${pageHref(url, `subscribe=${notice}`)}#updates`,
      303,
    );
  // The visitor pressed Cancel on Slack's screen.
  const code = params.get("code");
  if (!code) return back(null);
  const install = await exchangeSlackCode(code).catch((err: unknown) => {
    console.error("[slack] exchange failed", err);
    return null;
  });
  if (!install) return back("slack-failed");
  const result = await addSlackSubscriber(
    db,
    page.id,
    install,
    state.monitorIds,
    now,
  );
  if (result === "full") return back("full");
  if (result === "added") {
    const row = subscriberByUrl(db, page.id, "slack", install.webhookUrl);
    if (row)
      fetch(install.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          slackWelcomePayload(
            { name: page.name, url },
            subscriberLinks(url, row.token).unsubscribe,
          ),
        ),
        signal: AbortSignal.timeout(10_000),
      }).catch((err: unknown) =>
        console.error("[slack] welcome message failed", err),
      );
  }
  return back("slack");
}
