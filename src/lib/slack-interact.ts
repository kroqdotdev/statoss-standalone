import { createHmac, timingSafeEqual } from "node:crypto";
import type { Db } from "@/db";
import type { Alert } from "@/db/schema";
import { actFromSlack } from "./alert-acts";
import { slackHooksPrefix } from "./slack-subscribe";

/**
 * Acknowledge and Resolve pressed on an alert in Slack. Slack signs each
 * request with the app's signing secret; the button carries the same
 * signed token as the alert email's link. The message is rewritten through
 * the response_url Slack gives, so no bot token is needed: the state goes
 * under the alert, and the buttons that are left stay.
 */

const FIVE_MINUTES_S = 5 * 60;

/** Whether a request came from Slack within the last five minutes. */
export function verifySlackRequest(
  secret: string,
  timestamp: string | null,
  signature: string | null,
  body: string,
  now: number,
): boolean {
  if (!timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > FIVE_MINUTES_S)
    return false;
  const expected = `v0=${createHmac("sha256", secret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex")}`;
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

interface SlackBlock {
  type: string;
  block_id?: string;
  elements?: Array<{ action_id?: string; [k: string]: unknown }>;
  [k: string]: unknown;
}

export interface SlackActionPayload {
  type?: string;
  user?: { id?: string; username?: string; name?: string; team_id?: string };
  team?: { id?: string };
  enterprise?: { id?: string } | null;
  is_enterprise_install?: boolean;
  actions?: Array<{ action_id?: string; value?: string }>;
  channel?: { id?: string };
  response_url?: string;
  message?: { text?: string; blocks?: SlackBlock[] };
}

/** "Acknowledged by Ana in Slack": what the message says under the alert. */
function stateLine(alert: Alert): string | null {
  if (alert.status === "resolved")
    return `Resolved${alert.resolvedBy ? ` by ${alert.resolvedBy}` : ""}.`;
  if (alert.status === "acknowledged")
    return `Acknowledged${alert.acknowledgedBy ? ` by ${alert.acknowledgedBy}` : ""}.`;
  return null;
}

/** The message as it should read now: its text, the state, the buttons left. */
export function updatedBlocks(
  blocks: SlackBlock[],
  alert: Alert,
): SlackBlock[] {
  const out: SlackBlock[] = [];
  for (const b of blocks) {
    if (b.block_id === "statoss-state") continue;
    if (b.block_id === "statoss-actions") {
      const left = (b.elements ?? []).filter((e) =>
        alert.status === "resolved"
          ? e.action_id === "open"
          : alert.status === "acknowledged"
            ? e.action_id !== "acknowledge"
            : true,
      );
      const line = stateLine(alert);
      if (line)
        out.push({
          type: "context",
          block_id: "statoss-state",
          elements: [{ type: "mrkdwn", text: line }],
        });
      if (left.length > 0) out.push({ ...b, elements: left });
      continue;
    }
    out.push(b);
  }
  return out;
}

/** Posts the answers to a press: only ever to Slack's own hooks host. */
export async function postSlackResponses(
  fetchFn: typeof fetch,
  url: string,
  bodies: Array<Record<string, unknown>>,
): Promise<void> {
  // The URL comes in the request; nothing else is ever posted to.
  if (!url.startsWith(slackHooksPrefix())) return;
  for (const body of bodies)
    await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    }).catch((err: unknown) => console.error("[slack] response failed", err));
}

function ephemeral(text: string): Record<string, unknown> {
  return { response_type: "ephemeral", replace_original: false, text };
}

/**
 * Does what a pressed button asks, at once, and says what to post back:
 * the message rewritten to match, and a word to the presser alone when
 * nothing changed. Someone from another workspace in a shared channel
 * cannot press it.
 */
export function pressSlackButton(
  db: Db,
  payload: SlackActionPayload,
  now: number,
): Array<Record<string, unknown>> {
  if (payload.type !== "block_actions") return [];
  const action = payload.actions?.[0];
  const act = action?.action_id;
  if (act !== "acknowledge" && act !== "resolve") return [];
  // A courtesy, not a boundary (the token is the boundary): a guest from
  // another workspace in a shared channel is turned away. Under Enterprise
  // Grid a person's home workspace may differ from the channel's, so the
  // check is left to plain workspaces.
  if (
    !payload.enterprise &&
    !payload.is_enterprise_install &&
    payload.user?.team_id &&
    payload.team?.id &&
    payload.user.team_id !== payload.team.id
  )
    return [ephemeral("Only people in this workspace can do that.")];
  const who = payload.user?.name || payload.user?.username || "Someone";
  const channelKey =
    payload.team?.id && payload.channel?.id
      ? `${payload.team.id}:${payload.channel.id}`
      : null;
  const done = actFromSlack(db, action?.value ?? "", act, who, now, channelKey);
  if (!done)
    return [
      ephemeral("This button no longer works. Open the alert in StatOSS."),
    ];
  const out: Array<Record<string, unknown>> = [];
  const blocks = payload.message?.blocks;
  if (blocks)
    out.push({
      replace_original: true,
      text: payload.message?.text ?? "",
      blocks: updatedBlocks(blocks, done.alert),
    });
  if (!done.changed)
    out.push(ephemeral(stateLine(done.alert) ?? "Nothing changed."));
  return out;
}

/** A press done and answered in one go: for tests and callers without after(). */
export async function handleSlackAction(
  db: Db,
  payload: SlackActionPayload,
  now: number,
  fetchFn: typeof fetch,
): Promise<void> {
  await postSlackResponses(
    fetchFn,
    payload.response_url ?? "",
    pressSlackButton(db, payload, now),
  );
}
