import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import {
  statusPage,
  type AlertDestinationRow,
  type StatusPage,
  type TeamRole,
} from "@/db/schema";
import {
  addDestination,
  destinationCount,
  destinationName,
  findDestination,
  KIND_NAMES,
  MAX_DESTINATIONS,
  MAX_PAGE_DESTINATIONS,
  pageDestinations,
  pageTicked,
  setMemberTicks,
  setPageTicks,
} from "./alert-destinations";
import {
  destinationTarget,
  sendAlerts,
  type AlertDestination,
  type AlertEvent,
} from "./alerts";
import { rateLimited } from "./api";
import type { AuditAction, AuditTarget } from "./audit";
import { recordDelivery } from "./deliveries";
import type { parseNewDestination } from "./destination-form";
import { env } from "./env";
import { setPagePolicy } from "./escalation";
import { ACK_TIMEOUT_CHOICES, onCallOn } from "./on-call";
import { refused, type Refused } from "./op-result";
import { alertPageLink, onCallSettingsPath } from "./on-call-place";
import { slackSubscribeEnabled } from "./slack-subscribe";
import { canManage } from "./teams";
import { testFailure } from "./test-alert";

/**
 * A page's alert settings, as the Alerts tab saves them and the API
 * changes them: when alerts go out, which of the account's destinations
 * and which people get them, who is paged, and when subscribers hear of
 * an outage. Also the test alert. Everything is checked before anything is
 * saved. The caller adds its own authorisation, audit entries and answer.
 */

/** Minutes typed into a box: blank is none, and a whole number up to `max`. */
export const minutes = (max: number) =>
  z
    .string()
    .trim()
    .transform((v) => (v === "" ? 0 : Number(v)))
    .pipe(z.number().int().min(0).max(max));

const alertsSchema = z.object({
  alertsEnabled: z.boolean(),
  alertOwnerEmail: z.boolean(),
  repeatAlertMinutes: minutes(24 * 60),
  monthlyReport: z.boolean(),
});

/** The person saving: their team, its owner's address and their role in it. */
export interface SettingsTeam {
  id: string;
  ownerEmail: string;
  role: TeamRole;
}

export interface AlertSettingsInput {
  alertsEnabled: boolean;
  alertOwnerEmail: boolean;
  /** As typed: blank is 0. */
  repeatAlertMinutes: string;
  /** Left out, the page's own. */
  monthlyReport?: boolean;
  /** A destination typed on the tab, read already (the dashboard's). */
  added?: ReturnType<typeof parseNewDestination>;
  /** The account's destinations the page sends to. */
  destinationIds: string[];
  /** The team's people (user ids) the page's alerts also go to. */
  memberIds: string[];
  /** "Connect Slack" saved the tab first: the server must have a Slack app. */
  slack?: boolean;
  /** The escalation policy that pages for the page; null for none; left out, unchanged. */
  policyId?: string | null;
  /** How long an acknowledgement lasts; left out, unchanged. */
  ackTimeoutMinutes?: number;
  /** Minutes down before subscribers hear of an automatic incident, as typed, or "never"; left out, unchanged. */
  subscriberOutage?: "never" | string;
  /** Minutes one region of several waits before the monitor is called down, as typed; left out, unchanged. */
  regionHold?: string;
}

/** What the caller records in the audit log. */
export interface SettingsEvent {
  action: AuditAction;
  target: AuditTarget;
  detail?: string;
}

export interface SettingsSaved {
  events: SettingsEvent[];
  /** A new email address that waits for its link; the caller sends it. */
  fresh: { id: string; address: string; token: string } | null;
}

function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Check the form and try again.";
}

/** Saves a page's alert settings, or says why not and changes nothing. */
export function saveAlertSettings(
  db: Db,
  team: SettingsTeam,
  page: StatusPage,
  input: AlertSettingsInput,
  now: number,
): Refused | SettingsSaved {
  const alerts = alertsSchema.safeParse({
    alertsEnabled: input.alertsEnabled,
    alertOwnerEmail: input.alertOwnerEmail,
    repeatAlertMinutes: input.repeatAlertMinutes,
    monthlyReport:
      input.monthlyReport !== undefined
        ? input.monthlyReport
        : page.monthlyReport,
  });
  if (!alerts.success) return refused("bad_request", firstIssue(alerts.error));
  const added = input.added ?? null;
  if (added && "error" in added) return refused("bad_request", added.error);
  const settings = { ...alerts.data };
  const ticks = [...new Set(input.destinationIds)];
  // The account's own address is the box above the list, not a row.
  const own =
    added?.input.kind === "email" &&
    added.input.target.toLowerCase() === team.ownerEmail.toLowerCase();
  const existing =
    added && !own ? findDestination(db, team.id, added.input) : undefined;
  if (added && !own && !existing) {
    if (destinationCount(db, team.id) >= MAX_DESTINATIONS)
      return refused(
        "limit_reached",
        `The account keeps at most ${MAX_DESTINATIONS} destinations. Remove one under Settings, Destinations first.`,
      );
  }
  const tickCount =
    ticks.length +
    (added && !own && !(existing && ticks.includes(existing.id)) ? 1 : 0);
  if (tickCount > MAX_PAGE_DESTINATIONS)
    return refused(
      "limit_reached",
      `A page sends to at most ${MAX_PAGE_DESTINATIONS} destinations.`,
    );
  if (input.slack && !slackSubscribeEnabled())
    return refused("limit_reached", "Slack is not set up on this server.");
  // On-call, for a manager: who is paged, and how long an acknowledgement
  // holds.
  const policy = input.policyId;
  if (policy !== undefined && !(onCallOn() && canManage(team)))
    return refused(
      "forbidden",
      "Only the team's owner and admins change who is paged.",
    );
  const ack = input.ackTimeoutMinutes;
  if (ack !== undefined) {
    if (!(onCallOn() && canManage(team)))
      return refused(
        "forbidden",
        "Only the team's owner and admins can change this.",
      );
    if (!(ACK_TIMEOUT_CHOICES as readonly number[]).includes(ack))
      return refused("bad_request", "Pick how long an acknowledgement lasts.");
  }
  // How long an automatic incident waits before subscribers are told;
  // -1 for never. The owner's own posts reach them either way.
  let outage: number | undefined;
  if (input.subscriberOutage !== undefined) {
    if (input.subscriberOutage === "never") outage = -1;
    else {
      const parsed = minutes(24 * 60).safeParse(input.subscriberOutage);
      if (!parsed.success)
        return refused("bad_request", "Enter a number of minutes.");
      outage = parsed.data;
    }
  }
  // How long one region of several stays down before the monitor is.
  let hold: number | undefined;
  if (input.regionHold !== undefined) {
    const parsed = minutes(60).safeParse(input.regionHold);
    if (!parsed.success)
      return refused(
        "bad_request",
        "Enter 0 to 60 minutes for one region down.",
      );
    hold = parsed.data;
  }
  let fresh: SettingsSaved["fresh"] = null;
  let madeRow: AlertDestinationRow | null = null;
  if (added) {
    const { input: destination } = added;
    if (own) {
      settings.alertOwnerEmail = true;
    } else {
      const { row, created } = addDestination(db, team.id, destination, now);
      ticks.push(row.id);
      if (created) madeRow = row;
      if (created && row.token)
        fresh = { id: row.id, address: row.target, token: row.token };
    }
  }
  if (policy !== undefined) {
    const problem = setPagePolicy(db, page, policy);
    if (problem) return refused("bad_request", problem);
  }
  setPageTicks(db, team.id, page.id, ticks);
  setMemberTicks(db, page, input.memberIds);
  db.update(statusPage)
    .set({
      ...settings,
      ...(ack !== undefined ? { ackTimeoutMinutes: ack } : {}),
      ...(outage !== undefined ? { subscriberOutageMinutes: outage } : {}),
      ...(hold !== undefined ? { regionHoldMinutes: hold } : {}),
    })
    .where(eq(statusPage.id, page.id))
    .run();
  const pageTarget = { type: "page", id: page.id, label: page.name };
  const events: SettingsEvent[] = [
    { action: "page.changed", target: pageTarget, detail: "alerts" },
  ];
  if (
    (policy !== undefined && policy !== page.escalationPolicyId) ||
    (ack !== undefined && ack !== page.ackTimeoutMinutes)
  )
    events.push({
      action: "paging.changed",
      target: pageTarget,
      detail:
        policy !== undefined && policy !== page.escalationPolicyId
          ? "escalation policy"
          : "acknowledgements",
    });
  if (madeRow)
    events.push({
      action: "destination.added",
      target: {
        type: "destination",
        id: madeRow.id,
        label: destinationName(madeRow),
      },
    });
  return { events, fresh };
}

/**
 * Test alerts with email in them a page may send in an hour. The button
 * mails every address the page sends to, so without a budget of its own
 * it could fill those mailboxes a dozen times a minute.
 */
const TEST_EMAILS = { limit: 5, windowMs: 60 * 60_000 };

/** How a test's result names a destination: "email to ops@acme.test", "Slack #ops in Acme". */
function testName(d: AlertDestination): string {
  switch (d.kind) {
    case "email":
      return `email to ${d.to}`;
    case "pagerduty":
      return "PagerDuty";
    case "opsgenie":
      return "Opsgenie";
    case "webhook":
      return "your webhook";
    default:
      return `${KIND_NAMES[d.kind]} ${d.name ?? destinationTarget(d)}`;
  }
}

export interface TestSend {
  destinationId: string;
  channel: string;
  /** "email to ops@acme.test", "Slack #ops in Acme". */
  name: string;
  ok: boolean;
  /** What went wrong and what to do about it. */
  error: string | null;
}

export type PageAlertTest =
  | {
      ok: false;
      reason: "limit" | "off" | "none" | "mail-limit";
      error: string;
    }
  | { ok: true; sends: TestSend[]; emailSkipped: boolean };

/**
 * Sends one test alert to every channel the page has saved, and says which
 * ones took it. Uses the saved settings, not a form. Past the page's test
 * emails for the hour, the other channels still get theirs.
 */
export async function sendPageTestAlert(
  db: Db,
  team: { id: string; ownerEmail: string },
  page: StatusPage,
  now: number,
): Promise<PageAlertTest> {
  if (rateLimited(`manual:${team.id}`, now, 10))
    return {
      ok: false,
      reason: "limit",
      error: "Too many test alerts in a row. Try again in a minute.",
    };
  const saved = pageDestinations(
    page,
    team.ownerEmail,
    pageTicked(db, page.id),
  );
  if (saved === null)
    return {
      ok: false,
      reason: "off",
      error: "Alerts are off for this page. Turn them on and save first.",
    };
  if (saved.length === 0)
    return {
      ok: false,
      reason: "none",
      error:
        pageTicked(db, page.id).length > 0 && !page.alertOwnerEmail
          ? "Nothing ticked can take alerts yet: an address waits for its link."
          : "Tick where alerts go and save first.",
    };
  const emailSkipped =
    saved.some((d) => d.kind === "email") &&
    rateLimited(`test-email:${page.id}`, now, 1, TEST_EMAILS);
  const destinations = emailSkipped
    ? saved.filter((d) => d.kind !== "email")
    : saved;
  if (destinations.length === 0)
    return {
      ok: false,
      reason: "mail-limit",
      error: "Too many test emails. Try again in an hour.",
    };
  const event: AlertEvent = {
    kind: "test",
    page: page.name,
    monitor: "Test",
    monitorId: "test",
    url: "",
    ...alertPageLink(page),
    // Where its alert settings are: a project's on-call has them in On-call.
    dashboardUrl: `${env.appUrl.replace(/\/$/, "")}${
      page.internal && page.projectId
        ? onCallSettingsPath(page.projectId)
        : `/app/${page.id}/settings/alerts`
    }`,
    now,
  };
  const results = await sendAlerts(destinations, event);
  const byId = new Map(destinations.map((d) => [d.id, d]));
  // A test is on the record like any alert, but it is not tried again.
  for (const r of results) {
    const d = byId.get(r.destinationId);
    recordDelivery(
      db,
      {
        pageId: page.id,
        kind: "alert",
        channel: r.channel,
        target: d ? destinationTarget(d) : r.channel,
        destinationId: r.destinationId,
        event: "test",
        subject: "Test alert",
        payload: null,
      },
      r.ok
        ? { ok: true }
        : {
            ok: false,
            error: new Error(r.error ?? "no answer"),
            refused: r.refused,
          },
      event.now,
    );
  }
  return {
    ok: true,
    emailSkipped,
    sends: results.map((r) => {
      const d = byId.get(r.destinationId);
      return {
        destinationId: r.destinationId,
        channel: r.channel,
        name: d ? testName(d) : KIND_NAMES[r.channel],
        ok: r.ok,
        error: r.ok ? null : testFailure(r.channel, r.error),
      };
    }),
  };
}

/** The dashboard's words for a test: an error line, or what was sent. */
export function pageTestMessage(
  test: PageAlertTest,
): { error: string } | { message: string } {
  if (!test.ok) return { error: test.error };
  const sent = test.sends.filter((s) => s.ok).map((s) => s.name);
  const failed = test.sends.filter((s) => !s.ok);
  const skipped = test.emailSkipped
    ? " Email skipped: too many test emails this hour."
    : "";
  if (failed.length > 0)
    return {
      error: `${failed.map((s) => s.error).join(" ")}${
        sent.length > 0 ? ` Sent to ${sent.join(", ")}.` : ""
      }${skipped}`,
    };
  return { message: `Sent to ${sent.join(", ")}.${skipped}` };
}
