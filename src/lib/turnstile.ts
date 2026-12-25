import { env } from "./env";

/**
 * Cloudflare Turnstile on the forms that send mail to a typed-in address.
 * The widget runs in a small frame served from the app's own host
 * (/turnstile), because a widget only works on the hostnames it was made
 * for, and status pages also live on customers' own domains. The frame
 * hands its token to the page, which sends it with the form.
 */

export const TURNSTILE_FIELD = "turnstile";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** The frame's address, or null when Turnstile is not set up here. */
export function humanCheckFrame(): string | null {
  return env.turnstile ? `${env.appUrl.replace(/\/$/, "")}/turnstile` : null;
}

/**
 * Asks Cloudflare whether a token is good. "unavailable" when Cloudflare
 * could not be asked: the caller lets the form through, since the address
 * limits still hold and a subscribe box must not stop working with it.
 */
export async function verifyHumanCheck(
  token: string | null,
  remoteIp: string | null = null,
  f: typeof fetch = fetch,
): Promise<"ok" | "failed" | "unavailable"> {
  const cfg = env.turnstile;
  if (!cfg) return "ok";
  if (!token || token.length > 2048) return "failed";
  try {
    const body = new URLSearchParams({
      secret: cfg.secretKey,
      response: token,
    });
    if (remoteIp) body.set("remoteip", remoteIp);
    const res = await f(SITEVERIFY, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return "unavailable";
    const answer = (await res.json()) as { success?: boolean };
    return answer.success === true ? "ok" : "failed";
  } catch (err) {
    console.error("[turnstile] siteverify did not answer", err);
    return "unavailable";
  }
}
