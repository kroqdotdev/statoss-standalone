import { after } from "next/server";
import { getDrizzle } from "@/db";
import { env } from "@/lib/env";
import {
  postSlackResponses,
  pressSlackButton,
  verifySlackRequest,
  type SlackActionPayload,
} from "@/lib/slack-interact";

export const dynamic = "force-dynamic";

/**
 * Slack's interactivity request URL: a button pressed on an alert. Signed
 * with the app's signing secret; answered within Slack's three seconds.
 */
export async function POST(request: Request) {
  const secret = env.slackSigningSecret;
  if (!secret) return new Response("Not found", { status: 404 });
  const body = await request.text();
  const now = Date.now();
  if (
    !verifySlackRequest(
      secret,
      request.headers.get("x-slack-request-timestamp"),
      request.headers.get("x-slack-signature"),
      body,
      now,
    )
  )
    return new Response("Bad signature", { status: 401 });
  let payload: SlackActionPayload;
  try {
    payload = JSON.parse(
      new URLSearchParams(body).get("payload") ?? "",
    ) as SlackActionPayload;
  } catch {
    return new Response("Bad payload", { status: 400 });
  }
  // The alert changes now; the message is rewritten after the answer, so
  // Slack has its 200 within its three seconds.
  let answers: Array<Record<string, unknown>> = [];
  try {
    answers = pressSlackButton(getDrizzle(), payload, now);
  } catch (err) {
    console.error("[slack] action failed", err);
  }
  if (answers.length > 0)
    after(() => postSlackResponses(fetch, payload.response_url ?? "", answers));
  return new Response(null, { status: 200 });
}
