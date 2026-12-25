import { getDrizzle } from "@/db";
import { OAuthError, tokenRequest } from "@/lib/oauth";
import {
  bodyParams,
  limited,
  oauthErrorResponse,
  oauthJson,
  preflight,
} from "@/lib/oauth-http";

export const dynamic = "force-dynamic";

/** Thirty a minute from one address, a thousand from everyone. */
const LIMITS = { each: 30, all: 1000, windowMs: 60_000 };

/** The token endpoint: a code with its PKCE verifier, or a refresh token. */
export async function POST(request: Request) {
  const slow = limited(request, "token", LIMITS);
  if (slow) return slow;
  try {
    const params = await bodyParams(request);
    const db = getDrizzle();
    const now = Date.now();
    return oauthJson(
      tokenRequest(db, params, request.headers.get("authorization"), now),
    );
  } catch (err) {
    if (err instanceof OAuthError) return oauthErrorResponse(err);
    throw err;
  }
}

export const OPTIONS = preflight;
