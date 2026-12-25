/**
 * What a failed test alert means for one channel, and what to do about it,
 * from the error the send gave ("hooks.slack.com answered 404").
 */

const DESTINATION_NAMES: Record<string, string> = {
  email: "Email",
  slack: "Slack",
  discord: "Discord",
  webhook: "Your webhook",
  pagerduty: "PagerDuty",
  opsgenie: "Opsgenie",
  ntfy: "ntfy",
  telegram: "Telegram",
  pushover: "Pushover",
  teams: "Microsoft Teams",
};

/**
 * What Telegram's description of a refusal means ("Bad Request: chat not
 * found"), by the words in it; the first that matches.
 */
const TELEGRAM_SAYS: Array<[RegExp, string]> = [
  [/chat not found/i, "the chat was not found"],
  [/blocked by the user/i, "the person blocked the bot"],
  [/kicked/i, "the bot was removed from the chat"],
  [/not a member/i, "the bot is not in the chat"],
  [
    /can't initiate conversation/i,
    "the person has not started a chat with the bot",
  ],
  [/upgraded to a supergroup/i, "the group is now a supergroup with a new ID"],
  [/deactivated/i, "the account was deleted"],
  [/rights|administrator/i, "the bot may not post in the chat"],
  [/unauthorized|not found/i, "the bot token is not valid"],
];

/** The reason a Telegram, Pushover or Teams refusal gives, or null for the general rules. */
function serviceSays(
  channel: string,
  code: string,
  detail: string,
): string | null {
  if (channel === "telegram") {
    if (code === "401" || code === "404")
      return "Telegram says the bot token is not valid.";
    const found = TELEGRAM_SAYS.find(([words]) => words.test(detail));
    return found ? `Telegram says ${found[1]}.` : null;
  }
  if (channel === "pushover") {
    if (code === "429")
      return "Pushover says the application has sent all its messages for this month.";
    if (/application token/i.test(detail))
      return "Pushover says the application token is not valid.";
    if (/\buser\b/i.test(detail))
      return "Pushover says the user key is not valid.";
    return null;
  }
  if (channel === "teams") {
    if (code === "404" || code === "410")
      return "Microsoft Teams says the workflow was not found.";
    if (code === "401" || code === "403")
      return "Microsoft Teams says the workflow URL is not valid.";
  }
  return null;
}

/**
 * One sentence per failed channel. `what` is the send it is about: "the
 * test", or "the last alert" for the line under the destinations.
 */
export function testFailure(
  channel: string,
  error: string | null | undefined,
  what = "the test",
): string {
  const name = DESTINATION_NAMES[channel] ?? channel;
  const answer = /answered (\d{3})(?:: (.*))?/.exec(error ?? "");
  const code = answer?.[1];
  const says = code ? serviceSays(channel, code, answer?.[2] ?? "") : null;
  if (says) return says;
  if (/^bounced\b/.test(error ?? ""))
    return `${name} bounced ${what}${error && error.length > 7 ? ` (${error.slice(9)})` : ""}. Check the address.`;
  if (error === "marked as spam")
    return `${what[0].toUpperCase()}${what.slice(1)} was marked as spam in that mailbox.`;
  if (/SMTP is not configured/.test(error ?? ""))
    return "Email could not go out: this server has no mail settings.";
  if (
    code &&
    (channel === "slack" || channel === "discord") &&
    /^(404|410)$/.test(code)
  )
    return `${name} refused ${what} (${code}). The webhook may have been removed; make a new one in ${name} and paste it here.`;
  if (code?.startsWith("3"))
    return `${name} answered ${code}: the address has moved. Paste the new one here.`;
  if (code === "429")
    return `${name} is limiting sends (429). Try again in a minute.`;
  if (code && (code === "401" || code === "403"))
    return `${name} refused ${what} (${code}). Check the key or token.`;
  if (code?.startsWith("4") && channel === "telegram")
    return `Telegram refused ${what} (${code}). Check the bot token and chat ID.`;
  if (code?.startsWith("4") && channel === "pushover")
    return `Pushover refused ${what} (${code}). Check the user key and application token.`;
  if (code && code.startsWith("4"))
    return `${name} refused ${what} (${code}). Check the address.`;
  if (code) return `${name} answered ${code}. Try again in a minute.`;
  return `${name} did not take ${what} (${error ?? "no answer"}).`;
}
