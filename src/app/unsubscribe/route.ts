import { and, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { pageUrl } from "@/lib/pages";
import { plainPage } from "@/lib/plain-page";
import { tellChannel } from "@/lib/channel-subscribe";
import { removeSubscriber, subscriberByToken } from "@/lib/subscribers";

export const dynamic = "force-dynamic";

/**
 * The unsubscribe link every subscriber mail carries. It lives on the app's
 * own host rather than under the page, so it keeps working after the page
 * changes its address or loses its custom domain: a link in mail already
 * delivered has to work for as long as the address is on the list.
 * GET, from the footer, shows a button rather than acting: mail scanners
 * follow links, and must not unsubscribe people. The button and the
 * one-click List-Unsubscribe both POST.
 */
async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  let token = url.searchParams.get("token") ?? "";
  const db = getDrizzle();
  if (request.method !== "POST") {
    const found = subscriberByToken(db, token);
    return plainPage(
      found
        ? {
            title: `Stop updates from ${found.pageName}?`,
            body:
              found.kind === "email"
                ? `${found.email} will no longer get status updates from ${found.pageName}.`
                : `This channel will no longer get status updates from ${found.pageName}.`,
            token,
            button: "Unsubscribe",
          }
        : {
            title: "This link is no longer valid",
            body: "The address may already have been removed.",
            token: null,
          },
      found ? 200 : 404,
    );
  }
  const form = await request.formData().catch(() => null);
  if (!token) token = String(form?.get("token") ?? "");
  const leaving = token ? subscriberByToken(db, token) : null;
  const pageId = token ? removeSubscriber(db, token) : null;
  // One-click unsubscribe posts from the mail client and reads nothing.
  if (form?.get("List-Unsubscribe") === "One-Click")
    return new Response(null, { status: 200 });
  const target = pageId
    ? db
        .select()
        .from(statusPage)
        .where(and(eq(statusPage.id, pageId), visiblePage))
        .get()
    : undefined;
  if (!target)
    return plainPage(
      {
        title: "This link is no longer valid",
        body: "The address may already have been removed.",
        token: null,
      },
      404,
    );
  const base = pageUrl(target).replace(/\/$/, "");
  // A channel's members all hold this link: the stop is said there.
  if (leaving && leaving.kind !== "email" && leaving.kind !== "webhook")
    await tellChannel(
      leaving,
      { name: target.name, url: base },
      "This channel gets no more updates from this page.",
    );
  return Response.redirect(`${base}/?subscribe=unsubscribed#updates`, 303);
}

export const GET = handle;
export const POST = handle;
