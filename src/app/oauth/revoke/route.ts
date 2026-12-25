import { eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { user } from "@/db/schema";
import { addressOf, recordAudit } from "@/lib/audit";
import { clientName, OAuthError, revokeToken } from "@/lib/oauth";
import {
  bodyParams,
  limited,
  oauthErrorResponse,
  oauthJson,
  preflight,
} from "@/lib/oauth-http";

export const dynamic = "force-dynamic";

const LIMITS = { each: 30, all: 1000, windowMs: 60_000 };

/**
 * Token revocation (RFC 7009). The answer is the same whether or not the
 * token was known, so it tells a guesser nothing.
 */
export async function POST(request: Request) {
  const slow = limited(request, "revoke", LIMITS);
  if (slow) return slow;
  try {
    const db = getDrizzle();
    const params = await bodyParams(request);
    const taken = revokeToken(db, params, Date.now());
    if (taken) {
      const name = clientName(db, taken.clientId);
      const email =
        db
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, taken.userId))
          .get()?.email ?? taken.userId;
      const actor = {
        id: taken.userId,
        label: `${email} via ${name}`,
        address: addressOf(request.headers),
      };
      recordAudit(db, taken.teamId, actor, "oauth.revoked", {
        type: "oauth-client",
        id: taken.clientId,
        label: name,
      });
      // The API keys the app made went with the grant.
      for (const key of taken.keys)
        recordAudit(
          db,
          taken.teamId,
          actor,
          "api-key.revoked",
          {
            type: "api-key",
            id: key.id,
            label: `${key.name} (${key.prefix}...)`,
          },
          `made by ${key.app ?? name}`,
        );
    }
    return oauthJson({});
  } catch (err) {
    if (err instanceof OAuthError) return oauthErrorResponse(err);
    throw err;
  }
}

export const OPTIONS = preflight;
