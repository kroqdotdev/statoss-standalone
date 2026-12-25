import { adminAddresses } from "./admin";
import { setting } from "./settings";
import { alertsFrom, sendMail } from "./mail";

/**
 * Limits on the mail a stranger can make StatOSS send to an address that is
 * not theirs: account links (sign-up confirmation, the link sent again,
 * password reset), subscription confirmations, alert address links,
 * and team invitations.
 * Only mail that goes counts, so turning an address away does not use up
 * its owner's own tries. Above a ceiling across the whole app these kinds
 * pause and the admins are told: one for account mail, one for subscription
 * confirmations, so a flood of sign-ups on a status page cannot hold up
 * anyone's sign-in or password reset. Alerts and the mail to confirmed
 * subscribers are never held back here. The counts live in memory; a
 * restart clears them.
 */

export type GuardedMail =
  | "verification"
  | "reset"
  | "subscription"
  | "alert-address"
  | "invitation"
  | "viewer";

type Window = { limit: number; windowMs: number };

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Per address and kind. A password reset has no daily ceiling, so nobody
 * can lock a person out of resetting their password for a day; each one
 * passed the browser check. Sign-up links also go out on signing in to an
 * account that is not confirmed yet, which has no check, so they keep one.
 */
export const PER_ADDRESS: Record<GuardedMail, Window[]> = {
  verification: [
    { limit: 3, windowMs: HOUR_MS },
    { limit: 10, windowMs: DAY_MS },
  ],
  reset: [{ limit: 3, windowMs: HOUR_MS }],
  subscription: [
    { limit: 3, windowMs: HOUR_MS },
    { limit: 10, windowMs: DAY_MS },
  ],
  "alert-address": [
    { limit: 3, windowMs: HOUR_MS },
    { limit: 10, windowMs: DAY_MS },
  ],
  invitation: [
    { limit: 3, windowMs: HOUR_MS },
    { limit: 10, windowMs: DAY_MS },
  ],
  // No day's limit: someone asking ten times must not keep a viewer out
  // of the page for a day. Password resets have none either.
  viewer: [{ limit: 3, windowMs: HOUR_MS }],
};
/** Alert address links one account may send a day, whatever the addresses. */
export const ALERT_LINKS_PER_ACCOUNT: Window = { limit: 5, windowMs: DAY_MS };
/** Team invitations one team may send a day, whatever the addresses. */
export const INVITES_PER_TEAM: Window = { limit: 20, windowMs: DAY_MS };
/** Private page mail one team may send an hour, links and notes alike. */
export const VIEWER_MAIL_PER_TEAM: Window = { limit: 100, windowMs: HOUR_MS };
/**
 * Sign-up links, password resets and alert address links across the whole
 * app. Far above anything real: today the app sends a handful a day.
 */
export const ACCOUNT_MAIL_HOUR: Window = { limit: 500, windowMs: HOUR_MS };
/**
 * Subscription confirmations across every page, apart from account mail
 * but no larger than it was when they shared one: a page takes as many
 * sign-ups as come, each visitor held to their own limits, and this is the
 * most a swarm of visitors can make us send in an hour.
 */
export const SUBSCRIPTION_MAIL_HOUR: Window = { limit: 500, windowMs: HOUR_MS };
/**
 * Sign-in links and notes to a private page's viewers, apart from account
 * mail: they go only to addresses a page allows, but a busy page must not
 * hold up a password reset.
 */
export const VIEWER_MAIL_HOUR: Window = { limit: 500, windowMs: HOUR_MS };

/** Which hourly ceiling a kind of mail counts toward. */
function ceiling(kind: GuardedMail): { key: string; w: Window; what: string } {
  if (kind === "viewer")
    return {
      key: "all:viewer",
      w: VIEWER_MAIL_HOUR,
      what: "private page sign-in links",
    };
  return kind === "subscription"
    ? {
        key: "all:subscription",
        w: SUBSCRIPTION_MAIL_HOUR,
        what: "subscription confirmations",
      }
    : {
        key: "all:account",
        w: ACCOUNT_MAIL_HOUR,
        what: "sign-up links, password resets, alert address links and team invitations",
      };
}

const globals = globalThis as {
  __statossMailGuard?: Map<string, { count: number; resetAt: number }>;
  __statossMailGuardSweptAt?: number;
  __statossMailBrakeToldAt?: Map<string, number>;
};

function buckets(): Map<string, { count: number; resetAt: number }> {
  return (globals.__statossMailGuard ??= new Map());
}

function room(key: string, w: Window, now: number): boolean {
  const b = buckets().get(key);
  return !b || b.resetAt <= now || b.count < w.limit;
}

function take(key: string, w: Window, now: number): void {
  const map = buckets();
  const b = map.get(key);
  if (!b || b.resetAt <= now)
    map.set(key, { count: 1, resetAt: now + w.windowMs });
  else b.count++;
  // Expired counts go, at most once a minute.
  if (
    map.size > 10_000 &&
    now - (globals.__statossMailGuardSweptAt ?? 0) > 60_000
  ) {
    globals.__statossMailGuardSweptAt = now;
    for (const [k, v] of map) if (v.resetAt <= now) map.delete(k);
  }
}

/**
 * The address one inbox is known by: lower case, without a +tag, and for
 * Gmail without dots and with googlemail.com as gmail.com, so the variants
 * of one inbox share its limits.
 */
export function inboxKey(address: string): string {
  const at = address.trim().toLowerCase().lastIndexOf("@");
  if (at < 0) return address.trim().toLowerCase();
  const lower = address.trim().toLowerCase();
  let local = lower.slice(0, at).split("+")[0];
  let domain = lower.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replaceAll(".", "");
  return `${local}@${domain}`;
}

/**
 * Whether one mail of this kind may go to this address now; a yes counts
 * it. A no means: send nothing, and answer as if it went. `account` names
 * who asked, for the alert address links an account may send and the
 * invitations a team may send.
 */
function windowsFor(
  kind: GuardedMail,
  address: string,
  account?: string,
): Array<{ key: string; w: Window }> {
  const who = inboxKey(address);
  const windows = PER_ADDRESS[kind].map((w, i) => ({
    key: `${kind}:${who}:${i}`,
    w,
  }));
  if (kind === "alert-address" && account)
    windows.push({ key: `alert-links:${account}`, w: ALERT_LINKS_PER_ACCOUNT });
  if (kind === "invitation" && account)
    windows.push({ key: `invites:${account}`, w: INVITES_PER_TEAM });
  if (kind === "viewer" && account)
    windows.push({ key: `viewer-mail:${account}`, w: VIEWER_MAIL_PER_TEAM });
  return windows;
}

/** Whether mayMail would say yes now, without counting anything. */
export function couldMail(
  kind: GuardedMail,
  address: string,
  now: number = Date.now(),
  account?: string,
): boolean {
  return (
    windowsFor(kind, address, account).every(({ key, w }) =>
      room(key, w, now),
    ) && room(ceiling(kind).key, ceiling(kind).w, now)
  );
}

export function mayMail(
  kind: GuardedMail,
  address: string,
  now: number = Date.now(),
  account?: string,
): boolean {
  const who = inboxKey(address);
  const windows = windowsFor(kind, address, account);
  if (!windows.every(({ key, w }) => room(key, w, now))) {
    console.warn(`[mail-guard] ${kind} mail to ${who} held back: too many`);
    return false;
  }
  const all = ceiling(kind);
  if (!room(all.key, all.w, now)) {
    tellAdmins(all, now);
    return false;
  }
  for (const { key, w } of windows) take(key, w, now);
  take(all.key, all.w, now);
  return true;
}

/** For tests. */
export function resetMailGuard(): void {
  globals.__statossMailGuard = new Map();
  globals.__statossMailBrakeToldAt = undefined;
}

/** Once an hour at most for each ceiling, and never through the guard itself. */
function tellAdmins(
  all: { key: string; w: Window; what: string },
  now: number,
): void {
  const toldAt = (globals.__statossMailBrakeToldAt ??= new Map());
  if (now - (toldAt.get(all.key) ?? 0) < HOUR_MS) return;
  toldAt.set(all.key, now);
  console.error(
    `[mail-guard] more than ${all.w.limit} ${all.what} this hour: paused`,
  );
  const to = adminAddresses();
  if (to.length === 0) return;
  sendMail({
    from: alertsFrom(),
    to: to.join(", "),
    subject: `${setting("appName")} paused confirmation mail`,
    text: `More than ${all.w.limit} ${all.what} went out in the last hour, so the rest of the hour's are held back. Alerts and updates to subscribers still go. Look at the app's log for "[mail-guard]".`,
  }).catch((err: unknown) =>
    console.error("[mail-guard] could not tell the admins", err),
  );
}
