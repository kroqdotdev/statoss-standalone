"use server";

import { revalidatePath } from "next/cache";
import type { ActionState } from "@/app/app/actions";
import { getDrizzle } from "@/db";
import {
  destinationName,
  ownedDestination,
  removeDestination,
} from "@/lib/alert-destinations";
import { audit } from "@/lib/audit";
import {
  addTeamDestination,
  resendTeamLink,
  sendDestinationLink,
  testTeamDestination,
  updateTeamDestination,
} from "@/lib/destination-ops";
import { isRefused } from "@/lib/op-result";
import { requireTeam } from "@/lib/session";

/**
 * The account's alert destinations: added, pointed elsewhere, ticked on
 * pages, tested and removed from the account's list. Each page's Alerts
 * tab ticks the same destinations from the page's side. The checks are in
 * src/lib/destination-ops.ts, which the API uses as well.
 */

function refresh(): void {
  revalidatePath("/app/account/alerts");
  // Every page's Alerts tab lists the account's destinations.
  revalidatePath("/app", "layout");
}

export async function addAccountDestination(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const added = addTeamDestination(
    db,
    team,
    (k) => formData.get(k),
    formData.getAll("page").map(String),
    Date.now(),
  );
  if (isRefused(added)) return { error: added.error };
  const { row, created } = added;
  if (created)
    await audit(team.id, session.user, "destination.added", {
      type: "destination",
      id: row.id,
      label: destinationName(row),
    });
  refresh();
  if (!created) return { ok: true, message: "It was already on the list." };
  if (!row.token) return { ok: true, message: "Added." };
  const sent = await sendDestinationLink(
    db,
    team,
    row.id,
    row.target,
    row.token,
  );
  return {
    ok: true,
    message: sent
      ? `Added. Alerts go to ${row.target} once the link sent there is opened.`
      : `Added, but no link went to ${row.target} just now. Send it again later.`,
  };
}

/** Where a destination points and which pages tick it. */
export async function updateAccountDestination(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const updated = updateTeamDestination(
    getDrizzle(),
    team,
    String(formData.get("destinationId") ?? ""),
    (k) => formData.get(k),
    formData.getAll("page").map(String),
  );
  if (isRefused(updated)) return { error: updated.error };
  await audit(team.id, session.user, "destination.changed", {
    type: "destination",
    id: updated.row.id,
    label: destinationName(updated.row),
  });
  refresh();
  return { ok: true };
}

export async function removeAccountDestination(
  formData: FormData,
): Promise<void> {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const row = ownedDestination(
    db,
    team.id,
    String(formData.get("destinationId") ?? ""),
  );
  if (row && removeDestination(db, team.id, row.id))
    await audit(team.id, session.user, "destination.removed", {
      type: "destination",
      id: row.id,
      label: destinationName(row),
    });
  refresh();
}

export async function resendDestinationLink(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { team } = await requireTeam();
  const resent = await resendTeamLink(
    getDrizzle(),
    team,
    String(formData.get("destinationId") ?? ""),
  );
  if (isRefused(resent)) return { error: resent.error };
  if (resent.confirmed)
    return { ok: true, message: "It is already confirmed." };
  return resent.sent
    ? { ok: true, message: `Link sent to ${resent.row.target}.` }
    : { error: "No link went out just now. Try again later." };
}

/** One test alert to one destination, from the account's list. */
export async function testAccountDestination(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { team } = await requireTeam();
  const test = await testTeamDestination(
    getDrizzle(),
    team,
    String(formData.get("destinationId") ?? ""),
    Date.now(),
  );
  return test.ok ? { ok: true, message: "Sent." } : { error: test.error };
}
