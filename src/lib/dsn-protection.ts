/**
 * What protects a browser DSN, which is public by design: per key the websites it may be used from and
 * its own events a minute, per app the share of the team's monthly errors.
 * The settings are checked here and kept in SQLite (app_key.allowed_origins
 * and rate_per_minute, app.errors_share); the key snapshot carries them to
 * intake, which holds to them (intake/origins.ts, intake/limits.ts).
 */
import { parse } from "tldts";

/**
 * The most events a minute an app may send over all its keys, and the most
 * one key may be given, and what a new key has. Intake holds an app to
 * it with a bucket of its own (APP_RATE_PER_MINUTE in intake/limits.ts,
 * which a test keeps equal).
 */
export const APP_RATE_PER_MINUTE = 1_200;
export const KEY_RATE_MAX = APP_RATE_PER_MINUTE;
export const KEY_RATE_DEFAULT = KEY_RATE_MAX;
/** And the least, so a rate is never set so low the key is dead by mistake. */
export const KEY_RATE_MIN = 10;

/** The share of the team's monthly errors an app may use, in percent. */
export const APP_SHARE_MIN = 1;
export const APP_SHARE_MAX = 100;
export const APP_SHARE_DEFAULT = 50;

/** Websites a key may list. */
export const ALLOWED_WEBSITES_MAX = 50;

const LABEL =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * True when the host is a public suffix a registry runs, a name under
 * which anyone can register their own site (co.uk, com.au), from the
 * Public Suffix List's ICANN section. Its private section (github.io,
 * vercel.app) is left out: a wildcard there is how a team allows its own
 * preview deployments, which sit one name below it.
 */
function isPublicSuffix(host: string): boolean {
  const r = parse(host);
  return !r.isIp && r.domain === null && r.isIcann === true;
}

/**
 * One website as the list holds it, or why it will not do. The same rules as
 * cleanWebsite, which only says whether there is a result.
 */
function readWebsite(input: string): { site: string } | { error: string } {
  const notASite = {
    error: `"${input.trim().slice(0, 60)}" is not a website. Use a name like example.com, or *.example.com for the sites below it.`,
  };
  let text = input.trim().toLowerCase();
  if (text === "") return notASite;
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  text = text.replace(/[/?#].*$/, "");
  // A port is not looked at.
  text = text.replace(/:\d{1,5}$/, "");
  const wildcard = text.startsWith("*.");
  if (wildcard) text = text.slice(2);
  text = text.replace(/\.$/, "");
  if (text === "" || text.includes("*") || text.includes("@")) return notASite;
  let host: string;
  try {
    host = new URL(`http://${text}`).hostname;
  } catch {
    return notASite;
  }
  if (!LABEL.test(host)) return notASite;
  // A word with no dot is a typo, but for localhost.
  if (!host.includes(".") && host !== "localhost") return notASite;
  if (wildcard && isPublicSuffix(host))
    return {
      error: `*.${host} would allow every site under ${host}. Use a name like example.${host}.`,
    };
  return { site: wildcard ? `*.${host}` : host };
}

/**
 * One website as the list holds it: a host name in lower case, with a
 * leading `*.` for the hosts below it. A pasted address is cut down to its
 * host (scheme, port and path are not looked at), and a name with accents
 * is kept as the browser sends it, punycode. Null when it is not a host
 * name, or a wildcard for a public suffix such as *.co.uk, which would
 * allow every site under it.
 */
export function cleanWebsite(input: string): string | null {
  const r = readWebsite(input);
  return "site" in r ? r.site : null;
}

/**
 * A list of websites as the person gave it, one per line or separated by
 * commas or spaces (or as an array of strings), cleaned, without repeats,
 * or why it will not do. Empty is any website.
 */
export function cleanWebsites(
  input: string | readonly string[],
): string[] | { error: string } {
  const parts =
    typeof input === "string"
      ? input.split(/[\s,;]+/)
      : input.flatMap((p) => p.split(/[\s,;]+/));
  const list: string[] = [];
  for (const part of parts) {
    if (part.trim() === "") continue;
    if (part.trim() === "*")
      return { error: "Leave the list empty to allow any website." };
    const read = readWebsite(part);
    if ("error" in read) return read;
    if (!list.includes(read.site)) list.push(read.site);
  }
  if (list.length > ALLOWED_WEBSITES_MAX)
    return { error: `List at most ${ALLOWED_WEBSITES_MAX} websites.` };
  return list;
}

/** A key's events a minute: a whole number from KEY_RATE_MIN to KEY_RATE_MAX. */
export function cleanKeyRate(input: number): number | { error: string } {
  if (!Number.isInteger(input) || input < KEY_RATE_MIN || input > KEY_RATE_MAX)
    return {
      error: `Events a minute is a whole number from ${KEY_RATE_MIN} to ${KEY_RATE_MAX.toLocaleString("en")}.`,
    };
  return input;
}

/** An app's share of the team's month, in percent: a whole number from 1 to 100. */
export function cleanAppShare(input: number): number | { error: string } {
  if (
    !Number.isInteger(input) ||
    input < APP_SHARE_MIN ||
    input > APP_SHARE_MAX
  )
    return {
      error: `The share is a whole number of percent from ${APP_SHARE_MIN} to ${APP_SHARE_MAX}.`,
    };
  return input;
}

/** Where a key works and how much it may send, in one line: "Any website, 1,200 a minute". */
export function protectionSummary(
  allowedOrigins: readonly string[],
  ratePerMinute: number,
): string {
  const shown = allowedOrigins.slice(0, 3).join(", ");
  const more = allowedOrigins.length - 3;
  const where =
    allowedOrigins.length === 0
      ? "Any website"
      : more > 0
        ? `${shown} and ${more} more`
        : shown;
  return `${where}, ${ratePerMinute.toLocaleString("en")} a minute`;
}

/** What an audit entry says of a key: its label, the websites and the rate. */
export function keyProtectionDetail(key: {
  label: string;
  allowedOrigins: readonly string[];
  ratePerMinute: number;
}): string {
  const where =
    key.allowedOrigins.length === 0
      ? "any website"
      : key.allowedOrigins.join(", ");
  return `${key.label}: ${where}, ${key.ratePerMinute} a minute`;
}

/** Errors an app may use in a month, or null for no cap of its own (the team's quota still holds). */
export function appErrorCap(
  monthlyQuota: number,
  share: number,
): number | null {
  if (monthlyQuota <= 0 || share >= APP_SHARE_MAX) return null;
  return Math.max(1, Math.floor((monthlyQuota * share) / 100));
}
