import type { Db } from "@/db";
import type { Alert } from "@/db/schema";
import { alertById } from "./alert-records";
import { ACT_PURPOSE, alertContext, PUSHOVER_PURPOSE } from "./alert-paging";
import { applyTo } from "./intake";
import { readState } from "./oauth-state";

/**
 * Acknowledging and resolving from outside the dashboard: the signed
 * links in an alert email, and Pushover telling us someone acknowledged
 * an emergency notice.
 */

export type EmailAct = "acknowledge" | "resolve";

/** What an email link asks for, or null when it is forged or past its week. */
export function readActToken(
  token: string,
  now: number,
): { alertId: string; act: EmailAct } | null {
  const state = readState<{ a?: unknown; act?: unknown; exp: number }>(
    ACT_PURPOSE,
    token,
    now,
  );
  if (!state || typeof state.a !== "string") return null;
  if (state.act !== "acknowledge" && state.act !== "resolve") return null;
  return { alertId: state.a, act: state.act };
}

export interface ActView {
  alert: Alert;
  page: string;
  act: EmailAct;
}

/** The alert an email link names, with its page's name. */
export function actView(db: Db, token: string, now: number): ActView | null {
  const read = readActToken(token, now);
  if (!read) return null;
  const alert = alertById(db, read.alertId);
  const ctx = alert ? alertContext(db, alert) : null;
  if (!alert || !ctx) return null;
  return { alert, page: ctx.page.name, act: read.act };
}

/** Does what an email link asks; undefined when the alert was past it already. */
export function actByEmail(
  db: Db,
  token: string,
  now: number,
): { view: ActView; changed: Alert | undefined } | null {
  const view = actView(db, token, now);
  if (!view) return null;
  const changed = applyTo(db, view.alert, view.act, { by: "Email link" }, now);
  return { view, changed };
}

/**
 * A button pressed in Slack: the same token as the email link, done in the
 * name of the person who pressed it, in the channel `channelKey`
 * ("TEAM:CHANNEL"). Null when the token is forged or old, or names another
 * act than the button.
 */
export function actFromSlack(
  db: Db,
  token: string,
  act: EmailAct,
  who: string,
  now: number,
  channelKey: string | null = null,
): { alert: Alert; changed: Alert | undefined } | null {
  const read = readActToken(token, now);
  if (!read || read.act !== act) return null;
  const alert = alertById(db, read.alertId);
  if (!alert) return null;
  // The message pressed on is rewritten to say it, so its channel is not
  // told again.
  const changed = applyTo(
    db,
    alert,
    act,
    { by: `${who} in Slack` },
    now,
    null,
    {
      skipSlack: channelKey,
    },
  );
  return { alert: changed ?? alertById(db, alert.id) ?? alert, changed };
}

/**
 * Pushover's callback: someone acknowledged an emergency notice on their
 * phone. Undefined when the token is forged or old, or the alert was
 * acknowledged or closed already.
 */
export function acknowledgeFromPushover(
  db: Db,
  token: string,
  form: { acknowledged?: string | null },
  now: number,
): Alert | undefined {
  const state = readState<{ a?: unknown; exp: number }>(
    PUSHOVER_PURPOSE,
    token,
    now,
  );
  if (!state || typeof state.a !== "string") return undefined;
  if (
    form.acknowledged !== undefined &&
    form.acknowledged !== null &&
    form.acknowledged !== "1"
  )
    return undefined;
  const alert = alertById(db, state.a);
  if (!alert || alert.status !== "triggered") return undefined;
  return applyTo(db, alert, "acknowledge", { by: "Pushover" }, now);
}
