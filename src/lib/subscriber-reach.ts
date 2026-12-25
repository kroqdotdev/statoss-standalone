/**
 * Who hears about an incident: the confirmed subscribers who follow the
 * whole page, or one of the monitors it names. Shared by the sends and by
 * the forms that say, before anything is posted, who it will reach.
 */

export type SubscriberKind =
  "email" | "webhook" | "slack" | "discord" | "teams";

/** A confirmed subscriber, as far as reach goes. */
export interface Follower {
  kind: SubscriberKind;
  /** The monitors they chose, or null for the whole page. */
  monitorIds: string[] | null;
}

/**
 * Whether someone following `monitorIds` hears about an incident naming
 * `incidentMonitorIds`. An incident on the whole page reaches everyone.
 */
export function follows(
  monitorIds: string[] | null,
  incidentMonitorIds: string[] | undefined,
): boolean {
  if (
    monitorIds === null ||
    !incidentMonitorIds ||
    incidentMonitorIds.length === 0
  )
    return true;
  return incidentMonitorIds.some((id) => monitorIds.includes(id));
}

function joinAnd(parts: string[]): string {
  return parts.length <= 1
    ? (parts[0] ?? "")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * The line under a form: "Sends to 4 email subscribers and 1 webhook."
 * `followers` is null when the server takes no subscribers.
 */
export function reachLine(
  followers: Follower[] | null,
  incidentMonitorIds: string[],
): string {
  if (followers === null) return "Subscriptions are turned off on this server.";
  if (followers.length === 0) return "No subscribers yet.";
  const reached = followers.filter((f) =>
    follows(f.monitorIds, incidentMonitorIds),
  );
  if (reached.length === 0)
    return "None of the subscribers follow these monitors.";
  const count = (kind: SubscriberKind) =>
    reached.filter((f) => f.kind === kind).length;
  const email = count("email");
  const webhook = count("webhook");
  const channels = (kind: SubscriberKind, name: string) => {
    const n = count(kind);
    return n > 0 ? `${n} ${name} channel${n === 1 ? "" : "s"}` : null;
  };
  const parts = [
    email > 0 ? `${email} email subscriber${email === 1 ? "" : "s"}` : null,
    webhook > 0 ? `${webhook} webhook${webhook === 1 ? "" : "s"}` : null,
    channels("slack", "Slack"),
    channels("discord", "Discord"),
    channels("teams", "Teams"),
  ].filter((p): p is string => p !== null);
  return `Sends to ${joinAnd(parts)}.`;
}
