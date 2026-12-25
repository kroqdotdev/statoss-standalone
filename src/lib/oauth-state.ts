import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "./env";

/**
 * The state an OAuth round trip carries (Slack's, Discord's): what the
 * visitor or owner asked for, signed so it cannot be made up, and good for
 * a quarter of an hour unless the caller says otherwise. `purpose` keys
 * the signature, so one provider's state is not another's.
 */

const STATE_TTL_MS = 15 * 60_000;

function sign(purpose: string, payload: string): string {
  return createHmac("sha256", `${purpose}:${env.authSecret}`)
    .update(payload)
    .digest("base64url");
}

export function signState(
  purpose: string,
  input: object,
  now: number,
  ttlMs = STATE_TTL_MS,
): string {
  const payload = Buffer.from(
    JSON.stringify({ ...input, exp: now + ttlMs }),
  ).toString("base64url");
  return `${payload}.${sign(purpose, payload)}`;
}

export function readState<T extends { exp: number }>(
  purpose: string,
  state: string,
  now: number,
): T | null {
  const [payload, mac] = state.split(".");
  if (!payload || !mac) return null;
  const expected = Buffer.from(sign(purpose, payload));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as T;
    return parsed.exp >= now ? parsed : null;
  } catch {
    return null;
  }
}
