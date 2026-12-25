import { setting } from "./settings";
import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { statusPage, type AlertDestinationRow } from "@/db/schema";
import { sendAlertAddressLink, tickingPages } from "./alert-address";
import {
  addDestination,
  destinationCount,
  destinationOf,
  findDestination,
  fullPages,
  MAX_DESTINATIONS,
  MAX_PAGE_DESTINATIONS,
  ownedDestination,
  pagesByDestination,
  renewToken,
  setDestinationPages,
  updateDestination,
  withToken,
} from "./alert-destinations";
import { sendAlerts, type AlertEvent } from "./alerts";
import { rateLimited } from "./api";
import { parseNewDestination, parseTarget, type Get } from "./destination-form";
import { joinNames } from "./emails/account";
import { env } from "./env";
import { refused, type Refused } from "./op-result";
import { testFailure } from "./test-alert";

/**
 * The account's alert destinations, as the dashboard (Settings,
 * Destinations) and the API both change them: the checks, the server's
 * rules and the side effects live here, and each caller adds its own
 * authorisation, audit entry and answer.
 */

/** The team a destination belongs to: its id and its owner's address. */
export interface DestinationTeam {
  id: string;
  ownerEmail: string;
}

/** Why some of these pages cannot tick one more destination, or null. */
export function fullPageProblem(
  db: Db,
  teamId: string,
  pageIds: string[],
): string | null {
  const full = fullPages(db, pageIds);
  if (full.length === 0) return null;
  const names = db
    .select({ id: statusPage.id, name: statusPage.name })
    .from(statusPage)
    .where(eq(statusPage.userId, teamId))
    .all()
    .filter((p) => full.includes(p.id))
    .map((p) => p.name);
  if (names.length === 0) return null;
  return `${joinNames(names)} already ${names.length === 1 ? "sends" : "send"} to ${MAX_PAGE_DESTINATIONS} destinations, the most a page can.`;
}

/**
 * Mails an email destination the link that confirms it. False when the
 * mail guard held it back or the mail did not go.
 */
export async function sendDestinationLink(
  db: Db,
  team: DestinationTeam,
  destinationId: string,
  address: string,
  token: string,
): Promise<boolean> {
  return sendAlertAddressLink(
    { pages: tickingPages(db, destinationId), ownerEmail: team.ownerEmail },
    address,
    token,
    team.id,
  ).catch((err: unknown) => {
    console.error("[alerts] confirmation link failed", err);
    return false;
  });
}

/**
 * Adds a destination to the account from the fields of a form, ticked on
 * `pageIds`, or finds the one already there. A new email address waits
 * for its link (`row.token`); the caller sends it.
 */
export function addTeamDestination(
  db: Db,
  team: DestinationTeam,
  get: Get,
  pageIds: string[],
  now: number,
): Refused | { row: AlertDestinationRow; created: boolean } {
  const added = parseNewDestination(get);
  if (added === null)
    return refused(
      "bad_request",
      "Pick a kind of destination and fill in where it goes.",
    );
  if ("error" in added) return refused("bad_request", added.error);
  const { input } = added;
  if (
    input.kind === "email" &&
    input.target.toLowerCase() === team.ownerEmail.toLowerCase()
  )
    return refused(
      "bad_request",
      "That is the account's own address. Each page's Settings, Notifications has a box for it.",
    );
  const existing = findDestination(db, team.id, input);
  if (!existing && destinationCount(db, team.id) >= MAX_DESTINATIONS)
    return refused(
      "limit_reached",
      `The account keeps at most ${MAX_DESTINATIONS} destinations. Remove one first.`,
    );
  const already = existing
    ? (pagesByDestination(db, team.id).get(existing.id) ?? [])
    : [];
  const full = fullPageProblem(
    db,
    team.id,
    pageIds.filter((id) => !already.includes(id)),
  );
  if (full) return refused("limit_reached", full);
  const { row, created } = addDestination(db, team.id, input, now);
  setDestinationPages(db, team.id, row.id, [...already, ...pageIds]);
  return { row, created };
}

/**
 * Points a destination somewhere else and sets the pages that tick it.
 * `get` reads the form's fields; an email address and a channel Slack
 * connected are not retyped, so only their pages change.
 */
export function updateTeamDestination(
  db: Db,
  team: DestinationTeam,
  destinationId: string,
  get: Get,
  pageIds: string[],
): Refused | { row: AlertDestinationRow } {
  const row = ownedDestination(db, team.id, destinationId);
  if (!row) return refused("not_found", "That destination was removed.");
  // Pages first: a refusal changes nothing.
  const before = pagesByDestination(db, team.id).get(row.id) ?? [];
  const full = fullPageProblem(
    db,
    team.id,
    pageIds.filter((id) => !before.includes(id)),
  );
  if (full) return refused("limit_reached", full);
  const retarget =
    row.kind !== "email" && !(row.kind === "slack" && row.externalId);
  if (retarget) {
    const typed = String(get("target") ?? "").trim();
    // A token left blank keeps the saved one; it is never shown again.
    const typedToken = String(get("secret") ?? "").trim();
    const read: Get = (k) =>
      k === "secret" && withToken(row.kind) && typedToken === ""
        ? row.secret
        : get(k);
    // An address saved before the checks it would now fail (a Slack
    // compatible service, say) keeps saving as it is.
    let next = {
      target: row.target,
      secret: row.secret,
      eu: row.eu,
      emergency: row.emergency,
    };
    if (
      typed !== row.target ||
      row.kind === "ntfy" ||
      row.kind === "opsgenie" ||
      row.kind === "pushover" ||
      (withToken(row.kind) && typedToken !== "")
    ) {
      const parsed = parseTarget(row.kind, read);
      if (parsed.error !== undefined)
        return refused("bad_request", parsed.error);
      if (typed === row.target) parsed.target = row.target;
      next = parsed;
    }
    const changed =
      next.target !== row.target ||
      ((row.kind === "ntfy" || withToken(row.kind)) &&
        next.secret !== row.secret) ||
      (row.kind === "opsgenie" && next.eu !== row.eu) ||
      (row.kind === "pushover" && next.emergency !== row.emergency);
    if (changed) {
      updateDestination(db, row, next);
    }
  }
  setDestinationPages(db, team.id, row.id, pageIds);
  return { row: ownedDestination(db, team.id, row.id) ?? row };
}

/**
 * Sends the confirmation link again. `confirmed` when the address needs
 * none; `sent` says whether a link went out (the guard may hold it back).
 */
export async function resendTeamLink(
  db: Db,
  team: DestinationTeam,
  destinationId: string,
): Promise<
  | Refused
  | { row: AlertDestinationRow; confirmed: true }
  | { row: AlertDestinationRow; confirmed: false; sent: boolean }
> {
  const row = ownedDestination(db, team.id, destinationId);
  if (!row) return refused("not_found", "That destination was removed.");
  const token = renewToken(db, row);
  if (!token) return { row, confirmed: true };
  const sent = await sendDestinationLink(db, team, row.id, row.target, token);
  return { row, confirmed: false, sent };
}

/** Test alerts with email in them one destination may be sent in an hour. */
const TEST_EMAILS = { limit: 5, windowMs: 60 * 60_000 };

export type DestinationTest =
  | { ok: true }
  | {
      ok: false;
      reason:
        "limit" | "missing" | "plan" | "unconfirmed" | "mail-limit" | "refused";
      error: string;
    };

/** One test alert to one destination, from the account's list. */
export async function testTeamDestination(
  db: Db,
  team: DestinationTeam,
  destinationId: string,
  now: number,
): Promise<DestinationTest> {
  if (rateLimited(`manual:${team.id}`, now, 10))
    return {
      ok: false,
      reason: "limit",
      error: "Too many test alerts in a row. Try again in a minute.",
    };
  const row = ownedDestination(db, team.id, destinationId);
  if (!row)
    return {
      ok: false,
      reason: "missing",
      error: "That destination was removed.",
    };
  const destination = destinationOf(row);
  if (!destination)
    return {
      ok: false,
      reason: "unconfirmed",
      error: "The address has not been confirmed from its mailbox.",
    };
  if (
    row.kind === "email" &&
    rateLimited(`test-email:${row.id}`, now, 1, TEST_EMAILS)
  )
    return {
      ok: false,
      reason: "mail-limit",
      error: "Too many test emails. Try again in an hour.",
    };
  const event: AlertEvent = {
    kind: "test",
    origin: "account",
    page: setting("appName"),
    monitor: "Test",
    monitorId: "test",
    url: "",
    pageUrl: `${env.appUrl.replace(/\/$/, "")}/app/account/alerts`,
    dashboardUrl: `${env.appUrl.replace(/\/$/, "")}/app/account/alerts`,
    now,
  };
  const [result] = await sendAlerts([destination], event);
  return result?.ok
    ? { ok: true }
    : {
        ok: false,
        reason: "refused",
        error: testFailure(row.kind, result?.error),
      };
}
