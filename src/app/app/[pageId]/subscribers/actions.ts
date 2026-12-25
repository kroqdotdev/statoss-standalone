"use server";

import { serverLimits } from "@/lib/server-limits";
import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import type { ActionState } from "@/app/app/actions";
import { audit } from "@/lib/audit";
import { isRefused } from "@/lib/op-result";
import { requireTeam } from "@/lib/session";
import { applyImport, planImport } from "@/lib/subscriber-import";
import { canManage } from "@/lib/teams";
import {
  addOwnerSubscriber,
  channelAddedMessage,
  removeOwnedSubscriber,
  subscriberLabel,
} from "@/lib/subscriber-ops";

/** Removes one address from a page the signed-in user owns. */
export async function removeSubscriberAction(
  formData: FormData,
): Promise<void> {
  const { session, team } = await requireTeam();
  const id = String(formData.get("subscriberId") ?? "");
  const row = removeOwnedSubscriber(getDrizzle(), team.id, id);
  if (!row) redirect("/app");
  await audit(
    team.id,
    session.user,
    "subscriber.removed",
    { type: "subscriber", id: row.id, label: subscriberLabel(row) },
    row.pageName,
  );
  revalidatePath(`/app/${row.pageId}/subscribers`);
}

/**
 * Adds a webhook that receives every incident update as signed JSON, or a
 * Discord or Teams channel when the URL is one of theirs. Only the team
 * can add a webhook, so the form on the public page cannot be turned into
 * a way of making us POST to strangers.
 */
export async function addWebhookSubscriberAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const pageId = String(formData.get("pageId") ?? "");
  const db = getDrizzle();
  const page = db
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
  const added = await addOwnerSubscriber(
    db,
    team,
    page,
    formData.get("url"),
    formData.getAll("monitorIds").map(String),
    Date.now(),
  );
  if (isRefused(added)) return { error: added.error };
  if (added.kind === "channel") {
    await audit(
      team.id,
      session.user,
      "channel.added",
      { type: "subscriber", id: added.id, label: added.label },
      page.name,
    );
    revalidatePath(`/app/${page.id}/subscribers`);
    return { ok: true, message: channelAddedMessage(added.channel) };
  }
  await audit(
    team.id,
    session.user,
    "webhook.added",
    { type: "subscriber", id: added.id, label: added.host },
    page.name,
  );
  revalidatePath(`/app/${page.id}/subscribers`);
  return {
    ok: true,
    message: "Webhook added. Its signing secret is on the list.",
  };
}

export interface ImportState extends ActionState {
  /** What the paste would do, shown before it is done. */
  preview?: {
    add: number;
    already: number;
    invalid: number;
    notAllowed: number;
    noRoom: number;
    cut: number;
  };
}

/**
 * Subscribers from another tool, pasted: read first, then, once the owner
 * or an admin has seen the numbers and ticked that the people asked for
 * these updates, added confirmed. Only up to the page's limit
 * (MAX_SUBSCRIBERS).
 */
export async function importSubscribersAction(
  _prev: ImportState,
  formData: FormData,
): Promise<ImportState> {
  const { session, team } = await requireTeam();
  if (!canManage(team))
    return { error: "The owner and admins import subscribers." };
  const pageId = String(formData.get("pageId") ?? "");
  const db = getDrizzle();
  const page = db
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
  const limits = serverLimits();
  const text = String(formData.get("text") ?? "");
  if (!text.trim()) return { error: "Paste the addresses or the CSV first." };
  // The browser read the paste first and sends the addresses alone, with
  // how many lines it left out; those counts are only shown.
  const count = (name: string) =>
    Math.min(
      1_000_000,
      Math.max(0, Math.floor(Number(formData.get(name)) || 0)),
    );
  const cap = limits.subscribersPerPage;
  const found = planImport(db, page, text, cap, {
    invalid: count("invalid"),
    cut: count("cut"),
  });
  const preview = {
    add: found.add.length + found.confirm.length,
    already: found.already,
    invalid: found.invalid,
    notAllowed: found.notAllowed,
    noRoom: found.noRoom,
    cut: found.cut,
  };
  if (formData.get("go") !== "1") return { preview };
  // What was read is what is imported: a paste changed since is read again.
  if (Number(formData.get("expect")) !== preview.add)
    return { preview, error: "The paste changed. Check the numbers again." };
  if (formData.get("asked") !== "on")
    return {
      preview,
      error: "Tick that these people asked for this page's updates.",
    };
  if (preview.add === 0) return { preview, error: "Nothing to add." };
  const added = applyImport(db, page.id, found, Date.now());
  await audit(
    team.id,
    session.user,
    "subscribers.imported",
    { type: "page", id: page.id, label: page.name },
    `${added} subscribers`,
  );
  revalidatePath(`/app/${page.id}/subscribers`);
  return {
    ok: true,
    message: `${added.toLocaleString("en-US")} added.${
      found.noRoom > 0
        ? ` ${found.noRoom.toLocaleString("en-US")} did not fit; add a block to take more.`
        : ""
    }`,
  };
}
