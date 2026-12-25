import { and, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { pageUrl } from "@/lib/pages";
import { CHANNEL_NAMES, tellChannel } from "@/lib/channel-subscribe";
import { env } from "@/lib/env";
import { mayView } from "@/lib/page-viewers";
import { escapeHtml, htmlPage, plainPage } from "@/lib/plain-page";
import {
  setSubscriberMonitors,
  subscriberMonitorIds,
  subscriptionByToken,
} from "@/lib/subscribers";

export const dynamic = "force-dynamic";

const GONE = {
  title: "This link is no longer valid",
  body: "The address may have been removed from the list.",
  token: null,
};

/** Who the link is for, as the page names them: the address, or the channel. */
function whoOf(row: {
  kind: string;
  email: string;
  label: string | null;
}): string {
  if (row.kind === "email") return row.email;
  if (row.kind === "webhook") return "This webhook";
  if (row.kind === "discord" || row.kind === "teams")
    return row.label ?? `This ${CHANNEL_NAMES[row.kind]} channel`;
  return row.label ?? "This channel";
}

/**
 * The link in every subscriber email and channel message: what the
 * subscriber gets from the page, some monitors or all of it, and the way
 * off. It lives on the app's own host, like the unsubscribe link, so it
 * outlives a change of the page's address. GET only shows the form (mail
 * scanners follow links); the form POSTs.
 */
async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  let token = url.searchParams.get("token") ?? "";
  const db = getDrizzle();
  if (request.method === "POST") {
    const form = await request.formData().catch(() => null);
    token = String(form?.get("token") ?? token);
    const found = subscriptionByToken(db, token);
    if (!found) return plainPage(GONE, 404);
    if (!blocked(db, found)) {
      const before = found.row.monitorIds;
      setSubscriberMonitors(
        db,
        token,
        (form?.getAll("monitorIds") ?? []).map(String),
      );
      const after = subscriptionByToken(db, token);
      // A channel's members all hold this link: the change is said there.
      if (after && after.row.monitorIds !== before)
        await tellChannel(
          after.row,
          { name: found.page.name, url: pageAddress(db, found.page.id) },
          after.row.monitorIds === null
            ? "This channel now gets everything on the page."
            : `This channel now gets incidents on ${subscriberMonitorIds(after.row)?.length ?? 0} of the page's monitors and on the whole page.`,
        );
    }
    return Response.redirect(
      `${env.appUrl.replace(/\/$/, "")}/subscription?token=${encodeURIComponent(token)}&saved=1`,
      303,
    );
  }
  const found = subscriptionByToken(db, token);
  if (!found) return plainPage(GONE, 404);
  const { row, page, monitors } = found;
  const who = whoOf(row);
  const unsubscribe = `/unsubscribe?token=${encodeURIComponent(token)}`;
  const title = `Updates from ${page.name}`;
  // A private page's monitors are for its viewers; an address taken off
  // its list can only leave.
  if (blocked(db, found))
    return htmlPage(
      title,
      `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(who)} is not on this page's list any more, so nothing is sent.</p><p><a href="${escapeHtml(unsubscribe)}">Unsubscribe</a></p>`,
      200,
    );
  const chosen = new Set(subscriberMonitorIds(row) ?? []);
  const saved = url.searchParams.get("saved") === "1";
  const groups = new Map<string, typeof monitors>();
  for (const m of monitors) {
    const key = m.group ?? "";
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  const boxes = [...groups]
    .map(
      ([group, list]) =>
        `${group ? `<h2>${escapeHtml(group)}</h2>` : ""}${list
          .map(
            (m) =>
              `<label><input type="checkbox" name="monitorIds" value="${escapeHtml(m.id)}"${chosen.has(m.id) ? " checked" : ""}> ${escapeHtml(m.name)}</label>`,
          )
          .join("")}`,
    )
    .join("");
  const main = `<h1>${escapeHtml(title)}</h1>${
    saved ? `<p class="note" role="status">Saved.</p>` : ""
  }<p>${escapeHtml(who)} gets ${
    chosen.size === 0
      ? "everything on the page"
      : `incidents on ${chosen.size === 1 ? "one monitor" : `${chosen.size} monitors`} and on the whole page`
  }.</p>${
    monitors.length > 1
      ? `<form method="post"><input type="hidden" name="token" value="${escapeHtml(token)}">${boxes}<p style="margin:.75rem 0 0;font-size:14px">Nothing ticked means everything.</p><button type="submit">Save</button></form>`
      : ""
  }<p style="margin-top:2rem"><a href="${escapeHtml(unsubscribe)}">Unsubscribe</a></p>`;
  return htmlPage(title, main, 200);
}

/**
 * Whether a private page sends this subscriber nothing: an address taken
 * off its list, or a channel, whose members are not its viewers. The
 * owner's own webhooks still get it.
 */
function blocked(
  db: ReturnType<typeof getDrizzle>,
  found: NonNullable<ReturnType<typeof subscriptionByToken>>,
): boolean {
  const { page, row } = found;
  if (!page.isPrivate || row.kind === "webhook") return false;
  return row.kind !== "email" || !mayView(db, page, row.email);
}

/** The page's public address, for the line a channel is told. */
function pageAddress(
  db: ReturnType<typeof getDrizzle>,
  pageId: string,
): string {
  const page = db
    .select()
    .from(statusPage)
    .where(and(eq(statusPage.id, pageId), visiblePage))
    .get();
  return page ? pageUrl(page) : env.appUrl;
}

export const GET = handle;
export const POST = handle;
