import { and, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { account } from "@/db/schema";
import { env } from "@/lib/env";
import { pageHref } from "@/lib/page-routes";
import { mayView, mintViewerToken, normalEmail } from "@/lib/page-viewers";
import { getSession } from "@/lib/session";
import { subpagePath } from "@/lib/subpages";
import { domainsOf, teamProvider } from "@/lib/sso";
import {
  privatePageById,
  viewerBase,
  viewerSsoCookieCleared,
  viewerSsoNonceMatches,
} from "@/lib/viewer-sso";

export const dynamic = "force-dynamic";

/** How long the hand-over from here to the page's own address lasts. */
const HANDOFF_MINUTES = 2;
/** How new the session has to be: the sign-in that just happened. */
const FRESH_MS = 15 * 60_000;

/** Whether the person has signed in through this connection. */
function signedInThrough(userId: string, providerId: string): boolean {
  return (
    getDrizzle()
      .select({ id: account.id })
      .from(account)
      .where(
        and(eq(account.userId, userId), eq(account.providerId, providerId)),
      )
      .get() !== undefined
  );
}

/**
 * Back from the identity provider: someone the page allows, who signed in
 * through the team's connection in the browser that started it (the
 * nonce), is handed over to the page with a one-time token, which the
 * page's unlock path spends for its cookie. Anyone else goes back to the
 * sign-in screen.
 */
export async function GET(request: Request): Promise<Response> {
  const app = env.appUrl.replace(/\/$/, "");
  const params = new URL(request.url).searchParams;
  const db = getDrizzle();
  const page = privatePageById(db, params.get("page"));
  const from = page ? viewerBase(page, params.get("from")) : null;
  if (!page || !from) return Response.redirect(app, 303);
  const answer = (location: string) =>
    new Response(null, {
      status: 303,
      headers: {
        location,
        "set-cookie": viewerSsoCookieCleared(app.startsWith("https")),
        "cache-control": "no-store",
      },
    });
  const session = await getSession();
  const email = session ? normalEmail(session.user.email) : "";
  const provider = teamProvider(db, page.userId);
  if (
    params.get("failed") ||
    !viewerSsoNonceMatches(request, params.get("nonce")) ||
    !session?.user.emailVerified ||
    provider?.status !== "active" ||
    !domainsOf(provider).includes(email.slice(email.lastIndexOf("@") + 1)) ||
    // A session this sign-in made, not one the browser already had.
    Date.now() - new Date(session.session.createdAt).getTime() > FRESH_MS ||
    !signedInThrough(session.user.id, provider.providerId) ||
    !mayView(db, page, email)
  )
    return answer(pageHref(from, "viewer=sso"));
  const token = mintViewerToken(
    db,
    page.id,
    email,
    Date.now(),
    HANDOFF_MINUTES,
  );
  const next = subpagePath(params.get("next"));
  return answer(
    `${from}/unlock?handoff=${encodeURIComponent(token)}${
      next ? `&next=${encodeURIComponent(next)}` : ""
    }`,
  );
}
