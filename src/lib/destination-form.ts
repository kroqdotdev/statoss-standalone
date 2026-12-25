import { z } from "zod";
import { DESTINATION_KINDS, type DestinationKind } from "@/db/schema";
import { withToken, type NewDestination } from "./alert-destinations";
import { isTeamsWorkflowUrl } from "./ms-teams";

/**
 * Reading a destination from a form: a kind and one field for where it
 * points (an address, a URL, a key or a chat), with ntfy's, Telegram's
 * and Pushover's token, Opsgenie's region and Pushover's repeat beside it.
 * The page's Alerts tab and the account's list use it.
 */

export type Get = (name: string) => FormDataEntryValue | null;

const str = (v: FormDataEntryValue | null) =>
  typeof v === "string" ? v.trim() : "";

/** The hosts a Slack or Discord webhook lives on. */
const SERVICE_HOSTS: Partial<
  Record<DestinationKind, { host: RegExp; start: string }>
> = {
  slack: {
    host: /^hooks\.slack(-gov)?\.com$/i,
    start: "https://hooks.slack.com/",
  },
  discord: {
    host: /^((ptb|canary)\.)?discord(app)?\.com$/i,
    start: "https://discord.com/api/webhooks/",
  },
};

const NAMES: Record<DestinationKind, string> = {
  email: "email",
  slack: "Slack",
  discord: "Discord",
  webhook: "webhook",
  pagerduty: "PagerDuty",
  opsgenie: "Opsgenie",
  ntfy: "ntfy",
  telegram: "Telegram",
  pushover: "Pushover",
  teams: "Teams workflow",
};

/** A bot token as @BotFather gives it: the bot's number, a colon, the secret. */
const TELEGRAM_TOKEN = /^\d{1,20}:[\w-]{20,100}$/;
/** A chat's number (negative for groups and channels), or a public channel's @name. */
const TELEGRAM_CHAT = /^(-?\d{1,20}|@[A-Za-z][\w]{3,31})$/;
/** Pushover's user and group keys are 30 letters and digits; application tokens 30 or more. */
const PUSHOVER_USER = /^[A-Za-z0-9]{30}$/;
const PUSHOVER_TOKEN = /^[A-Za-z0-9]{30,50}$/;

export type ParsedTarget = {
  target: string;
  secret: string | null;
  eu: boolean;
  emergency: boolean;
  error?: undefined;
};

function httpsUrl(kind: DestinationKind, value: string): string | null {
  const what = NAMES[kind];
  if (value === "") return `Paste the ${what} address.`;
  const parsed = z.url().safeParse(value);
  if (!parsed.success) return `The ${what} address is not a URL.`;
  if (!/^https:\/\//i.test(value)) return `The ${what} address must use https.`;
  const service = SERVICE_HOSTS[kind];
  if (service && !service.host.test(new URL(value).hostname))
    return `A ${what} webhook address starts with ${service.start}.`;
  if (value.length > 1000) return `The ${what} address is too long.`;
  return null;
}

/**
 * Where a destination of this kind points, checked: `target`, and for
 * ntfy, Telegram and Pushover `secret`, for Opsgenie `eu`, for Pushover
 * `emergency`.
 */
export function parseTarget(
  kind: DestinationKind,
  get: Get,
): ParsedTarget | { error: string } {
  const target = str(get("target"));
  const secret = str(get("secret")) || null;
  const eu = get("eu") === "on";
  const plain = { secret: null, eu: false, emergency: false };
  switch (kind) {
    case "email": {
      if (target === "") return { error: "Type the email address." };
      return z.email().max(254).safeParse(target).success
        ? { target, ...plain }
        : { error: "That is not an email address." };
    }
    case "slack":
    case "discord":
    case "webhook": {
      const problem = httpsUrl(kind, target);
      return problem ? { error: problem } : { target, ...plain };
    }
    case "ntfy": {
      const problem = httpsUrl(kind, target);
      if (problem) return { error: problem };
      if (secret && secret.length > 500)
        return { error: "The ntfy token is too long." };
      return { target, ...plain, secret };
    }
    case "pagerduty":
    case "opsgenie": {
      if (target === "")
        return { error: `Paste the ${NAMES[kind]} integration key.` };
      if (target.length > 200)
        return { error: `The ${NAMES[kind]} key is too long.` };
      return { target, ...plain, eu: kind === "opsgenie" && eu };
    }
    case "telegram": {
      if (!secret) return { error: "Paste the bot token from @BotFather." };
      if (!TELEGRAM_TOKEN.test(secret))
        return {
          error:
            "That is not a bot token. One looks like 110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw.",
        };
      if (target === "") return { error: "Type the chat ID." };
      if (!TELEGRAM_CHAT.test(target))
        return {
          error:
            "A chat ID is a number, such as -1001234567890, or a public channel's @name.",
        };
      return { target, ...plain, secret };
    }
    case "pushover": {
      if (!secret) return { error: "Paste the Pushover application token." };
      if (!PUSHOVER_TOKEN.test(secret))
        return {
          error: "A Pushover application token is 30 letters and digits.",
        };
      if (target === "") return { error: "Paste your Pushover user key." };
      if (!PUSHOVER_USER.test(target))
        return { error: "A Pushover user key is 30 letters and digits." };
      return {
        target,
        ...plain,
        secret,
        emergency: get("emergency") === "on",
      };
    }
    case "teams": {
      if (target === "") return { error: "Paste the Teams workflow URL." };
      if (target.length > 2000)
        return { error: "The Teams workflow URL is too long." };
      if (!isTeamsWorkflowUrl(target))
        return { error: "That is not a Teams workflow URL." };
      return { target, ...plain };
    }
  }
}

/**
 * A new destination from a form, or null when none was asked for: no
 * kind picked, or a kind picked and its fields left empty.
 */
export function parseNewDestination(
  get: Get,
): { input: NewDestination } | { error: string } | null {
  const kind = str(get("kind"));
  if (kind === "") return null;
  if (!(DESTINATION_KINDS as readonly string[]).includes(kind))
    return str(get("target")) === ""
      ? null
      : { error: "Pick a kind of destination." };
  const k = kind as DestinationKind;
  // A token typed in asks for the destination as much as its chat does.
  const typed =
    str(get("target")) !== "" || (withToken(k) && str(get("secret")) !== "");
  if (!typed) return null;
  const parsed = parseTarget(k, get);
  if (parsed.error !== undefined) return { error: parsed.error };
  return {
    input: {
      kind: k,
      target: parsed.target,
      secret: parsed.secret,
      eu: parsed.eu,
      ...(k === "pushover" ? { emergency: parsed.emergency } : {}),
    },
  };
}
