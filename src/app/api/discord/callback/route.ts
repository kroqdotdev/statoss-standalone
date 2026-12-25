import { eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { channelWelcomePayload, postToChannel } from "@/lib/channel-subscribe";
import {
  addDiscordSubscriber,
  exchangeDiscordCode,
  readDiscordState,
} from "@/lib/discord-subscribe";
import { env } from "@/lib/env";
import { OAUTH_TRIPS, pageHref } from "@/lib/page-routes";
import { rateLimited } from "@/lib/api";
import { visitorKey } from "@/lib/trusted-proxies";
import { pageUrl } from "@/lib/pages";
import { subscriberLinks } from "@/lib/subscribers";

export const dynamic = "force-dynamic";

/**
 * Where Discord sends a visitor back after "Add to Discord". The state
 * names the page and what they ticked; the code becomes the channel's
 * webhook, which is recorded as a subscriber and told so, and the visitor
 * goes back to the page with a notice.
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const now = Date.now();
  // Each way back trades a code under our app's name: not in a loop.
  if (rateLimited(`oauth-back:${visitorKey(request)}`, now, 1, OAUTH_TRIPS))
    return new Response("Too many tries. Wait a few minutes.", { status: 429 });
  const state = readDiscordState(params.get("state") ?? "", now);
  if (!state) return Response.redirect(env.appUrl, 303);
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
  // The visitor pressed Cancel on Discord's screen, or the page went
  // private on the way.
  const code = params.get("code");
  if (!code || page.isPrivate) return back(null);
  const install = await exchangeDiscordCode(code).catch((err: unknown) => {
    console.error("[discord] exchange failed", err);
    return null;
  });
  if (!install) return back("discord-failed");
  const { result, token } = await addDiscordSubscriber(
    db,
    page.id,
    install,
    state.monitorIds,
    now,
  );
  if (result === "full") return back("full");
  if (result === "added" && token) {
    const posted = await postToChannel(
      "discord",
      install.webhookUrl,
      channelWelcomePayload(
        "discord",
        { name: page.name, url },
        subscriberLinks(url, token).unsubscribe,
      ),
    );
    if (!posted.ok)
      console.error("[discord] welcome message failed", posted.error);
  }
  return back("discord");
}
