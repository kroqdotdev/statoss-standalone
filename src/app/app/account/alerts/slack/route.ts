import { and, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { env } from "@/lib/env";
import { getSession, sessionTeam } from "@/lib/session";
import { alertsSlackUrl, slackSubscribeEnabled } from "@/lib/slack-subscribe";

export const dynamic = "force-dynamic";

/**
 * "Connect Slack" for alerts: off to Slack's consent screen, where the
 * owner picks a channel. `page` names the page to tick it on; without it
 * the channel only joins the account's list. /api/slack/callback finishes.
 */
export async function GET(request: Request) {
  const app = env.appUrl.replace(/\/$/, "");
  const session = await getSession();
  if (!session) return Response.redirect(`${app}/login`, 303);
  const team = sessionTeam(session);
  const pageParam = new URL(request.url).searchParams.get("page");
  const page = pageParam
    ? getDrizzle()
        .select({ id: statusPage.id })
        .from(statusPage)
        .where(
          and(eq(statusPage.id, pageParam), eq(statusPage.userId, team.id)),
        )
        .get()
    : undefined;
  const back = page
    ? `${app}/app/${page.id}/settings/alerts`
    : `${app}/app/account/alerts`;
  if (!slackSubscribeEnabled())
    return Response.redirect(`${back}?slack=off`, 303);
  return Response.redirect(
    alertsSlackUrl(team.id, page?.id ?? null, Date.now()),
    303,
  );
}
