import { getDrizzle } from "@/db";
import { OAuthError, registerClient } from "@/lib/oauth";
import {
  bodyObject,
  limited,
  oauthErrorResponse,
  oauthJson,
  preflight,
  refundLimit,
} from "@/lib/oauth-http";

export const dynamic = "force-dynamic";

/** Ten an hour from one address, three hundred from everyone. */
const LIMITS = { each: 10, all: 300, windowMs: 60 * 60_000 };

/**
 * Dynamic client registration (RFC 7591), for clients that have no client
 * ID metadata document. A client is inert until someone approves it on the
 * consent page. Public clients only: no secret is issued. A body refused does not count against the limits; an accepted registration,
 * or one refused at the cap on waiting clients, does.
 */
export async function POST(request: Request) {
  try {
    const body = await bodyObject(request, "invalid_client_metadata");
    const now = Date.now();
    const slow = limited(request, "register", LIMITS, now);
    if (slow) return slow;
    try {
      return oauthJson(registerClient(getDrizzle(), body, now), 201);
    } catch (err) {
      // A body refused gives its charge back; the cap's 429 keeps it, so
      // asking again at the cap stays limited.
      if (err instanceof OAuthError && err.status === 400)
        refundLimit(request, "register", LIMITS, now);
      throw err;
    }
  } catch (err) {
    if (err instanceof OAuthError) return oauthErrorResponse(err);
    throw err;
  }
}

export const OPTIONS = preflight;
