"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { ActionState } from "@/app/app/actions";
import { getDrizzle } from "@/db";
import { pageViewer, statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { audit } from "@/lib/audit";
import { bumpDataVersion } from "@/lib/data-version";
import {
  addPageViewer,
  removePagePassword,
  saveAccess as saveAccessChanges,
  signOutPageViewers,
} from "@/lib/page-access-ops";
import { requireTeam } from "@/lib/session";

/*
 * A page's Access screen: one form for who can open it (anyone, a shared
 * password, or the people and domains a private page allows), saved by one
 * button; adding a person, removing one, taking the password away and
 * signing everyone out are their own actions. The rules are in
 * src/lib/page-access-ops.ts, which the API uses as well.
 */

async function ownedPage(pageId: string) {
  const { session, team } = await requireTeam();
  const page = getDrizzle()
    .select()
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, pageId),
        eq(statusPage.userId, team.id),
        visiblePage,
      ),
    )
    .get();
  if (!page) redirect("/app");
  return { session, team, page };
}

function refresh(pageId: string) {
  bumpDataVersion();
  revalidatePath(`/app/${pageId}`, "layout");
}

/**
 * The Access form: private on or off, and with it the email domains and
 * the networks it allows; or, for a public page, a shared
 * password typed in. Everything is checked before anything is saved.
 * Turning private on takes the password away and gives the page a new
 * secret, so no cookie or key from an earlier spell comes back.
 */
export async function saveAccess(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team, page } = await ownedPage(
    String(formData.get("pageId") ?? ""),
  );
  const on = formData.get("private") === "on";
  const saved = saveAccessChanges(getDrizzle(), page, {
    on,
    domains: formData.has("domains")
      ? String(formData.get("domains") ?? "")
      : undefined,
    networks: formData.has("networks")
      ? String(formData.get("networks") ?? "")
      : undefined,
    password: String(formData.get("password") ?? ""),
  });
  if ("error" in saved) return { error: saved.error };
  if ("unchanged" in saved) return { ok: true, message: "Saved." };
  await audit(
    team.id,
    session.user,
    "page.changed",
    { type: "page", id: page.id, label: page.name },
    saved.said.join(", "),
  );
  refresh(page.id);
  return {
    ok: true,
    message: saved.passwordSet
      ? "Saved. Visitors who had the page open will be asked for the password."
      : saved.flipped
        ? on
          ? "Saved. The page is private."
          : "Saved. The page is open to anyone."
        : "Saved.",
  };
}

/** Adds someone to the list and tells them where the page is. */
export async function addViewer(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team, page } = await ownedPage(
    String(formData.get("pageId") ?? ""),
  );
  const added = await addPageViewer(
    getDrizzle(),
    team.id,
    page,
    String(formData.get("email") ?? ""),
  );
  if ("error" in added) return { error: added.error };
  if (!added.added) return { ok: true, message: "Already on the list." };
  await audit(
    team.id,
    session.user,
    "viewer.added",
    { type: "viewer", label: added.email },
    page.name,
  );
  refresh(page.id);
  return { ok: true, message: `Added ${added.email}.` };
}

/** Takes someone off the list; they are signed out at their next visit. */
export async function removeViewer(formData: FormData): Promise<void> {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const row = db
    .select({
      id: pageViewer.id,
      email: pageViewer.email,
      pageId: statusPage.id,
      pageName: statusPage.name,
    })
    .from(pageViewer)
    .innerJoin(statusPage, eq(statusPage.id, pageViewer.pageId))
    .where(
      and(
        eq(pageViewer.id, String(formData.get("viewerId") ?? "")),
        eq(statusPage.userId, team.id),
      ),
    )
    .get();
  if (!row) redirect("/app");
  db.delete(pageViewer).where(eq(pageViewer.id, row.id)).run();
  await audit(
    team.id,
    session.user,
    "viewer.removed",
    { type: "viewer", label: row.email },
    row.pageName,
  );
  refresh(row.pageId);
}

/** A new viewer secret: every viewer signs in again, and the key changes. */
export async function signOutViewers(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team, page } = await ownedPage(
    String(formData.get("pageId") ?? ""),
  );
  signOutPageViewers(getDrizzle(), page.id);
  await audit(team.id, session.user, "viewers.signed-out", {
    type: "page",
    id: page.id,
    label: page.name,
  });
  refresh(page.id);
  return { ok: true, message: "Everyone is signed out." };
}

/** Takes the shared password away: the page is open again. */
export async function removePassword(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team, page } = await ownedPage(
    String(formData.get("pageId") ?? ""),
  );
  removePagePassword(getDrizzle(), page.id);
  await audit(
    team.id,
    session.user,
    "page.changed",
    { type: "page", id: page.id, label: page.name },
    "password removed",
  );
  refresh(page.id);
  return { ok: true, message: "Password removed. The page is open again." };
}
